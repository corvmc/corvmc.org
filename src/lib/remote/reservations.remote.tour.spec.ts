import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * A tour is its own reservation linked to its practice booking (#3511). The
 * staff detail names the pair both ways, and the member detail and list mark
 * the tour and offer it nothing. Real SQLite, because the link is a column the
 * queries read.
 */

const { sqlite, testDb } = await vi.hoisted(async () => {
	const { migratedSqlite } = await import('#lib/server/testing/migrated-sqlite.js');
	return migratedSqlite();
});
vi.mock('#lib/server/db/index.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/db/index.js')>()),
	db: testDb
}));
vi.mock('#lib/server/site-config/site-config-service.js', () => ({
	getConfigsByPrefix: vi.fn(async () => ({})),
	config: vi.fn(async () => 0)
}));

const viewer = vi.hoisted(() => ({
	user: { id: 'wren', name: 'Wren', email: 'wren@example.com' }
}));
vi.mock('#lib/server/authorization.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/authorization.js')>()),
	can: vi.fn(async () => true),
	requireCapability: vi.fn(async () => viewer.user),
	requireUser: () => viewer.user
}));
vi.mock('$app/server', () => ({
	getRequestEvent: () => ({
		locals: { user: viewer.user },
		url: new URL('http://localhost/member/reservations')
	}),
	command: (_schema: unknown, handler: (...args: any[]) => any) =>
		Object.assign(handler, { __: { type: 'command' } }),
	form: (_schema: unknown, handler: (...args: any[]) => any) =>
		Object.assign(handler, { __: { type: 'form' }, for: () => handler }),
	query: (...args: unknown[]) => {
		const fn = (typeof args[0] === 'function' ? args[0] : args[1]) as any;
		return Object.assign(fn, { __: { type: 'query' }, batch: fn });
	}
}));

const remote = (await import('#lib/remote/reservations.remote.js')) as any;
const { reservation } = await import('#lib/server/db/schema/reservation.js');

const HOUR = 3_600_000;
// Whole seconds, as the timestamp column stores them.
const at = (hours: number) => new Date(Math.floor((Date.now() + hours * HOUR) / 1000) * 1000);

beforeEach(async () => {
	sqlite.exec('delete from reservation');
	sqlite.exec('delete from user');
	sqlite.exec(
		`insert into user (id, name, email, email_verified) values ('wren', 'Wren', 'wren@example.com', 1)`
	);
	const base = { bookerType: 'user' as const, bookerId: 'wren', createdByUserId: 'wren' };
	await testDb.insert(reservation).values([
		{ ...base, id: 'practice', status: 'confirmed', startsAt: at(48), endsAt: at(50) },
		{
			...base,
			id: 'tour',
			status: 'confirmed',
			startsAt: at(47.5),
			endsAt: at(48),
			cashDueCents: 0,
			tourForReservationId: 'practice'
		}
	]);
});

describe('staff detail', () => {
	it('names the tour on the booking and the booking on the tour', async () => {
		const practice = await remote.getStaffReservationDetail('practice');
		expect(practice.tourFor).toBeNull();
		expect(practice.tour).toMatchObject({ id: 'tour', status: 'confirmed' });

		const tour = await remote.getStaffReservationDetail('tour');
		expect(tour.tourFor).toBe('practice');
		expect(tour.tour).toBeNull();
	});

	it('flags only the practice booking as the first visit', async () => {
		expect((await remote.getStaffReservationDetail('practice')).isFirstReservation).toBe(true);
		expect((await remote.getStaffReservationDetail('tour')).isFirstReservation).toBe(false);
	});
});

describe('member views', () => {
	it('marks the tour on the detail page, charges no hours and offers no reader payment', async () => {
		const tour = await remote.getReservationDetail('tour');
		expect(tour).toMatchObject({ isTour: true, durationHours: 0, totalCents: 0 });
		expect(tour.reader.payable).toBe(false);
		expect((await remote.getReservationDetail('practice')).isTour).toBe(false);
	});

	it('lists the tour as its own row, marked', async () => {
		const rows = await remote.getReservations();
		const flags = Object.fromEntries(
			rows.map((r: { id: string; isTour: boolean }) => [r.id, r.isTour])
		);
		expect(flags).toEqual({ tour: true, practice: false });
	});
});
