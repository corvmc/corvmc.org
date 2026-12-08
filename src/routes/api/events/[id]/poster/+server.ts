import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireListingWriter } from '#lib/server/event/listing-guard.js';
import { can } from '#lib/server/authorization.js';
import { recordAuditEntry } from '#lib/server/audit/audit-service.js';
import { uploadFile, validateUpload } from '#lib/server/storage.js';
import { detachSlot, replaceSlot } from '#lib/server/media/media-service.js';
import { mediaKey } from '#lib/server/storage-keys.js';
import { getById } from '#lib/server/event/event-service.js';
import { db } from '#lib/server/db/index.js';
import { eventListing } from '#lib/server/db/schema/event.js';
import { eq } from 'drizzle-orm';

/** Upload or replace an event poster image. A listing write, so the show's committee may too. */
export const POST: RequestHandler = async ({ params, request }) => {
	const user = await requireListingWriter(params.id);

	const existing = await getById(params.id);
	if (!existing) throw error(404, 'Event not found');
	// Staff may correct a cancelled listing (#2126); the show's committee may not.
	const cancelled = existing.status === 'cancelled';
	if (cancelled && !(await can('event.manage'))) {
		throw error(400, 'Cannot update a cancelled event');
	}

	const formData = await request.formData();
	const file = formData.get('poster');
	if (!(file instanceof File)) throw error(400, 'No file provided');

	// Validate before mutating anything so a bad upload doesn't wipe the existing poster.
	const reason = validateUpload(file);
	if (reason) throw error(400, reason);

	const buffer = await file.arrayBuffer();
	const contentType = file.type;

	const key = mediaKey('events/posters', params.id, contentType);

	await uploadFile(buffer, key, contentType);

	// The previous poster is released, never deleted — a recurring series'
	// occurrences share one object. See docs/architecture/domain-model.md#already-unified-references.
	await replaceSlot({
		attachableType: 'event_listing',
		attachableId: params.id,
		slot: 'poster',
		key,
		contentType,
		byteSize: buffer.byteLength,
		filename: file.name,
		uploadedByUserId: user.id
	});

	await db
		.update(eventListing)
		.set({ updatedAt: new Date() })
		.where(eq(eventListing.id, params.id));

	if (cancelled) {
		await recordAuditEntry({
			action: 'event.edited_while_cancelled',
			subject: { type: 'event', id: params.id, label: existing.title },
			details: { fields: ['poster'] }
		});
	}
	return Response.json({ posterKey: key });
};

/** Delete an event poster. */
export const DELETE: RequestHandler = async ({ params }) => {
	const user = await requireListingWriter(params.id);

	const existing = await getById(params.id);
	if (!existing) throw error(404, 'Event not found');

	if (existing.posterKey) {
		await detachSlot('event_listing', params.id, 'poster', user.id);
		await db
			.update(eventListing)
			.set({ updatedAt: new Date() })
			.where(eq(eventListing.id, params.id));
	}

	return Response.json({ success: true });
};
