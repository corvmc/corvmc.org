import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Deactivation cancels each future booking. A tour goes with its booking, so
 * cancelling it a second time would throw partway through offboarding (#3511).
 * Real SQLite and the real `cancel()`, so the cascade and the selection both run.
 */

const { sqlite, testDb } = await vi.hoisted(async () => {
	const { migratedSqlite } = await import('#lib/server/testing/migrated-sqlite.js');
	return migratedSqlite();
});
vi.mock('#lib/server/db/index.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/db/index.js')>()),
	db: testDb
}));
vi.mock('#lib/server/event-bus/event-bus.js', () => ({
	domainEvents: { emit: vi.fn(), on: vi.fn() }
}));
vi.mock('#lib/server/reservation/conflict-service.js', () => ({
	validateBooking: vi.fn(),
	hasConflict: vi.fn(),
	getConflictDetails: vi.fn()
}));
vi.mock('#lib/server/finance/payment-service.js', () => ({ refund: vi.fn() }));
vi.mock('#lib/server/stripe.js', () => ({ stripe: {} }));
vi.mock('$app/server', () => ({ getRequestEvent: vi.fn() }));
vi.mock('#lib/server/event/community-event-service.js', () => ({
	countPublishedListingsBy: vi.fn(async () => 0)
}));
vi.mock('#lib/server/finance/subscription-service.js', () => ({
	cancel: vi.fn(),
	resume: vi.fn(),
	pause: vi.fn(),
	unpause: vi.fn(),
	getSubscription: vi.fn(async () => null)
}));
vi.mock('#lib/server/lock/member-code-service.js', () => ({ revokeMemberCode: vi.fn() }));
vi.mock('#lib/server/sentry.js', () => ({ captureException: vi.fn() }));
vi.mock('#lib/server/audit/audit-service.js', () => ({ recordAuditEntry: vi.fn() }));
vi.mock('#lib/server/auth-emails.js', () => ({
	sendAccountSuspendedEmail: vi.fn(),
	sendAccountRestoredEmail: vi.fn()
}));
vi.mock('#lib/server/flag/flag-service.js', () => ({ fileStaffAction: vi.fn() }));
vi.mock('#lib/server/moderation/removal-service.js', () => ({
	recordRemoval: vi.fn(),
	liftOpenRemoval: vi.fn(),
	getOpenRemoval: vi.fn(async () => null),
	listLapsedSuspensions: vi.fn(async () => [])
}));
vi.mock('#lib/server/site-config/site-config-service.js', () => ({
	config: vi.fn(async () => 90)
}));
vi.mock('#lib/server/moderation/blocklist-service.js', () => ({
	blockEmail: vi.fn(),
	unblockForRemoval: vi.fn()
}));

const { deactivateUser } = await import('./user-service');

const future = Math.floor(Date.now() / 1000) + 5 * 86_400;

beforeEach(() => {
	sqlite.exec('delete from reservation; delete from user;');
	sqlite.exec(`insert into user (id, name, email) values ('u-wren', 'Wren', 'wren@example.com')`);
	const insert = sqlite.prepare(
		`insert into reservation
			(id, booker_type, booker_id, created_by_user_id, status, starts_at, ends_at, tour_for_reservation_id)
		 values (?, 'user', 'u-wren', 'u-wren', 'confirmed', ?, ?, ?)`
	);
	insert.run('practice', future + 1800, future + 9000, null);
	insert.run('tour', future, future + 1800, 'practice');
});

describe('deactivateUser with a tour', () => {
	it('completes, with the booking and its tour both cancelled', async () => {
		await deactivateUser('u-wren', { actor: 'staff' });

		const rows = sqlite.prepare('select id, status from reservation order by id').all();
		expect(rows).toEqual([
			{ id: 'practice', status: 'cancelled' },
			{ id: 'tour', status: 'cancelled' }
		]);
	});
});
