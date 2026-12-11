import { describe, it, expect, beforeEach, vi } from 'vitest';

// Volunteer hours earn practice hours (#3512), against a real SQLite so the ledger,
// its replay and the hour-log writes agree with each other as they do in production.

const { sqlite, testDb } = await vi.hoisted(async () => {
	const { migratedSqlite } = await import('#lib/server/testing/migrated-sqlite.js');
	return migratedSqlite();
});

vi.mock('#lib/server/db/index.js', () => ({ db: testDb }));
vi.mock('#lib/server/sentry.js', () => ({ captureException: vi.fn() }));
vi.mock('#lib/server/event-bus/event-bus.js', () => ({
	domainEvents: { emit: vi.fn(() => Promise.resolve()), on: vi.fn() }
}));
const recordAuditEntry = vi.fn(async (..._args: unknown[]) => undefined);
vi.mock('#lib/server/audit/audit-service.js', () => ({
	recordAuditEntry: (...args: unknown[]) => recordAuditEntry(...args)
}));
vi.mock('./volunteer-profile-service', async (importOriginal) => ({
	...(await importOriginal<object>()),
	requireActiveVolunteer: vi.fn(async () => ({ id: 'vp-1', status: 'active' }))
}));
vi.mock('./member-certification-service', () => ({ flagUnclearedLogs: async () => new Set() }));
vi.mock('#lib/server/authorization.js', () => ({ topPositionFor: vi.fn(() => 'member') }));

const {
	submitHours,
	updateHourLog,
	withdrawHourLog,
	approveHourLog,
	approveHourLogs,
	rejectHourLog
} = await import('./hour-log-service');
const { reconcileRecentVolunteerCredit, earnsPracticeCredit, creditsFor } =
	await import('./volunteer-credit');
const { getBalance, spendHours, getHourLots } =
	await import('#lib/server/finance/credit-service.js');
const { DEFAULT_TIMEZONE } = await import('#lib/config.js');

const MEMBER = 'member-1';
const STAFF = 'staff-1';

function today(): string {
	return new Intl.DateTimeFormat('en-CA', { timeZone: DEFAULT_TIMEZONE }).format(new Date());
}

/** A routine log: counts on entry, so it lands approved with nobody on it. */
async function enter(minutes: number) {
	return submitHours(MEMBER, {
		volunteerRoleId: 'role-1',
		workedOn: today(),
		minutes,
		description: 'Covered the door'
	});
}

const free = () => getBalance(MEMBER, 'free_hours');
const ledger = (logId: string) =>
	sqlite
		.prepare(
			`select amount, origin, expires_at as expiresAt from credit_transaction
			 where source = 'volunteering' and source_id = ? order by id`
		)
		.all(logId) as { amount: number; origin: string | null; expiresAt: number | null }[];
const cache = () =>
	(
		sqlite.prepare(`select credit_free_hours as n from user where id = ?`).get(MEMBER) as {
			n: number;
		}
	).n;

beforeEach(() => {
	recordAuditEntry.mockClear();
	for (const table of ['credit_transaction', 'volunteer_hour_log', 'volunteer_role', 'user']) {
		sqlite.exec(`delete from ${table}`);
	}
	sqlite.exec(
		`insert into user (id, name, email) values
			('${MEMBER}', 'Volunteer', 'v@example.com'), ('${STAFF}', 'Staffer', 's@example.com')`
	);
	sqlite.exec(`insert into volunteer_role (id, name) values ('role-1', 'Front Desk')`);
});

describe('who earns', () => {
	it('is a staff approval only', () => {
		expect(earnsPracticeCredit({ status: 'approved', reviewedByUserId: STAFF })).toBe(true);
		expect(earnsPracticeCredit({ status: 'approved', reviewedByUserId: null })).toBe(false);
		expect(earnsPracticeCredit({ status: 'pending', reviewedByUserId: null })).toBe(false);
		expect(earnsPracticeCredit({ status: 'rejected', reviewedByUserId: STAFF })).toBe(false);
	});

	it('rounds down to whole 30-minute credits', () => {
		expect([29, 30, 45, 120].map(creditsFor)).toEqual([0, 1, 1, 4]);
	});
});

describe('a log that counts on entry', () => {
	it('earns nothing', async () => {
		const log = await enter(120);
		expect(log.status).toBe('approved');
		expect(await free()).toBe(0);
		expect(ledger(log.id)).toEqual([]);
	});

	it('earns when staff approve it later', async () => {
		const log = await enter(120);
		const row = await approveHourLog(log.id, STAFF);
		expect(row.reviewedByUserId).toBe(STAFF);
		expect(await free()).toBe(4);
		expect(ledger(log.id)).toEqual([{ amount: 4, origin: 'volunteering', expiresAt: null }]);
	});

	it('is approved once, so a second staffer cannot earn it twice', async () => {
		const log = await enter(120);
		await approveHourLog(log.id, STAFF);
		await expect(approveHourLog(log.id, 'staff-2')).rejects.toThrow();
		expect(await free()).toBe(4);
	});
});

describe('a staff approval', () => {
	it('grants one credit per 30 minutes, never expiring, from a pending log', async () => {
		sqlite.exec(
			`insert into volunteer_hour_log (id, user_id, volunteer_role_id, worked_on, minutes, description, status)
			 values ('p1', '${MEMBER}', 'role-1', 1750000000, 45, 'x', 'pending')`
		);
		await approveHourLog('p1', STAFF);
		expect(await free()).toBe(1);
		expect(ledger('p1')).toEqual([{ amount: 1, origin: 'volunteering', expiresAt: null }]);
	});

	it('is idempotent when the sync runs again', async () => {
		const log = await enter(60);
		await approveHourLog(log.id, STAFF);
		await reconcileRecentVolunteerCredit();
		await reconcileRecentVolunteerCredit();
		expect(await free()).toBe(2);
		expect(ledger(log.id)).toHaveLength(1);
	});

	it('writes one ledger row per log in a bulk approval', async () => {
		sqlite.exec(
			`insert into volunteer_hour_log (id, user_id, volunteer_role_id, worked_on, minutes, description, status)
			 values ('b1', '${MEMBER}', 'role-1', 1750000000, 60, 'x', 'pending'),
			        ('b2', '${MEMBER}', 'role-1', 1750000000, 90, 'x', 'pending')`
		);
		const result = await approveHourLogs(['b1', 'b2'], STAFF);
		expect(result.approved).toBe(2);
		expect(await free()).toBe(5);
		expect(ledger('b1')).toHaveLength(1);
		expect(ledger('b2')).toHaveLength(1);
	});

	it('also approves logs that counted on entry in bulk', async () => {
		const log = await enter(60);
		const result = await approveHourLogs([log.id], STAFF);
		expect(result.approved).toBe(1);
		expect(await free()).toBe(2);
	});

	it('keeps the cache equal to the replay', async () => {
		const log = await enter(120);
		await approveHourLog(log.id, STAFF);
		expect(cache()).toBe(await free());
	});
});

describe('a log that changes after it earned', () => {
	it('is taken back when staff return it', async () => {
		const log = await enter(120);
		await approveHourLog(log.id, STAFF);
		await rejectHourLog(log.id, STAFF, 'Not volunteer time');
		expect(await free()).toBe(0);
		expect(ledger(log.id).map((r) => r.amount)).toEqual([4, -4]);
	});

	it('earns again when a returned log is approved over a reason', async () => {
		const log = await enter(120);
		await approveHourLog(log.id, STAFF);
		await rejectHourLog(log.id, STAFF, 'Duplicate');
		await approveHourLog(log.id, STAFF, undefined, { reason: 'It was not a duplicate' });
		expect(await free()).toBe(4);
		expect(ledger(log.id).map((r) => r.amount)).toEqual([4, -4, 4]);
	});

	it('takes back only what remains when the hours were spent, and still returns it', async () => {
		const log = await enter(120);
		await approveHourLog(log.id, STAFF);
		await spendHours(MEMBER, 3, {
			source: 'reservation',
			sourceId: 'res-1',
			description: 'Booking'
		});
		const row = await rejectHourLog(log.id, STAFF, 'Not volunteer time');
		expect(row.status).toBe('rejected');
		expect(await free()).toBe(0);
		expect(ledger(log.id).map((r) => r.amount)).toEqual([4, -1]);
		expect(recordAuditEntry).toHaveBeenCalledWith(
			expect.objectContaining({
				action: 'volunteer_hours.credit_shortfall',
				details: expect.objectContaining({ logId: log.id, credits: 3 })
			})
		);
	});

	it('never takes subscription hours to cover a spent grant', async () => {
		sqlite.exec(
			`insert into credit_transaction (user_id, credit_type, amount, balance_after, source, description, origin, expires_at)
			 values ('${MEMBER}', 'free_hours', 6, 6, 'monthly_allocation', 'plan', 'subscription', ${Math.floor(Date.now() / 1000) + 86_400 * 20})`
		);
		sqlite.exec(`update user set credit_free_hours = 6 where id = '${MEMBER}'`);
		const log = await enter(60);
		await approveHourLog(log.id, STAFF);
		// Soonest expiry first: the plan's hours go before the volunteer lot.
		await spendHours(MEMBER, 6, {
			source: 'reservation',
			sourceId: 'res-1',
			description: 'Booking'
		});
		await spendHours(MEMBER, 1, {
			source: 'reservation',
			sourceId: 'res-2',
			description: 'Booking'
		});
		await rejectHourLog(log.id, STAFF, 'No');
		const { lots } = await getHourLots(MEMBER);
		expect(lots.every((l) => l.remaining >= 0)).toBe(true);
		expect(await free()).toBe(0);
		expect(ledger(log.id).map((r) => r.amount)).toEqual([2, -1]);
	});

	it('follows the log up and down when its minutes change', async () => {
		sqlite.exec(
			`insert into volunteer_hour_log (id, user_id, volunteer_role_id, worked_on, minutes, description, status, reviewed_by_user_id)
			 values ('e1', '${MEMBER}', 'role-1', ${Math.floor(Date.now() / 1000)}, 120, 'x', 'approved', '${STAFF}')`
		);
		// The grant follows the log's minutes, wherever the edit came from.
		await reconcileRecentVolunteerCredit();
		expect(await free()).toBe(4);
		sqlite.exec(`update volunteer_hour_log set minutes = 60 where id = 'e1'`);
		await reconcileRecentVolunteerCredit();
		expect(await free()).toBe(2);
		sqlite.exec(`update volunteer_hour_log set minutes = 180 where id = 'e1'`);
		await reconcileRecentVolunteerCredit();
		expect(await free()).toBe(6);
		expect(ledger('e1').map((r) => r.amount)).toEqual([4, -2, 4]);
	});

	it('cannot be edited by its member once staff approved it', async () => {
		const staffLog = await submitHours(
			MEMBER,
			{ volunteerRoleId: 'role-1', workedOn: today(), minutes: 120, description: 'x' },
			{ enteredByUserId: STAFF }
		);
		expect(await free()).toBe(4);
		// A member cannot reach it (not editable); the service guard is what holds.
		await expect(updateHourLog(staffLog.id, MEMBER, { minutes: 30 })).rejects.toThrow();
		expect(await free()).toBe(4);
	});

	it('is taken back when the log is withdrawn', async () => {
		sqlite.exec(
			`insert into volunteer_hour_log (id, user_id, volunteer_role_id, worked_on, minutes, description, status, reviewed_by_user_id)
			 values ('w1', '${MEMBER}', 'role-1', ${Math.floor(Date.now() / 1000)}, 120, 'x', 'approved', '${STAFF}')`
		);
		await reconcileRecentVolunteerCredit();
		expect(await free()).toBe(4);
		// Reviewed-by set with no reviewed-at is a log the member can still withdraw.
		await withdrawHourLog('w1', MEMBER);
		expect(await free()).toBe(0);
		expect(ledger('w1').map((r) => r.amount)).toEqual([4, -4]);
	});
});

describe('staff entering a log', () => {
	it('earns on entry, because the staffer is the approval', async () => {
		const log = await submitHours(
			MEMBER,
			{ volunteerRoleId: 'role-1', workedOn: today(), minutes: 90, description: 'x' },
			{ enteredByUserId: STAFF }
		);
		expect(await free()).toBe(3);
		expect(ledger(log.id)).toHaveLength(1);
	});
});
