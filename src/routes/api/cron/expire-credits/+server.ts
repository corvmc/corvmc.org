import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import * as env from '$app/env/private';
import { sweepExpiredHours } from '#lib/server/finance/credit-service.js';

/**
 * Writes off free-hour lots past their expiry, so the cached balance catches up for
 * members nobody has written to (#3512). Reads replay live, so a missed run costs a
 * stale cache and never a wrong balance. Bearer CRON_SECRET, as the other
 * /api/cron/* jobs.
 */
export const POST: RequestHandler = async ({ request }) => {
	const secret = env.CRON_SECRET;
	if (!secret) throw error(500, 'CRON_SECRET not configured');

	const auth = request.headers.get('Authorization');
	if (auth !== `Bearer ${secret}`) throw error(401, 'Unauthorized');

	return Response.json(await sweepExpiredHours());
};
