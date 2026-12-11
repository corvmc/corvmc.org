/**
 * The orientation listener against a real database on the real migrated schema.
 *
 * Every claim here is about rows: a repeated event creates one work order and
 * not two, a cancelled booking stands its shift down without un-orienting
 * somebody already shown around, a band's hold raises nothing. What the shift
 * is (role and length) is a setting, not a template (#2034).
 */
import { describe, expect, it, beforeAll, beforeEach, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { migrate } from 'drizzle-orm/node-sqlite/migrator';

const MIGRATIONS_FOLDER = join(import.meta.dirname, '..', '..', '..', '..', 'migrations');

const sqlite = new DatabaseSync(':memory:');
const base = drizzle({ client: sqlite });

vi.mock('#lib/server/db/index.js', () => ({
	db: new Proxy(
		{},
		{
			get(_, prop) {
				if (prop === 'batch') {
					return async (stmts: PromiseLike<unknown>[]) => {
						const out = [];
						for (const s of stmts) out.push(await s);
						return out;
					};
				}
				return Reflect.get(base as object, prop, base);
			}
		}
	),
	getRowCount: () => 0
}));

/** A real emitter would do, but a hand-rolled one keeps the assertions direct. */
const handlers = new Map<string, ((e: { data: unknown }) => Promise<void>)[]>();
vi.mock('#lib/server/event-bus/index.js', () => ({
	domainEvents: {
		on(name: string, fn: (e: { data: unknown }) => Promise<void>) {
			handlers.set(name, [...(handlers.get(name) ?? []), fn]);
		},
		emit: vi.fn()
	}
}));
vi.mock('#lib/server/event-bus/event-bus.js', () => ({
	domainEvents: { on: vi.fn(), emit: vi.fn() }
}));

/** The orientation setting. An empty role is the feature switched off. */
const settings = vi.hoisted(() => new Map<string, string | number>());
vi.mock('#lib/server/site-config/site-config-service.js', () => ({
	config: async (key: string) => {
		const defaults: Record<string, string | number> = {
			'volunteer.orientationRoleId': '',
			'volunteer.orientationMinutes': 30,
			'volunteer.orientationLeadMinutes': 10,
			'volunteer.orientationTasks': 'Meet them at the door\nDoor code, and how to lock up'
		};
		return settings.get(key) ?? defaults[key];
	}
}));

async function fire(name: string, data: unknown) {
	for (const fn of handlers.get(name) ?? []) await fn({ data });
}

const STARTS = Math.floor(new Date('2026-10-10T03:00:00Z').getTime() / 1000);
const ENDS = Math.floor(new Date('2026-10-10T05:00:00Z').getTime() / 1000);

let getOrientation: typeof import('./orientation-service').getOrientation;

beforeAll(async () => {
	migrate(base, { migrationsFolder: MIGRATIONS_FOLDER });
	const { registerOrientationListeners } = await import('./orientation-listener');
	({ getOrientation } = await import('./orientation-service'));
	registerOrientationListeners();
}, 30_000);

function createdEvent(over: Record<string, unknown> = {}) {
	return {
		reservationId: 'res-1',
		userId: 'u-member',
		userName: 'Ada',
		userEmail: 'ada@example.test',
		date: '10 Oct',
		startTime: '8:00 PM',
		endTime: '10:00 PM',
		bookerType: 'user',
		startsAt: new Date(STARTS * 1000).toISOString(),
		endsAt: new Date(ENDS * 1000).toISOString(),
		createdByStaffId: null,
		recurringSeriesId: null,
		...over
	};
}

function shifts() {
	return sqlite
		.prepare(
			// The orientation task with the times of its shift (#2518).
			`SELECT wo.id, s.starts_at, s.ends_at, wo.project_id,
				(SELECT l.reservation_id FROM work_order_link l
				 WHERE l.work_order_id = wo.id AND l.reservation_id IS NOT NULL) AS reservation_id,
				wo.volunteer_role_id, wo.is_orientation, wo.duty_list_id, wo.cancelled_at
			 FROM work_order wo LEFT JOIN volunteer_shift s ON s.work_order_id = wo.id
			 ORDER BY wo.created_at, wo.id`
		)
		.all() as {
		id: string;
		starts_at: number | null;
		ends_at: number | null;
		reservation_id: string | null;
		project_id: string | null;
		volunteer_role_id: string | null;
		is_orientation: number;
		duty_list_id: string | null;
		cancelled_at: number | null;
	}[];
}

beforeEach(() => {
	settings.clear();
	for (const t of [
		'member_orientation',
		'work_task',
		'work_order_link',
		'volunteer_shift',
		'work_order',
		'reservation'
	]) {
		sqlite.exec(`DELETE FROM ${t}`);
	}
	sqlite.exec(`DELETE FROM volunteer_role WHERE id = 'role-orient'`);
	sqlite.exec(`DELETE FROM user WHERE id IN ('u-member','u-vol')`);

	sqlite.exec(
		`INSERT INTO user (id, name, email, email_verified) VALUES
		 ('u-member','Ada','ada@example.test',1),
		 ('u-vol','Sam','sam@example.test',1)`
	);
	sqlite.exec(
		`INSERT INTO volunteer_role (id, name) VALUES ('role-orient','Rehearsal Orientation')`
	);
	sqlite.exec(
		`INSERT INTO reservation (id, booker_type, booker_id, created_by_user_id, status, starts_at, ends_at)
		 VALUES ('res-1','user','u-member','u-member','scheduled', ${STARTS}, ${ENDS})`
	);
});

/** The setting staff would have saved. Absent in tests that assert the feature is off. */
function seedList() {
	settings.set('volunteer.orientationRoleId', 'role-orient');
	settings.set('volunteer.orientationMinutes', 45);
}

/** A shift a coordinator made by hand for the booking, before the listener ran. */
function byHandShift() {
	sqlite.exec(
		`INSERT INTO work_order (id, volunteer_role_id, is_orientation)
		 VALUES ('wo-hand','role-orient', 1)`
	);
	sqlite.exec(
		`INSERT INTO work_order_link (id, work_order_id, reservation_id)
		 VALUES ('wo-hand-link','wo-hand','res-1')`
	);
	sqlite.exec(
		`INSERT INTO volunteer_shift (id, work_order_id, starts_at, ends_at)
		 VALUES ('wo-hand-shift','wo-hand', ${STARTS}, ${STARTS + 2700})`
	);
}

describe('reservation.created', () => {
	it('raises an orientation shift for a first booking and points the member at it', async () => {
		seedList();

		await fire('reservation.created', createdEvent());

		const rows = shifts();
		// One work order, the lead time before the booking, for the set length,
		// in no project.
		expect(rows).toEqual([
			expect.objectContaining({
				starts_at: STARTS - 10 * 60,
				ends_at: STARTS - 10 * 60 + 45 * 60,
				reservation_id: 'res-1',
				project_id: null,
				volunteer_role_id: 'role-orient',
				is_orientation: 1,
				duty_list_id: null
			})
		]);

		const orientation = await getOrientation('u-member', new Date(STARTS * 1000 - 86_400_000));
		expect(orientation?.state).toBe('scheduled');
		expect(orientation?.workOrderId).toBe(rows[0].id);
	});

	it('stamps the checklist onto the new shift, in order', async () => {
		seedList();

		await fire('reservation.created', createdEvent());

		const [shift] = shifts();
		const tasks = sqlite
			.prepare(`SELECT label, done FROM work_task WHERE work_order_id = ? ORDER BY sort_order`)
			.all(shift.id);
		expect(tasks).toEqual([
			{ label: 'Meet them at the door', done: 0 },
			{ label: 'Door code, and how to lock up', done: 0 }
		]);
	});

	it('honours a saved lead time and an emptied checklist', async () => {
		seedList();
		settings.set('volunteer.orientationLeadMinutes', 0);
		settings.set('volunteer.orientationTasks', '');

		await fire('reservation.created', createdEvent());

		const [shift] = shifts();
		expect(shift.starts_at).toBe(STARTS);
		expect(sqlite.prepare(`SELECT count(*) AS n FROM work_task`).get()).toEqual({ n: 0 });
	});

	it('meets the member for their tour, which is booked before the booking (#3511)', async () => {
		seedList();
		sqlite.exec(
			`INSERT INTO reservation (id, booker_type, booker_id, created_by_user_id, status, starts_at, ends_at, tour_for_reservation_id)
			 VALUES ('res-tour','user','u-member','u-member','confirmed', ${STARTS - 1800}, ${STARTS}, 'res-1')`
		);

		await fire('reservation.created', createdEvent());

		const rows = shifts();
		expect(rows).toHaveLength(1);
		expect(rows[0].starts_at).toBe(STARTS - 1800 - 10 * 60);
		expect(rows[0].reservation_id).toBe('res-1');
	});

	it('creates one set of work orders when the same event is delivered twice', async () => {
		seedList();

		await fire('reservation.created', createdEvent());
		await fire('reservation.created', createdEvent());

		// The bus has no dedupe; the live orientation shift on the booking is it.
		expect(shifts()).toHaveLength(1);
	});

	it('does nothing for a band hold — that is not somebody’s first visit', async () => {
		seedList();
		sqlite.exec(`UPDATE reservation SET booker_type = 'group' WHERE id = 'res-1'`);

		await fire('reservation.created', createdEvent({ bookerType: 'group' }));

		expect(shifts()).toHaveLength(0);
	});

	it('does nothing for a teaching booking — teaching needs no clearance (#2808)', async () => {
		seedList();
		sqlite.exec(`UPDATE reservation SET booker_type = 'instructor' WHERE id = 'res-1'`);

		await fire('reservation.created', createdEvent({ bookerType: 'instructor' }));

		expect(shifts()).toHaveLength(0);
	});

	describe('a member cleared for the room (#3028)', () => {
		beforeEach(() => {
			for (const t of ['member_certification', 'group_member', '"group"', 'audit_log']) {
				sqlite.exec(`DELETE FROM ${t}`);
			}
			sqlite.exec(`DELETE FROM user WHERE id = 'u-mate'`);
			sqlite.exec(
				`INSERT INTO user (id, name, email, email_verified) VALUES ('u-mate','Bea','bea@example.test',1)`
			);
		});

		const clearanceOf = (userId: string) =>
			sqlite.exec(
				`INSERT INTO member_certification (id, user_id, certification_id, granted_at)
				 VALUES ('mc-${userId}','${userId}','practice-space', 1000)`
			);
		const audits = () =>
			sqlite
				.prepare(`SELECT subject_id, details FROM audit_log WHERE action = ?`)
				.all('reservation.cleared_through_band') as { subject_id: string; details: string }[];

		it('raises nothing for a member with their own clearance', async () => {
			seedList();
			clearanceOf('u-member');

			await fire('reservation.created', createdEvent());

			expect(shifts()).toHaveLength(0);
			expect(audits()).toHaveLength(0);
		});

		it('raises nothing through a bandmate, and records the band once', async () => {
			seedList();
			sqlite.exec(
				`INSERT INTO "group" (id, kind, name, slug) VALUES ('g-1','band','Static','static')`
			);
			sqlite.exec(
				`INSERT INTO group_member (id, group_id, user_id, role, status) VALUES
				 ('gm-1','g-1','u-member','member','active'), ('gm-2','g-1','u-mate','owner','active')`
			);
			clearanceOf('u-mate');

			await fire('reservation.created', createdEvent());
			await fire('reservation.created', createdEvent());

			expect(shifts()).toHaveLength(0);
			const rows = audits();
			expect(rows).toHaveLength(1);
			expect(rows[0].subject_id).toBe('u-member');
			expect(JSON.parse(rows[0].details)).toMatchObject({
				reservationId: 'res-1',
				groupId: 'g-1',
				bandmateUserId: 'u-mate'
			});
		});
	});

	it('does nothing on a second booking', async () => {
		seedList();
		sqlite.exec(
			`INSERT INTO reservation (id, booker_type, booker_id, created_by_user_id, status, starts_at, ends_at)
			 VALUES ('res-0','user','u-member','u-member','completed', ${STARTS - 86400}, ${ENDS - 86400})`
		);

		await fire('reservation.created', createdEvent());

		expect(shifts()).toHaveLength(0);
	});

	it('ignores a stale waitlisted row when deciding whether this is the first', async () => {
		// The defect this shares with `isFirstReservationSql`: a queue position is
		// not a visit, and counting one would silently suppress the orientation.
		seedList();
		sqlite.exec(
			`INSERT INTO reservation (id, booker_type, booker_id, created_by_user_id, status, starts_at, ends_at)
			 VALUES ('res-w','user','u-member','u-member','waitlisted', ${STARTS - 86400}, ${ENDS - 86400})`
		);

		await fire('reservation.created', createdEvent());

		expect(shifts()).toHaveLength(1);
	});

	it('does nothing at all when no orientation role is set', async () => {
		await fire('reservation.created', createdEvent());

		expect(shifts()).toHaveLength(0);
	});

	it('does nothing while the role is archived', async () => {
		seedList();
		sqlite.exec(`UPDATE volunteer_role SET is_active = 0 WHERE id = 'role-orient'`);

		await fire('reservation.created', createdEvent());

		expect(shifts()).toHaveLength(0);
	});
});

/**
 * A booking off the waitlist announces itself at the moment it stops being a
 * queue position — `announceWaitlistConfirmed()`, not `promoteNextWaitlisted()`,
 * which only offers the slot. By then the row is `scheduled`, so this is an
 * ordinary `reservation.created`. What these cover is what the rest of the queue
 * does to the first-booking rule, where `priorBookingCount` excluding
 * `waitlisted` rows starts to matter.
 */
describe('a booking confirmed off the waitlist', () => {
	it('raises an orientation even though the member has been queueing for weeks', async () => {
		seedList();
		// Still in the queue, and earlier: excluded from `priorBookingCount`, so it
		// must not make the booking they actually got look like a second visit.
		sqlite.exec(
			`INSERT INTO reservation (id, booker_type, booker_id, created_by_user_id, status, starts_at, ends_at)
			 VALUES ('res-q','user','u-member','u-member','waitlisted', ${STARTS - 86400}, ${ENDS - 86400})`
		);

		await fire('reservation.created', createdEvent());

		const rows = shifts();
		expect(rows).toHaveLength(1);
		expect(rows[0].reservation_id).toBe('res-1');
		expect((await getOrientation('u-member', new Date(STARTS * 1000 - 86_400_000)))?.state).toBe(
			'scheduled'
		);
	});

	it('gives the second confirmation nothing, because the first is now history', async () => {
		seedList();
		// Two queued bookings, and the earlier one comes off the waitlist first.
		sqlite.exec(
			`INSERT INTO reservation (id, booker_type, booker_id, created_by_user_id, status, starts_at, ends_at)
			 VALUES ('res-q','user','u-member','u-member','waitlisted', ${STARTS - 86400}, ${ENDS - 86400})`
		);
		sqlite.exec(`UPDATE reservation SET status = 'scheduled' WHERE id = 'res-q'`);

		await fire(
			'reservation.created',
			createdEvent({
				reservationId: 'res-q',
				startsAt: new Date((STARTS - 86400) * 1000).toISOString(),
				endsAt: new Date((ENDS - 86400) * 1000).toISOString()
			})
		);

		// That transition is what makes `res-q` visible to `priorBookingCount` at
		// all — while it sat in the queue it counted for nothing.
		await fire('reservation.created', createdEvent());

		const rows = shifts();
		expect(rows).toHaveLength(1);
		expect(rows[0].reservation_id).toBe('res-q');
	});

	it('does not add a second shift to a booking staff already stamped by hand', async () => {
		seedList();
		// The workaround for the gap this closes: a coordinator raised the
		// orientation for the queued booking themselves. The confirmation must
		// find it, not double the roster.
		byHandShift();

		await fire('reservation.created', createdEvent());

		expect(shifts()).toHaveLength(1);
	});

	it('points the member at the shift staff made by hand instead of leaving them pending', async () => {
		seedList();
		// The other half: the work order exists, so nothing needs raising, but
		// nobody wrote `member_orientation`, so the member would read as `pending`.
		byHandShift();
		const [byHand] = shifts();

		await fire('reservation.created', createdEvent());

		const orientation = await getOrientation('u-member', new Date(STARTS * 1000 - 86_400_000));
		expect(orientation?.workOrderId).toBe(byHand.id);
		expect(orientation?.state).toBe('scheduled');
	});
});

describe('reservation.cancelled', () => {
	function cancelledEvent(reservationId = 'res-1') {
		return {
			reservationId,
			userId: 'u-member',
			userName: 'Ada',
			userEmail: 'ada@example.test',
			date: '10 Oct',
			startTime: '8:00 PM',
			endTime: '10:00 PM',
			cancelledBy: 'member' as const
		};
	}

	it('stands the shift down and drops the member back to pending', async () => {
		seedList();
		await fire('reservation.created', createdEvent());

		await fire('reservation.cancelled', cancelledEvent());

		expect(shifts()[0].cancelled_at).not.toBeNull();
		const orientation = await getOrientation('u-member');
		expect(orientation?.workOrderId).toBeNull();
		expect(orientation?.state).toBe('pending');
	});

	it('leaves a completed orientation alone', async () => {
		seedList();
		await fire('reservation.created', createdEvent());
		sqlite.exec(`UPDATE member_orientation SET completed_at = unixepoch()`);

		await fire('reservation.cancelled', cancelledEvent());

		// The shift is still called off — it is not happening — but cancelling a
		// booking must never un-orient somebody already shown around.
		expect(shifts()[0].cancelled_at).not.toBeNull();
		expect((await getOrientation('u-member'))?.state).toBe('completed');
	});

	it('gives a rebooking a fresh orientation and keeps the cancelled one as a record', async () => {
		seedList();
		await fire('reservation.created', createdEvent());
		await fire('reservation.cancelled', cancelledEvent());

		sqlite.exec(`UPDATE reservation SET status = 'cancelled' WHERE id = 'res-1'`);
		sqlite.exec(
			`INSERT INTO reservation (id, booker_type, booker_id, created_by_user_id, status, starts_at, ends_at)
			 VALUES ('res-2','user','u-member','u-member','scheduled', ${STARTS + 86400}, ${ENDS + 86400})`
		);

		await fire(
			'reservation.created',
			createdEvent({
				reservationId: 'res-2',
				startsAt: new Date((STARTS + 86400) * 1000).toISOString(),
				endsAt: new Date((ENDS + 86400) * 1000).toISOString()
			})
		);

		const rows = shifts();
		expect(rows).toHaveLength(2);
		expect(rows.filter((r) => r.cancelled_at === null)).toHaveLength(1);

		// One row per member, repointed rather than appended to.
		const [{ n }] = sqlite.prepare(`SELECT count(*) AS n FROM member_orientation`).all() as {
			n: number;
		}[];
		expect(n).toBe(1);
	});

	it('is a no-op for a booking that never had one', async () => {
		await expect(fire('reservation.cancelled', cancelledEvent('res-1'))).resolves.toBeUndefined();
	});
});

/**
 * A booking can now be re-timed in place rather than cancelled and remade, which
 * leaves anything pinned to the old window behind. That is worse than a
 * cancellation: the volunteer turns up at an hour nobody is coming, and nothing
 * on any screen says so.
 */
describe('reservation.rescheduled', () => {
	const HOUR = 3_600_000;
	/** The default lead time, in seconds. */
	const LEAD = 10 * 60;

	function movedBy(ms: number) {
		return {
			reservationId: 'res-1',
			userId: 'u-member',
			previousStartsAt: new Date(STARTS * 1000).toISOString(),
			previousEndsAt: new Date(ENDS * 1000).toISOString(),
			startsAt: new Date(STARTS * 1000 + ms).toISOString(),
			endsAt: new Date(ENDS * 1000 + ms).toISOString()
		};
	}

	it('moves the shift by the same delta and keeps its length', async () => {
		seedList();
		await fire('reservation.created', createdEvent());
		const before = shifts()[0];

		await fire('reservation.rescheduled', movedBy(2 * HOUR));

		const after = shifts()[0];
		expect(after.starts_at).toBe(before.starts_at! + 2 * 3600);
		// Still forty-five minutes, still the lead time before the booking.
		expect(after.ends_at! - after.starts_at!).toBe(45 * 60);
		expect(after.starts_at).toBe(STARTS - LEAD + 2 * 3600);
	});

	it('moves the member’s scheduled time with it', async () => {
		seedList();
		await fire('reservation.created', createdEvent());

		await fire('reservation.rescheduled', movedBy(2 * HOUR));

		const orientation = await getOrientation('u-member', new Date(STARTS * 1000 - 86_400_000));
		expect(orientation?.scheduledFor?.getTime()).toBe((STARTS - LEAD + 2 * 3600) * 1000);
		expect(orientation?.state).toBe('scheduled');
	});

	it('shifts by the delta rather than recomputing from the setting', async () => {
		seedList();
		await fire('reservation.created', createdEvent());
		// Staff change the length after the shift was raised. A shift people may
		// already have claimed must not silently change to match.
		settings.set('volunteer.orientationMinutes', 90);

		await fire('reservation.rescheduled', movedBy(HOUR));

		expect(shifts()[0]).toMatchObject({
			starts_at: STARTS - LEAD + 3600,
			ends_at: STARTS - LEAD + 3600 + 45 * 60
		});
	});

	it('leaves a cancelled shift where it is', async () => {
		seedList();
		await fire('reservation.created', createdEvent());
		const before = shifts()[0].starts_at;
		sqlite.exec(`UPDATE work_order SET cancelled_at = unixepoch()`);

		await fire('reservation.rescheduled', movedBy(2 * HOUR));

		// History, not a plan. Re-timing it would rewrite what was called off.
		expect(shifts()[0].starts_at).toBe(before);
	});

	it('does nothing when the window did not actually move', async () => {
		seedList();
		await fire('reservation.created', createdEvent());
		const before = shifts()[0].starts_at;

		// Only the end moved — a booking extended in place.
		await fire('reservation.rescheduled', movedBy(0));

		expect(shifts()[0].starts_at).toBe(before);
	});
});
