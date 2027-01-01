import { z } from 'zod';
import { error } from '@sveltejs/kit';
import { query } from '$app/server';
import { form } from './_remote';
import { can, requireCapability } from '#lib/server/authorization.js';
import { writesAudit } from '#lib/server/audit/declared.js';
import {
	getExpense,
	markExpenseReimbursed,
	recordBillMonth as recordBillMonthService,
	recordExpense as recordExpenseService,
	removeExpense as removeExpenseService,
	updateExpense as updateExpenseService
} from '#lib/server/finance/expense-service.js';
import {
	addBill as addBillService,
	endBill as endBillService,
	listBills,
	updateBill as updateBillService
} from '#lib/server/finance/bill-service.js';
import { markShowCostReimbursed } from '#lib/server/production/expense-service.js';
import { listSpending } from '#lib/server/finance/spending.js';
import { buildDateInTz, startOfNextDay } from '#lib/server/reservation/timezone.js';
import {
	DEFAULT_TIMEZONE,
	expenseCategories,
	expensePayers,
	spendingCategories
} from '#lib/config.js';

/**
 * What CMC pays for (#3560). Reading is `finance.read` and every change is
 * `finance.record`, so a reviewer can hold the first alone.
 */

const MAX_CENTS = 100_000_00;

const day = z.iso.date('Enter a date');
const noon = (value: string) => buildDateInTz(value, '12:00', DEFAULT_TIMEZONE);

const payee = z.string().trim().min(1, 'Enter who was paid').max(200);
const payment = {
	amountCents: z.number('Enter an amount').int().min(0).max(MAX_CENTS),
	paidAt: day,
	paidBy: z.enum(expensePayers),
	paidByUserId: z.string().optional(),
	notes: z.string().trim().max(2000).optional()
};
const expenseFields = { paidTo: payee, category: z.enum(expenseCategories), ...payment };
const paymentInput = (d: z.infer<z.ZodObject<typeof payment>>) => ({
	amountCents: d.amountCents,
	paidAt: noon(d.paidAt),
	paidBy: d.paidBy,
	paidByUserId: d.paidByUserId || null,
	notes: d.notes || null
});

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/** The expense list, with every bill month nobody has recorded. */
export const getExpensesPage = query(
	z.object({
		category: z.enum(spendingCategories).optional(),
		from: day.optional(),
		to: day.optional(),
		owed: z.boolean().optional(),
		page: z.number().int().min(1).optional()
	}),
	async (f) => {
		await requireCapability('finance.read');
		const [spending, bills, canRecord, inventory, tasks, events] = await Promise.all([
			listSpending(
				{
					category: f.category,
					from: f.from ? buildDateInTz(f.from, '00:00', DEFAULT_TIMEZONE) : undefined,
					to: f.to ? startOfNextDay(f.to, DEFAULT_TIMEZONE) : undefined,
					owed: f.owed
				},
				{ page: f.page ?? 1 }
			),
			listBills(),
			can('finance.record'),
			can('inventory.read'),
			can('project.read'),
			can('event.read')
		]);
		const due = bills
			.flatMap((b) =>
				b.due.map((d) => ({
					...d,
					billId: b.id,
					paidTo: b.paidTo,
					category: b.category,
					amountCents: b.amountCents
				}))
			)
			.sort((a, b) => a.dueOn.localeCompare(b.dueOn));
		// A line entered on another screen links there only for a viewer it opens to.
		return { ...spending, due, canRecord, opens: { inventory, tasks, events } };
	}
);

export const getBillsPage = query(async () => {
	await requireCapability('finance.read');
	const [bills, canRecord] = await Promise.all([listBills(), can('finance.record')]);
	return { bills, canRecord };
});

export const getExpenseDetail = query(z.string(), async (id) => {
	await requireCapability('finance.read');
	const [expense, canRecord] = await Promise.all([getExpense(id), can('finance.record')]);
	if (!expense) error(404, 'That expense does not exist.');
	return { ...expense, canRecord };
});

// ---------------------------------------------------------------------------
// Expenses
// ---------------------------------------------------------------------------

export const recordExpense = form(
	z.object(expenseFields),
	writesAudit('expense.recorded', async (data) => {
		const actor = await requireCapability('finance.record');
		const id = await recordExpenseService(
			{ paidTo: data.paidTo, category: data.category, ...paymentInput(data) },
			actor.id
		);
		return { id };
	})
);

/** One month of a bill. Who is paid and the category come from the bill. */
export const recordBillMonth = form(
	z.object({
		billId: z.string().min(1),
		month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
		...payment
	}),
	writesAudit('expense.recorded', async (data) => {
		const actor = await requireCapability('finance.record');
		await recordBillMonthService(data.billId, data.month, paymentInput(data), actor.id);
		return { success: true };
	})
);

export const updateExpense = form(
	z.object({ id: z.string().min(1), ...expenseFields }),
	writesAudit('expense.changed', async (data) => {
		const actor = await requireCapability('finance.record');
		await updateExpenseService(
			data.id,
			{ paidTo: data.paidTo, category: data.category, ...paymentInput(data) },
			actor.id
		);
		return { success: true };
	})
);

export const removeExpense = form(
	z.object({ id: z.string().min(1) }),
	writesAudit('expense.removed', async ({ id }) => {
		const actor = await requireCapability('finance.record');
		await removeExpenseService(id, actor.id);
		return { success: true };
	})
);

export const reimburseExpense = form(
	z.object({ id: z.string().min(1) }),
	writesAudit('expense.reimbursed', async ({ id }) => {
		await requireCapability('finance.record');
		await markExpenseReimbursed(id);
		return { success: true };
	})
);

/** A show's cost has no page here, so the list is where its payer is marked repaid. */
export const reimburseShowCost = form(
	z.object({ id: z.string().min(1) }),
	writesAudit('production.expense_reimbursed', async ({ id }) => {
		await requireCapability('finance.record');
		await markShowCostReimbursed(id);
		return { success: true };
	})
);

// ---------------------------------------------------------------------------
// Bills
// ---------------------------------------------------------------------------

const billFields = {
	paidTo: payee,
	category: z.enum(expenseCategories),
	/** Absent when the amount changes each month. */
	amountCents: z.number().int().min(1).max(MAX_CENTS).optional()
};

export const addBill = form(
	z.object({
		...billFields,
		// Every month from here is listed until somebody records it.
		firstDueOn: day.refine((d) => d >= '2020-01-01', 'Enter a date from 2020 on')
	}),
	writesAudit('bill.added', async (data) => {
		await requireCapability('finance.record');
		await addBillService({ ...data, amountCents: data.amountCents ?? null });
		return { success: true };
	})
);

export const updateBill = form(
	z.object({
		id: z.string().min(1),
		...billFields,
		dueDay: z.number('Enter a day').int().min(1).max(31)
	}),
	writesAudit('bill.changed', async ({ id, ...data }) => {
		await requireCapability('finance.record');
		await updateBillService(id, { ...data, amountCents: data.amountCents ?? null });
		return { success: true };
	})
);

export const endBill = form(
	z.object({ id: z.string().min(1) }),
	writesAudit('bill.ended', async ({ id }) => {
		await requireCapability('finance.record');
		await endBillService(id);
		return { success: true };
	})
);
