import { db } from '#lib/server/db/index.js';
import { reservation } from '#lib/server/db/schema/reservation.js';
import { user } from '#lib/server/db/schema/authentication.js';
import { and, eq, isNull, isNotNull, gt, gte, lt, or } from 'drizzle-orm';
import { buildDateInTz, startOfNextDay } from '#lib/server/reservation/timezone.js';
import {
	createTemporaryUser,
	removeTemporaryUser,
	updateLockUser,
	listLockUsers,
	getLockUser,
	queryDeviceHealth,
	UtecRateLimitedError,
	generateLockCode,
	lockDateTime,
	type LockDeviceHealth
} from './ultraloc-client';
import { maintainFallbackCode } from './fallback-code-service';
import {
	claimDueCodes,
	claimPoolCode,
	maintainPool,
	poolCodeFor,
	poolCovers
} from './door-pool-service';
import { lockAuditEntry, lockAuditStatements, recordLockAudit } from './lock-audit';
import {
	currentActor,
	auditEntryStatement,
	type AuditActor
} from '#lib/server/audit/audit-service.js';
import { doorCodeWindow } from '#lib/utils/door-code-window.js';
import { hasActiveMemberCode, reconcileMemberCodeSync } from './member-code-service';
import { getJson, putJson } from '#lib/server/kv.js';
import { dispatchEmailOnly } from '#lib/server/notification/index.js';
import * as env from '$app/env/private';
import { DEFAULT_TIMEZONE, BOOKING_LEAD_DAYS } from '#lib/config.js';

// ---------------------------------------------------------------------------
// LockService — provision and clean up Ultraloc temporary users
// ---------------------------------------------------------------------------

/**
 * KV key holding the last health reading, so alerts are edge-triggered.
 *
 * KV rather than site-config: this is a cached observation, not a setting, and
 * `getConfigsByPrefix('integration.utec')` backs the credentials form — a
 * health reading has no business appearing there. Sits beside `ultraloc:token`.
 */
const LAST_ONLINE_KEY = 'ultraloc:lastSeenOnline';

/**
 * KV key holding the last run's outcome, so staff can see whether the batch
 * worked without a shell. Sits beside the other `ultraloc:` keys.
 */
const LAST_RUN_KEY = 'ultraloc:lastJobRun';

/** KV key holding when a reading last found the lock online: the sidebar's "last seen". */
const LAST_ONLINE_AT_KEY = 'ultraloc:lastOnlineAt';

/** The last health reading, from KV: no call to U-tec. `online` is null before the first. */
export async function getLockStatus(): Promise<{
	online: boolean | null;
	lastOnlineAt: string | null;
}> {
	const [online, lastOnlineAt] = await Promise.all([
		getJson<boolean>(LAST_ONLINE_KEY),
		getJson<string>(LAST_ONLINE_AT_KEY)
	]);
	return { online: online ?? null, lastOnlineAt: lastOnlineAt ?? null };
}

/** What one run of the daily job did. */
export interface LockJobSummary {
	provisioned: number;
	cleaned: number;
	confirmed: number;
	online: boolean | null;
	/** Whether a break-glass code is confirmed on the lock right now. */
	fallbackActive: boolean;
	/** Failures that fail the run: the cron returns 500 and Sentry alerts. */
	errors: string[];
	/**
	 * Failures the next run retries by itself, logged without failing the run:
	 * one U-tec read or delete of a single lock user (cleanup, member-code sync
	 * confirmation). Absent on runs recorded before #3277.
	 */
	warnings: string[];
}

/** A run as stored. `at` is an ISO string because KV holds JSON, not Dates. */
export interface LockJobRun extends LockJobSummary {
	at: string;
	/** Who pressed Run now, or null for the scheduled batch. */
	triggeredBy: string | null;
}

/** The last run of the daily job, scheduled or manual. */
export async function getLastLockJobRun(): Promise<LockJobRun | null> {
	return getJson<LockJobRun>(LAST_RUN_KEY);
}

/**
 * Run the daily lock job: check the lock is reachable, clean up yesterday's
 * access, provision today's, then confirm which codes have actually landed.
 *
 * An offline lock is reported but does not stop the run. Writes are queued in
 * U-tec's cloud and pushed down when the lock reconnects, so provisioning into
 * an outage is still worth doing — it is only the *promise* that a code works
 * that has to wait for `reconcileSyncState`.
 */
export async function runDailyLockJob(triggeredBy: string | null = null): Promise<LockJobSummary> {
	const errors: string[] = [];
	const warnings: string[] = [];

	// Each step is guarded here, once, so a throw in any of them — however deep —
	// is recorded and the next step still runs. Door codes must not depend on
	// every step remembering its own try.
	async function step<T>(name: string, fallback: T, fn: () => Promise<T>): Promise<T> {
		try {
			return await fn();
		} catch (err) {
			const msg = `${name} failed: ${(err as Error).message}`;
			console.error(msg);
			errors.push(msg);
			return fallback;
		}
	}

	const online = await step('Lock health check', null, () => checkDeviceHealth(errors));
	let cleaned = await step('Cleanup', 0, () => cleanupPreviousDayAccess(errors, warnings));
	await step('Spare codes', undefined, () => maintainPool(errors));
	const provisioned = await step('Provisioning', 0, () => provisionDailyAccess(errors));
	const confirmed =
		(await step('Sync reconciliation', 0, () => reconcileSyncState(errors))) +
		(await step('Member code sync', 0, () => reconcileMemberCodeSync(warnings)));
	await step('Spare code claims', 0, () => claimSpareCodes(errors));
	cleaned += await step('Cancelled-booking sweep', 0, () => revokeCancelledAccess(errors));
	const fallback = await step('Fallback code', { active: null, rotated: false }, () =>
		maintainFallbackCode(errors)
	);

	const summary: LockJobSummary = {
		provisioned,
		cleaned,
		confirmed,
		online,
		fallbackActive: fallback.active !== null,
		errors,
		warnings
	};

	// Recorded whatever happened: a run that failed is the one worth seeing, and
	// a failure to record it must not fail the run.
	try {
		await putJson<LockJobRun>(LAST_RUN_KEY, {
			...summary,
			at: new Date().toISOString(),
			triggeredBy
		});
	} catch (err) {
		console.error(`Failed to record the lock job run: ${(err as Error).message}`);
	}

	return summary;
}

/**
 * Read the lock's health and tell staff when it goes offline.
 *
 * Edge-triggered against the last reading in site-config: a week-long outage
 * should be one email, not seven identical ones. Returns null when the health
 * check itself failed, which is not the same as the lock being offline.
 */
async function checkDeviceHealth(errors: string[]): Promise<boolean | null> {
	let health: Awaited<ReturnType<typeof queryDeviceHealth>>;
	try {
		health = await queryDeviceHealth();
	} catch (err) {
		const msg = `Failed to read lock health: ${(err as Error).message}`;
		console.error(msg);
		errors.push(msg);
		return null;
	}

	// Absent means we have never looked; treat that as "was online" so the first
	// run during an outage still alerts.
	const previous = (await getJson<boolean>(LAST_ONLINE_KEY)) ?? true;
	await putJson(LAST_ONLINE_KEY, health.online);
	if (health.online) await putJson(LAST_ONLINE_AT_KEY, new Date().toISOString());

	if (!health.online) {
		errors.push(
			'Lock is offline — door codes are queued but will not reach it until it reconnects'
		);
		if (previous) await notifyStaffLockOffline(health);
	}

	return health.online;
}

async function notifyStaffLockOffline(health: LockDeviceHealth): Promise<void> {
	try {
		await dispatchEmailOnly({
			type: 'lock_offline',
			toEmail: env.STAFF_CONTACT_EMAIL ?? 'staff@corvmc.org',
			email: {
				subject: 'The practice space lock is offline',
				heading: 'Door lock unreachable',
				paragraphs: [
					{
						text: 'U-tec reports the lock as offline. Door codes are still being issued, but they are queued in U-tec’s cloud and will not open the door until the lock reconnects. Members with a booking today may not be able to get in.'
					},
					{ text: 'Most often this is the building’s internet rather than the lock itself.' }
				],
				details: [
					{ label: 'Lock state (last known)', value: health.lockState ?? 'unknown' },
					{
						label: 'Battery (last known)',
						value: health.batteryLevel === null ? 'unknown' : `${health.batteryLevel} of 5`
					}
				],
				cta: { url: '/staff/reservations/settings/building-access', label: 'Open building access' }
			}
		});
	} catch (err) {
		// An alert that cannot be sent must not take the job down with it.
		console.error(`Failed to send lock-offline alert: ${(err as Error).message}`);
	}
}

/**
 * Promote issued codes to "known good".
 *
 * U-tec accepts every write into a cloud queue and acks it identically whether
 * the lock is reachable or not, so an `add` succeeding says nothing. Only
 * `sync_status` on the user itself says the code is on the device — that is
 * what `lockSyncedAt` records, and what the member-facing surfaces key on.
 * `list` carries it on every row, so one call answers for every booking.
 */
async function reconcileSyncState(errors: string[], upcoming?: { now: Date }): Promise<number> {
	let count = 0;

	const outstanding = and(
		eq(reservation.status, 'confirmed'),
		isNotNull(reservation.lockAccessId),
		isNull(reservation.lockSyncedAt)
	);
	const rows = await db
		.select({ id: reservation.id, lockAccessId: reservation.lockAccessId })
		.from(reservation)
		.where(
			upcoming
				? and(
						outstanding,
						lt(reservation.startsAt, provisioningWindow(upcoming.now).end),
						gt(reservation.endsAt, upcoming.now)
					)
				: outstanding
		);
	if (rows.length === 0) return 0;

	const synced = new Set(
		(await listLockUsers()).filter((u) => u.syncStatus === 1).map((u) => String(u.id))
	);

	for (const row of rows) {
		if (!synced.has(String(row.lockAccessId))) continue;
		try {
			await db
				.update(reservation)
				.set({ lockSyncedAt: new Date(), updatedAt: new Date() })
				.where(eq(reservation.id, row.id));
			count++;
		} catch (err) {
			const msg = `Failed to confirm lock sync for reservation ${row.id}: ${(err as Error).message}`;
			console.error(msg);
			errors.push(msg);
		}
	}

	return count;
}

/** What one 15-minute pass did, and why it made no U-tec reads if it did not. */
export interface UpcomingSyncResult {
	confirmed: number;
	errors: string[];
	skipped?: 'lock-offline' | 'rate-limited';
	/** Bookings given a spare code; absent while the pool is off. */
	claimed?: number;
}

/**
 * The 15-minute pass of `reconcileSyncState`: only bookings inside the
 * booking lead window that have not ended. `door_code_ready` keys on the
 * `lockSyncedAt` this stamps. Never throws, so it cannot fail its batch.
 *
 * An offline lock or a U-tec cooldown is a skip, not an error: nothing can
 * sync, and the daily lock-access run is the one that alerts on an outage.
 * Spare codes are claimed either way, since they are already on the lock.
 */
export async function reconcileUpcomingSync(now = new Date()): Promise<UpcomingSyncResult> {
	const result = await confirmUpcomingSync(now);
	try {
		const claimed = await claimSpareCodes(result.errors, now);
		return claimed > 0 ? { ...result, claimed } : result;
	} catch (err) {
		const msg = `Spare code claims failed: ${(err as Error).message}`;
		console.error(msg);
		return { ...result, errors: [...result.errors, msg] };
	}
}

async function confirmUpcomingSync(now: Date): Promise<UpcomingSyncResult> {
	const errors: string[] = [];
	try {
		if (!(await queryDeviceHealth()).online) {
			return { confirmed: 0, errors, skipped: 'lock-offline' };
		}
		const confirmed = await reconcileSyncState(errors, { now });
		await maintainPool(errors, now);
		return { confirmed, errors };
	} catch (err) {
		if (err instanceof UtecRateLimitedError) {
			return { confirmed: 0, errors, skipped: 'rate-limited' };
		}
		const msg = `Sync reconciliation failed: ${(err as Error).message}`;
		console.error(msg);
		return { confirmed: 0, errors: [...errors, msg] };
	}
}

/**
 * Create Ultraloc temporary users for confirmed reservations starting inside
 * `BOOKING_LEAD_DAYS` that don't already have lock access.
 *
 * The window used to be a single day, which left no slack at all: the job runs
 * once each morning, so a lock that was offline then meant a member with a
 * booking that evening had a code queued in U-tec's cloud and no way in. Over
 * `BOOKING_LEAD_DAYS` the queue has days to drain instead of hours.
 *
 * The probe that prompted this measured 22 users on the lock, only four of them
 * temporary, so a three-day window is nowhere near the device's ceiling —
 * especially now a member holding a standing code is skipped entirely.
 */
async function provisionDailyAccess(errors: string[]): Promise<number> {
	// Each booking claims a spare a day before it starts instead (#2120).
	if (await poolCovers()) return 0;

	const { start: dayStart, end: windowEnd } = provisioningWindow();

	const rows = await db
		.select({
			id: reservation.id,
			startsAt: reservation.startsAt,
			endsAt: reservation.endsAt,
			createdByUserId: reservation.createdByUserId,
			memberName: user.name
		})
		.from(reservation)
		.innerJoin(user, eq(reservation.createdByUserId, user.id))
		.where(
			and(
				eq(reservation.status, 'confirmed'),
				isNull(reservation.lockCode),
				isNull(reservation.tourForReservationId),
				gte(reservation.startsAt, dayStart),
				lt(reservation.startsAt, windowEnd)
			)
		);

	let count = 0;

	for (const row of rows) {
		try {
			// A member with a standing door code can already get in. Issuing a
			// second code per booking would only consume the lock's finite user
			// table for no gain.
			if (await hasActiveMemberCode(row.createdByUserId)) continue;

			if ((await provisionAccessFor(row)) !== null) count++;
		} catch (err) {
			const msg = `Failed to provision lock access for reservation ${row.id}: ${(err as Error).message}`;
			console.error(msg);
			errors.push(msg);
		}
	}

	return count;
}

/**
 * Give bookings starting within a day a spare code (#2120). One the pool could
 * not cover gets a code of its own, unless it has another way in: that code
 * works once the lock receives it, and the break-glass code covers the wait.
 */
async function claimSpareCodes(
	errors: string[],
	now = new Date(),
	reservationId?: string
): Promise<number> {
	const { claimed, uncovered } = await claimDueCodes(now, reservationId);
	for (const row of uncovered) {
		if (row.hasOther) continue;
		try {
			await provisionAccessFor(row);
		} catch (err) {
			if (err instanceof UtecRateLimitedError) break;
			const msg = `Failed to provision lock access for reservation ${row.id}: ${(err as Error).message}`;
			console.error(msg);
			errors.push(msg);
		}
	}
	return claimed;
}

/**
 * Bookings starting in here should already hold a code: from the start of today
 * in club time through `BOOKING_LEAD_DAYS` past the end of it. Shared by
 * the daily job and every path that mints outside it, so they cannot disagree.
 */
function provisioningWindow(now = new Date()): { start: Date; end: Date } {
	const tz = DEFAULT_TIMEZONE;
	const todayStr = now.toLocaleDateString('en-CA', { timeZone: tz });
	return {
		start: buildDateInTz(todayStr, '00:00', tz),
		end: new Date(startOfNextDay(todayStr, tz).getTime() + BOOKING_LEAD_DAYS * 24 * 60 * 60_000)
	};
}

/**
 * Mint the door code for a booking the moment it is confirmed.
 *
 * Best-effort, and never throws: the member is waiting on the confirm, U-tec is
 * a third party, and the daily job picks up anything missed here. Applies the
 * daily job's own rules — inside the window, no code yet, no standing code — so
 * confirming early changes when a code appears, never how many exist.
 */
export async function provisionOnConfirm(reservationId: string): Promise<boolean> {
	try {
		const [row] = await db
			.select({
				id: reservation.id,
				status: reservation.status,
				startsAt: reservation.startsAt,
				endsAt: reservation.endsAt,
				lockCode: reservation.lockCode,
				tourForReservationId: reservation.tourForReservationId,
				createdByUserId: reservation.createdByUserId,
				memberName: user.name
			})
			.from(reservation)
			.innerJoin(user, eq(reservation.createdByUserId, user.id))
			.where(eq(reservation.id, reservationId))
			.limit(1);

		if (!row || row.status !== 'confirmed' || row.lockCode) return false;
		// Someone lets the member in for a tour, so it never holds a code (#3511).
		if (row.tourForReservationId) return false;

		const { start, end } = provisioningWindow();
		if (row.startsAt < start || row.startsAt >= end) return false;

		if (await poolCovers()) return (await claimSpareCodes([], new Date(), row.id)) > 0;

		if (await hasActiveMemberCode(row.createdByUserId)) return false;

		return (await provisionAccessFor(row)) !== null;
	} catch (err) {
		console.error(
			`Failed to provision lock access on confirm for reservation ${reservationId}: ${(err as Error).message}`
		);
		return false;
	}
}

/**
 * Re-issue door access for one booking on demand.
 *
 * The staff lever for a booking the daily job could not provision — otherwise
 * the only recourse is waiting for tomorrow's run. Errors are returned rather
 * than thrown so the page can say what went wrong.
 */
export async function reprovisionAccessFor(row: {
	id: string;
	startsAt: Date;
	endsAt: Date;
	memberName: string;
	code?: number;
}): Promise<{ ok: boolean; code?: number; error?: string }> {
	try {
		const spare = (await poolCodeFor(row.id)) !== null || (await poolCovers());
		const claimed = spare ? await claimPoolCode(row.id, new Date(), currentActor()) : null;
		if (claimed) return { ok: true, code: Number(claimed) };
		const code = await provisionAccessFor(row, currentActor());
		if (code === null) return { ok: false, error: 'Reservation is not confirmed' };
		return { ok: true, code };
	} catch (err) {
		return { ok: false, error: (err as Error).message };
	}
}

/**
 * One reservation's worth of provisioning: mint a code, open the window, record it.
 * The caller's read may be stale (a deferred listener, a slow daily run), so status
 * is read again before the add and after it is recorded. Null when the booking
 * stopped being confirmed: no add, or the add removed again.
 */
async function provisionAccessFor(
	row: {
		id: string;
		startsAt: Date;
		endsAt: Date;
		memberName: string;
		code?: number;
	},
	actor?: AuditActor
): Promise<number | null> {
	if (!(await isConfirmed(row.id))) return null;

	const code = row.code ?? generateLockCode();

	let lockAccessId: number | null;
	try {
		lockAccessId = await createTemporaryUser({
			name: row.memberName,
			startTime: row.startsAt,
			endTime: row.endsAt,
			code
		});
	} catch (err) {
		await recordLockAudit(row.id, { kind: 'failed', stage: 'issue', lockAccessId: null }, actor);
		throw err;
	}
	const accessId = lockAccessId === null ? null : String(lockAccessId);

	// lockSyncedAt stays null: the add is queued in U-tec's cloud and only
	// reaches the lock when the lock is next online. The reconciliation pass is
	// what promotes it to "known good".
	// One batch with the audit row, so a code on the booking always has its record.
	const write = db
		.update(reservation)
		.set({
			lockCode: String(code),
			lockAccessId: accessId,
			lockSyncedAt: null,
			updatedAt: new Date()
		})
		.where(eq(reservation.id, row.id));
	const audit = await lockAuditStatements(
		row.id,
		{ kind: 'assigned', lockAccessId: accessId, syncedAt: null },
		actor
	);
	await db.batch([write, ...audit]);

	// Recorded before this read, so a cancel landing after it has a code to revoke.
	if (await isConfirmed(row.id)) return code;

	await removeHeldAccess({
		id: row.id,
		startsAt: row.startsAt,
		lockCode: String(code),
		lockAccessId: accessId
	});
	return null;
}

async function isConfirmed(reservationId: string): Promise<boolean> {
	const [row] = await db
		.select({ status: reservation.status })
		.from(reservation)
		.where(eq(reservation.id, reservationId))
		.limit(1);
	return row?.status === 'confirmed';
}

// ---------------------------------------------------------------------------
// syncAccessWindow — follow a booking that moved
// ---------------------------------------------------------------------------

/**
 * Re-point the lock at a reservation whose window has changed.
 *
 * Two cases, and the daily cron covers neither:
 *
 * - **No code yet, and the booking now starts inside the window.**
 *   `provisionDailyAccess` runs once, in the morning. A show moved into the
 *   window after that has already been passed over, so mint here.
 * - **A code already issued, and the window moved.** The lock enforces access
 *   through the temporary user's `daterange`, which still pins the old window:
 *   push a show later and the code stops working at the old end time. Re-point
 *   that user at the new window, keeping the **same code** — staff have already
 *   been told what it is.
 *
 * When `lockAccessId` is known the re-point is a single `update`, which leaves
 * the member's code untouched on the lock. Rows provisioned before the id was
 * recorded fall back to deleting the old user and re-adding it.
 *
 * Errors are collected, not thrown: a lock outage must not fail the booking
 * change that prompted it.
 */
export async function syncAccessWindow(
	reservationId: string,
	previousStartsAt: Date,
	previousEndsAt: Date
): Promise<{ synced: boolean; errors: string[] }> {
	const errors: string[] = [];

	const [row] = await db
		.select({
			id: reservation.id,
			status: reservation.status,
			startsAt: reservation.startsAt,
			endsAt: reservation.endsAt,
			lockCode: reservation.lockCode,
			lockAccessId: reservation.lockAccessId,
			tourForReservationId: reservation.tourForReservationId,
			createdByUserId: reservation.createdByUserId,
			memberName: user.name
		})
		.from(reservation)
		.innerJoin(user, eq(reservation.createdByUserId, user.id))
		.where(eq(reservation.id, reservationId))
		.limit(1);

	if (!row || row.status !== 'confirmed') return { synced: false, errors };
	if (row.tourForReservationId) return { synced: false, errors };

	const unmoved =
		row.startsAt.getTime() === previousStartsAt.getTime() &&
		row.endsAt.getTime() === previousEndsAt.getTime();

	// --- Nothing provisioned yet -------------------------------------------
	if (!row.lockCode) {
		// Beyond the window, a later run of the daily job picks it up.
		const { start, end } = provisioningWindow();
		if (row.startsAt < start || row.startsAt >= end) return { synced: false, errors };

		try {
			if (await poolCovers()) {
				return { synced: (await claimSpareCodes(errors, new Date(), row.id)) > 0, errors };
			}
			// A standing member code already opens the door, as in the other mint paths.
			if (await hasActiveMemberCode(row.createdByUserId)) return { synced: false, errors };
			return { synced: (await provisionAccessFor(row)) !== null, errors };
		} catch (err) {
			const msg = `Failed to provision lock access for reservation ${row.id}: ${(err as Error).message}`;
			console.error(msg);
			errors.push(msg);
			return { synced: false, errors };
		}
	}

	if (unmoved) return { synced: false, errors };

	// A spare code has no window on the lock, so there is nothing to move.
	if (await poolCodeFor(row.id)) return { synced: true, errors };

	// --- A code is live against the old window ------------------------------
	// Preferred path: re-point the existing lock user in place. The member keeps
	// the same code and we never have a moment with no user on the lock.
	if (row.lockAccessId) {
		try {
			const { opensAt, closesAt } = doorCodeWindow(row);
			await updateLockUser(Number(row.lockAccessId), {
				daterange: [lockDateTime(opensAt), lockDateTime(closesAt)]
			});
			await db
				.update(reservation)
				.set({ lockSyncedAt: null, updatedAt: new Date() })
				.where(eq(reservation.id, row.id));
			return { synced: true, errors };
		} catch (err) {
			// Fall through to delete-and-re-add rather than leaving the member
			// pointed at the old window.
			const msg = `Failed to re-point lock access for reservation ${row.id}: ${(err as Error).message}`;
			console.error(msg);
			errors.push(msg);
		}
	}

	// Legacy rows have no id, so the old user has to be found by its window.
	try {
		const previousStart = lockDateTime(previousStartsAt);

		for (const u of await listLockUsers()) {
			if (u.type !== 2) continue;
			const detail = await getLockUser(u.id);
			if (detail?.daterange?.[0] !== previousStart) continue;
			await removeTemporaryUser(u.id);
		}
	} catch (err) {
		// Fall through and re-add anyway: a duplicate window on the lock is
		// recoverable by the daily cleanup, a member locked out is not.
		const msg = `Failed to remove stale lock access for reservation ${row.id}: ${(err as Error).message}`;
		console.error(msg);
		errors.push(msg);
	}

	try {
		const code = await provisionAccessFor({ ...row, code: Number(row.lockCode) });
		return { synced: code !== null, errors };
	} catch (err) {
		const msg = `Failed to re-provision lock access for reservation ${row.id}: ${(err as Error).message}`;
		console.error(msg);
		errors.push(msg);
		return { synced: false, errors };
	}
}

/** Stale codes cleared per `db.batch`: two statements each. */
const CLEAR_CHUNK = 25;

/**
 * Remove expired temporary lock users and clear stale door codes.
 *
 * The lock enforces access via each temporary user's daterange, so we delete
 * any temporary user (type 2) whose window has fully passed, then null out the
 * door code on yesterday's reservations for DB hygiene. The two steps are
 * independent — a failure in one does not block the other.
 *
 * The window has to come from `getLockUser`, not from the list row: `list`
 * returns only `{id, name, type, status, sync_status}`. Filtering the list rows
 * on `daterange` — which is what this did until #637 — skipped every user, so
 * nothing was ever deleted and temporary users from months earlier were still
 * on the lock.
 *
 * Only type-2 users are touched. Type-0 users are members' persistent door
 * codes, granted by hand, and deleting one locks a real person out.
 */
async function cleanupPreviousDayAccess(errors: string[], warnings: string[]): Promise<number> {
	const tz = DEFAULT_TIMEZONE;
	const now = new Date();

	let count = 0;

	// --- Lock side: delete expired temporary users ---------------------------
	try {
		const users = await listLockUsers();

		for (const u of users) {
			if (u.type !== 2) continue;

			// A failed read or delete is a warning, not an error: the next run
			// re-lists every type-2 user and retries, and the lock enforces each
			// user's window meanwhile (#3277, #3333).
			let end: Date;
			try {
				const detail = await getLockUser(u.id);
				if (!detail?.daterange) continue;
				const [datePart, timePart] = detail.daterange[1].split(' ');
				end = buildDateInTz(datePart, timePart, tz);
			} catch (err) {
				const msg = `Failed to read lock user ${u.id}: ${(err as Error).message}`;
				console.warn(msg);
				warnings.push(msg);
				continue;
			}
			if (end >= now) continue;

			try {
				await removeTemporaryUser(u.id);
				count++;
			} catch (err) {
				const msg = `Failed to remove expired lock user ${u.id}: ${(err as Error).message}`;
				console.warn(msg);
				warnings.push(msg);
			}
		}
	} catch (err) {
		const msg = `Failed to list lock users for cleanup: ${(err as Error).message}`;
		console.error(msg);
		errors.push(msg);
	}

	// --- DB hygiene: clear codes on reservations that have been and gone ------
	// Anything before today, not yesterday specifically. The one-day window meant
	// a code the job missed once — because the lock was unreachable that morning
	// — was never cleared again, and it is the wrong shape now that provisioning
	// looks days ahead rather than one.
	try {
		const todayStr = now.toLocaleDateString('en-CA', { timeZone: tz });
		const todayStart = buildDateInTz(todayStr, '00:00', tz);

		// Each clear is batched with its audit row; chunked to keep a backlog's
		// first run inside D1's statement limits.
		const stale = await db
			.select({
				id: reservation.id,
				startsAt: reservation.startsAt,
				endsAt: reservation.endsAt,
				createdByUserId: reservation.createdByUserId,
				memberName: user.name,
				lockAccessId: reservation.lockAccessId
			})
			.from(reservation)
			.leftJoin(user, eq(user.id, reservation.createdByUserId))
			.where(and(isNotNull(reservation.lockCode), lt(reservation.startsAt, todayStart)));
		for (let i = 0; i < stale.length; i += CLEAR_CHUNK) {
			const statements = stale.slice(i, i + CLEAR_CHUNK).flatMap((row) => [
				db
					.update(reservation)
					.set({ lockCode: null, lockAccessId: null, lockSyncedAt: null, updatedAt: new Date() })
					.where(and(eq(reservation.id, row.id), isNotNull(reservation.lockCode))),
				auditEntryStatement(
					lockAuditEntry(row, { kind: 'cleared', lockAccessId: row.lockAccessId, reason: 'ended' })
				)
			]);
			await db.batch(statements as [(typeof statements)[0], ...typeof statements]);
		}
	} catch (err) {
		const msg = `Failed to clear stale door codes: ${(err as Error).message}`;
		console.error(msg);
		errors.push(msg);
	}

	return count;
}

// ---------------------------------------------------------------------------
// revokeAccessFor — a cancelled booking's code stops opening the door
// ---------------------------------------------------------------------------

type HeldAccess = {
	id: string;
	startsAt: Date;
	lockCode: string | null;
	lockAccessId: string | null;
};

/**
 * Delete a booking's lock user, then clear its three lock columns. A row with
 * no `lockAccessId` predates the id being recorded, so its user is found by
 * window start, and by keypad code when `get` returns one. Throws on a lock
 * failure and leaves the columns set, so the daily sweep can retry. A delete
 * that fails on a user already gone counts as removed: a cancel racing a
 * provision can send two.
 */
async function removeHeldAccess(row: HeldAccess): Promise<void> {
	try {
		await removeLockUsers(row);
	} catch (err) {
		await recordLockAudit(row.id, {
			kind: 'failed',
			stage: 'clear',
			lockAccessId: row.lockAccessId
		});
		throw err;
	}

	const write = db
		.update(reservation)
		.set({ lockCode: null, lockAccessId: null, lockSyncedAt: null, updatedAt: new Date() })
		.where(eq(reservation.id, row.id));
	const audit = await lockAuditStatements(row.id, {
		kind: 'cleared',
		lockAccessId: row.lockAccessId,
		reason: 'cancelled'
	});
	await db.batch([write, ...audit]);
}

async function removeLockUsers(row: HeldAccess): Promise<void> {
	if (row.lockAccessId) {
		const id = Number(row.lockAccessId);
		try {
			await removeTemporaryUser(id);
		} catch (err) {
			if ((await getLockUser(id).catch(() => undefined)) !== null) throw err;
		}
	} else {
		const start = lockDateTime(row.startsAt);
		for (const u of await listLockUsers()) {
			if (u.type !== 2) continue;
			const detail = await getLockUser(u.id);
			if (detail?.daterange?.[0] !== start) continue;
			if (detail.password && row.lockCode && detail.password !== row.lockCode) continue;
			await removeTemporaryUser(u.id);
		}
	}
}

/**
 * Revoke the door code of a booking that is no longer confirmed, including one
 * cancelled inside its own window. Never throws: it runs as a
 * `reservation.cancelled` listener, and emittery would reject the emit.
 */
export async function revokeAccessFor(reservationId: string): Promise<boolean> {
	try {
		const [row] = await db
			.select({
				id: reservation.id,
				status: reservation.status,
				startsAt: reservation.startsAt,
				lockCode: reservation.lockCode,
				lockAccessId: reservation.lockAccessId
			})
			.from(reservation)
			.where(eq(reservation.id, reservationId))
			.limit(1);

		if (!row || row.status === 'confirmed') return false;
		if (!row.lockCode && !row.lockAccessId) return false;

		await removeHeldAccess(row);
		return true;
	} catch (err) {
		console.error(
			`Failed to revoke lock access for reservation ${reservationId}: ${(err as Error).message}`
		);
		return false;
	}
}

/**
 * The daily backstop for `revokeAccessFor`: U-tec is often unreachable at
 * cancel time. Ended bookings need no pass here, since the expiry sweep in
 * `cleanupPreviousDayAccess` removes any temporary user past its window.
 */
async function revokeCancelledAccess(errors: string[]): Promise<number> {
	const rows = await db
		.select({
			id: reservation.id,
			startsAt: reservation.startsAt,
			lockCode: reservation.lockCode,
			lockAccessId: reservation.lockAccessId
		})
		.from(reservation)
		.where(
			and(
				eq(reservation.status, 'cancelled'),
				or(isNotNull(reservation.lockCode), isNotNull(reservation.lockAccessId))
			)
		);

	let count = 0;
	for (const row of rows) {
		try {
			await removeHeldAccess(row);
			count++;
		} catch (err) {
			const msg = `Failed to revoke lock access for cancelled reservation ${row.id}: ${(err as Error).message}`;
			console.error(msg);
			errors.push(msg);
		}
	}
	return count;
}

// ---------------------------------------------------------------------------
// One-click self-test — exercise the real st.lockUser command path end to end
// (create → list), beyond the token-only "Test Connection". Issues a temporary
// code valid for a short window so staff can physically try the door.
// ---------------------------------------------------------------------------

const SELF_TEST_NAME = 'CMC Self-Test';

/** How long a self-test code stays usable. The lock enforces this itself. */
const SELF_TEST_MINUTES = 15;

export interface LockSelfTestStep {
	name: 'create' | 'list';
	ok: boolean;
	detail: string;
}

export interface LockSelfTestResult {
	ok: boolean;
	code?: number;
	/** When the issued code stops working (window + the client's grace period). */
	expiresAt?: Date;
	steps: LockSelfTestStep[];
}

/**
 * Issue a short-lived test code and verify the lock command path works.
 *
 * A type-2 temporary user with a real 15-minute window, which is what a
 * reservation gets — the thing actually worth testing. It used to create a
 * type-0 user with no expiry, on the since-disproven suspicion that the
 * schedule fields were what U-tec rejected, so a self-test left a permanent
 * working door code behind unless somebody clicked Revoke.
 *
 * Steps are captured rather than thrown so partial failures still report.
 */
export async function issueLockSelfTest(): Promise<LockSelfTestResult> {
	const steps: LockSelfTestStep[] = [];
	const code = generateLockCode();

	const now = new Date();
	const expiresAt = new Date(now.getTime() + SELF_TEST_MINUTES * 60_000);

	try {
		await createTemporaryUser({
			name: SELF_TEST_NAME,
			startTime: now,
			endTime: expiresAt,
			code
		});
		steps.push({
			name: 'create',
			ok: true,
			detail: `Issued a ${SELF_TEST_MINUTES}-minute test code on the lock.`
		});
	} catch (err) {
		steps.push({ name: 'create', ok: false, detail: (err as Error).message });
		return { ok: false, code, expiresAt, steps };
	}

	try {
		const users = await listLockUsers();
		steps.push({ name: 'list', ok: true, detail: `Lock returned ${users.length} user(s).` });
	} catch (err) {
		steps.push({ name: 'list', ok: false, detail: (err as Error).message });
		return { ok: false, code, expiresAt, steps };
	}

	return { ok: true, code, expiresAt, steps };
}

/** Remove any lingering self-test users from the lock. */
export async function revokeLockSelfTest(): Promise<{ removed: number; errors: string[] }> {
	const errors: string[] = [];
	let removed = 0;

	const users = await listLockUsers();
	for (const u of users) {
		// Match by name only — the self-test now issues a normal (type 0) user.
		if (u.name !== SELF_TEST_NAME) continue;
		try {
			await removeTemporaryUser(u.id);
			removed++;
		} catch (err) {
			errors.push(`Failed to remove self-test user ${u.id}: ${(err as Error).message}`);
		}
	}

	return { removed, errors };
}
