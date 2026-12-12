import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * Membership gifts (#3464) against a real SQLite, the real ledger and the fake
 * gateway. The webhook route does not dedupe by event id, so the point of this
 * file is that every redelivery and every partial retry writes nothing twice.
 */

const { sqlite, testDb } = await vi.hoisted(async () => {
	const { migratedSqlite } = await import('#lib/server/testing/migrated-sqlite.js');
	return migratedSqlite();
});

vi.mock('#lib/server/db/index.js', () => ({ db: testDb }));
vi.mock('$app/env/private', async () => (await import('#lib/testing/env-mock.js')).envMock({}));

const captureException = vi.fn();
vi.mock('#lib/server/sentry.js', () => ({
	captureException: (...a: unknown[]) => captureException(...a)
}));

// The product config lives in KV; one $5 unit is all the service reads of it.
vi.mock('./product-config-service', () => ({
	getProductConfig: async () => ({ unitAmountCents: 500 }),
	getStripeProductId: async () => 'prod_contribution'
}));

// The member rate is $15 an hour; the service reads it through the booking terms.
vi.mock('#lib/server/reservation/config.js', () => ({
	getBookingTerms: async () => ({ hourlyRateCents: 1500 })
}));

const recordAuditEntry = vi.fn(async () => undefined);
vi.mock('#lib/server/audit/audit-service.js', () => ({
	recordAuditEntry: (...a: unknown[]) => (recordAuditEntry as (...x: unknown[]) => unknown)(...a),
	memberSubject: async (id: string) => ({ type: 'user', id, label: null })
}));

const emit = vi.fn(async () => undefined);
vi.mock('#lib/server/event-bus/event-bus.js', () => ({
	domainEvents: { emit: (...a: unknown[]) => (emit as (...x: unknown[]) => unknown)(...a) }
}));

const recordEntriesSpy = vi.fn();
vi.mock('./financial-entry-service', async (importOriginal) => {
	const actual = await importOriginal<typeof import('./financial-entry-service')>();
	return {
		...actual,
		recordEntries: (...a: Parameters<typeof actual.recordEntries>) => {
			recordEntriesSpy(...a);
			return actual.recordEntries(...a);
		}
	};
});

const checkoutSpy = vi.fn();
vi.mock('./payment-service', async (importOriginal) => {
	const actual = await importOriginal<typeof import('./payment-service')>();
	return {
		...actual,
		checkout: (...a: Parameters<typeof actual.checkout>) => {
			checkoutSpy(...a);
			return actual.checkout(...a);
		}
	};
});

// Only the account lookups are watched: startEmailGift may not call either.
const accountLookups = vi.fn();
vi.mock('#lib/server/user/email-accounts.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('#lib/server/user/email-accounts.js')>();
	return {
		verifiedAccountIdForEmail: (...a: Parameters<typeof actual.verifiedAccountIdForEmail>) => {
			accountLookups('verified', ...a);
			return actual.verifiedAccountIdForEmail(...a);
		},
		hasAccountForEmail: (...a: Parameters<typeof actual.hasAccountForEmail>) => {
			accountLookups('has', ...a);
			return actual.hasAccountForEmail(...a);
		}
	};
});

const { initStripe, stripe } = await import('#lib/server/stripe.js');
const { createFakeGateway, resetFakeGateway, completeFakeCheckout } =
	await import('#lib/server/finance/gateway/fake-gateway.js');
const { calculateProcessingFee } = await import('#lib/finance/fees.js');
const {
	startEmailGift,
	attachHeldGift,
	defaultMonthlyCents,
	claimHeldGifts,
	sweepHeldGifts,
	getGiftForResend,
	resendGift,
	fulfillMembershipGift,
	listGiftsForRecipient,
	listGiftsForStaff,
	getGiftCredit,
	refundGift,
	hourGiftTerms,
	addMonths,
	MembershipGiftError
} = await import('./membership-gift-service');
const { handleCheckoutEntries } = await import('./checkout-entries-listener');
const { spendHours, getBalance, grantGiftHours } = await import('./credit-service');

const NOW = new Date('2026-12-08T12:00:00Z');
// A subscription starts at midnight, so a retried call carries the same cancel_at all day.
const TODAY = new Date('2026-12-08T00:00:00Z');

function member(id: string, extra: { stripeId?: string; sustaining?: boolean } = {}) {
	sqlite
		.prepare('insert into user (id, name, email, stripe_id, subscription) values (?, ?, ?, ?, ?)')
		.run(
			id,
			`Member ${id}`,
			`${id}@example.com`,
			extra.stripeId ?? null,
			extra.sustaining
				? JSON.stringify({
						startedAt: NOW.toISOString(),
						stripeSubscriptionId: 'sub_own',
						hoursPerReset: 10,
						creditsResetAt: NOW.toISOString(),
						coveringFees: false,
						cancelAtPeriodEnd: false
					})
				: null
		);
}

const emitted = () => emit.mock.calls.map((c) => (c as unknown as [string])[0]);

const urls = { successUrl: 'https://x.test/gift/thanks', cancelUrl: 'https://x.test/gift' };

/**
 * A gift from the link era: a pending row that already names its recipient
 * and the monthly amount its link carried. The link is gone; the rows remain.
 */
async function gift(recipientId: string, amountCents = 6000, monthlyCents = 1000) {
	const started = await startEmailGift({
		recipientEmail: `${recipientId}@example.com`,
		gifterName: 'Pat Parent',
		gifterEmail: 'pat@example.com',
		kind: 'membership' as const,
		amountCents,
		...urls
	});
	sqlite
		.prepare(
			'update membership_gift set recipient_user_id = ?, monthly_cents = ?, months_covered = ? where id = ?'
		)
		.run(recipientId, monthlyCents, Math.floor(amountCents / monthlyCents), started.giftId);
	const sessionId = started.checkoutUrl.split('/').pop() as string;
	return { ...started, session: completeFakeCheckout(sessionId) };
}

const ledger = (giftId: string) =>
	sqlite
		.prepare(
			`select amount_cents, kind, category, settlement, subject_type, stripe_payment_record_id, user_id
			   from financial_entry where subject_id = ? order by amount_cents desc`
		)
		.all(giftId) as Record<string, unknown>[];

const row = (giftId: string) =>
	sqlite.prepare('select * from membership_gift where id = ?').get(giftId) as Record<
		string,
		unknown
	>;

const customerFor = (userId: string) =>
	(sqlite.prepare('select stripe_id from user where id = ?').get(userId) as { stripe_id: string })
		.stripe_id;

beforeEach(() => {
	for (const table of [
		'financial_entry',
		'audit_log',
		'membership_gift_reminder',
		'membership_gift',
		'credit_transaction',
		'user'
	])
		sqlite.exec(`delete from ${table}`);
	resetFakeGateway();
	initStripe(createFakeGateway());
	vi.clearAllMocks();
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
});

describe('what a gift is measured in', () => {
	it('is the sliding scale minimum, or the current contribution', async () => {
		member('new');
		member('sus', { sustaining: true });
		expect(await defaultMonthlyCents('new')).toBe(500);
		expect(await defaultMonthlyCents('sus')).toBe(2500);
	});
});

describe('fulfilling a paid gift', () => {
	it('credits the balance, books the gift once and tells the recipient, however often it is delivered', async () => {
		member('rec', { sustaining: true });
		const { giftId, session } = await gift('rec', 6000);

		await fulfillMembershipGift(session);
		await fulfillMembershipGift(session);

		const customer = await stripe.customers.retrieve(customerFor('rec'));
		expect('balance' in customer && customer.balance).toBe(-6000);
		expect(row(giftId)).toMatchObject({ status: 'paid' });
		expect(row(giftId).balance_transaction_id).toBeTruthy();
		expect(emitted()).toEqual(['membership.gift_paid', 'membership.gift_received']);
		expect(emit).toHaveBeenCalledWith(
			'membership.gift_received',
			expect.objectContaining({
				gifterName: 'Pat Parent',
				recipientUserId: 'rec',
				amountCents: 6000,
				monthsCovered: 6,
				startsMembership: false
			})
		);
		expect(await listGiftsForRecipient('rec')).toHaveLength(1);
	});

	it('books the full charge as membership revenue and the card fee as spend, keyed on the gift', async () => {
		member('rec', { sustaining: true });
		const { giftId, session } = await gift('rec', 6000);
		await fulfillMembershipGift(session);
		await fulfillMembershipGift(session);

		const rows = ledger(giftId);
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({
			amount_cents: 6000,
			kind: 'earned',
			category: 'membership',
			settlement: 'stripe',
			subject_type: 'membership',
			stripe_payment_record_id: session.payment_intent,
			user_id: 'rec'
		});
		expect(rows[1]).toMatchObject({
			amount_cents: -calculateProcessingFee(6000),
			kind: 'spent',
			category: 'card_fees'
		});
	});

	it('is not booked a second time by the generic checkout ledger listener', async () => {
		member('rec', { sustaining: true });
		const { giftId, session } = await gift('rec');
		await fulfillMembershipGift(session);
		await handleCheckoutEntries(session);

		expect(ledger(giftId)).toHaveLength(2);
		expect(sqlite.prepare('select count(*) as n from financial_entry').get()).toEqual({ n: 2 });
	});

	it('gives a recipient with no Stripe customer one linked to their user id', async () => {
		member('rec', { sustaining: true });
		const { session } = await gift('rec', 500, 500);
		await fulfillMembershipGift(session);

		const customer = await stripe.customers.retrieve(customerFor('rec'));
		expect(customer).toMatchObject({ email: 'rec@example.com', metadata: { userId: 'rec' } });
	});

	it('starts a subscription for a recipient who is not sustaining, ending where the gift runs out', async () => {
		member('rec');
		const { giftId, session } = await gift('rec', 6500);
		await fulfillMembershipGift(session);
		await fulfillMembershipGift(session);

		const subscriptionId = row(giftId).subscription_id as string;
		expect(subscriptionId).toBeTruthy();
		const subscription = await stripe.subscriptions.retrieve(subscriptionId);
		expect(subscription).toMatchObject({
			collection_method: 'charge_automatically',
			cancel_at: Math.floor(addMonths(TODAY, 6).getTime() / 1000),
			metadata: { subscription_type: 'contribution', gift_id: giftId }
		});
		expect(subscription.items.data).toHaveLength(1);
		expect(subscription.items.data[0].quantity).toBe(2);
		expect(sqlite.prepare('select count(*) as n from membership_gift').get()).toEqual({ n: 1 });
		expect(emit).toHaveBeenCalledWith(
			'membership.gift_received',
			expect.objectContaining({ startsMembership: true, monthsCovered: 6 })
		);
	});

	it('creates no subscription for a sustaining recipient', async () => {
		member('rec', { sustaining: true });
		const { giftId, session } = await gift('rec');
		await fulfillMembershipGift(session);

		expect(row(giftId).subscription_id).toBeNull();
	});

	it('completes the ledger on a retry after it failed, with no second credit or receipt', async () => {
		member('rec', { sustaining: true });
		const { giftId, session } = await gift('rec');

		recordEntriesSpy.mockImplementationOnce(() => {
			throw new Error('d1 unavailable');
		});
		await expect(fulfillMembershipGift(session)).rejects.toThrow('d1 unavailable');
		expect(ledger(giftId)).toEqual([]);
		expect(row(giftId)).toMatchObject({ status: 'held', balance_transaction_id: null });

		await fulfillMembershipGift(session);
		await fulfillMembershipGift(session);
		expect(ledger(giftId)).toHaveLength(2);
		const customer = await stripe.customers.retrieve(customerFor('rec'));
		expect('balance' in customer && customer.balance).toBe(-6000);
		expect(emitted()).toEqual(['membership.gift_paid', 'membership.gift_received']);
	});

	it('finishes the attach on a retry after the credit failed, with the ledger and receipt written once', async () => {
		member('rec', { sustaining: true });
		const { giftId, session } = await gift('rec');

		const fail = vi
			.spyOn(stripe.customers, 'createBalanceTransaction')
			.mockRejectedValueOnce(new Error('stripe down'));
		await expect(fulfillMembershipGift(session)).rejects.toThrow('stripe down');
		fail.mockRestore();
		expect(row(giftId)).toMatchObject({ status: 'held', recipient_user_id: 'rec' });
		expect(emitted()).toEqual(['membership.gift_paid']);

		await fulfillMembershipGift(session);
		await fulfillMembershipGift(session);
		expect(row(giftId).status).toBe('paid');
		expect(ledger(giftId)).toHaveLength(2);
		expect(emitted()).toEqual(['membership.gift_paid', 'membership.gift_received']);
	});

	it('does not credit twice when the stored credit id was lost after Stripe took it', async () => {
		member('rec', { sustaining: true });
		const { giftId, session } = await gift('rec');
		await fulfillMembershipGift(session);
		sqlite
			.prepare('update membership_gift set balance_transaction_id = null where id = ?')
			.run(giftId);
		await fulfillMembershipGift(session);

		const customer = await stripe.customers.retrieve(customerFor('rec'));
		expect('balance' in customer && customer.balance).toBe(-6000);
	});

	it('ignores sessions that are not gifts, are unpaid, or have no gift on record', async () => {
		member('rec', { sustaining: true });
		const { giftId, session } = await gift('rec');

		await fulfillMembershipGift({ ...session, metadata: { type: 'ticket' } });
		await fulfillMembershipGift({ ...session, payment_status: 'unpaid' });
		expect(row(giftId).status).toBe('pending');

		await fulfillMembershipGift({ ...session, id: 'cs_unknown' });
		expect(captureException).toHaveBeenCalledOnce();
		expect(emit).not.toHaveBeenCalled();
	});
});

/** A paid gift to `rec`, delivered once. */
async function paidGift(recipient = 'rec', amountCents = 6000, sustaining = true) {
	member(recipient, { sustaining });
	const made = await gift(recipient, amountCents);
	await fulfillMembershipGift(made.session);
	return made;
}

const balanceOf = async (userId: string) => {
	const customer = await stripe.customers.retrieve(customerFor(userId));
	return 'balance' in customer ? customer.balance : null;
};

describe('refunding a gift', () => {
	it('refunds the charge once and takes back the credit once, however often it is run', async () => {
		const { giftId } = await paidGift();
		const refunds = vi.spyOn(stripe.refunds, 'create');
		const credits = vi.spyOn(stripe.customers, 'createBalanceTransaction');

		await refundGift(giftId);
		await refundGift(giftId);

		expect(refunds).toHaveBeenCalledOnce();
		expect(credits).toHaveBeenCalledOnce();
		expect(credits).toHaveBeenCalledWith(
			customerFor('rec'),
			expect.objectContaining({ amount: 6000 }),
			expect.objectContaining({ idempotencyKey: `gift-refund-credit:${giftId}` })
		);
		expect(await balanceOf('rec')).toBe(0);
		expect(row(giftId)).toMatchObject({ status: 'refunded' });
		expect(row(giftId).refunded_at).toBeTruthy();
		expect(recordAuditEntry).toHaveBeenCalledOnce();
		expect(recordAuditEntry).toHaveBeenCalledWith(
			expect.objectContaining({
				action: 'membership_gift.refunded',
				details: {
					giftId,
					gifterName: 'Pat Parent',
					amountCents: 6000,
					kind: 'membership',
					hours: null
				}
			})
		);
	});

	it('reverses every ledger row exactly once, so the gift nets to nothing', async () => {
		const { giftId } = await paidGift();

		await refundGift(giftId);
		await refundGift(giftId);

		const rows = ledger(giftId);
		expect(rows).toHaveLength(4);
		expect(rows.reduce((sum, r) => sum + (r.amount_cents as number), 0)).toBe(0);
	});

	it('takes back only what is unspent when an invoice has already drawn on the credit', async () => {
		const { giftId } = await paidGift();
		// An invoice for $20 paid from the balance.
		await stripe.customers.createBalanceTransaction(customerFor('rec'), {
			amount: 2000,
			currency: 'usd'
		});

		await refundGift(giftId);

		expect(await balanceOf('rec')).toBe(0);
	});

	it('does not refund the charge again when a failed run had already refunded it', async () => {
		const { giftId, session } = await paidGift();
		await stripe.refunds.create({ payment_intent: session.payment_intent as string });
		const refunds = vi.spyOn(stripe.refunds, 'create');

		await refundGift(giftId);

		expect(refunds).not.toHaveBeenCalled();
		expect(row(giftId)).toMatchObject({ status: 'refunded' });
		expect(await balanceOf('rec')).toBe(0);
	});

	it('ends the subscription the gift started, and leaves a member own subscription alone', async () => {
		const { giftId } = await paidGift('new', 3000, false);
		const subscriptionId = row(giftId).subscription_id as string;
		expect(subscriptionId).toBeTruthy();

		await refundGift(giftId);

		expect((await stripe.subscriptions.retrieve(subscriptionId)).status).toBe('canceled');
		const cancel = vi.spyOn(stripe.subscriptions, 'cancel');
		const own = await paidGift('sus');
		await refundGift(own.giftId);
		expect(cancel).not.toHaveBeenCalled();
	});

	it('refuses a gift nobody paid for, and one that does not exist', async () => {
		member('rec');
		const { giftId } = await gift('rec');

		await expect(refundGift(giftId)).rejects.toMatchObject({ httpStatus: 409 });
		await expect(refundGift('nope')).rejects.toMatchObject({ httpStatus: 404 });
		expect(row(giftId).status).toBe('pending');
		expect(recordAuditEntry).not.toHaveBeenCalled();
	});
});

describe('the credit a member has left', () => {
	it('is the balance, and runs out the months it covers after the next invoice', async () => {
		await paidGift('rec', 6000);

		// $25 a month: two invoices fit in $60, the first one due at the period end.
		expect(await getGiftCredit('rec')).toEqual({
			creditCents: 6000,
			coversUntil: '2027-02-08T12:00:00.000Z'
		});
	});

	it('is null for a member with no Stripe customer', async () => {
		member('plain');

		expect(await getGiftCredit('plain')).toBeNull();
	});
});

describe('the staff list', () => {
	it('shows paid and refunded gifts, not abandoned checkouts, with the balance left per gift', async () => {
		const a = await paidGift('rec', 6000);
		member('other');
		await gift('other');
		await refundGift(a.giftId);
		const b = await paidGift('rec2', 3000);

		const { rows, pagination } = await listGiftsForStaff({});

		expect(pagination.total).toBe(2);
		expect(rows.find((r) => r.id === a.giftId)).toMatchObject({
			status: 'refunded',
			balanceLeftCents: null,
			gifterName: 'Pat Parent',
			recipientName: 'Member rec'
		});
		expect(rows.find((r) => r.id === b.giftId)).toMatchObject({
			status: 'paid',
			balanceLeftCents: 3000
		});
	});
});

describe('addMonths', () => {
	it('clamps to the last day of a shorter month', () => {
		expect(addMonths(new Date('2027-01-31T10:00:00Z'), 1).toISOString()).toBe(
			'2027-02-28T10:00:00.000Z'
		);
		expect(addMonths(new Date('2026-12-08T12:00:00Z'), 6).toISOString()).toBe(
			'2027-06-08T12:00:00.000Z'
		);
	});
});

// ---------------------------------------------------------------------------
// Gifts addressed by email (#3514)
// ---------------------------------------------------------------------------

function verifiedMember(id: string, extra: { sustaining?: boolean } = {}) {
	member(id, extra);
	sqlite.prepare('update user set email_verified = 1 where id = ?').run(id);
}

const emailInput = (recipientEmail: string, amountCents = 6000) => ({
	recipientEmail,
	gifterName: 'Pat Parent',
	gifterEmail: 'pat@example.com',
	kind: 'membership' as const,
	amountCents,
	...urls
});

async function emailGift(recipientEmail: string, amountCents = 6000) {
	const started = await startEmailGift(emailInput(recipientEmail, amountCents));
	const sessionId = started.checkoutUrl.split('/').pop() as string;
	return { ...started, session: completeFakeCheckout(sessionId) };
}

const reminders = (giftId: string) =>
	sqlite
		.prepare('select kind from membership_gift_reminder where gift_id = ? order by kind')
		.all(giftId)
		.map((r) => (r as { kind: string }).kind);

describe('starting a gift by email', () => {
	it('answers a member address and a stranger address the same, and reads no user', async () => {
		verifiedMember('rec');
		const spy = vi.spyOn(sqlite, 'prepare');

		const forMember = await startEmailGift(emailInput('rec@example.com'));
		const forStranger = await startEmailGift(emailInput('nobody@example.org'));

		const statements = spy.mock.calls.map(([sql]) => String(sql));
		spy.mockRestore();
		expect(statements.length).toBeGreaterThan(0);
		expect(statements.filter((q) => /\buser\b/i.test(q))).toEqual([]);
		expect(accountLookups).not.toHaveBeenCalled();

		const [memberCall, strangerCall] = checkoutSpy.mock.calls.map(([args]) => args);
		const shape = (args: typeof memberCall) => ({
			...args,
			metadata: {
				...args.metadata,
				gift_id: '*',
				recipient_email: '*',
				resend_token: '*'
			}
		});
		expect(shape(memberCall)).toEqual(shape(strangerCall));
		expect(JSON.stringify(memberCall)).not.toContain('Member rec');
		expect(memberCall.lineItems[0].price_data.product_data.name).toBe('Membership gift');
		expect(Object.keys(forMember).toSorted()).toEqual(Object.keys(forStranger).toSorted());
		expect(row(forMember.giftId)).toMatchObject({ status: 'pending', recipient_user_id: null });
		expect(row(forStranger.giftId)).toMatchObject({
			recipient_email: 'nobody@example.org',
			monthly_cents: 500,
			months_covered: 12
		});
	});

	it('keeps only the hash of the resend token, and the token is in the session for the receipt', async () => {
		const { giftId, session } = await emailGift('Ada@Example.com');

		const token = session.metadata?.resend_token as string;
		expect(token).toBeTruthy();
		expect(row(giftId).resend_token_hash).toMatch(/^[0-9a-f]{64}$/);
		expect(row(giftId).resend_token_hash).not.toBe(token);
		expect(row(giftId).recipient_email).toBe('ada@example.com');
	});

	it('refuses a part-dollar amount, one under a unit, and one over the cap', async () => {
		for (const amountCents of [550, 400, 100_100]) {
			await expect(startEmailGift(emailInput('a@example.com', amountCents))).rejects.toBeInstanceOf(
				MembershipGiftError
			);
		}
		expect(sqlite.prepare('select count(*) as n from membership_gift').get()).toEqual({ n: 0 });
	});
});

describe('fulfilling a gift by email', () => {
	it('holds a gift for an address with no account, booking it once and inviting once', async () => {
		const { giftId, session } = await emailGift('new@example.com');

		await fulfillMembershipGift(session);
		await fulfillMembershipGift(session);

		expect(row(giftId)).toMatchObject({ status: 'held', recipient_user_id: null });
		expect(ledger(giftId)).toHaveLength(2);
		expect(ledger(giftId).every((e) => e.user_id === null)).toBe(true);
		expect(emitted()).toEqual(['membership.gift_paid', 'membership.gift_held']);
		expect(emit).toHaveBeenCalledWith(
			'membership.gift_paid',
			expect.objectContaining({
				recipientEmail: 'new@example.com',
				resendToken: session.metadata?.resend_token
			})
		);
		expect(await listGiftsForRecipient('rec')).toEqual([]);
	});

	it('holds a gift for an unverified account instead of attaching it', async () => {
		member('rec');
		const { giftId, session } = await emailGift('rec@example.com');
		await fulfillMembershipGift(session);

		expect(row(giftId)).toMatchObject({ status: 'held', recipient_user_id: null });
		expect(emitted()).toEqual(['membership.gift_paid', 'membership.gift_held']);
	});

	it('attaches a gift for a verified account at payment, measuring the months then', async () => {
		verifiedMember('rec', { sustaining: true });
		const { giftId, session } = await emailGift('REC@example.com', 6000);
		await fulfillMembershipGift(session);
		await fulfillMembershipGift(session);

		// The sustaining member gives 10 hours: two units a month, so 6000 covers 2 months.
		expect(row(giftId)).toMatchObject({
			status: 'paid',
			recipient_user_id: 'rec',
			monthly_cents: 2500,
			months_covered: 2
		});
		expect(await balanceOf('rec')).toBe(-6000);
		expect(emitted()).toEqual(['membership.gift_paid', 'membership.gift_received']);
		expect(ledger(giftId)[0]).toMatchObject({ user_id: 'rec' });
	});

	it('records no whole month when the gift is under what the member contributes', async () => {
		verifiedMember('rec', { sustaining: true });
		const { giftId, session } = await emailGift('rec@example.com', 500);
		await fulfillMembershipGift(session);

		expect(row(giftId)).toMatchObject({ status: 'paid', months_covered: 0, subscription_id: null });
		expect(await balanceOf('rec')).toBe(-500);
		expect(emit).toHaveBeenCalledWith(
			'membership.gift_received',
			expect.objectContaining({ monthsCovered: 0, startsMembership: false })
		);
	});

	it('leaves a gift from the link era alone when it is delivered again', async () => {
		const { giftId, session } = await (async () => {
			member('rec', { sustaining: true });
			return gift('rec');
		})();
		await fulfillMembershipGift(session);
		emit.mockClear();
		await fulfillMembershipGift(session);

		expect(row(giftId).status).toBe('paid');
		expect(emit).not.toHaveBeenCalled();
		expect(ledger(giftId)).toHaveLength(2);
	});
});

describe('claiming held gifts', () => {
	it('attaches a held gift when the address is verified, once however often it runs', async () => {
		const { giftId, session } = await emailGift('rec@example.com');
		await fulfillMembershipGift(session);
		verifiedMember('rec');
		emit.mockClear();

		expect(await claimHeldGifts('rec', 'Rec@Example.com')).toBe(1);
		expect(await claimHeldGifts('rec', 'rec@example.com')).toBe(0);

		expect(row(giftId)).toMatchObject({ status: 'paid', recipient_user_id: 'rec' });
		expect(await balanceOf('rec')).toBe(-6000);
		expect(emitted()).toEqual(['membership.gift_received']);
	});

	it('does not move a gift attached to one account when another verifies', async () => {
		verifiedMember('a');
		const { giftId, session } = await emailGift('a@example.com');
		await fulfillMembershipGift(session);
		verifiedMember('b');

		expect(await claimHeldGifts('b', 'a@example.com')).toBe(0);
		expect(await attachHeldGift(giftId, 'b')).toBe(false);
		expect(row(giftId).recipient_user_id).toBe('a');
	});

	it('ignores a gift for another address', async () => {
		const { giftId, session } = await emailGift('someone@example.com');
		await fulfillMembershipGift(session);
		verifiedMember('rec');

		expect(await claimHeldGifts('rec', 'rec@example.com')).toBe(0);
		expect(row(giftId).status).toBe('held');
	});

	it('does not claim a pending, paid or refunded gift', async () => {
		verifiedMember('rec');
		const pending = await emailGift('rec@example.com');
		expect(await claimHeldGifts('rec', 'rec@example.com')).toBe(0);
		expect(row(pending.giftId).status).toBe('pending');
	});
});

describe('the sweep of held gifts', () => {
	const DAY = 86_400_000;

	async function heldGift(email = 'new@example.com') {
		const made = await emailGift(email);
		await fulfillMembershipGift(made.session);
		return made.giftId;
	}

	it('reminds at 7 and at 30 days, once each, and not before', async () => {
		const giftId = await heldGift();
		emit.mockClear();

		await sweepHeldGifts(new Date(NOW.getTime() + 6 * DAY));
		expect(reminders(giftId)).toEqual([]);

		expect(await sweepHeldGifts(new Date(NOW.getTime() + 7 * DAY))).toEqual({
			attached: 0,
			reminded: 1
		});
		await sweepHeldGifts(new Date(NOW.getTime() + 8 * DAY));
		expect(reminders(giftId)).toEqual(['day_7']);

		await sweepHeldGifts(new Date(NOW.getTime() + 30 * DAY));
		await sweepHeldGifts(new Date(NOW.getTime() + 31 * DAY));
		expect(reminders(giftId)).toEqual(['day_30', 'day_7']);
		expect(
			emit.mock.calls.map((c) => (c as unknown as [string, { kind: string }])[1].kind)
		).toEqual(['day_7', 'day_30']);
	});

	it('sends only the 30 day reminder to a gift first seen after 30 days', async () => {
		const giftId = await heldGift();
		await sweepHeldGifts(new Date(NOW.getTime() + 45 * DAY));
		expect(reminders(giftId)).toEqual(['day_30']);
	});

	it('gives the reminder back when it could not be sent, so the next run sends it', async () => {
		const giftId = await heldGift();
		emit.mockRejectedValueOnce(new Error('mail down'));

		await sweepHeldGifts(new Date(NOW.getTime() + 8 * DAY));
		expect(reminders(giftId)).toEqual([]);
		await sweepHeldGifts(new Date(NOW.getTime() + 9 * DAY));
		expect(reminders(giftId)).toEqual(['day_7']);
	});

	it('never refunds or touches a held gift however old, and leaves paid and refunded rows alone', async () => {
		const held = await heldGift();
		const paid = await paidGift('rec2', 3000);
		const refunded = await paidGift('rec3', 3000);
		await refundGift(refunded.giftId);
		const before = [paid.giftId, refunded.giftId].map(row);
		emit.mockClear();

		await sweepHeldGifts(new Date(NOW.getTime() + 400 * DAY));

		expect(row(held).status).toBe('held');
		expect([paid.giftId, refunded.giftId].map(row)).toEqual(before);
		expect(emitted().every((e) => e === 'membership.gift_reminder')).toBe(true);
	});

	it('attaches a gift whose address was verified without the claim running', async () => {
		const giftId = await heldGift('rec@example.com');
		verifiedMember('rec');

		expect(await sweepHeldGifts(NOW)).toEqual({ attached: 1, reminded: 0 });
		expect(row(giftId)).toMatchObject({ status: 'paid', recipient_user_id: 'rec' });
	});

	it('resumes an attach that failed part-way instead of waiting', async () => {
		verifiedMember('rec', { sustaining: true });
		const { giftId, session } = await emailGift('rec@example.com');
		const fail = vi
			.spyOn(stripe.customers, 'createBalanceTransaction')
			.mockRejectedValueOnce(new Error('stripe down'));
		await expect(fulfillMembershipGift(session)).rejects.toThrow('stripe down');
		fail.mockRestore();
		expect(row(giftId)).toMatchObject({ status: 'held', recipient_user_id: 'rec' });

		expect(await sweepHeldGifts(NOW)).toEqual({ attached: 1, reminded: 0 });
		expect(row(giftId).status).toBe('paid');
		expect(await balanceOf('rec')).toBe(-6000);
	});

	it('keeps going when one gift fails', async () => {
		const first = await heldGift('one@example.com');
		const second = await heldGift('two@example.com');
		emit.mockRejectedValueOnce(new Error('mail down'));

		const result = await sweepHeldGifts(new Date(NOW.getTime() + 8 * DAY));

		expect(result.reminded).toBe(1);
		expect(captureException).toHaveBeenCalled();
		expect([first, second].flatMap(reminders)).toHaveLength(1);
	});
});

describe('the gifter resend link', () => {
	it('finds the gift by the token in the receipt, once it is paid, and by nothing else', async () => {
		const { giftId, session } = await emailGift('typo@example.com');
		const token = session.metadata?.resend_token as string;

		expect(await getGiftForResend(token)).toBeNull();
		await fulfillMembershipGift(session);
		expect(await getGiftForResend(token)).toMatchObject({
			id: giftId,
			recipientEmail: 'typo@example.com'
		});
		expect(await getGiftForResend('not-a-token')).toBeNull();
	});

	it('corrects the address, invites the new one and restarts the reminders', async () => {
		const { giftId, session } = await emailGift('typo@example.com');
		await fulfillMembershipGift(session);
		await sweepHeldGifts(new Date(NOW.getTime() + 8 * 86_400_000));
		emit.mockClear();
		vi.setSystemTime(new Date(NOW.getTime() + 9 * 86_400_000));

		await resendGift(session.metadata?.resend_token as string, ' Right@Example.com ');

		expect(row(giftId).recipient_email).toBe('right@example.com');
		expect(emit).toHaveBeenCalledWith(
			'membership.gift_held',
			expect.objectContaining({ giftId, recipientEmail: 'right@example.com' })
		);
		// The invitation just went out, so the 7 day reminder is not owed again.
		expect(reminders(giftId)).toEqual(['day_7']);
	});

	it('answers the same, and changes nothing, once the gift is claimed', async () => {
		verifiedMember('rec');
		const { giftId, session } = await emailGift('rec@example.com');
		await fulfillMembershipGift(session);
		emit.mockClear();

		await expect(
			resendGift(session.metadata?.resend_token as string, 'other@example.com')
		).resolves.toBeUndefined();

		expect(row(giftId)).toMatchObject({ recipient_email: 'rec@example.com', status: 'paid' });
		expect(emit).not.toHaveBeenCalled();
	});

	it('hands a verified account at the new address to the sweep, with no invitation', async () => {
		const { giftId, session } = await emailGift('typo@example.com');
		await fulfillMembershipGift(session);
		verifiedMember('rec');
		emit.mockClear();

		await resendGift(session.metadata?.resend_token as string, 'rec@example.com');

		expect(emit).not.toHaveBeenCalled();
		expect(row(giftId)).toMatchObject({ status: 'held', recipient_email: 'rec@example.com' });
		await sweepHeldGifts(NOW);
		expect(row(giftId)).toMatchObject({ status: 'paid', recipient_user_id: 'rec' });
	});

	it('is a 404 for an unknown token', async () => {
		await expect(resendGift('nope', 'a@example.com')).rejects.toMatchObject({ httpStatus: 404 });
	});
});

describe('staff and held gifts', () => {
	it('lists a held gift with its address and no recipient account', async () => {
		const { giftId, session } = await emailGift('new@example.com');
		await fulfillMembershipGift(session);

		const { rows } = await listGiftsForStaff({});

		expect(rows.find((r) => r.id === giftId)).toMatchObject({
			status: 'held',
			recipientUserId: null,
			recipientName: null,
			recipientEmail: 'new@example.com',
			balanceLeftCents: null
		});
	});

	it('refunds a held gift: the charge once, the ledger reversed, no balance touched', async () => {
		const { giftId, session } = await emailGift('new@example.com');
		await fulfillMembershipGift(session);
		const balanceCalls = vi.spyOn(stripe.customers, 'createBalanceTransaction');
		const refunds = vi.spyOn(stripe.refunds, 'create');

		await refundGift(giftId);
		await refundGift(giftId);

		expect(refunds).toHaveBeenCalledTimes(1);
		expect(balanceCalls).not.toHaveBeenCalled();
		balanceCalls.mockRestore();
		refunds.mockRestore();
		expect(row(giftId)).toMatchObject({ status: 'refunded' });
		const net = (ledger(giftId) as { amount_cents: number }[]).reduce(
			(n, e) => n + e.amount_cents,
			0
		);
		expect(net).toBe(0);
		expect(recordAuditEntry).toHaveBeenCalledOnce();
		expect(recordAuditEntry).toHaveBeenCalledWith(
			expect.objectContaining({
				action: 'membership_gift.refunded',
				subject: { type: 'membership_gift', id: giftId, label: 'new@example.com' }
			})
		);
	});

	it('does not attach a gift that was refunded while held', async () => {
		const { giftId, session } = await emailGift('rec@example.com');
		await fulfillMembershipGift(session);
		await refundGift(giftId);
		verifiedMember('rec');

		expect(await claimHeldGifts('rec', 'rec@example.com')).toBe(0);
		expect(row(giftId).status).toBe('refunded');
	});
});

// ---------------------------------------------------------------------------
// Practice hours gifts (#3522)
// ---------------------------------------------------------------------------

describe('practice hours gifts', () => {
	const hoursInput = (recipientEmail: string, hours = 3) => ({
		recipientEmail,
		gifterName: 'Pat Parent',
		gifterEmail: 'pat@example.com',
		kind: 'hours' as const,
		hours,
		...urls
	});
	async function hoursGift(recipientEmail: string, hours = 3) {
		const started = await startEmailGift(hoursInput(recipientEmail, hours));
		const sessionId = started.checkoutUrl.split('/').pop() as string;
		return { ...started, session: completeFakeCheckout(sessionId) };
	}
	const hourRows = (userId: string) =>
		sqlite
			.prepare(
				`select amount, source, source_id, origin, expires_at from credit_transaction
				  where user_id = ? and credit_type = 'free_hours' order by id`
			)
			.all(userId) as Record<string, unknown>[];
	const spend = (userId: string, credits: number) =>
		spendHours(userId, credits, { source: 'reservation', sourceId: 'r1', description: 'x' });

	it('is priced at the member rate, one line item of that many hours', async () => {
		const { giftId } = await startEmailGift(hoursInput('a@example.com', 4));

		const [args] = checkoutSpy.mock.calls[0];
		expect(args.lineItems).toEqual([
			{
				price_data: {
					currency: 'usd',
					product_data: { name: 'Practice hours gift' },
					unit_amount: 1500
				},
				quantity: 4
			}
		]);
		expect(args.metadata.gift_kind).toBe('hours');
		expect(row(giftId)).toMatchObject({
			kind: 'hours',
			hours: 4,
			amount_cents: 6000,
			monthly_cents: 0,
			months_covered: 0
		});
		expect(await hourGiftTerms()).toEqual({ hourCents: 1500, maxHours: 66 });
	});

	it('refuses part hours, none, and more than the cap allows', async () => {
		for (const hours of [1.5, 0, -2, 67]) {
			await expect(startEmailGift(hoursInput('a@example.com', hours))).rejects.toBeInstanceOf(
				MembershipGiftError
			);
		}
		await startEmailGift(hoursInput('a@example.com', 66));
		expect(sqlite.prepare('select count(*) as n from membership_gift').get()).toEqual({ n: 1 });
	});

	it('holds a gift for a stranger and grants nothing until the address is claimed', async () => {
		const { giftId, session } = await hoursGift('rec@example.com');
		await fulfillMembershipGift(session);

		expect(row(giftId).status).toBe('held');
		expect(sqlite.prepare('select count(*) as n from credit_transaction').get()).toEqual({ n: 0 });
		expect(emit).toHaveBeenCalledWith(
			'membership.gift_held',
			expect.objectContaining({ giftKind: 'hours', hours: 3 })
		);
	});

	it('grants the hours to a verified account at payment, once however often it is delivered', async () => {
		verifiedMember('rec');
		const { giftId, session } = await hoursGift('rec@example.com', 3);
		await fulfillMembershipGift(session);
		await fulfillMembershipGift(session);

		expect(row(giftId)).toMatchObject({ status: 'paid', recipient_user_id: 'rec' });
		expect(hourRows('rec')).toEqual([
			{ amount: 6, source: 'gift', source_id: giftId, origin: 'gift', expires_at: null }
		]);
		expect(await getBalance('rec', 'free_hours')).toBe(6);
		expect(emitted().filter((e) => e === 'membership.gift_received')).toHaveLength(1);
	});

	it('uses no Stripe balance or subscription, and books the payment as gift income', async () => {
		verifiedMember('rec');
		const balance = vi.spyOn(stripe.customers, 'createBalanceTransaction');
		const { giftId, session } = await hoursGift('rec@example.com', 3);
		await fulfillMembershipGift(session);

		expect(balance).not.toHaveBeenCalled();
		balance.mockRestore();
		expect(row(giftId)).toMatchObject({ balance_transaction_id: null, subscription_id: null });
		expect(ledger(giftId)).toEqual([
			expect.objectContaining({ amount_cents: 4500, kind: 'earned', category: 'gift' }),
			expect.objectContaining({
				amount_cents: -calculateProcessingFee(4500),
				category: 'card_fees'
			})
		]);
	});

	it('grants a held gift when the address is claimed, and the sweep then does nothing', async () => {
		const { giftId, session } = await hoursGift('rec@example.com', 2);
		await fulfillMembershipGift(session);
		verifiedMember('rec');

		expect(await claimHeldGifts('rec', 'rec@example.com')).toBe(1);
		expect(await sweepHeldGifts(NOW)).toEqual({ attached: 0, reminded: 0 });

		expect(hourRows('rec')).toHaveLength(1);
		expect(await getBalance('rec', 'free_hours')).toBe(4);
		expect(row(giftId).status).toBe('paid');
	});

	it('grants once when an earlier attempt wrote the grant and died before the flip', async () => {
		verifiedMember('rec');
		const { giftId, session } = await hoursGift('rec@example.com', 1);
		await grantGiftHours('rec', giftId, 2, 'Gift from Pat Parent');

		await fulfillMembershipGift(session);

		expect(row(giftId).status).toBe('paid');
		expect(hourRows('rec')).toHaveLength(1);
		expect(await getBalance('rec', 'free_hours')).toBe(2);
	});

	it('refunds an unspent gift: the hours come off, the charge is refunded, the ledger nets to nothing', async () => {
		verifiedMember('rec');
		const { giftId, session } = await hoursGift('rec@example.com', 3);
		await fulfillMembershipGift(session);
		const refunds = vi.spyOn(stripe.refunds, 'create');

		await refundGift(giftId);
		await refundGift(giftId);

		expect(refunds).toHaveBeenCalledTimes(1);
		refunds.mockRestore();
		expect(row(giftId).status).toBe('refunded');
		expect(await getBalance('rec', 'free_hours')).toBe(0);
		expect(hourRows('rec').map((r) => r.amount)).toEqual([6, -6]);
		const net = (ledger(giftId) as { amount_cents: number }[]).reduce(
			(n, e) => n + e.amount_cents,
			0
		);
		expect(net).toBe(0);
		expect(recordAuditEntry).toHaveBeenCalledWith(
			expect.objectContaining({ details: expect.objectContaining({ kind: 'hours', hours: 3 }) })
		);
	});

	it('refuses a refund once any hour is spent, moving no money', async () => {
		verifiedMember('rec');
		const { giftId, session } = await hoursGift('rec@example.com', 3);
		await fulfillMembershipGift(session);
		await spend('rec', 1);
		const refunds = vi.spyOn(stripe.refunds, 'create');

		await expect(refundGift(giftId)).rejects.toMatchObject({ httpStatus: 409 });

		expect(refunds).not.toHaveBeenCalled();
		refunds.mockRestore();
		expect(row(giftId).status).toBe('paid');
		expect(await getBalance('rec', 'free_hours')).toBe(5);
		expect(recordAuditEntry).not.toHaveBeenCalled();
	});

	it('refunds a held hours gift with no hours to take back', async () => {
		const { giftId, session } = await hoursGift('new@example.com');
		await fulfillMembershipGift(session);
		const refunds = vi.spyOn(stripe.refunds, 'create');

		await refundGift(giftId);

		expect(refunds).toHaveBeenCalledTimes(1);
		refunds.mockRestore();
		expect(row(giftId).status).toBe('refunded');
		expect(sqlite.prepare('select count(*) as n from credit_transaction').get()).toEqual({ n: 0 });
	});

	it('takes the hours back when a refund lands while the attach is granting them', async () => {
		verifiedMember('rec');
		const { giftId, session } = await hoursGift('rec@example.com', 3);
		// Held, as when an attach is under way; the refund lands the moment the grant is written.
		sqlite.prepare("update membership_gift set status = 'held' where id = ?").run(giftId);
		sqlite.exec(`create trigger refund_during_grant after insert on credit_transaction
			when new.source = 'gift'
			begin update membership_gift set status = 'refunded' where id = new.source_id; end`);

		expect(await attachHeldGift(giftId, 'rec')).toBe(false);

		sqlite.exec('drop trigger refund_during_grant');
		expect(await getBalance('rec', 'free_hours')).toBe(0);
		expect(hourRows('rec').map((r) => r.amount)).toEqual([6, -6]);
		expect(session.id).toBeTruthy();
	});

	it('lists hours left and whether staff can still refund, per gift', async () => {
		verifiedMember('rec');
		const whole = await hoursGift('rec@example.com', 2);
		await fulfillMembershipGift(whole.session);
		await spend('rec', 1);
		const held = await hoursGift('new@example.com', 1);
		await fulfillMembershipGift(held.session);

		const { rows } = await listGiftsForStaff({});
		const byId = (id: string) => rows.find((r) => r.id === id);

		expect(byId(whole.giftId)).toMatchObject({ kind: 'hours', hoursLeft: 3, refundable: false });
		expect(byId(held.giftId)).toMatchObject({ hoursLeft: null, refundable: true });
	});

	it('lists an unspent gift as refundable, and shows the recipient its kind and hours', async () => {
		verifiedMember('rec');
		const { giftId, session } = await hoursGift('rec@example.com', 2);
		await fulfillMembershipGift(session);

		const { rows } = await listGiftsForStaff({});

		expect(rows.find((r) => r.id === giftId)).toMatchObject({ hoursLeft: 4, refundable: true });
		expect(await listGiftsForRecipient('rec')).toMatchObject([{ kind: 'hours', hours: 2 }]);
	});
});
