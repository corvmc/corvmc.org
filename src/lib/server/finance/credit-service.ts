import { db } from '#lib/server/db/index.js';
import { containsLiteral } from '#lib/server/db/like.js';
import { user } from '#lib/server/db/schema/authentication.js';
import { creditTransaction } from '#lib/server/db/schema/finance.js';
import { eq, and, sql, gt, gte, lte, asc, desc, or, count, inArray, type SQL } from 'drizzle-orm';
import { paginate, type PaginationInput, type PaginatedResult } from '#lib/server/db/paginate.js';
import { memberRefColumns, toMemberRef } from '#lib/server/entity/refs.js';
import type { MemberRef } from '#lib/types/entity.js';
import { rangeCondition } from '#lib/server/report/range.js';
import { creditTypeConfig, DEFAULT_TIMEZONE } from '#lib/config.js';
import { captureException } from '#lib/server/sentry.js';
import {
	isCreditType,
	type CreditOrigin,
	type CreditType,
	type Credits,
	type TransactionSource
} from '#lib/server/db/schema/finance.js';
import {
	replay,
	liveBalance,
	totalRemaining,
	dueExpiries,
	isLive,
	returnGroups,
	type LedgerRow,
	type Lot,
	type Replay
} from './hour-ledger.js';

/**
 * The credit type whose cached balance is authoritative. Free hours are lots: every
 * write to them states an origin and an expiry (the hour functions below, #3512).
 */
export type EquipmentCreditType = 'equipment_credits';

const creditColumn = {
	equipment_credits: user.creditEquipment
} as const satisfies Record<EquipmentCreditType, unknown>;

// Drizzle's `.set()` keys must be the schema *property* names (e.g. `creditEquipment`),
// not the DB column names exposed by `column.name` (e.g. `credit_equipment`). Passing a
// DB column name produces an UPDATE with an empty SET clause and a SQLite syntax error.
const creditColumnKey = {
	equipment_credits: 'creditEquipment'
} as const satisfies Record<EquipmentCreditType, keyof typeof user.$inferInsert>;

/**
 * Deliberately NOT a `DomainError`, so it stays a 500.
 *
 * Every service that spends credits clamps to the balance first, so this only
 * ever means "someone spent between my read and my write" — a race to retry,
 * not a request the caller can fix, and no 4xx describes that. The one place a
 * human can cause it is the staff credit adjustment form, which answers with a
 * field issue on the amount instead. See `adjustCredits` in users.remote.ts.
 */
export class InsufficientCreditsError extends Error {
	constructor(type: CreditType, requested: number, available: number) {
		super(`Insufficient ${type}: requested ${requested}, available ${available}`);
		this.name = 'InsufficientCreditsError';
	}
}

function assertCreditType(type: string): asserts type is CreditType {
	if (!isCreditType(type)) {
		throw new Error(`Invalid credit type: ${type}`);
	}
}

export async function getBalance(userId: string, creditType: CreditType): Promise<number> {
	const credits = await getAllBalances(userId);
	return credits[creditType] ?? 0;
}

/** Free hours are the live lots as of now; equipment credits are the cached column. */
export async function getAllBalances(userId: string): Promise<Credits> {
	const [row] = await db
		.select({ equipment_credits: user.creditEquipment })
		.from(user)
		.where(eq(user.id, userId))
		.limit(1);

	if (!row) return {};
	const { lots, now } = await getHourLots(userId);
	return { free_hours: liveBalance(lots, now), equipment_credits: row.equipment_credits };
}

// ---------------------------------------------------------------------------
// Equipment credit mutations
//
// Cloudflare D1 has no interactive transactions, so read-modify-write flows use
// optimistic concurrency: read the balance, compute the next value, then write
// it with a compare-and-swap UPDATE that only matches if the balance hasn't
// changed since the read. A concurrent writer makes the CAS match zero rows, so
// we re-read and retry. The single relative-decrement path in deductCredits is
// already race-free and needs no retry.
// ---------------------------------------------------------------------------

const MAX_BALANCE_RETRIES = 5;

type LedgerEntry = { source: TransactionSource; sourceId?: string; description: string };

/**
 * The ledger row for the balance UPDATE just before it in a `db.batch`. It
 * inserts only while `changes()` is non-zero, so a compare-and-swap that
 * matched nothing leaves no row, and the batch commits both writes or neither.
 * `balance_after` is read back from the updated user row.
 */
function ledgerRowIfUpdated(
	userId: string,
	creditType: EquipmentCreditType,
	amount: number,
	ledger: LedgerEntry
) {
	return db.insert(creditTransaction).select((qb) =>
		qb
			.select({
				id: sql<number>`null`.as('id'),
				userId: sql<string>`${user.id}`.as('user_id'),
				creditType: sql<CreditType>`${creditType}`.as('credit_type'),
				amount: sql<number>`${amount}`.as('amount'),
				balanceAfter: sql<number>`${creditColumn[creditType]}`.as('balance_after'),
				source: sql<TransactionSource>`${ledger.source}`.as('source'),
				sourceId: sql<string | null>`${ledger.sourceId ?? null}`.as('source_id'),
				description: sql<string>`${ledger.description}`.as('description'),
				metadata: sql<null>`null`.as('metadata'),
				createdAt: sql<Date>`unixepoch()`.as('created_at'),
				origin: sql<null>`null`.as('origin'),
				expiresAt: sql<null>`null`.as('expires_at'),
				appliesAt: sql<null>`null`.as('applies_at')
			})
			.from(user)
			.where(and(eq(user.id, userId), sql`changes() > 0`))
	);
}

/**
 * Compare-and-swap a user's credit balance and append a matching ledger entry.
 * `computeNext` derives the new balance from the freshly-read current balance.
 * Retries on contention; throws if the user is missing or contention persists.
 */
async function applyBalanceMutation(
	userId: string,
	creditType: EquipmentCreditType,
	computeNext: (current: number) => number,
	ledger: LedgerEntry
): Promise<number> {
	const col = creditColumn[creditType];

	for (let attempt = 0; attempt <= MAX_BALANCE_RETRIES; attempt++) {
		const [row] = await db.select({ balance: col }).from(user).where(eq(user.id, userId)).limit(1);

		if (!row) throw new Error(`User ${userId} not found`);

		const current = row.balance;
		const next = computeNext(current);

		// CAS: only write if the balance is still what we read.
		const [updated] = await db.batch([
			db
				.update(user)
				.set({ [creditColumnKey[creditType]]: next })
				.where(and(eq(user.id, userId), eq(col, current)))
				.returning({ balance: col }),
			ledgerRowIfUpdated(userId, creditType, next - current, ledger)
		]);

		if (updated.length === 0) continue; // balance changed concurrently — retry

		return next;
	}

	throw new Error(
		`Credit update for ${userId} failed after ${MAX_BALANCE_RETRIES} retries due to contention`
	);
}

export async function addCredits(
	userId: string,
	creditType: EquipmentCreditType,
	amount: number,
	source: TransactionSource,
	sourceId?: string,
	description?: string
): Promise<number> {
	if (amount <= 0) throw new Error('Amount must be positive');
	assertCreditType(creditType);

	const { maxBalance } = creditTypeConfig[creditType];

	return applyBalanceMutation(
		userId,
		creditType,
		(current) => (maxBalance !== null ? Math.min(current + amount, maxBalance) : current + amount),
		{ source, sourceId, description: description ?? `Added ${amount} ${creditType}` }
	);
}

export async function deductCredits(
	userId: string,
	creditType: EquipmentCreditType,
	amount: number,
	source: TransactionSource,
	sourceId?: string,
	description?: string
): Promise<number> {
	if (amount <= 0) throw new Error('Amount must be positive');
	assertCreditType(creditType);

	const col = creditColumn[creditType];

	// Race-free relative decrement: the WHERE guard rejects the write atomically
	// if the balance is too low, so no read-modify-write window exists.
	const [result] = await db.batch([
		db
			.update(user)
			.set({ [creditColumnKey[creditType]]: sql`${col} - ${amount}` })
			.where(and(eq(user.id, userId), gte(col, amount)))
			.returning({ newBalance: col }),
		ledgerRowIfUpdated(userId, creditType, -amount, {
			source,
			sourceId,
			description: description ?? `Deducted ${amount} ${creditType}`
		})
	]);

	if (result.length === 0) {
		const credits = await getAllBalances(userId);
		const current = credits[creditType] ?? 0;
		throw new InsufficientCreditsError(creditType, amount, current);
	}

	const newBalance = result[0].newBalance;

	return newBalance;
}

export async function setBalance(
	userId: string,
	creditType: EquipmentCreditType,
	balance: number,
	source: TransactionSource,
	sourceId?: string,
	description?: string
): Promise<number> {
	if (balance < 0) throw new Error('Balance cannot be negative');
	assertCreditType(creditType);

	return applyBalanceMutation(userId, creditType, () => balance, {
		source,
		sourceId,
		description: description ?? `Set ${creditType} balance to ${balance}`
	});
}

// ---------------------------------------------------------------------------
// Free hours: lots by replay (#3512)
//
// `user.credit_free_hours` caches the ledger replayed at the last write. Reads replay
// as of now, so a lapsed lot is gone the moment it lapses. Every write first appends
// `expired` rows for lots past their expiry, in the same batch, so the cache is exact
// after any write. The compare-and-swap token is the cache plus the newest free-hours
// row id: a write that raced another sees neither match.
// ---------------------------------------------------------------------------

const EXPIRY_LOOKBACK_DAYS = 14;

/** Whole seconds, as the column stores them, so replay agrees with what was written. */
const wholeSecond = (ms: number) => Math.floor(ms / 1000) * 1000;

async function loadHourRows(userId: string): Promise<{ rows: LedgerRow[]; lastId: number }> {
	const found = await db
		.select({
			id: creditTransaction.id,
			amount: creditTransaction.amount,
			balanceAfter: creditTransaction.balanceAfter,
			source: creditTransaction.source,
			sourceId: creditTransaction.sourceId,
			origin: creditTransaction.origin,
			expiresAt: creditTransaction.expiresAt,
			appliesAt: creditTransaction.appliesAt,
			createdAt: creditTransaction.createdAt
		})
		.from(creditTransaction)
		.where(
			and(
				eq(creditTransaction.userId, userId),
				eq(creditTransaction.creditType, 'free_hours'),
				gte(
					creditTransaction.id,
					sql`coalesce((select max(id) from credit_transaction
						where user_id = ${userId} and credit_type = 'free_hours' and source = 'opening_balance'), 0)`
				)
			)
		)
		.orderBy(asc(creditTransaction.id));

	const rows: LedgerRow[] = found.map((r) => ({
		...r,
		expiresAt: r.expiresAt?.getTime() ?? null,
		appliesAt: r.appliesAt?.getTime() ?? null,
		createdAt: r.createdAt.getTime()
	}));
	return { rows, lastId: rows.at(-1)?.id ?? 0 };
}

/** The member's free-hour lots replayed from the ledger, and the instant they are read at. */
export async function getHourLots(userId: string): Promise<{ lots: Lot[]; now: number }> {
	const { rows } = await loadHourRows(userId);
	return { lots: replay(rows).lots, now: wholeSecond(Date.now()) };
}

interface PlannedRow {
	amount: number;
	source: TransactionSource;
	sourceId?: string | null;
	description: string;
	origin?: CreditOrigin | null;
	expiresAt?: number | null;
	appliesAt?: number | null;
}

interface HourContext extends Replay {
	rows: LedgerRow[];
	now: number;
}

interface HourWrite {
	/** Free hours after the write, lapsed lots already gone. */
	balance: number;
	/** Ledger rows written, expired rows included. */
	written: number;
	/** The cache was not what the replay says it should have been. */
	drifted: boolean;
}

function hourRowIfUpdated(userId: string, row: PlannedRow, balanceAfter: number, at: number) {
	const seconds = (ms: number | null | undefined) => (ms == null ? null : Math.floor(ms / 1000));
	return db.insert(creditTransaction).select((qb) =>
		qb
			.select({
				id: sql<number>`null`.as('id'),
				userId: sql<string>`${user.id}`.as('user_id'),
				creditType: sql<CreditType>`'free_hours'`.as('credit_type'),
				amount: sql<number>`${row.amount}`.as('amount'),
				balanceAfter: sql<number>`${balanceAfter}`.as('balance_after'),
				source: sql<TransactionSource>`${row.source}`.as('source'),
				sourceId: sql<string | null>`${row.sourceId ?? null}`.as('source_id'),
				description: sql<string>`${row.description}`.as('description'),
				metadata: sql<null>`null`.as('metadata'),
				createdAt: sql<Date>`${seconds(at)}`.as('created_at'),
				origin: sql<CreditOrigin | null>`${row.origin ?? null}`.as('origin'),
				expiresAt: sql<Date | null>`${seconds(row.expiresAt)}`.as('expires_at'),
				appliesAt: sql<Date | null>`${seconds(row.appliesAt)}`.as('applies_at')
			})
			.from(user)
			.where(and(eq(user.id, userId), sql`changes() > 0`))
	);
}

/**
 * Plans rows against the replayed lots and writes them with the expiry rows ahead of
 * them in one batch. `plan` may throw (an overdraw) and runs again on a retry.
 */
async function writeHours(
	userId: string,
	plan: (ctx: HourContext) => PlannedRow[]
): Promise<HourWrite> {
	for (let attempt = 0; attempt <= MAX_BALANCE_RETRIES; attempt++) {
		const [member] = await db
			.select({ cache: user.creditFreeHours })
			.from(user)
			.where(eq(user.id, userId))
			.limit(1);
		if (!member) throw new Error(`User ${userId} not found`);

		const { rows, lastId } = await loadHourRows(userId);
		const now = wholeSecond(Date.now());
		const replayed = replay(rows);
		const held = totalRemaining(replayed.lots);
		const due = dueExpiries(replayed.lots, now).map((lot) => ({ lot, remaining: lot.remaining }));
		for (const { lot } of due) lot.remaining = 0;

		const entries: { row: PlannedRow; balanceAfter: number }[] = [];
		let running = held;
		for (const { lot, remaining } of due) {
			running -= remaining;
			entries.push({
				balanceAfter: running,
				row: {
					amount: -remaining,
					source: 'expired',
					sourceId: String(lot.id),
					description: 'Hours expired',
					origin: lot.origin,
					expiresAt: lot.expiresAt
				}
			});
		}
		for (const row of plan({ ...replayed, rows, now })) {
			running += row.amount;
			entries.push({ row, balanceAfter: running });
		}

		const drifted = member.cache !== held;
		if (entries.length === 0) return { balance: running, written: 0, drifted };

		const statements = [
			db
				.update(user)
				.set({ creditFreeHours: running })
				.where(
					and(
						eq(user.id, userId),
						eq(user.creditFreeHours, member.cache),
						sql`(select coalesce(max(id), 0) from credit_transaction
							where user_id = ${userId} and credit_type = 'free_hours') = ${lastId}`
					)
				)
				.returning({ balance: user.creditFreeHours }),
			...entries.map((e) => hourRowIfUpdated(userId, e.row, e.balanceAfter, now))
		];
		const [updated] = (await db.batch(
			statements as [(typeof statements)[number], ...(typeof statements)[number][]]
		)) as unknown as [unknown[]];

		if (updated.length === 0) continue; // another write landed first — replay again

		return { balance: running, written: entries.length, drifted };
	}

	throw new Error(
		`Free hours update for ${userId} failed after ${MAX_BALANCE_RETRIES} retries due to contention`
	);
}

export interface HourGrant {
	origin: CreditOrigin;
	/** Null = never expires. */
	expiresAt: Date | null;
}

/** Adds hours as one lot with the origin and expiry they arrive with. */
export async function grantHours(
	userId: string,
	credits: number,
	grant: HourGrant,
	entry: LedgerEntry
): Promise<number> {
	if (credits <= 0) throw new Error('Amount must be positive');
	const { balance } = await writeHours(userId, () => [
		{
			amount: credits,
			source: entry.source,
			sourceId: entry.sourceId,
			description: entry.description,
			origin: grant.origin,
			expiresAt: grant.expiresAt?.getTime() ?? null
		}
	]);
	return balance;
}

/**
 * Takes hours from the lots live when the session starts (now, when there is no
 * session), soonest expiry first. Throws `InsufficientCreditsError` when they hold less.
 */
export async function spendHours(
	userId: string,
	credits: number,
	entry: LedgerEntry & { appliesAt?: Date }
): Promise<number> {
	if (credits <= 0) throw new Error('Amount must be positive');
	const { balance } = await writeHours(userId, ({ lots, now }) => {
		const at = Math.max(now, entry.appliesAt?.getTime() ?? 0);
		const usable = liveBalance(lots, at);
		if (credits > usable) throw new InsufficientCreditsError('free_hours', credits, usable);
		return [
			{
				amount: -credits,
				source: entry.source,
				sourceId: entry.sourceId,
				description: entry.description,
				appliesAt: entry.appliesAt?.getTime() ?? null
			}
		];
	});
	return balance;
}

/** When the member's current subscription period ends, as epoch ms; null without one. */
async function subscriptionPeriodEnd(userId: string): Promise<number | null> {
	const [row] = await db
		.select({ subscription: user.subscription })
		.from(user)
		.where(eq(user.id, userId))
		.limit(1);
	const resetAt = (row?.subscription as { creditsResetAt?: string } | null)?.creditsResetAt;
	const ms = resetAt ? new Date(resetAt).getTime() : NaN;
	return Number.isNaN(ms) ? null : ms;
}

/** The end of the member's current period: where staff-added subscription hours lapse. */
export async function currentPeriodEnd(userId: string): Promise<Date | null> {
	const ms = await subscriptionPeriodEnd(userId);
	return ms !== null && ms > Date.now() ? new Date(ms) : null;
}

/**
 * Hands back what a spend took, lot by lot: one row per origin and expiry, copying both,
 * so a refund neither extends nor shortens the hours it returns. The part whose lot has
 * lapsed is not returned. A spend older than the opening row has no draws on record; it
 * returns as subscription hours to the member's current period end, and nothing without
 * a subscription. Idempotent on `sourceId`.
 */
export async function returnHours(
	userId: string,
	p: {
		spendSource: TransactionSource;
		spendRef: string;
		credits: number;
		source: TransactionSource;
		sourceId?: string;
		describe: (credits: number) => string;
	}
): Promise<number> {
	if (p.sourceId && (await hasTransaction(p.source, p.sourceId, 'free_hours'))) {
		return getBalance(userId, 'free_hours');
	}
	const periodEnd = await subscriptionPeriodEnd(userId);

	const { balance } = await writeHours(userId, (ctx) => {
		const spendIds = ctx.rows
			.filter((r) => r.source === p.spendSource && r.sourceId === p.spendRef && r.amount < 0)
			.map((r) => r.id);

		let { groups, lapsed } =
			spendIds.length > 0
				? returnGroups(ctx, spendIds, ctx.now)
				: { groups: [], lapsed: p.credits };
		if (spendIds.length === 0 && periodEnd !== null && periodEnd > ctx.now) {
			groups = [{ origin: 'subscription', expiresAt: periodEnd, amount: p.credits }];
			lapsed = 0;
		}

		let left = p.credits;
		const planned: PlannedRow[] = [];
		const note = lapsed > 0 ? ` (${lapsed} past expiry, not returned)` : '';
		for (const group of groups) {
			const amount = Math.min(group.amount, left);
			if (amount <= 0) continue;
			left -= amount;
			planned.push({
				amount,
				source: p.source,
				sourceId: p.sourceId,
				description: p.describe(amount) + note,
				origin: group.origin,
				expiresAt: group.expiresAt
			});
		}
		// A refund of hours that had all lapsed still leaves its row: it is the record
		// that the refund ran, and the idempotency key for the next attempt.
		if (planned.length === 0) {
			planned.push({
				amount: 0,
				source: p.source,
				sourceId: p.sourceId,
				description: p.describe(0) + note
			});
		}
		return planned;
	});
	return balance;
}

/**
 * Cancellation lapses the subscription's hours at once and leaves volunteer and gift
 * hours alone: they were not paid for by the membership that ended.
 */
export async function lapseSubscriptionHours(userId: string, description: string): Promise<number> {
	const { balance } = await writeHours(userId, ({ lots }) =>
		lots
			.filter((lot) => lot.origin === 'subscription' && lot.remaining > 0)
			.map((lot) => ({
				amount: -lot.remaining,
				source: 'expired' as const,
				sourceId: String(lot.id),
				description,
				origin: lot.origin,
				expiresAt: lot.expiresAt
			}))
	);
	return balance;
}

export interface HourSummary {
	/** Hours usable now, in credits. */
	total: number;
	/** Live hours by where they came from; a row older than the model counts as subscription. */
	bySource: Record<CreditOrigin, number>;
	/** The soonest lapse among live hours, with everything that lapses at that instant. */
	nextExpiry: { at: string; credits: number } | null;
	/** Recent staff gifts, newest first, each with the reason staff wrote. */
	gifts: { credits: number; reason: string; at: string }[];
}

const RECENT_GIFTS = 5;
const giftSources = ['gift', 'staff_comp', 'admin_adjustment'] as const;

/** What a member's free hours are made of, replayed as of now. */
export async function getHourSummary(userId: string): Promise<HourSummary> {
	const { lots, now } = await getHourLots(userId);
	const live = lots.filter((l) => l.remaining > 0 && isLive(l, now));

	const bySource: Record<CreditOrigin, number> = { subscription: 0, volunteering: 0, gift: 0 };
	for (const lot of live) bySource[lot.origin ?? 'subscription'] += lot.remaining;

	const expiring = live.filter((l) => l.expiresAt !== null);
	const soonest = Math.min(...expiring.map((l) => l.expiresAt as number));
	const nextExpiry = expiring.length
		? {
				at: new Date(soonest).toISOString(),
				credits: expiring
					.filter((l) => l.expiresAt === soonest)
					.reduce((n, l) => n + l.remaining, 0)
			}
		: null;

	const given = await db
		.select({
			amount: creditTransaction.amount,
			description: creditTransaction.description,
			createdAt: creditTransaction.createdAt
		})
		.from(creditTransaction)
		.where(
			and(
				eq(creditTransaction.userId, userId),
				eq(creditTransaction.creditType, 'free_hours'),
				eq(creditTransaction.origin, 'gift'),
				gt(creditTransaction.amount, 0),
				inArray(creditTransaction.source, giftSources)
			)
		)
		.orderBy(desc(creditTransaction.createdAt), desc(creditTransaction.id))
		.limit(RECENT_GIFTS);

	return {
		total: live.reduce((n, l) => n + l.remaining, 0),
		bySource,
		nextExpiry,
		gifts: given.map((g) => ({
			credits: g.amount,
			reason: g.description,
			at: g.createdAt.toISOString()
		}))
	};
}

/**
 * Brings the hours one volunteer log has earned to `target`, writing the difference. The
 * net is read from the ledger inside the write, so a repeat call writes nothing. A
 * clawback takes only what remains of that log's own lots; the rest was spent, stays
 * spent, and comes back as `shortfall`.
 */
export async function syncVolunteerHours(
	userId: string,
	logId: string,
	target: number,
	describe: (credits: number) => string
): Promise<{ change: number; shortfall: number }> {
	let result = { change: 0, shortfall: 0 };
	await writeHours(userId, ({ rows, lots }) => {
		const mine = (r: { source: string; sourceId: string | null }) =>
			r.source === 'volunteering' && r.sourceId === logId;
		const net = rows.filter(mine).reduce((sum, r) => sum + r.amount, 0);
		const diff = target - net;
		if (diff > 0) {
			result = { change: diff, shortfall: 0 };
			return [
				{
					amount: diff,
					source: 'volunteering',
					sourceId: logId,
					description: describe(diff),
					origin: 'volunteering',
					expiresAt: null
				}
			];
		}
		const held = lots.filter(mine).reduce((sum, l) => sum + l.remaining, 0);
		const take = Math.min(-diff, held);
		result = { change: -take, shortfall: -diff - take };
		if (take === 0) return [];
		return [
			{
				amount: -take,
				source: 'volunteering',
				sourceId: logId,
				description: describe(-take),
				origin: 'volunteering',
				expiresAt: null
			}
		];
	});
	return result;
}

/** Some of a gift's hours were spent, so the gift cannot be taken back whole. */
export class GiftHoursSpentError extends Error {
	constructor(readonly spent: number) {
		super(`${spent} credits of this gift have been spent`);
		this.name = 'GiftHoursSpentError';
	}
}

const isGiftRow = (giftId: string) => (r: { source: string; sourceId: string | null }) =>
	r.source === 'gift' && r.sourceId === giftId;

/** Credits a gift's lot still holds, for a lot list already replayed. */
export function giftHoursLeft(lots: Lot[], giftId: string): number {
	return lots.filter(isGiftRow(giftId)).reduce((sum, l) => sum + l.remaining, 0);
}

/**
 * Grants a bought gift's hours as one lot that never expires. Whether the gift
 * already has a row is read inside the write, so a redelivery, a claim and the sweep
 * racing each other write it once. Returns whether this call wrote it.
 */
export async function grantGiftHours(
	userId: string,
	giftId: string,
	credits: number,
	description: string
): Promise<boolean> {
	if (credits <= 0) throw new Error('Amount must be positive');
	let granted = false;
	await writeHours(userId, ({ rows }) => {
		granted = !rows.some(isGiftRow(giftId));
		if (!granted) return [];
		return [
			{
				amount: credits,
				source: 'gift',
				sourceId: giftId,
				description,
				origin: 'gift',
				expiresAt: null
			}
		];
	});
	return granted;
}

/**
 * Takes a gift's hours back, all or nothing. Nothing is written when the gift's rows
 * already net to zero; it throws `GiftHoursSpentError` when its lot holds less than it
 * was given. The check and the clawback are one write, so a spend cannot land between
 * them. Returns the credits taken back.
 */
export async function revokeGiftHours(
	userId: string,
	giftId: string,
	description: string
): Promise<number> {
	let taken = 0;
	await writeHours(userId, ({ rows, lots }) => {
		taken = 0;
		const net = rows.filter(isGiftRow(giftId)).reduce((sum, r) => sum + r.amount, 0);
		if (net <= 0) return [];
		const held = giftHoursLeft(lots, giftId);
		if (held < net) throw new GiftHoursSpentError(net - held);
		taken = net;
		return [
			{
				amount: -net,
				source: 'gift',
				sourceId: giftId,
				description,
				origin: 'gift',
				expiresAt: null
			}
		];
	});
	return taken;
}

/** Writes off the member's lapsed lots, if any are unwritten. */
export async function settleExpiredHours(userId: string): Promise<HourWrite> {
	return writeHours(userId, () => []);
}

/**
 * Settles members who have a lot past its expiry and no expired row for it, so the
 * cached balance catches up for people nobody has written to. Looks back a fortnight:
 * reads replay live, so an older miss costs a stale cache and no wrong balance.
 */
export async function sweepExpiredHours(
	now = new Date(),
	limit = 200
): Promise<{ checked: number; settled: number; drifted: number }> {
	const to = Math.floor(now.getTime() / 1000);
	const from = to - EXPIRY_LOOKBACK_DAYS * 86_400;
	const candidates = await db
		.selectDistinct({ userId: creditTransaction.userId })
		.from(creditTransaction)
		.where(
			and(
				eq(creditTransaction.creditType, 'free_hours'),
				gt(creditTransaction.expiresAt, new Date(from * 1000)),
				lte(creditTransaction.expiresAt, new Date(to * 1000)),
				or(gt(creditTransaction.amount, 0), eq(creditTransaction.source, 'opening_balance')),
				sql`not exists (select 1 from credit_transaction e
					where e.user_id = ${creditTransaction.userId} and e.source = 'expired'
					and e.source_id = cast(${creditTransaction.id} as text))`
			)
		)
		.limit(limit);

	let settled = 0;
	let drifted = 0;
	for (const { userId } of candidates) {
		try {
			const result = await settleExpiredHours(userId);
			if (result.written > 0) settled++;
			if (result.drifted) {
				drifted++;
				captureException(new Error('Free hours cache disagrees with the ledger replay'), {
					event: 'credits.cache-drift',
					userId
				});
			}
		} catch (err) {
			captureException(err, { event: 'credits.expire', userId });
		}
	}
	return { checked: candidates.length, settled, drifted };
}

// ---------------------------------------------------------------------------
// Monthly allocation helpers
// ---------------------------------------------------------------------------

export async function hasTransaction(
	source: TransactionSource,
	sourceId: string,
	creditType?: CreditType
): Promise<boolean> {
	const conditions = [
		eq(creditTransaction.source, source),
		eq(creditTransaction.sourceId, sourceId)
	];
	if (creditType) {
		conditions.push(eq(creditTransaction.creditType, creditType));
	}

	const [row] = await db
		.select({ id: creditTransaction.id })
		.from(creditTransaction)
		.where(and(...conditions))
		.limit(1);

	return !!row;
}

/**
 * A renewal grants the plan's hours as subscription hours that lapse at the period end.
 * Hours the member already holds for that same period count toward the plan, so a
 * mid-period re-allocation tops up instead of doubling; hours from any other origin or
 * period are untouched. Idempotent by invoice id.
 */
export async function allocateMonthlyCredits(
	userId: string,
	freeHours: number,
	sourceId: string,
	periodEnd: Date
): Promise<number> {
	if (await hasTransaction('monthly_allocation', sourceId, 'free_hours')) {
		return getBalance(userId, 'free_hours');
	}

	const expiresAt = periodEnd.getTime();
	const { balance } = await writeHours(userId, ({ lots }) => {
		const held = lots
			.filter((l) => l.origin === 'subscription' && l.expiresAt === expiresAt)
			.reduce((sum, l) => sum + l.remaining, 0);
		const grant = Math.max(0, freeHours - held);
		return [
			{
				amount: grant,
				source: 'monthly_allocation',
				sourceId,
				description: `Monthly allocation: ${grant} free_hours`,
				origin: 'subscription',
				expiresAt
			}
		];
	});
	return balance;
}

export async function allocateEquipmentCredits(
	userId: string,
	amount: number,
	sourceId: string
): Promise<number> {
	// Equipment credits are additive (unlike free hours, which reset), so a
	// redelivered invoice would double-grant without this per-invoice guard.
	if (await hasTransaction('monthly_allocation', sourceId, 'equipment_credits')) {
		return getBalance(userId, 'equipment_credits');
	}

	return addCredits(userId, 'equipment_credits', amount, 'monthly_allocation', sourceId);
}

/** Free-hours rows that are use: a spend, or the hours handed back by a refund. */
const hourUseSources = [
	'reservation',
	'checkout',
	'checkout_failed',
	'cancelled',
	'refund'
] as const;

/**
 * Net credits used since the user's most recent monthly allocation, from the
 * ledger: deductions minus reversals after the allocation row. Unlike the
 * `allocated − balance` shortcut, this stays correct when a mid-cycle
 * contribution change bumps the allocation before the next invoice re-allocates.
 * Free hours count only spends and their returns, so a gift or an expiry is not use.
 * Returns null when no allocation row exists (caller decides the fallback).
 */
export async function getUsageSinceLastAllocation(
	userId: string,
	creditType: CreditType
): Promise<number | null> {
	assertCreditType(creditType);

	const [alloc] = await db
		.select({ createdAt: creditTransaction.createdAt })
		.from(creditTransaction)
		.where(
			and(
				eq(creditTransaction.userId, userId),
				eq(creditTransaction.creditType, creditType),
				eq(creditTransaction.source, 'monthly_allocation')
			)
		)
		.orderBy(desc(creditTransaction.createdAt), desc(creditTransaction.id))
		.limit(1);

	if (!alloc) return null;

	const [row] = await db
		.select({ used: sql<number>`coalesce(-sum(${creditTransaction.amount}), 0)` })
		.from(creditTransaction)
		.where(
			and(
				eq(creditTransaction.userId, userId),
				eq(creditTransaction.creditType, creditType),
				gt(creditTransaction.createdAt, alloc.createdAt),
				creditType === 'free_hours' ? inArray(creditTransaction.source, hourUseSources) : undefined
			)
		);

	return Math.max(0, row?.used ?? 0);
}

// ---------------------------------------------------------------------------
// Transaction listing
// ---------------------------------------------------------------------------

const TZ = DEFAULT_TIMEZONE;

export interface CreditTransactionRow {
	id: number;
	userId: string;
	/** Who the credit moved for, ready to render. The join is already here. */
	member: MemberRef;
	creditType: string;
	amount: number;
	balanceAfter: number;
	source: string;
	sourceId: string | null;
	description: string;
	createdAt: string;
	/** Free hours that were added: where they came from, and when they lapse (null = never). */
	origin: CreditOrigin | null;
	expiresAt: string | null;
}

export interface CreditTransactionFilters {
	/** Scopes the ledger to one member. `search` matches name/email and cannot
	 *  stand in for it — two members can share a name, and an id is not a name. */
	userId?: string;
	search?: string;
	creditType?: CreditType;
	source?: TransactionSource;
	from?: string;
	to?: string;
}

function buildTransactionFilters(filters: CreditTransactionFilters): SQL[] {
	const conditions: SQL[] = [];

	if (filters.userId) {
		conditions.push(eq(creditTransaction.userId, filters.userId));
	}

	if (filters.search) {
		conditions.push(
			or(containsLiteral(user.name, filters.search), containsLiteral(user.email, filters.search))!
		);
	}

	if (filters.creditType) {
		conditions.push(eq(creditTransaction.creditType, filters.creditType));
	}

	if (filters.source) {
		conditions.push(eq(creditTransaction.source, filters.source));
	}

	const dates = rangeCondition(creditTransaction.createdAt, filters, TZ);
	if (dates) conditions.push(dates);

	return conditions;
}

/**
 * A function rather than a const: `memberRefColumns` reaches
 * `subscription-service`, which reaches back here through `payment-service`.
 * Evaluated at module scope that cycle bites — the import is still
 * uninitialised when this file is first evaluated. Called per query, it does
 * not.
 */
const transactionSelect = () => ({
	id: creditTransaction.id,
	userId: creditTransaction.userId,
	member: memberRefColumns(),
	creditType: creditTransaction.creditType,
	amount: creditTransaction.amount,
	balanceAfter: creditTransaction.balanceAfter,
	source: creditTransaction.source,
	sourceId: creditTransaction.sourceId,
	description: creditTransaction.description,
	createdAt: creditTransaction.createdAt,
	origin: creditTransaction.origin,
	expiresAt: creditTransaction.expiresAt
});

export async function listTransactions(
	filters: CreditTransactionFilters = {},
	pagination: PaginationInput = {}
): Promise<PaginatedResult<CreditTransactionRow>> {
	const conditions = buildTransactionFilters(filters);
	const where = conditions.length > 0 ? and(...conditions) : undefined;

	const dataQ = db
		.select(transactionSelect())
		.from(creditTransaction)
		.innerJoin(user, eq(user.id, creditTransaction.userId))
		.where(where)
		.orderBy(desc(creditTransaction.createdAt), desc(creditTransaction.id))
		.$dynamic();

	const countQ = db
		.select({ count: count() })
		.from(creditTransaction)
		.innerJoin(user, eq(user.id, creditTransaction.userId))
		.where(where);

	const result = await paginate(dataQ, countQ, pagination);
	return {
		...result,
		rows: result.rows.map((row) => ({
			...row,
			member: toMemberRef(row.member),
			createdAt: row.createdAt.toISOString(),
			expiresAt: row.expiresAt?.toISOString() ?? null
		}))
	};
}
