import type Stripe from 'stripe';
import { and, desc, eq, ne } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { user } from '#lib/server/db/schema/authentication.js';
import { membershipGift, membershipGiftLink } from '#lib/server/db/schema/membership-gift.js';
import { stripe } from '#lib/server/stripe.js';
import { DomainError } from '#lib/server/domain-error.js';
import { captureException } from '#lib/server/sentry.js';
import { domainEvents } from '#lib/server/event-bus/event-bus.js';
import { calculateProcessingFee } from '#lib/finance/fees.js';
import { checkout } from './payment-service';
import { ensureStripeCustomer } from './stripe-customer-service';
import { getProductConfig, getStripeProductId } from './product-config-service';
import { isSustainingMember } from './subscription-service';
import { listForSubject, recordEntries } from './financial-entry-service';

/**
 * Membership gifts (#3464). One person pays once, with no account, and the
 * amount lands as credit on a member's Stripe customer balance, which Stripe
 * draws down on each contribution invoice before it charges a card.
 */

/** The gift cannot go ahead, in words the gifter can act on. */
export class MembershipGiftError extends DomainError {
	constructor(
		message: string,
		readonly httpStatus: number = 400
	) {
		super(message);
	}
}

/** The most one gift may be, in cents. Larger amounts go to staff. */
export const MAX_GIFT_CENTS = 100_000;
export const MAX_GIFTER_NAME_LENGTH = 100;

const GIFT_CHECKOUT_TYPE = 'membership_gift';

// ---------------------------------------------------------------------------
// The link
// ---------------------------------------------------------------------------

function newToken(): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString('base64url');
}

/** The member's own link, revoked or not. */
export async function getLinkForMember(userId: string) {
	const [row] = await db
		.select()
		.from(membershipGiftLink)
		.where(eq(membershipGiftLink.userId, userId))
		.limit(1);
	return row ?? null;
}

/** A live link and the one fact the public page shows about its owner. Null when revoked or unknown. */
export async function getLinkByToken(token: string) {
	const [row] = await db
		.select({
			id: membershipGiftLink.id,
			userId: membershipGiftLink.userId,
			monthlyCents: membershipGiftLink.monthlyCents,
			revokedAt: membershipGiftLink.revokedAt,
			recipientName: user.name
		})
		.from(membershipGiftLink)
		.innerJoin(user, eq(user.id, membershipGiftLink.userId))
		.where(eq(membershipGiftLink.token, token))
		.limit(1);
	if (!row || row.revokedAt) return null;
	return row;
}

/**
 * The amount a new link measures gifts in: the member's current contribution,
 * else one unit of the contribution product (the sliding scale's minimum).
 */
async function defaultMonthlyCents(userId: string): Promise<number> {
	const [row] = await db
		.select({ subscription: user.subscription })
		.from(user)
		.where(eq(user.id, userId))
		.limit(1);
	const unit = (await getProductConfig('contribution')).unitAmountCents;
	const hours = row?.subscription?.hoursPerReset;
	return hours ? Math.max(unit, Math.round(hours / 2) * unit) : unit;
}

async function checkMonthlyCents(monthlyCents: number): Promise<number> {
	const unit = (await getProductConfig('contribution')).unitAmountCents;
	if (!Number.isInteger(monthlyCents) || monthlyCents < unit || monthlyCents % unit !== 0) {
		throw new MembershipGiftError('Pick a monthly amount in whole units of the sliding scale');
	}
	return monthlyCents;
}

/**
 * Make the member's link, or give it a new token and switch it back on. The
 * row is kept either way, so the gifts that point at it keep their link.
 */
export async function createOrRotateLink(userId: string, monthlyCents?: number) {
	const monthly = await checkMonthlyCents(monthlyCents ?? (await defaultMonthlyCents(userId)));
	const token = newToken();
	const [row] = await db
		.insert(membershipGiftLink)
		.values({ userId, token, monthlyCents: monthly })
		.onConflictDoUpdate({
			target: membershipGiftLink.userId,
			set: { token, monthlyCents: monthly, revokedAt: null }
		})
		.returning();
	return row;
}

/** Change what a gift is measured in, keeping the same token. */
export async function setLinkMonthlyCents(userId: string, monthlyCents: number) {
	const monthly = await checkMonthlyCents(monthlyCents);
	const [row] = await db
		.update(membershipGiftLink)
		.set({ monthlyCents: monthly })
		.where(eq(membershipGiftLink.userId, userId))
		.returning();
	return row ?? null;
}

/** Turn the link off. A page already open can no longer start a payment. */
export async function revokeLink(userId: string): Promise<void> {
	await db
		.update(membershipGiftLink)
		.set({ revokedAt: new Date() })
		.where(eq(membershipGiftLink.userId, userId));
}

/** The gifts a member has received, newest first. A checkout nobody finished is not a gift. */
export async function listGiftsForRecipient(userId: string) {
	return db
		.select({
			id: membershipGift.id,
			gifterName: membershipGift.gifterName,
			amountCents: membershipGift.amountCents,
			monthsCovered: membershipGift.monthsCovered,
			status: membershipGift.status,
			paidAt: membershipGift.paidAt
		})
		.from(membershipGift)
		.where(and(eq(membershipGift.recipientUserId, userId), ne(membershipGift.status, 'pending')))
		.orderBy(desc(membershipGift.paidAt));
}

// ---------------------------------------------------------------------------
// The gifter's checkout
// ---------------------------------------------------------------------------

export interface StartGiftCheckoutInput {
	token: string;
	gifterName: string;
	gifterEmail: string;
	amountCents: number;
	/** Where Stripe's elements checkout returns the gifter to. */
	successUrl: string;
	cancelUrl: string;
}

/**
 * Guest checkout for a gift. The `pending` row is minted under the session id
 * as soon as the session exists, so the webhook always has a row to claim.
 */
export async function startGiftCheckout(
	input: StartGiftCheckoutInput
): Promise<{ checkoutUrl: string; giftId: string }> {
	const link = await getLinkByToken(input.token);
	if (!link) throw new MembershipGiftError('This gift link is not active', 404);

	const gifterName = input.gifterName.trim();
	if (!gifterName || gifterName.length > MAX_GIFTER_NAME_LENGTH) {
		throw new MembershipGiftError(`Enter a name of up to ${MAX_GIFTER_NAME_LENGTH} characters`);
	}
	const { amountCents } = input;
	if (!Number.isInteger(amountCents) || amountCents % 100 !== 0) {
		throw new MembershipGiftError('Gifts are in whole dollars');
	}
	if (amountCents < link.monthlyCents) {
		throw new MembershipGiftError('A gift covers at least one month');
	}
	if (amountCents > MAX_GIFT_CENTS) {
		throw new MembershipGiftError('Gifts are at most $1,000');
	}

	const giftId = crypto.randomUUID();
	const result = await checkout({
		customerEmail: input.gifterEmail,
		mode: 'payment',
		lineItems: [
			{
				price_data: {
					currency: 'usd',
					product_data: { name: `Membership gift for ${link.recipientName}` },
					unit_amount: amountCents
				},
				quantity: 1
			}
		],
		metadata: {
			type: GIFT_CHECKOUT_TYPE,
			gift_id: giftId,
			recipient_user_id: link.userId,
			gifter_name: gifterName
		},
		successUrl: input.successUrl,
		cancelUrl: input.cancelUrl
	});
	if (!result.checkoutUrl || !result.sessionId) {
		throw new Error('Stripe did not return a checkout session');
	}

	await db.insert(membershipGift).values({
		id: giftId,
		recipientUserId: link.userId,
		linkId: link.id,
		gifterName,
		gifterEmail: input.gifterEmail,
		amountCents,
		monthlyCents: link.monthlyCents,
		monthsCovered: Math.floor(amountCents / link.monthlyCents),
		checkoutSessionId: result.sessionId
	});
	return { checkoutUrl: result.checkoutUrl, giftId };
}

// ---------------------------------------------------------------------------
// Fulfilment
// ---------------------------------------------------------------------------

/** `months` calendar months after `from`, clamped to the month's last day as Stripe's anchor is. */
export function addMonths(from: Date, months: number): Date {
	const target = new Date(from);
	target.setUTCDate(1);
	target.setUTCMonth(target.getUTCMonth() + months);
	const lastDay = new Date(
		Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)
	).getUTCDate();
	target.setUTCDate(Math.min(from.getUTCDate(), lastDay));
	return target;
}

function paymentIntentIdOf(session: Stripe.Checkout.Session): string {
	return typeof session.payment_intent === 'string'
		? session.payment_intent
		: (session.payment_intent?.id ?? session.id);
}

/** The gift as earned membership revenue, and the card fee as spent, keyed on the gift. */
export function membershipGiftEntries(params: {
	giftId: string;
	recipientUserId: string;
	paymentIntentId: string;
	chargeCents: number;
	occurredAt: Date;
}) {
	const base = {
		occurredAt: params.occurredAt,
		settlement: 'stripe' as const,
		stripePaymentRecordId: params.paymentIntentId,
		subjectType: 'membership' as const,
		subjectId: params.giftId,
		userId: params.recipientUserId,
		metadata: { giftId: params.giftId }
	};
	const feeCents = calculateProcessingFee(params.chargeCents);
	return [
		{
			...base,
			amountCents: params.chargeCents,
			kind: 'earned' as const,
			category: 'membership' as const,
			description: 'Membership gift'
		},
		...(feeCents > 0
			? [
					{
						...base,
						amountCents: -feeCents,
						kind: 'spent' as const,
						category: 'card_fees' as const,
						description: 'Card processing'
					}
				]
			: [])
	];
}

async function loadGift(checkoutSessionId: string) {
	const [row] = await db
		.select()
		.from(membershipGift)
		.where(eq(membershipGift.checkoutSessionId, checkoutSessionId))
		.limit(1);
	return row ?? null;
}

/**
 * `checkout.session.completed` for a gift.
 *
 * The webhook route does not dedupe by event id, so every write has its own
 * guard and a redelivery, or a retry after a partial failure, resumes at
 * whichever step is still empty: the conditional claim (`pending` to `paid`),
 * the balance credit (a stored id, and Stripe key `gift-credit:<id>`), the
 * subscription (a stored id, and key `gift-sub:<id>`), and the ledger rows
 * (read by subject). The recipient is told by the call that writes the ledger,
 * the last step, so a redelivery after success sends nothing.
 */
export async function fulfillMembershipGift(session: Stripe.Checkout.Session): Promise<void> {
	if (session.metadata?.type !== GIFT_CHECKOUT_TYPE) return;
	if (session.payment_status !== 'paid') return;

	const paymentIntentId = paymentIntentIdOf(session);
	await db
		.update(membershipGift)
		.set({ status: 'paid', paidAt: new Date(), paymentIntentId })
		.where(
			and(eq(membershipGift.checkoutSessionId, session.id), eq(membershipGift.status, 'pending'))
		);

	const gift = await loadGift(session.id);
	if (!gift) {
		captureException(new Error('Membership gift paid with no pending record'), {
			event: 'membership-gift.unmatched',
			sessionId: session.id,
			giftId: session.metadata?.gift_id
		});
		return;
	}
	// A staff correction already reversed it; nothing here may credit again.
	if (gift.status !== 'paid') return;

	const [recipient] = await db
		.select({ id: user.id, name: user.name, email: user.email })
		.from(user)
		.where(eq(user.id, gift.recipientUserId))
		.limit(1);
	if (!recipient) {
		captureException(new Error('Membership gift recipient no longer exists'), {
			event: 'membership-gift.no-recipient',
			giftId: gift.id
		});
		return;
	}

	// Only this creates the customer: a bare `customers.create` is unlinked from
	// the user, and every webhook for it is dropped.
	const customerId = await ensureStripeCustomer(recipient.id, recipient.email, recipient.name);

	let balanceTransactionId = gift.balanceTransactionId;
	if (!balanceTransactionId) {
		const credit = await stripe.customers.createBalanceTransaction(
			customerId,
			{
				amount: -gift.amountCents,
				currency: 'usd',
				description: `Membership gift from ${gift.gifterName}`,
				metadata: { gift_id: gift.id }
			},
			{ idempotencyKey: `gift-credit:${gift.id}` }
		);
		balanceTransactionId = credit.id;
		await db
			.update(membershipGift)
			.set({ balanceTransactionId })
			.where(eq(membershipGift.id, gift.id));
	}

	const paidAt = gift.paidAt ?? new Date();
	let subscriptionId = gift.subscriptionId;
	if (!subscriptionId && !(await isSustainingMember(recipient.id))) {
		const subscription = await createGiftSubscription(customerId, gift, paidAt);
		subscriptionId = subscription.id;
		await db.update(membershipGift).set({ subscriptionId }).where(eq(membershipGift.id, gift.id));
	}

	if ((await listForSubject('membership', gift.id)).length > 0) return;
	await recordEntries(
		membershipGiftEntries({
			giftId: gift.id,
			recipientUserId: recipient.id,
			paymentIntentId,
			chargeCents: gift.amountCents,
			occurredAt: paidAt
		})
	);

	await domainEvents.emit('membership.gift_received', {
		giftId: gift.id,
		recipientUserId: recipient.id,
		recipientName: recipient.name,
		recipientEmail: recipient.email,
		gifterName: gift.gifterName,
		gifterEmail: gift.gifterEmail,
		amountCents: gift.amountCents,
		monthlyCents: gift.monthlyCents,
		monthsCovered: gift.monthsCovered,
		startsMembership: subscriptionId != null,
		coversUntil: subscriptionId ? addMonths(paidAt, gift.monthsCovered).toISOString() : null
	});
}

/**
 * The recipient's contribution for the months the gift covers in full. It
 * takes no card: each invoice is paid from the balance, and `cancel_at` ends
 * it where the balance runs out. The first invoice is paid at once, so the
 * ordinary `invoice.paid` path makes the member sustaining.
 */
async function createGiftSubscription(
	customerId: string,
	gift: { id: string; monthlyCents: number; monthsCovered: number },
	startedAt: Date
) {
	const unitCents = (await getProductConfig('contribution')).unitAmountCents;
	const product = await getStripeProductId('contribution');
	return stripe.subscriptions.create(
		{
			customer: customerId,
			items: [
				{
					price_data: {
						currency: 'usd',
						product,
						unit_amount: unitCents,
						recurring: { interval: 'month' }
					},
					quantity: gift.monthlyCents / unitCents
				}
			],
			collection_method: 'charge_automatically',
			cancel_at: Math.floor(addMonths(startedAt, gift.monthsCovered).getTime() / 1000),
			metadata: { subscription_type: 'contribution', gift_id: gift.id }
		},
		{ idempotencyKey: `gift-sub:${gift.id}` }
	);
}
