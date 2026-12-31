import type Stripe from 'stripe';
import { db } from '#lib/server/db/index.js';
import { user } from '#lib/server/db/schema/authentication.js';
import { paymentCache } from '#lib/server/db/schema/finance.js';
import { eq } from 'drizzle-orm';
import * as creditService from './credit-service';
import { DOLLARS_PER_UNIT } from '#lib/config.js';
import { cancelAllForUser } from '#lib/server/reservation/recurring-series-service.js';
import { buildMemberSubscriptionState } from './subscription-service';
import { syncCardFromSubscription } from './billing-service';
import { syncFromWebhook } from '#lib/server/band/band-subscription-service.js';
import { recordBandPremiumInvoice } from './band-premium-entries';
import { recordOneOffInvoice } from './one-off-invoice';
import { fulfillDoorSale } from '#lib/server/ticket/door-sale.js';
import { fulfillDoorDonation } from './door-donation';
import { settleReservationAtReader } from '#lib/server/reservation/reader-payment.js';
import { registeredEvents, type RegisteredEvent } from './webhook-events';
import { getStripeProductId } from './product-config-service';
import { domainEvents } from '#lib/server/event-bus/event-bus.js';
import type { Subscription } from '#lib/server/db/schema/authentication.js';

// Re-export so downstream consumers can import from one place
export { registeredEvents };

// ---------------------------------------------------------------------------
// Webhook event handlers
// ---------------------------------------------------------------------------
// These are called by the webhook route after signature verification.
// Each handler is responsible for one event type.
//
// checkout.session.completed emits a domain event — listeners are registered
// in register-listeners.ts. This file handles finance-specific events
// (credit allocation and subscription lifecycle) directly.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Webhook handler map
// ---------------------------------------------------------------------------

/**
 * The map is keyed on the Stripe event name, and each handler receives exactly
 * the object that event carries — `checkout.session.completed` hands its
 * handler a `Checkout.Session`, not the 80-member union of everything Stripe
 * can send. A mapped type over `Stripe.Event` says that, so adding an event to
 * `registeredEvents` and pairing it with the wrong handler is a build error.
 *
 * The dispatch site cannot keep the pairing (it looks the handler up by a
 * runtime string), so it widens to `unknown` there — see the note in
 * `routes/api/stripe/webhook/+server.ts`.
 */
type PayloadOf<E extends RegisteredEvent> = Extract<Stripe.Event, { type: E }>['data']['object'];

export type WebhookHandlerMap = {
	[E in RegisteredEvent]: (data: PayloadOf<E>) => Promise<void>;
};

export const webhookHandlerMap: WebhookHandlerMap = {
	'checkout.session.completed': handleCheckoutCompleted,
	'invoice.paid': handleInvoicePaid,
	'customer.subscription.updated': handleSubscriptionUpdated,
	'customer.subscription.deleted': handleSubscriptionDeleted,
	'invoice.payment_failed': handleInvoicePaymentFailed,
	'charge.refunded': handleChargeRefunded,
	'payment_intent.succeeded': handlePaymentIntentSucceeded
};

// ---------------------------------------------------------------------------
// payment_intent.succeeded — card-present payments, told apart by metadata
// ---------------------------------------------------------------------------

/** Online checkouts arrive as sessions; only the door and the reader create intents. */
export async function handlePaymentIntentSucceeded(intent: Stripe.PaymentIntent): Promise<void> {
	switch (intent.metadata?.type) {
		case 'door_ticket':
			return fulfillDoorSale(intent);
		case 'door_donation':
			return fulfillDoorDonation(intent);
		case 'reader_reservation':
			return settleReservationAtReader(intent);
	}
}

// ---------------------------------------------------------------------------
// checkout.session.completed
// ---------------------------------------------------------------------------

export async function handleCheckoutCompleted(session: Stripe.Checkout.Session): Promise<void> {
	await domainEvents.emit('checkout.completed', {
		sessionId: session.id,
		metadata: (session.metadata as Record<string, string>) ?? {},
		stripeSession: session
	});
}

// ---------------------------------------------------------------------------
// invoice.paid — allocate monthly credits from subscription
// ---------------------------------------------------------------------------

export async function handleInvoicePaid(invoice: Stripe.Invoice): Promise<void> {
	const subDetails = invoice.parent?.subscription_details;
	if (!subDetails) {
		const payer = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
		const member = payer ? await findUserByStripeId(payer) : null;
		await recordOneOffInvoice(invoice, member?.id ?? null);
		return;
	}

	// A band premium invoice bills the BAND's own Stripe customer (#1081), so
	// everything below finds no member and warns. It is a different payer and a
	// different line on the report, and it returns here rather than falling
	// through to credit allocation that would be derived from the wrong price.
	const bandId = subDetails.metadata?.band_id;
	if (subDetails.metadata?.subscription_type === 'band_premium' && bandId) {
		await recordBandPremiumInvoice({
			bandId,
			invoiceId: invoice.id ?? '',
			amountCents: invoice.amount_paid ?? 0
		});
		return;
	}

	const customerId = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;

	if (!customerId) return;

	const member = await findUserByStripeId(customerId);
	if (!member) {
		console.warn(`invoice.paid: no user found for Stripe customer ${customerId}`);
		return;
	}

	const contributionLine = await findContributionLine(invoice);
	if (!contributionLine) {
		console.warn(`invoice.paid: no contribution line item found for invoice ${invoice.id}`);
		return;
	}

	// Allocate free-hour + equipment credits from this invoice (idempotent by id).
	await allocateCreditsFromInvoice(member.id, invoice);

	const [existing] = await db
		.select({ subscription: user.subscription })
		.from(user)
		.where(eq(user.id, member.id))
		.limit(1);

	const nextReset = contributionLine.period?.end
		? new Date(contributionLine.period.end * 1000).toISOString()
		: new Date(Date.now() + 30 * 86400_000).toISOString();

	// A fee-coverage line is a second subscription line item alongside the
	// contribution line (prorations excluded — they aren't fee lines). Renewals
	// don't cancel, so preserve cancelAtPeriodEnd.
	const coveringFees = contributionCandidates(invoice).some((line) => line !== contributionLine);

	const existingSub = existing?.subscription as Subscription | null;
	const subscription: Subscription = {
		startedAt: existingSub?.startedAt ?? new Date().toISOString(),
		stripeSubscriptionId:
			typeof subDetails.subscription === 'string'
				? subDetails.subscription
				: (subDetails.subscription?.id ?? ''),
		hoursPerReset: freeHoursCreditsFromLine(contributionLine),
		creditsResetAt: nextReset,
		coveringFees,
		cancelAtPeriodEnd: existingSub?.cancelAtPeriodEnd ?? false
	};

	await db.update(user).set({ subscription }).where(eq(user.id, member.id));

	// `billing_reason` is Stripe's own answer to first-payment-or-renewal.
	// Inferring it from `existingSub == null` would be wrong for a member who
	// lapsed and came back: `subscription.deleted` nulls the column, so their
	// second first-payment would look like a renewal.
	const started = invoice.billing_reason === 'subscription_create';
	await domainEvents.emit(started ? 'membership.started' : 'membership.renewed', {
		userId: member.id,
		userName: member.name,
		userEmail: member.email,
		amountCents: invoice.amount_paid ?? 0,
		contributionCents: contributionLine.amount ?? 0,
		// A negative balance is credit, so what the invoice drew down is the rise.
		fromBalanceCents: Math.max(0, (invoice.ending_balance ?? 0) - (invoice.starting_balance ?? 0)),
		// hoursPerReset is credits (30-min blocks); the bus carries hours.
		freeHoursPerMonth: subscription.hoursPerReset / 2,
		periodEnd: nextReset,
		invoiceId: invoice.id ?? '',
		coveringFees
	});
}

// ---------------------------------------------------------------------------
// invoice.payment_failed — the member's card did not go through
// ---------------------------------------------------------------------------
// Mirrors handleInvoicePaid's guards and then does nothing but emit. Credits
// are deliberately left alone: Stripe retries on its own schedule, and zeroing
// a balance on the first failed attempt would take rehearsal hours away from a
// member whose card recovers on the second. If the retries do run out, Stripe
// cancels the subscription and `customer.subscription.deleted` zeroes them
// there, which is the right moment.
// ---------------------------------------------------------------------------

export async function handleInvoicePaymentFailed(invoice: Stripe.Invoice): Promise<void> {
	if (!invoice.parent?.subscription_details) return;

	const customerId = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
	if (!customerId) return;

	const member = await findUserByStripeId(customerId);
	if (!member) {
		console.warn(`invoice.payment_failed: no user found for Stripe customer ${customerId}`);
		return;
	}

	await domainEvents.emit('membership.payment_failed', {
		userId: member.id,
		userName: member.name,
		userEmail: member.email,
		amountCents: invoice.amount_due ?? 0,
		invoiceId: invoice.id ?? '',
		hostedInvoiceUrl: invoice.hosted_invoice_url ?? null,
		nextAttemptAt: invoice.next_payment_attempt
			? new Date(invoice.next_payment_attempt * 1000).toISOString()
			: null
	});
}

// ---------------------------------------------------------------------------
// charge.refunded — a refund issued outside the app
// ---------------------------------------------------------------------------
// Deliberately minimal, and it sends nothing. Refunds raised through the app
// already mark their own row (payment-service.ts); this exists so a refund
// issued from the Stripe dashboard stops the local record reading as if the
// money had stayed.
//
// `payment_cache.id` is a payment-intent id on the paths that have one and a
// Stripe payment-record id on the others, so this matches what it can and
// no-ops otherwise. Subscription invoices never write a payment_cache row at
// all, so a refunded contribution is a no-op here by construction.
// ---------------------------------------------------------------------------

export async function handleChargeRefunded(charge: Stripe.Charge): Promise<void> {
	const paymentIntentId =
		typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id;
	if (!paymentIntentId) return;

	await db
		.update(paymentCache)
		.set({ status: 'refunded', refundedAt: new Date() })
		.where(eq(paymentCache.id, paymentIntentId));
}

// ---------------------------------------------------------------------------
// customer.subscription.updated — sync band premium or member subscription
// ---------------------------------------------------------------------------

export async function handleSubscriptionUpdated(subscription: Stripe.Subscription): Promise<void> {
	const metadata = subscription.metadata ?? {};

	// Band premium subscription
	if (metadata.subscription_type === 'band_premium' && metadata.band_id) {
		await syncFromWebhook(metadata.band_id, subscription);
		return;
	}

	// User subscription update — refresh the status snapshot so cancel/resume and
	// quantity changes reflect immediately on the membership page. Credits are owned
	// by invoice.paid / subscription.deleted, so this makes NO creditService.* calls.
	if (subscription.status !== 'active' && subscription.status !== 'past_due') return;

	const customerId =
		typeof subscription.customer === 'string' ? subscription.customer : subscription.customer?.id;
	if (!customerId) return;

	const [member] = await db
		.select({
			id: user.id,
			name: user.name,
			email: user.email,
			subscription: user.subscription
		})
		.from(user)
		.where(eq(user.stripeId, customerId))
		.limit(1);
	if (!member) return;

	const existingSub = member.subscription as Subscription | null;
	const next = await buildMemberSubscriptionState(subscription, existingSub);
	await db.update(user).set({ subscription: next }).where(eq(user.id, member.id));

	// Checkout attaches the card, so this is the only place the signup path can
	// learn what it was. Without it `pmType`/`pmLastFour` stay null for every
	// member who joined the ordinary way.
	await syncCardFromSubscription(member.id, customerId);

	// A member cancels in Stripe's billing portal, off-site, and returns to an
	// app that says nothing about it. This is the transition — false to true —
	// rather than the state, because Stripe re-sends `updated` for unrelated
	// reasons and a state check would mail them again each time.
	if (!existingSub?.cancelAtPeriodEnd && next?.cancelAtPeriodEnd) {
		await domainEvents.emit('membership.cancellation_scheduled', {
			userId: member.id,
			userName: member.name,
			userEmail: member.email,
			endsAt: next.creditsResetAt
		});
	}
}

// ---------------------------------------------------------------------------
// customer.subscription.deleted — reset credits or downgrade band
// ---------------------------------------------------------------------------

export async function handleSubscriptionDeleted(subscription: Stripe.Subscription): Promise<void> {
	const metadata = subscription.metadata ?? {};

	// Band premium subscription deleted
	if (metadata.subscription_type === 'band_premium' && metadata.band_id) {
		await syncFromWebhook(metadata.band_id, subscription);
		return;
	}

	// User subscription deleted — reset credits
	const customerId =
		typeof subscription.customer === 'string' ? subscription.customer : subscription.customer.id;

	const member = await findUserByStripeId(customerId);
	if (!member) {
		console.warn(`subscription.deleted: no user found for Stripe customer ${customerId}`);
		return;
	}

	// Only the hours the membership paid for lapse; volunteer and gift hours stay.
	await creditService.lapseSubscriptionHours(member.id, 'Subscription cancelled — hours lapsed');

	await creditService.setBalance(
		member.id,
		'equipment_credits',
		0,
		'monthly_allocation',
		subscription.id,
		'Subscription cancelled — equipment credits reset'
	);

	// Cancel all active recurring series for this user
	await cancelAllForUser(member.id);

	await db.update(user).set({ subscription: null }).where(eq(user.id, member.id));

	// Emitted after the credits are zeroed and the series are cancelled, so the
	// email describes what has already happened rather than what is about to.
	// `endsAt` is null: this IS the end.
	await domainEvents.emit('membership.ended', {
		userId: member.id,
		userName: member.name,
		userEmail: member.email,
		endsAt: null
	});
}

// ---------------------------------------------------------------------------
// Credit allocation from an invoice (shared by webhook + subscription sync)
// ---------------------------------------------------------------------------

/** Product id on an invoice line (v22: `pricing.price_details.product`). */
function lineProductId(line: Stripe.InvoiceLineItem): string | undefined {
	return line.pricing?.price_details?.product ?? undefined;
}

/** Whether an invoice line is a proration adjustment (quantity/plan changes). */
function isProrationLine(line: Stripe.InvoiceLineItem): boolean {
	return line.parent?.subscription_item_details?.proration === true;
}

/**
 * Subscription lines that can carry the member's contribution: non-proration
 * subscription-item lines with a positive quantity. Excludes proration
 * adjustments (mid-cycle quantity changes) and one-off invoice items.
 */
function contributionCandidates(invoice: Stripe.Invoice): Stripe.InvoiceLineItem[] {
	return (invoice.lines?.data ?? []).filter(
		(line) =>
			line.parent?.subscription_item_details != null &&
			line.quantity != null &&
			line.quantity > 0 &&
			!isProrationLine(line)
	);
}

/**
 * Find the contribution line item on a subscription invoice. A fee-coverage
 * subscription also matches the naive "subscription line with quantity > 0"
 * predicate and Stripe does not guarantee line ordering, so when several
 * candidates exist the fee line is excluded by product id and the
 * largest-amount line wins (the fee — ~3% + 30¢ — is always smaller than the
 * contribution it covers). Mirrors `findContributionItem` in
 * subscription-service.ts, which fixed the same bug for subscription items.
 */
async function findContributionLine(
	invoice: Stripe.Invoice
): Promise<Stripe.InvoiceLineItem | undefined> {
	const candidates = contributionCandidates(invoice);
	if (candidates.length <= 1) return candidates[0];

	let feeProductId: string | undefined;
	try {
		feeProductId = await getStripeProductId('fee_coverage');
	} catch {
		// Fee product unresolvable (KV/Stripe hiccup) — the largest-amount
		// fallback below still picks the contribution over the smaller fee line.
	}

	const nonFee = candidates.filter(
		(line) => feeProductId == null || lineProductId(line) !== feeProductId
	);
	const pool = nonFee.length > 0 ? nonFee : candidates;
	return pool.reduce((best, line) => ((line.amount ?? 0) > (best.amount ?? 0) ? line : best));
}

/**
 * Free-hour credits granted by a contribution line. Derived from the line's
 * dollar amount, not the raw quantity — a contribution may be billed as 12 × $5
 * or as a single 1 × $60 line. $5 = 1 hour = 2 credits.
 */
function freeHoursCreditsFromLine(line: Stripe.InvoiceLineItem): number {
	return Math.round((line.amount ?? 0) / (DOLLARS_PER_UNIT * 50));
}

/**
 * Parse a subscription invoice's contribution line and allocate the matching
 * free-hour + equipment credits. Idempotent by invoice id (a no-op if already
 * applied, or if the invoice has no contribution line / id). Returns whether an
 * allocation was newly applied — used for sync reporting and dry-run prediction.
 *
 * Shared by `handleInvoicePaid` (live webhook) and the staff subscription sync,
 * so both derive credits the same way.
 */
export async function allocateCreditsFromInvoice(
	memberId: string,
	invoice: Stripe.Invoice,
	opts: { dryRun?: boolean } = {}
): Promise<{ reconciled: boolean }> {
	const contributionLine = await findContributionLine(invoice);
	if (!contributionLine || !invoice.id) return { reconciled: false };

	// Whether this invoice has already been allocated. Checked before writing so
	// the return value reports what THIS run actually did (and powers dry-run).
	const alreadyApplied = await creditService.hasTransaction('monthly_allocation', invoice.id);

	if (opts.dryRun) return { reconciled: !alreadyApplied };

	const contributionCents = contributionLine.amount ?? 0;
	const freeHoursCredits = Math.round(contributionCents / (DOLLARS_PER_UNIT * 50));

	// The hours lapse where the period the line pays for ends; the same fallback as the
	// member's `creditsResetAt`, which `handleInvoicePaid` writes from this line.
	const periodEnd = contributionLine.period?.end
		? new Date(contributionLine.period.end * 1000)
		: new Date(Date.now() + 30 * 86400_000);

	// Use invoice ID as sourceId for idempotency — each invoice is unique.
	await creditService.allocateMonthlyCredits(memberId, freeHoursCredits, invoice.id, periodEnd);
	// Equipment credits are denominated in cents: every dollar contributed is
	// spendable 1:1 against equipment-loan charges (see settleReturn). Capped per
	// config (creditTypeConfig.equipment_credits.maxBalance).
	await creditService.allocateEquipmentCredits(memberId, contributionCents, invoice.id);

	return { reconciled: !alreadyApplied };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Selects name and email as well as the id, because every membership event on
 * the bus carries them — a listener that had to re-read the row to address an
 * email would be doing a query the webhook already paid for.
 */
async function findUserByStripeId(stripeCustomerId: string) {
	const [found] = await db
		.select({ id: user.id, name: user.name, email: user.email })
		.from(user)
		.where(eq(user.stripeId, stripeCustomerId))
		.limit(1);

	return found ?? null;
}
