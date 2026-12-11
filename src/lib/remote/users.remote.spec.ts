import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DomainError } from '#lib/server/domain-error.js';
import { isValidationError } from '@sveltejs/kit';

// Mirrors SvelteKit's `issue` helper: `issue.field(msg)` only *builds* an issue
// carrying the field path — `invalid()` is what throws it. A handler that calls
// `issue.field()` without `invalid()` is a silent no-op, which is a bug this
// codebase has shipped before (see events-validation.remote.spec.ts).
function makeIssue() {
	return new Proxy(
		{},
		{
			get: (_t, field: string) => (message: string) => ({ message, path: [field] })
		}
	);
}

async function expectFieldIssue(fn: () => Promise<unknown>, field: string, contains: string) {
	let thrown: unknown;
	try {
		await fn();
	} catch (e) {
		thrown = e;
	}
	expect(isValidationError(thrown)).toBe(true);
	const issues = (thrown as { issues: Array<{ path?: string[]; message: string }> }).issues;
	expect(issues.some((i) => i.path?.includes(field))).toBe(true);
	expect(issues.map((i) => i.message).join(' ')).toContain(contains);
}

// Regression: remote functions are directly addressable endpoints. There is no
// +layout.server.ts under /staff, and SvelteKit dispatches remote calls before
// any route load runs (runtime/server/respond.js — `handle_remote_call` is
// reached with the route's load functions skipped), so a remote function is
// only as guarded as its own first line.
//
// getUser / getAllRoles / getUserPayments / getUserCredits shipped with no
// guard at all, exposing a target user's email, phone, Stripe id and full
// payment history to any caller. updateUser was worse: it also had no guard and
// took its target from `params.id`, which for a remote call is derived from the
// caller-supplied `x-sveltekit-pathname` header — and since it rewrites
// model_has_roles wholesale, any caller could grant themselves `admin`.
//
// These tests pin that every one of those endpoints rejects a non-staff caller
// before touching the database, and that updateUser cannot be used to escalate
// privileges or to lock the panel by demoting yourself / the last admin.

const requireCapability = vi.fn<(cap: string) => Promise<unknown>>(async () => {
	throw new Error('403: Staff access required');
});
/** Which capabilities the acting caller holds. Empty = holds none. */
let held = new Set<string>();
const can = vi.fn(async (cap: string) => held.has(cap));
const getUserRoles = vi.fn(async () => ['member']);
const POSITIONS = [
	'admin',
	'staff',
	'technology_coordinator',
	'volunteer_coordinator',
	'site_moderator',
	'treasurer'
];
vi.mock('#lib/server/authorization.js', () => ({
	requireCapability: (...args: unknown[]) => requireCapability(...(args as [string])),
	can: (...args: unknown[]) => can(...(args as [string])),
	isPosition: (n: string) => POSITIONS.includes(n),
	requireUser: () => ({ id: 'acting-staff', name: 'Acting', email: 'acting@example.com' }),
	getUserRoles: (...args: unknown[]) => getUserRoles(...(args as [])),
	committeeCapabilitiesFor: (id: string) => committeeCapabilitiesFor(id)
}));
const committeeCapabilitiesFor = vi.fn(async (_id: string) => [] as string[]);

// Role rows and the remaining-admin count the authorized-path tests read back.
const ROLE_ROWS = [
	{ id: 1, name: 'admin' },
	{ id: 2, name: 'staff' },
	{ id: 3, name: 'member' }
];
let otherAdminCount = 1;

// Any db access on a rejected call is a failure — the guard tests assert these
// spies stay clean. On the authorized path db.select serves the two reads
// updateUser makes: all role rows, then a count of admins other than the target.
// The target's profile as it stood before the edit, which updateUser diffs to
// name the fields it changed.
let currentProfile = { name: 'Renamed', pronouns: null, phone: '555', dateOfBirth: null };
const dbSelect = vi.fn((shape?: Record<string, unknown>) => {
	const isCount = !!shape && 'value' in shape;
	const isProfile = !!shape && 'pronouns' in shape && !('email' in shape);
	const rows = isCount ? [{ value: otherAdminCount }] : isProfile ? [currentProfile] : ROLE_ROWS;
	const result = {
		from: () => result,
		// `getUser` left-joins `directory_entry` for the member's directory
		// visibility, which moved off `user` in phase 3a.
		leftJoin: () => result,
		innerJoin: () => result,
		where: () => result,
		limit: () => result,
		then: (resolve: (v: unknown) => unknown) => resolve(rows)
	};
	return result;
});
// Write builders are inert: the guard tests assert they were never *called*,
// which is the meaningful signal, and the authorized tests need them to work.
const writeBuilder = () => {
	const b = {
		set: () => b,
		values: () => b,
		where: () => b,
		returning: () => b,
		then: (resolve: (v: unknown) => unknown) => resolve([])
	};
	return b;
};
const dbUpdate = vi.fn(writeBuilder);
const dbDelete = vi.fn(writeBuilder);
const dbInsert = vi.fn(writeBuilder);
const dbBatch = vi.fn(async () => []);
vi.mock('#lib/server/db/index.js', () => ({
	db: {
		select: (...a: unknown[]) => dbSelect(...(a as [])),
		update: (...a: unknown[]) => dbUpdate(...(a as [])),
		delete: (...a: unknown[]) => dbDelete(...(a as [])),
		insert: (...a: unknown[]) => dbInsert(...(a as [])),
		batch: (...a: unknown[]) => dbBatch(...(a as []))
	}
}));

const listByUser = vi.fn(async () => [{ id: 'pay_1', amountCents: 1500 }]);
vi.mock('#lib/server/finance/payment-cache-service.js', () => ({
	listByUser: (...a: unknown[]) => listByUser(...(a as [])),
	list: vi.fn(async () => [])
}));

const getAllBalances = vi.fn(async () => ({ free_hours: 240, equipment_credits: 3 }));
const SUMMARY = {
	total: 240,
	bySource: { subscription: 200, volunteering: 0, gift: 40 },
	nextExpiry: null,
	gifts: []
};
const getHourSummary = vi.fn(async () => SUMMARY);
const getBalance = vi.fn(async () => 200);
const addCredits = vi.fn(async () => undefined);
const deductCredits = vi.fn(async () => undefined);
const grantHours = vi.fn(async () => 0);
const spendHours = vi.fn(async () => 0);
const PERIOD_END = new Date('2099-01-01T00:00:00Z');
const currentPeriodEnd = vi.fn(async (): Promise<Date | null> => PERIOD_END);
const listTransactions = vi.fn(async () => ({ rows: [], pagination: { page: 1, total: 0 } }));
class InsufficientCreditsError extends Error {}
vi.mock('#lib/server/finance/credit-service.js', () => ({
	getAllBalances: (...a: unknown[]) => getAllBalances(...(a as [])),
	getHourSummary: (...a: unknown[]) => getHourSummary(...(a as [])),
	getBalance: (...a: unknown[]) => getBalance(...(a as [])),
	getUsageSinceLastAllocation: vi.fn(async () => 0),
	addCredits: (...a: unknown[]) => addCredits(...(a as [])),
	deductCredits: (...a: unknown[]) => deductCredits(...(a as [])),
	grantHours: (...a: unknown[]) => grantHours(...(a as [])),
	spendHours: (...a: unknown[]) => spendHours(...(a as [])),
	currentPeriodEnd: (...a: unknown[]) => currentPeriodEnd(...(a as [])),
	listTransactions: (...a: unknown[]) => listTransactions(...(a as [])),
	InsufficientCreditsError
}));

vi.mock('#lib/server/finance/subscription-service.js', () => ({
	isSustainingMemberSql: vi.fn(() => null),
	getMemberSubscription: vi.fn(async () => null),
	mapDbSubscription: vi.fn(() => null)
}));

// Hoisted so the purge-mapping tests can drive rejections; the mock factory
// below closes over these rather than creating its own.
//
// These extend the real DomainError rather than a bare Error on purpose:
// mapDomainError resolves a status from `httpStatus`, so a stand-in that only
// extends Error would be re-thrown as a 500 and the test would assert nothing
// about the mapping it exists to cover.
const purgeUserService = vi.fn<(id: string) => Promise<void>>(async () => undefined);
const banUserService = vi.fn(async (..._a: unknown[]) => undefined);
class UserNotFoundError extends DomainError {
	readonly httpStatus = 404;
}
class UserNotDeactivatedError extends DomainError {
	readonly httpStatus = 409;
}
class UserHasOwnedBandsError extends DomainError {
	readonly httpStatus = 409;
}
class UserHasLinkedRecordsError extends DomainError {
	readonly httpStatus = 409;
}
class UserHasPublishedListingsError extends DomainError {
	readonly httpStatus = 409;
}

vi.mock('#lib/server/user/user-service.js', () => ({
	listActiveSessions: (...a: unknown[]) => listActiveSessions(...(a as [])),
	getLastLoginAt: (...a: unknown[]) => getLastLoginAt(...(a as [])),
	deactivateUser: vi.fn(async () => undefined),
	deactivateUsers: vi.fn(async () => ({ deactivated: [], skipped: [] })),
	reactivateUser: vi.fn(async () => ({ subscription: 'none' as const })),
	purgeUser: purgeUserService,
	banUser: banUserService,
	unbanUser: vi.fn(async () => ({ subscription: 'none' as const })),
	UserNotFoundError,
	UserNotDeactivatedError,
	UserHasOwnedBandsError,
	UserHasLinkedRecordsError,
	UserHasPublishedListingsError
}));

const recordAuditEntry = vi.fn(async (_entry: unknown) => undefined);
const listAuditEntriesForSubject = vi.fn(async (..._a: unknown[]) => ({
	entries: [],
	hasMore: false
}));
vi.mock('#lib/server/moderation/removal-service.js', () => ({
	listRemovals: vi.fn(async () => []),
	getOpenRemoval: vi.fn(async () => null)
}));
vi.mock('#lib/server/audit/audit-service.js', () => ({
	recordAuditEntry: (entry: unknown) => recordAuditEntry(entry),
	listAuditEntriesForSubject: (...a: unknown[]) => listAuditEntriesForSubject(...a)
}));

vi.mock('#lib/server/event/event-service.js', () => ({ listUpcoming: vi.fn(async () => []) }));

const inviteMember = vi.fn(async (..._a: unknown[]) => ({ kind: 'invited', email: 'n@x.org' }));
const listInviteGroups = vi.fn(async () => []);
vi.mock('#lib/server/user/member-invite-service.js', () => ({
	inviteMember: (...a: unknown[]) => inviteMember(...a),
	listInviteGroups: () => listInviteGroups(),
	listMemberInvites: vi.fn(async () => ({ rows: [], pagination: {} })),
	memberInviteStatusFilters: ['pending', 'accepted', 'revoked'],
	resendMemberInvite: (...a: unknown[]) => resendMemberInvite(...a),
	revokeMemberInvite: (...a: unknown[]) => revokeMemberInvite(...a)
}));
const resendMemberInvite = vi.fn(async (..._a: unknown[]) => undefined);
const revokeMemberInvite = vi.fn(async (..._a: unknown[]) => undefined);

// The staff user record's own services. Spied rather than stubbed inline so the
// "argument, not params.id, identifies the target" test can read the userId
// each one actually received.
const getUserOverviewService = vi.fn(async () => ({ counts: {} }));
vi.mock('#lib/server/user/user-overview-service.js', () => ({
	getUserOverview: (...a: unknown[]) => getUserOverviewService(...(a as []))
}));

const listForMember = vi.fn(async () => ({ upcoming: [], past: [], counts: {} }));
const listActiveSessions = vi.fn(async () => []);
const getLastLoginAt = vi.fn(async () => null);
vi.mock('#lib/server/reservation/reservation-service.js', () => ({
	listForMember: (...a: unknown[]) => listForMember(...(a as []))
}));
vi.mock('#lib/server/storage.js', () => ({ resolveImageUrl: vi.fn(() => null) }));
vi.mock('#lib/server/site-config/site-config-service.js', () => ({
	config: vi.fn(async () => 30)
}));
vi.mock('#lib/server/db/paginate.js', () => ({
	paginate: vi.fn(async () => ({ rows: [], pagination: { page: 1, total: 0, totalPages: 0 } }))
}));

// `params.id` for a remote call comes from the caller-supplied
// `x-sveltekit-pathname` header, so a test caller controls it exactly as an
// attacker would.
let currentParams: Record<string, string> = { id: 'victim-user' };
vi.mock('$app/server', () => ({
	getRequestEvent: () => ({
		locals: { user: null },
		params: currentParams,
		url: new URL('http://localhost/'),
		request: { headers: new Headers() }
	}),
	query: (...args: unknown[]) => {
		const handler = (typeof args[0] === 'function' ? args[0] : args[1]) as (
			...a: unknown[]
		) => Promise<unknown>;
		// Real query results expose .refresh(); the forms call it after a write.
		const wrapped = (...a: unknown[]) => {
			const promise = handler(...a) as Promise<unknown> & { refresh?: () => void };
			promise.refresh = () => undefined;
			return promise;
		};
		(wrapped as unknown as Record<string, unknown>).__ = { type: 'query' };
		return wrapped;
	},
	form: (_schema: unknown, handler: (...a: unknown[]) => unknown) => {
		// SvelteKit hands the handler `(data, issue)`. Without the second argument
		// any `issue.field(...)` call throws a TypeError that masks the assertion
		// under test.
		const wrapped = (data: unknown) => handler(data, makeIssue());
		const fn = wrapped as unknown as Record<string, unknown>;
		fn.__ = { type: 'form' };
		fn.for = () => fn;
		return wrapped;
	},
	command: (handler: (...a: unknown[]) => unknown) => {
		(handler as unknown as Record<string, unknown>).__ = { type: 'command' };
		return handler;
	}
}));

const users = (await import('./users.remote')) as unknown as Record<
	string,
	((...args: unknown[]) => Promise<unknown>) & { refresh?: () => void }
>;

beforeEach(() => {
	vi.clearAllMocks();
	requireCapability.mockRejectedValue(new Error('403: Staff access required'));
	// The authorized-path tests below hold everything unless they say otherwise.
	held = new Set([
		'user.update',
		'user.setRole',
		'user.purge',
		'user.deactivate',
		'user.read',
		'user.list',
		'credit.adjust',
		'credit.read',
		'finance.read',
		'reservation.read'
	]);
	getUserRoles.mockResolvedValue(['member']);
	otherAdminCount = 1;
	currentProfile = { name: 'Renamed', pronouns: null, phone: '555', dateOfBirth: null };
	currentParams = { id: 'victim-user' };
	for (const fn of Object.values(users)) {
		if (typeof fn === 'function') fn.refresh = () => undefined;
	}
});

// Shaped as the handler receives it, i.e. after the zod schema's
// JSON.parse transform on `roles` — the mocked form() above skips validation.
const VALID_UPDATE = {
	id: 'victim-user',
	name: 'Renamed By Attacker',
	pronouns: '',
	phone: '',
	roles: ['1']
};

const STAFF_ONLY: Array<{ name: string; args?: unknown[] }> = [
	{ name: 'getUser', args: ['victim-user'] },
	{ name: 'getRoleCatalog' },
	{ name: 'getUserPayments', args: ['victim-user'] },
	{ name: 'getUserCredits', args: ['victim-user'] },
	{ name: 'updateUser', args: [VALID_UPDATE] },
	// The staff user record. Each one reads a different slice of a member's life
	// — bookings, membership, the credit ledger, live sessions — and each is a
	// directly addressable endpoint, so each needs its own first-line guard.
	{ name: 'getUserOverview', args: ['victim-user'] },
	{ name: 'getUserReservations', args: ['victim-user'] },
	{ name: 'getUserMembership', args: ['victim-user'] },
	{ name: 'getUserCreditHistory', args: [{ userId: 'victim-user' }] },
	{ name: 'getUserSessions', args: ['victim-user'] },
	{ name: 'getUserHistory', args: [{ userId: 'victim-user' }] },
	{ name: 'getStaffUserTotals' },
	{ name: 'inviteMemberForm', args: [{ email: 'n@x.org', groupIds: [] }] },
	{ name: 'getMemberInvites', args: [{ page: 1 }] },
	{ name: 'resendMemberInviteForm', args: [{ id: 'inv-1' }] },
	{ name: 'revokeMemberInviteForm', args: [{ id: 'inv-1' }] }
];

// The target of every one of these is the argument, never `params.id`. Pinned
// per-query rather than once, because each was written separately and a new one
// reaching for `params` is exactly the mistake updateUser originally shipped.
const TARGETED_BY_ARGUMENT: Array<{
	name: string;
	args: unknown[];
	spy: () => ReturnType<typeof vi.fn>;
}> = [
	{ name: 'getUserOverview', args: ['victim-user'], spy: () => getUserOverviewService },
	{ name: 'getUserReservations', args: ['victim-user'], spy: () => listForMember },
	{ name: 'getUserSessions', args: ['victim-user'], spy: () => listActiveSessions },
	{ name: 'getUserPayments', args: ['victim-user'], spy: () => listByUser },
	{ name: 'getUserCredits', args: ['victim-user'], spy: () => getAllBalances }
];

describe('users.remote staff guards', () => {
	for (const { name, args = [] } of STAFF_ONLY) {
		it(`${name} rejects a non-staff caller before touching the database`, async () => {
			await expect(users[name](...args)).rejects.toThrow('Staff access required');
			expect(dbSelect).not.toHaveBeenCalled();
			expect(dbUpdate).not.toHaveBeenCalled();
			expect(dbDelete).not.toHaveBeenCalled();
			expect(dbInsert).not.toHaveBeenCalled();
			expect(dbBatch).not.toHaveBeenCalled();
		});
	}

	for (const { name, args, spy } of TARGETED_BY_ARGUMENT) {
		it(`${name} reads the user named in its argument, not params.id`, async () => {
			requireCapability.mockResolvedValue({ id: 'acting-staff' });
			currentParams = { id: 'someone-else' };
			await users[name](...args);
			expect(spy()).toHaveBeenCalledWith('victim-user', ...[]);
		});
	}

	it('getUserCreditHistory scopes the ledger to the requested member', async () => {
		// The ledger is global; without the userId filter this card would show
		// every member's transactions on one member's page.
		requireCapability.mockResolvedValue({ id: 'acting-staff' });
		currentParams = { id: 'someone-else' };
		await users.getUserCreditHistory({ userId: 'victim-user', limit: 50 });
		expect(listTransactions).toHaveBeenCalledWith(
			{ userId: 'victim-user' },
			{ page: 1, pageSize: 50 }
		);
	});

	it('inviteMemberForm sends nothing without user.invite, and invites as the caller with it', async () => {
		await expect(users.inviteMemberForm({ email: 'n@x.org', groupIds: [] })).rejects.toThrow(
			'Staff access required'
		);
		expect(inviteMember).not.toHaveBeenCalled();

		requireCapability.mockResolvedValue({ id: 'acting-staff', name: 'Acting' });
		await users.inviteMemberForm({ email: 'n@x.org', name: '', groupIds: ['grp-1'] });
		expect(requireCapability).toHaveBeenLastCalledWith('user.invite');
		expect(inviteMember).toHaveBeenCalledWith({
			email: 'n@x.org',
			name: null,
			groupIds: ['grp-1'],
			invitedBy: { id: 'acting-staff', name: 'Acting' }
		});
	});

	it('inviteFriendForm lets any member invite, capped unless they hold user.invite', async () => {
		inviteMember.mockResolvedValueOnce({ kind: 'existing', userId: 'u', name: 'N' } as never);
		// The same answer as a real send: a member cannot learn who has an account.
		expect(await users.inviteFriendForm({ email: 'N@x.org', name: 'Nia' })).toEqual({
			email: 'n@x.org'
		});
		expect(requireCapability).not.toHaveBeenCalled();
		expect(inviteMember).toHaveBeenLastCalledWith({
			email: 'N@x.org',
			name: 'Nia',
			invitedBy: { id: 'acting-staff', name: 'Acting' },
			limited: true
		});

		held.add('user.invite');
		await users.inviteFriendForm({ email: 'n@x.org' });
		expect(inviteMember).toHaveBeenLastCalledWith(expect.objectContaining({ limited: false }));
	});

	it('resend and revoke act as the staff caller on the invite named', async () => {
		requireCapability.mockResolvedValue({ id: 'acting-staff', name: 'Acting' });
		await users.resendMemberInviteForm({ id: 'inv-1' });
		await users.revokeMemberInviteForm({ id: 'inv-1' });
		expect(resendMemberInvite).toHaveBeenCalledWith('inv-1', {
			id: 'acting-staff',
			name: 'Acting'
		});
		expect(revokeMemberInvite).toHaveBeenCalledWith('inv-1', 'acting-staff');
	});

	it('getMemberInviteGroups answers null, listing nothing, without user.invite', async () => {
		expect(await users.getMemberInviteGroups()).toBeNull();
		expect(listInviteGroups).not.toHaveBeenCalled();

		held.add('user.invite');
		expect(await users.getMemberInviteGroups()).toEqual([]);
		expect(listInviteGroups).toHaveBeenCalled();
	});

	it('getUserPayments does not leak payment history to a non-staff caller', async () => {
		await expect(users.getUserPayments('victim-user')).rejects.toThrow('Staff access required');
		expect(listByUser).not.toHaveBeenCalled();
	});

	it('getUserCredits does not leak credit balances to a non-staff caller', async () => {
		await expect(users.getUserCredits('victim-user')).rejects.toThrow('Staff access required');
		expect(getAllBalances).not.toHaveBeenCalled();
	});

	it('updateUser cannot be used to grant a non-staff caller the admin role', async () => {
		// The escalation shape: point params.id at yourself via the pathname
		// header and post the admin role id.
		currentParams = { id: 'attacker' };
		await expect(
			users.updateUser({
				id: 'attacker',
				name: 'Attacker',
				pronouns: '',
				phone: '',
				roles: ['1']
			})
		).rejects.toThrow('Staff access required');
		expect(dbBatch).not.toHaveBeenCalled();
		expect(dbDelete).not.toHaveBeenCalled();
		expect(dbInsert).not.toHaveBeenCalled();
	});

	it('updateUser ignores params.id and edits the user named in the payload', async () => {
		// A stale/forged pathname header must not redirect the write.
		requireCapability.mockResolvedValue({ id: 'acting-staff' });
		currentParams = { id: 'some-other-user' };
		await users.updateUser({ ...VALID_UPDATE, id: 'victim-user', roles: ['3'] });
		expect(dbBatch).toHaveBeenCalled();
		expect(dbUpdate).toHaveBeenCalled();
	});
});

// SvelteKit's error() throws an HttpError ({ status, body }), not an Error, so
// toThrow(string) can't read a .message off it.
async function expectHttpError(promise: Promise<unknown>, status: number, contains: string) {
	const thrown = await promise.then(
		() => null,
		(e) => e as { status?: number; body?: { message?: string } }
	);
	expect(thrown).not.toBeNull();
	expect(thrown?.status).toBe(status);
	expect(thrown?.body?.message).toContain(contains);
}

describe('users.remote lockout guards', () => {
	beforeEach(() => {
		requireCapability.mockResolvedValue({ id: 'acting-staff' });
	});

	it('refuses to let a staff member drop their own staff access', async () => {
		getUserRoles.mockResolvedValue(['admin']);
		await expectHttpError(
			// role 3 = member only
			users.updateUser({ ...VALID_UPDATE, id: 'acting-staff', roles: ['3'] }),
			400,
			'cannot remove your own staff access'
		);
		expect(dbBatch).not.toHaveBeenCalled();
	});

	it('leaves a job alone: it is an Operations seat, not a picker row (#2992)', async () => {
		getUserRoles.mockResolvedValue(['staff']);
		await users.updateUser({ ...VALID_UPDATE, id: 'acting-staff', roles: ['3'] });
		expect(dbBatch).toHaveBeenCalled();
	});

	it('lets a staff member keep their access while changing other roles', async () => {
		getUserRoles.mockResolvedValue(['staff']);
		await users.updateUser({ ...VALID_UPDATE, id: 'acting-staff', roles: ['2', '3'] });
		expect(dbBatch).toHaveBeenCalled();
	});

	it('refuses to demote the last remaining admin', async () => {
		getUserRoles.mockResolvedValue(['admin']);
		otherAdminCount = 0;
		await expectHttpError(
			users.updateUser({ ...VALID_UPDATE, id: 'victim-user', roles: ['3'] }),
			409,
			'last admin'
		);
		expect(dbBatch).not.toHaveBeenCalled();
	});

	it('allows demoting an admin while another admin remains', async () => {
		getUserRoles.mockResolvedValue(['admin']);
		otherAdminCount = 1;
		await users.updateUser({ ...VALID_UPDATE, id: 'victim-user', roles: ['3'] });
		expect(dbBatch).toHaveBeenCalled();
	});
});

describe('users.remote bans', () => {
	for (const name of ['banUser', 'unbanUser']) {
		it(`${name} requires user.ban`, async () => {
			await expect(users[name]({ id: 'victim-user', reason: 'x' })).rejects.toThrow(
				'Staff access required'
			);
			expect(requireCapability).toHaveBeenCalledWith('user.ban');
			expect(banUserService).not.toHaveBeenCalled();
		});
	}

	it('banUser records the acting staffer, not a caller-supplied one', async () => {
		requireCapability.mockResolvedValue({ id: 'acting-staff' });
		await users.banUser({ id: 'victim-user', reason: 'Threatened a member' });
		expect(banUserService).toHaveBeenCalledWith('victim-user', {
			actorId: 'acting-staff',
			reason: 'Threatened a member'
		});
	});
});

describe('users.remote purge error mapping', () => {
	beforeEach(() => {
		requireCapability.mockResolvedValue({ id: 'acting-staff' });
	});

	/**
	 * purgeUser's service refuses to delete a member who still has published
	 * community listings, because event.createdByUserId cascades and the purge
	 * would quietly take those shows off the public calendar. The service throws
	 * a dedicated error with a staff-readable message; the remote handler mapped
	 * its four siblings and missed this one, so the message never reached the
	 * staffer — they got an opaque 500 instead.
	 */
	it('maps UserHasPublishedListingsError to 409 rather than letting it 500', async () => {
		purgeUserService.mockRejectedValueOnce(
			new UserHasPublishedListingsError('This member has community listings on the public calendar')
		);

		await expectHttpError(users.purgeUser({ id: 'victim-user' }), 409, 'community listings');
	});

	it('still maps the sibling purge errors it already handled', async () => {
		purgeUserService.mockRejectedValueOnce(new UserHasOwnedBandsError('still owns bands'));
		await expectHttpError(users.purgeUser({ id: 'victim-user' }), 409, 'still owns bands');
	});
});

describe('adjustCredits surfaces staff mistakes on the amount field', () => {
	const VALID = {
		userId: 'member-1',
		creditType: 'free_hours' as const,
		description: 'Goodwill adjustment'
	};

	beforeEach(() => {
		requireCapability.mockResolvedValue({ id: 'acting-staff' });
		getBalance.mockResolvedValue(200);
		spendHours.mockResolvedValue(0);
		currentPeriodEnd.mockResolvedValue(PERIOD_END);
	});

	/**
	 * This used to `throw error(409)` (while mapDomainError said 422 for the same
	 * class). Both were wrong: a staffer typing a number larger than the balance
	 * is a form-field mistake, and a thrown status tears down the modal through
	 * the error boundary, discarding the description they already typed.
	 */
	it('rejects deducting more than the balance without touching the service', async () => {
		await expectFieldIssue(
			() => users.adjustCredits({ ...VALID, amount: '-300' }),
			'amount',
			'balance is 100 hrs'
		);
		expect(spendHours).not.toHaveBeenCalled();
	});

	it('names the credit type in words, not as the raw enum', async () => {
		await expectFieldIssue(
			() => users.adjustCredits({ ...VALID, amount: '-300' }),
			'amount',
			'Credits balance'
		);
	});

	it('rejects a non-numeric amount', async () => {
		await expectFieldIssue(
			() => users.adjustCredits({ ...VALID, amount: 'abc' }),
			'amount',
			'Enter a number'
		);
		expect(spendHours).not.toHaveBeenCalled();
	});

	it('rejects a zero amount', async () => {
		await expectFieldIssue(
			() => users.adjustCredits({ ...VALID, amount: '0' }),
			'amount',
			'above or below zero'
		);
		expect(grantHours).not.toHaveBeenCalled();
		expect(spendHours).not.toHaveBeenCalled();
	});

	it('allows a deduction within the balance', async () => {
		await users.adjustCredits({ ...VALID, amount: '-50' });
		expect(spendHours).toHaveBeenCalled();
	});

	it('allows an addition without consulting the balance', async () => {
		await users.adjustCredits({ ...VALID, amount: '50' });
		expect(grantHours).toHaveBeenCalled();
		expect(getBalance).not.toHaveBeenCalled();
	});

	it('refuses hours for a member with no subscription for them to lapse with', async () => {
		currentPeriodEnd.mockResolvedValueOnce(null);
		await expectFieldIssue(
			() => users.adjustCredits({ ...VALID, amount: '50' }),
			'amount',
			'no active subscription'
		);
		expect(grantHours).not.toHaveBeenCalled();
	});

	// The pre-check is a nicety, not the guard. If someone spends between the
	// read and the write, the write still refuses, and that has to reach the
	// staffer as the same field message rather than a 500.
	it('turns a lost race in the deduction into the same field issue', async () => {
		getBalance.mockResolvedValueOnce(200).mockResolvedValueOnce(10);
		spendHours.mockRejectedValueOnce(new InsufficientCreditsError('raced'));

		await expectFieldIssue(
			() => users.adjustCredits({ ...VALID, amount: '-50' }),
			'amount',
			'balance is 5 hrs'
		);
	});
});

// The panel shows free hours in hours, so the field takes hours too; the
// ledger stores 30-minute credits. Equipment credits have no conversion.
describe('adjustCredits takes free hours in hours', () => {
	const VALID = { userId: 'member-1', description: 'Goodwill adjustment' };

	beforeEach(() => {
		requireCapability.mockResolvedValue({ id: 'acting-staff' });
		getBalance.mockResolvedValue(200);
	});

	it('adds two hours as four credits, lapsing at the member’s period end', async () => {
		await users.adjustCredits({ ...VALID, creditType: 'free_hours', amount: '2' });
		expect(grantHours).toHaveBeenCalledWith(
			'member-1',
			4,
			{ origin: 'subscription', expiresAt: PERIOD_END },
			{ source: 'admin_adjustment', description: 'Goodwill adjustment' }
		);
	});

	it('deducts one and a half hours as three credits', async () => {
		await users.adjustCredits({ ...VALID, creditType: 'free_hours', amount: '-1.5' });
		expect(spendHours).toHaveBeenCalledWith('member-1', 3, {
			source: 'admin_adjustment',
			description: 'Goodwill adjustment'
		});
	});

	it('rejects hours that are not whole half-hours', async () => {
		await expectFieldIssue(
			() => users.adjustCredits({ ...VALID, creditType: 'free_hours', amount: '0.2' }),
			'amount',
			'half-hour'
		);
		expect(grantHours).not.toHaveBeenCalled();
	});

	it('quotes an over-deduction in hours', async () => {
		await expectFieldIssue(
			() => users.adjustCredits({ ...VALID, creditType: 'free_hours', amount: '-150' }),
			'amount',
			'balance is 100 hrs — cannot deduct 150 hrs'
		);
	});

	it('passes equipment credits through unchanged', async () => {
		await users.adjustCredits({ ...VALID, creditType: 'equipment_credits', amount: '2' });
		expect(addCredits).toHaveBeenCalledWith(
			'member-1',
			'equipment_credits',
			2,
			'admin_adjustment',
			undefined,
			'Goodwill adjustment'
		);
	});
});

describe('adjustCredits chooses where added hours come from (#3512)', () => {
	const ADMIN = {
		userId: 'member-1',
		creditType: 'free_hours' as const,
		description: 'Ran the door for the Friday show'
	};

	beforeEach(() => {
		held = new Set(['credit.adjust', 'credit.read']);
		requireCapability.mockImplementation(async () => ({ id: 'acting-staff' }));
		currentPeriodEnd.mockResolvedValue(PERIOD_END);
	});

	it('adds a gift that never expires, as a gift row', async () => {
		await users.adjustCredits({ ...ADMIN, amount: '2', origin: 'gift' });
		expect(grantHours).toHaveBeenCalledWith(
			'member-1',
			4,
			{ origin: 'gift', expiresAt: null },
			{ source: 'gift', description: ADMIN.description }
		);
	});

	it('gifts to a member with no subscription, which subscription hours refuse', async () => {
		currentPeriodEnd.mockResolvedValue(null);
		await users.adjustCredits({ ...ADMIN, amount: '2', origin: 'gift' });
		expect(grantHours).toHaveBeenCalledTimes(1);

		await expectFieldIssue(
			() => users.adjustCredits({ ...ADMIN, amount: '2', origin: 'subscription' }),
			'amount',
			'no active subscription'
		);
		expect(grantHours).toHaveBeenCalledTimes(1);
	});

	it('refuses a blank reason on the reason field', async () => {
		await expectFieldIssue(
			() => users.adjustCredits({ ...ADMIN, amount: '2', origin: 'gift', description: '   ' }),
			'description',
			'Enter a reason'
		);
		expect(grantHours).not.toHaveBeenCalled();
	});

	it('keeps the reason in the audit entry beside the origin', async () => {
		await users.adjustCredits({ ...ADMIN, amount: '2', origin: 'gift' });
		expect(recordAuditEntry).toHaveBeenCalledWith(
			expect.objectContaining({
				details: expect.objectContaining({ description: ADMIN.description, origin: 'gift' })
			})
		);
	});

	it('keeps adding subscription hours when no origin is sent', async () => {
		await users.adjustCredits({ ...ADMIN, amount: '2' });
		expect(grantHours).toHaveBeenCalledWith(
			'member-1',
			4,
			{ origin: 'subscription', expiresAt: PERIOD_END },
			{ source: 'admin_adjustment', description: ADMIN.description }
		);
	});

	it('ignores an origin for equipment credits', async () => {
		await users.adjustCredits({
			...ADMIN,
			creditType: 'equipment_credits',
			amount: '2',
			origin: 'gift'
		});
		expect(grantHours).not.toHaveBeenCalled();
		expect(addCredits).toHaveBeenCalledWith(
			'member-1',
			'equipment_credits',
			2,
			'admin_adjustment',
			undefined,
			ADMIN.description
		);
	});

	it('hands staff the balance by source with the credits they read', async () => {
		const credits = await users.getUserCredits('member-1');
		expect(credits).toMatchObject({ free_hours: 240, hours: SUMMARY });
	});
});

describe('adjustCredits under credit.comp alone (#579)', () => {
	const COMP = {
		userId: 'member-1',
		creditType: 'free_hours' as const,
		description: 'Session interrupted by the fire alarm'
	};

	beforeEach(() => {
		held = new Set(['credit.comp', 'credit.read']);
		currentPeriodEnd.mockResolvedValue(PERIOD_END);
		requireCapability.mockImplementation(async (cap: string) => {
			if (!held.has(cap)) throw new Error('403: Not permitted');
			return { id: 'acting-staff' };
		});
	});

	it('adds up to the ceiling as a gift that never expires, recorded as a staff comp', async () => {
		await users.adjustCredits({ ...COMP, amount: '2' });
		expect(grantHours).toHaveBeenCalledWith(
			'member-1',
			4,
			{ origin: 'gift', expiresAt: null },
			{ source: 'staff_comp', description: COMP.description }
		);
	});

	it('gifts to a member with no subscription', async () => {
		currentPeriodEnd.mockResolvedValue(null);
		await users.adjustCredits({ ...COMP, amount: '1' });
		expect(grantHours).toHaveBeenCalledWith(
			'member-1',
			2,
			{ origin: 'gift', expiresAt: null },
			expect.objectContaining({ source: 'staff_comp' })
		);
	});

	it('refuses to add subscription hours, on the origin field', async () => {
		await expectFieldIssue(
			() => users.adjustCredits({ ...COMP, amount: '1', origin: 'subscription' }),
			'origin',
			'comps are gifts'
		);
		expect(grantHours).not.toHaveBeenCalled();
	});

	it('refuses more than the ceiling on the amount field, in hours', async () => {
		await expectFieldIssue(
			() => users.adjustCredits({ ...COMP, amount: '2.5' }),
			'amount',
			'Up to 2 hrs'
		);
		expect(grantHours).not.toHaveBeenCalled();
	});

	it('refuses a deduction', async () => {
		await expectFieldIssue(
			() => users.adjustCredits({ ...COMP, amount: '-1' }),
			'amount',
			'An admin'
		);
		expect(spendHours).not.toHaveBeenCalled();
	});

	it('refuses a credit type whose ceiling is zero', async () => {
		await expectFieldIssue(
			() => users.adjustCredits({ ...COMP, creditType: 'equipment_credits', amount: '1' }),
			'amount',
			'An admin'
		);
		expect(addCredits).not.toHaveBeenCalled();
	});

	it('rejects a caller holding neither capability', async () => {
		held = new Set(['credit.read']);
		await expect(users.adjustCredits({ ...COMP, amount: '1' })).rejects.toThrow('403');
		expect(grantHours).not.toHaveBeenCalled();
	});

	it('leaves a full adjuster unbounded and records an admin adjustment', async () => {
		held = new Set(['credit.adjust', 'credit.read']);
		await users.adjustCredits({ ...COMP, amount: '25' });
		expect(grantHours).toHaveBeenCalledWith(
			'member-1',
			50,
			{ origin: 'subscription', expiresAt: PERIOD_END },
			{ source: 'admin_adjustment', description: COMP.description }
		);
	});
});

// ---------------------------------------------------------------------------
// updateUser: the profile / role-set split.
//
// One form edits profile fields AND the role set. The broad guard stays at the
// top so a caller who may edit a profile can edit ANY profile — fixing a phone
// number on an admin's account is not a privileged act. Only a CHANGE to the
// role set is, so that is checked separately, and only when one was submitted.
// ---------------------------------------------------------------------------
describe('updateUser role-set split', () => {
	const PROFILE_ONLY = {
		id: 'victim-user',
		name: 'Renamed',
		pronouns: '',
		phone: '555'
	};

	beforeEach(() => {
		requireCapability.mockResolvedValue({ id: 'acting-staff' });
		getUserRoles.mockResolvedValue(['member']);
	});

	it('lets a caller without user.setRole edit a profile, writing no role rows', async () => {
		held = new Set(['user.update']);
		await users.updateUser(PROFILE_ONLY);

		expect(requireCapability).toHaveBeenCalledWith('user.update');
		// The whole point: a profile edit must not churn model_has_roles. It used
		// to delete and re-insert every row on every save.
		expect(dbDelete).not.toHaveBeenCalled();
		expect(dbInsert).not.toHaveBeenCalled();
		expect(dbUpdate).toHaveBeenCalled();
	});

	it('refuses a changed role set from a caller without user.setRole', async () => {
		held = new Set(['user.update']);
		// target currently holds `member` (id 3); submitting `admin` (id 1) is a change.
		// `error()` throws an HttpError, whose `.message` is undefined — the body
		// is where the text lives, so match the shape rather than the message.
		await expect(users.updateUser({ ...PROFILE_ONLY, roles: ['1'] })).rejects.toMatchObject({
			status: 403,
			body: { message: expect.stringContaining('cannot change roles') }
		});
		expect(dbDelete).not.toHaveBeenCalled();
		expect(dbInsert).not.toHaveBeenCalled();
	});

	it('allows an UNCHANGED role set from a caller without user.setRole', async () => {
		// Resubmitting what is already there is not a change, so it must not 403 —
		// otherwise a profile edit would fail purely because the form round-tripped
		// the roles it was rendered with.
		held = new Set(['user.update']);
		getUserRoles.mockResolvedValue(['member']);
		await users.updateUser({ ...PROFILE_ONLY, roles: ['3'] });
		expect(dbUpdate).toHaveBeenCalled();
	});

	it('an absent roles field is not a request to remove every role', async () => {
		// `.optional()`, not `.default([])`. Once the picker is hidden the field
		// simply is not submitted, and reading that as `[]` would silently strip
		// the target's access on an ordinary profile save.
		held = new Set(['user.update', 'user.setRole']);
		await users.updateUser(PROFILE_ONLY);
		expect(dbDelete).not.toHaveBeenCalled();
	});

	it('still writes the roles when a holder of user.setRole changes them', async () => {
		held = new Set(['user.update', 'user.setRole']);
		await users.updateUser({ ...PROFILE_ONLY, roles: ['1'] });
		expect(dbDelete).toHaveBeenCalled();
		expect(dbInsert).toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// Audit trail: who changed a member's roles, profile or credits.
// ---------------------------------------------------------------------------
describe('staff edits leave an audit entry', () => {
	const PROFILE = { id: 'victim-user', name: 'Renamed', pronouns: '', phone: '555' };

	beforeEach(() => {
		requireCapability.mockResolvedValue({ id: 'acting-staff' });
	});

	it('getUserHistory reads the member named in its argument, not params.id', async () => {
		currentParams = { id: 'someone-else' };
		await users.getUserHistory({ userId: 'victim-user', limit: 50 });
		expect(listAuditEntriesForSubject).toHaveBeenCalledWith(
			{ type: 'user', id: 'victim-user' },
			{ limit: 50 }
		);
	});

	it('records roles added and removed by name', async () => {
		getUserRoles.mockResolvedValue(['member']);
		await users.updateUser({ ...PROFILE, roles: ['1'] });

		expect(recordAuditEntry).toHaveBeenCalledWith({
			action: 'user.roles_changed',
			subject: { type: 'user', id: 'victim-user', label: 'Renamed' },
			details: { added: ['admin'], removed: ['member'] }
		});
	});

	it('ignores a job submitted through the picker: jobs are Operations seats (#2992)', async () => {
		getUserRoles.mockResolvedValue(['member']);
		await users.updateUser({ ...PROFILE, roles: ['2', '3'] });

		expect(recordAuditEntry).not.toHaveBeenCalledWith(
			expect.objectContaining({ action: 'user.roles_changed' })
		);
	});

	it('records the names of changed profile fields, never their values', async () => {
		await users.updateUser({ ...PROFILE, phone: '541-555-0100', pronouns: 'they/them' });

		expect(recordAuditEntry).toHaveBeenCalledWith({
			action: 'user.profile_updated',
			subject: { type: 'user', id: 'victim-user', label: 'Renamed' },
			details: { fields: ['pronouns', 'phone'] }
		});
		expect(JSON.stringify(recordAuditEntry.mock.calls)).not.toContain('541-555-0100');
	});

	it('records nothing for a save that changed nothing', async () => {
		await users.updateUser({ ...PROFILE, roles: ['3'] });
		expect(recordAuditEntry).not.toHaveBeenCalled();
	});

	it('records a credit adjustment with its sign and the balance after', async () => {
		spendHours.mockResolvedValueOnce(50 as never);
		await users.adjustCredits({
			userId: 'member-1',
			creditType: 'free_hours',
			amount: '-75',
			description: 'Double booking'
		});

		expect(recordAuditEntry).toHaveBeenCalledWith({
			action: 'credits.adjusted',
			subject: { type: 'user', id: 'member-1' },
			details: {
				creditType: 'free_hours',
				delta: -150,
				balanceAfter: 50,
				description: 'Double booking'
			}
		});
	});

	it('records no adjustment the balance refused', async () => {
		getBalance.mockResolvedValue(10);
		await expect(
			users.adjustCredits({
				userId: 'member-1',
				creditType: 'free_hours',
				amount: '-150',
				description: 'x'
			})
		).rejects.toBeTruthy();
		expect(recordAuditEntry).not.toHaveBeenCalled();
	});
});
