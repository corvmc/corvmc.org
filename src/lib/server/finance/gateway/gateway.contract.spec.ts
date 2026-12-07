import { describe, it, expect, vi, beforeEach } from 'vitest';
import type Stripe from 'stripe';
import type { PaymentGateway } from './types';

vi.mock('$app/env/private', async () =>
	(await import('#lib/testing/env-mock.js')).envMock({ STRIPE_SECRET_KEY: 'sk_test_contract_spec' })
);

const {
	createFakeGateway,
	resetFakeGateway,
	completeFakeCheckout,
	outcomeForCard,
	FAKE_TERMINAL_LOCATION_ID,
	FAKE_TERMINAL_READER_ID,
	completeFakeTerminalPayment
} = await import('./fake-gateway');
const { createStripeGateway } = await import('./stripe-gateway');

/**
 * The fidelity guard for the fake.
 *
 * Half is free: the port is `Pick`ed off Stripe's own types, so `pnpm check`
 * already proves the signatures match. What it cannot see is a method that
 * exists but does nothing — hence the structural sweep over both
 * implementations, and the behavioural cases below.
 */

/** Flat resources the port declares. Nested ones are covered by NESTED_SURFACE below. */
const PORT_SURFACE: ReadonlyArray<readonly [keyof PaymentGateway, readonly string[]]> = [
	['accountLinks', ['create']],
	['accounts', ['create', 'retrieve', 'createLoginLink']],
	['coupons', ['create', 'del']],
	['customers', ['create', 'update', 'retrieve', 'createBalanceTransaction']],
	['invoices', ['list']],
	['paymentIntents', ['retrieve', 'create', 'cancel']],
	['paymentMethods', ['list', 'detach', 'update']],
	['paymentRecords', ['reportPayment', 'reportRefund', 'retrieve']],
	['prices', ['retrieve']],
	['products', ['list', 'create', 'update']],
	['refunds', ['create']],
	['setupIntents', ['create', 'retrieve']],
	['subscriptions', ['list', 'update', 'retrieve', 'create', 'cancel']]
];

const NESTED_SURFACE = [
	['checkout', 'sessions', ['create', 'retrieve', 'list']],
	['terminal', 'connectionTokens', ['create']],
	['terminal', 'locations', ['retrieve']],
	['terminal', 'readers', ['retrieve', 'processPaymentIntent', 'cancelAction']]
] as const;

describe('PaymentGateway contract', () => {
	beforeEach(() => {
		resetFakeGateway();
	});

	describe.each([
		['fake', createFakeGateway],
		// The real gateway is constructed but never called: every method below is
		// only probed for existence, which needs no network and no valid key. Its
		// *signatures* are checked by the compiler, which is the half of the
		// contract a running assertion could not cover anyway.
		['stripe', createStripeGateway]
	])('%s implementation', (_name, factory) => {
		const gateway = factory();

		it.each(PORT_SURFACE)('exposes %s with its declared methods', (resource, methods) => {
			const target = gateway[resource] as Record<string, unknown>;
			expect(target).toBeTypeOf('object');
			for (const method of methods) {
				expect(typeof target[method]).toBe('function');
			}
		});

		it.each(NESTED_SURFACE)('exposes %s.%s methods', (resource, nested, methods) => {
			const target = (gateway[resource] as Record<string, Record<string, unknown>>)[nested];
			for (const method of methods) {
				expect(typeof target[method]).toBe('function');
			}
		});

		it('exposes the simulated reader tap under testHelpers', () => {
			expect(typeof gateway.testHelpers.terminal.readers.presentPaymentMethod).toBe('function');
		});
	});
});

describe('fake gateway behaviour', () => {
	let gateway: PaymentGateway;

	beforeEach(() => {
		resetFakeGateway();
		gateway = createFakeGateway();
	});

	const lineItem = (unitAmount: number, quantity = 1) => ({
		price_data: {
			currency: 'usd',
			product: 'prod_test',
			unit_amount: unitAmount
		},
		quantity
	});

	it('onboards a connected account as ready to take charges', async () => {
		const account = await gateway.accounts.create({ type: 'express' });

		// The fake reports an account that can already sell, because the whole
		// point of a local Connect account is to reach the record-sale flow the
		// real Express onboarding gates behind a human and a hosted form.
		expect(account.id).toMatch(/^acct_/);
		expect(account.charges_enabled).toBe(true);
		expect(account.payouts_enabled).toBe(true);

		const retrieved = await gateway.accounts.retrieve(account.id);
		expect(retrieved.id).toBe(account.id);
	});

	it('mints an onboarding link that returns to where the caller asked', async () => {
		const link = await gateway.accountLinks.create({
			account: 'acct_fake',
			refresh_url: 'https://example.com/refresh',
			return_url: 'https://example.com/return',
			type: 'account_onboarding'
		});

		expect(link.url).toBe('https://example.com/refresh');
	});

	it('totals inline price_data the way Checkout does', async () => {
		const session = await gateway.checkout.sessions.create({
			mode: 'payment',
			line_items: [lineItem(1500, 2), lineItem(250)],
			success_url: 'https://example.test/done',
			cancel_url: 'https://example.test/back'
		});

		expect(session.amount_subtotal).toBe(3250);
		expect(session.amount_total).toBe(3250);
	});

	it('applies a coupon discount to the total but not the subtotal', async () => {
		const coupon = await gateway.coupons.create({
			amount_off: 1000,
			currency: 'usd',
			max_redemptions: 1
		});

		const session = await gateway.checkout.sessions.create({
			mode: 'payment',
			line_items: [lineItem(2500)],
			discounts: [{ coupon: coupon.id }],
			success_url: 'https://example.test/done',
			cancel_url: 'https://example.test/back'
		});

		expect(session.amount_subtotal).toBe(2500);
		expect(session.amount_total).toBe(1500);
	});

	it('never returns a negative total when credits exceed the cart', async () => {
		const coupon = await gateway.coupons.create({ amount_off: 9999, currency: 'usd' });
		const session = await gateway.checkout.sessions.create({
			mode: 'payment',
			line_items: [lineItem(500)],
			discounts: [{ coupon: coupon.id }],
			success_url: 'https://example.test/done',
			cancel_url: 'https://example.test/back'
		});

		expect(session.amount_total).toBe(0);
	});

	it('sends the customer to a local page instead of checkout.stripe.com', async () => {
		const session = await gateway.checkout.sessions.create({
			mode: 'payment',
			line_items: [lineItem(500)],
			success_url: 'https://example.test/events/1/tickets/success',
			cancel_url: 'https://example.test/events/1/tickets'
		});

		expect(session.url).toBe(`https://example.test/checkout/${session.id}`);
	});

	it('mints a client secret for an elements session, keyed to that session', async () => {
		// `ui_mode: 'elements'` is what `checkout()` sends,
		// and the client secret is the only thing the Payment Element can be
		// initialised from. A fake that returned a constant here would let a page
		// mount against the wrong session and never notice.
		const first = await gateway.checkout.sessions.create({
			mode: 'payment',
			ui_mode: 'elements',
			line_items: [lineItem(500)],
			return_url: 'https://example.test/events/1/tickets/success'
		});
		const second = await gateway.checkout.sessions.create({
			mode: 'payment',
			ui_mode: 'elements',
			line_items: [lineItem(500)],
			return_url: 'https://example.test/events/1/tickets/success'
		});

		expect(first.ui_mode).toBe('elements');
		expect(first.client_secret).toEqual(expect.any(String));
		expect(first.client_secret).not.toBe(second.client_secret);
	});

	it('completes an elements session the same way as a hosted one', async () => {
		// Fulfillment must not depend on which UI took the money: the checkout
		// listeners read `metadata` and `payment_intent` off the completed session
		// and know nothing about ui_mode.
		const created = await gateway.checkout.sessions.create({
			mode: 'payment',
			ui_mode: 'elements',
			line_items: [lineItem(1500)],
			metadata: { type: 'ticket', purchase_id: 'pur_1' },
			return_url: 'https://example.test/events/1/tickets/success'
		});

		const completed = completeFakeCheckout(created.id);

		expect(completed.status).toBe('complete');
		expect(completed.payment_status).toBe('paid');
		expect(completed.metadata).toEqual({ type: 'ticket', purchase_id: 'pur_1' });
		expect(completed.payment_intent).toEqual(expect.any(String));
	});

	it('retrieves a session it created, with metadata intact', async () => {
		const created = await gateway.checkout.sessions.create({
			mode: 'payment',
			line_items: [lineItem(500)],
			metadata: { reservation_id: 'res_1', credits_applied_cents: '0' },
			success_url: 'https://example.test/done',
			cancel_url: 'https://example.test/back'
		});

		const retrieved = await gateway.checkout.sessions.retrieve(created.id);

		expect(retrieved.id).toBe(created.id);
		expect(retrieved.metadata).toEqual({ reservation_id: 'res_1', credits_applied_cents: '0' });
	});

	it('throws for an unknown session rather than resolving undefined', async () => {
		await expect(gateway.checkout.sessions.retrieve('cs_missing')).rejects.toThrow(
			/No such checkout session/
		);
	});

	it('completes a payment session into a paid session with a PaymentIntent', async () => {
		const created = await gateway.checkout.sessions.create({
			mode: 'payment',
			line_items: [lineItem(4200)],
			metadata: { ticket_purchase_id: 'tp_1' },
			payment_intent_data: { metadata: { credits_breakdown: '[]' } },
			success_url: 'https://example.test/done',
			cancel_url: 'https://example.test/back'
		});

		const completed = completeFakeCheckout(created.id);

		expect(completed.status).toBe('complete');
		expect(completed.payment_status).toBe('paid');
		expect(completed.payment_intent).toMatch(/^pi_fake_/);

		// `refundPaymentIntent` reads the breakdown off the intent, not the session.
		const intent = await gateway.paymentIntents.retrieve(completed.payment_intent as string);
		expect(intent.metadata).toEqual({ credits_breakdown: '[]' });
	});

	it('reports a fully credit-covered session as requiring no payment', async () => {
		const created = await gateway.checkout.sessions.create({
			mode: 'payment',
			line_items: [lineItem(0)],
			success_url: 'https://example.test/done',
			cancel_url: 'https://example.test/back'
		});

		expect(completeFakeCheckout(created.id).payment_status).toBe('no_payment_required');
	});

	it('completes a subscription session into a subscription and a paid invoice', async () => {
		const created = await gateway.checkout.sessions.create({
			mode: 'subscription',
			customer: 'cus_fake_1',
			line_items: [lineItem(1000)],
			success_url: 'https://example.test/member/membership',
			cancel_url: 'https://example.test/member/membership'
		});

		const completed = completeFakeCheckout(created.id);
		expect(completed.subscription).toMatch(/^sub_fake_/);

		const subscription = await gateway.subscriptions.retrieve(completed.subscription as string);
		expect(subscription.status).toBe('active');

		const invoices = await gateway.invoices.list({ customer: 'cus_fake_1' });
		expect(invoices.data).toHaveLength(1);
	});

	it('gives a seeded customer a card and a billing history it never created', async () => {
		// The dev seed writes `cus_seed_…` onto its sustaining-member personas, and
		// everything Stripe holds about them lives in Stripe rather than in D1 — so
		// without this the surfaces that replaced the billing portal render empty
		// for every seeded member.
		const cards = await gateway.paymentMethods.list({ customer: 'cus_seed_persona' });
		expect(cards.data).toHaveLength(1);
		expect(cards.data[0].card?.last4).toBe('4242');

		const invoices = await gateway.invoices.list({ customer: 'cus_seed_persona' });
		expect(invoices.data).toHaveLength(6);

		// Materialised, not synthesized on the way out: the rest of the flow has to
		// work on it for real.
		const detached = await gateway.paymentMethods.detach(cards.data[0].id);
		expect(detached.customer).toBeNull();
		expect((await gateway.paymentMethods.list({ customer: 'cus_seed_persona' })).data).toHaveLength(
			0
		);
	});

	it('marks a card the member chose to save as redisplayable', async () => {
		const cards = await gateway.paymentMethods.list({ customer: 'cus_seed_persona' });
		const updated = await gateway.paymentMethods.update(cards.data[0].id, {
			allow_redisplay: 'always'
		});

		// Stripe hides a saved card from Checkout unless this says otherwise, so
		// it is what makes "pay with the card on file" work at all.
		expect(updated.allow_redisplay).toBe('always');
	});

	it('leaves a customer the fake minted itself alone', async () => {
		// `fakeId` spells its customers `cus_fake_…`, so nothing created through
		// the gateway picks up the seed's history by accident.
		const customer = await gateway.customers.create({ email: 'someone@example.test' });

		expect(customer.id).toMatch(/^cus_fake_/);
		expect((await gateway.paymentMethods.list({ customer: customer.id })).data).toHaveLength(0);
	});

	it('updates a customer it minted, and 404s one nothing minted', async () => {
		const customer = await gateway.customers.create({ email: 'old@example.test' });

		const updated = await gateway.customers.update(customer.id, { email: 'new@example.test' });

		expect(updated.email).toBe('new@example.test');
		await expect(
			gateway.customers.update('cus_nobody', { email: 'x@example.test' })
		).rejects.toThrow(/No such customer/);
	});

	it('finds a session by its payment_intent, which is how refunds recover the breakdown', async () => {
		const created = await gateway.checkout.sessions.create({
			mode: 'payment',
			line_items: [lineItem(800)],
			metadata: { credits_breakdown: '[{"type":"free_hours","units":2}]' },
			success_url: 'https://example.test/done',
			cancel_url: 'https://example.test/back'
		});
		const completed = completeFakeCheckout(created.id);

		const found = await gateway.checkout.sessions.list({
			payment_intent: completed.payment_intent as string,
			limit: 1
		});

		expect(found.data[0]?.id).toBe(created.id);
	});

	it('round-trips a cash payment record and its refund', async () => {
		const record = await gateway.paymentRecords.reportPayment({
			amount_requested: { value: 2500, currency: 'usd' },
			initiated_at: 0,
			metadata: { reservation_id: 'res_9' },
			outcome: 'guaranteed',
			payment_method_details: {
				custom: { display_name: 'Cash', type: 'custom' },
				type: 'custom'
			}
		});

		expect(record.amount.value).toBe(2500);

		const refunded = await gateway.paymentRecords.reportRefund(record.id, {
			amount: { value: 2500, currency: 'usd' },
			initiated_at: 0,
			outcome: 'refunded',
			processor_details: { type: 'custom' }
		});

		expect(refunded.amount_refunded).toEqual(record.amount);
	});

	it('marks a refunded charge so a second refund is a no-op', async () => {
		const created = await gateway.checkout.sessions.create({
			mode: 'payment',
			line_items: [lineItem(3000)],
			success_url: 'https://example.test/done',
			cancel_url: 'https://example.test/back'
		});
		const intentId = completeFakeCheckout(created.id).payment_intent as string;

		await gateway.refunds.create({ payment_intent: intentId });

		const intent = await gateway.paymentIntents.retrieve(intentId);
		const charge = intent.latest_charge as Stripe.Charge;
		expect(charge.amount_captured - charge.amount_refunded).toBe(0);
	});

	it('reuses an existing product by corvmc_key instead of creating a second one', async () => {
		const created = await gateway.products.create({
			name: 'Sustaining contribution',
			metadata: { corvmc_key: 'contribution' }
		});

		const listed = await gateway.products.list({ active: true });
		const matching = listed.data.filter((p) => p.metadata?.corvmc_key === 'contribution');

		expect(matching.map((p) => p.id)).toEqual([created.id]);
	});

	it('mints a connection token scoped to the Location it was asked for', async () => {
		const token = await gateway.terminal.connectionTokens.create({
			location: FAKE_TERMINAL_LOCATION_ID
		});
		expect(token.secret).toMatch(/^pst_test_/);
		expect(token.location).toBe(FAKE_TERMINAL_LOCATION_ID);
	});

	it('knows its own Location and 404s any other', async () => {
		const location = await gateway.terminal.locations.retrieve(FAKE_TERMINAL_LOCATION_ID);
		expect(location).toMatchObject({ id: FAKE_TERMINAL_LOCATION_ID, object: 'terminal.location' });
		await expect(gateway.terminal.locations.retrieve('tml_nope')).rejects.toThrow(/No such/);
	});

	it('creates a card-present intent that waits for a tap, retrievable by id', async () => {
		const intent = await gateway.paymentIntents.create({
			amount: 1500,
			currency: 'usd',
			payment_method_types: ['card_present'],
			capture_method: 'automatic',
			metadata: { type: 'door_ticket' }
		});
		expect(intent.status).toBe('requires_payment_method');
		expect(intent.payment_method_types).toEqual(['card_present']);
		expect(intent.client_secret).toMatch(new RegExp(`^${intent.id}_secret_`));

		const again = await gateway.paymentIntents.retrieve(intent.id);
		expect(again.metadata).toEqual({ type: 'door_ticket' });
	});

	it('lands a tap as a succeeded intent with a captured charge', async () => {
		const intent = await gateway.paymentIntents.create({ amount: 1500, currency: 'usd' });
		const paid = completeFakeTerminalPayment(intent.id);
		expect(paid.status).toBe('succeeded');
		expect((await gateway.paymentIntents.retrieve(intent.id)).latest_charge).toMatchObject({
			amount_captured: 1500
		});
	});

	it('cancels an intent nobody tapped', async () => {
		const intent = await gateway.paymentIntents.create({ amount: 900, currency: 'usd' });
		const cancelled = await gateway.paymentIntents.cancel(intent.id);
		expect(cancelled.status).toBe('canceled');
		await expect(gateway.paymentIntents.cancel('pi_nope')).rejects.toThrow(/No such/);
	});

	describe('the smart reader', () => {
		const readerIntent = () =>
			gateway.paymentIntents.create({
				amount: 1500,
				currency: 'usd',
				payment_method_types: ['card_present'],
				metadata: { type: 'reader_reservation' }
			});

		it('knows its own reader, idle and online, and 404s any other', async () => {
			const reader = await gateway.terminal.readers.retrieve(FAKE_TERMINAL_READER_ID);
			expect(reader).toMatchObject({ id: FAKE_TERMINAL_READER_ID, status: 'online', action: null });
			await expect(gateway.terminal.readers.retrieve('tmr_nope')).rejects.toThrow(/No such/);
		});

		it('puts an intent on the reader, and refuses a second while it waits', async () => {
			const first = await readerIntent();
			const reader = await gateway.terminal.readers.processPaymentIntent(FAKE_TERMINAL_READER_ID, {
				payment_intent: first.id,
				process_config: { skip_tipping: true }
			});
			expect(reader.action).toMatchObject({
				type: 'process_payment_intent',
				status: 'in_progress',
				process_payment_intent: { payment_intent: first.id }
			});

			const second = await readerIntent();
			await expect(
				gateway.terminal.readers.processPaymentIntent(FAKE_TERMINAL_READER_ID, {
					payment_intent: second.id
				})
			).rejects.toMatchObject({ code: 'terminal_reader_busy' });
		});

		it('lands a presented card as a succeeded intent', async () => {
			const intent = await readerIntent();
			await gateway.terminal.readers.processPaymentIntent(FAKE_TERMINAL_READER_ID, {
				payment_intent: intent.id
			});
			const reader =
				await gateway.testHelpers.terminal.readers.presentPaymentMethod(FAKE_TERMINAL_READER_ID);
			expect(reader.action?.status).toBe('succeeded');
			expect((await gateway.paymentIntents.retrieve(intent.id)).status).toBe('succeeded');
		});

		it('leaves the intent of a declined card waiting for another, with the reason', async () => {
			const intent = await readerIntent();
			await gateway.terminal.readers.processPaymentIntent(FAKE_TERMINAL_READER_ID, {
				payment_intent: intent.id
			});
			const reader = await gateway.testHelpers.terminal.readers.presentPaymentMethod(
				FAKE_TERMINAL_READER_ID,
				{ card_present: { number: '4000000000000002' } }
			);
			expect(reader.action).toMatchObject({ status: 'failed', failure_code: 'card_declined' });
			const after = await gateway.paymentIntents.retrieve(intent.id);
			expect(after.status).toBe('requires_payment_method');
			expect(after.last_payment_error?.code).toBe('card_declined');
		});

		it('clears a waiting action on cancel, freeing the reader', async () => {
			const intent = await readerIntent();
			await gateway.terminal.readers.processPaymentIntent(FAKE_TERMINAL_READER_ID, {
				payment_intent: intent.id
			});
			const reader = await gateway.terminal.readers.cancelAction(FAKE_TERMINAL_READER_ID);
			expect('action' in reader && reader.action?.status).not.toBe('in_progress');
			const next = await readerIntent();
			await expect(
				gateway.terminal.readers.processPaymentIntent(FAKE_TERMINAL_READER_ID, {
					payment_intent: next.id
				})
			).resolves.toBeDefined();
		});

		it('returns the same intent for a repeated idempotency key', async () => {
			const params = { amount: 1500, currency: 'usd' };
			const a = await gateway.paymentIntents.create(params, { idempotencyKey: 'reader-r1-1500' });
			const b = await gateway.paymentIntents.create(params, { idempotencyKey: 'reader-r1-1500' });
			const c = await gateway.paymentIntents.create(params, { idempotencyKey: 'reader-r1-1000' });
			expect(b.id).toBe(a.id);
			expect(c.id).not.toBe(a.id);
		});
	});

	describe('customer balance and server-side subscriptions', () => {
		const credit = { amount: -2500, currency: 'usd', description: 'Gift from a friend' };
		const balanceOf = async (id: string) => {
			const customer = await gateway.customers.retrieve(id);
			return 'balance' in customer ? customer.balance : undefined;
		};
		const monthly = {
			quantity: 5,
			price_data: {
				currency: 'usd',
				product: 'prod_c',
				unit_amount: 500,
				recurring: { interval: 'month' as const }
			}
		};

		it('moves the customer balance by a balance transaction, a credit being negative', async () => {
			const customer = await gateway.customers.create({ email: 'a@example.test' });
			expect(customer.balance).toBe(0);

			const credited = await gateway.customers.createBalanceTransaction(customer.id, credit);
			expect(credited.ending_balance).toBe(-2500);
			expect(credited.customer).toBe(customer.id);

			const reversed = await gateway.customers.createBalanceTransaction(customer.id, {
				amount: 1000,
				currency: 'usd'
			});
			expect(reversed.ending_balance).toBe(-1500);
			expect(await balanceOf(customer.id)).toBe(-1500);
		});

		it('credits once for a repeated idempotency key', async () => {
			const customer = await gateway.customers.create({});
			const a = await gateway.customers.createBalanceTransaction(customer.id, credit, {
				idempotencyKey: 'gift-credit:g1'
			});
			const b = await gateway.customers.createBalanceTransaction(customer.id, credit, {
				idempotencyKey: 'gift-credit:g1'
			});
			const c = await gateway.customers.createBalanceTransaction(customer.id, credit, {
				idempotencyKey: 'gift-credit:g2'
			});
			expect(b.id).toBe(a.id);
			expect(c.id).not.toBe(a.id);
			expect(await balanceOf(customer.id)).toBe(-5000);
		});

		it('404s a balance transaction or retrieve for a customer nothing minted', async () => {
			await expect(gateway.customers.createBalanceTransaction('cus_nope', credit)).rejects.toThrow(
				/No such customer/
			);
			await expect(gateway.customers.retrieve('cus_nope')).rejects.toThrow(/No such customer/);
		});

		it('creates a subscription with its end date, quantity and metadata', async () => {
			const customer = await gateway.customers.create({});
			const endsAt = Math.floor(Date.now() / 1000) + 90 * 86400;
			const created = await gateway.subscriptions.create({
				customer: customer.id,
				items: [monthly],
				cancel_at: endsAt,
				collection_method: 'charge_automatically',
				metadata: { subscription_type: 'contribution', gift_id: 'g1' }
			});
			expect(created.status).toBe('active');
			expect(created.cancel_at).toBe(endsAt);
			expect(created.items.data[0].quantity).toBe(5);
			expect(created.metadata.gift_id).toBe('g1');

			const listed = await gateway.subscriptions.list({ customer: customer.id });
			expect(listed.data.map((s) => s.id)).toEqual([created.id]);
		});

		it('creates one subscription for a repeated idempotency key', async () => {
			const customer = await gateway.customers.create({});
			const params = { customer: customer.id, items: [monthly] };
			const a = await gateway.subscriptions.create(params, { idempotencyKey: 'gift-sub:g1' });
			const b = await gateway.subscriptions.create(params, { idempotencyKey: 'gift-sub:g1' });
			expect(b.id).toBe(a.id);
			expect((await gateway.subscriptions.list({ customer: customer.id })).data).toHaveLength(1);
		});

		it('refuses a subscription for a customer nothing minted', async () => {
			await expect(
				gateway.subscriptions.create({ customer: 'cus_nope', items: [monthly] })
			).rejects.toThrow(/No such customer/);
		});

		it('cancels a subscription, and 404s one nothing minted', async () => {
			const customer = await gateway.customers.create({});
			const created = await gateway.subscriptions.create({
				customer: customer.id,
				items: [monthly]
			});
			const canceled = await gateway.subscriptions.cancel(created.id);
			expect(canceled.status).toBe('canceled');
			expect((await gateway.subscriptions.retrieve(created.id)).status).toBe('canceled');
			await expect(gateway.subscriptions.cancel('sub_nope')).rejects.toThrow(
				/No such subscription/
			);
		});
	});

	it('iterates a list with for-await, which the sync sweep relies on', async () => {
		await gateway.customers.create({ email: 'a@example.test' });
		const first = await gateway.checkout.sessions.create({
			mode: 'subscription',
			customer: 'cus_fake_2',
			line_items: [lineItem(1000)],
			success_url: 'https://example.test/done',
			cancel_url: 'https://example.test/back'
		});
		completeFakeCheckout(first.id);

		const seen: string[] = [];
		for await (const subscription of gateway.subscriptions.list({ status: 'all' })) {
			seen.push(subscription.id);
		}

		expect(seen).toHaveLength(1);
	});
});

describe('fake test cards', () => {
	it.each([
		['4242424242424242', 'succeed'],
		['4000000000000002', 'decline'],
		['4000000000009995', 'insufficient_funds']
	])('maps %s to %s', (number, outcome) => {
		expect(outcomeForCard(number)).toBe(outcome);
	});

	it('tolerates the spacing a human types', () => {
		expect(outcomeForCard('4242 4242 4242 4242')).toBe('succeed');
	});

	it('does not recognise an arbitrary number', () => {
		expect(outcomeForCard('1234567812345678')).toBeUndefined();
	});
});
