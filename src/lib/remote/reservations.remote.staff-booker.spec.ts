/**
 * Staff booking for a member posts `bandId: ''` (#3447). The booker is the
 * member then, never the empty string.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('#lib/server/authorization.js', () => ({
	requireUser: vi.fn(() => ({ id: 'user-1', email: 'u@example.com', name: 'U' })),
	requireCapability: vi.fn(async () => ({ id: 'staff-1' })),
	can: vi.fn(async () => false)
}));
const staffCreate = vi.fn(async (_p: unknown) => ({ id: 'res-2' }));
vi.mock('#lib/server/reservation/reservation-service.js', () => ({
	create: vi.fn(),
	staffCreate,
	createWaitlisted: vi.fn(),
	confirm: vi.fn(),
	cancel: vi.fn()
}));
vi.mock('#lib/server/reservation/conflict-service.js', () => ({
	getConflictDetails: vi.fn(async () => [])
}));
vi.mock('#lib/server/reservation/reservation-credit-service.js', () => ({
	commitReservationCredits: vi.fn(async () => undefined)
}));
vi.mock('#lib/server/reservation/config.js', () => ({
	getReservationConfig: vi.fn(async () => ({ hourlyRateCents: 1500 })),
	termsFor: vi.fn(() => ({ hourlyRateCents: 1500 })),
	getBookingTerms: vi.fn()
}));
vi.mock('#lib/server/user/user-service.js', () => ({
	ensureContactPhone: vi.fn(async () => true)
}));
vi.mock('#lib/server/reservation/outstanding-fees.js', () => ({
	assertFeeGateAllows: vi.fn(),
	getFeeGate: vi.fn()
}));

function chainable(): unknown {
	const proxy: unknown = new Proxy(() => proxy, {
		get(_t, prop) {
			if (prop === 'then') return (resolve: (v: unknown[]) => void) => resolve([]);
			return () => proxy;
		}
	});
	return proxy;
}
vi.mock('#lib/server/db/index.js', () => ({ db: { select: () => chainable() } }));

vi.mock('$app/server', () => ({
	getRequestEvent: () => ({
		locals: { user: { id: 'user-1', email: 'u@example.com', name: 'U' } },
		url: new URL('https://example.org')
	}),
	query: (...a: unknown[]) => tag(a, 'query'),
	form: (...a: unknown[]) => tag(a, 'form'),
	command: (...a: unknown[]) => tag(a, 'command')
}));

function tag(args: unknown[], type: string) {
	const handler = (typeof args[0] === 'function' ? args[0] : args[1]) as (
		...a: unknown[]
	) => Promise<unknown>;
	const fn =
		type === 'query'
			? (...a: unknown[]) => ({
					then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) =>
						handler(...a).then(ok, ko),
					refresh: () => Promise.resolve()
				})
			: handler;
	Object.assign(fn, { __: { type }, for: () => fn });
	return fn;
}

const issue = new Proxy({}, { get: () => (m: string) => ({ message: m }) });
const { createReservation } = (await import('./reservations.remote')) as unknown as Record<
	string,
	(d: unknown, i?: unknown) => Promise<unknown>
>;

const booking = {
	memberId: 'member-9',
	date: '2026-09-15',
	startTime: '16:00',
	endTime: '18:00',
	overrideConflicts: false
};

beforeEach(() => vi.clearAllMocks());

describe('createReservation booker', () => {
	it('is the member when the form posts an empty bandId', async () => {
		await createReservation({ ...booking, bandId: '' }, issue);
		expect(staffCreate).toHaveBeenCalledWith(
			expect.objectContaining({ bookerType: 'user', bookerId: 'member-9' })
		);
	});
});
