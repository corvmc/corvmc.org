import { sqliteTable, text, integer, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { user } from './authentication';
import { expenseCategories, expensePayers } from '../../../config';

/**
 * A cost that comes back every month. It books nothing: each month is an
 * `expense` once somebody confirms it, and a month with none is due.
 */
export const bill = sqliteTable('bill', {
	id: text('id')
		.primaryKey()
		.$defaultFn(() => crypto.randomUUID()),
	paidTo: text('paid_to').notNull(),
	category: text('category', { enum: expenseCategories }).notNull(),
	/** Null when the amount changes each month. */
	amountCents: integer('amount_cents'),
	/** 1–31. A shorter month uses its last day. */
	dueDay: integer('due_day').notNull(),
	/** `YYYY-MM`, the first month due. */
	firstMonth: text('first_month').notNull(),
	/** Set when it stops; an ended bill has no month due. */
	endedAt: integer('ended_at', { mode: 'timestamp' }),
	createdAt: integer('created_at', { mode: 'timestamp' })
		.notNull()
		.default(sql`(unixepoch())`)
});

export type Bill = typeof bill.$inferSelect;

/**
 * One thing CMC paid for, outside intake, shows and contracted work.
 *
 * The ledger holds the money; this holds what the ledger cannot say: who paid,
 * and whether they are owed. Editing one reverses its entries and posts new ones.
 */
export const expense = sqliteTable(
	'expense',
	{
		id: text('id')
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		paidTo: text('paid_to').notNull(),
		category: text('category', { enum: expenseCategories }).notNull(),
		/** Zero only on a bill's month with no charge. */
		amountCents: integer('amount_cents').notNull(),
		paidAt: integer('paid_at', { mode: 'timestamp' }).notNull(),

		paidBy: text('paid_by', { enum: expensePayers }).notNull().default('cmc'),
		/** Null for `cmc`, and once the payer's account is purged. */
		paidByUserId: text('paid_by_user_id').references(() => user.id, { onDelete: 'set null' }),
		/** When an `owed` payer was repaid. It posts nothing: the cost is already booked. */
		reimbursedAt: integer('reimbursed_at', { mode: 'timestamp' }),

		billId: text('bill_id').references(() => bill.id, { onDelete: 'set null' }),
		/** `YYYY-MM`, the bill's month this settles. */
		billMonth: text('bill_month'),

		notes: text('notes'),
		/** Kept rather than deleted, because its ledger entries name it. */
		removedAt: integer('removed_at', { mode: 'timestamp' }),

		recordedByUserId: text('recorded_by_user_id').references(() => user.id, {
			onDelete: 'set null'
		}),
		createdAt: integer('created_at', { mode: 'timestamp' })
			.notNull()
			.default(sql`(unixepoch())`)
	},
	(t) => [
		// A month is recorded once, whoever confirms it first.
		uniqueIndex('uq_expense_bill_month')
			.on(t.billId, t.billMonth)
			.where(sql`removed_at is null`)
	]
);

export type Expense = typeof expense.$inferSelect;
