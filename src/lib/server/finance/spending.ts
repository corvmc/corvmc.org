import { db } from '#lib/server/db/index.js';
import { financialEntry } from '#lib/server/db/schema/financial.js';
import { expense } from '#lib/server/db/schema/expense.js';
import { acquisition } from '#lib/server/db/schema/inventory.js';
import { productionExpense } from '#lib/server/db/schema/production.js';
import { contractorJob } from '#lib/server/db/schema/contractor.js';
import { user } from '#lib/server/db/schema/authentication.js';
import { and, desc, eq, gte, lt, notInArray, sql } from 'drizzle-orm';
import type { FinancialCategory } from '#lib/config.js';
import type { Pagination } from '#lib/types/pagination.js';

/** Taken out of a sale rather than paid to somebody. The annual report totals them. */
const NOT_LISTED = ['card_fees', 'refund_absorbed', 'payout_rounding'] as const;

export interface SpendingFilter {
	category?: FinancialCategory;
	from?: Date;
	to?: Date;
	/** Only what somebody is waiting to be reimbursed for. */
	owed?: boolean;
}

/**
 * Everything CMC paid for, whichever screen it was entered on.
 *
 * Read from the ledger, so the list and the annual report agree: one line per
 * thing paid for and category, net of corrections. A line that nets to zero is
 * gone, except a live expense of zero, which is a bill's month with no charge.
 */
function spendingLines() {
	const e = financialEntry;
	return db
		.select({
			subjectType: e.subjectType,
			subjectId: e.subjectId,
			category: e.category,
			amountCents: sql<number>`0 - sum(${e.amountCents})`.as('line_cents'),
			paidAt: sql<number>`coalesce(${expense.paidAt}, max(${e.occurredAt}))`.as('line_paid_at'),
			paidTo:
				sql<string>`coalesce(${expense.paidTo}, ${acquisition.sourceName}, ${e.description})`.as(
					'line_paid_to'
				),
			gift: sql<number>`coalesce(${expense.paidBy} = 'gift', ${productionExpense.paidBy} = 'gift', ${acquisition.paidAsGift}, 0)`.as(
				'line_gift'
			),
			owed: sql<number>`(coalesce(${expense.paidBy}, ${productionExpense.paidBy}, '') = 'owed'
					and coalesce(${expense.reimbursedAt}, ${productionExpense.reimbursedAt}) is null)
				or (${acquisition.paidByUserId} is not null and ${acquisition.paidAsGift} = 0
					and ${acquisition.reimbursedAt} is null)`.as('line_owed'),
			payerId: sql<
				string | null
			>`coalesce(${expense.paidByUserId}, ${productionExpense.paidByUserId}, ${acquisition.paidByUserId})`.as(
				'line_payer'
			),
			acquisitionId: sql<string | null>`${acquisition.id}`.as('line_acquisition'),
			workOrderId: sql<string | null>`${contractorJob.workOrderId}`.as('line_work_order'),
			/** The show's event, which its costs are grouped under. */
			eventId: sql<string | null>`case when ${e.subjectType} in ('production', 'production_expense')
				then max(${e.settlementGroup}) end`.as('line_event')
		})
		.from(e)
		.leftJoin(expense, and(eq(e.subjectType, 'expense'), eq(expense.id, e.subjectId)))
		.leftJoin(
			acquisition,
			and(
				eq(e.subjectType, 'acquisition'),
				eq(acquisition.id, sql`replace(${e.subjectId}, ':spend', '')`)
			)
		)
		.leftJoin(
			productionExpense,
			and(eq(e.subjectType, 'production_expense'), eq(productionExpense.id, e.subjectId))
		)
		.leftJoin(
			contractorJob,
			and(eq(e.subjectType, 'contractor_job'), eq(contractorJob.id, e.subjectId))
		)
		.where(and(eq(e.kind, 'spent'), notInArray(e.category, [...NOT_LISTED])))
		.groupBy(e.subjectType, e.subjectId, e.category)
		.having(
			sql`sum(${e.amountCents}) <> 0 or (${expense.id} is not null
				and ${expense.removedAt} is null and ${expense.category} = ${e.category})`
		)
		.as('spending');
}

export async function listSpending(
	filter: SpendingFilter = {},
	{ page = 1, pageSize = 50 }: { page?: number; pageSize?: number } = {}
) {
	const s = spendingLines();
	const seconds = (d: Date) => Math.floor(d.getTime() / 1000);
	const where = and(
		filter.category ? eq(s.category, filter.category) : undefined,
		filter.from ? gte(s.paidAt, seconds(filter.from)) : undefined,
		filter.to ? lt(s.paidAt, seconds(filter.to)) : undefined,
		filter.owed ? eq(s.owed, 1) : undefined
	);

	const [rows, [totals]] = await Promise.all([
		db
			.select({
				subjectType: s.subjectType,
				subjectId: s.subjectId,
				category: s.category,
				amountCents: s.amountCents,
				paidAt: s.paidAt,
				paidTo: s.paidTo,
				gift: s.gift,
				owed: s.owed,
				acquisitionId: s.acquisitionId,
				workOrderId: s.workOrderId,
				eventId: s.eventId,
				payerName: user.name
			})
			.from(s)
			.leftJoin(user, eq(user.id, s.payerId))
			.where(where)
			.orderBy(desc(s.paidAt), desc(s.subjectId))
			.limit(pageSize)
			.offset((page - 1) * pageSize),
		db
			.select({
				count: sql<number>`count(*)`,
				totalCents: sql<number>`coalesce(sum(${s.amountCents}), 0)`
			})
			.from(s)
			.where(where)
	]);

	const pagination: Pagination = {
		page,
		pageSize,
		total: totals.count,
		totalPages: Math.ceil(totals.count / pageSize)
	};
	return {
		rows: rows.map((r) => ({
			...r,
			paidAt: new Date(r.paidAt * 1000),
			gift: r.gift === 1,
			owed: r.owed === 1
		})),
		pagination,
		totalCents: totals.totalCents
	};
}
