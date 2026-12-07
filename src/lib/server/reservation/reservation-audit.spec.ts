import { describe, it, expect, beforeEach, vi } from 'vitest';

/** A comp against a real SQLite: the waiver and its audit row land together (#2817). */

const { sqlite, testDb } = await vi.hoisted(async () => {
	const { migratedSqlite } = await import('#lib/server/testing/migrated-sqlite.js');
	return migratedSqlite();
});

vi.mock('#lib/server/db/index.js', () => ({ db: testDb, getRowCount: () => 1 }));
vi.mock('#lib/server/event-bus/event-bus.js', () => ({
	domainEvents: { emit: vi.fn(), on: vi.fn() }
}));
vi.mock('#lib/server/site-config/site-config-service.js', () => ({
	config: vi.fn(async () => ''),
	getConfigsByPrefix: vi.fn(async () => ({}))
}));
vi.mock('#lib/server/sentry.js', () => ({ captureException: vi.fn() }));
vi.mock('$app/server', () => ({
	getRequestEvent: () => ({
		locals: { user: { id: 'staff-1', name: 'Sam Staff', email: 'staff@example.com' } }
	})
}));

const { comp, adjustWindow, recordConflictOverride } = await import('./reservation-service');
const { listAuditEntriesForSubject } = await import('#lib/server/audit/audit-service.js');
const { reservation } = await import('#lib/server/db/schema/reservation.js');

beforeEach(async () => {
	sqlite.exec('delete from audit_log');
	sqlite.exec('delete from reservation');
	sqlite.exec('delete from user');
	sqlite.exec(
		`insert into user (id, name, email, email_verified) values
			('member-1', 'Dez Halloran', 'dez@example.com', 1)`
	);
	await testDb.insert(reservation).values({
		id: 'res-1',
		bookerType: 'user',
		bookerId: 'member-1',
		createdByUserId: 'member-1',
		status: 'confirmed',
		startsAt: new Date('2026-06-15T19:00:00Z'),
		endsAt: new Date('2026-06-15T21:00:00Z'),
		cashDueCents: 3000,
		creditsUsed: 1
	});
});

describe('comp', () => {
	it('records who waived what, on the member who booked', async () => {
		await comp('res-1');

		const { entries } = await listAuditEntriesForSubject({ type: 'user', id: 'member-1' });
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({
			action: 'reservation.comped',
			actorUserId: 'staff-1',
			subjectLabel: 'Dez Halloran',
			details: { reservationId: 'res-1', waivedCents: 3000, date: expect.any(String) }
		});
	});
});

describe('conflict overrides', () => {
	const at = (h: number) => new Date(`2026-06-15T${String(h).padStart(2, '0')}:00:00Z`);

	beforeEach(async () => {
		await testDb.insert(reservation).values({
			id: 'res-2',
			bookerType: 'user',
			bookerId: 'member-1',
			createdByUserId: 'member-1',
			status: 'confirmed',
			startsAt: at(23),
			endsAt: new Date('2026-06-16T01:00:00Z')
		});
	});

	const entries = async () =>
		(await listAuditEntriesForSubject({ type: 'user', id: 'member-1' })).entries;

	it('records a re-time over another booking, with its id and the staff actor', async () => {
		await adjustWindow('res-1', at(22), new Date('2026-06-16T00:00:00Z'), {
			overrideConflicts: true
		});

		expect(await entries()).toEqual([
			expect.objectContaining({
				action: 'reservation.conflict_overridden',
				actorUserId: 'staff-1',
				details: expect.objectContaining({
					kind: 'retime',
					reservationId: 'res-1',
					conflictingReservationIds: ['res-2'],
					closureCount: 0
				})
			})
		]);
	});

	it('records nothing when the re-time overrides nothing', async () => {
		await adjustWindow('res-1', at(14), at(16), { overrideConflicts: true });
		expect(await entries()).toEqual([]);
	});

	it('records a first hold over another booking', async () => {
		await testDb.insert(reservation).values({
			id: 'res-3',
			bookerType: 'user',
			bookerId: 'member-1',
			createdByUserId: 'member-1',
			status: 'confirmed',
			startsAt: at(23),
			endsAt: new Date('2026-06-16T01:00:00Z')
		});
		await recordConflictOverride('res-3', 'hold', at(23), new Date('2026-06-16T01:00:00Z'));

		const held = (await entries()).map((e) => e.details);
		expect(held).toEqual([expect.objectContaining({ kind: 'hold', reservationId: 'res-3' })]);
		expect(held[0]).toMatchObject({ conflictingReservationIds: ['res-2'] });
	});
});
