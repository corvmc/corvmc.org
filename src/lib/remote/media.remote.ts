import { z } from 'zod';
import { query } from '$app/server';
import { requireCapability } from '#lib/server/authorization.js';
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
