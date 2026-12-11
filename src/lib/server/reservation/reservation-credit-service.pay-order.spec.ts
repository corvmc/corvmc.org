import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * #2108: a booking holds no free hours, so two bookings can each read as
 * covered against the same balance. Whichever is paid first takes the hours,
 * and the other is priced from what is left when it is paid. Real SQLite,
 * because the balance and the ledger are what is under test.
 */

const { sqlite, testDb } = await vi.hoisted(async () => {
	const { migratedSqlite } = await import('#lib/server/testing/migrated-sqlite.js');
	return migratedSqlite();
});

vi.mock('#lib/server/db/index.js', () => ({ db: testDb }));

const {
	commitReservationCredits,
	reverseReservationCredits,
	coveredByFreeHours,
	getFreeHoursWallet
} = await import('./reservation-credit-service');
const { user } = await import('#lib/server/db/schema/authentication.js');
const { reservation } = await import('#lib/server/db/schema/reservation.js');
const { db } = await import('#lib/server/db/index.js');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const RATE = 1500;
const cfg = { hourlyRateCents: RATE } as Parameters<typeof coveredByFreeHours>[2];

const resetAt = new Date(Date.now() + 20 * DAY);
const first = { id: 'res-a', startsAt: new Date(Date.now() + 5 * DAY) };
const second = { id: 'res-b', startsAt: new Date(Date.now() + 6 * DAY) };
// After the subscription's hours lapse.
const later = { id: 'res-c', startsAt: new Date(resetAt.getTime() + 5 * DAY) };

beforeEach(async () => {
	sqlite.exec('delete from credit_transaction');
	sqlite.exec('delete from reservation');
	sqlite.exec('delete from user');
	await db.insert(user).values({
		id: 'user-1',
		name: 'Member',
		email: 'member@example.com',
		// Two hours, in 30-minute credits.
		creditFreeHours: 4,
		subscription: { hoursPerReset: 8, creditsResetAt: resetAt.toISOString() } as never
	});
	grant(4, 'subscription', resetAt);
	for (const r of [first, second, later]) {
		await db.insert(reservation).values({
			id: r.id,
			bookerType: 'user',
			bookerId: 'user-1',
			createdByUserId: 'user-1',
			status: 'confirmed',
			startsAt: r.startsAt,
			endsAt: new Date(r.startsAt.getTime() + 2 * HOUR)
		});
	}
});

/** A lot in the ledger, as an allocation wrote it. The cache already holds the member's 4. */
function grant(credits: number, origin: string, expiresAt: Date | null) {
	sqlite
		.prepare(
			`insert into credit_transaction (user_id, credit_type, amount, balance_after, source, description, origin, expires_at, created_at)
			 values ('user-1', 'free_hours', ?, 0, 'monthly_allocation', 'seed', ?, ?, unixepoch() - 60)`
		)
		.run(credits, origin, expiresAt ? Math.floor(expiresAt.getTime() / 1000) : null);
}

const asBooking = (r: { startsAt: Date }) => ({
	startsAt: r.startsAt,
	endsAt: new Date(r.startsAt.getTime() + 2 * HOUR),
	tourMinutes: 0,
	tourForReservationId: null,
	bookerType: 'user' as const
});

const pay = (id: string) =>
	commitReservationCredits({
		userId: 'user-1',
		reservationId: id,
		totalCents: 2 * RATE,
		durationHours: 2,
		hourlyRateCents: RATE
	});

describe('free hours go to the booking paid first', () => {
	it('shows both bookings as covered while neither is paid', async () => {
		const wallet = await getFreeHoursWallet('user-1');
		expect(coveredByFreeHours(asBooking(first), wallet, cfg)).toBe(true);
		expect(coveredByFreeHours(asBooking(second), wallet, cfg)).toBe(true);
	});

	it('prices the second booking with cash due once the first takes the hours', async () => {
		// The later session paid first: order of payment, not of booking, decides.
		expect(await pay(second.id)).toMatchObject({ creditUnits: 4, remainingCents: 0 });
		expect(await pay(first.id)).toMatchObject({ creditUnits: 0, remainingCents: 3000 });

		const wallet = await getFreeHoursWallet('user-1');
		expect(wallet.balance).toBe(0);
		expect(coveredByFreeHours(asBooking(first), wallet, cfg)).toBe(false);
	});

	it('does not price an already-priced booking again', async () => {
		await pay(first.id);
		expect(await pay(first.id)).toMatchObject({ alreadyCommitted: true, remainingCents: 0 });
		expect((await getFreeHoursWallet('user-1')).balance).toBe(0);
	});
});

describe('free hours by lot', () => {
	const ledgerOf = (ref: string) =>
		sqlite
			.prepare(
				`select amount, origin, expires_at as expiresAt, source from credit_transaction
				 where source_id = ? order by id`
			)
			.all(ref) as {
			amount: number;
			origin: string | null;
			expiresAt: number | null;
			source: string;
		}[];

	beforeEach(() => {
		// 4 more, as a gift that never lapses: the member holds 8 in all.
		grant(4, 'gift', null);
		sqlite.exec(`update user set credit_free_hours = 8`);
	});

	it('pays a session before the lapse from the hours that lapse first', async () => {
		await pay(first.id);

		const wallet = await getFreeHoursWallet('user-1');
		expect(wallet.balance).toBe(4);
		// Only the gift is left, so a session after the lapse is still covered.
		expect(coveredByFreeHours(asBooking(later), wallet, cfg)).toBe(true);
	});

	it('pays a session after the lapse from the gift, keeping the hours it could not use', async () => {
		expect(await pay(later.id)).toMatchObject({ creditUnits: 4, remainingCents: 0 });

		// Booking ahead did not bank the expiring hours: they are all still there.
		const wallet = await getFreeHoursWallet('user-1');
		expect(wallet.balance).toBe(4);
		expect(coveredByFreeHours(asBooking(first), wallet, cfg)).toBe(true);
	});

	it('returns a cancelled booking’s hours to the lots they came from', async () => {
		await pay(later.id);
		await reverseReservationCredits('user-1', later.id);

		expect(ledgerOf(later.id)).toEqual([
			expect.objectContaining({ amount: -4, source: 'reservation' }),
			expect.objectContaining({ amount: 4, origin: 'gift', expiresAt: null, source: 'cancelled' })
		]);
		expect((await getFreeHoursWallet('user-1')).balance).toBe(8);
	});

	it('returns nothing once the lot the hours came from has lapsed', async () => {
		await pay(first.id);
		// The period ends while the booking stands: the lot its hours came from is gone.
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date(resetAt.getTime() + DAY));
		try {
			await reverseReservationCredits('user-1', first.id);
		} finally {
			vi.useRealTimers();
		}

		expect(ledgerOf(first.id).filter((r) => r.source === 'cancelled')).toEqual([
			expect.objectContaining({ amount: 0 })
		]);
		expect((await getFreeHoursWallet('user-1')).balance).toBe(4);
	});
});
