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

const { initStripe, stripe } = await import('#lib/server/stripe.js');
const { createFakeGateway, resetFakeGateway, completeFakeCheckout } =
	await import('#lib/server/finance/gateway/fake-gateway.js');
const { calculateProcessingFee } = await import('#lib/finance/fees.js');
const {
	createOrRotateLink,
	getLinkByToken,
	revokeLink,
	startGiftCheckout,
	fulfillMembershipGift,
	listGiftsForRecipient,
	listGiftsForStaff,
	getGiftCredit,
	refundGift,
	addMonths,
	MembershipGiftError
} = await import('./membership-gift-service');
const { handleCheckoutEntries } = await import('./checkout-entries-listener');

const NOW = new Date('2026-12-08T12:00:00Z');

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

const urls = { successUrl: 'https://x.test/gift/thanks', cancelUrl: 'https://x.test/gift' };

async function gift(token: string, amountCents = 6000) {
	const started = await startGiftCheckout({
		token,
		gifterName: 'Pat Parent',
		gifterEmail: 'pat@example.com',
		amountCents,
		...urls
	});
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
	for (const table of ['financial_entry', 'membership_gift', 'membership_gift_link', 'user'])
		sqlite.exec(`delete from ${table}`);
	resetFakeGateway();
	initStripe(createFakeGateway());
	vi.clearAllMocks();
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
});

describe('the gift link', () => {
	it('is found by token while live, and not once revoked or unknown', async () => {
		member('rec');
		const link = await createOrRotateLink('rec', 1000);
		expect(await getLinkByToken(link.token)).toMatchObject({
			userId: 'rec',
			monthlyCents: 1000,
			recipientName: 'Member rec'
		});
		expect(await getLinkByToken('nope')).toBeNull();
		await revokeLink('rec');
		expect(await getLinkByToken(link.token)).toBeNull();
	});

	it('rotates the token in place and switches a revoked link back on', async () => {
		member('rec');
		const first = await createOrRotateLink('rec', 1000);
		await revokeLink('rec');
		const second = await createOrRotateLink('rec');
		expect(second.id).toBe(first.id);
		expect(second.token).not.toBe(first.token);
		expect(second.revokedAt).toBeNull();
		expect(await getLinkByToken(first.token)).toBeNull();
	});

	it('defaults to the sliding scale minimum, or the current contribution', async () => {
		member('new');
		member('sus', { sustaining: true });
		expect((await createOrRotateLink('new')).monthlyCents).toBe(500);
		expect((await createOrRotateLink('sus')).monthlyCents).toBe(2500);
	});
});

describe('starting a gift checkout', () => {
	it('mints a pending gift under the session, with no user on the session', async () => {
		member('rec');
		const link = await createOrRotateLink('rec', 1000);
		const { giftId, session } = await gift(link.token, 6000);

		expect(row(giftId)).toMatchObject({
			status: 'pending',
			recipient_user_id: 'rec',
			amount_cents: 6000,
			monthly_cents: 1000,
			months_covered: 6,
			checkout_session_id: session.id
		});
		expect(session.metadata).toMatchObject({ type: 'membership_gift', gift_id: giftId });
		expect(session.metadata?.user_id).toBeUndefined();
		expect(session.customer_email).toBe('pat@example.com');
		expect(await listGiftsForRecipient('rec')).toEqual([]);
	});

	it('refuses a revoked or unknown link, and an amount under one month', async () => {
		member('rec');
		const link = await createOrRotateLink('rec', 1000);
		const input = { gifterName: 'Pat', gifterEmail: 'p@example.com', ...urls };

		await expect(
			startGiftCheckout({ ...input, token: 'nope', amountCents: 1000 })
		).rejects.toBeInstanceOf(MembershipGiftError);
		await expect(
			startGiftCheckout({ ...input, token: link.token, amountCents: 900 })
		).rejects.toBeInstanceOf(MembershipGiftError);
		await expect(
			startGiftCheckout({ ...input, token: link.token, amountCents: 1050 })
		).rejects.toBeInstanceOf(MembershipGiftError);
		await revokeLink('rec');
		await expect(
			startGiftCheckout({ ...input, token: link.token, amountCents: 1000 })
		).rejects.toBeInstanceOf(MembershipGiftError);
		expect(sqlite.prepare('select count(*) as n from membership_gift').get()).toEqual({ n: 0 });
	});
});

describe('fulfilling a paid gift', () => {
	it('credits the balance, books the gift once and tells the recipient, however often it is delivered', async () => {
		member('rec', { sustaining: true });
		const link = await createOrRotateLink('rec', 1000);
		const { giftId, session } = await gift(link.token, 6000);

		await fulfillMembershipGift(session);
		await fulfillMembershipGift(session);

		const customer = await stripe.customers.retrieve(customerFor('rec'));
		expect('balance' in customer && customer.balance).toBe(-6000);
		expect(row(giftId)).toMatchObject({ status: 'paid' });
		expect(row(giftId).balance_transaction_id).toBeTruthy();
		expect(emit).toHaveBeenCalledTimes(1);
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
		const link = await createOrRotateLink('rec', 1000);
		const { giftId, session } = await gift(link.token, 6000);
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
		const link = await createOrRotateLink('rec', 1000);
		const { giftId, session } = await gift(link.token);
		await fulfillMembershipGift(session);
		await handleCheckoutEntries(session);

		expect(ledger(giftId)).toHaveLength(2);
		expect(sqlite.prepare('select count(*) as n from financial_entry').get()).toEqual({ n: 2 });
	});

	it('gives a recipient with no Stripe customer one linked to their user id', async () => {
		member('rec', { sustaining: true });
		const link = await createOrRotateLink('rec', 500);
		const { session } = await gift(link.token, 500);
		await fulfillMembershipGift(session);

		const customer = await stripe.customers.retrieve(customerFor('rec'));
		expect(customer).toMatchObject({ email: 'rec@example.com', metadata: { userId: 'rec' } });
	});

	it('starts a subscription for a recipient who is not sustaining, ending where the gift runs out', async () => {
		member('rec');
		const link = await createOrRotateLink('rec', 1000);
		const { giftId, session } = await gift(link.token, 6500);
		await fulfillMembershipGift(session);
		await fulfillMembershipGift(session);

		const subscriptionId = row(giftId).subscription_id as string;
		expect(subscriptionId).toBeTruthy();
		const subscription = await stripe.subscriptions.retrieve(subscriptionId);
		expect(subscription).toMatchObject({
			collection_method: 'charge_automatically',
			cancel_at: Math.floor(addMonths(NOW, 6).getTime() / 1000),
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
		const link = await createOrRotateLink('rec', 1000);
		const { giftId, session } = await gift(link.token);
		await fulfillMembershipGift(session);

		expect(row(giftId).subscription_id).toBeNull();
	});

	it('completes the ledger on a retry after the credit succeeded, with no second credit', async () => {
		member('rec', { sustaining: true });
		const link = await createOrRotateLink('rec', 1000);
		const { giftId, session } = await gift(link.token);

		recordEntriesSpy.mockImplementationOnce(() => {
			throw new Error('d1 unavailable');
		});
		await expect(fulfillMembershipGift(session)).rejects.toThrow('d1 unavailable');
		expect(ledger(giftId)).toEqual([]);
		expect(row(giftId).balance_transaction_id).toBeTruthy();

		await fulfillMembershipGift(session);
		expect(ledger(giftId)).toHaveLength(2);
		const customer = await stripe.customers.retrieve(customerFor('rec'));
		expect('balance' in customer && customer.balance).toBe(-6000);
		expect(emit).toHaveBeenCalledTimes(1);
	});

	it('does not credit twice when the stored credit id was lost after Stripe took it', async () => {
		member('rec', { sustaining: true });
		const link = await createOrRotateLink('rec', 1000);
		const { giftId, session } = await gift(link.token);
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
		const link = await createOrRotateLink('rec', 1000);
		const { giftId, session } = await gift(link.token);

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
	const link = await createOrRotateLink(recipient, 1000);
	const made = await gift(link.token, amountCents);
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
				details: { giftId, gifterName: 'Pat Parent', amountCents: 6000 }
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
		const link = await createOrRotateLink('rec', 1000);
		const { giftId } = await gift(link.token);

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
		const link = await createOrRotateLink('other', 1000);
		await gift(link.token);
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
