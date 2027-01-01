import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * Money out (#3560), from the remotes to the ledger, over a real SQLite. The
 * ledger is read back through `totalsByKindAndCategory`, which is what the
 * annual report is built from.
 */

const { sqlite, testDb } = await vi.hoisted(async () => {
	const { migratedSqlite } = await import('#lib/server/testing/migrated-sqlite.js');
	return migratedSqlite({ foreignKeys: true });
});
const auth = vi.hoisted(() => ({ held: [] as string[] }));
const recordAuditEntry = vi.hoisted(() => vi.fn(async (_entry: unknown) => undefined));

vi.mock('#lib/server/db/index.js', () => ({ db: testDb }));
vi.mock('#lib/server/sentry.js', () => ({ captureException: vi.fn() }));
vi.mock('#lib/server/audit/audit-service.js', () => ({ recordAuditEntry }));
vi.mock('#lib/server/authorization.js', async () =>
	(await import('#lib/server/testing/mock-remote-guards.js')).guardsFor(() => auth.held)
);
vi.mock('$app/server', async () =>
	(await import('#lib/server/testing/mock-remote-guards.js')).appServerMock()
);

const remote = (await import('./money.remote')) as unknown as Record<
	string,
	(data?: unknown) => Promise<any>
>;
const { totalsByKindAndCategory } = await import('#lib/server/finance/financial-entry-service.js');

const TREASURER = ['finance.read', 'finance.record'];
const REVIEWER = ['finance.read'];

const expense = (over: Record<string, unknown> = {}) => ({
	paidTo: 'Valley Electric',
	category: 'utilities',
	amountCents: 5000,
	paidAt: '2026-11-10',
	paidBy: 'cmc',
	...over
});

/** One month's report lines, without the ones that net to zero. */
async function month(m: number, year = 2026) {
	const rows = await totalsByKindAndCategory({
		from: new Date(Date.UTC(year, m - 1, 1, 8)),
		to: new Date(Date.UTC(year, m, 1, 8))
	});
	return Object.fromEntries(
		rows.filter((r) => r.totalCents !== 0).map((r) => [`${r.kind}/${r.category}`, r.totalCents])
	);
}

const audited = () =>
	recordAuditEntry.mock.calls.map(([e]) => (e as unknown as { action: string }).action);

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-05T20:00:00Z') });
	auth.held = TREASURER;
	for (const t of ['financial_entry', 'expense', 'bill', 'acquisition', 'user']) {
		sqlite.exec(`delete from ${t}`);
	}
	sqlite.exec(
		`insert into user (id, name, email, email_verified) values
			('usr-1', 'Treasurer', 't@example.com', 1), ('u-pat', 'Pat', 'pat@example.com', 1)`
	);
	recordAuditEntry.mockClear();
});

describe('who paid', () => {
	it('books a CMC payment as spending', async () => {
		await remote.recordExpense(expense());
		expect(await month(11)).toEqual({ 'spent/utilities': -5000 });
	});

	it('books what is owed once, and reimbursing adds nothing', async () => {
		const { id } = await remote.recordExpense(expense({ paidBy: 'owed', paidByUserId: 'u-pat' }));
		expect((await remote.getExpensesPage({ owed: true })).rows).toMatchObject([
			{ subjectId: id, owed: true, payerName: 'Pat' }
		]);

		await remote.reimburseExpense({ id });
		expect((await remote.getExpensesPage({ owed: true })).rows).toEqual([]);
		expect(await month(11)).toEqual({ 'spent/utilities': -5000 });
		expect(await month(1, 2027)).toEqual({});
	});

	it('books a gift as a donation and the cost it covered', async () => {
		await remote.recordExpense(expense({ paidBy: 'gift', paidByUserId: 'u-pat' }));
		expect(await month(11)).toEqual({ 'earned/donation': 5000, 'spent/utilities': -5000 });
		expect(sqlite.prepare(`select distinct settlement from financial_entry`).pluck().all()).toEqual(
			['none']
		);
	});

	it.each(['owed', 'gift'])('refuses %s without a payer, and writes nothing', async (paidBy) => {
		await expect(remote.recordExpense(expense({ paidBy }))).rejects.toMatchObject({ status: 400 });
		await expect(
			remote.recordExpense(expense({ paidBy, paidByUserId: 'nobody' }))
		).rejects.toMatchObject({ status: 400 });
		expect(await month(11)).toEqual({});
	});

	it('refuses a date in the future and an amount of zero', async () => {
		await expect(remote.recordExpense(expense({ paidAt: '2027-01-06' }))).rejects.toMatchObject({
			status: 400
		});
		await expect(remote.recordExpense(expense({ amountCents: 0 }))).rejects.toMatchObject({
			status: 400
		});
	});
});

describe('corrections', () => {
	it('move the money in the month it was paid, however often it is edited', async () => {
		const { id } = await remote.recordExpense(expense({ paidBy: 'gift', paidByUserId: 'u-pat' }));
		await remote.updateExpense({ id, ...expense({ amountCents: 7000, category: 'insurance' }) });
		expect(await month(11)).toEqual({ 'spent/insurance': -7000 });

		await remote.updateExpense({ id, ...expense({ amountCents: 6000, paidAt: '2026-12-02' }) });
		expect(await month(11)).toEqual({});
		expect(await month(12)).toEqual({ 'spent/utilities': -6000 });
		expect(await month(1, 2027)).toEqual({});

		const { rows, totalCents } = await remote.getExpensesPage({});
		expect(rows).toMatchObject([{ subjectId: id, category: 'utilities', amountCents: 6000 }]);
		expect(totalCents).toBe(6000);
	});

	it('leave the ledger alone when only the notes change, and keep the text out of the log', async () => {
		const { id } = await remote.recordExpense(expense());
		await remote.updateExpense({ id, ...expense({ notes: 'private words' }) });
		expect(sqlite.prepare('select count(*) from financial_entry').pluck().get()).toBe(1);
		expect(audited()).toEqual(['expense.recorded', 'expense.changed']);
		expect(JSON.stringify(recordAuditEntry.mock.calls)).not.toContain('private words');
	});

	it('keep a reimbursement while the payer is the same, and drop it for another', async () => {
		const owed = expense({ paidBy: 'owed', paidByUserId: 'u-pat' });
		const { id } = await remote.recordExpense(owed);
		await remote.reimburseExpense({ id });
		await remote.updateExpense({ id, ...owed, amountCents: 5100 });
		expect((await remote.getExpenseDetail(id)).reimbursedAt).not.toBeNull();
		await remote.updateExpense({ id, ...owed, paidByUserId: 'usr-1' });
		expect((await remote.getExpenseDetail(id)).reimbursedAt).toBeNull();
	});

	it('take a removed expense off the report and the list', async () => {
		const { id } = await remote.recordExpense(expense());
		await remote.removeExpense({ id });
		expect(await month(11)).toEqual({});
		expect((await remote.getExpensesPage({})).rows).toEqual([]);
		await expect(remote.removeExpense({ id })).rejects.toMatchObject({ status: 404 });
		await expect(remote.getExpenseDetail(id)).rejects.toMatchObject({ status: 404 });
	});
});

describe('monthly bills', () => {
	const rent = { paidTo: 'Landlord', category: 'facility', firstDueOn: '2026-11-01' };
	const payment = { amountCents: 90_000, paidAt: '2026-11-01', paidBy: 'cmc' };
	const dueMonths = async () =>
		(await remote.getExpensesPage({})).due.map((d: { month: string }) => d.month);

	async function addRent() {
		await remote.addBill({ ...rent, amountCents: 90_000 });
		return (await remote.getBillsPage()).bills[0].id as string;
	}

	it('post nothing until a month is recorded, then only that month', async () => {
		const billId = await addRent();
		expect(await dueMonths()).toEqual(['2026-11', '2026-12', '2027-01']);
		expect(await month(11)).toEqual({});

		await remote.recordBillMonth({ billId, month: '2026-11', ...payment });
		expect(await dueMonths()).toEqual(['2026-12', '2027-01']);
		expect(await month(11)).toEqual({ 'spent/facility': -90_000 });
	});

	it('record a month once, and list it again when its expense is removed', async () => {
		const billId = await addRent();
		const again = () => remote.recordBillMonth({ billId, month: '2026-11', ...payment });
		await again();
		await expect(again()).rejects.toMatchObject({ status: 409 });
		// The index refuses what two people saving at once would both pass.
		expect(() =>
			sqlite.exec(`insert into expense (id, paid_to, category, amount_cents, paid_at, bill_id, bill_month)
				values ('x', 'L', 'facility', 1, 1, '${billId}', '2026-11')`)
		).toThrow(/unique/i);

		const [row] = (await remote.getExpensesPage({})).rows;
		await remote.removeExpense({ id: row.subjectId });
		expect(await dueMonths()).toContain('2026-11');
		await again();
		expect(await month(11)).toEqual({ 'spent/facility': -90_000 });
	});

	it('refuse a month that is not due', async () => {
		const billId = await addRent();
		for (const month of ['2026-10', '2027-06']) {
			await expect(remote.recordBillMonth({ billId, month, ...payment })).rejects.toMatchObject({
				status: 400
			});
		}
	});

	it('record a month with no charge, which stays on the list', async () => {
		const billId = await addRent();
		await remote.recordBillMonth({ billId, month: '2026-11', ...payment, amountCents: 0 });
		expect(await dueMonths()).not.toContain('2026-11');
		expect((await remote.getExpensesPage({})).rows).toMatchObject([{ amountCents: 0 }]);
	});

	it('stop coming due once ended, and keep what was recorded', async () => {
		const billId = await addRent();
		await remote.recordBillMonth({ billId, month: '2026-11', ...payment });
		await remote.updateBill({ id: billId, ...rent, amountCents: 95_000, dueDay: 1 });
		await remote.endBill({ id: billId });
		expect(await dueMonths()).toEqual([]);
		expect(await month(11)).toEqual({ 'spent/facility': -90_000 });
		expect(audited()).toEqual(['bill.added', 'expense.recorded', 'bill.changed', 'bill.ended']);
	});
});

describe('the list', () => {
	it('includes a purchase entered at intake, and leaves out card fees', async () => {
		sqlite.exec(`
			insert into acquisition (id, kind, occurred_at, source_name, total_cents, paid_by_user_id)
				values ('acq-1', 'purchase', 1793000000, 'String Shop', 2500, 'u-pat');
			insert into financial_entry (id, amount_cents, kind, category, occurred_at, settlement, subject_type, subject_id, description)
				values ('e1', -2500, 'spent', 'equipment', 1793000000, 'none', 'acquisition', 'acq-1:spend', 'Strings'),
					('e2', -90, 'spent', 'card_fees', 1793000000, 'stripe', 'ticket', 't1', 'Card processing')`);

		expect((await remote.getExpensesPage({})).rows).toMatchObject([
			{ acquisitionId: 'acq-1', paidTo: 'String Shop', amountCents: 2500, owed: true }
		]);
	});

	it('filters by category and by club day, the last day included', async () => {
		await remote.recordExpense(expense({ paidAt: '2026-11-30' }));
		await remote.recordExpense(expense({ paidAt: '2026-12-01', category: 'insurance' }));
		const ids = async (f: object) =>
			(await remote.getExpensesPage(f)).rows.map((r: { category: string }) => r.category);
		expect(await ids({ from: '2026-11-01', to: '2026-11-30' })).toEqual(['utilities']);
		expect(await ids({ category: 'insurance' })).toEqual(['insurance']);
	});
});

describe('access', () => {
	const writes: [string, object][] = [
		['recordExpense', expense()],
		['updateExpense', { id: 'x', ...expense() }],
		['removeExpense', { id: 'x' }],
		['reimburseExpense', { id: 'x' }],
		['reimburseShowCost', { id: 'x' }],
		['recordBillMonth', { billId: 'x', month: '2026-11', ...expense() }],
		['addBill', {}],
		['updateBill', { id: 'x' }],
		['endBill', { id: 'x' }]
	];

	it.each(writes)('a reviewer may not call %s', async (name, data) => {
		auth.held = REVIEWER;
		await expect(remote[name](data)).rejects.toMatchObject({ status: 403 });
	});

	it('a reviewer may read all three pages, and is told they may not record', async () => {
		const { id } = await remote.recordExpense(expense());
		auth.held = REVIEWER;
		for (const read of [
			remote.getExpensesPage({}),
			remote.getBillsPage(),
			remote.getExpenseDetail(id)
		]) {
			expect(await read).toMatchObject({ canRecord: false });
		}
	});

	it('nobody else may read them', async () => {
		auth.held = ['inventory.read'];
		for (const read of ['getExpensesPage', 'getBillsPage', 'getExpenseDetail']) {
			await expect(remote[read]({})).rejects.toMatchObject({ status: 403 });
		}
	});
});
