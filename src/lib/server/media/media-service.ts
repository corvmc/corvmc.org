import { db } from '#lib/server/db/index.js';
import {
	media,
	mediaAttachment,
	mediaRemoval,
	singleImageSlots
} from '#lib/server/db/schema/media.js';
import { DomainError } from '#lib/server/domain-error.js';
import type { Media } from '#lib/server/db/schema/media.js';
import type { MediaSlot } from '#lib/server/db/schema/media.js';
import type { AttachableType } from '#lib/config.js';
import { eventListing } from '#lib/server/db/schema/event.js';
import { group } from '#lib/server/db/schema/group.js';
import { user } from '#lib/server/db/schema/authentication.js';
import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type RecordMediaInput = {
	key: string;
	contentType: string;
	byteSize: number;
	filename?: string | null;
	altText?: string | null;
	caption?: string | null;
	uploadedByUserId?: string | null;
};

export type AttachInput = {
	mediaId: string;
	attachableType: AttachableType;
	attachableId: string;
	slot: MediaSlot;
	sortOrder?: number;
};

/** A `media` row joined to the attachment that surfaced it. */
export type AttachedMedia = {
	attachmentId: string;
	mediaId: string;
	key: string;
	contentType: string;
	byteSize: number;
	filename: string | null;
	altText: string | null;
	caption: string | null;
	slot: MediaSlot;
	sortOrder: number;
};

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/**
 * Record an object that has already been uploaded to R2.
 *
 * Deliberately separate from `attach`: an upload that is never attached is a
 * real state — the row exists so the sweep can find the object and delete it —
 * and collapsing the two would make the orphan unreachable in exactly the way
 * `band_media` is today.
 */
export async function record(input: RecordMediaInput) {
	const [row] = await db
		.insert(media)
		.values({
			key: input.key,
			contentType: input.contentType,
			byteSize: input.byteSize,
			filename: input.filename ?? null,
			altText: input.altText ?? null,
			caption: input.caption ?? null,
			uploadedByUserId: input.uploadedByUserId ?? null
		})
		.returning();
	return row;
}

/** Point a parent at an object. Many parents may point at the same one. */
export async function attach(input: AttachInput) {
	const [row] = await db
		.insert(mediaAttachment)
		.values({
			mediaId: input.mediaId,
			attachableType: input.attachableType,
			attachableId: input.attachableId,
			slot: input.slot,
			sortOrder: input.sortOrder ?? 0
		})
		.returning();
	return row;
}

/** A UUID v4 in SQL: an insert-select skips the column's `$defaultFn`. */
const uuidSql = sql<string>`lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
	substr(lower(hex(randomblob(2))), 2) || '-' ||
	substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' ||
	lower(hex(randomblob(6)))`;

/**
 * The statements that drop the usages matching `where`: copy each into
 * `media_removal`, then delete it. Run in one `db.batch`, so a usage is never
 * dropped without the record that starts its retention clock.
 */
function removalStatements(where: SQL, removedByUserId: string | null) {
	return [
		db.insert(mediaRemoval).select(
			db
				.select({
					id: sql<string>`${uuidSql}`.as('id'),
					mediaId: mediaAttachment.mediaId,
					attachableType: mediaAttachment.attachableType,
					attachableId: mediaAttachment.attachableId,
					slot: mediaAttachment.slot,
					sortOrder: mediaAttachment.sortOrder,
					removedAt: sql<number>`unixepoch()`.as('removed_at'),
					removedByUserId: sql<string | null>`${removedByUserId}`.as('removed_by_user_id')
				})
				.from(mediaAttachment)
				.where(where)
		),
		db.delete(mediaAttachment).where(where)
	] as const;
}

/**
 * Drop one usage. The object and its `media` row survive — a sibling occurrence
 * may still be using them, and deciding otherwise is the sweep's job, which is
 * the only writer that can see the whole reference graph at once. The removal
 * is recorded, so the sweep keeps the object for `MEDIA_RETENTION_MS`.
 *
 * Nothing here calls `deleteObject`. That is the rule the module exists to hold:
 * an R2 object is never deleted as a side effect of deleting a row.
 */
export async function detach(attachmentId: string, removedByUserId?: string | null) {
	await db.batch(removalStatements(eq(mediaAttachment.id, attachmentId), removedByUserId ?? null));
}

/** The statements `detachSlot` runs, for a caller batching them with its own writes. */
export function detachSlotStatements(
	attachableType: AttachableType,
	attachableId: string,
	slot: MediaSlot,
	removedByUserId?: string | null
) {
	return removalStatements(
		and(
			eq(mediaAttachment.attachableType, attachableType),
			eq(mediaAttachment.attachableId, attachableId),
			eq(mediaAttachment.slot, slot)
		)!,
		removedByUserId ?? null
	);
}

/** Drop every usage in one slot — replacing a single-image slot like an avatar. */
export async function detachSlot(
	attachableType: AttachableType,
	attachableId: string,
	slot: MediaSlot,
	removedByUserId?: string | null
) {
	await db.batch(detachSlotStatements(attachableType, attachableId, slot, removedByUserId));
}

export class MediaRemovalNotFoundError extends DomainError {
	readonly httpStatus = 404;
	constructor() {
		super('That file is no longer kept');
		this.name = 'MediaRemovalNotFoundError';
	}
}

export class MediaParentGoneError extends DomainError {
	readonly httpStatus = 422;
	constructor() {
		super('What it was attached to no longer exists');
		this.name = 'MediaParentGoneError';
	}
}

export class MediaAttachmentNotFoundError extends DomainError {
	readonly httpStatus = 404;
	constructor() {
		super('That file is no longer attached');
		this.name = 'MediaAttachmentNotFoundError';
	}
}

/** What a staff change touched, for its audit row. */
export type MediaChange = {
	mediaId: string;
	slot: MediaSlot;
	filename: string | null;
	parent: { type: 'event' | 'band' | 'user'; id: string; label: string | null };
	/** Restore only: the file the slot held, now removed in its place. */
	replacedMediaId: string | null;
};

const subjectTypeOf = (type: AttachableType): MediaChange['parent']['type'] =>
	type === 'event_listing' ? 'event' : type === 'user' ? 'user' : 'band';

/** The parent's audit subject; `label` is null once the parent is deleted. */
async function findParent(type: AttachableType, id: string): Promise<MediaChange['parent']> {
	const subject = subjectTypeOf(type);
	const [row] =
		type === 'event_listing'
			? await db
					.select({ label: eventListing.title })
					.from(eventListing)
					.where(eq(eventListing.id, id))
					.limit(1)
			: type === 'user'
				? await db.select({ label: user.name }).from(user).where(eq(user.id, id)).limit(1)
				: await db.select({ label: group.name }).from(group).where(eq(group.id, id)).limit(1);
	return { type: subject, id, label: row?.label ?? null };
}

/**
 * Put a removed file back on the slot it came from. A filled single-image slot
 * is not a refusal: its file is removed in the same batch, so it is retained
 * like any other, and the caller records the swap. A deleted parent is
 * refused, because there is nothing left to attach to.
 */
export async function restoreRemoval(removalId: string, actorId: string): Promise<MediaChange> {
	const [removal] = await db
		.select({
			mediaId: mediaRemoval.mediaId,
			attachableType: mediaRemoval.attachableType,
			attachableId: mediaRemoval.attachableId,
			slot: mediaRemoval.slot,
			sortOrder: mediaRemoval.sortOrder,
			filename: media.filename
		})
		.from(mediaRemoval)
		.innerJoin(media, eq(media.id, mediaRemoval.mediaId))
		.where(eq(mediaRemoval.id, removalId))
		.limit(1);
	if (!removal) throw new MediaRemovalNotFoundError();

	const parent = await findParent(removal.attachableType, removal.attachableId);
	if (parent.label === null) throw new MediaParentGoneError();

	const held = await db
		.select({ mediaId: mediaAttachment.mediaId, sortOrder: mediaAttachment.sortOrder })
		.from(mediaAttachment)
		.where(
			and(
				eq(mediaAttachment.attachableType, removal.attachableType),
				eq(mediaAttachment.attachableId, removal.attachableId),
				eq(mediaAttachment.slot, removal.slot)
			)
		)
		.orderBy(desc(mediaAttachment.sortOrder));

	const single = singleImageSlots.includes(removal.slot);
	const replaced = single ? (held[0]?.mediaId ?? null) : null;
	// A gallery file goes to the end, so a restore never reorders what is there.
	const sortOrder = single ? removal.sortOrder : held[0] ? held[0].sortOrder + 1 : 0;

	const statements = [
		...(replaced
			? detachSlotStatements(removal.attachableType, removal.attachableId, removal.slot, actorId)
			: []),
		db.insert(mediaAttachment).values({
			mediaId: removal.mediaId,
			attachableType: removal.attachableType,
			attachableId: removal.attachableId,
			slot: removal.slot,
			sortOrder
		}),
		db.delete(mediaRemoval).where(eq(mediaRemoval.id, removalId))
	];
	await db.batch(statements as unknown as Parameters<typeof db.batch>[0]);

	return {
		mediaId: removal.mediaId,
		slot: removal.slot,
		filename: removal.filename,
		parent,
		replacedMediaId: replaced
	};
}

/** Detach one usage on staff's say-so; the removal row keeps it restorable. */
export async function removeAttachment(
	attachmentId: string,
	actorId: string
): Promise<MediaChange> {
	const [row] = await db
		.select({
			mediaId: mediaAttachment.mediaId,
			attachableType: mediaAttachment.attachableType,
			attachableId: mediaAttachment.attachableId,
			slot: mediaAttachment.slot,
			filename: media.filename
		})
		.from(mediaAttachment)
		.innerJoin(media, eq(media.id, mediaAttachment.mediaId))
		.where(eq(mediaAttachment.id, attachmentId))
		.limit(1);
	if (!row) throw new MediaAttachmentNotFoundError();

	const parent = await findParent(row.attachableType, row.attachableId);
	await detach(attachmentId, actorId);
	return {
		mediaId: row.mediaId,
		slot: row.slot,
		filename: row.filename,
		parent,
		replacedMediaId: null
	};
}

/**
 * Point a single-image slot at a new object, releasing whatever it held.
 *
 * The avatar/poster shape, where a parent has at most one image in a slot and
 * replacing it is the only edit. Collapses the three-step dance every such call
 * site was writing by hand — and, more to the point, is the reason none of them
 * calls `deleteObject` any more: the previous object is *detached*, and whether
 * it can be reclaimed is the sweep's question, not this request's. A recurring
 * series' occurrences share one poster, so the old object may still be in use.
 *
 * The caller uploads to R2 first; this records the result and re-points the slot.
 */
export async function replaceSlot(input: {
	attachableType: AttachableType;
	attachableId: string;
	slot: MediaSlot;
	key: string;
	contentType: string;
	byteSize: number;
	filename?: string | null;
	altText?: string | null;
	caption?: string | null;
	uploadedByUserId?: string | null;
}): Promise<{ mediaId: string; attachmentId: string }> {
	await detachSlot(input.attachableType, input.attachableId, input.slot);

	const mediaRow = await record({
		key: input.key,
		contentType: input.contentType,
		byteSize: input.byteSize,
		filename: input.filename ?? null,
		altText: input.altText ?? null,
		caption: input.caption ?? null,
		uploadedByUserId: input.uploadedByUserId ?? null
	});

	const attachment = await attach({
		mediaId: mediaRow.id,
		attachableType: input.attachableType,
		attachableId: input.attachableId,
		slot: input.slot
	});

	return { mediaId: mediaRow.id, attachmentId: attachment.id };
}

/**
 * Point a slot at an object that is already recorded, without uploading one.
 *
 * This is what lets a generated recurring occurrence share its prototype's
 * poster rather than copying the R2 binary per occurrence: same `media` row,
 * one more attachment.
 */
export async function attachExisting(
	attachableType: AttachableType,
	attachableId: string,
	slot: MediaSlot,
	key: string
): Promise<string | null> {
	const [existing] = await db
		.select({ id: media.id })
		.from(media)
		.where(eq(media.key, key))
		.limit(1);
	if (!existing) return null;

	await detachSlot(attachableType, attachableId, slot);
	const attachment = await attach({
		mediaId: existing.id,
		attachableType,
		attachableId,
		slot
	});
	return attachment.id;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * Which of these parents have anything in this slot.
 *
 * One statement for a whole list rather than a `listFor` each: the caller is
 * asking a yes/no per parent across a bill, and the per-parent read would be
 * one round trip per act.
 */
export async function listAttachedEntries(
	attachableType: AttachableType,
	attachableIds: string[],
	slot: MediaSlot
): Promise<Set<string>> {
	if (attachableIds.length === 0) return new Set();

	const rows = await db
		.selectDistinct({ attachableId: mediaAttachment.attachableId })
		.from(mediaAttachment)
		.where(
			and(
				eq(mediaAttachment.attachableType, attachableType),
				inArray(mediaAttachment.attachableId, attachableIds),
				eq(mediaAttachment.slot, slot)
			)
		);

	return new Set(rows.map((r) => r.attachableId));
}

/**
 * One parent's media, newest slot ordering first.
 *
 * Safe against orphans without any extra predicate, because the caller supplies
 * a parent id it already holds: an orphan belongs to a *deleted* parent and can
 * never match a live one's id.
 */
export async function listFor(
	attachableType: AttachableType,
	attachableId: string,
	slot?: MediaSlot | MediaSlot[]
): Promise<AttachedMedia[]> {
	// Several slots in one statement rather than one call each. A parent's media
	// is a single load-bearing read; fanning it out per slot is the pattern
	// docs/development/conventions.md rules out.
	const slotCondition =
		slot === undefined
			? undefined
			: Array.isArray(slot)
				? inArray(mediaAttachment.slot, slot)
				: eq(mediaAttachment.slot, slot);

	const where = and(
		eq(mediaAttachment.attachableType, attachableType),
		eq(mediaAttachment.attachableId, attachableId),
		slotCondition
	);

	return db
		.select({
			attachmentId: mediaAttachment.id,
			mediaId: media.id,
			key: media.key,
			contentType: media.contentType,
			byteSize: media.byteSize,
			filename: media.filename,
			altText: media.altText,
			caption: media.caption,
			slot: mediaAttachment.slot,
			sortOrder: mediaAttachment.sortOrder
		})
		.from(mediaAttachment)
		.innerJoin(media, eq(media.id, mediaAttachment.mediaId))
		.where(where)
		.orderBy(mediaAttachment.sortOrder);
}

/**
 * How many usages an object has. The sweep's question, and the reason `detach`
 * can be unconditional: zero here is what makes an object reapable, not the
 * removal of any one parent.
 */
/**
 * Describe the object, not the usage.
 *
 * `altText` and `caption` live on `media` rather than on `media_attachment`
 * because they are facts about the image: the same press photo used on a band's
 * page and in its press-kit package is one photograph, and describing it twice
 * would let the two descriptions disagree. Callers own the authorization —
 * this takes a `mediaId` they have already scoped to a parent they control.
 */
export async function setDescription(
	mediaId: string,
	input: { altText?: string | null; caption?: string | null }
): Promise<void> {
	const updates: Partial<typeof media.$inferInsert> = {};
	if (input.altText !== undefined) updates.altText = input.altText;
	if (input.caption !== undefined) updates.caption = input.caption;
	if (Object.keys(updates).length === 0) return;

	await descriptionUpdate(mediaId, updates);
}

/** {@link setDescription} as an unawaited statement, for a caller's `db.batch`. */
export function descriptionUpdate(
	mediaId: string,
	input: { altText?: string | null; caption?: string | null }
) {
	return db.update(media).set(input).where(eq(media.id, mediaId));
}

export async function countAttachments(mediaId: string): Promise<number> {
	const [row] = await db
		.select({ n: sql<number>`count(*)`.as('n') })
		.from(mediaAttachment)
		.where(eq(mediaAttachment.mediaId, mediaId));
	return Number(row?.n ?? 0);
}

/**
 * The guard for any query that aggregates **across** parents.
 *
 * A per-parent read needs nothing — `listFor` above explains why. What is unsafe
 * is a global sum or count, which sees rows belonging to parents deleted since
 * the last sweep. This returns the `EXISTS` predicate that excludes them, one
 * arm per `attachableType`, so there is a single place that has to be right.
 *
 * A per-group quota does not need it, because it filters to a live group's id
 * already. Global reporting totals are the real case.
 */
export function liveAttachmentCondition(): SQL {
	return sql`(
		(${mediaAttachment.attachableType} = 'event_listing'
			AND EXISTS (SELECT 1 FROM ${eventListing} WHERE ${eventListing.id} = ${mediaAttachment.attachableId}))
		OR (${mediaAttachment.attachableType} = 'group'
			AND EXISTS (SELECT 1 FROM ${group} WHERE ${group.id} = ${mediaAttachment.attachableId}))
		OR (${mediaAttachment.attachableType} = 'user'
			AND EXISTS (SELECT 1 FROM ${user} WHERE ${user.id} = ${mediaAttachment.attachableId}))
	)`;
}

/** The recorded object for an R2 key, or null if none was ever recorded. */
export async function findByKey(key: string): Promise<Media | null> {
	const [row] = await db.select().from(media).where(eq(media.key, key)).limit(1);
	return row ?? null;
}

/**
 * Is anything still pointing at this key?
 *
 * The sweep's own question, minus the grace window — exported so the one caller
 * allowed to delete an object inline (the moderation takedown in
 * `event-service.ts`) asks it exactly the way the sweep does.
 *
 * One question, not two: `event_listing.poster_key` was a second place a key
 * could be named and it is gone (#808).
 */
export async function isKeyReferenced(key: string): Promise<boolean> {
	const row = await findByKey(key);
	return !!row && (await countAttachments(row.id)) > 0;
}
