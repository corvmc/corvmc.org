import { describe, it, expect, vi, beforeEach } from 'vitest';
import { drizzle } from 'drizzle-orm/d1';

/**
 * A tour is its own reservation, linked to the practice booking it precedes
 * (#3511). Every reader that counts, moves, cancels or messages bookings has to
 * handle one, so each is run here over a real SQLite with a tour row present.
 */

const { sqlite, testDb, emit, hasConflictMock } = await vi.hoisted(async () => {
	const { migratedSqlite } = await import('#lib/server/testing/migrated-sqlite.js');
	return {
		...migratedSqlite(),
		emit: vi.fn(),
		hasConflictMock: vi.fn()
	};
});

vi.mock('#lib/server/db/index.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/db/index.js')>()),
	db: testDb
}));
vi.mock('#lib/server/event-bus/event-bus.js', () => ({ domainEvents: { emit, on: vi.fn() } }));
vi.mock('./conflict-service', () => ({
	validateBooking: vi.fn(),
	hasConflict: hasConflictMock,
	getConflictDetails: vi.fn()
}));
vi.mock('#lib/server/finance/payment-service.js', () => ({ refund: vi.fn() }));
vi.mock('#lib/server/stripe.js', () => ({ stripe: {} }));
vi.mock('$app/server', () => ({ getRequestEvent: vi.fn() }));

const {
	cancel,
	adjustWindow,
	isFirstReservationSql,
	priorBookingCount,
	ReservationAuthorizationError
} = await import('./reservation-service');
const { tourOf, notATourSql } = await import('./tour');
const { roomBookedBefore } = await import('./room-booked-before');
const { reservation } = await import('#lib/server/db/schema/reservation.js');
const { db } = await import('#lib/server/db/index.js');
const { eq } = await import('drizzle-orm');

const at = (minutes: number) => 1_900_000_000 + minutes * 60;
const date = (minutes: number) => new Date(at(minutes) * 1000);

// The practice booking is [60, 180) minutes; its tour is the half hour before.
function seedPair(opts: { status?: string } = {}) {
	const status = opts.status ?? 'confirmed';
	const insert = sqlite.prepare(
		`insert into reservation
			(id, booker_type, booker_id, created_by_user_id, status, starts_at, ends_at, tour_for_reservation_id)
		 values (?, 'user', 'u-wren', 'u-wren', ?, ?, ?, ?)`
	);
	insert.run('practice', status, at(60), at(180), null);
	insert.run('tour', status, at(30), at(60), 'practice');
}

const statusOf = (id: string) =>
	(sqlite.prepare('select status from reservation where id = ?').get(id) as { status: string })
		.status;

beforeEach(() => {
	emit.mockReset();
	hasConflictMock.mockReset().mockResolvedValue(false);
	sqlite.exec('delete from reservation');
	sqlite.exec('delete from user');
	sqlite.exec(
		`insert into user (id, name, email) values ('u-wren', 'Wren', 'wren@example.com'),
			('u-staff', 'Staff', 'staff@example.com')`
	);
});

describe('first visit', () => {
	it('marks the practice booking first and never the tour that starts before it', async () => {
		seedPair();
		const rows = await db
			.select({ id: reservation.id, first: isFirstReservationSql() })
			.from(reservation);
		const first = Object.fromEntries(rows.map((r) => [r.id, Number(r.first)]));
		expect(first).toEqual({ practice: 1, tour: 0 });
	});

	it('counts no prior booking before the practice booking', async () => {
		seedPair();
		expect(await priorBookingCount('u-wren', date(60), 'practice')).toBe(0);
	});

	it('still counts a real earlier booking as history', async () => {
		seedPair();
		sqlite
			.prepare(
				`insert into reservation (id, booker_type, booker_id, created_by_user_id, status, starts_at, ends_at)
				 values ('earlier', 'user', 'u-wren', 'u-wren', 'completed', ?, ?)`
			)
			.run(at(-600), at(-540));
		expect(await priorBookingCount('u-wren', date(60), 'practice')).toBe(1);
		const [row] = await db
			.select({ first: isFirstReservationSql() })
			.from(reservation)
			.where(eq(reservation.id, 'practice'));
		expect(Number(row.first)).toBe(0);
	});
});

describe('tour lookup', () => {
	it('finds the live tour of a practice booking and not a cancelled one', async () => {
		seedPair();
		expect((await tourOf('practice'))?.id).toBe('tour');
		sqlite.exec(`update reservation set status = 'cancelled' where id = 'tour'`);
		expect(await tourOf('practice')).toBeNull();
	});

	it('filters tour rows out of a list', async () => {
		seedPair();
		const rows = await db.select({ id: reservation.id }).from(reservation).where(notATourSql());
		expect(rows.map((r) => r.id)).toEqual(['practice']);
	});

	it('allows one live tour per booking', () => {
		seedPair();
		expect(() =>
			sqlite
				.prepare(
					`insert into reservation (id, booker_type, booker_id, created_by_user_id, status, starts_at, ends_at, tour_for_reservation_id)
					 values ('tour-2', 'user', 'u-wren', 'u-wren', 'confirmed', ?, ?, 'practice')`
				)
				.run(at(0), at(30))
		).toThrow(/UNIQUE/);
	});

	it('deletes a tour with its booking', () => {
		// D1 enforces foreign keys; this driver leaves them off until asked.
		sqlite.pragma('foreign_keys = ON');
		seedPair();
		sqlite.exec(`delete from reservation where id = 'practice'`);
		expect(sqlite.prepare('select count(*) as n from reservation').get()).toEqual({ n: 0 });
	});
});

describe('cancel', () => {
	it('takes the tour with the practice booking', async () => {
		seedPair();
		await cancel('practice', 'u-wren', 'Changed plans');
		expect(statusOf('practice')).toBe('cancelled');
		expect(statusOf('tour')).toBe('cancelled');
		expect(emit).toHaveBeenCalledTimes(1);
		expect(emit.mock.calls[0][0]).toBe('reservation.cancelled');
	});

	it('does not let a member cancel the tour alone', async () => {
		seedPair();
		await expect(cancel('tour', 'u-wren')).rejects.toBeInstanceOf(ReservationAuthorizationError);
		expect(statusOf('tour')).toBe('confirmed');
	});

	it('lets staff cancel the tour alone, with no event and the booking left standing', async () => {
		seedPair();
		await cancel('tour', 'u-staff', 'Tour done', { staffOverride: true });
		expect(statusOf('tour')).toBe('cancelled');
		expect(statusOf('practice')).toBe('confirmed');
		expect(emit).not.toHaveBeenCalled();
	});
});

describe('adjustWindow', () => {
	it('moves the tour by the same delta and checks the room over both', async () => {
		seedPair();
		await adjustWindow('practice', date(120), date(240));

		const [practice, tour] = ['practice', 'tour'].map(
			(id) =>
				sqlite.prepare('select starts_at s, ends_at e from reservation where id = ?').get(id) as {
					s: number;
					e: number;
				}
		);
		expect(practice).toEqual({ s: at(120), e: at(240) });
		expect(tour).toEqual({ s: at(90), e: at(120) });
		expect(hasConflictMock).toHaveBeenCalledWith(date(90), date(240), ['practice', 'tour']);
	});

	it('refuses when the tour’s new window is taken', async () => {
		seedPair();
		hasConflictMock.mockResolvedValue(true);
		await expect(adjustWindow('practice', date(120), date(240))).rejects.toThrow();
		expect(statusOf('practice')).toBe('confirmed');
		expect(
			(
				sqlite.prepare('select starts_at s from reservation where id = ?').get('tour') as {
					s: number;
				}
			).s
		).toBe(at(30));
	});
});

describe('door code window', () => {
	it('does not read the member’s own tour as another booking running into their code', async () => {
		seedPair();
		const bookedBefore = await roomBookedBefore([{ id: 'practice', startsAt: date(60) }]);
		expect(bookedBefore.has('practice')).toBe(false);
	});
});

describe('the schema', () => {
	it('renders the tour clause qualified, so a correlated subquery cannot bind it to r0', () => {
		const { sql } = drizzle({} as never)
			.select({ id: reservation.id, first: isFirstReservationSql() })
			.from(reservation)
			.toSQL();
		expect(sql).toContain('"reservation"."tour_for_reservation_id" is null');
		expect(sql).toContain('r0.tour_for_reservation_id is null');
	});
});
