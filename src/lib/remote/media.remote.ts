import { z } from 'zod';
import { form, query } from '$app/server';
import { requireCapability } from '#lib/server/authorization.js';
import { writesAudit } from '#lib/server/audit/declared.js';
import { recordAuditEntry } from '#lib/server/audit/audit-service.js';
import { mapDomainError } from '#lib/server/errors.js';
import { removeAttachment, restoreRemoval } from '#lib/server/media/media-service.js';
import {
	listMediaLibrary,
	mediaSources,
	mediaStates
} from '#lib/server/media/media-library-service.js';

/** Event posters and band press-kit media, attached and recently removed. */
export const getMediaLibrary = query(
	z.object({
		source: z.enum(mediaSources).optional(),
		state: z.enum(mediaStates).optional(),
		page: z.number().int().min(1).optional()
	}),
	async ({ page, ...filters }) => {
		await requireCapability('media.manage');
		return listMediaLibrary(filters, { page });
	}
);

/**
 * Put a removed file back. A filled single-image slot is replaced, not refused:
 * its file is kept like any removal and the row names it (`replacedMediaId`).
 */
export const restoreMedia = form(
	z.object({ removalId: z.string().min(1) }),
	writesAudit('media.restored', async (data) => {
		const staff = await requireCapability('media.manage');
		try {
			const change = await restoreRemoval(data.removalId, staff.id);
			await recordAuditEntry({
				action: 'media.restored',
				subject: change.parent,
				details: {
					mediaId: change.mediaId,
					slot: change.slot,
					filename: change.filename,
					replacedMediaId: change.replacedMediaId
				}
			});
		} catch (err) {
			mapDomainError(err);
		}
		return { success: true };
	})
);

/** Take a file off its page. It is kept for the retention window and can be restored. */
export const removeMedia = form(
	z.object({ attachmentId: z.string().min(1) }),
	writesAudit('media.removed', async (data) => {
		const staff = await requireCapability('media.manage');
		try {
			const change = await removeAttachment(data.attachmentId, staff.id);
			await recordAuditEntry({
				action: 'media.removed',
				subject: change.parent,
				details: { mediaId: change.mediaId, slot: change.slot, filename: change.filename }
			});
		} catch (err) {
			mapDomainError(err);
		}
		return { success: true };
	})
);
