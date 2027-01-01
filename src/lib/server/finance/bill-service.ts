import { db } from '#lib/server/db/index.js';
import { bill, expense, type Bill } from '#lib/server/db/schema/expense.js';
import { and, asc, eq, isNotNull, isNull } from 'drizzle-orm';
import { DomainError } from '#lib/server/domain-error.js';
import { recordAuditEntry } from '#lib/server/audit/audit-service.js';
import { changedFields } from '#lib/server/audit/declared.js';
import type { ExpenseCategory } from '#lib/config.js';
import { unrecordedMonths } from './bill-months';

/** Costs that come back every month. A bill posts nothing; its months do, as expenses. */

export class BillNotFoundError extends DomainError {
	readonly httpStatus = 404;
	constructor() {
		super('That bill does not exist.');
	}
}

export interface BillInput {
	paidTo: string;
	category: ExpenseCategory;
	/** Null when the amount changes each month. */
	amountCents: number | null;
	dueDay: number;
}

export async function getBill(id: string): Promise<Bill> {
	const [row] = await db.select().from(bill).where(eq(bill.id, id)).limit(1);
	if (!row) throw new BillNotFoundError();
	return row;
}

/** Every bill with its unrecorded months. Running bills first, then by due day. */
export async function listBills(now = new Date()) {
	const [bills, recorded] = await Promise.all([
		db.select().from(bill).orderBy(isNotNull(bill.endedAt), asc(bill.dueDay), asc(bill.paidTo)),
		db
			.select({ billId: expense.billId, month: expense.billMonth })
			.from(expense)
			.where(and(isNotNull(expense.billId), isNull(expense.removedAt)))
	]);
	const months = new Map<string, Set<string>>();
	for (const r of recorded) {
		if (!r.billId || !r.month) continue;
		months.set(r.billId, (months.get(r.billId) ?? new Set()).add(r.month));
	}
	return bills.map((b) => ({ ...b, due: unrecordedMonths(b, months.get(b.id) ?? new Set(), now) }));
}

/** `firstDueOn` is `YYYY-MM-DD`: it sets both the first month and the due day. */
export async function addBill(
	input: Omit<BillInput, 'dueDay'> & { firstDueOn: string }
): Promise<string> {
	const { firstDueOn, ...rest } = input;
	const [row] = await db
		.insert(bill)
		.values({
			...rest,
			firstMonth: firstDueOn.slice(0, 7),
			dueDay: Number(firstDueOn.slice(8, 10))
		})
		.returning({ id: bill.id });
	await recordAuditEntry({
		action: 'bill.added',
		subject: { type: 'bill', id: row.id, label: input.paidTo },
		details: { paidTo: input.paidTo, amountCents: input.amountCents }
	});
	return row.id;
}

const audited = (b: BillInput) => ({
	paidTo: b.paidTo,
	category: b.category,
	amountCents: b.amountCents,
	dueDay: b.dueDay
});

/** Changes the months still to come. Recorded ones keep what they were. */
export async function updateBill(id: string, input: BillInput): Promise<void> {
	const before = await getBill(id);
	const changes = changedFields(audited(before), audited(input));
	if (changes.length === 0) return;
	await db.update(bill).set(input).where(eq(bill.id, id));
	await recordAuditEntry({
		action: 'bill.changed',
		subject: { type: 'bill', id, label: input.paidTo },
		details: { paidTo: input.paidTo, changes }
	});
}

export async function endBill(id: string, now = new Date()): Promise<void> {
	const before = await getBill(id);
	if (before.endedAt) return;
	await db.update(bill).set({ endedAt: now }).where(eq(bill.id, id));
	await recordAuditEntry({
		action: 'bill.ended',
		subject: { type: 'bill', id, label: before.paidTo },
		details: { paidTo: before.paidTo }
	});
}
