import type Stripe from 'stripe';
import { and, count, desc, eq, inArray, isNull, ne, or } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { user } from '#lib/server/db/schema/authentication.js';
import {
	membershipGift,
	membershipGiftLink,
	membershipGiftReminder,
	type MembershipGiftReminderKind
} from '#lib/server/db/schema/membership-gift.js';
import { stripe } from '#lib/server/stripe.js';
import { DomainError } from '#lib/server/domain-error.js';
import { captureException } from '#lib/server/sentry.js';
import { paginate, type PaginationInput } from '#lib/server/db/paginate.js';
import { recordAuditEntry, memberSubject } from '#lib/server/audit/audit-service.js';
import { domainEvents } from '#lib/server/event-bus/event-bus.js';
import { verifiedAccountIdForEmail } from '#lib/server/user/email-accounts.js';
import { calculateProcessingFee } from '#lib/finance/fees.js';
import { checkout } from './payment-service';
import { ensureStripeCustomer } from './stripe-customer-service';
import { getProductConfig, getStripeProductId } from './product-config-service';
import { getMemberSubscription, isSustainingMember } from './subscription-service';
import { listForSubject, recordEntries, reverseEntriesForSubject } from './financial-entry-service';

/**
 * Membership gifts (#3464, #3514). One person pays once, with no account, and
 * the amount lands as credit on a member's Stripe customer balance, which
 * Stripe draws down on each contribution invoice before it charges a card. A
 * gift addressed by email is held until a verified account holds the address.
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
			recipientName: user.name,
			recipientEmail: user.email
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
export async function defaultMonthlyCents(userId: string): Promise<number> {
	const subscription = await getMemberSubscription(userId);
	const unit = (await getProductConfig('contribution')).unitAmountCents;
	const hours = subscription?.hoursPerReset;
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

function checkGifterName(raw: string): string {
	const gifterName = raw.trim();
	if (!gifterName || gifterName.length > MAX_GIFTER_NAME_LENGTH) {
		throw new MembershipGiftError(`Enter a name of up to ${MAX_GIFTER_NAME_LENGTH} characters`);
	}
	return gifterName;
}

function checkAmount(amountCents: number, minimumCents: number): void {
	if (!Number.isInteger(amountCents) || amountCents % 100 !== 0) {
		throw new MembershipGiftError('Gifts are in whole dollars');
	}
	if (amountCents < minimumCents) {
		throw new MembershipGiftError('A gift covers at least one month');
	}
	if (amountCents > MAX_GIFT_CENTS) {
		throw new MembershipGiftError('Gifts are at most $1,000');
	}
}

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

	const gifterName = checkGifterName(input.gifterName);
	checkAmount(input.amountCents, link.monthlyCents);
	const { amountCents } = input;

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
		recipientEmail: link.recipientEmail.toLowerCase(),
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

export interface StartEmailGiftInput {
	recipientEmail: string;
	gifterName: string;
	gifterEmail: string;
	amountCents: number;
	successUrl: string;
	cancelUrl: string;
}

/**
 * Guest checkout for a gift addressed by email. It never reads the user
 * table, so a member's address and a stranger's run the same code with the
 * same response and timing; the match is made when the payment lands.
 * The months stored here are placeholders, measured again on attach.
 * The gifter's resend token goes to Stripe's metadata, so the receipt can
 * carry it, and only its hash is stored.
 */
export async function startEmailGift(
	input: StartEmailGiftInput
): Promise<{ checkoutUrl: string; giftId: string }> {
	const recipientEmail = input.recipientEmail.trim().toLowerCase();
	if (!recipientEmail) throw new MembershipGiftError('Enter their email');
	const gifterName = checkGifterName(input.gifterName);
	const unitCents = (await getProductConfig('contribution')).unitAmountCents;
	checkAmount(input.amountCents, unitCents);
	const { amountCents } = input;

	const giftId = crypto.randomUUID();
	const resendToken = newToken();
	const result = await checkout({
		customerEmail: input.gifterEmail,
		mode: 'payment',
		lineItems: [
			{
				price_data: {
					currency: 'usd',
					product_data: { name: 'Membership gift' },
					unit_amount: amountCents
				},
				quantity: 1
			}
		],
		metadata: {
			type: GIFT_CHECKOUT_TYPE,
			gift_id: giftId,
			recipient_email: recipientEmail,
			gifter_name: gifterName,
			resend_token: resendToken
		},
		successUrl: input.successUrl,
		cancelUrl: input.cancelUrl
	});
	if (!result.checkoutUrl || !result.sessionId) {
		throw new Error('Stripe did not return a checkout session');
	}

	await db.insert(membershipGift).values({
		id: giftId,
		recipientEmail,
		gifterName,
		gifterEmail: input.gifterEmail,
		amountCents,
		monthlyCents: unitCents,
		monthsCovered: Math.floor(amountCents / unitCents),
		checkoutSessionId: result.sessionId,
		resendTokenHash: await hashToken(resendToken)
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
	/** Null while the gift is held: the address has no verified account yet. */
	recipientUserId: string | null;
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
 * `checkout.session.completed` for a gift. The webhook route does not dedupe by
 * event id, so every write has its own guard and a redelivery resumes at the
 * first empty step: the `pending` to `held` claim, the ledger rows (the call
 * that writes them sends the gifter's receipt, and the invitation when no
 * verified account holds the address), then `attachHeldGift` for a match.
 */
export async function fulfillMembershipGift(session: Stripe.Checkout.Session): Promise<void> {
	if (session.metadata?.type !== GIFT_CHECKOUT_TYPE) return;
	if (session.payment_status !== 'paid') return;

	const paymentIntentId = paymentIntentIdOf(session);
	await db
		.update(membershipGift)
		.set({ status: 'held', paidAt: new Date(), paymentIntentId })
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
	if (gift.status === 'pending' || gift.status === 'refunded') return;

	// A link-era gift names its recipient; an address matches only a verified account.
	const recipientId =
		gift.status === 'held'
			? (gift.recipientUserId ?? (await verifiedAccountIdForEmail(gift.recipientEmail)))
			: null;

	const paidAt = gift.paidAt ?? new Date();
	if ((await listForSubject('membership', gift.id)).length === 0) {
		await recordEntries(
			membershipGiftEntries({
				giftId: gift.id,
				recipientUserId: recipientId,
				paymentIntentId,
				chargeCents: gift.amountCents,
				occurredAt: paidAt
			})
		);
		await domainEvents.emit('membership.gift_paid', {
			giftId: gift.id,
			gifterName: gift.gifterName,
			gifterEmail: gift.gifterEmail,
			recipientEmail: gift.recipientEmail,
			amountCents: gift.amountCents,
			resendToken: session.metadata?.resend_token ?? null
		});
		if (!recipientId) {
			await domainEvents.emit('membership.gift_held', {
				giftId: gift.id,
				recipientEmail: gift.recipientEmail,
				gifterName: gift.gifterName,
				amountCents: gift.amountCents
			});
		}
	}

	if (recipientId) await attachHeldGift(gift.id, recipientId);
}

/** Midnight UTC, so a retried subscription call carries the same `cancel_at` all day. */
function startOfUtcDay(at: Date): Date {
	return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
}

/**
 * Give a held gift to a verified account: the recipient is set, months are
 * measured against what the member contributes now, the balance is credited
 * and a subscription started when the member is not sustaining. Every step
 * repeats safely and `held` to `paid` flips last, so a run that failed
 * part-way is finished by the next; only the call that wins the flip tells
 * the recipient. Returns whether this call did.
 */
export async function attachHeldGift(giftId: string, userId: string): Promise<boolean> {
	const [found] = await db
		.select()
		.from(membershipGift)
		.where(eq(membershipGift.id, giftId))
		.limit(1);
	if (!found || found.status !== 'held') return false;
	if (found.recipientUserId && found.recipientUserId !== userId) return false;

	const [recipient] = await db
		.select({ id: user.id, name: user.name, email: user.email })
		.from(user)
		.where(and(eq(user.id, userId), isNull(user.deletedAt)))
		.limit(1);
	if (!recipient) {
		captureException(new Error('Membership gift recipient no longer exists'), {
			event: 'membership-gift.no-recipient',
			giftId
		});
		return false;
	}

	if (!found.recipientUserId) {
		const monthlyCents = await defaultMonthlyCents(userId);
		await db
			.update(membershipGift)
			.set({
				recipientUserId: userId,
				monthlyCents,
				monthsCovered: Math.floor(found.amountCents / monthlyCents)
			})
			.where(
				and(
					eq(membershipGift.id, giftId),
					eq(membershipGift.status, 'held'),
					isNull(membershipGift.recipientUserId)
				)
			);
	}
	const [gift] = await db
		.select()
		.from(membershipGift)
		.where(eq(membershipGift.id, giftId))
		.limit(1);
	if (gift?.status !== 'held' || gift.recipientUserId !== userId) return false;

	// Only this creates the customer: a bare `customers.create` is unlinked from
	// the user, and every webhook for it is dropped.
	const customerId = await ensureStripeCustomer(recipient.id, recipient.email, recipient.name);

	if (!gift.balanceTransactionId) {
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
		await db
			.update(membershipGift)
			.set({ balanceTransactionId: credit.id })
			.where(eq(membershipGift.id, gift.id));
	}

	const startedAt = startOfUtcDay(new Date());
	let subscriptionId = gift.subscriptionId;
	if (!subscriptionId && gift.monthsCovered >= 1 && !(await isSustainingMember(recipient.id))) {
		const subscription = await createGiftSubscription(customerId, gift, startedAt);
		subscriptionId = subscription.id;
		await db.update(membershipGift).set({ subscriptionId }).where(eq(membershipGift.id, gift.id));
	}

	const won = await db
		.update(membershipGift)
		.set({ status: 'paid' })
		.where(and(eq(membershipGift.id, gift.id), eq(membershipGift.status, 'held')))
		.returning({ id: membershipGift.id });
	if (won.length === 0) return false;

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
		coversUntil: subscriptionId ? addMonths(startedAt, gift.monthsCovered).toISOString() : null
	});
	return true;
}

/**
 * Attach every held gift addressed to an address the account has just
 * verified. Called from `claimVerifiedEmail`, the one place that claims by
 * address. A gift that fails stays held for the sweep to finish.
 */
export async function claimHeldGifts(userId: string, email: string): Promise<number> {
	const held = await db
		.select({ id: membershipGift.id })
		.from(membershipGift)
		.where(
			and(
				eq(membershipGift.status, 'held'),
				eq(membershipGift.recipientEmail, email.trim().toLowerCase()),
				or(isNull(membershipGift.recipientUserId), eq(membershipGift.recipientUserId, userId))
			)
		);
	let attached = 0;
	for (const { id } of held) {
		try {
			if (await attachHeldGift(id, userId)) attached++;
		} catch (err) {
			captureException(err, { event: 'membership-gift.claim', giftId: id });
		}
	}
	return attached;
}

/**
 * Daily pass over held gifts. A held gift with a recipient set had its attach
 * fail part-way, so it is resumed; one whose address now has a verified
 * account (a missed claim) is attached; the rest are reminded at 7 and 30
 * days after payment, once each. A gift is never refunded here: it waits
 * until claimed. `now` is injected so a spec fixes the clock.
 */
export async function sweepHeldGifts(
	now = new Date()
): Promise<{ attached: number; reminded: number }> {
	const held = await db
		.select()
		.from(membershipGift)
		.where(eq(membershipGift.status, 'held'))
		.orderBy(membershipGift.paidAt)
		.limit(500);

	let attached = 0;
	let reminded = 0;
	for (const gift of held) {
		try {
			const owner = gift.recipientUserId ?? (await verifiedAccountIdForEmail(gift.recipientEmail));
			if (owner) {
				if (await attachHeldGift(gift.id, owner)) attached++;
				continue;
			}
			if (await remindHeldGift(gift, now)) reminded++;
		} catch (err) {
			captureException(err, {
				event: 'membership-gift.sweep',
				giftId: gift.id
			});
		}
	}
	return { attached, reminded };
}

const DAY_MS = 86_400_000;
const REMINDER_KINDS: [MembershipGiftReminderKind, number][] = [
	['day_7', 7],
	['day_30', 30]
];

function elapsedDays(since: Date | null, now: Date): number {
	return since ? (now.getTime() - since.getTime()) / DAY_MS : 0;
}

/** The reminder a gift is owed at `now`: the latest one whose day has come. */
function reminderDue(paidAt: Date | null, now: Date): MembershipGiftReminderKind | null {
	const days = elapsedDays(paidAt, now);
	return REMINDER_KINDS.filter(([, d]) => days >= d).at(-1)?.[0] ?? null;
}

/** The unique (gift, kind) row is the once-guard; a failed send gives it back. */
async function remindHeldGift(
	gift: typeof membershipGift.$inferSelect,
	now: Date
): Promise<boolean> {
	const kind = reminderDue(gift.paidAt, now);
	if (!kind) return false;
	const claimed = await db
		.insert(membershipGiftReminder)
		.values({ giftId: gift.id, kind, sentAt: now })
		.onConflictDoNothing()
		.returning({ id: membershipGiftReminder.id });
	if (claimed.length === 0) return false;
	try {
		await domainEvents.emit('membership.gift_reminder', {
			giftId: gift.id,
			recipientEmail: gift.recipientEmail,
			gifterName: gift.gifterName,
			amountCents: gift.amountCents,
			kind
		});
	} catch (err) {
		await db.delete(membershipGiftReminder).where(eq(membershipGiftReminder.id, claimed[0].id));
		throw err;
	}
	return true;
}

// ---------------------------------------------------------------------------
// The gifter's resend link
// ---------------------------------------------------------------------------

async function hashToken(value: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
	return Buffer.from(digest).toString('hex');
}

/**
 * The gift behind a resend token, for the page the receipt links to. It says
 * nothing about whether the address was claimed, so the page reads the same
 * for a member and a stranger. Null for an unknown token or an unpaid gift.
 */
export async function getGiftForResend(token: string) {
	const [row] = await db
		.select({
			id: membershipGift.id,
			recipientEmail: membershipGift.recipientEmail,
			amountCents: membershipGift.amountCents,
			gifterName: membershipGift.gifterName
		})
		.from(membershipGift)
		.where(
			and(
				eq(membershipGift.resendTokenHash, await hashToken(token)),
				inArray(membershipGift.status, ['held', 'paid'])
			)
		)
		.limit(1);
	return row ?? null;
}

/**
 * Correct the address on a gift nobody has claimed and send the invitation
 * again. A gift already attached answers the same and changes nothing, so the
 * call reveals nothing about whether the first address belonged to a member.
 * A verified account at the new address is not attached here, which would
 * take longer than an invitation: the sweep attaches it, and it gets no invite.
 */
export async function resendGift(token: string, recipientEmail: string): Promise<void> {
	const found = await getGiftForResend(token);
	if (!found) throw new MembershipGiftError('This link is not active', 404);

	const email = recipientEmail.trim().toLowerCase();
	const [gift] = await db
		.update(membershipGift)
		.set({ recipientEmail: email })
		.where(
			and(
				eq(membershipGift.id, found.id),
				eq(membershipGift.status, 'held'),
				isNull(membershipGift.recipientUserId)
			)
		)
		.returning();
	if (!gift) return;

	// The invitation is this send, so reminders already due are marked done for the new address.
	const now = new Date();
	await db.delete(membershipGiftReminder).where(eq(membershipGiftReminder.giftId, gift.id));
	const due = REMINDER_KINDS.filter(([, days]) => elapsedDays(gift.paidAt, now) >= days);
	if (due.length > 0) {
		await db
			.insert(membershipGiftReminder)
			.values(due.map(([kind]) => ({ giftId: gift.id, kind, sentAt: now })));
	}
	if (await verifiedAccountIdForEmail(email)) return;
	await domainEvents.emit('membership.gift_held', {
		giftId: gift.id,
		recipientEmail: email,
		gifterName: gift.gifterName,
		amountCents: gift.amountCents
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
// ---------------------------------------------------------------------------
// What is left
// ---------------------------------------------------------------------------

/** Stripe keeps credit as a negative balance; this is the credit as a positive amount. */
async function creditCents(customerId: string): Promise<number> {
	const customer = await stripe.customers.retrieve(customerId);
	if ('deleted' in customer && customer.deleted) return 0;
	return Math.max(0, -(customer.balance ?? 0));
}

/**
 * The credit on the member's customer balance and the date it stops covering
 * their contribution. Null when there is no Stripe customer or Stripe cannot
 * be read, so the page can leave it out instead of failing.
 */
export async function getGiftCredit(
	userId: string
): Promise<{ creditCents: number; coversUntil: string | null } | null> {
	const [row] = await db
		.select({ stripeId: user.stripeId })
		.from(user)
		.where(eq(user.id, userId))
		.limit(1);
	if (!row?.stripeId) return null;
	let credit: number;
	try {
		credit = await creditCents(row.stripeId);
	} catch (err) {
		captureException(err, { event: 'membership-gift.credit-read', userId });
		return null;
	}
	if (credit <= 0) return { creditCents: 0, coversUntil: null };

	const subscription = await getMemberSubscription(userId);
	if (!subscription) return { creditCents: credit, coversUntil: null };
	// Each invoice draws one month's contribution, the next at the period's end.
	const unitCents = (await getProductConfig('contribution')).unitAmountCents;
	const monthlyCents = (subscription.hoursPerReset / 2) * unitCents;
	if (monthlyCents <= 0) return { creditCents: credit, coversUntil: null };
	const months = Math.floor(credit / monthlyCents);
	return {
		creditCents: credit,
		coversUntil: addMonths(new Date(subscription.creditsResetAt), months).toISOString()
	};
}

// ---------------------------------------------------------------------------
// Staff
// ---------------------------------------------------------------------------

/**
 * Every gift that reached payment, newest first, held ones included. The
 * balance left is the recipient's, shared by all their gifts, so a row shows
 * at most its own amount; a Stripe read that fails leaves it null. A held
 * gift has no recipient account, so its name and id are null.
 */
export async function listGiftsForStaff(input: PaginationInput) {
	const paid = ne(membershipGift.status, 'pending');
	const page = await paginate(
		db
			.select({
				id: membershipGift.id,
				gifterName: membershipGift.gifterName,
				gifterEmail: membershipGift.gifterEmail,
				recipientUserId: membershipGift.recipientUserId,
				recipientEmail: membershipGift.recipientEmail,
				recipientName: user.name,
				recipientStripeId: user.stripeId,
				amountCents: membershipGift.amountCents,
				monthsCovered: membershipGift.monthsCovered,
				status: membershipGift.status,
				paidAt: membershipGift.paidAt,
				refundedAt: membershipGift.refundedAt
			})
			.from(membershipGift)
			.leftJoin(user, eq(user.id, membershipGift.recipientUserId))
			.where(paid)
			.orderBy(desc(membershipGift.paidAt))
			.$dynamic(),
		db.select({ count: count() }).from(membershipGift).where(paid),
		input
	);

	const credits = new Map<string, number | null>();
	for (const g of page.rows) {
		const id = g.recipientStripeId;
		if (id && !credits.has(id)) credits.set(id, await creditCents(id).catch(() => null));
	}
	return {
		...page,
		rows: page.rows.map(({ recipientStripeId, ...g }) => {
			const credit = recipientStripeId ? (credits.get(recipientStripeId) ?? null) : null;
			const balanceLeftCents =
				g.status === 'paid' && credit != null ? Math.min(g.amountCents, credit) : null;
			return { ...g, balanceLeftCents };
		})
	};
}

/**
 * Staff correction for a gift that should not have happened, held or paid. Money
 * already moved, so only a gift nobody paid for refuses. Every step repeats safely
 * and the status flips last, so a run that failed part-way is finished by
 * the next: the charge once (it says what is outstanding, and the Stripe key
 * repeats), the unspent credit taken back, a subscription the gift made
 * ended. Only the call that wins the status claim writes ledger and audit.
 */
export async function refundGift(giftId: string): Promise<void> {
	const [gift] = await db
		.select()
		.from(membershipGift)
		.where(eq(membershipGift.id, giftId))
		.limit(1);
	if (!gift) throw new MembershipGiftError('That gift does not exist', 404);
	if (gift.status === 'refunded') return;
	if (gift.status === 'pending') {
		throw new MembershipGiftError('Only a paid gift can be refunded', 409);
	}
	if (!gift.paymentIntentId?.startsWith('pi_')) {
		throw new MembershipGiftError('This gift has no Stripe payment on file to refund', 409);
	}

	const intent = await stripe.paymentIntents.retrieve(gift.paymentIntentId, {
		expand: ['latest_charge']
	});
	const charge = typeof intent.latest_charge === 'object' ? intent.latest_charge : null;
	const outstanding = (charge?.amount_captured ?? intent.amount) - (charge?.amount_refunded ?? 0);
	if (intent.status === 'succeeded' && outstanding > 0) {
		await stripe.refunds.create(
			{ payment_intent: gift.paymentIntentId },
			{ idempotencyKey: `gift-refund:${gift.id}` }
		);
	}

	const [recipient] = gift.recipientUserId
		? await db
				.select({ stripeId: user.stripeId })
				.from(user)
				.where(eq(user.id, gift.recipientUserId))
				.limit(1)
		: [];
	if (recipient?.stripeId) {
		// Credit that already paid an invoice stays spent: take back what is left, at most the gift.
		const reverseCents = Math.min(gift.amountCents, await creditCents(recipient.stripeId));
		if (reverseCents > 0) {
			await stripe.customers.createBalanceTransaction(
				recipient.stripeId,
				{
					amount: reverseCents,
					currency: 'usd',
					description: `Refund of membership gift from ${gift.gifterName}`,
					metadata: { gift_id: gift.id }
				},
				{ idempotencyKey: `gift-refund-credit:${gift.id}` }
			);
		}
	}

	if (gift.subscriptionId) {
		const subscription = await stripe.subscriptions.retrieve(gift.subscriptionId);
		if (subscription.status !== 'canceled') await stripe.subscriptions.cancel(gift.subscriptionId);
	}

	const claimed = await db
		.update(membershipGift)
		.set({ status: 'refunded', refundedAt: new Date() })
		.where(and(eq(membershipGift.id, gift.id), inArray(membershipGift.status, ['held', 'paid'])))
		.returning({ id: membershipGift.id });
	if (claimed.length === 0) return;

	await reverseEntriesForSubject('membership', gift.id);
	await recordAuditEntry({
		action: 'membership_gift.refunded',
		// A held gift has no member to audit against.
		subject: gift.recipientUserId
			? await memberSubject(gift.recipientUserId)
			: { type: 'membership_gift', id: gift.id, label: gift.recipientEmail },
		details: { giftId: gift.id, gifterName: gift.gifterName, amountCents: gift.amountCents }
	});
}
