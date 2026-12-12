import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// The credit service has no db.transaction (D1 has none): it reads, writes with a
// compare-and-swap UPDATE … RETURNING and the ledger rows in one db.batch. Against a real
// SQLite, so the CAS predicate and the SET keys are the real ones; contention is
// a write slipped in between the read and the CAS.

const { sqlite, testDb } = await vi.hoisted(async () => {
	const { migratedSqlite } = await import('#lib/server/testing/migrated-sqlite.js');
	return migratedSqlite();
});

vi.mock('#lib/server/db/index.js', () => ({ db: testDb }));
vi.mock('#lib/server/sentry.js', () => ({ captureException: vi.fn() }));

const {
	getBalance,
	getAllBalances,
	getHourLots,
	getHourSummary,
	addCredits,
	deductCredits,
	setBalance,
	grantHours,
	spendHours,
	grantGiftHours,
	revokeGiftHours,
	giftHoursLeft,
	GiftHoursSpentError,
	returnHours,
	lapseSubscriptionHours,
	sweepExpiredHours,
	allocateMonthlyCredits,
	allocateEquipmentCredits,
	getUsageSinceLastAllocation,
	hasTransaction,
	InsufficientCreditsError
} = await import('./credit-service');

/** Seconds. The clock is faked at NOW, and every hour row is dated at or before it. */
const T0 = 1_750_000_000;
const NOW = T0 + 1000;
const HOUR = 3600;
const DAY = 24 * HOUR;
const at = (seconds: number) => new Date(seconds * 1000);

function member(id: string, equipment = 0, subscription: object | null = null) {
	sqlite
		.prepare(
			`insert into user (id, name, email, credit_equipment, subscription) values (?, ?, ?, ?, ?)`
		)
		.run(
			id,
			id,
			`${id}@example.com`,
			equipment,
			subscription ? JSON.stringify(subscription) : null
		);
}

/** A lot the ledger holds: a positive row, and the cache moved with it as a write would. */
function lot(opts: {
	userId?: string;
	credits: number;
	origin?: string | null;
	expiresAt?: number | null;
	source?: string;
	sourceId?: string | null;
	createdAt?: number;
}) {
	const userId = opts.userId ?? 'user-1';
	const info = sqlite
		.prepare(
			`insert into credit_transaction (user_id, credit_type, amount, balance_after, source, source_id, description, origin, expires_at, created_at)
			 values (?, 'free_hours', ?, 0, ?, ?, 'seed', ?, ?, ?)`
		)
		.run(
			userId,
			opts.credits,
			opts.source ?? 'monthly_allocation',
			opts.sourceId ?? null,
			opts.origin === undefined ? 'subscription' : opts.origin,
			opts.expiresAt ?? null,
			opts.createdAt ?? T0
		);
	sqlite
		.prepare('update user set credit_free_hours = credit_free_hours + ? where id = ?')
		.run(opts.credits, userId);
	return Number(info.lastInsertRowid);
}

function ledgerRow(opts: {
	userId?: string;
	type?: string;
	amount: number;
	source: string;
	sourceId?: string | null;
	at: number;
}) {
	sqlite
		.prepare(
			`insert into credit_transaction (user_id, credit_type, amount, balance_after, source, source_id, description, created_at)
			 values (?, ?, ?, 0, ?, ?, 'seed', ?)`
		)
		.run(
			opts.userId ?? 'user-1',
			opts.type ?? 'free_hours',
			opts.amount,
			opts.source,
			opts.sourceId ?? null,
			opts.at
		);
}

const cache = (id: string) =>
	sqlite
		.prepare(
			'select credit_free_hours as free, credit_equipment as equipment from user where id = ?'
		)
		.get(id);
const ledger = () =>
	sqlite
		.prepare(
			`select user_id as userId, credit_type as creditType, amount, balance_after as balanceAfter,
			        source, source_id as sourceId, description, origin,
			        expires_at as expiresAt, applies_at as appliesAt from credit_transaction order by id`
		)
		.all() as Record<string, unknown>[];
const hourLedger = () => ledger().filter((r) => r.creditType === 'free_hours');

/** Another writer moves the equipment balance between this service's read and its CAS. */
function contend(times: number, bump = 2) {
	const update = testDb.update.bind(testDb);
	let left = times;
	return vi.spyOn(testDb, 'update').mockImplementation(((table: Parameters<typeof update>[0]) => {
		if (left-- > 0) {
			sqlite.prepare('update user set credit_equipment = credit_equipment + ?').run(bump);
		}
		return update(table);
	}) as typeof testDb.update);
}

/** Another writer appends a ledger row, leaving the cached balance exactly as it was. */
function contendWithRow(times: number, amount = 0) {
	const update = testDb.update.bind(testDb);
	let left = times;
	return vi.spyOn(testDb, 'update').mockImplementation(((table: Parameters<typeof update>[0]) => {
		if (left-- > 0) {
			ledgerRow({ amount, source: 'admin_adjustment', at: NOW - 5 });
		}
		return update(table);
	}) as typeof testDb.update);
}

beforeEach(() => {
	vi.restoreAllMocks();
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(at(NOW));
	sqlite.exec('delete from credit_transaction');
	sqlite.exec('delete from user');
	member('user-1');
	member('user-2', 9);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('getBalance / getAllBalances', () => {
	it('returns 0 for a member with no credits, and for one not found', async () => {
		expect(await getBalance('user-1', 'free_hours')).toBe(0);
		expect(await getBalance('missing', 'free_hours')).toBe(0);
		expect(await getAllBalances('missing')).toEqual({});
	});

	it('reads free hours by replay and equipment credits from the column', async () => {
		lot({ credits: 3, expiresAt: NOW + DAY });
		sqlite.exec(`update user set credit_equipment = 10 where id = 'user-1'`);

		expect(await getBalance('user-1', 'free_hours')).toBe(3);
		expect(await getAllBalances('user-1')).toEqual({ free_hours: 3, equipment_credits: 10 });
	});

	it('leaves out hours past their expiry before any sweep has written them off', async () => {
		lot({ credits: 3, expiresAt: NOW - 1 });
		lot({ credits: 2, origin: 'gift', source: 'gift', expiresAt: null });

		expect(await getBalance('user-1', 'free_hours')).toBe(2);
		// The cache still holds the lapsed lot; nothing has written it off yet.
		expect(cache('user-1')).toMatchObject({ free: 5 });
	});

	it('is exact to the second an expiry falls on', async () => {
		lot({ credits: 3, expiresAt: NOW + 1 });
		expect(await getBalance('user-1', 'free_hours')).toBe(3);

		vi.setSystemTime(at(NOW + 1));
		expect(await getBalance('user-1', 'free_hours')).toBe(0);
	});
});

describe('equipment credits', () => {
	it('adds, with a transaction, on this member only', async () => {
		sqlite.exec(`update user set credit_equipment = 2 where id = 'user-1'`);

		expect(
			await addCredits('user-1', 'equipment_credits', 3, 'admin_adjustment', undefined, 'Test add')
		).toBe(5);
		expect(cache('user-1')).toMatchObject({ equipment: 5 });
		expect(cache('user-2')).toMatchObject({ equipment: 9 });
		expect(ledger()).toEqual([
			{
				userId: 'user-1',
				creditType: 'equipment_credits',
				amount: 3,
				balanceAfter: 5,
				source: 'admin_adjustment',
				sourceId: null,
				description: 'Test add',
				origin: null,
				expiresAt: null,
				appliesAt: null
			}
		]);
	});

	it('respects maxBalance cap from config', async () => {
		sqlite.exec(`update user set credit_equipment = 24990 where id = 'user-1'`);

		expect(await addCredits('user-1', 'equipment_credits', 20, 'monthly_allocation')).toBe(25000);
		expect(ledger()[0]).toMatchObject({ amount: 10, balanceAfter: 25000 });
	});

	it('retries the CAS when the balance changes concurrently', async () => {
		// Read sees 2, another writer makes it 4, the CAS misses; the retry reads 4
		// and lands 4 + 3 = 7.
		sqlite.exec(`update user set credit_equipment = 2 where id = 'user-1'`);
		contend(1);

		expect(await addCredits('user-1', 'equipment_credits', 3, 'admin_adjustment')).toBe(7);
		// Exactly one ledger row — the failed attempt must not write a transaction.
		expect(ledger()).toHaveLength(1);
		expect(ledger()[0]).toMatchObject({ amount: 3, balanceAfter: 7 });
	});

	it('throws when contention persists past the retry limit', async () => {
		contend(Infinity);

		await expect(addCredits('user-1', 'equipment_credits', 1, 'admin_adjustment')).rejects.toThrow(
			'due to contention'
		);
		expect(ledger()).toHaveLength(0);
	});

	it('throws when amount is not positive, or the member is missing', async () => {
		await expect(addCredits('user-1', 'equipment_credits', 0, 'admin_adjustment')).rejects.toThrow(
			'Amount must be positive'
		);
		await expect(addCredits('missing', 'equipment_credits', 1, 'admin_adjustment')).rejects.toThrow(
			'User missing not found'
		);
	});

	it('deducts, and throws InsufficientCreditsError writing nothing when short', async () => {
		sqlite.exec(`update user set credit_equipment = 5 where id = 'user-1'`);

		expect(await deductCredits('user-1', 'equipment_credits', 2, 'checkout', 'sess-123')).toBe(3);
		expect(ledger()[0]).toMatchObject({ amount: -2, balanceAfter: 3, sourceId: 'sess-123' });

		await expect(
			deductCredits('user-1', 'equipment_credits', 5, 'checkout')
		).rejects.toBeInstanceOf(InsufficientCreditsError);
		expect(ledger()).toHaveLength(1);
	});

	it('sets an exact value and records the delta', async () => {
		sqlite.exec(`update user set credit_equipment = 8 where id = 'user-1'`);

		expect(await setBalance('user-1', 'equipment_credits', 5, 'monthly_allocation', 'sub-1')).toBe(
			5
		);
		expect(ledger()[0]).toMatchObject({ amount: -3, balanceAfter: 5, sourceId: 'sub-1' });
		await expect(setBalance('user-1', 'equipment_credits', -1, 'admin_adjustment')).rejects.toThrow(
			'Balance cannot be negative'
		);
	});

	it('is not reachable for free hours: the type refuses it', () => {
		// A free-hours write states an origin and an expiry, so it cannot go through
		// the equipment functions. This line failing to compile is the guard.
		const wrongType = () =>
			// @ts-expect-error free hours go through grantHours and spendHours
			addCredits('user-1', 'free_hours', 1, 'admin_adjustment');
		expect(wrongType).toBeTypeOf('function');
	});
});

describe('grantHours and spendHours', () => {
	it('records the origin and expiry a grant arrives with, and the balance after it', async () => {
		const expires = NOW + 10 * DAY;
		expect(
			await grantHours(
				'user-1',
				4,
				{ origin: 'gift', expiresAt: at(expires) },
				{ source: 'gift', description: 'Thanks' }
			)
		).toBe(4);

		expect(hourLedger()).toEqual([
			expect.objectContaining({
				amount: 4,
				balanceAfter: 4,
				source: 'gift',
				origin: 'gift',
				expiresAt: expires,
				description: 'Thanks'
			})
		]);
		expect(cache('user-1')).toMatchObject({ free: 4 });
	});

	it('spends the soonest-expiring hours first, so hours that never expire are kept', async () => {
		lot({ credits: 4, origin: 'gift', source: 'gift', expiresAt: null });
		const sub = lot({ credits: 4, expiresAt: NOW + 5 * DAY });

		await spendHours('user-1', 3, { source: 'checkout', sourceId: 'c1', description: 'x' });

		const { lots } = await getHourLots('user-1');
		expect(lots.find((l) => l.id === sub)?.remaining).toBe(1);
		// After the subscription lot lapses, the gift hours are all of it, untouched.
		vi.setSystemTime(at(NOW + 6 * DAY));
		expect(await getBalance('user-1', 'free_hours')).toBe(4);
	});

	it('pays a later session only from hours still live when it starts', async () => {
		const sub = lot({ credits: 4, expiresAt: NOW + 5 * DAY });
		lot({ credits: 4, origin: 'gift', source: 'gift', expiresAt: null });

		await spendHours('user-1', 2, {
			source: 'reservation',
			sourceId: 'res-1',
			description: 'x',
			appliesAt: at(NOW + 8 * DAY)
		});

		const { lots } = await getHourLots('user-1');
		expect(lots.find((l) => l.id === sub)?.remaining).toBe(4);
		expect(hourLedger().at(-1)).toMatchObject({ amount: -2, appliesAt: NOW + 8 * DAY });
	});

	it('refuses a later session more than the hours live then, writing nothing', async () => {
		lot({ credits: 4, expiresAt: NOW + 5 * DAY });
		lot({ credits: 1, origin: 'gift', source: 'gift', expiresAt: null });
		const before = ledger().length;

		await expect(
			spendHours('user-1', 2, {
				source: 'reservation',
				sourceId: 'res-1',
				description: 'x',
				appliesAt: at(NOW + 8 * DAY)
			})
		).rejects.toBeInstanceOf(InsufficientCreditsError);
		expect(ledger()).toHaveLength(before);
		expect(cache('user-1')).toMatchObject({ free: 5 });
	});

	it('writes off a lapsed lot in the same batch, so the cache equals the replay', async () => {
		const lapsed = lot({ credits: 3, expiresAt: NOW - 100 });
		lot({ credits: 5, origin: 'gift', source: 'gift', expiresAt: null });

		expect(await spendHours('user-1', 2, { source: 'checkout', description: 'x' })).toBe(3);

		expect(hourLedger().slice(2)).toEqual([
			expect.objectContaining({
				amount: -3,
				balanceAfter: 5,
				source: 'expired',
				sourceId: String(lapsed)
			}),
			expect.objectContaining({ amount: -2, balanceAfter: 3, source: 'checkout' })
		]);
		expect(cache('user-1')).toMatchObject({ free: 3 });
		expect(await getBalance('user-1', 'free_hours')).toBe(3);
	});

	it('leaves the balance and the ledger alone when a row cannot be written', async () => {
		lot({ credits: 5, expiresAt: NOW + DAY });
		const before = ledger().length;
		sqlite.exec(`create trigger ledger_fails before insert on credit_transaction
			begin select raise(abort, 'ledger down'); end`);

		try {
			await expect(
				spendHours('user-1', 2, { source: 'checkout', description: 'x' })
			).rejects.toThrow();
			expect(cache('user-1')).toMatchObject({ free: 5 });
			expect(ledger()).toHaveLength(before);
		} finally {
			sqlite.exec('drop trigger ledger_fails');
		}
	});

	it('writes once when the cache moved under it, and leaves the cache at the replay', async () => {
		lot({ credits: 6, expiresAt: NOW + DAY });
		const bump = vi.spyOn(testDb, 'update');
		let injected = false;
		bump.mockImplementation(((table: Parameters<typeof testDb.update>[0]) => {
			if (!injected) {
				injected = true;
				sqlite.exec(`update user set credit_free_hours = credit_free_hours + 1`);
			}
			return Object.getPrototypeOf(testDb).update.call(testDb, table);
		}) as typeof testDb.update);

		expect(await spendHours('user-1', 2, { source: 'checkout', description: 'x' })).toBe(4);
		expect(hourLedger().filter((r) => r.source === 'checkout')).toHaveLength(1);
		expect(cache('user-1')).toMatchObject({ free: 4 });
	});

	it('plans again from the ledger when a row landed and the cache did not change', async () => {
		// Another writer spent 5 of 6 and the cache was put back, as a spend and an
		// equal grant would leave it. A write planned from the old rows would overdraw.
		lot({ credits: 6, expiresAt: NOW + DAY });
		contendWithRow(1, -5);

		await expect(
			spendHours('user-1', 2, { source: 'checkout', description: 'x' })
		).rejects.toBeInstanceOf(InsufficientCreditsError);
		expect(hourLedger().filter((r) => r.source === 'checkout')).toHaveLength(0);
	});

	it('throws when contention persists past the retry limit', async () => {
		lot({ credits: 6, expiresAt: NOW + DAY });
		contendWithRow(Infinity);

		await expect(spendHours('user-1', 1, { source: 'checkout', description: 'x' })).rejects.toThrow(
			'due to contention'
		);
	});

	it('refuses a missing member and a non-positive amount', async () => {
		await expect(
			spendHours('missing', 1, { source: 'checkout', description: 'x' })
		).rejects.toThrow('User missing not found');
		await expect(
			grantHours(
				'user-1',
				0,
				{ origin: 'gift', expiresAt: null },
				{ source: 'gift', description: '' }
			)
		).rejects.toThrow('Amount must be positive');
	});
});

describe('gift hours', () => {
	const grant = () => grantGiftHours('user-1', 'gift-1', 6, 'Gift from Pat');
	const spend = (credits: number) =>
		spendHours('user-1', credits, { source: 'reservation', sourceId: 'r1', description: 'x' });

	it('grants one lot that never expires, and a repeat writes nothing', async () => {
		expect(await grant()).toBe(true);
		expect(await grant()).toBe(false);

		expect(hourLedger()).toEqual([
			expect.objectContaining({
				amount: 6,
				source: 'gift',
				sourceId: 'gift-1',
				origin: 'gift',
				expiresAt: null,
				description: 'Gift from Pat'
			})
		]);
		expect(cache('user-1')).toMatchObject({ free: 6 });
		expect((await getHourSummary('user-1')).gifts).toMatchObject([{ reason: 'Gift from Pat' }]);
	});

	it('grants once when two calls race', async () => {
		await Promise.all([grant(), grant()]);
		expect(hourLedger()).toHaveLength(1);
		expect(cache('user-1')).toMatchObject({ free: 6 });
	});

	it('takes back an unspent gift in full, once', async () => {
		await grant();

		expect(await revokeGiftHours('user-1', 'gift-1', 'Refunded')).toBe(6);
		expect(await revokeGiftHours('user-1', 'gift-1', 'Refunded')).toBe(0);

		expect(hourLedger().map((r) => r.amount)).toEqual([6, -6]);
		expect(cache('user-1')).toMatchObject({ free: 0 });
		expect(await grant()).toBe(false);
	});

	it('refuses to take back a gift once any of it is spent, and writes nothing', async () => {
		await grant();
		await spend(1);

		await expect(revokeGiftHours('user-1', 'gift-1', 'Refunded')).rejects.toBeInstanceOf(
			GiftHoursSpentError
		);
		expect(hourLedger()).toHaveLength(2);
		expect(cache('user-1')).toMatchObject({ free: 5 });
	});

	it('spends expiring subscription hours first, so the gift stays whole to take back', async () => {
		lot({ credits: 4, expiresAt: NOW + 5 * DAY });
		await grant();
		await spend(4);

		const { lots } = await getHourLots('user-1');
		expect(giftHoursLeft(lots, 'gift-1')).toBe(6);
		expect(await revokeGiftHours('user-1', 'gift-1', 'Refunded')).toBe(6);
	});

	it('leaves another gift and a staff gift alone', async () => {
		await grant();
		await grantGiftHours('user-1', 'gift-2', 4, 'Gift from Sam');
		lot({ credits: 2, origin: 'gift', source: 'gift', sourceId: null, expiresAt: null });

		await revokeGiftHours('user-1', 'gift-1', 'Refunded');

		const { lots } = await getHourLots('user-1');
		expect(giftHoursLeft(lots, 'gift-1')).toBe(0);
		expect(giftHoursLeft(lots, 'gift-2')).toBe(4);
		expect(cache('user-1')).toMatchObject({ free: 6 });
	});
});

describe('hasTransaction', () => {
	it('matches on source, source id, and credit type when given', async () => {
		ledgerRow({ amount: 5, source: 'monthly_allocation', sourceId: 'inv_123', at: T0 });

		expect(await hasTransaction('monthly_allocation', 'inv_123')).toBe(true);
		expect(await hasTransaction('monthly_allocation', 'inv_999')).toBe(false);
		expect(await hasTransaction('admin_adjustment', 'inv_123')).toBe(false);
		expect(await hasTransaction('monthly_allocation', 'inv_123', 'equipment_credits')).toBe(false);
	});
});

describe('renewal', () => {
	const END = NOW + 30 * DAY;

	it('grants the plan as subscription hours that lapse at the period end', async () => {
		expect(await allocateMonthlyCredits('user-1', 8, 'inv_1', at(END))).toBe(8);
		expect(hourLedger()).toEqual([
			expect.objectContaining({
				amount: 8,
				source: 'monthly_allocation',
				sourceId: 'inv_1',
				origin: 'subscription',
				expiresAt: END
			})
		]);
	});

	it('stacks onto gift and volunteer hours instead of replacing them', async () => {
		lot({ credits: 3, origin: 'gift', source: 'gift', expiresAt: null });
		lot({ credits: 2, origin: 'volunteering', source: 'volunteering', expiresAt: null });

		expect(await allocateMonthlyCredits('user-1', 8, 'inv_1', at(END))).toBe(13);
	});

	it('lets last period’s hours lapse as the new grant lands, as the old reset did', async () => {
		const old = lot({ credits: 5, expiresAt: NOW - 60 });

		expect(await allocateMonthlyCredits('user-1', 8, 'inv_1', at(END))).toBe(8);
		expect(hourLedger().slice(1)).toEqual([
			expect.objectContaining({ amount: -5, source: 'expired', sourceId: String(old) }),
			expect.objectContaining({ amount: 8, source: 'monthly_allocation' })
		]);
	});

	it('tops up a second allocation for the same period instead of doubling it', async () => {
		await allocateMonthlyCredits('user-1', 8, 'inv_1', at(END));
		await spendHours('user-1', 3, { source: 'checkout', description: 'x' });

		// A contribution change re-allocates mid-period: 10 hours for the same period.
		expect(await allocateMonthlyCredits('user-1', 10, 'inv_2', at(END))).toBe(10);
		expect(hourLedger().at(-1)).toMatchObject({ amount: 5, sourceId: 'inv_2' });
	});

	it('records a zero grant when the member already holds the plan, so a redelivery is skipped', async () => {
		await allocateMonthlyCredits('user-1', 8, 'inv_1', at(END));
		expect(await allocateMonthlyCredits('user-1', 8, 'inv_2', at(END))).toBe(8);
		expect(hourLedger().at(-1)).toMatchObject({ amount: 0, sourceId: 'inv_2' });
	});

	it('skips an invoice already processed', async () => {
		await allocateMonthlyCredits('user-1', 5, 'inv_dup', at(END));
		await spendHours('user-1', 2, { source: 'checkout', description: 'x' });

		expect(await allocateMonthlyCredits('user-1', 5, 'inv_dup', at(END))).toBe(3);
		expect(hourLedger()).toHaveLength(2);
	});

	it('adds equipment credits, once per invoice, and not on account of a free-hours row', async () => {
		await allocateMonthlyCredits('user-1', 4, 'inv_both', at(END));

		expect(await allocateEquipmentCredits('user-1', 50, 'inv_both')).toBe(50);
		expect(await allocateEquipmentCredits('user-1', 50, 'inv_both')).toBe(50);
		expect(ledger().filter((r) => r.creditType === 'equipment_credits')).toHaveLength(1);
	});
});

describe('cancellation', () => {
	it('lapses subscription hours at once and leaves gift and volunteer hours', async () => {
		lot({ credits: 6, expiresAt: NOW + 10 * DAY });
		lot({ credits: 3, origin: 'gift', source: 'gift', expiresAt: null });
		lot({ credits: 2, origin: 'volunteering', source: 'volunteering', expiresAt: null });

		expect(await lapseSubscriptionHours('user-1', 'Subscription cancelled')).toBe(5);
		expect(await getBalance('user-1', 'free_hours')).toBe(5);
		expect(cache('user-1')).toMatchObject({ free: 5 });
	});

	it('writes nothing for a member with no subscription hours, and is safe to repeat', async () => {
		lot({ credits: 3, origin: 'gift', source: 'gift', expiresAt: null });
		lot({ credits: 6, expiresAt: NOW + DAY });
		await lapseSubscriptionHours('user-1', 'first');
		const written = ledger().length;

		await lapseSubscriptionHours('user-1', 'again');
		expect(ledger()).toHaveLength(written);
	});
});

describe('refunds', () => {
	const END = NOW + 10 * DAY;

	it('returns hours to the lots they came from, copying origin and expiry', async () => {
		lot({ credits: 2, expiresAt: END });
		lot({ credits: 4, origin: 'gift', source: 'gift', expiresAt: null });
		await spendHours('user-1', 4, { source: 'reservation', sourceId: 'res-1', description: 'x' });

		await returnHours('user-1', {
			spendSource: 'reservation',
			spendRef: 'res-1',
			credits: 4,
			source: 'cancelled',
			sourceId: 'res-1',
			describe: (n) => `Reversed ${n}`
		});

		const returned = hourLedger().filter((r) => r.source === 'cancelled');
		expect(returned).toEqual([
			expect.objectContaining({ amount: 2, origin: 'subscription', expiresAt: END }),
			expect.objectContaining({ amount: 2, origin: 'gift', expiresAt: null })
		]);
		expect(await getBalance('user-1', 'free_hours')).toBe(6);
	});

	it('does not return the part that has already lapsed, and says so', async () => {
		lot({ credits: 2, expiresAt: END });
		lot({ credits: 4, origin: 'gift', source: 'gift', expiresAt: null });
		await spendHours('user-1', 4, { source: 'reservation', sourceId: 'res-1', description: 'x' });

		vi.setSystemTime(at(END + 1));
		await returnHours('user-1', {
			spendSource: 'reservation',
			spendRef: 'res-1',
			credits: 4,
			source: 'cancelled',
			sourceId: 'res-1',
			describe: (n) => `Reversed ${n}`
		});

		const returned = hourLedger().filter((r) => r.source === 'cancelled');
		expect(returned).toEqual([
			expect.objectContaining({
				amount: 2,
				origin: 'gift',
				description: 'Reversed 2 (2 past expiry, not returned)'
			})
		]);
		expect(await getBalance('user-1', 'free_hours')).toBe(4);
	});

	it('still leaves a row when everything had lapsed, so a retry is a no-op', async () => {
		lot({ credits: 2, expiresAt: END });
		await spendHours('user-1', 2, { source: 'reservation', sourceId: 'res-1', description: 'x' });
		vi.setSystemTime(at(END + 1));
		const refund = () =>
			returnHours('user-1', {
				spendSource: 'reservation',
				spendRef: 'res-1',
				credits: 2,
				source: 'cancelled',
				sourceId: 'res-1',
				describe: (n) => `Reversed ${n}`
			});

		expect(await refund()).toBe(0);
		const rows = hourLedger().filter((r) => r.source === 'cancelled');
		expect(rows).toEqual([expect.objectContaining({ amount: 0 })]);

		await refund();
		expect(hourLedger().filter((r) => r.source === 'cancelled')).toHaveLength(1);
	});

	it('returns a spend from before the opening row as subscription hours to the period end', async () => {
		member('user-3', 0, { creditsResetAt: at(END).toISOString() });
		await returnHours('user-3', {
			spendSource: 'reservation',
			spendRef: 'res-old',
			credits: 3,
			source: 'cancelled',
			sourceId: 'res-old',
			describe: (n) => `Reversed ${n}`
		});

		expect(hourLedger()).toEqual([
			expect.objectContaining({ amount: 3, origin: 'subscription', expiresAt: END })
		]);
	});

	it('returns a spend from before the opening row to nobody who has no subscription', async () => {
		await returnHours('user-1', {
			spendSource: 'reservation',
			spendRef: 'res-old',
			credits: 3,
			source: 'cancelled',
			sourceId: 'res-old',
			describe: (n) => `Reversed ${n}`
		});

		expect(await getBalance('user-1', 'free_hours')).toBe(0);
		expect(hourLedger()).toEqual([expect.objectContaining({ amount: 0 })]);
	});
});

describe('the opening row', () => {
	it('starts replay at its balance and ignores the rows before it', async () => {
		lot({ credits: 50, expiresAt: null });
		sqlite
			.prepare(
				`insert into credit_transaction (user_id, credit_type, amount, balance_after, source, description, origin, expires_at, created_at)
				 values ('user-1', 'free_hours', 0, 4, 'opening_balance', 'Opening balance', 'subscription', ?, ?)`
			)
			.run(NOW + DAY, T0 + 1);
		sqlite.exec(`update user set credit_free_hours = 4 where id = 'user-1'`);

		expect(await getBalance('user-1', 'free_hours')).toBe(4);
		expect(await spendHours('user-1', 1, { source: 'checkout', description: 'x' })).toBe(3);
	});
});

describe('getHourSummary', () => {
	const gift = (credits: number, reason: string, createdAt = T0) =>
		sqlite
			.prepare(
				`insert into credit_transaction (user_id, credit_type, amount, balance_after, source, description, origin, expires_at, created_at)
				 values ('user-1', 'free_hours', ?, 0, 'gift', ?, 'gift', null, ?)`
			)
			.run(credits, reason, createdAt);

	it('splits live hours by origin and leaves out what has lapsed', async () => {
		lot({ credits: 3, origin: 'subscription', expiresAt: NOW + 5 * DAY });
		lot({ credits: 2, origin: 'volunteering', source: 'volunteering', expiresAt: null });
		lot({ credits: 4, origin: 'gift', source: 'gift', expiresAt: null });
		lot({ credits: 7, origin: 'gift', source: 'gift', expiresAt: NOW - 1 });

		const summary = await getHourSummary('user-1');
		expect(summary.total).toBe(9);
		expect(summary.bySource).toEqual({ subscription: 3, volunteering: 2, gift: 4 });
	});

	it('counts a row from before origins existed as subscription hours', async () => {
		lot({ credits: 3, origin: null, expiresAt: null });
		expect((await getHourSummary('user-1')).bySource).toEqual({
			subscription: 3,
			volunteering: 0,
			gift: 0
		});
	});

	it('names the soonest expiry with everything that lapses then, ignoring hours that never lapse', async () => {
		lot({ credits: 3, origin: 'subscription', expiresAt: NOW + 5 * DAY });
		lot({ credits: 2, origin: 'volunteering', source: 'volunteering', expiresAt: NOW + 5 * DAY });
		lot({ credits: 1, origin: 'subscription', expiresAt: NOW + 9 * DAY });
		lot({ credits: 4, origin: 'gift', source: 'gift', expiresAt: null });

		expect((await getHourSummary('user-1')).nextExpiry).toEqual({
			at: at(NOW + 5 * DAY).toISOString(),
			credits: 5
		});
	});

	it('has no next expiry when every hour is a gift', async () => {
		lot({ credits: 4, origin: 'gift', source: 'gift', expiresAt: null });
		expect((await getHourSummary('user-1')).nextExpiry).toBeNull();
	});

	it('shows hours carried over without a subscription as a gift that never lapses', async () => {
		sqlite
			.prepare(
				`insert into credit_transaction (user_id, credit_type, amount, balance_after, source, description, origin, expires_at, created_at)
				 values ('user-1', 'free_hours', 0, 6, 'opening_balance', 'Opening balance, carried over without a subscription', 'gift', null, ?)`
			)
			.run(T0);
		sqlite.exec(`update user set credit_free_hours = 6 where id = 'user-1'`);

		expect(await getHourSummary('user-1')).toMatchObject({
			total: 6,
			bySource: { subscription: 0, volunteering: 0, gift: 6 },
			nextExpiry: null,
			gifts: []
		});
	});

	it('lists staff gifts with their reasons, newest first, and nothing else', async () => {
		await grantHours(
			'user-1',
			2,
			{ origin: 'gift', expiresAt: null },
			{ source: 'gift', description: 'Helped load in' }
		);
		await grantHours(
			'user-1',
			3,
			{ origin: 'subscription', expiresAt: at(NOW + DAY) },
			{ source: 'admin_adjustment', description: 'Goodwill' }
		);
		vi.setSystemTime(at(NOW + 60));
		await grantHours(
			'user-1',
			1,
			{ origin: 'gift', expiresAt: null },
			{ source: 'staff_comp', description: 'Fire alarm' }
		);

		const { gifts, bySource } = await getHourSummary('user-1');
		expect(gifts).toEqual([
			{ credits: 1, reason: 'Fire alarm', at: at(NOW + 60).toISOString() },
			{ credits: 2, reason: 'Helped load in', at: at(NOW).toISOString() }
		]);
		expect(bySource).toMatchObject({ gift: 3, subscription: 3 });
	});

	it('does not list the gift hours a refund hands back as a new gift', async () => {
		gift(4, 'Welcome');
		sqlite
			.prepare(
				`insert into credit_transaction (user_id, credit_type, amount, balance_after, source, description, origin, created_at)
				 values ('user-1', 'free_hours', 1, 0, 'refund', 'Refund', 'gift', ?)`
			)
			.run(T0 + 1);

		const { gifts } = await getHourSummary('user-1');
		expect(gifts.map((g) => g.reason)).toEqual(['Welcome']);
	});

	it('keeps the most recent five gifts', async () => {
		for (let i = 0; i < 7; i++) gift(1, `Gift ${i}`, T0 + i);
		const { gifts } = await getHourSummary('user-1');
		expect(gifts.map((g) => g.reason)).toEqual(['Gift 6', 'Gift 5', 'Gift 4', 'Gift 3', 'Gift 2']);
	});
});

describe('getUsageSinceLastAllocation', () => {
	it('returns null when the user has never had an allocation', async () => {
		ledgerRow({ amount: -2, source: 'checkout', at: T0 });
		expect(await getUsageSinceLastAllocation('user-1', 'free_hours')).toBeNull();
	});

	it('sums net deductions after the latest allocation only', async () => {
		ledgerRow({ amount: 10, source: 'monthly_allocation', at: T0 });
		ledgerRow({ amount: -7, source: 'checkout', at: T0 + 10 });
		ledgerRow({ amount: 10, source: 'monthly_allocation', at: T0 + 100 });
		ledgerRow({ amount: -3, source: 'reservation', at: T0 + 110 });
		ledgerRow({ amount: -1, source: 'checkout', at: T0 + 120 });
		// Neither another member's spend nor another credit type counts.
		ledgerRow({ userId: 'user-2', amount: -5, source: 'checkout', at: T0 + 130 });
		ledgerRow({ type: 'equipment_credits', amount: -5, source: 'checkout', at: T0 + 130 });

		expect(await getUsageSinceLastAllocation('user-1', 'free_hours')).toBe(4);
	});

	it('counts a refund against use, and clamps to zero', async () => {
		ledgerRow({ amount: 10, source: 'monthly_allocation', at: T0 });
		ledgerRow({ amount: -3, source: 'reservation', at: T0 + 10 });
		ledgerRow({ amount: 2, source: 'cancelled', at: T0 + 20 });
		expect(await getUsageSinceLastAllocation('user-1', 'free_hours')).toBe(1);

		ledgerRow({ amount: 5, source: 'cancelled', at: T0 + 30 });
		expect(await getUsageSinceLastAllocation('user-1', 'free_hours')).toBe(0);
	});

	it('does not read a gift, a volunteer grant or an expiry as use', async () => {
		ledgerRow({ amount: 10, source: 'monthly_allocation', at: T0 });
		ledgerRow({ amount: -2, source: 'reservation', at: T0 + 10 });
		ledgerRow({ amount: 4, source: 'gift', at: T0 + 20 });
		ledgerRow({ amount: 2, source: 'volunteering', at: T0 + 30 });
		ledgerRow({ amount: -6, source: 'expired', at: T0 + 40 });
		ledgerRow({ amount: -1, source: 'admin_adjustment', at: T0 + 50 });

		expect(await getUsageSinceLastAllocation('user-1', 'free_hours')).toBe(2);
	});
});

describe('sweepExpiredHours', () => {
	it('writes off lapsed lots for members nobody has written to, once', async () => {
		const lapsed = lot({ credits: 4, expiresAt: NOW - 3 * DAY });
		lot({ userId: 'user-2', credits: 2, expiresAt: NOW + DAY });

		expect(await sweepExpiredHours(at(NOW))).toEqual({ checked: 1, settled: 1, drifted: 0 });
		expect(hourLedger()).toContainEqual(
			expect.objectContaining({ amount: -4, source: 'expired', sourceId: String(lapsed) })
		);
		expect(cache('user-1')).toMatchObject({ free: 0 });
		expect(cache('user-2')).toMatchObject({ free: 2 });

		expect(await sweepExpiredHours(at(NOW))).toEqual({ checked: 0, settled: 0, drifted: 0 });
	});

	it('leaves a lot that lapsed before the lookback to the next write', async () => {
		lot({ credits: 4, expiresAt: NOW - 60 * DAY });

		expect(await sweepExpiredHours(at(NOW))).toMatchObject({ checked: 0 });
		expect(await getBalance('user-1', 'free_hours')).toBe(0);
	});

	it('reports a cache that disagrees with the replay', async () => {
		lot({ credits: 4, expiresAt: NOW - DAY });
		sqlite.exec(`update user set credit_free_hours = 9 where id = 'user-1'`);

		expect(await sweepExpiredHours(at(NOW))).toEqual({ checked: 1, settled: 1, drifted: 1 });
		expect(cache('user-1')).toMatchObject({ free: 0 });
	});

	it('never settles more than the cap in one run', async () => {
		for (const id of ['a', 'b', 'c']) {
			member(id);
			lot({ userId: id, credits: 1, expiresAt: NOW - DAY });
		}
		expect(await sweepExpiredHours(at(NOW), 2)).toMatchObject({ checked: 2, settled: 2 });
	});
});
