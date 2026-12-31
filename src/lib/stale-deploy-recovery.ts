import { updated } from '$app/state';
import { toast } from 'svelte-sonner';
import { readStored, writeStored } from '#lib/browser-storage.js';
import { isStaleRemoteResponse } from '#lib/stale-remote-response.js';

/**
 * Recover a remote-function call that failed because the tab is older than the
 * running deploy (JAVASCRIPT-SVELTEKIT-24).
 *
 * Returns true when it handled the error and a reload is under way, false when
 * the caller should treat the error normally — so a genuinely malformed response
 * from the *current* build still reaches Sentry.
 *
 * `updated.check()` asks the server for the current version rather than reading
 * the cached `updated.current`, which only refreshes on the poll interval and
 * would still be false for a tab that just missed a deploy.
 *
 * Kept out of `+layout.svelte`'s `beforeNavigate` guard on purpose: reloading
 * the moment a new version appears would discard whatever the member has typed.
 * Recovery is only correct here, where the submit has already failed.
 */
export async function recoverFromStaleDeploy(error: unknown): Promise<boolean> {
	if (!isStaleRemoteResponse(error)) return false;
	if (!(await updated.check())) return false;

	toast.info('The site was updated. Reloading…');
	location.reload();
	return true;
}

const RELOADED_AT = 'stale-build-reloaded-at';

/**
 * Reload a tab whose build is older than the running deploy after any client
 * error. Remote URLs survive a deploy, so an old tab gets a well-formed response
 * in a shape its code no longer reads (JAVASCRIPT-SVELTEKIT-4D, #2678).
 * `updated.current` is set by every remote response's version header. The
 * timestamp stops a loop when the reload is served the same stale page.
 */
export function reloadIfStaleBuild(): boolean {
	if (!updated.current) return false;
	if (Date.now() - Number(readStored('session', RELOADED_AT) ?? 0) < 10_000) return false;
	// With nowhere to keep the timestamp, a reload could loop.
	if (!writeStored('session', RELOADED_AT, String(Date.now()))) return false;
	location.reload();
	return true;
}
