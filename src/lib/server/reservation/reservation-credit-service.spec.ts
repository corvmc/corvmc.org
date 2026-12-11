import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks (used by the reverseReservationCredits tests; the pure
// computeReservationCredit tests below don't touch them)
// ---------------------------------------------------------------------------

// Each awaited db.select() chain consumes the next queued result.
let dbQueryResults: unknown[][] = [];
// Payloads passed to db.update(...).set(...) in call order.
const updateSetPayloads: Record<string, unknown>[] = [];

function chainable() {
	const proxy: any = new Proxy(() => proxy, {
		get(_, prop) {
			if (prop === 'then') {
				const result = dbQueryResults.shift() ?? [];
				return (resolve: (v: unknown) => void) => resolve(result);
			}
			if (prop === 'set') {
				return (payload: Record<string, unknown>) => {
					updateSetPayloads.push(payload);
					return proxy;
				};
			}
			return () => proxy;
		}
	});
	return proxy;
}

vi.mock('#lib/server/db/index.js', () => ({
	db: {
		select: () => chainable(),
		update: () => chainable()
	}
}));

const mockCreditService = {
	hasTransaction: vi.fn(),
	getBalance: vi.fn(),
	getHourLots: vi.fn(),
	spendHours: vi.fn(),
	returnHours: vi.fn(),
	getAllBalances: vi.fn()
};
vi.mock('#lib/server/finance/credit-service.js', () => mockCreditService);

const {
	computeReservationCredit,
	commitReservationCredits,
	reverseReservationCredits,
	freeHoursApplyTo,
	freeHoursResetAt
} = await import('./reservation-credit-service');

// The next reset, and a subscription whose "Resets to N on <date>" shows it.
const RESET_AT = new Date('2026-11-15T08:00:00Z');
const MINUTE = 60_000;
const subscribed = { subscription: { hoursPerReset: 8, creditsResetAt: RESET_AT.toISOString() } };

// hourlyRateCents 1500 ($15/hr) → creditValueCents = 750 (30-min block),
// hoursToCredits(hours) = hours * 2.
const RATE = 1500;

describe('computeReservationCredit', () => {
	it('applies no credit when the balance is zero', () => {
		const r = computeReservationCredit({
			totalCents: 3000,
			durationHours: 2,
			hourlyRateCents: RATE,
			freeHoursBalance: 0
		});
		expect(r).toEqual({ creditUnits: 0, creditDiscountCents: 0, remainingCents: 3000 });
	});

	it('fully covers a session when the balance is ample', () => {
		const r = computeReservationCredit({
			totalCents: 3000,
			durationHours: 2,
			hourlyRateCents: RATE,
			freeHoursBalance: 12
		});
		// 2 hr → 4 credits needed, 4 × 750 = 3000 = total.
		expect(r).toEqual({ creditUnits: 4, creditDiscountCents: 3000, remainingCents: 0 });
	});

	it('partially covers, leaving a cash remainder', () => {
		const r = computeReservationCredit({
			totalCents: 3000,
			durationHours: 2,
			hourlyRateCents: RATE,
			freeHoursBalance: 2 // 2 credits = 1 hour
		});
		expect(r).toEqual({ creditUnits: 2, creditDiscountCents: 1500, remainingCents: 1500 });
	});

	it('never discounts more than the total when balance exceeds need', () => {
		const r = computeReservationCredit({
			totalCents: 1500,
			durationHours: 1,
			hourlyRateCents: RATE,
			freeHoursBalance: 50
		});
		// 1 hr → 2 credits needed; discount capped at total.
		expect(r.creditUnits).toBe(2);
		expect(r.creditDiscountCents).toBe(1500);
		expect(r.remainingCents).toBe(0);
	});

	it('handles half-hour sessions (1 credit)', () => {
		const r = computeReservationCredit({
			totalCents: 750,
			durationHours: 0.5,
			hourlyRateCents: RATE,
			freeHoursBalance: 5
		});
		expect(r).toEqual({ creditUnits: 1, creditDiscountCents: 750, remainingCents: 0 });
	});
});

// ---------------------------------------------------------------------------
// reverseReservationCredits hands the committed units to the lots they came from
// (credit-service.spec.ts covers the lots; the real-SQLite spec covers the flow).
// Query order per call: committed-units sum.
// ---------------------------------------------------------------------------
describe('reverseReservationCredits', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		dbQueryResults = [];
		mockCreditService.hasTransaction.mockResolvedValue(false);
	});

	it('returns the committed units against the reservation that spent them', async () => {
		dbQueryResults = [[{ units: 4 }]];

		await reverseReservationCredits('user-1', 'res-1');

		expect(mockCreditService.returnHours).toHaveBeenCalledWith(
			'user-1',
			expect.objectContaining({
				spendSource: 'reservation',
				spendRef: 'res-1',
				credits: 4,
				source: 'cancelled',
				sourceId: 'res-1'
			})
		);
	});

	it('is a no-op when the reversal was already recorded', async () => {
		mockCreditService.hasTransaction.mockResolvedValue(true);

		await reverseReservationCredits('user-1', 'res-1');

		expect(mockCreditService.returnHours).not.toHaveBeenCalled();
	});

	it('is a no-op when nothing was committed', async () => {
		dbQueryResults = [[{ units: 0 }]];

		await reverseReservationCredits('user-1', 'res-1');

		expect(mockCreditService.returnHours).not.toHaveBeenCalled();
	});
});

const DAY = 24 * 60 * 60_000;
/** One subscription lot of `credits`, lapsing at the reset, read ten days before it. */
const heldLots = (credits: number, expiresAt: Date | null = RESET_AT) => ({
	lots:
		credits > 0
			? [
					{
						id: 1,
						source: 'monthly_allocation',
						sourceId: null,
						origin: 'subscription',
						expiresAt: expiresAt?.getTime() ?? null,
						remaining: credits
					}
				]
			: [],
	now: RESET_AT.getTime() - 10 * DAY
});

// ---------------------------------------------------------------------------
// commitReservationCredits — partial coverage must record creditsUsed too.
// Query order: reservation row (cashDueCents null = uncommitted), then the
// member's subscription; the lots are mocked and the UPDATE payload is
// captured via updateSetPayloads.
// ---------------------------------------------------------------------------
describe('commitReservationCredits', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		dbQueryResults = [];
		updateSetPayloads.length = 0;
	});

	it('records creditsUsed (hours) on a partially covered commit', async () => {
		const startsAt = new Date(RESET_AT.getTime() - 5 * DAY);
		dbQueryResults = [[{ cashDueCents: null, startsAt }], [subscribed]];
		mockCreditService.getHourLots.mockResolvedValue(heldLots(2)); // 2 credits = 1 hour

		const result = await commitReservationCredits({
			userId: 'user-1',
			reservationId: 'res-1',
			totalCents: 3000,
			durationHours: 2,
			hourlyRateCents: RATE
		});

		expect(result).toMatchObject({
			creditUnits: 2,
			creditDiscountCents: 1500,
			remainingCents: 1500,
			alreadyCommitted: false
		});
		expect(updateSetPayloads[0]).toMatchObject({ cashDueCents: 1500, creditsUsed: 1 });
		// The spend names the session it is for, so replay draws from hours live then.
		expect(mockCreditService.spendHours).toHaveBeenCalledWith(
			'user-1',
			2,
			expect.objectContaining({ source: 'reservation', sourceId: 'res-1', appliesAt: startsAt })
		);
	});

	it('leaves creditsUsed null when no credits apply', async () => {
		dbQueryResults = [[{ cashDueCents: null, startsAt: new Date(0) }], [subscribed]];
		mockCreditService.getHourLots.mockResolvedValue(heldLots(0));

		await commitReservationCredits({
			userId: 'user-1',
			reservationId: 'res-1',
			totalCents: 3000,
			durationHours: 2,
			hourlyRateCents: RATE
		});

		expect(mockCreditService.spendHours).not.toHaveBeenCalled();
		expect(updateSetPayloads[0]).toMatchObject({ cashDueCents: 3000, creditsUsed: null });
	});
});

// #2060: free hours pay only for a session that starts before they expire,
// so they never carry into the next allocation period.
describe('free hours stop where their lot does', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		dbQueryResults = [];
		updateSetPayloads.length = 0;
		mockCreditService.getHourLots.mockResolvedValue(heldLots(100));
	});

	it('reads the reset from the subscription, and none without one', () => {
		expect(freeHoursResetAt(subscribed.subscription as never)).toEqual(RESET_AT);
		expect(freeHoursResetAt(null)).toBeNull();
	});

	it('applies to a session one minute before the reset, not one at it', () => {
		expect(freeHoursApplyTo(new Date(RESET_AT.getTime() - MINUTE), RESET_AT)).toBe(true);
		expect(freeHoursApplyTo(RESET_AT, RESET_AT)).toBe(false);
		expect(freeHoursApplyTo(new Date(RESET_AT.getTime() + MINUTE), RESET_AT)).toBe(false);
	});

	it('never applies without a reset date', () => {
		expect(freeHoursApplyTo(new Date(0), null)).toBe(false);
	});

	async function commitFor(startsAt: Date, userRow: unknown = subscribed) {
		dbQueryResults = [[{ cashDueCents: null, startsAt }], [userRow]];
		return commitReservationCredits({
			userId: 'user-1',
			reservationId: 'res-1',
			totalCents: 3000,
			durationHours: 2,
			hourlyRateCents: RATE
		});
	}

	it('commits credits for a session one minute before the lot lapses', async () => {
		const r = await commitFor(new Date(RESET_AT.getTime() - MINUTE));
		expect(r.remainingCents).toBe(0);
		expect(mockCreditService.spendHours).toHaveBeenCalledOnce();
	});

	it('commits none for a session exactly when it lapses, leaving the full price owed', async () => {
		const r = await commitFor(RESET_AT);
		expect(r).toMatchObject({ creditUnits: 0, remainingCents: 3000 });
		expect(mockCreditService.spendHours).not.toHaveBeenCalled();
		expect(updateSetPayloads[0]).toMatchObject({ cashDueCents: 3000, creditsUsed: null });
	});

	it('commits none for a member who holds no hours', async () => {
		mockCreditService.getHourLots.mockResolvedValue(heldLots(0));
		const r = await commitFor(new Date(0), { subscription: null });
		expect(r.remainingCents).toBe(3000);
		expect(mockCreditService.spendHours).not.toHaveBeenCalled();
	});

	it('pays a later session from hours that do not lapse, even with no subscription', async () => {
		mockCreditService.getHourLots.mockResolvedValue(heldLots(100, null));
		const r = await commitFor(new Date(RESET_AT.getTime() + 30 * DAY), { subscription: null });
		expect(r.remainingCents).toBe(0);
	});
});
