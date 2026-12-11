import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * #2565: a member without a current Practice space clearance books 3 days ahead;
 * once shown around (or waived), the room's 1-hour minimum. Staff bypass both.
 * Real SQLite, so the clearance predicate and the migration's catalog row are real.
 */

const { sqlite, testDb } = await vi.hoisted(async () => {
	const { migratedSqlite } = await import('#lib/server/testing/migrated-sqlite.js');
	return migratedSqlite();
});
vi.mock('#lib/server/db/index.js', () => ({ db: testDb, getRowCount: () => 0 }));
vi.mock('#lib/server/event-bus/event-bus.js', () => ({
	domainEvents: { emit: vi.fn(), on: vi.fn() }
}));
vi.mock('#lib/server/site-config/site-config-service.js', () => ({
	config: vi.fn(),
	getConfigsByPrefix: vi.fn(async () => ({
		operatingHoursStart: '09:00',
		operatingHoursEnd: '22:00',
		minAdvanceMinutes: 60,
		newMemberMinAdvanceMinutes: 4320
	}))
}));

const {
	create,
	createWaitlisted,
	staffCreate,
	ReservationValidationError,
	ReservationConflictError,
	confirmWaitlistedBooking
} = await import('./reservation-service');
const { domainEvents } = await import('#lib/server/event-bus/event-bus.js');
const { validateBooking, getAvailableSlots, noticeFor, isBookableStart } =
	await import('./conflict-service');
const { billableHours } = await import('./reservation-credit-service');
const siteConfig = await import('#lib/server/site-config/site-config-service.js');
const { getReservationConfig } = await import('./config');
const { completeOrientation, waiveOrientation } =
	await import('#lib/server/volunteer/orientation-service.js');
const { buildDateInTz } = await import('./timezone');

// An orientation role is set unless a test says otherwise: #2565 uses
// the 3-day notice only while the orientation shift is on (#2752).
const withRole = async (key: string) =>
	key === 'volunteer.orientationRoleId' ? 'role-orientation' : '';

const at = (date: string, time: string) => buildDateInTz(date, time, 'America/Los_Angeles');
// Monday 10:00 club time. Wednesday noon is two days out; today 12:00 two hours.
const NOW = at('2026-07-13', '10:00');
const TWO_DAYS = { startsAt: at('2026-07-15', '12:00'), endsAt: at('2026-07-15', '13:00') };
const TWO_HOURS = { startsAt: at('2026-07-13', '12:00'), endsAt: at('2026-07-13', '13:00') };
const ONE_HOUR = { startsAt: at('2026-07-13', '11:00'), endsAt: at('2026-07-13', '12:00') };
const FOUR_DAYS = { startsAt: at('2026-07-17', '12:00'), endsAt: at('2026-07-17', '13:00') };

const own = (userId: string, slot: { startsAt: Date; endsAt: Date }) => ({
	userId,
	bookerType: 'user' as const,
	bookerId: userId,
	...slot
});

/** A teaching booking: `bookerId` names the instructor row (#2808). */
const teaching = (userId: string, slot: { startsAt: Date; endsAt: Date }) => ({
	userId,
	bookerType: 'instructor' as const,
	bookerId: 'instr-1',
	...slot
});

const grants = (userId: string) =>
	sqlite
		.prepare(
			`select granted_by_user_id as by, notes from member_certification
			 where user_id = ? and certification_id = 'practice-space'`
		)
		.all(userId);

type TourRow = {
	booker_type: string;
	booker_id: string;
	created_by_user_id: string;
	status: string;
	starts_at: number;
	ends_at: number;
	cash_due_cents: number | null;
	credits_used: number | null;
	lock_code: string | null;
};

const toursOf = (id: string) =>
	sqlite
		.prepare('select * from reservation where tour_for_reservation_id = ?')
		.all(id) as TourRow[];

const rowOf = (r: TourRow) => ({
	startsAt: new Date(r.starts_at * 1000),
	endsAt: new Date(r.ends_at * 1000)
});

const statusOf = (id: string) =>
	(sqlite.prepare('select status from reservation where id = ?').get(id) as { status: string })
		.status;

beforeEach(() => {
	vi.mocked(domainEvents.emit).mockClear();
	vi.mocked(siteConfig.config).mockImplementation(withRole);
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	sqlite.exec(
		'delete from reservation; delete from member_certification; delete from member_orientation; delete from user;'
	);
	sqlite.exec(
		`insert into user (id, name, email) values
			('u-new', 'New', 'new@x.test'), ('u-staff', 'Staff', 'staff@x.test')`
	);
});
afterEach(() => {
	vi.useRealTimers();
});

describe('new-member notice', () => {
	it('refuses a member with no clearance booking 2 days out', async () => {
		await expect(create(own('u-new', TWO_DAYS))).rejects.toBeInstanceOf(ReservationValidationError);
		const result = await validateBooking(TWO_DAYS.startsAt, TWO_DAYS.endsAt, { userId: 'u-new' });
		expect(result.code).toBe('NEW_MEMBER_NOTICE');
	});

	it('refuses the same booking through the waitlist', async () => {
		await expect(createWaitlisted(own('u-new', TWO_DAYS))).rejects.toBeInstanceOf(
			ReservationValidationError
		);
	});

	it('accepts the member 3 or more days out', async () => {
		const row = await create(own('u-new', FOUR_DAYS));
		expect(row.status).toBe('confirmed');
	});

	it('lets the member book 2 hours out once their orientation is completed', async () => {
		sqlite.exec(`insert into member_orientation (id, user_id) values ('mo-1', 'u-new')`);
		await completeOrientation('u-new', { completedByUserId: 'u-staff' });

		const row = await create(own('u-new', TWO_HOURS));
		expect(row.status).toBe('confirmed');
		expect(grants('u-new')).toEqual([{ by: 'u-staff', notes: null }]);
	});

	it('grants it on a waiver with the reason, and never twice', async () => {
		await waiveOrientation('u-new', { waivedByUserId: 'u-staff', reason: 'Played here for years' });
		await completeOrientation('u-new', { completedByUserId: null });

		expect(grants('u-new')).toEqual([{ by: 'u-staff', notes: 'Played here for years' }]);
		expect(
			(await validateBooking(TWO_HOURS.startsAt, TWO_HOURS.endsAt, { userId: 'u-new' })).valid
		).toBe(true);
	});

	it('does not count a revoked clearance', async () => {
		await waiveOrientation('u-new', { waivedByUserId: 'u-staff', reason: 'Knows the room' });
		sqlite.exec(
			`update member_certification set revoked_at = ${Math.floor(NOW.getTime() / 1000) - 60}, revoked_reason = 'Wrong member'`
		);
		const result = await validateBooking(TWO_DAYS.startsAt, TWO_DAYS.endsAt, { userId: 'u-new' });
		expect(result.code).toBe('NEW_MEMBER_NOTICE');
	});

	// #3028: a bandmate's clearance clears the member while both are active in the band.
	it('lets a member cleared through a bandmate book 2 hours out', async () => {
		sqlite.exec(
			`delete from group_member; delete from "group";
			 insert into user (id, name, email) values ('u-mate', 'Mate', 'mate@x.test');
			 insert into "group" (id, kind, name, slug) values ('g-1', 'band', 'Static', 'static');
			 insert into group_member (id, group_id, user_id, role, status) values
				('gm-1', 'g-1', 'u-new', 'member', 'active'), ('gm-2', 'g-1', 'u-mate', 'owner', 'active');`
		);
		await waiveOrientation('u-mate', { waivedByUserId: 'u-staff', reason: 'Knows the room' });

		const notice = await noticeFor(await getReservationConfig(), { userId: 'u-new' });
		expect(notice).toEqual({ minutes: 60, newMember: false, tourMinutes: 0 });
		const row = await create(own('u-new', TWO_HOURS));
		expect(row.status).toBe('confirmed');
		expect(grants('u-new')).toEqual([]);
	});

	it('lets staff book an uncleared member 1 hour out', async () => {
		const row = await staffCreate({ ...own('u-new', ONE_HOUR), staffUserId: 'u-staff' });
		expect(row.status).toBe('confirmed');
	});

	it('leaves a band booking on the room minimum', async () => {
		const result = await validateBooking(TWO_HOURS.startsAt, TWO_HOURS.endsAt, {
			userId: 'u-new',
			bookerType: 'group'
		});
		expect(result.valid).toBe(true);
	});

	// #2808: teaching needs neither the clearance nor the new-member notice.
	it('lets an uncleared teacher book teaching time on the room minimum', async () => {
		const notice = await noticeFor(await getReservationConfig(), {
			userId: 'u-new',
			bookerType: 'instructor'
		});
		expect(notice).toEqual({ minutes: 60, newMember: false, tourMinutes: 0 });
		const row = await create(teaching('u-new', TWO_HOURS));
		expect(row.status).toBe('confirmed');
	});

	it('offers the uncleared member no start before the notice', async () => {
		const notice = await noticeFor(await getReservationConfig(), { userId: 'u-new' });
		expect(notice).toEqual({ minutes: 4320, newMember: true, tourMinutes: 0 });

		const wednesday = await getAvailableSlots('2026-07-15', { minAdvanceMinutes: notice.minutes });
		expect(wednesday.some((s) => s.available)).toBe(false);
		const thursday = await getAvailableSlots('2026-07-16', { minAdvanceMinutes: notice.minutes });
		expect(thursday.find((s) => s.startTime === '10:00')?.available).toBe(true);
	});
});

/** #2752: with no orientation role nobody runs a tour, so the 3 days buy nothing. */
describe('no orientation role', () => {
	beforeEach(() => {
		vi.mocked(siteConfig.config).mockImplementation(async () => '');
	});

	it('gives an uncleared member the room minimum and no tour', async () => {
		const notice = await noticeFor(await getReservationConfig(), { userId: 'u-new' });
		expect(notice).toEqual({ minutes: 60, newMember: false, tourMinutes: 0 });
	});

	it('accepts the uncleared member 2 hours out', async () => {
		const row = await create(own('u-new', TWO_HOURS));
		expect(row.status).toBe('confirmed');
		expect(toursOf(row.id)).toEqual([]);
	});
});

/** #2568: with an orientation role set, a new member's booking starts with a tour. */
describe('tour time', () => {
	beforeEach(() => {
		vi.mocked(siteConfig.config).mockImplementation(async (key: string) =>
			key === 'volunteer.orientationRoleId'
				? 'role-orientation'
				: key === 'volunteer.orientationMinutes'
					? 30
					: ''
		);
	});

	it('books the tour as its own reservation before the requested start', async () => {
		const row = await create(own('u-new', FOUR_DAYS));
		expect(row.startsAt).toEqual(FOUR_DAYS.startsAt);
		expect(row.endsAt).toEqual(FOUR_DAYS.endsAt);
		expect(billableHours(row)).toBe(1);

		const [tour] = toursOf(row.id);
		expect(tour).toMatchObject({
			booker_type: 'user',
			booker_id: 'u-new',
			created_by_user_id: 'u-new',
			status: 'confirmed',
			starts_at: at('2026-07-17', '11:30').getTime() / 1000,
			ends_at: FOUR_DAYS.startsAt.getTime() / 1000,
			cash_due_cents: 0,
			credits_used: 0,
			lock_code: null
		});
		expect(billableHours({ ...rowOf(tour), tourForReservationId: row.id })).toBe(0);
	});

	it('announces the practice booking only, never the tour', async () => {
		const row = await create(own('u-new', FOUR_DAYS));
		const calls = vi.mocked(domainEvents.emit).mock.calls;
		expect(calls.length).toBeGreaterThan(0);
		for (const [, payload] of calls) {
			expect((payload as { reservationId: string }).reservationId).toBe(row.id);
		}
	});

	it('queues without a tour, which is booked when the place is confirmed', async () => {
		const row = await createWaitlisted(own('u-new', FOUR_DAYS));
		expect(row.startsAt).toEqual(FOUR_DAYS.startsAt);
		expect(toursOf(row.id)).toEqual([]);

		await confirmWaitlistedBooking(row);
		expect(toursOf(row.id)).toHaveLength(1);
		expect(statusOf(row.id)).toBe('confirmed');
	});

	it('refuses to confirm a queued booking whose tour slot was taken, and books no tour', async () => {
		const row = await createWaitlisted(own('u-new', FOUR_DAYS));
		await staffCreate({
			...own('u-staff', { startsAt: at('2026-07-17', '11:30'), endsAt: at('2026-07-17', '12:00') }),
			bookerType: 'group',
			bookerId: 'band-1'
		});
		await expect(confirmWaitlistedBooking(row)).rejects.toBeInstanceOf(ReservationConflictError);
		expect(toursOf(row.id)).toEqual([]);
		expect(statusOf(row.id)).toBe('waitlisted');
	});

	it('gives every booking an uncleared member makes its own tour', async () => {
		const first = await create(own('u-new', FOUR_DAYS));
		const next = await create(
			own('u-new', { startsAt: at('2026-07-18', '12:00'), endsAt: at('2026-07-18', '13:00') })
		);
		expect(toursOf(first.id)).toHaveLength(1);
		expect(toursOf(next.id)).toHaveLength(1);
	});

	it('adds no tour for a cleared member', async () => {
		await waiveOrientation('u-new', { waivedByUserId: 'u-staff', reason: 'Knows the room' });
		const row = await create(own('u-new', FOUR_DAYS));
		expect(row.startsAt).toEqual(FOUR_DAYS.startsAt);
		expect(toursOf(row.id)).toEqual([]);
	});

	it('adds no tour to a teaching booking (#2808)', async () => {
		const row = await create(teaching('u-new', FOUR_DAYS));
		expect(row.startsAt).toEqual(FOUR_DAYS.startsAt);
		expect(toursOf(row.id)).toEqual([]);
	});

	it('adds no tour when staff book', async () => {
		const row = await staffCreate({ ...own('u-new', FOUR_DAYS), staffUserId: 'u-staff' });
		expect(row.startsAt).toEqual(FOUR_DAYS.startsAt);
		expect(toursOf(row.id)).toEqual([]);
	});

	it('needs the tour inside opening hours', async () => {
		const opening = { startsAt: at('2026-07-17', '09:00'), endsAt: at('2026-07-17', '10:00') };
		const result = await validateBooking(opening.startsAt, opening.endsAt, { userId: 'u-new' });
		expect(result.code).toBe('BEFORE_OPENING');

		const later = { startsAt: at('2026-07-17', '09:30'), endsAt: at('2026-07-17', '10:30') };
		const row = await create(own('u-new', later));
		expect(row.startsAt).toEqual(later.startsAt);
		expect(toursOf(row.id)[0].starts_at).toBe(at('2026-07-17', '09:00').getTime() / 1000);
	});

	it('refuses a tour that overlaps another booking', async () => {
		await staffCreate({
			...own('u-staff', { startsAt: at('2026-07-17', '11:30'), endsAt: at('2026-07-17', '12:00') }),
			bookerType: 'group',
			bookerId: 'band-1'
		});
		await expect(create(own('u-new', FOUR_DAYS))).rejects.toBeInstanceOf(ReservationConflictError);
		expect(sqlite.prepare('select count(*) as n from reservation').get()).toEqual({ n: 1 });
	});

	it('offers no start whose tour slot is taken', async () => {
		await staffCreate({
			...own('u-staff', { startsAt: at('2026-07-17', '11:30'), endsAt: at('2026-07-17', '12:00') }),
			bookerType: 'group',
			bookerId: 'band-1'
		});
		const notice = await noticeFor(await getReservationConfig(), { userId: 'u-new' });
		expect(notice.tourMinutes).toBe(30);
		const slots = await getAvailableSlots('2026-07-17', { minAdvanceMinutes: notice.minutes });
		const index = (t: string) => slots.findIndex((s) => s.startTime === t);
		expect(isBookableStart(slots, index('12:00'), 2, 1)).toBe(false);
		expect(isBookableStart(slots, index('12:30'), 2, 1)).toBe(true);
		expect(isBookableStart(slots, index('09:00'), 2, 1)).toBe(false);
		expect(isBookableStart(slots, index('12:00'), 2, 0)).toBe(true);
	});
});
