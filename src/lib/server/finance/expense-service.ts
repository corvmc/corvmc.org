import { db } from '#lib/server/db/index.js';
import { expense, type Expense } from '#lib/server/db/schema/expense.js';
import { user } from '#lib/server/db/schema/authentication.js';
import { and, eq, isNull } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { DomainError } from '#lib/server/domain-error.js';
import { isUniqueConstraintError } from '#lib/server/db/constraint-errors.js';
import { recordAuditEntry } from '#lib/server/audit/audit-service.js';
import { changedFields } from '#lib/server/audit/declared.js';
import { listFor } from '#lib/server/media/media-service.js';
import { toLocalDate } from '#lib/utils/format.js';
import type { ExpenseCategory, ExpensePayer } from '#lib/config.js';
import { unrecordedMonths } from './bill-months';
import { getBill } from './bill-service';
import {
	entriesStatement,
	reversalsForSubject,
	type RecordEntryInput
} from './financial-entry-service';

/**
 * What CMC paid for outside intake, shows and contracted work.
 *
 * The row and its ledger entries are written in one batch. A correction
 * reverses the old entries on their own date, so the month that was wrong is
 * the month that is fixed. Not dated today, because the month of the mistake
 * would then hold both amounts (#3560).
 */

export class ExpenseNotFoundError extends DomainError {
	readonly httpStatus = 404;
	constructor() {
		super('That expense does not exist.');
	}
}

export class ExpenseInvalidError extends DomainError {
	readonly httpStatus = 400;
}

export class BillMonthRecordedError extends DomainError {
	readonly httpStatus = 409;
	constructor() {
		super('That month is already recorded.');
	}
}

export interface ExpenseInput {
	paidTo: string;
	category: ExpenseCategory;
	amountCents: number;
	paidAt: Date;
	paidBy: ExpensePayer;
	/** Who paid, for `owed` and `gift`. Ignored for `cmc`. */
	paidByUserId: string | null;
	notes: string | null;
}

/**
 * The entries one expense posts. A gift is two: the donation CMC received and
 * the cost it paid for. Reimbursing an `owed` payer posts neither, because the
 * cost is already here.
 */
function entriesFor(
	id: string,
	e: ExpenseInput,
	actorUserId: string
): [RecordEntryInput, ...RecordEntryInput[]] {
	const gift = e.paidBy === 'gift';
	const shared = {
		occurredAt: e.paidAt,
		// A gift never passes through CMC's account.
		settlement: gift ? ('none' as const) : ('cash' as const),
		settlementGroup: gift ? id : null,
		subjectType: 'expense' as const,
		subjectId: id,
		description: e.paidTo,
		recordedByUserId: actorUserId
	};
	const spent: RecordEntryInput = {
		...shared,
		amountCents: 0 - e.amountCents,
		kind: 'spent',
		category: e.category
	};
	if (!gift) return [spent];
	return [
		{
			...shared,
			amountCents: e.amountCents,
			kind: 'earned',
			category: 'donation',
			userId: e.paidByUserId
		},
		spent
	];
}

async function checked(input: ExpenseInput, opts: { zeroAllowed: boolean }): Promise<ExpenseInput> {
	if (input.amountCents < 0 || (input.amountCents === 0 && !opts.zeroAllowed)) {
		throw new ExpenseInvalidError('Enter an amount above zero.');
	}
	if (toLocalDate(input.paidAt) > toLocalDate(new Date())) {
		throw new ExpenseInvalidError('Enter a date that is not in the future.');
	}
	// Nobody paid for a month with no charge.
	if (input.paidBy === 'cmc' || input.amountCents === 0) {
		return { ...input, paidBy: 'cmc', paidByUserId: null };
	}
	if (!input.paidByUserId) throw new ExpenseInvalidError('Choose who paid.');
	const [payer] = await db
		.select({ id: user.id })
		.from(user)
		.where(eq(user.id, input.paidByUserId))
		.limit(1);
	if (!payer) throw new ExpenseInvalidError('Choose who paid.');
	return input;
}

/** Records one expense and returns its id. `forBill` settles one month of a bill. */
export async function recordExpense(
	raw: ExpenseInput,
	actorUserId: string,
	forBill?: { id: string; month: string }
): Promise<string> {
	const input = await checked(raw, { zeroAllowed: !!forBill });
	if (forBill) await assertMonthDue(forBill);
	const id = crypto.randomUUID();
	try {
		await db.batch([
			db.insert(expense).values({
				id,
				...input,
				billId: forBill?.id ?? null,
				billMonth: forBill?.month ?? null,
				recordedByUserId: actorUserId
			}),
			entriesStatement(entriesFor(id, input, actorUserId))
		]);
	} catch (err) {
		if (isUniqueConstraintError(err)) throw new BillMonthRecordedError();
		throw err;
	}
	await recordAuditEntry({
		action: 'expense.recorded',
		subject: { type: 'expense', id, label: input.paidTo },
		details: summary(input)
	});
	return id;
}

/** One month of a bill, filed under what the bill says it is. */
export async function recordBillMonth(
	billId: string,
	month: string,
	input: Omit<ExpenseInput, 'paidTo' | 'category'>,
	actorUserId: string
): Promise<string> {
	const b = await getBill(billId);
	return recordExpense({ ...input, paidTo: b.paidTo, category: b.category }, actorUserId, {
		id: billId,
		month
	});
}

async function assertMonthDue({ id, month }: { id: string; month: string }): Promise<void> {
	const recorded = await db
		.select({ month: expense.billMonth })
		.from(expense)
		.where(and(eq(expense.billId, id), isNull(expense.removedAt)));
	const months = new Set(recorded.flatMap((r) => (r.month ? [r.month] : [])));
	if (months.has(month)) throw new BillMonthRecordedError();
	if (!unrecordedMonths(await getBill(id), months).some((d) => d.month === month)) {
		throw new ExpenseInvalidError('That month is not due.');
	}
}

async function liveExpense(id: string): Promise<Expense> {
	const [row] = await db
		.select()
		.from(expense)
		.where(and(eq(expense.id, id), isNull(expense.removedAt)))
		.limit(1);
	if (!row) throw new ExpenseNotFoundError();
	return row;
}

const summary = (e: ExpenseInput) => ({
	paidTo: e.paidTo,
	category: e.category,
	amountCents: e.amountCents,
	paidBy: e.paidBy
});

const snapshot = (e: ExpenseInput) => ({
	...summary(e),
	paidAt: toLocalDate(e.paidAt),
	paidByUserId: e.paidByUserId,
	notes: e.notes
});

/** Changes an expense, and moves its money in the ledger when that changed. */
export async function updateExpense(
	id: string,
	raw: ExpenseInput,
	actorUserId: string
): Promise<void> {
	const before = await liveExpense(id);
	const input = await checked(raw, { zeroAllowed: before.billId !== null });
	const changes = changedFields(snapshot(before), snapshot(input));
	if (changes.length === 0) return;

	// A different payer is a different debt, so the old repayment does not settle it.
	const samePayer =
		input.paidBy === 'owed' &&
		before.paidBy === 'owed' &&
		before.paidByUserId === input.paidByUserId;
	const row = db
		.update(expense)
		.set({ ...input, reimbursedAt: samePayer ? before.reimbursedAt : null })
		.where(eq(expense.id, id));

	if (changes.every((c) => c.key === 'notes')) {
		await row;
	} else {
		const reversals = await reversalsForSubject('expense', id, actorUserId);
		await db.batch([row, entriesStatement([...entriesFor(id, input, actorUserId), ...reversals])]);
	}
	await recordAuditEntry({
		action: 'expense.changed',
		subject: { type: 'expense', id, label: input.paidTo },
		// The notes are free text, so the log says they changed and not what they said.
		details: {
			paidTo: input.paidTo,
			changes: changes.map((c) => (c.key === 'notes' ? { ...c, from: null, to: null } : c))
		}
	});
}

export async function removeExpense(id: string, actorUserId: string): Promise<void> {
	const before = await liveExpense(id);
	const row = db.update(expense).set({ removedAt: new Date() }).where(eq(expense.id, id));
	const [first, ...rest] = await reversalsForSubject('expense', id, actorUserId);
	if (first) await db.batch([row, entriesStatement([first, ...rest])]);
	else await row;
	await recordAuditEntry({
		action: 'expense.removed',
		subject: { type: 'expense', id, label: before.paidTo },
		details: summary(before)
	});
}

/** The transfer happens outside the app. This records that it did. */
export async function markExpenseReimbursed(id: string, now = new Date()): Promise<void> {
	const before = await liveExpense(id);
	if (before.paidBy !== 'owed') throw new ExpenseInvalidError('Nobody is owed for that expense.');
	if (before.reimbursedAt) return;
	await db.update(expense).set({ reimbursedAt: now }).where(eq(expense.id, id));
	await recordAuditEntry({
		action: 'expense.reimbursed',
		subject: { type: 'expense', id, label: before.paidTo },
		details: { paidTo: before.paidTo, amountCents: before.amountCents }
	});
}

/** One expense with its names and receipts, or null once it is removed. */
export async function getExpense(id: string) {
	const payer = alias(user, 'payer');
	const recorder = alias(user, 'recorder');
	const [[row], receipts] = await Promise.all([
		db
			.select({
				expense,
				paidByName: payer.name,
				recordedByName: recorder.name
			})
			.from(expense)
			.leftJoin(payer, eq(payer.id, expense.paidByUserId))
			.leftJoin(recorder, eq(recorder.id, expense.recordedByUserId))
			.where(and(eq(expense.id, id), isNull(expense.removedAt)))
			.limit(1),
		listFor('expense', id, 'receipt')
	]);
	if (!row) return null;
	return {
		...row.expense,
		paidByName: row.paidByName,
		recordedByName: row.recordedByName,
		receipts: receipts.map((r) => ({
			attachmentId: r.attachmentId,
			filename: r.filename,
			url: `/api/inventory/receipts/${r.attachmentId}`
		}))
	};
}
