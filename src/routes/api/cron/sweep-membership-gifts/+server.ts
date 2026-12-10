import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import * as env from '$app/env/private';
import { sweepHeldGifts } from '#lib/server/finance/membership-gift-service.js';

/**
 * Attach held membership gifts that can be, and remind the rest (#3514).
 * It never refunds: a gift waits until claimed. Bearer CRON_SECRET, as the
 * other /api/cron/* jobs.
 */
export const POST: RequestHandler = async ({ request }) => {
	const secret = env.CRON_SECRET;
	if (!secret) throw error(500, 'CRON_SECRET not configured');

	const auth = request.headers.get('Authorization');
	if (auth !== `Bearer ${secret}`) throw error(401, 'Unauthorized');

	return Response.json(await sweepHeldGifts());
};
