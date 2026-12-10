import { createHash } from 'node:crypto';
import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * Membership gifts, the remote layer (#3464), over a real SQLite and the real
 * service. The page is public, so what these pin is the boundary: a token is
 * the only way in, a bad one is a 404 that says nothing about which tokens
 * exist, and nothing but the recipient's display name comes back.
 */

const { sqlite, testDb } = await vi.hoisted(async () => {
	const { migratedSqlite } = await import('#lib/server/testing/migrated-sqlite.js');
	return migratedSqlite();
});

vi.mock('#lib/server/db/index.js', () => ({ db: testDb }));
vi.mock('$app/env/private', async () => (await import('#lib/testing/env-mock.js')).envMock({}));
vi.mock('#lib/server/sentry.js', () => ({ captureException: vi.fn() }));
vi.mock('#lib/server/finance/product-config-service.js', () => ({
	getProductConfig: async () => ({ unitAmountCents: 500 }),
	getStripeProductId: async () => 'prod_contribution'
}));
vi.mock('#lib/server/event-bus/event-bus.js', () => ({
	domainEvents: { emit: vi.fn(async () => undefined) }
}));

const session = vi.hoisted(() => ({
	memberId: 'member-a' as string | null,
	held: [] as string[]
}));
vi.mock('#lib/server/authorization.js', () => ({
	requireCapability: vi.fn(async (cap: string) => {
		if (!session.held.includes(cap))
			throw Object.assign(new Error('Not permitted'), { status: 403 });
		return { id: 'staff-1' };
	}),
	can: vi.fn(async (cap: string) => session.held.includes(cap)),
	requireMember: vi.fn(async () => {
		if (!session.memberId) throw Object.assign(new Error('Unauthorized'), { status: 401 });
		return { id: session.memberId };
	})
}));

const turnstile = vi.hoisted(() => ({ ok: true }));
vi.mock('#lib/server/turnstile.js', () => ({ verifyTurnstile: vi.fn(async () => turnstile.ok) }));
const rate = vi.hoisted(() => ({ ok: true }));
vi.mock('#lib/server/rate-limit.js', () => ({
	allowRateLimited: vi.fn(async () => rate.ok)
}));

// Forms apply their schema before the handler, as the framework does: a spec
// that skipped it would skip the limits under test.
vi.mock('$app/server', () => {
	const parse = (schema: unknown, data: unknown) =>
		schema && typeof (schema as { parse?: unknown }).parse === 'function'
			? (schema as { parse: (v: unknown) => unknown }).parse(data)
			: data;
	const wrap = (args: unknown[]) => {
		const schema = args.length > 1 ? args[0] : null;
		const handler = (args.length > 1 ? args[1] : args[0]) as (d: unknown, i: unknown) => unknown;
		return async (data: unknown, issue: unknown) => handler(parse(schema, data), issue);
	};
	return {
		getRequestEvent: () => ({
			url: new URL('https://corvmc.test/gift/x'),
			request: { headers: new Headers() }
		}),
		// Kit refuses an export that lacks its `__` marker.
		query: (...args: unknown[]) => {
			const run = wrap(args) as (d?: unknown) => Promise<unknown>;
			const fn = (data?: unknown) =>
				Object.assign(run(data), { refresh: async () => undefined }) as Promise<unknown>;
			return Object.assign(fn, { __: { type: 'query' } });
		},
		form: (...args: unknown[]) => Object.assign(wrap(args), { __: { type: 'form' } })
	};
});

const { initStripe } = await import('#lib/server/stripe.js');
const { createFakeGateway, resetFakeGateway } =
	await import('#lib/server/finance/gateway/fake-gateway.js');
const { createOrRotateLink, revokeLink } =
	await import('#lib/server/finance/membership-gift-service.js');
const remote = (await import('./membership-gift.remote')) as unknown as Record<
	string,
	(data?: unknown, issue?: unknown) => Promise<any>
>;

// `issue.amountCents(msg)` is how a handler names the failing field.
const issue = new Proxy({}, { get: () => (message: string) => ({ message }) });

function member(id: string) {
	sqlite
		.prepare('insert into user (id, name, email) values (?, ?, ?)')
		.run(id, `Name of ${id}`, `${id}@private.example`);
}

function paidGift(id: string, recipient: string, status = 'paid') {
	sqlite
		.prepare(
			`insert into membership_gift (id, recipient_user_id, recipient_email, gifter_name, gifter_email,
				amount_cents, monthly_cents, months_covered, status, checkout_session_id, paid_at)
			 values (?, ?, 'recipient@example.com', ?, 'gifter@private.example', 7500, 2500, 3, ?, ?, unixepoch())`
		)
		.run(id, recipient, `Gifter ${id}`, status, `cs_${id}`);
}

const giftRows = () => sqlite.prepare('select * from membership_gift').all();

const form = (token: string, extra: Record<string, unknown> = {}) => ({
	token,
	gifterName: 'Pat Parent',
	gifterEmail: 'Pat@Example.com',
	amountCents: 5000,
	turnstileToken: 'tok',
	...extra
});

beforeEach(() => {
	for (const table of ['membership_gift', 'membership_gift_link', 'user']) {
		sqlite.exec(`delete from ${table}`);
	}
	resetFakeGateway();
	initStripe(createFakeGateway());
	session.memberId = 'member-a';
	session.held = [];
	turnstile.ok = true;
	rate.ok = true;
	member('member-a');
	member('member-b');
});

describe('getGiftPage', () => {
	it('answers an unknown token and a turned-off one with the same 404', async () => {
		const link = await createOrRotateLink('member-a', 2500);
		await revokeLink('member-a');

		const unknown = await remote.getGiftPage('no-such-token').catch((e) => e);
		const revoked = await remote.getGiftPage(link.token).catch((e) => e);

		expect(unknown).toMatchObject({ status: 404 });
		expect(revoked).toMatchObject({ status: 404 });
		expect(revoked.body).toEqual(unknown.body);
	});

	it('shows the recipient name and the monthly amount, and nothing that identifies the member', async () => {
		const link = await createOrRotateLink('member-a', 2500);

		const page = await remote.getGiftPage(link.token);

		expect(page).toEqual({
			recipientName: 'Name of member-a',
			monthlyCents: 2500,
			maxCents: 100000
		});
		const text = JSON.stringify(page);
		expect(text).not.toContain('member-a@');
		expect(text).not.toMatch(/"(id|userId|email|stripeId)"/);
	});

	it('refuses a token that is not a string', async () => {
		await expect(remote.getGiftPage(undefined)).rejects.toBeDefined();
	});
});

describe('startGift', () => {
	it('needs no session: it starts a pending gift and sends the gifter to checkout', async () => {
		const link = await createOrRotateLink('member-a', 2500);
		session.memberId = null;

		const result = await remote.startGift(form(link.token), issue);

		expect(result.redirectUrl).toMatch(/^\/checkout\//);
		expect(giftRows()).toEqual([
			expect.objectContaining({
				recipient_user_id: 'member-a',
				status: 'pending',
				gifter_email: 'pat@example.com',
				amount_cents: 5000,
				months_covered: 2
			})
		]);
	});

	it('answers a bad token 404 and writes nothing', async () => {
		await expect(remote.startGift(form('no-such-token'), issue)).rejects.toMatchObject({
			status: 404
		});
		expect(giftRows()).toEqual([]);
	});

	it('answers a turned-off token 404 and writes nothing', async () => {
		const link = await createOrRotateLink('member-a', 2500);
		await revokeLink('member-a');

		await expect(remote.startGift(form(link.token), issue)).rejects.toMatchObject({ status: 404 });
		expect(giftRows()).toEqual([]);
	});

	it('refuses a failed Turnstile check, and an address that asks too often, before any session', async () => {
		const link = await createOrRotateLink('member-a', 2500);

		turnstile.ok = false;
		await expect(remote.startGift(form(link.token), issue)).rejects.toBeDefined();

		turnstile.ok = true;
		rate.ok = false;
		await expect(remote.startGift(form(link.token), issue)).rejects.toMatchObject({ status: 429 });

		expect(giftRows()).toEqual([]);
	});

	it.each([
		['under one month', { amountCents: 2000 }],
		['over the limit', { amountCents: 100100 }],
		['in part dollars', { amountCents: 3050 }],
		['with no name', { gifterName: '   ' }],
		['with a name over the limit', { gifterName: 'x'.repeat(101) }],
		['with a bad email', { gifterEmail: 'not-an-email' }]
	])('refuses a gift %s', async (_, extra) => {
		const link = await createOrRotateLink('member-a', 2500);

		await expect(remote.startGift(form(link.token, extra), issue)).rejects.toBeDefined();
		expect(giftRows()).toEqual([]);
	});
});

describe('startEmailGift', () => {
	const emailForm = (extra: Record<string, unknown> = {}) => ({
		recipientEmail: 'Ada@Example.com',
		gifterName: 'Pat Parent',
		gifterEmail: 'Pat@Example.com',
		amountCents: 5000,
		turnstileToken: 'tok',
		...extra
	});

	it('needs no session, and answers a member address and a stranger address alike', async () => {
		session.memberId = null;

		const forMember = await remote.startEmailGift(
			emailForm({ recipientEmail: 'member-a@private.example' }),
			issue
		);
		const forStranger = await remote.startEmailGift(
			emailForm({ recipientEmail: 'nobody@example.org' }),
			issue
		);

		expect(Object.keys(forMember)).toEqual(Object.keys(forStranger));
		expect(forMember.redirectUrl).toMatch(/^\/checkout\//);
		expect(forStranger.redirectUrl).toMatch(/^\/checkout\//);
		expect(giftRows()).toEqual([
			expect.objectContaining({
				recipient_user_id: null,
				recipient_email: 'member-a@private.example',
				status: 'pending',
				gifter_email: 'pat@example.com'
			}),
			expect.objectContaining({
				recipient_user_id: null,
				recipient_email: 'nobody@example.org',
				status: 'pending'
			})
		]);
	});

	it('refuses a failed Turnstile check, and a gifter who asks too often, before any session', async () => {
		turnstile.ok = false;
		await expect(remote.startEmailGift(emailForm(), issue)).rejects.toBeDefined();

		turnstile.ok = true;
		rate.ok = false;
		await expect(remote.startEmailGift(emailForm(), issue)).rejects.toMatchObject({ status: 429 });

		expect(giftRows()).toEqual([]);
	});

	it.each([
		['under one unit', { amountCents: 400 }],
		['over the limit', { amountCents: 100100 }],
		['in part dollars', { amountCents: 3050 }],
		['with no name', { gifterName: '   ' }],
		['with a bad recipient email', { recipientEmail: 'not-an-email' }],
		['with a bad gifter email', { gifterEmail: 'not-an-email' }]
	])('refuses a gift %s and writes nothing', async (_, extra) => {
		await expect(remote.startEmailGift(emailForm(extra), issue)).rejects.toBeDefined();
		expect(giftRows()).toEqual([]);
	});
});

describe('the resend remotes', () => {
	const TOKEN = 'resend-token-for-the-spec';
	function heldGift() {
		sqlite
			.prepare(
				`insert into membership_gift (id, recipient_email, gifter_name, gifter_email, amount_cents,
					monthly_cents, months_covered, status, checkout_session_id, resend_token_hash, paid_at)
				 values ('g1', 'typo@example.com', 'Pat', 'pat@example.com', 5000, 500, 10, 'held', 'cs_g1', ?, unixepoch())`
			)
			.run(createHash('sha256').update(TOKEN).digest('hex'));
	}

	it('show the gifter the typed address and nothing else, to anyone holding the token', async () => {
		heldGift();
		session.memberId = null;

		expect(await remote.getGiftToResend(TOKEN)).toEqual({
			recipientEmail: 'typo@example.com',
			amountCents: 5000,
			gifterName: 'Pat'
		});
		await expect(remote.getGiftToResend('wrong')).rejects.toMatchObject({ status: 404 });
	});

	it('correct the address of a held gift, and refuse a try over the daily limit', async () => {
		heldGift();

		await remote.resendGift({ token: TOKEN, recipientEmail: 'right@example.com' }, issue);
		expect(giftRows()).toEqual([expect.objectContaining({ recipient_email: 'right@example.com' })]);

		rate.ok = false;
		await expect(
			remote.resendGift({ token: TOKEN, recipientEmail: 'again@example.com' }, issue)
		).rejects.toMatchObject({ status: 429 });
		expect(giftRows()).toEqual([expect.objectContaining({ recipient_email: 'right@example.com' })]);
	});

	it('answer an unknown token 404 and a bad address as an issue, changing nothing', async () => {
		heldGift();

		await expect(
			remote.resendGift({ token: 'wrong', recipientEmail: 'right@example.com' }, issue)
		).rejects.toMatchObject({ status: 404 });
		await expect(
			remote.resendGift({ token: TOKEN, recipientEmail: 'not-an-email' }, issue)
		).rejects.toBeDefined();
		expect(giftRows()).toEqual([expect.objectContaining({ recipient_email: 'typo@example.com' })]);
	});
});

describe("a member's own remotes", () => {
	it('refuse a caller who is not a member, and change nothing', async () => {
		session.memberId = null;

		await expect(remote.getMyGiftLink()).rejects.toBeDefined();
		await expect(remote.listMyGifts()).rejects.toBeDefined();
		await expect(remote.saveGiftLink({ monthlyCents: 2500 }, issue)).rejects.toBeDefined();
		await expect(remote.setGiftAmount({ monthlyCents: 2500 }, issue)).rejects.toBeDefined();
		await expect(remote.revokeGiftLink({}, issue)).rejects.toBeDefined();

		expect(sqlite.prepare('select * from membership_gift_link').all()).toEqual([]);
	});

	it('create, change and turn off the link of the caller only', async () => {
		const other = await createOrRotateLink('member-b', 1500);

		await remote.saveGiftLink({ monthlyCents: 2500 }, issue);
		const mine = (await remote.getMyGiftLink()).link;
		expect(mine).toMatchObject({ monthlyCents: 2500, active: true });
		expect(mine.token).not.toBe(other.token);

		await remote.setGiftAmount({ monthlyCents: 5000 }, issue);
		expect((await remote.getMyGiftLink()).link.monthlyCents).toBe(5000);

		await remote.revokeGiftLink({}, issue);
		expect((await remote.getMyGiftLink()).link.active).toBe(false);

		session.memberId = 'member-b';
		expect((await remote.getMyGiftLink()).link).toMatchObject({
			token: other.token,
			monthlyCents: 1500,
			active: true
		});
	});

	it('refuses an amount that is not whole units, as a field error', async () => {
		await expect(remote.saveGiftLink({ monthlyCents: 1250 }, issue)).rejects.toBeDefined();
		expect(sqlite.prepare('select * from membership_gift_link').all()).toEqual([]);
	});

	it('refuses a new amount when there is no link', async () => {
		await expect(remote.setGiftAmount({ monthlyCents: 2500 }, issue)).rejects.toMatchObject({
			status: 404
		});
	});

	it('lists only their own paid gifts, with no gifter email', async () => {
		paidGift('g-mine', 'member-a');
		paidGift('g-refunded', 'member-a', 'refunded');
		paidGift('g-pending', 'member-a', 'pending');
		paidGift('g-theirs', 'member-b');

		const gifts = await remote.listMyGifts();

		expect(gifts.map((g: { id: string }) => g.id).sort()).toEqual(['g-mine', 'g-refunded']);
		expect(gifts.find((g: { id: string }) => g.id === 'g-mine')).toMatchObject({
			gifterName: 'Gifter g-mine',
			amountCents: 7500,
			monthsCovered: 3,
			refunded: false
		});
		expect(JSON.stringify(gifts)).not.toContain('private.example');
	});
});

describe('the staff remotes', () => {
	it('list only for finance.read, and say whether the caller may refund', async () => {
		paidGift('g-1', 'member-a');
		paidGift('g-pending', 'member-a', 'pending');

		await expect(remote.getStaffGifts({})).rejects.toMatchObject({ status: 403 });

		session.held = ['finance.read'];
		const read = await remote.getStaffGifts({});
		expect(read.rows.map((g: { id: string }) => g.id)).toEqual(['g-1']);
		expect(read.canRefund).toBe(false);

		session.held = ['finance.read', 'finance.refund'];
		expect((await remote.getStaffGifts({})).canRefund).toBe(true);
	});

	it('refuse a refund without finance.refund, and change nothing', async () => {
		paidGift('g-1', 'member-a');
		session.held = ['finance.read'];

		await expect(remote.refundGiftForm({ giftId: 'g-1' }, issue)).rejects.toMatchObject({
			status: 403
		});
		expect(giftRows()).toMatchObject([{ status: 'paid' }]);
	});

	it('answer a gift that was never paid with a 409, and an unknown one with a 404', async () => {
		paidGift('g-pending', 'member-a', 'pending');
		session.held = ['finance.refund'];

		await expect(remote.refundGiftForm({ giftId: 'g-pending' }, issue)).rejects.toMatchObject({
			status: 409
		});
		await expect(remote.refundGiftForm({ giftId: 'nope' }, issue)).rejects.toMatchObject({
			status: 404
		});
	});
});

describe("a member's gift credit", () => {
	it('is read for the caller only, and refuses a caller who is not a member', async () => {
		session.memberId = null;
		await expect(remote.getMyGiftCredit()).rejects.toMatchObject({ status: 401 });

		session.memberId = 'member-a';
		expect(await remote.getMyGiftCredit()).toBeNull();
	});
});
