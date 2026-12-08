import { and, count, desc, eq, inArray, notLike, or, type SQL } from 'drizzle-orm';
import { MEDIA_RETENTION_MS } from '#lib/config.js';
import { db } from '#lib/server/db/index.js';
import { user } from '#lib/server/db/schema/authentication.js';
import { eventListing } from '#lib/server/db/schema/event.js';
import { group } from '#lib/server/db/schema/group.js';
import { media, mediaAttachment, mediaRemoval } from '#lib/server/db/schema/media.js';
import type { MediaSlot } from '#lib/server/db/schema/media.js';
import type { PaginatedResult } from '#lib/server/db/paginate.js';
import { liveAttachmentCondition } from '#lib/server/media/media-service.js';
import { RECEIPT_KEY_PREFIX, WITHHELD_POSTER_PREFIX } from '#lib/server/storage-keys.js';
import { resolveImageUrl } from '#lib/server/storage.js';

export const mediaSources = ['cmc', 'bands'] as const;
export type MediaSource = (typeof mediaSources)[number];
export const mediaStates = ['attached', 'removed'] as const;
export type MediaState = (typeof mediaStates)[number];

const BAND_SLOTS: MediaSlot[] = ['gallery', 'hero', 'avatar', 'rider', 'stage_plot'];

export type MediaLibraryRow = {
	/** The attachment or removal row, so an id is unique across both states. */
	id: string;
	mediaId: string;
	state: MediaState;
	source: MediaSource;
	slot: MediaSlot;
	url: string | null;
	contentType: string;
	filename: string | null;
	altText: string | null;
	/** The event title or band name; null once the parent is deleted. */
	parentLabel: string | null;
	parentId: string;
	/** Attached rows: when the file was attached. Removed rows: when it was removed. */
	at: Date;
	removedBy: string | null;
	/** Removed rows: the earliest the sweep may delete the file. */
	sweepAfter: Date | null;
};

/**
 * What staff may see: public-bucket event posters and band press-kit media.
 * Withheld posters and receipts live in the private bucket and belong to
 * moderation and finance, so they never appear here.
 */
function scope(source: MediaSource | undefined, t: typeof mediaAttachment | typeof mediaRemoval) {
	const cmc = and(eq(t.attachableType, 'event_listing'), eq(t.slot, 'poster'));
	const bands = and(eq(t.attachableType, 'group'), inArray(t.slot, BAND_SLOTS));
	const kind = source === 'cmc' ? cmc : source === 'bands' ? bands : or(cmc, bands);
	return and(
		kind,
		notLike(media.key, `${WITHHELD_POSTER_PREFIX}%`),
		notLike(media.key, `${RECEIPT_KEY_PREFIX}%`)
	) as SQL;
}

/**
 * Current attachments and recently removed files, newest first.
 *
 * Each branch is read to the end of the requested page and the two are merged,
 * so a page is exact without a union. Attached rows go through
 * `liveAttachmentCondition()` because this reads across every parent.
 */
export async function listMediaLibrary(
	{ source, state }: { source?: MediaSource; state?: MediaState },
	{ page = 1, pageSize = 24 }: { page?: number; pageSize?: number } = {}
): Promise<PaginatedResult<MediaLibraryRow>> {
	const upTo = page * pageSize;
	const sourceOf = (type: string): MediaSource => (type === 'event_listing' ? 'cmc' : 'bands');

	const attachedWhere = and(scope(source, mediaAttachment), liveAttachmentCondition()) as SQL;
	const removedWhere = scope(source, mediaRemoval);

	const [attached, removed, attachedTotal, removedTotal] = await Promise.all([
		state === 'removed'
			? []
			: db
					.select({
						id: mediaAttachment.id,
						mediaId: media.id,
						type: mediaAttachment.attachableType,
						parentId: mediaAttachment.attachableId,
						slot: mediaAttachment.slot,
						key: media.key,
						contentType: media.contentType,
						filename: media.filename,
						altText: media.altText,
						eventTitle: eventListing.title,
						bandName: group.name,
						at: mediaAttachment.createdAt
					})
					.from(mediaAttachment)
					.innerJoin(media, eq(media.id, mediaAttachment.mediaId))
					.leftJoin(eventListing, eq(eventListing.id, mediaAttachment.attachableId))
					.leftJoin(group, eq(group.id, mediaAttachment.attachableId))
					.where(attachedWhere)
					.orderBy(desc(mediaAttachment.createdAt), desc(mediaAttachment.id))
					.limit(upTo),
		state === 'attached'
			? []
			: db
					.select({
						id: mediaRemoval.id,
						mediaId: media.id,
						type: mediaRemoval.attachableType,
						parentId: mediaRemoval.attachableId,
						slot: mediaRemoval.slot,
						key: media.key,
						contentType: media.contentType,
						filename: media.filename,
						altText: media.altText,
						eventTitle: eventListing.title,
						bandName: group.name,
						at: mediaRemoval.removedAt,
						removedBy: user.name
					})
					.from(mediaRemoval)
					.innerJoin(media, eq(media.id, mediaRemoval.mediaId))
					.leftJoin(eventListing, eq(eventListing.id, mediaRemoval.attachableId))
					.leftJoin(group, eq(group.id, mediaRemoval.attachableId))
					.leftJoin(user, eq(user.id, mediaRemoval.removedByUserId))
					.where(removedWhere)
					.orderBy(desc(mediaRemoval.removedAt), desc(mediaRemoval.id))
					.limit(upTo),
		state === 'removed'
			? 0
			: db
					.select({ count: count() })
					.from(mediaAttachment)
					.innerJoin(media, eq(media.id, mediaAttachment.mediaId))
					.where(attachedWhere)
					.then(([r]) => r?.count ?? 0),
		state === 'attached'
			? 0
			: db
					.select({ count: count() })
					.from(mediaRemoval)
					.innerJoin(media, eq(media.id, mediaRemoval.mediaId))
					.where(removedWhere)
					.then(([r]) => r?.count ?? 0)
	]);

	const rows: MediaLibraryRow[] = [
		...attached.map((r): MediaLibraryRow => ({
			id: r.id,
			mediaId: r.mediaId,
			state: 'attached',
			source: sourceOf(r.type),
			slot: r.slot,
			url: resolveImageUrl(r.key),
			contentType: r.contentType,
			filename: r.filename,
			altText: r.altText,
			parentLabel: r.eventTitle ?? r.bandName,
			parentId: r.parentId,
			at: r.at,
			removedBy: null,
			sweepAfter: null
		})),
		...removed.map((r): MediaLibraryRow => ({
			id: r.id,
			mediaId: r.mediaId,
			state: 'removed',
			source: sourceOf(r.type),
			slot: r.slot,
			url: resolveImageUrl(r.key),
			contentType: r.contentType,
			filename: r.filename,
			altText: r.altText,
			parentLabel: r.eventTitle ?? r.bandName,
			parentId: r.parentId,
			at: r.at,
			removedBy: r.removedBy,
			sweepAfter: new Date(r.at.getTime() + MEDIA_RETENTION_MS)
		}))
	]
		.sort((a, b) => b.at.getTime() - a.at.getTime() || (a.id < b.id ? 1 : -1))
		.slice((page - 1) * pageSize, upTo);

	const total = attachedTotal + removedTotal;
	return { rows, pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) } };
}
