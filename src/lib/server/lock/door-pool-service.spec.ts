import { describe, it, expect, vi, beforeEach } from 'vitest';

/** The spare-code pool against a real SQLite, with a lock that keeps its own list. */

const { sqlite, testDb } = await vi.hoisted(async () => {
	const { migratedSqlite } = await import('#lib/server/testing/migrated-sqlite.js');
	return migratedSqlite();
});
vi.mock('#lib/server/db/index.js', () => ({ db: testDb }));

const kv = new Map<string, unknown>();
vi.mock('#lib/server/kv.js', () => ({
	getJson: async (key: string) => kv.get(key) ?? null,
	putJson: async (key: string, value: unknown) => void kv.set(key, value)
}));

const sendEmail = vi.fn();
vi.mock('#lib/server/notification/index.js', () => ({
	dispatchEmailOnly: (...args: unknown[]) => sendEmail(...args)
}));
vi.mock('$app/env/private', async () => (await import('#lib/testing/env-mock.js')).envMock({}));

const settings = new Map<string, number>();
vi.mock('#lib/server/site-config/site-config-service.js', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('#lib/server/site-config/site-config-service.js')>();
	return {
		...actual,
		config: async (key: string) => {
			if (settings.get(key) === -1) throw new Error('KV is down');
			return settings.get(key) ?? actual.DEFAULTS[key];
		}
	};
});

const owing = vi.hoisted(() => new Set<string>());
vi.mock('#lib/server/reservation/outstanding-fees.js', () => ({
	membersOwingFees: async () => owing
}));

// The lock: adds queue (sync 0) until `online` settles them, and so do removals.
type LockUser = { id: number; name: string; type: number; syncStatus: number; gone?: boolean };
const lock = vi.hoisted(() => ({
	users: [] as LockUser[],
	nextId: 9000,
	online: true,
	refuse: null as Error | null,
	removals: [] as number[],
	health: [] as boolean[]
}));
const { UtecRateLimitedError } = vi.hoisted(() => ({
	UtecRateLimitedError: class extends Error {}
}));
vi.mock('./ultraloc-client', () => ({
	UtecRateLimitedError,
	LOCK_GRACE_MINUTES: 30,
	generateLockCode: () => 4242,
	lockDateTime: (d: Date) => d.toISOString(),
	queryDeviceHealth: async () => ({ online: lock.online, lockState: null, batteryLevel: null }),
	getLockUser: async (id: number) => lock.users.find((u) => u.id === id) ?? null,
	listLockUsers: async () => lock.users.map((u) => ({ ...u })),
	addLockUser: async ({ name, type }: { name: string; type: number }) => {
		if (lock.refuse) throw lock.refuse;
		lock.users.push({ id: ++lock.nextId, name, type, syncStatus: 0 });
		return lock.nextId;
	},
	createTemporaryUser: async ({ name }: { name: string }) => {
		lock.users.push({ id: ++lock.nextId, name, type: 2, syncStatus: 0 });
		return lock.nextId;
	},
	removeTemporaryUser: async (id: number) => {
		lock.removals.push(id);
		const u = lock.users.find((x) => x.id === id);
		if (u) Object.assign(u, { syncStatus: 0, gone: true });
	}
}));
/** The lock takes everything queued for it. */
function settle() {
	lock.users = lock.users.filter((u) => !u.gone).map((u) => ({ ...u, syncStatus: 1 }));
}

const { claimDueCodes, claimPoolCode, maintainPool, poolCodeFor, poolStatus } =
	await import('./door-pool-service');
const { provisionOnConfirm, reconcileUpcomingSync, revokeAccessFor, runDailyLockJob } =
	await import('./lock-service');

const NOW = new Date();
const hours = (n: number) => new Date(NOW.getTime() + n * 3_600_000);
const s = (d: Date) => Math.floor(d.getTime() / 1000);

function booking(
	id: string,
	startsIn: number,
	cols: { by?: string; type?: string; status?: string; tourFor?: string; cashDue?: number } = {}
) {
	sqlite
		.prepare(
			`insert into reservation (id, booker_type, booker_id, created_by_user_id, status, starts_at, ends_at, tour_for_reservation_id, cash_due_cents)
			 values (?, ?, 'b', ?, ?, ?, ?, ?, ?)`
		)
		.run(
			id,
			cols.type ?? 'user',
			cols.by ?? 'u-1',
			cols.status ?? 'confirmed',
			s(hours(startsIn)),
			s(hours(startsIn + 2)),
			cols.tourFor ?? null,
			cols.cashDue ?? 0
		);
}
const door = (id: string) =>
	sqlite
		.prepare(
			'select lock_code code, lock_access_id access, lock_synced_at synced from reservation where id = ?'
		)
		.get(id) as { code: string | null; access: string | null; synced: number | null };
const setStatus = (id: string, status: string) =>
	sqlite.prepare('update reservation set status = ? where id = ?').run(status, id);

/** Turn the pool on and fill it, as the passes do. */
async function fill(size: number) {
	settings.set('lock.poolSize', size);
	for (let i = 0; i < Math.ceil(size / 5) + 1; i++) {
		await maintainPool([], NOW);
		settle();
	}
	await maintainPool([], NOW);
}

beforeEach(() => {
	for (const t of ['lock_pool_code', 'lock_fallback_code', 'lock_member_code', 'reservation'])
		sqlite.exec(`delete from ${t}`);
	sqlite.exec(`delete from user`);
	for (const id of ['u-1', 'u-2'])
		sqlite
			.prepare('insert into user (id, name, email) values (?, ?, ?)')
			.run(id, id, `${id}@example.com`);
	kv.clear();
	settings.clear();
	owing.clear();
	sendEmail.mockReset();
	Object.assign(lock, { users: [], nextId: 9000, online: true, refuse: null, removals: [] });
});

describe('with the pool off', () => {
	it('adds no spares, claims none, and bookings get a code of their own', async () => {
		booking('r1', 5);
		await runDailyLockJob();
		expect(lock.users.filter((u) => u.name.startsWith('CMC Door'))).toEqual([]);
		expect(await poolCodeFor('r1')).toBeNull();
		expect(door('r1')).toMatchObject({ code: '4242', synced: null });
	});

	it('takes unclaimed spares off the lock once it is turned off', async () => {
		await fill(2);
		settings.set('lock.poolSize', 0);
		await maintainPool([], NOW);
		settle();
		await maintainPool([], NOW);
		expect(lock.users).toEqual([]);
		expect(await poolStatus()).toEqual({ size: 0, ready: 0, waiting: 0 });
	});
});

describe('maintainPool', () => {
	it('keeps every spare when the setting cannot be read', async () => {
		await fill(2);
		settings.set('lock.poolSize', -1);
		booking('r1', 5);
		await runDailyLockJob();
		expect(lock.removals).toEqual([]);
		expect(door('r1').code).toBe('4242');
	});

	it('fills to size a few at a time, and stops there', async () => {
		settings.set('lock.poolSize', 7);
		await maintainPool([], NOW);
		expect(await poolStatus()).toEqual({ size: 7, ready: 0, waiting: 5 });
		settle();
		await maintainPool([], NOW);
		settle();
		await maintainPool([], NOW);
		expect(await poolStatus()).toEqual({ size: 7, ready: 7, waiting: 0 });
		expect(lock.users).toHaveLength(7);
	});

	it('adds nothing more while an offline lock holds the first batch up', async () => {
		settings.set('lock.poolSize', 3);
		for (let i = 0; i < 4; i++) await maintainPool([], new Date(NOW.getTime() + i * 3_600_000));
		expect(lock.users).toHaveLength(3);
		expect((await poolStatus()).ready).toBe(0);
	});

	it('replaces an add the lock never listed', async () => {
		settings.set('lock.poolSize', 1);
		await maintainPool([], NOW);
		lock.users = [];
		await maintainPool([], hours(1));
		expect(lock.users).toHaveLength(1);
		expect(await poolStatus()).toEqual({ size: 1, ready: 0, waiting: 1 });
	});

	it('reports a refused add, but not a U-tec cooldown', async () => {
		settings.set('lock.poolSize', 1);
		const errors: string[] = [];
		lock.refuse = new UtecRateLimitedError();
		await maintainPool(errors, NOW);
		expect(errors).toEqual([]);
		sqlite.exec('delete from lock_pool_code');
		lock.refuse = new Error('refused');
		await maintainPool(errors, NOW);
		expect(errors).toHaveLength(1);
	});
});

describe('claiming', () => {
	it('gives a booking inside a day a working code, during an outage too', async () => {
		await fill(2);
		booking('soon', 20);
		booking('later', 30);
		lock.online = false;
		expect(await reconcileUpcomingSync(NOW)).toMatchObject({ skipped: 'lock-offline', claimed: 1 });
		const held = await poolCodeFor('soon');
		expect(door('soon')).toEqual({
			code: held!.code,
			access: held!.lockAccessId,
			synced: s(NOW)
		});
		expect(door('later').code).toBeNull();
	});

	it('gives each booking its own code, and the same one when asked again', async () => {
		await fill(2);
		booking('a', 2);
		booking('b', 5);
		await Promise.all([claimPoolCode('a', NOW), claimPoolCode('a', NOW), claimPoolCode('b', NOW)]);
		expect(door('a').access).not.toBe(door('b').access);
		expect((await poolStatus()).ready).toBe(0);
	});

	it('finishes a claim that stopped before the booking was written', async () => {
		await fill(2);
		booking('a', 2);
		await claimPoolCode('a', NOW);
		const first = door('a');
		sqlite.exec(
			`update reservation set lock_code = null, lock_access_id = null, lock_synced_at = null`
		);
		await claimDueCodes(NOW);
		expect(door('a')).toEqual(first);
	});

	it('leaves out tours, fees owed, unpaid teaching and standing codes, but not their band', async () => {
		await fill(5);
		sqlite.exec(
			`insert into lock_member_code (id, user_id, lock_access_id, label, synced_at) values ('m', 'u-1', '1', 'u-1', 1)`
		);
		owing.add('u-3');
		sqlite.exec(`insert into user (id, name, email) values ('u-3', 'u-3', 'u-3@example.com')`);
		booking('standing', 2);
		booking('band', 2, { type: 'group' });
		booking('owes', 2, { by: 'u-3' });
		booking('teaching', 2, { by: 'u-2', type: 'instructor', cashDue: 1500 });
		booking('plain', 3, { by: 'u-2' });
		booking('tour', 2, { by: 'u-2', tourFor: 'plain' });
		await claimDueCodes(NOW);
		const got = ['standing', 'band', 'owes', 'teaching', 'plain', 'tour'].filter(
			(id) => door(id).code
		);
		expect(got).toEqual(['band', 'plain']);
	});

	it('mints no code of its own for a booking the pool will cover', async () => {
		await fill(2);
		booking('soon', 5);
		booking('later', 40);
		expect(await provisionOnConfirm('soon')).toBe(true);
		expect(await provisionOnConfirm('later')).toBe(false);
		await runDailyLockJob();
		expect(lock.users.filter((u) => u.type === 2)).toEqual([]);
	});

	it('falls back to its own code and alerts staff once when the pool runs out', async () => {
		await fill(1);
		lock.online = false;
		booking('a', 2);
		booking('b', 3);
		await reconcileUpcomingSync(NOW);
		await reconcileUpcomingSync(NOW);
		expect(door('a').synced).not.toBeNull();
		expect(door('b')).toMatchObject({ code: '4242', synced: null });
		expect(lock.users.filter((u) => u.type === 2)).toHaveLength(1);
		expect(sendEmail).toHaveBeenCalledOnce();
	});
});

describe('spent codes', () => {
	it('removes a code after its booking and grace, and never reuses it', async () => {
		await fill(1);
		booking('a', -1);
		await claimPoolCode('a', NOW);
		const id = Number(door('a').access);
		await maintainPool([], hours(1.2));
		expect(lock.removals).toEqual([]);
		await maintainPool([], hours(1.6));
		// Queued, so not sent twice.
		await maintainPool([], hours(1.8));
		expect(lock.removals).toEqual([id]);
		expect(await poolCodeFor('a')).not.toBeNull();
		settle();
		await maintainPool([], hours(2));
		expect(await poolCodeFor('a')).toBeNull();
		expect(lock.users.some((u) => u.id === id)).toBe(false);
	});

	it('removes a cancelled booking’s code at once', async () => {
		await fill(1);
		booking('a', 5);
		await claimPoolCode('a', NOW);
		const id = Number(door('a').access);
		setStatus('a', 'cancelled');
		await revokeAccessFor('a');
		expect(lock.removals).toEqual([id]);
		expect(door('a').code).toBeNull();
		settle();
		await maintainPool([], NOW);
		expect(await poolCodeFor('a')).toBeNull();
	});

	it('takes back a code claimed for a booking cancelled meanwhile', async () => {
		await fill(1);
		booking('a', 5, { status: 'cancelled' });
		expect(await claimPoolCode('a', NOW)).toBeNull();
		await maintainPool([], NOW);
		expect(lock.removals).toHaveLength(1);
	});
});
