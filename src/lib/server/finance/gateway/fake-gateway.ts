import type Stripe from 'stripe';
import type { PaymentGateway } from './types';
import {
	fakeCharge,
	fakeCheckoutSession,
	fakeCoupon,
	fakeCustomer,
	fakeId,
	fakeInvoice,
	fakePaymentIntent,
	fakePaymentMethod,
	fakePaymentRecord,
	fakePrice,
	fakeProduct,
	fakeRefund,
	fakeSetupIntent,
	fakeSubscription,
	nowSeconds
} from './fixtures';

/**
 * An in-memory stand-in for Stripe, because Stripe's own guidance rules out
 * driving the real thing from a suite and `stripe-mock` is stateless — see
 * `docs/architecture/overview.md#money-orientation`. State lives for the life of the
 * worker isolate, which is what makes an end-to-end run possible: create a
 * session on one request, complete it on another, read the row on a third.
 */

// ---------------------------------------------------------------------------
// Stripe response plumbing
// ---------------------------------------------------------------------------

function respond<T>(body: T): Stripe.Response<T> {
	return {
		...body,
		lastResponse: { headers: {}, requestId: fakeId('req'), statusCode: 200 }
	};
}

function listOf<T>(data: T[]): Stripe.ApiListPromise<T> {
	const promise = Promise.resolve(
		respond<Stripe.ApiList<T>>({ object: 'list', data, has_more: false, url: '' })
	);
	let cursor = 0;
	const extras = {
		next: async (): Promise<IteratorResult<T>> =>
			cursor < data.length
				? { value: data[cursor++], done: false }
				: { value: undefined as unknown as T, done: true },
		[Symbol.asyncIterator]() {
			return this as AsyncIterableIterator<T>;
		},
		autoPagingEach: async (handler: (item: T) => boolean | void | Promise<boolean | void>) => {
			for (const item of data) {
				if ((await handler(item)) === false) break;
			}
		},
		autoPagingToArray: async () => [...data]
	};
	return Object.assign(promise, extras) as unknown as Stripe.ApiListPromise<T>;
}

/** Stripe rejects unknown ids with a 404-shaped error; mirror that, not `undefined`. */
function notFound(resource: string, id: string): never {
	const err = new Error(`No such ${resource}: '${id}'`);
	err.name = 'StripeInvalidRequestError';
	throw err;
}

/** The one Location the fake knows: what the door uses when no real one is configured. */
export const FAKE_TERMINAL_LOCATION_ID = 'tml_fake_door';

/** The one smart reader the fake knows, standing in for the practice room's S700. */
export const FAKE_TERMINAL_READER_ID = 'tmr_fake_practice_room';

/** A Stripe API error carries a machine `code`; the reader errors are told apart by it. */
function stripeError(code: string, message: string): never {
	const err = Object.assign(new Error(message), {
		name: 'StripeInvalidRequestError',
		type: 'invalid_request_error',
		code,
		statusCode: 400
	});
	throw err;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

interface FakeStore {
	sessions: Map<string, Stripe.Checkout.Session>;
	/** Line items are not part of the session object unless expanded; kept aside for completion. */
	sessionIntentMetadata: Map<string, Stripe.MetadataParam>;
	paymentIntents: Map<string, Stripe.PaymentIntent>;
	paymentRecords: Map<string, Stripe.PaymentRecord>;
	subscriptions: Map<string, Stripe.Subscription>;
	invoices: Map<string, Stripe.Invoice>;
	customers: Map<string, Stripe.Customer>;
	balanceTransactions: Map<string, Stripe.CustomerBalanceTransaction>;
	products: Map<string, Stripe.Product>;
	prices: Map<string, Stripe.Price>;
	coupons: Map<string, Stripe.Coupon>;
	accounts: Map<string, Stripe.Account>;
	paymentMethods: Map<string, Stripe.PaymentMethod>;
	setupIntents: Map<string, Stripe.SetupIntent>;
	readers: Map<string, Stripe.Terminal.Reader>;
	/** Idempotency key → the object it first created, as Stripe replays a repeated key. */
	idempotencyKeys: Map<string, string>;
}

const store: FakeStore = {
	sessions: new Map(),
	sessionIntentMetadata: new Map(),
	paymentIntents: new Map(),
	paymentRecords: new Map(),
	subscriptions: new Map(),
	invoices: new Map(),
	customers: new Map(),
	balanceTransactions: new Map(),
	products: new Map(),
	prices: new Map(),
	coupons: new Map(),
	accounts: new Map(),
	paymentMethods: new Map(),
	setupIntents: new Map(),
	readers: new Map(),
	idempotencyKeys: new Map()
};

/** Customers whose seeded card and history have already been materialised. */
const seeded = new Set<string>();

/** Drop all state. For specs — an e2e run relies on state surviving between requests. */
export function resetFakeGateway(): void {
	for (const map of Object.values(store)) map.clear();
	seeded.clear();
}

// ---------------------------------------------------------------------------
// Pricing
// ---------------------------------------------------------------------------

function lineItemAmount(item: Stripe.Checkout.SessionCreateParams.LineItem): number {
	const quantity = item.quantity ?? 1;
	if (item.price_data?.unit_amount != null) return item.price_data.unit_amount * quantity;
	if (item.price) {
		const price = store.prices.get(item.price);
		return (price?.unit_amount ?? 0) * quantity;
	}
	return 0;
}

function discountAmount(discounts: Stripe.Checkout.SessionCreateParams.Discount[] = []): number {
	return discounts.reduce((sum, discount) => {
		const coupon = discount.coupon ? store.coupons.get(discount.coupon) : undefined;
		return sum + (coupon?.amount_off ?? 0);
	}, 0);
}

/**
 * Where the fake sends the customer instead of `checkout.stripe.com`. The origin
 * comes from the caller's return URL, so the fake follows the app around ports
 * and preview hosts unconfigured. It is the same `/checkout/<session>` an
 * `elements` session uses — that page picks the Payment Element or the
 * card-number form off the live driver, so both land in the same place.
 */
function fakeCheckoutUrl(params: Stripe.Checkout.SessionCreateParams, sessionId: string): string {
	const reference = params.success_url ?? params.return_url ?? params.cancel_url;
	const origin = reference ? new URL(reference).origin : '';
	return `${origin}/checkout/${sessionId}`;
}

// ---------------------------------------------------------------------------
// Seeded customers
// ---------------------------------------------------------------------------

/**
 * A `pi_seed_…` or `pr_seed_…` id is a payment the seed wrote onto a row, so a
 * seeded payment can be refunded locally (#2835). The seed's amount is not
 * known here; zero means a refund reports nothing back to the store.
 */
function materialiseSeedPayment(id: string): void {
	if (id.startsWith('pi_seed_') && !store.paymentIntents.has(id)) {
		store.paymentIntents.set(id, fakePaymentIntent({ id }));
	}
	if (id.startsWith('pr_seed_') && !store.paymentRecords.has(id)) {
		store.paymentRecords.set(
			id,
			fakePaymentRecord({
				id,
				amount: { value: 0, currency: 'usd' } as Stripe.PaymentRecord.Amount
			})
		);
	}
}

/**
 * A `cus_seed_…` customer has a card and a billing history; it just does not
 * exist in Stripe. Without this every billing surface renders empty for a
 * seeded member. Materialised into the store on first read rather than
 * synthesized on the way out, so detaching and re-defaulting work for real.
 * Keyed on the seed's prefix and nothing an e2e fixture uses.
 */
function materialiseSeedCustomer(customerId: string | undefined): void {
	if (!customerId?.startsWith('cus_seed')) return;
	if (seeded.has(customerId)) return;
	seeded.add(customerId);

	const card = fakePaymentMethod({
		id: `pm_seed_${customerId.slice(-8)}`,
		customer: customerId,
		card: {
			brand: 'visa',
			last4: '4242',
			exp_month: 8,
			exp_year: new Date().getUTCFullYear() + 3
		} as Stripe.PaymentMethod.Card
	});
	store.paymentMethods.set(card.id, card);

	const subscriptionId = `sub_seed_${customerId.slice(-8)}`;
	if (!store.subscriptions.has(subscriptionId)) {
		store.subscriptions.set(
			subscriptionId,
			fakeSubscription({
				id: subscriptionId,
				customer: customerId,
				default_payment_method: card.id
			})
		);
	}

	// Six months back, on the same day each month, at a steady $25 — the shape a
	// contribution actually has, so the history reads like one rather than like
	// six rows of noise.
	const month = 30 * 24 * 60 * 60;
	for (let ago = 0; ago < 6; ago++) {
		const id = `in_seed_${customerId.slice(-8)}_${ago}`;
		store.invoices.set(
			id,
			fakeInvoice({
				id,
				customer: customerId,
				subscription: subscriptionId,
				created: nowSeconds() - ago * month,
				amount_paid: 2500,
				total: 2500,
				status: 'paid',
				hosted_invoice_url: `https://invoice.fake.test/${id}`,
				invoice_pdf: `https://invoice.fake.test/${id}.pdf`
			} as Partial<Stripe.Invoice>)
		);
	}
}

// ---------------------------------------------------------------------------
// The smart reader
// ---------------------------------------------------------------------------

/** Online and idle until something is put on it, as the S700 sits on its dock. */
function reader(id: string): Stripe.Terminal.Reader {
	const existing = store.readers.get(id);
	if (existing) return existing;
	if (id !== FAKE_TERMINAL_READER_ID) notFound('terminal reader', id);
	const fresh = {
		id,
		object: 'terminal.reader',
		action: null,
		device_type: 'simulated_stripe_s700',
		label: 'Practice room',
		location: FAKE_TERMINAL_LOCATION_ID,
		livemode: false,
		metadata: {},
		serial_number: 'fake-s700',
		status: 'online',
		ip_address: null,
		last_seen_at: Date.now(),
		device_sw_version: null
	} as unknown as Stripe.Terminal.Reader;
	store.readers.set(id, fresh);
	return fresh;
}

function setAction(id: string, action: Partial<Stripe.Terminal.Reader.Action> | null) {
	const current = reader(id);
	const updated = {
		...current,
		action: action && {
			api_error: null,
			failure_code: null,
			failure_message: null,
			type: 'process_payment_intent',
			status: 'in_progress',
			...current.action,
			...action
		}
	} as Stripe.Terminal.Reader;
	store.readers.set(id, updated);
	return updated;
}

/** What `presentPaymentMethod` does to the waiting intent: pay it, or decline it. */
function presentCard(readerId: string, number: string | undefined): Stripe.Terminal.Reader {
	const action = reader(readerId).action;
	const pending = action?.status === 'in_progress' ? action.process_payment_intent : undefined;
	if (!pending) stripeError('terminal_reader_no_action', 'The reader has nothing to pay');
	const intentId =
		typeof pending.payment_intent === 'string' ? pending.payment_intent : pending.payment_intent.id;

	if (number && outcomeForCard(number) !== 'succeed') {
		const intent = store.paymentIntents.get(intentId) ?? notFound('payment_intent', intentId);
		store.paymentIntents.set(intentId, {
			...intent,
			status: 'requires_payment_method',
			last_payment_error: {
				type: 'card_error',
				code: 'card_declined',
				message: 'Your card was declined.'
			} as Stripe.PaymentIntent.LastPaymentError
		});
		return setAction(readerId, {
			status: 'failed',
			failure_code: 'card_declined',
			failure_message: 'Your card was declined.'
		});
	}
	completeFakeTerminalPayment(intentId);
	return setAction(readerId, { status: 'succeeded' });
}

// ---------------------------------------------------------------------------
// The gateway
// ---------------------------------------------------------------------------

/** What a repeated idempotency key first created, which Stripe returns again. */
function replayed<T>(key: string | undefined, objects: Map<string, T>): T | undefined {
	const id = key ? store.idempotencyKeys.get(key) : undefined;
	return id ? objects.get(id) : undefined;
}

function remember(key: string | undefined, id: string): void {
	if (key) store.idempotencyKeys.set(key, id);
}

/** A live customer by id; a `cus_seed_…` id the seed says exists is minted on first use. */
function customerOrNotFound(id: string): Stripe.Customer {
	const existing = store.customers.get(id);
	if (existing) return existing;
	if (!id.startsWith('cus_seed')) notFound('customer', id);
	const seededCustomer = fakeCustomer({ id, balance: 0 });
	store.customers.set(id, seededCustomer);
	return seededCustomer;
}

export function createFakeGateway(): PaymentGateway {
	return {
		/**
		 * Connect, standing in far enough for a band to be "onboarded" locally.
		 *
		 * `charges_enabled` / `payouts_enabled` come back true immediately: what
		 * they gate — whether a record can be sold — is what the seed and the suite
		 * need to reach. The real Express flow takes a human through Stripe's
		 * hosted onboarding, so the link here goes nowhere and is never followed.
		 */
		accounts: {
			create: async (params, options) => {
				const replay = replayed(options?.idempotencyKey, store.accounts);
				if (replay) return respond(replay);
				const account = {
					id: fakeId('acct'),
					object: 'account',
					created: nowSeconds(),
					type: params?.type ?? 'express',
					business_type: params?.business_type ?? null,
					charges_enabled: true,
					payouts_enabled: true,
					details_submitted: true,
					email: params?.email ?? null,
					metadata: (params?.metadata as Record<string, string>) ?? {}
				} as Stripe.Account;
				store.accounts.set(account.id, account);
				remember(options?.idempotencyKey, account.id);
				return respond(account);
			},
			retrieve: (async (id?: string) => {
				const account = typeof id === 'string' ? store.accounts.get(id) : undefined;
				if (!account) throw new Error(`No such account: ${id}`);
				return respond(account);
			}) as PaymentGateway['accounts']['retrieve'],
			createLoginLink: (async (id: string) =>
				respond({
					object: 'login_link',
					created: nowSeconds(),
					url: `https://connect.fake.test/express/${id}`
				} as Stripe.LoginLink)) as PaymentGateway['accounts']['createLoginLink']
		},

		accountLinks: {
			create: async (params) =>
				respond({
					object: 'account_link',
					created: nowSeconds(),
					expires_at: nowSeconds() + 300,
					url: params?.refresh_url ?? 'https://connect.fake.test/onboarding'
				} as Stripe.AccountLink)
		},

		checkout: {
			sessions: {
				create: async (params) => {
					const lineItems = params?.line_items ?? [];
					const subtotal = lineItems.reduce((sum, item) => sum + lineItemAmount(item), 0);
					const discount = discountAmount(params?.discounts ?? undefined);
					const id = fakeId('cs');
					const session = fakeCheckoutSession({
						id,
						mode: params?.mode ?? 'payment',
						ui_mode: params?.ui_mode ?? 'hosted_page',
						amount_subtotal: subtotal,
						amount_total: Math.max(0, subtotal - discount),
						metadata: (params?.metadata as Record<string, string>) ?? {},
						customer: (params?.customer as string) ?? null,
						customer_email: params?.customer_email ?? null,
						success_url: params?.success_url ?? null,
						cancel_url: params?.cancel_url ?? null,
						return_url: params?.return_url ?? undefined,
						client_secret: `${id}_secret_fake`,
						url: fakeCheckoutUrl(params ?? {}, id)
					});
					store.sessions.set(id, session);
					if (params?.payment_intent_data?.metadata) {
						store.sessionIntentMetadata.set(id, params.payment_intent_data.metadata);
					}
					return respond(session);
				},

				retrieve: async (id) => {
					const session = store.sessions.get(id);
					return session ? respond(session) : notFound('checkout session', id);
				},

				list: (params) => {
					const all = [...store.sessions.values()];
					const paymentIntent = params?.payment_intent;
					const matched = paymentIntent
						? all.filter((s) => s.payment_intent === paymentIntent)
						: all;
					return listOf(matched.slice(0, params?.limit ?? matched.length));
				}
			}
		},

		coupons: {
			create: async (params) => {
				const coupon = fakeCoupon({
					amount_off: params?.amount_off ?? null,
					currency: params?.currency ?? null,
					max_redemptions: params?.max_redemptions ?? null,
					name: params?.name ?? null
				});
				store.coupons.set(coupon.id, coupon);
				return respond(coupon);
			},
			del: async (id) => {
				store.coupons.delete(id);
				return respond({ id, object: 'coupon', deleted: true } as Stripe.DeletedCoupon);
			}
		},

		customers: {
			create: async (params, options) => {
				const replay = replayed(options?.idempotencyKey, store.customers);
				if (replay) return respond(replay);
				const customer = fakeCustomer({
					email: params?.email ?? null,
					name: params?.name ?? null,
					balance: 0,
					metadata: (params?.metadata as Record<string, string>) ?? {}
				});
				store.customers.set(customer.id, customer);
				remember(options?.idempotencyKey, customer.id);
				return respond(customer);
			},
			// A `cus_seed_…` id is a customer the seed says exists, so it updates
			// rather than 404ing the way an id nothing minted does.
			update: (async (id: string, params?: Stripe.CustomerUpdateParams) => {
				const existing =
					store.customers.get(id) ??
					(id.startsWith('cus_seed') ? fakeCustomer({ id }) : notFound('customer', id));
				const updated = {
					...existing,
					...(params?.email !== undefined && { email: params.email || null }),
					...(params?.name !== undefined && { name: params.name || null })
				};
				store.customers.set(id, updated);
				return respond(updated);
			}) as PaymentGateway['customers']['update'],
			retrieve: (async (id: string) => {
				materialiseSeedCustomer(id);
				return respond(customerOrNotFound(id));
			}) as PaymentGateway['customers']['retrieve'],
			// A negative amount credits the customer, as Stripe defines it. The key
			// replays the first transaction untouched, so a retry credits once.
			createBalanceTransaction: async (id, params, options) => {
				const replay = replayed(options?.idempotencyKey, store.balanceTransactions);
				if (replay) return respond(replay);
				const customer = customerOrNotFound(id);
				const endingBalance = (customer.balance ?? 0) + params.amount;
				const transaction = {
					id: fakeId('cbtxn'),
					object: 'customer_balance_transaction',
					amount: params.amount,
					created: nowSeconds(),
					credit_note: null,
					currency: params.currency,
					customer: id,
					description: params.description ?? null,
					ending_balance: endingBalance,
					invoice: null,
					livemode: false,
					metadata: (params.metadata as Record<string, string>) ?? {},
					type: 'adjustment'
				} as Stripe.CustomerBalanceTransaction;
				store.balanceTransactions.set(transaction.id, transaction);
				store.customers.set(id, { ...customer, balance: endingBalance });
				remember(options?.idempotencyKey, transaction.id);
				return respond(transaction);
			}
		},

		// Nothing seeds a balance transaction, so the fake reconciles a window to
		// zero against a ledger that is also empty under this driver. That is the
		// honest answer offline; the live driver is the only place the comparison
		// means anything.
		balanceTransactions: {
			list: () => listOf([] as Stripe.BalanceTransaction[])
		},

		invoices: {
			list: (params) => {
				materialiseSeedCustomer(params?.customer as string | undefined);
				const matched = [...store.invoices.values()].filter(
					(invoice) =>
						(!params?.customer || invoice.customer === params.customer) &&
						(!params?.status || invoice.status === params.status)
				);
				return listOf(matched);
			}
		},

		paymentIntents: {
			retrieve: async (id: string) => {
				materialiseSeedPayment(id);
				const intent = store.paymentIntents.get(id);
				return intent ? respond(intent) : notFound('payment_intent', id);
			},
			// Only the door and the reader create an intent directly; everything
			// online goes through a Checkout Session. It waits for a tap, as a real
			// one does, and a repeated idempotency key returns the first intent.
			create: async (params, options) => {
				const key = options?.idempotencyKey;
				const replay = key ? store.idempotencyKeys.get(key) : undefined;
				if (replay) return respond(store.paymentIntents.get(replay)!);
				const id = fakeId('pi');
				if (key) store.idempotencyKeys.set(key, id);
				const intent = fakePaymentIntent({
					id,
					amount: params.amount,
					currency: params.currency,
					status: 'requires_payment_method',
					payment_method_types: params.payment_method_types ?? ['card'],
					capture_method: params.capture_method ?? 'automatic',
					client_secret: `${id}_secret_fake`,
					metadata: (params.metadata as Record<string, string>) ?? {}
				});
				store.paymentIntents.set(id, intent);
				return respond(intent);
			},
			cancel: (async (id: string) => {
				const intent = store.paymentIntents.get(id);
				if (!intent) return notFound('payment_intent', id);
				const cancelled: Stripe.PaymentIntent = { ...intent, status: 'canceled' };
				store.paymentIntents.set(id, cancelled);
				return respond(cancelled);
			}) as PaymentGateway['paymentIntents']['cancel'],
			list: (params) => {
				const created = params?.created;
				const gte = typeof created === 'object' ? (created.gte ?? 0) : (created ?? 0);
				const matched = [...store.paymentIntents.values()].filter((i) => i.created >= gte);
				return listOf(matched.slice(0, params?.limit ?? matched.length));
			}
		},

		paymentMethods: {
			list: (params) => {
				materialiseSeedCustomer(params?.customer);
				return listOf(
					[...store.paymentMethods.values()].filter(
						(pm) =>
							(!params?.customer || pm.customer === params.customer) &&
							(!params?.type || pm.type === params.type)
					)
				);
			},
			update: (async (id: string, params?: Stripe.PaymentMethodUpdateParams) => {
				const method = store.paymentMethods.get(id);
				if (!method) notFound('payment method', id);
				const updated = {
					...method,
					...(params?.allow_redisplay && { allow_redisplay: params.allow_redisplay })
				};
				store.paymentMethods.set(id, updated);
				return respond(updated);
			}) as PaymentGateway['paymentMethods']['update'],
			detach: (async (id: string) => {
				const method = store.paymentMethods.get(id);
				if (!method) notFound('payment method', id);
				// Stripe returns the method with `customer` cleared rather than
				// deleting it, and a second detach of the same id is an error — so
				// the row stays, unattached.
				const detached = { ...method, customer: null };
				store.paymentMethods.set(id, detached);
				return respond(detached);
			}) as PaymentGateway['paymentMethods']['detach']
		},

		paymentRecords: {
			reportPayment: async (params) => {
				const record = fakePaymentRecord({
					amount: {
						value: params?.amount_requested?.value ?? 0,
						currency: params?.amount_requested?.currency ?? 'usd'
					} as Stripe.PaymentRecord.Amount,
					metadata: (params?.metadata as Record<string, string>) ?? {}
				});
				store.paymentRecords.set(record.id, record);
				return respond(record);
			},
			reportRefund: async (id) => {
				materialiseSeedPayment(id);
				const record = store.paymentRecords.get(id);
				if (!record) return notFound('payment_record', id);
				const refunded = {
					...record,
					amount_refunded: record.amount
				} as Stripe.PaymentRecord;
				store.paymentRecords.set(id, refunded);
				return respond(refunded);
			},
			retrieve: async (id: string) => {
				materialiseSeedPayment(id);
				const record = store.paymentRecords.get(id);
				return record ? respond(record) : notFound('payment_record', id);
			}
		},

		prices: {
			retrieve: async (id: string) => {
				const price = store.prices.get(id) ?? fakePrice({ id });
				store.prices.set(price.id, price);
				return respond(price);
			}
		},

		products: {
			list: (params) => {
				const matched = [...store.products.values()].filter(
					(product) => params?.active === undefined || product.active === params.active
				);
				return listOf(matched);
			},
			create: async (params) => {
				const product = fakeProduct({
					name: params?.name ?? 'Fake product',
					description: params?.description ?? null,
					metadata: (params?.metadata as Record<string, string>) ?? {}
				});
				store.products.set(product.id, product);
				return respond(product);
			},
			update: async (id, params) => {
				const existing = store.products.get(id) ?? fakeProduct({ id });
				const updated: Stripe.Product = {
					...existing,
					...(params?.name !== undefined && { name: params.name }),
					...(params?.description !== undefined && { description: params.description ?? null }),
					updated: nowSeconds()
				};
				store.products.set(id, updated);
				return respond(updated);
			}
		},

		refunds: {
			create: async (params) => {
				const intentId =
					typeof params?.payment_intent === 'string' ? params.payment_intent : undefined;
				const intent = intentId ? store.paymentIntents.get(intentId) : undefined;
				const amount = params?.amount ?? intent?.amount ?? 0;
				if (intent && intentId) {
					const charge =
						typeof intent.latest_charge === 'object' && intent.latest_charge
							? intent.latest_charge
							: fakeCharge({ amount, amount_captured: amount });
					store.paymentIntents.set(intentId, {
						...intent,
						latest_charge: { ...charge, amount_refunded: amount }
					});
				}
				return respond(fakeRefund({ amount, payment_intent: intentId ?? null }));
			}
		},

		setupIntents: {
			create: async (params) => {
				const intent = fakeSetupIntent({
					customer: (params?.customer as string) ?? null,
					usage: params?.usage ?? 'off_session',
					metadata: (params?.metadata as Record<string, string>) ?? {}
				});
				store.setupIntents.set(intent.id, intent);
				return respond(intent);
			},
			retrieve: (async (id?: string) => {
				const intent = typeof id === 'string' ? store.setupIntents.get(id) : undefined;
				if (!intent) notFound('setup intent', String(id));
				return respond(intent);
			}) as PaymentGateway['setupIntents']['retrieve']
		},

		terminal: {
			connectionTokens: {
				create: async (params) =>
					respond({
						object: 'terminal.connection_token',
						secret: `pst_test_${fakeId('tok')}`,
						location: params?.location
					} as Stripe.Terminal.ConnectionToken)
			},
			locations: {
				retrieve: (async (id: string) =>
					id === FAKE_TERMINAL_LOCATION_ID
						? respond({
								id,
								object: 'terminal.location',
								display_name: 'Corvallis Music Collective',
								livemode: false,
								metadata: {}
							} as unknown as Stripe.Terminal.Location)
						: notFound(
								'terminal location',
								id
							)) as PaymentGateway['terminal']['locations']['retrieve']
			},
			readers: {
				retrieve: (async (id: string) =>
					respond(reader(id))) as PaymentGateway['terminal']['readers']['retrieve'],
				processPaymentIntent: async (id, params) => {
					const current = reader(id);
					if (current.status === 'offline') {
						stripeError('terminal_reader_offline', 'The reader is offline');
					}
					if (!store.paymentIntents.has(params.payment_intent)) {
						notFound('payment_intent', params.payment_intent);
					}
					if (current.action?.status === 'in_progress') {
						stripeError('terminal_reader_busy', 'The reader is busy');
					}
					return respond(
						setAction(id, {
							type: 'process_payment_intent',
							status: 'in_progress',
							failure_code: null,
							failure_message: null,
							process_payment_intent: {
								payment_intent: params.payment_intent,
								process_config: params.process_config
							} as Stripe.Terminal.Reader.Action.ProcessPaymentIntent
						})
					);
				},
				cancelAction: (async (id: string) => {
					const current = reader(id);
					if (current.action?.status !== 'in_progress') return respond(current);
					return respond(
						setAction(id, {
							status: 'failed',
							failure_code: 'canceled',
							failure_message: 'The action was canceled'
						})
					);
				}) as PaymentGateway['terminal']['readers']['cancelAction']
			}
		},

		testHelpers: {
			terminal: {
				readers: {
					presentPaymentMethod: async (id, params) =>
						respond(presentCard(id, params?.card_present?.number))
				}
			}
		},

		subscriptions: {
			list: (params) => {
				materialiseSeedCustomer(params?.customer);
				const matched = [...store.subscriptions.values()].filter(
					(subscription) =>
						(!params?.customer || subscription.customer === params.customer) &&
						(!params?.status || params.status === 'all' || subscription.status === params.status)
				);
				return listOf(matched.slice(0, params?.limit ?? matched.length));
			},
			retrieve: async (id: string) => {
				const subscription = store.subscriptions.get(id);
				return subscription ? respond(subscription) : notFound('subscription', id);
			},
			update: async (id, params) => {
				const existing = store.subscriptions.get(id) ?? fakeSubscription({ id });
				const updated: Stripe.Subscription = {
					...existing,
					...(params?.cancel_at_period_end !== undefined && {
						cancel_at_period_end: params.cancel_at_period_end
					}),
					...(params?.metadata && {
						metadata: { ...existing.metadata, ...(params.metadata as Record<string, string>) }
					})
				};
				store.subscriptions.set(id, updated);
				return respond(updated);
			},
			// `cancel_at` is kept as given; it does not end the fake subscription, which
			// has no clock. Only `cancel` does.
			create: (async (params: Stripe.SubscriptionCreateParams, options?: Stripe.RequestOptions) => {
				const replay = replayed(options?.idempotencyKey, store.subscriptions);
				if (replay) return respond(replay);
				const customerId = params.customer;
				if (!customerId) stripeError('parameter_missing', 'Missing required param: customer.');
				customerOrNotFound(customerId);
				const subscription = fakeSubscription({
					customer: customerId,
					cancel_at: typeof params.cancel_at === 'number' ? params.cancel_at : null,
					collection_method: params.collection_method ?? 'charge_automatically',
					metadata: (params.metadata as Record<string, string>) ?? {},
					items: {
						object: 'list',
						data: (params.items ?? []).map((item) => ({
							id: fakeId('si'),
							object: 'subscription_item',
							quantity: item.quantity ?? 1,
							price: item.price ?? null,
							metadata: (item.metadata as Record<string, string>) ?? {}
						})),
						has_more: false,
						url: ''
					} as unknown as Stripe.Subscription['items']
				});
				store.subscriptions.set(subscription.id, subscription);
				remember(options?.idempotencyKey, subscription.id);
				return respond(subscription);
			}) as PaymentGateway['subscriptions']['create'],
			cancel: (async (id: string) => {
				const existing = store.subscriptions.get(id) ?? notFound('subscription', id);
				const canceled: Stripe.Subscription = {
					...existing,
					status: 'canceled',
					canceled_at: nowSeconds(),
					ended_at: nowSeconds()
				};
				store.subscriptions.set(id, canceled);
				return respond(canceled);
			}) as PaymentGateway['subscriptions']['cancel']
		}
	};
}

// ---------------------------------------------------------------------------
// Driving the fake from the fake checkout page
// ---------------------------------------------------------------------------

/**
 * Stripe's own test card numbers, so a test reads the same whichever driver is
 * behind it and a card that declines here declines against the real API too.
 */
export const FAKE_CARDS = {
	'4242424242424242': 'succeed',
	'4000000000000002': 'decline',
	'4000000000009995': 'insufficient_funds'
} as const;

export type FakeCardOutcome = (typeof FAKE_CARDS)[keyof typeof FAKE_CARDS];

export function outcomeForCard(cardNumber: string): FakeCardOutcome | undefined {
	return FAKE_CARDS[cardNumber.replace(/\s+/g, '') as keyof typeof FAKE_CARDS];
}

export function getFakeSession(sessionId: string): Stripe.Checkout.Session | undefined {
	return store.sessions.get(sessionId);
}

/**
 * Complete a fake session the way Stripe would, and return the session the
 * webhook translation layer expects. The caller is responsible for handing it
 * to `handleCheckoutCompleted` — the fake deliberately does not reach into the
 * domain bus itself, so the production path stays the only path to fulfillment.
 */

/**
 * Attach a card to a customer the way confirming a SetupIntent would.
 *
 * `stripe.confirmSetup()` runs in the browser against the intent's client
 * secret, which the fake cannot receive — so its own card-number form posts
 * here instead. The number picks the brand and last four, so a spec asserts on
 * something it chose.
 */
export function completeFakeSetupIntent(
	setupIntentId: string,
	cardNumber: string
): Stripe.PaymentMethod {
	const intent = store.setupIntents.get(setupIntentId);
	if (!intent) notFound('setup intent', setupIntentId);

	const digits = cardNumber.replace(/\s+/g, '');
	const method = fakePaymentMethod({
		// A SetupIntent's `customer` can expand to a deleted customer; a
		// PaymentMethod's cannot. The fake never expands, so this is always the id.
		customer: typeof intent.customer === 'string' ? intent.customer : null,
		card: {
			brand: digits.startsWith('5') ? 'mastercard' : 'visa',
			last4: digits.slice(-4),
			exp_month: 12,
			exp_year: new Date().getUTCFullYear() + 2
		} as Stripe.PaymentMethod.Card
	});
	store.paymentMethods.set(method.id, method);
	store.setupIntents.set(setupIntentId, {
		...intent,
		status: 'succeeded',
		payment_method: method.id
	});

	return method;
}

export function getFakeSetupIntent(id: string): Stripe.SetupIntent | undefined {
	return store.setupIntents.get(id);
}

export function completeFakeCheckout(sessionId: string): Stripe.Checkout.Session {
	const session = store.sessions.get(sessionId);
	if (!session) notFound('checkout session', sessionId);

	const completed: Stripe.Checkout.Session = {
		...session,
		status: 'complete',
		payment_status: session.amount_total === 0 ? 'no_payment_required' : 'paid'
	};

	if (session.mode === 'payment') {
		const amount = session.amount_total ?? 0;
		const intent = fakePaymentIntent({
			amount,
			metadata: (store.sessionIntentMetadata.get(sessionId) as Record<string, string>) ?? {},
			latest_charge: fakeCharge({ amount, amount_captured: amount })
		});
		store.paymentIntents.set(intent.id, intent);
		completed.payment_intent = intent.id;
	}

	if (session.mode === 'subscription') {
		const subscription = fakeSubscription({
			customer: session.customer ?? undefined,
			metadata: session.metadata ?? {}
		});
		store.subscriptions.set(subscription.id, subscription);
		completed.subscription = subscription.id;

		const invoice = fakeInvoice({
			customer: session.customer,
			total: session.amount_total ?? 0,
			metadata: { fake_subscription: subscription.id }
		});
		store.invoices.set(invoice.id, invoice);
	}

	store.sessions.set(sessionId, completed);
	return completed;
}

/**
 * A tap, landed: what the Terminal SDK's `confirmPaymentIntent` does on the
 * phone. The caller hands the result to `fulfillDoorSale`, as the webhook
 * would, so the production path stays the only path to the ticket rows.
 */
export function completeFakeTerminalPayment(paymentIntentId: string): Stripe.PaymentIntent {
	const intent = store.paymentIntents.get(paymentIntentId);
	if (!intent) notFound('payment_intent', paymentIntentId);
	const paid: Stripe.PaymentIntent = {
		...intent,
		status: 'succeeded',
		latest_charge: fakeCharge({ amount: intent.amount, amount_captured: intent.amount })
	};
	store.paymentIntents.set(paymentIntentId, paid);
	return paid;
}
