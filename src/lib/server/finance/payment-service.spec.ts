import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mock environment
// ---------------------------------------------------------------------------
vi.mock('$app/env/private', async () =>
	(await import('#lib/testing/env-mock.js')).envMock({
		STRIPE_FEE_PRODUCT_ID: 'prod_fee',
		DATABASE_URL: 'postgres://mock'
	})
);

// Mock product-config-service to prevent db import chain
vi.mock('./product-config-service', () => ({
	getStripeProductId: vi.fn().mockResolvedValue('prod_fee'),
	getProductConfig: vi.fn().mockResolvedValue({
		key: 'fee_coverage',
		name: 'Fee Coverage',
		description: 'Covers processing fees',
		stripeProductId: 'prod_fee',
		unitAmountCents: 100,
		unitLabel: null
	})
}));

// ---------------------------------------------------------------------------
// Mock Stripe SDK
// ---------------------------------------------------------------------------
const mockStripe = {
	prices: {
		retrieve: vi.fn()
	},
	coupons: {
		create: vi.fn(),
		del: vi.fn()
	},
	checkout: {
		sessions: {
			create: vi.fn(),
			retrieve: vi.fn(),
			list: vi.fn()
		}
	},
	paymentIntents: {
		retrieve: vi.fn()
	},
	refunds: {
		create: vi.fn()
	},
	paymentRecords: {
		reportPayment: vi.fn(),
		retrieve: vi.fn(),
		reportRefund: vi.fn()
	}
};

vi.mock('#lib/server/stripe.js', () => ({
	stripe: mockStripe
}));

// ---------------------------------------------------------------------------
// Mock CreditService
// ---------------------------------------------------------------------------
const mockCreditService = {
	getBalance: vi.fn(),
	deductCredits: vi.fn(),
	addCredits: vi.fn(),
	spendHours: vi.fn(),
	returnHours: vi.fn()
};

vi.mock('./credit-service', () => mockCreditService);

// ---------------------------------------------------------------------------
// Real SQLite for the payment cache and the ledger reversal; credit-service is
// mocked above because these tests are about what checkout asks it to do.
// ---------------------------------------------------------------------------
const { sqlite, testDb } = await vi.hoisted(async () => {
	const { migratedSqlite } = await import('#lib/server/testing/migrated-sqlite.js');
	return migratedSqlite();
});
vi.mock('#lib/server/db/index.js', () => ({ db: testDb }));

const cacheRows = () =>
	sqlite
		.prepare('select id, user_id, amount_cents, payment_method, status from payment_cache')
		.all();
const seedCache = (id: string, status: string) =>
	sqlite
		.prepare(
			`insert into payment_cache (id, user_id, amount_cents, payment_method, status, paid_at)
			 values (?, 'user-1', 5000, 'Card', ?, 1750000000)`
		)
		.run(id, status);

beforeEach(() => {
	sqlite.exec('delete from payment_cache');
});

// Import after mocking
const { checkout, recordCashPayment, refund, cancel, CheckoutValidationError } =
	await import('./payment-service');

// ---------------------------------------------------------------------------
// checkout()
// ---------------------------------------------------------------------------
describe('checkout', () => {
	const baseOptions = {
		userId: 'user-1',
		stripeCustomerId: 'cus_123',
		mode: 'payment' as const,
		lineItems: [{ price: 'price_abc', quantity: 3 }],
		successUrl: 'https://example.com/success',
		cancelUrl: 'https://example.com/cancel'
	};

	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('creates Checkout Session with no credits applied when none eligible', async () => {
		mockStripe.prices.retrieve.mockResolvedValue({ unit_amount: 1000 });
		mockStripe.checkout.sessions.create.mockResolvedValue({
			id: 'sess_123',
			client_secret: 'sess_123_secret'
		});

		const result = await checkout(baseOptions);

		expect(result).toEqual({
			paid: false,
			checkoutUrl: '/checkout/sess_123',
			sessionId: 'sess_123',
			clientSecret: 'sess_123_secret'
		});
		expect(mockCreditService.spendHours).not.toHaveBeenCalled();
		expect(mockCreditService.deductCredits).not.toHaveBeenCalled();
		expect(mockStripe.coupons.create).not.toHaveBeenCalled();
		expect(mockStripe.checkout.sessions.create).toHaveBeenCalledWith(
			expect.objectContaining({
				customer: 'cus_123',
				mode: 'payment',
				line_items: [{ price: 'price_abc', quantity: 3 }],
				metadata: expect.objectContaining({
					user_id: 'user-1',
					credits_applied_cents: '0',
					credits_breakdown: '[]'
				})
			})
		);
	});

	it('applies partial credit discount via coupon', async () => {
		mockStripe.prices.retrieve.mockResolvedValue({ unit_amount: 1000 });
		mockCreditService.getBalance.mockResolvedValue(2);
		mockCreditService.spendHours.mockResolvedValue(0);
		mockStripe.coupons.create.mockResolvedValue({ id: 'coupon_abc' });
		mockStripe.checkout.sessions.create.mockResolvedValue({
			id: 'sess_456',
			client_secret: 'sess_456_secret'
		});

		const result = await checkout({
			...baseOptions,
			eligibleCredits: [{ type: 'free_hours', unitValueCents: 1000 }]
		});

		expect(result).toEqual({
			paid: false,
			checkoutUrl: '/checkout/sess_456',
			sessionId: 'sess_456',
			clientSecret: 'sess_456_secret'
		});
		expect(mockCreditService.spendHours).toHaveBeenCalledWith(
			'user-1',
			2,
			expect.objectContaining({ source: 'checkout' })
		);
		expect(mockStripe.coupons.create).toHaveBeenCalledWith(
			expect.objectContaining({ amount_off: 2000, currency: 'usd', max_redemptions: 1 })
		);
		expect(mockStripe.checkout.sessions.create).toHaveBeenCalledWith(
			expect.objectContaining({
				discounts: [{ coupon: 'coupon_abc' }]
			})
		);
	});

	it('returns paid: true when credits fully cover the cart', async () => {
		mockStripe.prices.retrieve.mockResolvedValue({ unit_amount: 1000 });
		mockCreditService.getBalance.mockResolvedValue(5);
		mockCreditService.spendHours.mockResolvedValue(2);
		mockStripe.paymentRecords.reportPayment.mockResolvedValue({ id: 'pr_credits_only' });

		const result = await checkout({
			...baseOptions,
			eligibleCredits: [{ type: 'free_hours', unitValueCents: 1000 }]
		});

		expect(result).toEqual({ paid: true, stripePaymentRecordId: 'pr_credits_only' });
		expect(mockCreditService.spendHours).toHaveBeenCalledWith(
			'user-1',
			3,
			expect.objectContaining({ source: 'checkout' })
		);
		expect(mockStripe.paymentRecords.reportPayment).toHaveBeenCalledWith(
			expect.objectContaining({
				amount_requested: { value: 0, currency: 'usd' }
			})
		);
		expect(mockStripe.checkout.sessions.create).not.toHaveBeenCalled();
	});

	it('skips credit application for anonymous purchases', async () => {
		mockStripe.checkout.sessions.create.mockResolvedValue({
			id: 'sess_anon',
			client_secret: 'sess_anon_secret'
		});

		const result = await checkout({
			mode: 'payment',
			lineItems: [
				{ price_data: { currency: 'usd', product: 'prod_x', unit_amount: 2000 }, quantity: 1 }
			],
			eligibleCredits: [{ type: 'free_hours', unitValueCents: 1000 }],
			successUrl: 'https://example.com/success',
			cancelUrl: 'https://example.com/cancel'
		});

		expect(result).toEqual({
			paid: false,
			checkoutUrl: '/checkout/sess_anon',
			sessionId: 'sess_anon',
			clientSecret: 'sess_anon_secret'
		});
		expect(mockCreditService.getBalance).not.toHaveBeenCalled();
		expect(mockCreditService.spendHours).not.toHaveBeenCalled();
		expect(mockCreditService.deductCredits).not.toHaveBeenCalled();
	});

	it('resolves cart total from price_data inline amounts', async () => {
		mockStripe.checkout.sessions.create.mockResolvedValue({
			id: 'sess_pd',
			client_secret: 'sess_pd_secret'
		});

		await checkout({
			...baseOptions,
			lineItems: [
				{ price_data: { currency: 'usd', product: 'prod_x', unit_amount: 500 }, quantity: 2 },
				{ price_data: { currency: 'usd', product: 'prod_y', unit_amount: 300 }, quantity: 1 }
			]
		});

		// Cart total = 500*2 + 300*1 = 1300
		// No credits, so full amount goes to checkout
		expect(mockStripe.checkout.sessions.create).toHaveBeenCalled();
		expect(mockStripe.prices.retrieve).not.toHaveBeenCalled();
	});

	it('resolves cart total from Stripe price references', async () => {
		mockStripe.prices.retrieve.mockResolvedValue({ unit_amount: 750 });
		mockStripe.checkout.sessions.create.mockResolvedValue({
			id: 'sess_ref',
			client_secret: 'sess_ref_secret'
		});

		await checkout({
			...baseOptions,
			lineItems: [{ price: 'price_xyz', quantity: 4 }]
		});

		expect(mockStripe.prices.retrieve).toHaveBeenCalledWith('price_xyz');
	});

	it('adds fee coverage line item when coverFees is true', async () => {
		mockStripe.prices.retrieve.mockResolvedValue({ unit_amount: 1000 });
		mockStripe.checkout.sessions.create.mockResolvedValue({
			id: 'sess_fee',
			client_secret: 'sess_fee_secret'
		});

		await checkout({
			...baseOptions,
			coverFees: true
		});

		const call = mockStripe.checkout.sessions.create.mock.calls[0][0];
		// Should have original + fee line item
		expect(call.line_items).toHaveLength(2);
		expect(call.line_items[0]).toEqual({ price: 'price_abc', quantity: 3 });
		expect(call.line_items[1].price_data.product).toBe('prod_fee');
		expect(call.line_items[1].price_data.unit_amount).toBeGreaterThan(0);
		expect(call.line_items[1].quantity).toBe(1);
	});

	it('adds recurring interval to fee line item for subscriptions', async () => {
		mockStripe.prices.retrieve.mockResolvedValue({ unit_amount: 500 });
		mockStripe.checkout.sessions.create.mockResolvedValue({
			id: 'sess_sub_fee',
			client_secret: 'sess_sub_fee_secret'
		});

		await checkout({
			...baseOptions,
			mode: 'subscription',
			coverFees: true
		});

		const call = mockStripe.checkout.sessions.create.mock.calls[0][0];
		const feeItem = call.line_items.find((item: any) => item.price_data?.product === 'prod_fee');
		expect(feeItem.price_data.recurring).toEqual({ interval: 'month' });
	});

	it('does not add fee item when coverFees is false', async () => {
		mockStripe.prices.retrieve.mockResolvedValue({ unit_amount: 1000 });
		mockStripe.checkout.sessions.create.mockResolvedValue({
			id: 'sess_nofee',
			client_secret: 'sess_nofee_secret'
		});

		await checkout({
			...baseOptions,
			coverFees: false
		});

		const call = mockStripe.checkout.sessions.create.mock.calls[0][0];
		expect(call.line_items).toHaveLength(1);
	});

	it('passes metadata through to Stripe session', async () => {
		mockStripe.prices.retrieve.mockResolvedValue({ unit_amount: 1000 });
		mockStripe.checkout.sessions.create.mockResolvedValue({
			id: 'sess_meta',
			client_secret: 'sess_meta_secret'
		});

		await checkout({
			...baseOptions,
			metadata: { reservation_id: 'res-42', custom_field: 'hello' }
		});

		const call = mockStripe.checkout.sessions.create.mock.calls[0][0];
		expect(call.metadata).toMatchObject({
			reservation_id: 'res-42',
			custom_field: 'hello'
		});
	});

	it('throws when lineItems is empty', async () => {
		await expect(
			checkout({
				...baseOptions,
				lineItems: []
			})
		).rejects.toThrow(CheckoutValidationError);
	});

	it('throws when subscription mode has no customer', async () => {
		await expect(
			checkout({
				mode: 'subscription',
				lineItems: [{ price: 'price_abc', quantity: 1 }],
				successUrl: 'https://example.com/success',
				cancelUrl: 'https://example.com/cancel'
			})
		).rejects.toThrow(CheckoutValidationError);
	});

	it('reverses completed deductions if a subsequent one fails', async () => {
		mockStripe.prices.retrieve.mockResolvedValue({ unit_amount: 5000 });
		mockCreditService.getBalance
			.mockResolvedValueOnce(2) // free_hours
			.mockResolvedValueOnce(1); // equipment_credits
		mockCreditService.spendHours.mockResolvedValueOnce(0); // free_hours succeeds
		mockCreditService.deductCredits.mockRejectedValueOnce(new Error('DB error')); // equipment fails
		mockCreditService.returnHours.mockResolvedValue(2);

		await expect(
			checkout({
				...baseOptions,
				lineItems: [
					{ price_data: { currency: 'usd', product: 'prod_x', unit_amount: 5000 }, quantity: 1 }
				],
				eligibleCredits: [
					{ type: 'free_hours', unitValueCents: 1000 },
					{ type: 'equipment_credits', unitValueCents: 500 }
				]
			})
		).rejects.toThrow('DB error');

		// The successful free_hours deduction should be reversed
		expect(mockCreditService.returnHours).toHaveBeenCalledWith(
			'user-1',
			expect.objectContaining({
				spendSource: 'checkout',
				credits: 2,
				source: 'checkout_failed',
				sourceId: undefined
			})
		);
	});

	it('reverses deductions when session creation fails', async () => {
		mockCreditService.getBalance.mockResolvedValue(1); // free_hours
		mockCreditService.spendHours.mockResolvedValue(0);
		mockCreditService.returnHours.mockResolvedValue(1);
		mockStripe.coupons.create.mockResolvedValue({ id: 'coup_1' });
		mockStripe.checkout.sessions.create.mockRejectedValue(new Error('Stripe unavailable'));

		await expect(
			checkout({
				...baseOptions,
				lineItems: [
					{ price_data: { currency: 'usd', product: 'prod_x', unit_amount: 5000 }, quantity: 1 }
				],
				eligibleCredits: [{ type: 'free_hours', unitValueCents: 1000 }]
			})
		).rejects.toThrow('Stripe unavailable');

		// The already-deducted credits must come back — otherwise an aborted
		// checkout silently burns them.
		expect(mockCreditService.returnHours).toHaveBeenCalledWith(
			'user-1',
			expect.objectContaining({
				spendSource: 'checkout',
				credits: 1,
				source: 'checkout_failed',
				sourceId: undefined
			})
		);
		// And the orphaned coupon is cleaned up (best-effort).
		expect(mockStripe.coupons.del).toHaveBeenCalledWith('coup_1');
	});

	it('applies whole credit units only, never burning a unit for a partial discount', async () => {
		// Cart 500¢, unit value 1000¢: flooring applies 0 units — the member
		// pays cash and keeps the credit instead of losing 1000¢ of value for
		// a 500¢ discount.
		mockCreditService.getBalance.mockResolvedValue(3);
		mockStripe.checkout.sessions.create.mockResolvedValue({
			id: 'sess_small',
			client_secret: 'sess_small_secret'
		});

		const result = await checkout({
			...baseOptions,
			lineItems: [
				{ price_data: { currency: 'usd', product: 'prod_x', unit_amount: 500 }, quantity: 1 }
			],
			eligibleCredits: [{ type: 'free_hours', unitValueCents: 1000 }]
		});

		expect(result.paid).toBe(false);
		expect(mockCreditService.spendHours).not.toHaveBeenCalled();
		expect(mockCreditService.deductCredits).not.toHaveBeenCalled();
		expect(mockStripe.coupons.create).not.toHaveBeenCalled();
	});

	it('skips the fee-coverage line for sub-$1 remainders', async () => {
		mockStripe.checkout.sessions.create.mockResolvedValue({
			id: 'sess_tiny',
			client_secret: 'sess_tiny_secret'
		});

		await checkout({
			...baseOptions,
			lineItems: [
				{ price_data: { currency: 'usd', product: 'prod_x', unit_amount: 99 }, quantity: 1 }
			],
			coverFees: true
		});

		const params = mockStripe.checkout.sessions.create.mock.calls[0][0];
		expect(params.line_items).toHaveLength(1);
	});

	it('adds the fee-coverage line at $1 and above', async () => {
		mockStripe.checkout.sessions.create.mockResolvedValue({
			id: 'sess_fee',
			client_secret: 'sess_fee_secret'
		});

		await checkout({
			...baseOptions,
			lineItems: [
				{ price_data: { currency: 'usd', product: 'prod_x', unit_amount: 100 }, quantity: 1 }
			],
			coverFees: true
		});

		const params = mockStripe.checkout.sessions.create.mock.calls[0][0];
		expect(params.line_items).toHaveLength(2);
	});

	it('rejects subscription mode with eligible credits (deduction would never discount)', async () => {
		await expect(
			checkout({
				...baseOptions,
				mode: 'subscription',
				eligibleCredits: [{ type: 'free_hours', unitValueCents: 1000 }]
			})
		).rejects.toThrow(CheckoutValidationError);

		expect(mockCreditService.spendHours).not.toHaveBeenCalled();
		expect(mockCreditService.deductCredits).not.toHaveBeenCalled();
		expect(mockStripe.checkout.sessions.create).not.toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// checkout() — ui_mode
// ---------------------------------------------------------------------------
// Stripe rejects success_url/cancel_url outright in `elements` mode and demands
// return_url instead.
// ---------------------------------------------------------------------------
describe('checkout ui_mode', () => {
	const baseOptions = {
		userId: 'user-1',
		stripeCustomerId: 'cus_123',
		mode: 'payment' as const,
		lineItems: [
			{ price_data: { currency: 'usd', product: 'prod_x', unit_amount: 2500 }, quantity: 1 }
		],
		successUrl: 'https://example.com/success',
		cancelUrl: 'https://example.com/cancel'
	};

	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('sends return_url and no success/cancel URL in elements mode', async () => {
		mockStripe.checkout.sessions.create.mockResolvedValue({
			id: 'cs_elements',
			client_secret: 'cs_elements_secret_abc'
		});

		const result = await checkout(baseOptions);

		// An elements session has no `url` at all; the in-app page is the only place
		// to send the buyer.
		expect(result).toEqual({
			paid: false,
			checkoutUrl: '/checkout/cs_elements',
			sessionId: 'cs_elements',
			clientSecret: 'cs_elements_secret_abc'
		});

		const params = mockStripe.checkout.sessions.create.mock.calls[0][0];
		expect(params.ui_mode).toBe('elements');
		expect(params.return_url).toBe('https://example.com/success');
		expect(params.success_url).toBeUndefined();
		expect(params.cancel_url).toBeUndefined();
	});

	it('carries the cancel destination in metadata, since the session field is rejected', async () => {
		mockStripe.checkout.sessions.create.mockResolvedValue({
			id: 'cs_elements',
			client_secret: 'cs_elements_secret_abc'
		});

		await checkout(baseOptions);

		const params = mockStripe.checkout.sessions.create.mock.calls[0][0];
		expect(params.metadata.cancel_url).toBe('https://example.com/cancel');
	});

	it('keeps the destination charge intact in elements mode', async () => {
		mockStripe.checkout.sessions.create.mockResolvedValue({
			id: 'cs_elements',
			client_secret: 'cs_elements_secret_abc'
		});

		await checkout({
			...baseOptions,
			destinationAccountId: 'acct_band',
			applicationFeeCents: 150
		});

		// `elements` restricts exactly three params — `success_url`, `cancel_url`
		// and `branding_settings` — and `payment_intent_data` is not among them.
		// Record sales pay the band through a destination charge, so this asserts
		// the split is sent.
		const params = mockStripe.checkout.sessions.create.mock.calls[0][0];
		expect(params.ui_mode).toBe('elements');
		expect(params.payment_intent_data.transfer_data).toEqual({ destination: 'acct_band' });
		expect(params.payment_intent_data.application_fee_amount).toBe(150);
	});

	it('offers a member their card on file, and the chance to add one', async () => {
		mockStripe.checkout.sessions.create.mockResolvedValue({
			id: 'cs_elements',
			client_secret: 'cs_elements_secret_abc'
		});

		await checkout({ ...baseOptions, stripeCustomerId: 'cus_member' });

		// Stripe shows a saved card only when `allow_redisplay` is `always`, which
		// no card attached before this was, so all three values are filtered back
		// in. Without it the Element offers nothing but a fresh card entry.
		const params = mockStripe.checkout.sessions.create.mock.calls[0][0];
		expect(params.saved_payment_method_options.allow_redisplay_filters).toEqual([
			'always',
			'limited',
			'unspecified'
		]);
		expect(params.saved_payment_method_options.payment_method_save).toBe('enabled');
	});

	it('does not offer to save a card on a subscription, which always saves one', async () => {
		mockStripe.checkout.sessions.create.mockResolvedValue({
			id: 'cs_sub',
			client_secret: 'cs_sub_secret'
		});

		await checkout({
			...baseOptions,
			mode: 'subscription',
			stripeCustomerId: 'cus_member'
		});

		const params = mockStripe.checkout.sessions.create.mock.calls[0][0];
		expect(params.saved_payment_method_options.payment_method_save).toBeUndefined();
		expect(params.saved_payment_method_options.allow_redisplay_filters).toContain('always');
	});

	it('sends no saved-card options for a guest, who has no customer', async () => {
		mockStripe.checkout.sessions.create.mockResolvedValue({
			id: 'cs_guest',
			client_secret: 'cs_guest_secret'
		});

		await checkout({
			...baseOptions,
			stripeCustomerId: undefined,
			customerEmail: 'guest@example.test'
		});

		const params = mockStripe.checkout.sessions.create.mock.calls[0][0];
		expect(params.saved_payment_method_options).toBeUndefined();
		expect(params.customer_email).toBe('guest@example.test');
	});

	it('throws when an elements session comes back without a client secret', async () => {
		mockStripe.checkout.sessions.create.mockResolvedValue({ id: 'cs_elements' });

		await expect(checkout(baseOptions)).rejects.toThrow(
			'Stripe did not return a checkout client secret'
		);
	});

	it('reverses deducted credits when an elements session fails to create', async () => {
		mockCreditService.getBalance.mockResolvedValue(1);
		mockCreditService.spendHours.mockResolvedValue(0);
		mockStripe.coupons.create.mockResolvedValue({ id: 'coupon_elements' });
		mockStripe.checkout.sessions.create.mockRejectedValue(new Error('stripe down'));

		await expect(
			checkout({
				...baseOptions,
				eligibleCredits: [{ type: 'free_hours', unitValueCents: 1000 }]
			})
		).rejects.toThrow('stripe down');

		expect(mockCreditService.returnHours).toHaveBeenCalled();
		expect(mockStripe.coupons.del).toHaveBeenCalledWith('coupon_elements');
	});
});

// ---------------------------------------------------------------------------
// recordCashPayment()
// ---------------------------------------------------------------------------
describe('recordCashPayment', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('reports payment to Stripe and caches locally', async () => {
		mockStripe.paymentRecords.reportPayment.mockResolvedValue({ id: 'pr_cash_1' });

		const result = await recordCashPayment({
			userId: 'user-1',
			stripeCustomerId: 'cus_123',
			amountCents: 2500,
			metadata: { reservation_id: 'res-5' },
			reference: 'res-5'
		});

		expect(result).toEqual({ paymentRecordId: 'pr_cash_1' });
		expect(mockStripe.paymentRecords.reportPayment).toHaveBeenCalledWith(
			expect.objectContaining({
				amount_requested: { value: 2500, currency: 'usd' },
				metadata: expect.objectContaining({
					reservation_id: 'res-5'
				}),
				customer_details: { customer: 'cus_123' }
			})
		);
		expect(cacheRows()).toEqual([
			{
				id: 'pr_cash_1',
				user_id: 'user-1',
				amount_cents: 2500,
				payment_method: 'Cash',
				status: 'completed'
			}
		]);
	});

	/**
	 * The shape Stripe actually accepts, pinned exactly.
	 *
	 * This call was rejected by the live API on every version tried — `custom`
	 * takes `display_name` *or* `type` and was sent both, and `processor_details`
	 * is required and was absent entirely — which 500'd the request and, on a
	 * loan return, left the loan `checked_out` with the gear already handed back.
	 *
	 * The test above did not catch it and could not have: `objectContaining`
	 * asserts the keys it names and waves through the ones it does not, and a
	 * mocked client agrees with any payload at all. So this asserts the two
	 * sub-objects *exactly*, which is the only form that fails if somebody
	 * reintroduces `custom.type` or drops the processor block.
	 */
	it('sends the payload Stripe accepts: display_name without type, and a processor reference', async () => {
		mockStripe.paymentRecords.reportPayment.mockResolvedValue({ id: 'pr_cash_2' });

		await recordCashPayment({
			userId: 'user-1',
			stripeCustomerId: 'cus_123',
			amountCents: 7000,
			metadata: { equipment_loan_id: 'loan-9' },
			reference: 'loan-9'
		});

		const [payload] = mockStripe.paymentRecords.reportPayment.mock.calls[0];

		expect(payload.payment_method_details).toEqual({
			type: 'custom',
			custom: { display_name: 'Cash' }
		});
		expect(payload.processor_details).toEqual({
			type: 'custom',
			custom: { payment_reference: 'loan-9' }
		});
	});

	it('labels a $0 credit settlement without changing the shape', async () => {
		mockStripe.paymentRecords.reportPayment.mockResolvedValue({ id: 'pr_credits' });

		await recordCashPayment({
			userId: 'user-1',
			stripeCustomerId: 'cus_123',
			amountCents: 0,
			displayName: 'Credits',
			metadata: { reservation_id: 'res-7' },
			reference: 'res-7'
		});

		const [payload] = mockStripe.paymentRecords.reportPayment.mock.calls[0];

		expect(payload.payment_method_details).toEqual({
			type: 'custom',
			custom: { display_name: 'Credits' }
		});
		expect(payload.processor_details.custom.payment_reference).toBe('res-7');
	});
});

// ---------------------------------------------------------------------------
// refund()
// ---------------------------------------------------------------------------
describe('refund', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('refunds card payment and reverses credits', async () => {
		mockStripe.paymentRecords.retrieve.mockResolvedValue({
			amount: { value: 1000 },
			metadata: {
				credits_applied_cents: '2000',
				credits_breakdown: JSON.stringify([{ type: 'free_hours', units: 2, cents: 2000 }])
			}
		});
		mockStripe.paymentRecords.reportRefund.mockResolvedValue({});
		mockCreditService.returnHours.mockResolvedValue(2);

		await refund({
			userId: 'user-1',
			stripePaymentRecordId: 'pr_123'
		});

		expect(mockStripe.paymentRecords.reportRefund).toHaveBeenCalledWith(
			'pr_123',
			expect.objectContaining({ amount: { value: 1000, currency: 'usd' } })
		);
		expect(mockCreditService.returnHours).toHaveBeenCalledWith(
			'user-1',
			expect.objectContaining({
				spendSource: 'checkout',
				credits: 2,
				source: 'refund',
				sourceId: 'pr_123'
			})
		);
	});

	it('only reverses credits for credits-only payment', async () => {
		mockStripe.paymentRecords.retrieve.mockResolvedValue({
			amount: { value: 0 },
			metadata: {
				credits_applied_cents: '3000',
				credits_breakdown: JSON.stringify([{ type: 'free_hours', units: 3, cents: 3000 }])
			}
		});
		mockCreditService.returnHours.mockResolvedValue(3);

		await refund({
			userId: 'user-1',
			stripePaymentRecordId: 'pr_456'
		});

		expect(mockStripe.paymentRecords.reportRefund).not.toHaveBeenCalled();
		expect(mockCreditService.returnHours).toHaveBeenCalledWith(
			'user-1',
			expect.objectContaining({
				spendSource: 'checkout',
				credits: 3,
				source: 'refund',
				sourceId: 'pr_456'
			})
		);
	});

	it('skips credit reversal when no userId provided', async () => {
		mockStripe.paymentRecords.retrieve.mockResolvedValue({
			amount: { value: 1500 },
			metadata: {
				credits_applied_cents: '0',
				credits_breakdown: '[]'
			}
		});
		mockStripe.paymentRecords.reportRefund.mockResolvedValue({});

		await refund({
			stripePaymentRecordId: 'pr_anon'
		});

		expect(mockStripe.paymentRecords.reportRefund).toHaveBeenCalled();
		expect(mockCreditService.returnHours).not.toHaveBeenCalled();
		expect(mockCreditService.addCredits).not.toHaveBeenCalled();
	});

	it('does nothing when no credits and no payment amount', async () => {
		mockStripe.paymentRecords.retrieve.mockResolvedValue({
			amount: { value: 0 },
			metadata: {}
		});

		await refund({
			userId: 'user-1',
			stripePaymentRecordId: 'pr_empty'
		});

		expect(mockStripe.paymentRecords.reportRefund).not.toHaveBeenCalled();
		expect(mockCreditService.returnHours).not.toHaveBeenCalled();
		expect(mockCreditService.addCredits).not.toHaveBeenCalled();
	});

	it('refunds a payment intent via Stripe Refunds API', async () => {
		mockStripe.paymentIntents.retrieve.mockResolvedValue({
			amount: 5000,
			status: 'succeeded',
			metadata: {
				credits_breakdown: JSON.stringify([{ type: 'free_hours', units: 1, cents: 1000 }])
			}
		});
		mockStripe.refunds.create.mockResolvedValue({});
		mockCreditService.returnHours.mockResolvedValue(1);

		await refund({
			userId: 'user-1',
			stripePaymentRecordId: 'pi_abc123'
		});

		expect(mockStripe.refunds.create).toHaveBeenCalledWith({ payment_intent: 'pi_abc123' });
		expect(mockStripe.paymentRecords.retrieve).not.toHaveBeenCalled();
		expect(mockCreditService.returnHours).toHaveBeenCalledWith(
			'user-1',
			expect.objectContaining({
				spendSource: 'checkout',
				credits: 1,
				source: 'refund',
				sourceId: 'pi_abc123'
			})
		);
	});

	it('falls back to checkout session metadata for payment intent credits', async () => {
		mockStripe.paymentIntents.retrieve.mockResolvedValue({
			amount: 3000,
			status: 'succeeded',
			metadata: {}
		});
		mockStripe.refunds.create.mockResolvedValue({});
		mockStripe.checkout.sessions.list.mockResolvedValue({
			data: [
				{
					metadata: {
						credits_breakdown: JSON.stringify([{ type: 'free_hours', units: 2, cents: 2000 }])
					}
				}
			]
		});
		mockCreditService.returnHours.mockResolvedValue(2);

		await refund({
			userId: 'user-1',
			stripePaymentRecordId: 'pi_no_meta'
		});

		expect(mockStripe.checkout.sessions.list).toHaveBeenCalledWith({
			payment_intent: 'pi_no_meta',
			limit: 1
		});
		expect(mockCreditService.returnHours).toHaveBeenCalledWith(
			'user-1',
			expect.objectContaining({
				spendSource: 'checkout',
				credits: 2,
				source: 'refund',
				sourceId: 'pi_no_meta'
			})
		);
	});

	it('skips refund for non-succeeded payment intent', async () => {
		mockStripe.paymentIntents.retrieve.mockResolvedValue({
			amount: 5000,
			status: 'canceled',
			metadata: {}
		});

		await refund({
			stripePaymentRecordId: 'pi_canceled'
		});

		expect(mockStripe.refunds.create).not.toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// cancel()
// ---------------------------------------------------------------------------
describe('cancel', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('reverses optimistically deducted credits', async () => {
		mockStripe.checkout.sessions.retrieve.mockResolvedValue({
			metadata: {
				credits_applied_cents: '1000',
				credits_breakdown: JSON.stringify([{ type: 'free_hours', units: 1, cents: 1000 }])
			}
		});
		mockCreditService.returnHours.mockResolvedValue(1);

		await cancel({
			userId: 'user-1',
			stripeCheckoutSessionId: 'cs_abandoned'
		});

		expect(mockCreditService.returnHours).toHaveBeenCalledWith(
			'user-1',
			expect.objectContaining({
				spendSource: 'checkout',
				credits: 1,
				source: 'cancelled',
				sourceId: 'cs_abandoned'
			})
		);
	});

	it('does nothing when no checkout session ID provided', async () => {
		await cancel({
			userId: 'user-1'
		});

		expect(mockStripe.checkout.sessions.retrieve).not.toHaveBeenCalled();
		expect(mockCreditService.returnHours).not.toHaveBeenCalled();
		expect(mockCreditService.addCredits).not.toHaveBeenCalled();
	});

	it('does not reverse credits when the session completed (it was paid, not abandoned)', async () => {
		mockStripe.checkout.sessions.retrieve.mockResolvedValue({
			status: 'complete',
			metadata: {
				credits_applied_cents: '2000',
				credits_breakdown: JSON.stringify([{ type: 'free_hours', units: 2, cents: 2000 }])
			}
		});

		await cancel({ userId: 'user-1', stripeCheckoutSessionId: 'cs_done' });

		expect(mockCreditService.returnHours).not.toHaveBeenCalled();
		expect(mockCreditService.addCredits).not.toHaveBeenCalled();
	});

	it('does nothing when no credits were deducted', async () => {
		mockStripe.checkout.sessions.retrieve.mockResolvedValue({
			metadata: { credits_applied_cents: '0' }
		});

		await cancel({
			userId: 'user-1',
			stripeCheckoutSessionId: 'cs_no_credits'
		});

		expect(mockCreditService.returnHours).not.toHaveBeenCalled();
		expect(mockCreditService.addCredits).not.toHaveBeenCalled();
	});

	it('skips credit reversal when no userId', async () => {
		mockStripe.checkout.sessions.retrieve.mockResolvedValue({
			metadata: {
				credits_breakdown: JSON.stringify([{ type: 'free_hours', units: 1, cents: 1000 }])
			}
		});

		await cancel({
			stripeCheckoutSessionId: 'cs_anon'
		});

		expect(mockCreditService.returnHours).not.toHaveBeenCalled();
		expect(mockCreditService.addCredits).not.toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// refund() idempotency — JAVASCRIPT-SVELTEKIT-29
// ---------------------------------------------------------------------------
// Staff Refund and staff Cancel are separate actions and both reach refund().
// Refund-then-Cancel called Stripe twice; the second raised "Charge ... has
// already been refunded" *after* cancel() had flipped the reservation to
// cancelled, leaving it with credits un-reversed and no cancellation event.
describe('refund idempotency', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('does nothing when the payment is already marked refunded', async () => {
		seedCache('pi_abc123', 'refunded');

		await refund({ userId: 'user-1', stripePaymentRecordId: 'pi_abc123' });

		expect(mockStripe.paymentIntents.retrieve).not.toHaveBeenCalled();
		expect(mockStripe.refunds.create).not.toHaveBeenCalled();
		// Critically, credits are not reversed a second time — reverseDeductions
		// has no dedupe of its own, so this would double-credit the member.
		expect(mockCreditService.returnHours).not.toHaveBeenCalled();
		expect(mockCreditService.addCredits).not.toHaveBeenCalled();
	});

	it('does not re-refund a charge Stripe already refunded in full', async () => {
		mockStripe.paymentIntents.retrieve.mockResolvedValue({
			id: 'pi_abc123',
			amount: 5000,
			// A PaymentIntent stays `succeeded` after a refund and its `amount` is
			// never decremented, so only the charge reveals the refund.
			status: 'succeeded',
			metadata: {},
			latest_charge: { amount_captured: 5000, amount_refunded: 5000 }
		});

		await refund({ stripePaymentRecordId: 'pi_abc123' });

		expect(mockStripe.refunds.create).not.toHaveBeenCalled();
	});

	it('marks the cached payment refunded, so a second call is a no-op', async () => {
		seedCache('pi_abc123', 'completed');
		seedCache('pi_other', 'completed');
		mockStripe.paymentIntents.retrieve.mockResolvedValue({
			id: 'pi_abc123',
			amount: 5000,
			status: 'succeeded',
			metadata: {},
			latest_charge: { amount_captured: 5000, amount_refunded: 0 }
		});
		mockStripe.refunds.create.mockResolvedValue({});

		await refund({ stripePaymentRecordId: 'pi_abc123' });
		await refund({ stripePaymentRecordId: 'pi_abc123' });

		expect(mockStripe.refunds.create).toHaveBeenCalledTimes(1);
		expect(
			cacheRows().map((r) => [(r as { id: string }).id, (r as { status: string }).status])
		).toEqual([
			['pi_abc123', 'refunded'],
			['pi_other', 'completed']
		]);
	});

	it('still refunds when the charge has an outstanding amount', async () => {
		mockStripe.paymentIntents.retrieve.mockResolvedValue({
			id: 'pi_abc123',
			amount: 5000,
			status: 'succeeded',
			metadata: {},
			latest_charge: { amount_captured: 5000, amount_refunded: 0 }
		});
		mockStripe.refunds.create.mockResolvedValue({});

		await refund({ stripePaymentRecordId: 'pi_abc123' });

		expect(mockStripe.refunds.create).toHaveBeenCalledWith({ payment_intent: 'pi_abc123' });
	});
});
