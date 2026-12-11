import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockUser } from '#lib/server/db/test-factory.js';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------
//
// getReservations must show the *full* room price for uncommitted bookings and
// only flag that credits are available — it must NOT project a discounted price
// from the live free-hours balance. Projecting a discount on the listing drifts
// from the confirm/pay modal (which applies credits live, at the moment of the
// charge), producing the "$52.50 on the card but $120 at Pay Ahead" mismatch.
// Committed rows keep the real cash owed (cashDueCents).

let selectResult: unknown[] = [];

function chainable() {
	const proxy: any = new Proxy(() => proxy, {
		get(_, prop) {
			if (prop === 'then') {
				return (resolve: (v: unknown[]) => void) => resolve(selectResult);
			}
			return () => proxy;
		}
	});
	return proxy;
}

vi.mock('#lib/server/db/index.js', () => ({
	db: { select: () => chainable() }
}));

vi.mock('#lib/server/site-config/site-config-service.js', () => ({
	config: vi.fn(async () => 1500) // reservation.hourlyRateCents → $15/hr
}));

// `termsFor` and `getBookingTerms` come through real: they are pure, and a
// stubbed rate resolver would let this spec pass while the resolver it is
// standing in for returned something else. Only the config *read* is faked.
vi.mock('#lib/server/reservation/config.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/reservation/config.js')>()),
	getReservationConfig: vi.fn(async () => ({ hourlyRateCents: 1500 }))
}));

let freeHoursBalance = 0;
vi.mock('#lib/server/finance/credit-service.js', () => ({
	getBalance: vi.fn(async () => freeHoursBalance)
}));

// The wallet's subscription read goes through `db`, which this spec answers
// with reservation rows, so only that read is replaced; the pricing is real.
let resetAt: Date | null = new Date('2099-01-01T00:00:00Z');
vi.mock('#lib/server/reservation/reservation-credit-service.js', async (importOriginal) => ({
	...(await importOriginal<
		typeof import('#lib/server/reservation/reservation-credit-service.js')
	>()),
	getFreeHoursWallet: vi.fn(async () => ({ balance: freeHoursBalance, resetAt }))
}));

const testUser = mockUser({ id: 'user-1', name: 'Test Member', email: 'member@example.com' });

vi.mock('$app/server', () => ({
	getRequestEvent: () => ({
		locals: { user: testUser },
		url: new URL('http://localhost/member/reservations'),
		request: { headers: new Headers() }
	}),
	command: (_schema: unknown, handler: (...args: any[]) => any) => {
		(handler as any).__ = { type: 'command' };
		return handler;
	},
	form: (_schema: unknown, handler: (...args: any[]) => any) => {
		const fn = handler;
		(fn as any).__ = { type: 'form' };
		(fn as any).for = () => fn;
		return fn;
	},
	query: (...args: unknown[]) => {
		const handler = typeof args[0] === 'function' ? args[0] : args[1];
		const fn = handler as (...args: any[]) => any;
		(fn as any).__ = { type: 'query' };
		return fn;
	}
}));

const { getReservations } = (await import('#lib/remote/reservations.remote.js')) as any;

// An 8-hour booking: 8 × $15 = $120 gross.
function eightHourRow(overrides: Record<string, unknown> = {}) {
	const startsAt = new Date('2026-06-11T16:00:00Z');
	const endsAt = new Date('2026-06-12T00:00:00Z');
	return {
		id: 'res-8h',
		status: 'confirmed',
		startsAt,
		endsAt,
		tourMinutes: 0,
		cashDueCents: null,
		...overrides
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	selectResult = [];
	freeHoursBalance = 0;
	resetAt = new Date('2099-01-01T00:00:00Z');
});

describe('getReservations pricing', () => {
	// The tour before a new member's booking is a row of its own: free, and nothing
	// the free hours could settle (#3511).
	it('marks a tour, charges nothing for it and offers no credits', async () => {
		freeHoursBalance = 16;
		selectResult = [
			eightHourRow({
				endsAt: new Date('2026-06-11T16:30:00Z'),
				tourForReservationId: 'res-practice',
				cashDueCents: 0
			})
		];

		const [row] = await getReservations();

		expect(row).toMatchObject({
			isTour: true,
			price: 0,
			creditsAvailable: false,
			payableWithCredits: false
		});
	});

	it('shows the full price (not a projected discount) for an uncommitted booking when the member has free hours', async () => {
		freeHoursBalance = 16; // 8 hours of credits — enough to fully cover the booking
		selectResult = [eightHourRow()];

		const [row] = await getReservations();

		expect(row.price).toBe(120); // full $120, NOT discounted to $0
		expect(row.creditsAvailable).toBe(true); // indicator that credits will apply
	});

	it('does not flag creditsAvailable when the member has no free hours', async () => {
		freeHoursBalance = 0;
		selectResult = [eightHourRow()];

		const [row] = await getReservations();

		expect(row.price).toBe(120);
		expect(row.creditsAvailable).toBe(false);
	});

	it('shows the committed cash owed for a confirmed booking, regardless of live balance', async () => {
		freeHoursBalance = 16;
		selectResult = [eightHourRow({ status: 'confirmed', cashDueCents: 5250 })];

		const [row] = await getReservations();

		expect(row.price).toBe(52.5); // the real remainder, from cashDueCents
		expect(row.creditsAvailable).toBe(false); // already committed — nothing left to apply
	});

	it('shows $0 for a confirmed booking fully covered by credits', async () => {
		selectResult = [eightHourRow({ status: 'confirmed', cashDueCents: 0 })];

		const [row] = await getReservations();

		expect(row.price).toBe(0);
		expect(row.creditsAvailable).toBe(false);
	});
});

// #2054: the card offers "Pay with credits" exactly where `payForReservation`
// would settle from free hours alone.
describe('getReservations payableWithCredits', () => {
	const HOUR = 60 * 60 * 1000;
	// A 2-hour booking needs 4 credits (30-minute blocks).
	function twoHourRow(startsInHours: number, overrides: Record<string, unknown> = {}) {
		const startsAt = new Date(Date.now() + startsInHours * HOUR);
		return {
			id: 'res-2h',
			status: 'confirmed',
			startsAt,
			endsAt: new Date(startsAt.getTime() + 2 * HOUR),
			tourMinutes: 0,
			cashDueCents: null,
			...overrides
		};
	}

	it('is true inside the confirmation window when free hours cover all of it', async () => {
		freeHoursBalance = 4;
		selectResult = [twoHourRow(24)];
		const [row] = await getReservations();
		expect(row.payableWithCredits).toBe(true);
	});

	it('is false when free hours cover only part of it', async () => {
		freeHoursBalance = 3;
		selectResult = [twoHourRow(24)];
		const [row] = await getReservations();
		expect(row.creditsAvailable).toBe(true);
		expect(row.payableWithCredits).toBe(false);
	});

	// #2060: the window does not gate a free-hours settle; the next reset does.
	it('is true before the confirmation window opens when the session precedes the reset', async () => {
		freeHoursBalance = 4;
		const row10 = twoHourRow(24 * 10);
		resetAt = new Date(row10.startsAt.getTime() + 60_000); // one minute after it starts
		selectResult = [row10];
		const [row] = await getReservations();
		expect(row.payableWithCredits).toBe(true);
	});

	it('is false for a session that starts exactly at the reset, and credits do not apply', async () => {
		freeHoursBalance = 4;
		const row10 = twoHourRow(24 * 10);
		resetAt = row10.startsAt;
		selectResult = [row10];
		const [row] = await getReservations();
		expect(row.creditsAvailable).toBe(false);
		expect(row.payableWithCredits).toBe(false);
	});

	it('is false for a member with no reset date, whatever the balance', async () => {
		freeHoursBalance = 4;
		resetAt = null;
		selectResult = [twoHourRow(24)];
		const [row] = await getReservations();
		expect(row.creditsAvailable).toBe(false);
		expect(row.payableWithCredits).toBe(false);
	});

	it('is false for a waitlisted booking or one whose credits are committed', async () => {
		freeHoursBalance = 4;
		selectResult = [
			twoHourRow(24, { status: 'waitlisted' }),
			twoHourRow(24, { id: 'res-c', status: 'confirmed', cashDueCents: 1500 })
		];
		const rows = await getReservations();
		expect(rows.map((r: { payableWithCredits: boolean }) => r.payableWithCredits)).toEqual([
			false,
			false
		]);
	});
});
