import { describe, it, expect, beforeEach, vi } from 'vitest';

/** What a purchase entered at intake books, over a real SQLite: every way in, and who paid. */

const { sqlite, testDb } = await vi.hoisted(async () => {
	const { migratedSqlite } = await import('#lib/server/testing/migrated-sqlite.js');
	return migratedSqlite();
});
vi.mock('#lib/server/db/index.js', () => ({ db: testDb }));
vi.mock('#lib/server/sentry.js', () => ({ captureException: vi.fn() }));

const acquisitions = await import('#lib/server/inventory/acquisition-service.js');
const { listSpending } = await import('./spending');

const totals = () =>
	Object.fromEntries(
		(
			sqlite
				.prepare(
					`select kind || '/' || category as line, coalesce(user_id, '') as who, sum(amount_cents) as cents
					from financial_entry group by kind, category, user_id having sum(amount_cents) <> 0`
				)
				.all() as { line: string; who: string; cents: number }[]
		).map((r) => [r.who ? `${r.line}:${r.who}` : r.line, r.cents])
	);

const purchase = (over: Record<string, unknown> = {}) => ({
	kind: 'purchase' as const,
	occurredAt: new Date('2026-11-10T20:00:00Z'),
	sourceName: 'String Shop',
	totalCents: 2500,
	...over
});
const LINES = [{ itemId: 'item-1', quantity: 2, unitValueCents: 1000 }];

beforeEach(() => {
	for (const t of [
		'financial_entry',
		'stock_movement',
		'acquisition_line',
		'acquisition',
		'inventory_item',
		'user'
	]) {
		sqlite.exec(`delete from ${t}`);
	}
	sqlite.exec(`
		insert into user (id, name, email, email_verified) values
			('u-pat', 'Pat', 'p@example.com', 1), ('u-kim', 'Kim', 'k@example.com', 1);
		insert into inventory_item (id, name, kind, category_id) values ('item-1', 'Strings', 'bulk', 'cat-1')`);
});

describe('an itemised receipt', () => {
	it('books its total, as one without lines does', async () => {
		await acquisitions.recordAcquisitionBulk({ ...purchase(), lines: LINES });
		expect(totals()).toEqual({ 'spent/equipment': -2500 });
	});

	it('books the value of an itemised gift of goods', async () => {
		await acquisitions.recordAcquisitionBulk({
			...purchase({ kind: 'donation', totalCents: undefined, fairValueCents: 4000 }),
			lines: LINES
		});
		expect(totals()).toEqual({ 'in_kind/donation': 4000 });
	});
});

describe('who paid for a purchase', () => {
	it('owes a payer, and books the cost alone', async () => {
		const { id } = await acquisitions.recordAcquisition(purchase({ paidByUserId: 'u-pat' }));
		expect(totals()).toEqual({ 'spent/equipment': -2500 });
		expect(await acquisitions.countAwaitingReimbursement()).toBe(1);
		expect((await listSpending({ owed: true })).rows).toMatchObject([
			{ acquisitionId: id, payerName: 'Pat' }
		]);
	});

	it.each(['lines', 'no lines'])('books a gift as a donation too, with %s', async (how) => {
		const gift = purchase({ paidByUserId: 'u-pat', paidAsGift: true });
		if (how === 'lines') await acquisitions.recordAcquisitionBulk({ ...gift, lines: LINES });
		else await acquisitions.recordAcquisition(gift);

		expect(totals()).toEqual({ 'spent/equipment': -2500, 'earned/donation:u-pat': 2500 });
		expect(await acquisitions.countAwaitingReimbursement()).toBe(0);
		expect((await listSpending()).rows).toMatchObject([
			{ amountCents: 2500, gift: true, owed: false, payerName: 'Pat' }
		]);
	});

	it('follows a correction of the total, the giver, and the gift itself', async () => {
		const { id } = await acquisitions.recordAcquisition(
			purchase({ paidByUserId: 'u-pat', paidAsGift: true })
		);
		const pay = (over: object) =>
			acquisitions.updateAcquisition(id, { paidByUserId: 'u-pat', paidAsGift: true, ...over });

		await pay({ totalCents: 3000 });
		expect(totals()).toEqual({ 'spent/equipment': -3000, 'earned/donation:u-pat': 3000 });
		await pay({ paidByUserId: 'u-kim' });
		expect(totals()).toEqual({ 'spent/equipment': -3000, 'earned/donation:u-kim': 3000 });
		await pay({ paidByUserId: null });
		expect(totals()).toEqual({ 'spent/equipment': -3000 });
		await pay({ paidAsGift: false });
		expect(await acquisitions.countAwaitingReimbursement()).toBe(1);
	});
});
