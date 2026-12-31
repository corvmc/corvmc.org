import { describe, it, expect, beforeEach, vi } from 'vitest';
import type Stripe from 'stripe';

/** A Stripe invoice drawn by hand (#3555), through the webhook handler and a real SQLite. */

const { sqlite, testDb } = await vi.hoisted(async () => {
	const { migratedSqlite } = await import('#lib/server/testing/migrated-sqlite.js');
	return migratedSqlite();
});

vi.mock('#lib/server/db/index.js', () => ({ db: testDb }));
vi.mock('$app/env/private', async () => (await import('#lib/testing/env-mock.js')).envMock({}));

const { initStripe } = await import('#lib/server/stripe.js');
const { createFakeGateway } = await import('#lib/server/finance/gateway/fake-gateway.js');
const { calculateProcessingFee } = await import('#lib/finance/fees.js');
const { handleInvoicePaid } = await import('./webhook-handlers');

const PAID = new Date('2026-10-21T22:04:46Z');
const secs = (d: Date) => Math.floor(d.getTime() / 1000);
const DAY = 86400_000;

function invoice(lines: [string, number][], over: Partial<Stripe.Invoice> = {}): Stripe.Invoice {
	return {
		id: 'in_1',
		customer: 'cus_1',
		status: 'paid',
		parent: null,
		amount_paid: lines.reduce((sum, [, amount]) => sum + amount, 0),
		status_transitions: { paid_at: secs(PAID) },
		lines: { data: lines.map(([description, amount]) => ({ description, amount })) },
		...over
	} as unknown as Stripe.Invoice;
}

/** What Stripe answers when asked how the invoice was paid. */
function paidWith(paymentIntent: string | null) {
	const payments = paymentIntent
		? [{ payment: { type: 'payment_intent', payment_intent: paymentIntent } }]
		: [];
	const gateway = createFakeGateway();
	const list = async () => ({ data: [{ id: 'in_1', payments: { data: payments } }] });
	initStripe({ ...gateway, invoices: { list } } as unknown as typeof gateway);
}

function booking(
	id: string,
	cashDue: number | null,
	startsAt = new Date(PAID.getTime() - 3 * DAY)
) {
	sqlite
		.prepare(
			`insert into reservation (id, booker_type, booker_id, created_by_user_id, status, starts_at, ends_at, cash_due_cents)
			 values (?, 'user', 'user-1', 'user-1', 'confirmed', ?, ?, ?)`
		)
		.run(id, secs(startsAt), secs(startsAt) + 7200, cashDue);
}

const earned = () =>
	sqlite
		.prepare(
			`select category, amount_cents, settlement, stripe_payment_record_id pi, user_id, occurred_at
			 from financial_entry where kind = 'earned' order by amount_cents desc`
		)
		.all() as Record<string, unknown>[];
const fees = () =>
	sqlite.prepare(`select amount_cents from financial_entry where kind = 'spent'`).all();
const paid = (id: string) =>
	sqlite
		.prepare(
			`select paid_at, cash_due_cents, stripe_payment_record_id pi from reservation where id = ?`
		)
		.get(id);

beforeEach(() => {
	for (const t of ['financial_entry', 'payment_cache', 'reservation', 'user'])
		sqlite.exec(`delete from ${t}`);
	sqlite.exec(
		`insert into user (id, name, email, email_verified, stripe_id, created_at, updated_at)
		 values ('user-1', 'Member', 'member@example.com', 0, 'cus_1', unixepoch(), unixepoch())`
	);
	paidWith('pi_1');
});

describe('a paid one-off invoice', () => {
	it('is recorded by line: rental as equipment, practice space as reservation', async () => {
		await handleInvoicePaid(
			invoice([
				['PA Rental', 4600],
				['Practice Space Reservation', 1500]
			])
		);
		const base = { settlement: 'stripe', pi: 'pi_1', user_id: 'user-1', occurred_at: secs(PAID) };
		expect(earned()).toEqual([
			{ ...base, category: 'equipment', amount_cents: 4600 },
			{ ...base, category: 'reservation', amount_cents: 1500 }
		]);
		expect(fees()).toEqual([{ amount_cents: -calculateProcessingFee(6100) }]);
	});

	it('is recorded once when Stripe redelivers it', async () => {
		const inv = invoice([['Practice Space Reservation', 3000]]);
		await handleInvoicePaid(inv);
		await handleInvoicePaid(inv);
		expect(earned()).toHaveLength(1);
		expect(fees()).toHaveLength(1);
	});

	it('records what was paid when a discount makes the lines add up to more', async () => {
		await handleInvoicePaid(
			invoice(
				[
					['PA Rental', 4600],
					['Practice Space Reservation', 1500]
				],
				{ amount_paid: 5100 }
			)
		);
		expect(earned().map((e) => e.amount_cents)).toEqual([3600, 1500]);
	});

	it('is recorded without a member when the customer is not one', async () => {
		await handleInvoicePaid(
			invoice([['Practice Space Reservation', 3000]], { customer: 'cus_stranger' })
		);
		expect(earned()).toMatchObject([{ amount_cents: 3000, user_id: null }]);
	});

	it('has no card fee when it was marked paid outside Stripe', async () => {
		paidWith(null);
		await handleInvoicePaid(invoice([['Practice Space Reservation', 3000]]));
		expect(earned()).toMatchObject([{ settlement: 'cash', pi: null }]);
		expect(fees()).toEqual([]);
	});
});

describe('the booking a one-off invoice paid for', () => {
	it('is marked paid, so the desk is not asked to take the money again', async () => {
		booking('res-1', 3000);
		await handleInvoicePaid(invoice([['Practice Space Reservation', 3000]]));
		expect(paid('res-1')).toEqual({ paid_at: secs(PAID), cash_due_cents: 0, pi: 'pi_1' });
		expect(earned()).toHaveLength(1);
	});

	it('carries no payment to refund when the invoice also billed something else', async () => {
		booking('res-1', 1500);
		await handleInvoicePaid(
			invoice([
				['PA Rental', 4600],
				['Practice Space Reservation', 1500]
			])
		);
		expect(paid('res-1')).toEqual({ paid_at: secs(PAID), cash_due_cents: 0, pi: null });
	});

	it.each([
		['owes a different amount', () => booking('res-1', 1500)],
		['was never priced', () => booking('res-1', null)],
		['is next week', () => booking('res-1', 3000, new Date(PAID.getTime() + 7 * DAY))],
		[
			'is one of two that match',
			() => {
				booking('res-1', 3000);
				booking('res-2', 3000);
			}
		]
	])('is left alone when it %s', async (_, arrange) => {
		arrange();
		await handleInvoicePaid(invoice([['Practice Space Reservation', 3000]]));
		expect(paid('res-1')).toMatchObject({ paid_at: null });
		expect(earned()).toHaveLength(1);
	});
});
