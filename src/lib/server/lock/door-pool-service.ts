import { and, asc, count, eq, gt, isNotNull, isNull, lt } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { lockPoolCode, reservation, type LockPoolCode } from '#lib/server/db/schema/reservation.js';
import { user } from '#lib/server/db/schema/authentication.js';
import {
	addLockUser,
	generateLockCode,
	listLockUsers,
	removeTemporaryUser,
	UtecRateLimitedError
} from './ultraloc-client';
import { lockAuditStatements } from './lock-audit';
import { hasActiveMemberCode } from './member-code-service';
import type { AuditActor } from '#lib/server/audit/audit-service.js';
import { getJson, putJson } from '#lib/server/kv.js';
import { dispatchEmailOnly } from '#lib/server/notification/index.js';
import { membersOwingFees } from '#lib/server/reservation/outstanding-fees.js';
import { doorCodeWithheld } from '#lib/server/reservation/door-code-gate.js';
import { config } from '#lib/server/site-config/site-config-service.js';
import { clubToday } from '#lib/config.js';
import { LOCK_GRACE_MINUTES } from '#lib/utils/door-code-window.js';
import * as env from '$app/env/private';

// Spare door codes (#2120). The lock checks codes itself, so one added while it
// was online still opens the door during an outage. These are type-0 users with
// no lock-side expiry, since an expiry is a change the lock must be online to
// learn: a claimed code works at any hour until its removal reaches the lock.

/** Name on the lock for a spare code. The unmanaged-code list filters on it. */
export const POOL_NAME_PREFIX = 'CMC Door';

const EMPTY_ALERT_KEY = 'ultraloc:poolEmptyAlertedOn';

/** A booking claims its code this long before it starts, as its notice goes out. */
const CLAIM_LEAD_MS = 24 * 60 * 60_000;

/** Codes added per pass. Each takes three U-tec calls and a settle wait. */
const MINTS_PER_PASS = 5;

/** An added code absent from the lock's list for this long was never accepted. */
const LOST_AFTER_MS = 10 * 60_000;

const lockName = (id: string) => `${POOL_NAME_PREFIX} ${id.slice(0, 8)}`;

/** How many spare codes to keep: the `lock.poolSize` setting. 0 is off. */
export async function poolSize(): Promise<number> {
	const n = Math.floor(Number(await config('lock.poolSize')));
	return Number.isFinite(n) && n > 0 ? n : 0;
}

const unclaimed = () => and(isNull(lockPoolCode.claimedAt), isNull(lockPoolCode.removedAt));
const ready = () => and(unclaimed(), isNotNull(lockPoolCode.syncedAt));

async function countWhere(where: ReturnType<typeof and>): Promise<number> {
	const [row] = await db.select({ n: count() }).from(lockPoolCode).where(where);
	return row?.n ?? 0;
}

/** The pool as staff see it. */
export async function poolStatus(): Promise<{ size: number; ready: number; waiting: number }> {
	const [size, held, onLock] = await Promise.all([
		poolSize(),
		countWhere(unclaimed()),
		countWhere(ready())
	]);
	return { size, ready: onLock, waiting: held - onLock };
}

/**
 * Whether bookings draw from the pool now. When not, they get a code of their
 * own, and so when the setting cannot be read. `poolSize` throws then rather
 * than answer 0, which `maintainPool` would take as an order to empty the pool.
 */
export async function poolCovers(): Promise<boolean> {
	try {
		return (await poolSize()) > 0 && (await countWhere(ready())) > 0;
	} catch (err) {
		console.error(`Could not read the spare door codes: ${(err as Error).message}`);
		return false;
	}
}

// ---------------------------------------------------------------------------
// Claims
// ---------------------------------------------------------------------------

/** The live spare code a booking holds, if any. */
export async function poolCodeFor(reservationId: string): Promise<LockPoolCode | null> {
	const [row] = await db
		.select()
		.from(lockPoolCode)
		.where(
			and(eq(lockPoolCode.claimedByReservationId, reservationId), isNull(lockPoolCode.removedAt))
		)
		.limit(1);
	return row ?? null;
}

/** Take a ready code for this booking, or the one it already took. Null when none is ready. */
async function takeCode(reservationId: string, now: Date): Promise<LockPoolCode | null> {
	for (let attempt = 0; attempt < 3; attempt++) {
		const held = await poolCodeFor(reservationId);
		if (held) return held;

		const [candidate] = await db
			.select({ id: lockPoolCode.id })
			.from(lockPoolCode)
			.where(ready())
			.orderBy(asc(lockPoolCode.syncedAt), asc(lockPoolCode.id))
			.limit(1);
		if (!candidate) return null;

		try {
			const [won] = await db
				.update(lockPoolCode)
				.set({ claimedByReservationId: reservationId, claimedAt: now })
				.where(and(eq(lockPoolCode.id, candidate.id), ready()))
				.returning();
			if (won) return won;
		} catch (err) {
			// The unique index: another pass claimed for this booking first.
			if (!(await poolCodeFor(reservationId))) throw err;
		}
	}
	return poolCodeFor(reservationId);
}

/**
 * Give a booking a spare code, written to the lock columns every page and
 * notice reads. Already on the lock, so it is stamped synced. A code of the
 * booking's own still queued for the lock is left to expire with its window:
 * nobody was shown it. Null when none is ready or the booking stopped being
 * confirmed; a code taken for it is then removed by the next pass.
 */
export async function claimPoolCode(
	reservationId: string,
	now: Date = new Date(),
	actor?: AuditActor
): Promise<string | null> {
	const taken = await takeCode(reservationId, now);
	if (!taken) return null;

	const write = db
		.update(reservation)
		.set({
			lockCode: taken.code,
			lockAccessId: taken.lockAccessId,
			lockSyncedAt: now,
			updatedAt: now
		})
		.where(and(eq(reservation.id, reservationId), eq(reservation.status, 'confirmed')))
		.returning({ id: reservation.id });
	const audit = await lockAuditStatements(
		reservationId,
		{ kind: 'assigned', lockAccessId: taken.lockAccessId, syncedAt: now },
		actor
	);
	const [written] = await db.batch([write, ...audit]);
	return written.length > 0 ? taken.code : null;
}

/** A booking owed a code that the pool could not give one. */
export interface UncoveredBooking {
	id: string;
	startsAt: Date;
	endsAt: Date;
	memberName: string;
	/** It has a code of its own on the way, or its member has a standing one. */
	hasOther: boolean;
}

/**
 * Claim a code for each booking starting within a day that has none working.
 * Waiting: a member who owes a fee (#2859) and unpaid teaching time (#3025),
 * who are shown no code. Skipped: tours, and a standing-code holder's own
 * booking; their band's still claims, for a bandmate who arrives first.
 */
export async function claimDueCodes(
	now: Date = new Date(),
	reservationId?: string
): Promise<{ claimed: number; uncovered: UncoveredBooking[] }> {
	const result = { claimed: 0, uncovered: [] as UncoveredBooking[] };
	if ((await poolSize()) === 0) return result;

	const rows = await db
		.select({
			id: reservation.id,
			status: reservation.status,
			bookerType: reservation.bookerType,
			startsAt: reservation.startsAt,
			endsAt: reservation.endsAt,
			lockCode: reservation.lockCode,
			paidAt: reservation.paidAt,
			refundedAt: reservation.refundedAt,
			cashDueCents: reservation.cashDueCents,
			userId: reservation.createdByUserId,
			memberName: user.name
		})
		.from(reservation)
		.innerJoin(user, eq(user.id, reservation.createdByUserId))
		.where(
			and(
				eq(reservation.status, 'confirmed'),
				isNull(reservation.lockSyncedAt),
				isNull(reservation.tourForReservationId),
				lt(reservation.startsAt, new Date(now.getTime() + CLAIM_LEAD_MS)),
				gt(reservation.endsAt, now),
				reservationId ? eq(reservation.id, reservationId) : undefined
			)
		)
		.orderBy(asc(reservation.startsAt));
	if (rows.length === 0) return result;

	const owing = await membersOwingFees(
		rows.map((r) => r.userId),
		now
	);
	for (const row of rows) {
		if (owing.has(row.userId) || doorCodeWithheld(row)) continue;
		const standing = await hasActiveMemberCode(row.userId);
		if (standing && row.bookerType !== 'group') continue;

		if (await claimPoolCode(row.id, now)) result.claimed++;
		else result.uncovered.push({ ...row, hasOther: standing || row.lockCode !== null });
	}
	if (result.uncovered.length > 0) await alertPoolEmpty(now);
	return result;
}

/** One email a day while bookings find the pool empty. Silent until it first fills. */
async function alertPoolEmpty(now: Date): Promise<void> {
	try {
		if ((await countWhere(isNotNull(lockPoolCode.syncedAt))) === 0) return;
		const today = clubToday(now);
		if ((await getJson<string>(EMPTY_ALERT_KEY)) === today) return;
		await putJson(EMPTY_ALERT_KEY, today);

		await dispatchEmailOnly({
			type: 'lock_pool_empty',
			toEmail: env.STAFF_CONTACT_EMAIL ?? 'staff@corvmc.org',
			email: {
				subject: 'No spare door codes left',
				heading: 'No spare door codes left',
				paragraphs: [
					{
						text: 'A booking in the next day needed a door code and no spare was left. It gets a code of its own instead, which works only once the lock is online to receive it.'
					},
					{
						text: 'More spares are added when the lock is online. To cover a longer outage, raise the number kept in Building access.'
					}
				],
				cta: { url: '/staff/reservations/settings/building-access', label: 'Open building access' }
			}
		});
	} catch (err) {
		console.error(`Failed to send the empty-pool alert: ${(err as Error).message}`);
	}
}

// ---------------------------------------------------------------------------
// Upkeep
// ---------------------------------------------------------------------------

/**
 * Keep the pool at its size: confirm added codes the lock now holds, remove
 * spent and surplus ones, then add what is missing. Run by the daily job and
 * by each 15-minute pass while the lock is online.
 */
export async function maintainPool(errors: string[], now: Date = new Date()): Promise<void> {
	const live = await db
		.select({
			code: lockPoolCode,
			status: reservation.status,
			endsAt: reservation.endsAt
		})
		.from(lockPoolCode)
		.leftJoin(reservation, eq(reservation.id, lockPoolCode.claimedByReservationId))
		.where(isNull(lockPoolCode.removedAt))
		.orderBy(asc(lockPoolCode.createdAt), asc(lockPoolCode.id));

	const size = await poolSize();
	const graceStart = now.getTime() - LOCK_GRACE_MINUTES * 60_000;
	const spares = live.filter((r) => !r.code.claimedAt);
	const surplus = new Set(spares.slice(size).map((r) => r.code.id));
	const spent = live.filter(
		({ code, status, endsAt }) =>
			surplus.has(code.id) ||
			(code.claimedAt && (!endsAt || status === 'cancelled' || endsAt.getTime() < graceStart))
	);
	const pending = spares.filter((r) => !r.code.syncedAt && !surplus.has(r.code.id));

	let lost = 0;
	if (spent.length > 0 || pending.length > 0) {
		const users = await listLockUsers();
		// By name, which carries our own id: two adds at once can swap lock ids.
		const find = (c: LockPoolCode) => users.find((u) => u.name === lockName(c.id));

		for (const { code } of pending) {
			const found = find(code);
			if (found) {
				await db
					.update(lockPoolCode)
					.set({ lockAccessId: String(found.id), syncedAt: found.syncStatus === 1 ? now : null })
					.where(eq(lockPoolCode.id, code.id));
			} else if (now.getTime() - code.createdAt.getTime() > LOST_AFTER_MS) {
				await db.delete(lockPoolCode).where(eq(lockPoolCode.id, code.id));
				lost++;
			}
		}

		for (const { code } of spent) {
			const found = find(code);
			if (!found) {
				await db.update(lockPoolCode).set({ removedAt: now }).where(eq(lockPoolCode.id, code.id));
				continue;
			}
			// Any other status is a change still queued for the lock; a removal already
			// sent is not sent again.
			if (found.syncStatus !== 1) continue;
			try {
				await removeTemporaryUser(found.id);
			} catch (err) {
				report(errors, `Could not remove spare door code ${code.id}`, err);
			}
		}
	}

	const missing = size - (spares.length - surplus.size - lost);
	for (let i = 0; i < Math.min(missing, MINTS_PER_PASS); i++) {
		// 8 digits: this code works at any hour until it is removed.
		const code = generateLockCode() * 10_000 + generateLockCode();
		// Recorded first, so an add that times out after U-tec took it is found by name.
		const [row] = await db
			.insert(lockPoolCode)
			.values({ code: String(code), createdAt: now })
			.returning({ id: lockPoolCode.id });
		try {
			await addLockUser({ name: lockName(row.id), type: 0, password: code });
		} catch (err) {
			report(errors, 'Could not add a spare door code', err);
			// The rest would fail the same way.
			break;
		}
	}
}

/** A U-tec cooldown is a wait, not a failure: the next pass carries on. */
function report(errors: string[], what: string, err: unknown): void {
	if (err instanceof UtecRateLimitedError) return;
	const msg = `${what}: ${(err as Error).message}`;
	console.error(msg);
	errors.push(msg);
}
