import type Stripe from 'stripe';
import { and, asc, eq, isNull, lt } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { paymentCache } from '#lib/server/db/schema/finance.js';
import { reservation } from '#lib/server/db/schema/reservation.js';
import { stripe } from '#lib/server/stripe.js';
import { calculateProcessingFee } from '#lib/finance/fees.js';
import { owesMoneySql } from '#lib/server/reservation/payment-due.js';
import { entriesStatement, listForSubject, type RecordEntryInput } from './financial-entry-service';

/**
 * A Stripe invoice drawn by hand rather than by a subscription (#3555): what
 * staff send when the site is down and a member still has to pay.
 */

/** A booking further ahead than this is not what the invoice was for. */
const BOOKING_LEAD_MS = 86400_000;

interface Line {
	description: string;
	amountCents: number;
	category: 'equipment' | 'reservation';
}

/** Gear is equipment income. Anything else on a one-off invoice is room time (#3528). */
function categoryOf(description: string): Line['category'] {
	if (/practice|rehears/i.test(description)) return 'reservation';
	return /\b(rental|equipment|gear|PA)\b/i.test(description) ? 'equipment' : 'reservation';
}

/**
 * The invoice's lines, adding up to what was paid. A discount, a tax or a line
 * the event left out falls on the largest line.
 */
function paidLines(invoice: Stripe.Invoice): Line[] {
	const lines = (invoice.lines?.data ?? [])
		.filter((l) => l.amount > 0)
		.map((l): Line => {
			const description = l.description ?? 'One-off invoice';
			return { description, amountCents: l.amount, category: categoryOf(description) };
		})
		.sort((a, b) => b.amountCents - a.amountCents);
	if (lines.length === 0) {
		return [
			{ description: 'One-off invoice', amountCents: invoice.amount_paid, category: 'reservation' }
		];
	}
	lines[0].amountCents += invoice.amount_paid - lines.reduce((sum, l) => sum + l.amountCents, 0);
	return lines;
}

/** The PaymentIntent that paid it, or null when it was marked paid outside Stripe. */
async function paymentIntentOf(invoiceId: string, customerId: string): Promise<string | null> {
	const { data } = await stripe.invoices.list({
		customer: customerId,
		status: 'paid',
		limit: 100,
		expand: ['data.payments']
	});
	const found = data.find((i) => i.id === invoiceId);
	// Thrown so Stripe redelivers, rather than booking a card payment as cash.
	if (!found) throw new Error(`Paid invoice ${invoiceId} is not in Stripe's list`);
	for (const { payment } of found.payments?.data ?? []) {
		const pi = payment.payment_intent;
		if (pi) return typeof pi === 'string' ? pi : pi.id;
	}
	return null;
}

/**
 * The bookings the practice-space lines paid for: the member's unpaid ones
 * owing exactly a line's amount. An amount with more or fewer bookings than
 * lines is ambiguous and settles none, which leaves them for staff.
 */
async function bookingsPaidBy(lines: Line[], userId: string, paidAt: Date): Promise<string[]> {
	const owing = await db
		.select({ id: reservation.id, cashDueCents: reservation.cashDueCents })
		.from(reservation)
		.where(
			and(
				eq(reservation.createdByUserId, userId),
				owesMoneySql(),
				lt(reservation.startsAt, new Date(paidAt.getTime() + BOOKING_LEAD_MS))
			)
		)
		.orderBy(asc(reservation.startsAt));

	const room = lines.filter((l) => l.category === 'reservation').map((l) => l.amountCents);
	return [...new Set(room)].flatMap((amount) => {
		const matches = owing.filter((r) => r.cashDueCents === amount);
		return matches.length === room.filter((a) => a === amount).length
			? matches.map((r) => r.id)
			: [];
	});
}

/**
 * Record a paid one-off invoice, and mark the booking it paid for as paid so
 * the desk does not take the money a second time. One batch: a redelivered
 * event finds either all of it or none.
 */
export async function recordOneOffInvoice(
	invoice: Stripe.Invoice,
	userId: string | null
): Promise<void> {
	const customerId = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
	if (!invoice.id || !customerId || !(invoice.amount_paid > 0)) return;
	if ((await listForSubject('other', invoice.id)).length > 0) return;

	const paidAtSecs = invoice.status_transitions?.paid_at;
	const paidAt = paidAtSecs ? new Date(paidAtSecs * 1000) : new Date();
	const lines = paidLines(invoice);
	const paymentIntentId = await paymentIntentOf(invoice.id, customerId);
	const bookings = userId ? await bookingsPaidBy(lines, userId, paidAt) : [];

	const base = {
		occurredAt: paidAt,
		settlement: paymentIntentId ? ('stripe' as const) : ('cash' as const),
		stripePaymentRecordId: paymentIntentId,
		subjectType: 'other' as const,
		subjectId: invoice.id,
		userId,
		metadata: { invoiceId: invoice.id, reservationIds: bookings }
	};
	const [first, ...rest] = lines.map((l): RecordEntryInput => ({
		...base,
		amountCents: l.amountCents,
		kind: 'earned',
		category: l.category,
		description: `${l.description} (Stripe invoice)`
	}));
	if (paymentIntentId) {
		rest.push({
			...base,
			amountCents: -calculateProcessingFee(invoice.amount_paid),
			kind: 'spent',
			category: 'card_fees',
			description: 'Card processing'
		});
	}

	// A refund from the booking returns the whole payment, so only a booking
	// that was the whole invoice carries it.
	const refundable = lines.length === 1 ? paymentIntentId : null;
	const settle = bookings.map((id) =>
		db
			.update(reservation)
			.set({ paidAt, cashDueCents: 0, stripePaymentRecordId: refundable, updatedAt: new Date() })
			.where(and(eq(reservation.id, id), isNull(reservation.paidAt)))
	);
	const cache =
		refundable && userId && bookings.length === 1
			? [
					db
						.insert(paymentCache)
						.values({
							id: refundable,
							userId,
							reservationId: bookings[0],
							stripeCustomerId: customerId,
							amountCents: invoice.amount_paid,
							currency: invoice.currency ?? 'usd',
							paymentMethod: 'Card',
							status: 'completed',
							paidAt
						})
						.onConflictDoNothing()
				]
			: [];
	await db.batch([entriesStatement([first, ...rest]), ...settle, ...cache]);
}
