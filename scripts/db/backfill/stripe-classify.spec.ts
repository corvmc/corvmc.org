/**
 * #3528: the backfill read the word "Invoice" as membership, so a practice
 * room billed by hand-drawn invoice landed in the membership total. The class
 * is a classifier keyed on a charge's description rather than on what the
 * invoice billed. Both invoice shapes go through the classifier, and the
 * correction runs over every state a membership row can be in.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync, globSync } from 'node:fs';
import Database from 'better-sqlite3';
import type Stripe from 'stripe';
import { bucketOf, invoiceKinds, reclassifySql } from './stripe-classify';

const invoice = (id: string, pi: string, subscription: boolean) =>
	({
		id,
		parent: subscription ? { subscription_details: { subscription: 'sub_1' } } : null,
		payments: { data: [{ payment: { type: 'payment_intent', payment_intent: pi } }] }
	}) as unknown as Stripe.Invoice;

const charge = (pi: string, description: string, amount = 4500) =>
	({ id: `ch_${pi}`, payment_intent: pi, description, amount, metadata: {} }) as Stripe.Charge;

describe('bucketOf for an invoice charge', () => {
	const kinds = invoiceKinds([
		invoice('in_sub', 'pi_sub', true),
		invoice('in_room', 'pi_room', false)
	]);

	it('books a subscription invoice as membership', () => {
		expect(bucketOf(charge('pi_sub', 'Payment for Invoice'), kinds)).toBe('membership');
	});

	it('books a one-off invoice as a reservation, whatever the amount', () => {
		expect(bucketOf(charge('pi_room', 'Payment for Invoice', 4533), kinds)).toBe('reservation');
	});

	it('does not read the word Invoice as membership when no invoice resolves', () => {
		expect(bucketOf(charge('pi_x', 'Payment for Invoice', 1234), kinds)).toBe('other');
	});
});

function migrationDdl(table: string): string[] {
	const marker = `CREATE TABLE \`${table}\``;
	const file = globSync('migrations/*/migration.sql')
		.sort()
		.find((f) => readFileSync(f, 'utf8').includes(marker));
	if (!file) throw new Error(`no migration creates ${table}`);
	return readFileSync(file, 'utf8')
		.split('--> statement-breakpoint')
		.map((c) => c.trim())
		.filter((c) => c.includes(marker));
}

describe('reclassifySql', () => {
	let db: Database.Database;
	let n = 0;

	function seed(o: {
		pi: string | null;
		subject: string;
		description: string;
		metadata: string;
		category?: string;
	}) {
		const id = `fe-${n++}`;
		db.prepare(
			`INSERT INTO financial_entry (id, amount_cents, kind, category, occurred_at, settlement,
				stripe_payment_record_id, subject_type, subject_id, description, metadata)
			 VALUES (?, 4500, 'earned', ?, 1790000000, 'stripe', ?, 'membership', ?, ?, ?)`
		).run(id, o.category ?? 'membership', o.pi, o.subject, o.description, o.metadata);
		return id;
	}

	const row = (id: string) =>
		db
			.prepare('select category, subject_type, description from financial_entry where id = ?')
			.get(id) as { category: string; subject_type: string; description: string };

	beforeEach(() => {
		db = new Database(':memory:');
		db.exec('CREATE TABLE user (id text PRIMARY KEY)');
		db.exec('CREATE TABLE project (id text PRIMARY KEY)');
		for (const stmt of migrationDdl('financial_entry')) db.exec(stmt);
	});

	it('changes only the backfilled one-off invoice row', () => {
		const backfilled = {
			description: 'Membership (backfilled from Stripe)',
			metadata: '{"backfilled":true,"source":"stripe"}'
		};
		const oneOff = seed({ pi: 'pi_room', subject: 'pi_room', ...backfilled });
		const subscription = seed({ pi: 'pi_sub', subject: 'pi_sub', ...backfilled });
		const live = seed({
			pi: null,
			subject: 'in_live',
			description: 'Sustaining contribution — A Member',
			metadata: '{"invoiceId":"in_live","coveringFees":false}'
		});
		// Same payment as the one-off, but written by the live path.
		const liveSamePi = seed({
			pi: 'pi_room',
			subject: 'in_room',
			description: 'Sustaining contribution — A Member',
			metadata: '{"invoiceId":"in_room"}'
		});

		db.exec(reclassifySql(['pi_room']));

		expect(row(oneOff)).toEqual({
			category: 'reservation',
			subject_type: 'reservation',
			description: 'Practice room (backfilled from Stripe)'
		});
		for (const id of [subscription, live, liveSamePi])
			expect(row(id).category, id).toBe('membership');
		expect(row(live).description).toBe('Sustaining contribution — A Member');
	});

	it('writes nothing the second time', () => {
		const id = seed({
			pi: 'pi_room',
			subject: 'pi_room',
			description: 'Membership (backfilled from Stripe)',
			metadata: '{"backfilled":true,"source":"stripe"}'
		});
		db.exec(reclassifySql(['pi_room']));
		const changes = db.prepare('select changes() as n').get() as { n: number };
		db.exec(reclassifySql(['pi_room']));
		expect(changes.n).toBe(1);
		expect((db.prepare('select changes() as n').get() as { n: number }).n).toBe(0);
		expect(row(id).category).toBe('reservation');
	});
});
