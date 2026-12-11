import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';

// The migration that starts the hour ledger: one opening row per member holding their
// cached balance, so replay agrees with what members have today. It runs on production
// data once and cannot be edited afterwards, so it is run here, as committed, over
// members in each state the table can hold.

const { sqlite, testDb } = await vi.hoisted(async () => {
	const { migratedSqlite } = await import('#lib/server/testing/migrated-sqlite.js');
	return migratedSqlite();
});

vi.mock('#lib/server/db/index.js', () => ({ db: testDb }));
vi.mock('#lib/server/sentry.js', () => ({ captureException: vi.fn() }));

const { getBalance, getAllBalances, getHourLots, spendHours, sweepExpiredHours } =
	await import('./credit-service');

const MIGRATIONS = new URL('../../../../migrations/', import.meta.url);
const migration = readdirSync(MIGRATIONS).find((n) => n.endsWith('_credit_opening_balances'))!;
const openingSql = readFileSync(new URL(`${migration}/migration.sql`, MIGRATIONS), 'utf8');

const NOW = 1_750_000_000;
const DAY = 86_400;

function member(id: string, cache: number, resetAt: number | null) {
	const subscription = resetAt
		? JSON.stringify({ creditsResetAt: new Date(resetAt * 1000).toISOString(), hoursPerReset: 8 })
		: null;
	sqlite
		.prepare(
			`insert into user (id, name, email, credit_free_hours, subscription) values (?,?,?,?,?)`
		)
		.run(id, id, `${id}@example.com`, cache, subscription);
}

/** A row the old code wrote: an amount and a balance after it, and no origin or expiry. */
function oldRow(userId: string, amount: number, balanceAfter: number, type = 'free_hours') {
	sqlite
		.prepare(
			`insert into credit_transaction (user_id, credit_type, amount, balance_after, source, description, created_at)
			 values (?, ?, ?, ?, 'monthly_allocation', 'old', ?)`
		)
		.run(userId, type, amount, balanceAfter, NOW - 5 * DAY);
}

const openingRows = (userId: string) =>
	sqlite
		.prepare(
			`select amount, balance_after as balanceAfter, origin, expires_at as expiresAt
			 from credit_transaction where user_id = ? and source = 'opening_balance'`
		)
		.all(userId) as Record<string, unknown>[];

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date(NOW * 1000));
	sqlite.exec('delete from credit_transaction');
	sqlite.exec('delete from user');

	member('subscriber', 5, NOW + 10 * DAY);
	oldRow('subscriber', 8, 8);
	oldRow('subscriber', -3, 5);
	// Hours with a ledger that no longer adds up: the cache is what members see.
	member('drifted', 4, NOW + 10 * DAY);
	oldRow('drifted', 20, 20);
	member('lapsed-with-hours', 3, null);
	member('spent-down', 0, NOW + 10 * DAY);
	oldRow('spent-down', 2, 2);
	oldRow('spent-down', -2, 0);
	member('nothing', 0, null);
	member('equipment-only', 0, null);
	oldRow('equipment-only', 10, 10, 'equipment_credits');
	sqlite.exec(`update user set credit_equipment = 10 where id = 'equipment-only'`);

	sqlite.exec(openingSql);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('opening rows', () => {
	it('gives every member with hours or a free-hours history one row at their cached balance', () => {
		expect(openingRows('subscriber')).toEqual([
			{ amount: 0, balanceAfter: 5, origin: 'subscription', expiresAt: NOW + 10 * DAY }
		]);
		expect(openingRows('drifted')).toEqual([expect.objectContaining({ balanceAfter: 4 })]);
		expect(openingRows('spent-down')).toEqual([expect.objectContaining({ balanceAfter: 0 })]);
		expect(openingRows('lapsed-with-hours')).toHaveLength(1);
	});

	it('writes none for a member with nothing to carry, and none for equipment credits alone', () => {
		expect(openingRows('nothing')).toEqual([]);
		expect(openingRows('equipment-only')).toEqual([]);
	});

	it('carries hours with no subscription as a gift that never expires', () => {
		expect(openingRows('lapsed-with-hours')).toEqual([
			{ amount: 0, balanceAfter: 3, origin: 'gift', expiresAt: null }
		]);
		const { description } = sqlite
			.prepare(
				`select description from credit_transaction where user_id = ? and source = 'opening_balance'`
			)
			.get('lapsed-with-hours') as { description: string };
		expect(description).toContain('carried over');
	});

	it('leaves every cached balance and every ledger sum as it was', () => {
		const totals = sqlite
			.prepare(
				`select u.credit_free_hours as cache,
				        (select coalesce(sum(amount), 0) from credit_transaction t
				          where t.user_id = u.id and t.credit_type = 'free_hours') as summed, u.id as id
				 from user u where u.id in ('subscriber', 'spent-down')`
			)
			.all() as { id: string; cache: number; summed: number }[];
		expect(Object.fromEntries(totals.map((t) => [t.id, [t.cache, t.summed]]))).toEqual({
			subscriber: [5, 5],
			'spent-down': [0, 0]
		});
	});

	it('is safe to run twice', () => {
		sqlite.exec(openingSql);
		expect(openingRows('subscriber')).toHaveLength(1);
	});
});

describe('replay from the opening rows', () => {
	it('equals the cached balance for every member with a live subscription', async () => {
		expect(await getBalance('subscriber', 'free_hours')).toBe(5);
		expect(await getBalance('drifted', 'free_hours')).toBe(4);
		expect(await getBalance('spent-down', 'free_hours')).toBe(0);
		expect(await getAllBalances('equipment-only')).toEqual({
			free_hours: 0,
			equipment_credits: 10
		});
	});

	it('keeps hours with no subscription through replay, a replayed migration and the sweep', async () => {
		sqlite.exec(openingSql);
		expect(openingRows('lapsed-with-hours')).toHaveLength(1);

		const later = new Date((NOW + 400 * DAY) * 1000);
		vi.setSystemTime(later);
		expect(await getBalance('lapsed-with-hours', 'free_hours')).toBe(3);
		expect(await sweepExpiredHours(later)).toMatchObject({ settled: 0 });
		expect(
			sqlite.prepare(`select credit_free_hours as c from user where id = 'lapsed-with-hours'`).get()
		).toEqual({ c: 3 });
		expect(await spendHours('lapsed-with-hours', 2, { source: 'checkout', description: 'x' })).toBe(
			1
		);
	});

	it('spends from the opening lot, and it lapses at the member’s old reset date', async () => {
		expect(await spendHours('subscriber', 2, { source: 'checkout', description: 'x' })).toBe(3);

		vi.setSystemTime(new Date((NOW + 11 * DAY) * 1000));
		const { lots, now } = await getHourLots('subscriber');
		expect(lots.filter((l) => l.expiresAt === null || l.expiresAt > now)).toEqual([]);
	});
});
