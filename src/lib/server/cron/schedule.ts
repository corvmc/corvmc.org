// Cron dispatch map + runner for the `scheduled` handler in worker.js (the
// wrangler `main` entry). Bundled by wrangler's esbuild OUTSIDE the SvelteKit
// build, so this module must not import `$app`/`$env` or anything else that
// only resolves inside the kit build.
import type { CronCheckIn } from './sentry-check-in';

/**
 * Cron expression → ordered list of /api/cron/* endpoints to run, sequentially,
 * when that trigger fires. Must stay in sync with `[triggers]` in wrangler.toml.
 *
 * The daily batch order is deliberate: generation runs first so freshly
 * generated occurrences are visible to lock provisioning. Reminders are not
 * here: they are a registry drained every 15 minutes (#1186).
 */
export const CRON_SCHEDULE: Record<string, string[]> = {
	// The outbox retries on a 1-minute-and-up backoff, so a 5-minute tick is its floor.
	// lock-job-requested is staff's Run now: a no-op unless someone pressed it.
	'*/5 * * * *': [
		'/api/cron/send-campaigns',
		'/api/cron/send-outbox',
		'/api/cron/lock-job-requested'
	],
	'*/15 * * * *': [
		'/api/cron/auto-complete',
		'/api/cron/complete-shifts',
		'/api/cron/expire-waitlisted',
		'/api/cron/wake-snoozed',
		// Suspensions whose term ended. Every 15 minutes so a member is back
		// within the quarter hour, not the next day (#2552).
		'/api/cron/lift-lapsed-removals',
		// Before reminders: door_code_ready keys on the lockSyncedAt this stamps,
		// so a same-day booking hears on the tick its code lands. Capped per run.
		'/api/cron/lock-sync',
		// Last of the 15-minute jobs: complete-shifts above decides what the
		// feedback ask is owed, so running after it asks a day sooner rather than
		// a day later. Firing once is `reminder_sent`'s job, not the cadence's.
		'/api/cron/reminders',
		// Fills the radio timetable 45 minutes ahead — three passes of slack, so
		// one missed run is inaudible rather than dead air. No-ops while the
		// `cmcRadio` flag is off.
		'/api/cron/schedule-radio',
		// Well inside the 24 hours before cancel-stale-tickets cancels a door
		// sale's pending rows, so a missed webhook is checked in, not lost.
		'/api/cron/sweep-door-sales'
	],
	'0 16 * * *': [
		'/api/cron/generate-recurring-reservations',
		'/api/cron/lock-access',
		'/api/cron/cancel-stale-tickets',
		// The same job for music: a row written pending before the buyer left for
		// Stripe, whose checkout was never completed.
		'/api/cron/sweep-audio-purchases',
		// Held membership gifts (#3514): attach the claimable, remind the rest.
		'/api/cron/sweep-membership-gifts',
		// Seven-year incident retention (#1468). Owns no media.
		'/api/cron/sweep-incidents',
		// Contacts past their retain_until (#2622). Owns no media.
		'/api/cron/sweep-contacts',
		// Tasks that records call for (#2756), for any a write's own sync missed.
		'/api/cron/open-tasks',
		// Free-hour lots past their expiry (#3512): brings the cached balance up to the
		// ledger. Reads are live, so this is hygiene and its place in the order is free.
		'/api/cron/expire-credits',
		// 24-month audit retention (#1376), after the sweep that writes audit rows.
		'/api/cron/sweep-audit-log',
		// Partner venues' feeds onto the gig guide (#1459). Owns no media.
		'/api/cron/import-partner-calendars',
		// Last in the batch: it reads what every job above may have deleted, and
		// nothing downstream depends on its result.
		'/api/cron/sweep-media'
	],
	// Monday, after the daily batch. Reads a closed week and writes nothing, so
	// it has no ordering relationship with anything above it. Weekdays are
	// named: this string is also the Sentry monitor's schedule, and Cloudflare
	// (1 = Sunday) and Sentry (1 = Monday) disagree about numbers.
	'0 17 * * MON': ['/api/cron/reconcile-ledger']
};

/** The Sentry Crons monitor slug a scheduled path checks in under: its basename. */
export function monitorSlug(path: string): string {
	return path.split('/').at(-1) ?? path;
}

export type RetiredMonitor = { retired: string; ref: string };

/**
 * Every slug that has ever had a Sentry monitor. A check-in creates a monitor
 * and nothing removes one, so entries are never deleted: a retired entry
 * records that its monitor still exists in Sentry, disabled. `retired` is
 * YYYY-MM-DD and `ref` the PR or issue that retired it. Retiring a job is a
 * manual Sentry step: docs/architecture/operations-manual.md#retiring-a-cron-job
 */
export const CRON_MONITORS: Record<string, 'live' | RetiredMonitor> = {
	'send-campaigns': 'live',
	'send-outbox': 'live',
	'lock-job-requested': 'live',
	'auto-complete': 'live',
	'complete-shifts': 'live',
	'expire-waitlisted': 'live',
	'wake-snoozed': 'live',
	'lift-lapsed-removals': 'live',
	'lock-sync': 'live',
	reminders: 'live',
	'schedule-radio': 'live',
	'sweep-door-sales': 'live',
	'generate-recurring-reservations': 'live',
	'lock-access': 'live',
	'cancel-stale-tickets': 'live',
	'sweep-audio-purchases': 'live',
	'sweep-membership-gifts': 'live',
	'sweep-incidents': 'live',
	'sweep-contacts': 'live',
	'open-tasks': 'live',
	'expire-credits': 'live',
	'sweep-audit-log': 'live',
	'import-partner-calendars': 'live',
	'sweep-media': 'live',
	'reconcile-ledger': 'live',
	'shift-feedback': { retired: '2026-09-17', ref: '#1198' },
	'reservation-reminders': { retired: '2026-09-17', ref: '#1198' },
	'shift-reminders': { retired: '2026-09-17', ref: '#1198' },
	'confirmation-reminders': { retired: '2026-09-17', ref: '#1198' },
	'cancel-unconfirmed': { retired: '2026-11-09', ref: '#2502' }
};

export interface CronEnv {
	ORIGIN: string;
	CRON_SECRET?: string;
	/** Sentry Crons monitor environment; defaults to 'production' in the reporter. */
	SENTRY_ENVIRONMENT?: string;
}

export interface CronJobResult {
	path: string;
	ok: boolean;
	status?: number;
	error?: string;
}

/**
 * Run every job mapped to `cron`, in order, by POSTing to the endpoint through
 * `fetcher` (in production: the generated worker's own `fetch` export — an
 * in-process call, not a network request). A failing job is logged and does not
 * stop the jobs after it.
 *
 * When a `checkIn` reporter is provided (see sentry-check-in.ts), each job is
 * bracketed with Sentry Crons check-ins — in_progress before, ok/error after,
 * paired by the id the opening check-in returns — so Sentry can alert on
 * missed and failed runs. The monitor slug is `monitorSlug(path)`.
 *
 * The request URL must use the real `env.ORIGIN`: the generated worker caches
 * its origin from the first request URL it sees, and on a cold start the
 * scheduled invocation can be that first request.
 */
/**
 * Per-job ceiling. Below the 15-minute Workers cron cap so a stuck job fails its
 * own check-in instead of taking the rest of the batch down with it.
 */
const JOB_TIMEOUT_MS = 5 * 60_000;

export async function runScheduledJobs(
	cron: string,
	env: CronEnv,
	fetcher: (request: Request) => Promise<Response>,
	checkIn?: CronCheckIn
): Promise<CronJobResult[]> {
	const paths = CRON_SCHEDULE[cron];
	if (!paths) {
		console.warn(`[cron] no jobs mapped for expression "${cron}"`);
		return [];
	}

	const results: CronJobResult[] = [];
	for (const path of paths) {
		const slug = monitorSlug(path);
		const checkInId = await checkIn?.({ slug, status: 'in_progress', cron });
		let result: CronJobResult | undefined;
		try {
			const response = await fetcher(
				new Request(`${env.ORIGIN}${path}`, {
					method: 'POST',
					// The content type is not for the handler, which reads no body. Kit 3
					// refuses a POST with no Origin and no content type as cross-site.
					headers: {
						authorization: `Bearer ${env.CRON_SECRET ?? ''}`,
						'content-type': 'application/json'
					},
					// The jobs share one 15-minute wall clock. Unbounded, a single
					// hung job starves every job after it AND their check-ins, which
					// then time out as phantom outages.
					signal: AbortSignal.timeout(JOB_TIMEOUT_MS)
				})
			);
			const body = await response.text();
			if (response.ok) {
				console.log(`[cron] ${path} ${response.status}: ${body}`);
			} else {
				console.error(`[cron] ${path} failed with ${response.status}: ${body}`);
			}
			result = { path, ok: response.ok, status: response.status };
		} catch (err) {
			console.error(`[cron] ${path} threw:`, err);
			result = { path, ok: false, error: err instanceof Error ? err.message : String(err) };
		} finally {
			// In `finally` so an unexpected throw between here and the close still
			// closes the check-in rather than leaving it to time out.
			await checkIn?.({ slug, status: result?.ok ? 'ok' : 'error', checkInId });
		}
		results.push(result);
	}
	return results;
}
