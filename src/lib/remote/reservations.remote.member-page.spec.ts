import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockUser } from '#lib/server/db/test-factory.js';
import { noticeFor } from '#lib/server/reservation/conflict-service.js';
import { getByUserId } from '#lib/server/instructor/instructor-service.js';
import { listBookableBands } from '#lib/server/reservation/bookable-bands.js';

// ---------------------------------------------------------------------------
// The member reservations page carries the first-booking rules (#2747) only
// while the member holds no Practice space clearance. The clearance decision
// itself is `noticeFor`'s, pinned in booking-notice.spec.ts; this pins that the
// page query passes it through for the member's own bookings.
// ---------------------------------------------------------------------------

const actingUser = mockUser({ id: 'user-1', name: 'Acting', email: 'acting@example.com' });

vi.mock('#lib/server/db/index.js', () => ({
	db: {
		select: () => {
			const c: Record<string, unknown> = {
				from: () => c,
				where: () => c,
				limit: () => Promise.resolve([{ subscription: null, phone: null }]),
				orderBy: () => Promise.resolve([])
			};
			return c;
		}
	}
}));

vi.mock('#lib/server/authorization.js', () => ({
	can: vi.fn(async () => false),
	requireCapability: vi.fn(async () => actingUser),
	requireUser: () => actingUser,
	requireCapabilityOrOwner: vi.fn(),
	primaryRoleFor: vi.fn()
}));

vi.mock('#lib/server/reservation/config.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/reservation/config.js')>()),
	getReservationConfig: vi.fn(async () => ({ hourlyRateCents: 1500 }))
}));

vi.mock('#lib/server/reservation/conflict-service.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/reservation/conflict-service.js')>()),
	noticeFor: vi.fn()
}));

vi.mock('#lib/server/instructor/instructor-service.js', () => ({
	getByUserId: vi.fn(async () => null)
}));

vi.mock('#lib/server/reservation/bookable-bands.js', () => ({
	listBookableBands: vi.fn(async () => [])
}));

vi.mock('#lib/server/finance/credit-service.js', () => ({
	getBalance: vi.fn(async () => 0),
	getHourSummary: vi.fn(async () => ({
		total: 0,
		bySource: { subscription: 0, volunteering: 0, gift: 0 },
		nextExpiry: null,
		gifts: []
	})),
	getHourLots: vi.fn(async () => ({ lots: [], now: Date.now() }))
}));

vi.mock('#lib/server/feature-flags.js', () => ({ requireFeature: vi.fn(async () => undefined) }));

vi.mock('$app/server', () => ({
	getRequestEvent: () => ({
		locals: { user: actingUser },
		url: new URL('http://localhost/member/reservations'),
		request: { headers: new Headers() }
	}),
	form: (_schema: unknown, handler: (...args: any[]) => any) => {
		(handler as any).__ = { type: 'form' };
		(handler as any).for = () => handler;
		return handler;
	},
	query: (...args: any[]) => {
		const handler = (typeof args[0] === 'function' ? args[0] : args[1]) as (...a: any[]) => any;
		(handler as any).__ = { type: 'query' };
		return handler;
	},
	command: (...args: any[]) => {
		const handler = (typeof args[0] === 'function' ? args[0] : args[1]) as (...a: any[]) => any;
		(handler as any).__ = { type: 'command' };
		return handler;
	}
}));

const { getMemberReservationsPage } = (await import('#lib/remote/reservations.remote.js')) as any;

beforeEach(() => {
	vi.mocked(noticeFor).mockReset();
});

describe('getMemberReservationsPage first-booking rules', () => {
	it('carries the notice and tour for a member without the clearance', async () => {
		vi.mocked(noticeFor).mockResolvedValue({ minutes: 4320, newMember: true, tourMinutes: 30 });

		const page = await getMemberReservationsPage();

		expect(page.firstBooking).toEqual({ noticeMinutes: 4320, tourMinutes: 30 });
		expect(noticeFor).toHaveBeenCalledWith(expect.anything(), {
			userId: actingUser.id,
			bookerType: 'user'
		});
	});

	it('carries nothing for a cleared member', async () => {
		vi.mocked(noticeFor).mockResolvedValue({ minutes: 60, newMember: false, tourMinutes: 0 });

		const page = await getMemberReservationsPage();

		expect(page.firstBooking).toBeNull();
	});
});

// The page offers Book teaching time only on this flag; `requireInstructor` refuses the rest.
describe('getMemberReservationsPage teaching', () => {
	beforeEach(() => {
		vi.mocked(noticeFor).mockResolvedValue({ minutes: 60, newMember: false, tourMinutes: 0 });
	});

	it('offers teaching only to an active instructor', async () => {
		const asStatus = async (status: string | null) => {
			vi.mocked(getByUserId).mockResolvedValue((status ? { id: 'ins-1', status } : null) as never);
			return (await getMemberReservationsPage()).isInstructor;
		};

		expect(await asStatus('active')).toBe(true);
		for (const status of [null, 'requested', 'rejected', 'paused', 'retired']) {
			expect(await asStatus(status)).toBe(false);
		}
	});
});

// The For choices: bands come from `listBookableBands` (its own spec pins the guard parity),
// Teaching from the instructor's status, and both for the member asking.
describe('getMemberReservationsPage booking choices', () => {
	beforeEach(() => {
		vi.mocked(noticeFor).mockResolvedValue({ minutes: 60, newMember: false, tourMinutes: 0 });
	});

	it("offers the member's own bands and Teaching", async () => {
		const bands = [{ slug: 'duo', name: 'Duo', hasSustainingMember: true }];
		vi.mocked(listBookableBands).mockResolvedValue(bands);
		vi.mocked(getByUserId).mockResolvedValue({ id: 'ins-1', status: 'active' } as never);

		const { booking } = await getMemberReservationsPage();

		expect(listBookableBands).toHaveBeenCalledWith(actingUser.id);
		expect(booking).toEqual({ isSustaining: false, isInstructor: true, bands });
	});

	it('offers neither to a member of no band who does not teach', async () => {
		vi.mocked(listBookableBands).mockResolvedValue([]);
		vi.mocked(getByUserId).mockResolvedValue(null as never);

		const { booking } = await getMemberReservationsPage();

		expect(booking).toEqual({ isSustaining: false, isInstructor: false, bands: [] });
	});
});
