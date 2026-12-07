import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('$app/env/private', async () =>
	(await import('#lib/testing/env-mock.js')).envMock({ STRIPE_SECRET_KEY: 'sk_test_request_spec' })
);

const requests = vi.hoisted(
	() => [] as { url: URL; method: string; headers: Headers; body: URLSearchParams }[]
);

/**
 * The real SDK, built the way `createStripeGateway` builds it, with only its
 * transport replaced: every call is recorded and answered with an empty object,
 * so what is asserted is the request the SDK would put on the wire.
 */
vi.mock('stripe', async (importOriginal) => {
	const original = await importOriginal<typeof import('stripe')>();
	const Real = original.default;
	const recordingFetch = async (url: string | URL, init?: RequestInit) => {
		requests.push({
			url: new URL(url.toString()),
			method: init?.method ?? 'GET',
			headers: new Headers(init?.headers),
			body: new URLSearchParams(String(init?.body ?? ''))
		});
		return new Response(JSON.stringify({ id: 'obj_1', object: 'list', data: [] }), {
			status: 200,
			headers: { 'content-type': 'application/json' }
		});
	};
	class Recording extends Real {
		constructor(key: string, config?: ConstructorParameters<typeof Real>[1]) {
			super(key, {
				...config,
				httpClient: Real.createFetchHttpClient(recordingFetch as typeof fetch)
			});
		}
	}
	return { ...original, default: Recording };
});

const { createStripeGateway } = await import('./stripe-gateway');

describe('stripe gateway request shape', () => {
	beforeEach(() => {
		requests.length = 0;
	});

	it('posts a balance transaction to the customer with its idempotency key', async () => {
		await createStripeGateway().customers.createBalanceTransaction(
			'cus_1',
			{ amount: -2500, currency: 'usd', description: 'Gift', metadata: { gift_id: 'g1' } },
			{ idempotencyKey: 'gift-credit:g1' }
		);
		const [request] = requests;
		expect(request.method).toBe('POST');
		expect(request.url.pathname).toBe('/v1/customers/cus_1/balance_transactions');
		expect(request.headers.get('Idempotency-Key')).toBe('gift-credit:g1');
		expect(request.body.get('amount')).toBe('-2500');
		expect(request.body.get('currency')).toBe('usd');
		expect(request.body.get('metadata[gift_id]')).toBe('g1');
	});

	it('retrieves a customer by id with a GET and no idempotency key', async () => {
		await createStripeGateway().customers.retrieve('cus_1');
		const [request] = requests;
		expect(request.method).toBe('GET');
		expect(request.url.pathname).toBe('/v1/customers/cus_1');
		expect(request.headers.has('Idempotency-Key')).toBe(false);
	});

	it('creates a subscription with its end date, quantity and idempotency key', async () => {
		await createStripeGateway().subscriptions.create(
			{
				customer: 'cus_1',
				items: [
					{
						quantity: 5,
						price_data: {
							currency: 'usd',
							product: 'prod_1',
							unit_amount: 500,
							recurring: { interval: 'month' }
						}
					}
				],
				cancel_at: 1900000000,
				collection_method: 'charge_automatically',
				metadata: { subscription_type: 'contribution', gift_id: 'g1' }
			},
			{ idempotencyKey: 'gift-sub:g1' }
		);
		const [request] = requests;
		expect(request.method).toBe('POST');
		expect(request.url.pathname).toBe('/v1/subscriptions');
		expect(request.headers.get('Idempotency-Key')).toBe('gift-sub:g1');
		expect(request.body.get('customer')).toBe('cus_1');
		expect(request.body.get('items[0][quantity]')).toBe('5');
		expect(request.body.get('items[0][price_data][unit_amount]')).toBe('500');
		expect(request.body.get('cancel_at')).toBe('1900000000');
		expect(request.body.get('collection_method')).toBe('charge_automatically');
		expect(request.body.get('metadata[gift_id]')).toBe('g1');
	});

	it('cancels a subscription with a DELETE to its own path', async () => {
		await createStripeGateway().subscriptions.cancel('sub_1');
		const [request] = requests;
		expect(request.method).toBe('DELETE');
		expect(request.url.pathname).toBe('/v1/subscriptions/sub_1');
	});
});
