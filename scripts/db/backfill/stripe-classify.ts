import type Stripe from 'stripe';

/** Half an hour at the $15 room rate. Confirmed: the rate has never moved. */
const HALF_HOUR_CENTS = 750;

export type Bucket = 'membership' | 'ticket' | 'reservation' | 'other';
export type InvoiceKind = 'subscription' | 'one_off';

export const q = (s: string | null | undefined) =>
	s == null ? 'NULL' : `'${s.replace(/'/g, "''")}'`;

/**
 * The id the app itself records, which is the PaymentIntent and not the
 * charge. Keying on the charge id instead double-counted a sale the live
 * writer had already captured: same payment, two identifiers, so neither
 * guard matched and the fee row it writes was invisible.
 */
export const recordId = (c: Stripe.Charge) =>
	typeof c.payment_intent === 'string' ? c.payment_intent : (c.payment_intent?.id ?? c.id);

/**
 * Which paid invoice each PaymentIntent settled, as subscription or one-off.
 * A subscription invoice names its subscription under `parent`, the same test
 * the live `handleInvoicePaid` makes; an invoice without one was drawn by hand.
 * `payments` must be expanded on the list call.
 */
export function invoiceKinds(invoices: Stripe.Invoice[]): Map<string, InvoiceKind> {
	const kinds = new Map<string, InvoiceKind>();
	for (const inv of invoices) {
		const kind: InvoiceKind = inv.parent?.subscription_details ? 'subscription' : 'one_off';
		for (const p of inv.payments?.data ?? []) {
			const pi = p.payment.type === 'payment_intent' ? p.payment.payment_intent : null;
			const id = typeof pi === 'string' ? pi : pi?.id;
			if (id) kinds.set(id, kind);
		}
	}
	return kinds;
}

export async function loadInvoiceKinds(stripe: Stripe): Promise<Map<string, InvoiceKind>> {
	const invoices: Stripe.Invoice[] = [];
	for await (const i of stripe.invoices.list({
		status: 'paid',
		limit: 100,
		expand: ['data.payments']
	}))
		invoices.push(i);
	return invoiceKinds(invoices);
}

/**
 * What a charge was for.
 *
 * Metadata first, then the invoice: a subscription is membership, any other
 * invoice a booking (#3528). Last the room-rate ladder: an exact multiple of
 * half an hour at $15 is room time.
 */
export function bucketOf(c: Stripe.Charge, kinds: Map<string, InvoiceKind>): Bucket {
	const m = c.metadata ?? {};
	if (m.purchase_id || m.ticket_order_id || m.ticket_quantity) return 'ticket';
	if (m.reservation_id) return 'reservation';
	const kind = kinds.get(recordId(c));
	if (kind === 'one_off') return 'reservation';
	if (kind === 'subscription' || (c.description ?? '').includes('Subscription'))
		return 'membership';
	if (c.amount % HALF_HOUR_CENTS === 0) return 'reservation';
	return 'other';
}

/**
 * Moves rows the first backfill wrote as membership onto reservation. Only a
 * row the backfill wrote qualifies (its description and `source` say so), so a
 * live subscription entry, keyed on the invoice, is never touched. Re-running
 * matches nothing, because the category no longer reads membership.
 */
export function reclassifySql(paymentIntentIds: string[]): string {
	const out: string[] = [];
	for (let i = 0; i < paymentIntentIds.length; i += 50) {
		const ids = paymentIntentIds
			.slice(i, i + 50)
			.map((id) => q(id))
			.join(', ');
		out.push(
			`UPDATE financial_entry SET category = 'reservation', subject_type = 'reservation',\n` +
				`  description = 'Practice room (backfilled from Stripe)'\n` +
				`WHERE category = 'membership' AND subject_type = 'membership'\n` +
				`  AND description = 'Membership (backfilled from Stripe)'\n` +
				`  AND json_extract(metadata, '$.source') = 'stripe'\n` +
				`  AND json_extract(metadata, '$.backfilled') = 1\n` +
				`  AND stripe_payment_record_id IN (${ids});`
		);
	}
	return out.join('\n\n');
}
