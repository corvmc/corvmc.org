import { db } from '#lib/server/db/index.js';
import { production, productionExpense } from '#lib/server/db/schema/production.js';
import { user } from '#lib/server/db/schema/authentication.js';
import { DomainError } from '#lib/server/domain-error.js';
import { eventListing } from '#lib/server/db/schema/event.js';
import { recordAuditEntry } from '#lib/server/audit/audit-service.js';
import { and, asc, eq, sum } from 'drizzle-orm';
import type { ExpensePayer, ProductionExpenseCategory } from '#lib/config.js';
import { reverseProductionExpense } from '#lib/server/finance/production-expense-entries.js';
import { isTerminalProduction } from '#lib/production/status.js';
import { assertNotTerminal } from './production-scope';

/**
 * What a show cost, and the denominator a percentage-of-net deal divides against.
 *
 * `docs/development/business-workflows.md` §14. Filed as #839,
 * where the promise was reaching acts before the number existed.
 */

export class ShowCostInvalidError extends DomainError {
	readonly httpStatus = 400;
}

export interface AddExpenseInput {
	productionId: string;
	label: string;
	category: ProductionExpenseCategory;
	amountCents: number;
	deductible?: boolean;
	paidTo?: string | null;
	paidAt?: Date | null;
	paidBy?: ExpensePayer;
	/** Who paid, for `owed` and `gift`. Ignored for `cmc`. */
	paidByUserId?: string | null;
	notes?: string | null;
	recordedByUserId?: string | null;
}

export async function addExpense(input: AddExpenseInput): Promise<string> {
	await assertNotTerminal({ productionId: input.productionId });
	const paidBy = input.paidBy ?? 'cmc';
	const paidByUserId = paidBy === 'cmc' ? null : (input.paidByUserId ?? null);
	if (paidBy !== 'cmc') {
		const [payer] = await db
			.select({ id: user.id })
			.from(user)
			.where(eq(user.id, paidByUserId ?? ''))
			.limit(1);
		if (!payer) throw new ShowCostInvalidError('Choose who paid.');
	}
	const [row] = await db
		.insert(productionExpense)
		.values({
			productionId: input.productionId,
			label: input.label,
			category: input.category,
			amountCents: input.amountCents,
			deductible: input.deductible ?? true,
			paidTo: input.paidTo ?? null,
			paidAt: input.paidAt ?? null,
			paidBy,
			paidByUserId,
			notes: input.notes ?? null,
			recordedByUserId: input.recordedByUserId ?? null
		})
		.returning({ id: productionExpense.id });
	return row.id;
}

/**
 * Removing a line the ledger has already seen is a reversal, not a delete.
 *
 * Before settlement nothing has been posted and the reversal is a no-op, which
 * is why removing a line while a show is being worked stays free.
 */
export async function removeExpense(expenseId: string): Promise<void> {
	await assertNotTerminal({ expenseId });
	const [line] = await db
		.select({
			productionId: productionExpense.productionId,
			label: productionExpense.label,
			category: productionExpense.category,
			amountCents: productionExpense.amountCents,
			eventId: eventListing.id,
			eventTitle: eventListing.title
		})
		.from(productionExpense)
		.leftJoin(production, eq(production.id, productionExpense.productionId))
		.leftJoin(eventListing, eq(eventListing.projectId, production.projectId))
		.where(eq(productionExpense.id, expenseId))
		.limit(1);
	await reverseProductionExpense(expenseId);
	await db.delete(productionExpense).where(eq(productionExpense.id, expenseId));
	if (!line) return;
	await recordAuditEntry({
		action: 'production.expense_removed',
		subject: { type: 'production', id: line.productionId, label: line.eventTitle },
		details: {
			eventId: line.eventId,
			label: line.label,
			category: line.category,
			amountCents: line.amountCents
		}
	});
}

/**
 * The transfer happens outside the app; this records that it did. Allowed on a
 * closed show, because people are often paid back after the books are done.
 */
export async function markShowCostReimbursed(expenseId: string, now = new Date()): Promise<void> {
	const [line] = await db
		.select({
			line: productionExpense,
			eventId: eventListing.id,
			eventTitle: eventListing.title
		})
		.from(productionExpense)
		.leftJoin(production, eq(production.id, productionExpense.productionId))
		.leftJoin(eventListing, eq(eventListing.projectId, production.projectId))
		.where(eq(productionExpense.id, expenseId))
		.limit(1);
	if (line?.line.paidBy !== 'owed') throw new ShowCostInvalidError('Nobody is owed for that cost.');
	if (line.line.reimbursedAt) return;
	await db
		.update(productionExpense)
		.set({ reimbursedAt: now })
		.where(eq(productionExpense.id, expenseId));
	await recordAuditEntry({
		action: 'production.expense_reimbursed',
		subject: { type: 'production', id: line.line.productionId, label: line.eventTitle },
		details: {
			eventId: line.eventId,
			label: line.line.label,
			category: line.line.category,
			amountCents: line.line.amountCents
		}
	});
}

/** Every line for a show, in the order they were added. */
export async function listExpenses(productionId: string) {
	return db
		.select()
		.from(productionExpense)
		.where(eq(productionExpense.productionId, productionId))
		.orderBy(asc(productionExpense.createdAt), asc(productionExpense.id));
}

/**
 * The cost sheet as the settlement shows it.
 *
 * Narrower than `listExpenses` because it crosses to the client inside
 * `Settlement`: who recorded a line and when are staff-log questions, not
 * worksheet ones.
 */
export interface ProductionExpenseLine {
	id: string;
	label: string;
	category: ProductionExpenseCategory;
	amountCents: number;
	deductible: boolean;
	paidTo: string | null;
	paidBy: ExpensePayer;
	paidByUserId: string | null;
	payerName: string | null;
	reimbursedAt: Date | null;
}

export async function expenseLines(productionId: string): Promise<ProductionExpenseLine[]> {
	return db
		.select({
			id: productionExpense.id,
			label: productionExpense.label,
			category: productionExpense.category,
			amountCents: productionExpense.amountCents,
			deductible: productionExpense.deductible,
			paidTo: productionExpense.paidTo,
			paidBy: productionExpense.paidBy,
			paidByUserId: productionExpense.paidByUserId,
			payerName: user.name,
			reimbursedAt: productionExpense.reimbursedAt
		})
		.from(productionExpense)
		.leftJoin(user, eq(user.id, productionExpense.paidByUserId))
		.where(eq(productionExpense.productionId, productionId))
		.orderBy(asc(productionExpense.createdAt), asc(productionExpense.id));
}

/**
 * The cost sheet of the production this project is the show for, for its Budget page.
 *
 * Keyed on `production.project_id`, so a festival parent lists only its own production's
 * lines and a child keeps its own. Null for a project with no production.
 */
export interface ProjectCosts {
	productionId: string;
	locked: boolean;
	lines: ProductionExpenseLine[];
}

export async function listExpensesForProject(projectId: string): Promise<ProjectCosts | null> {
	const [prod] = await db
		.select({ id: production.id, status: production.status })
		.from(production)
		.where(eq(production.projectId, projectId))
		.limit(1);
	if (!prod) return null;
	return {
		productionId: prod.id,
		locked: isTerminalProduction(prod.status),
		lines: await expenseLines(prod.id)
	};
}

/**
 * What comes off the door before a net deal is worked out.
 *
 * Only `deductible` lines. A cost the collective carries whatever happens is
 * real spend and belongs in the financial record, but it is not the act's to
 * share — that distinction is the whole meaning of `againstNet`.
 */
export async function deductibleTotalCents(productionId: string): Promise<number> {
	const [row] = await db
		.select({ total: sum(productionExpense.amountCents) })
		.from(productionExpense)
		.where(
			and(eq(productionExpense.productionId, productionId), eq(productionExpense.deductible, true))
		);
	return Number(row?.total ?? 0);
}

/**
 * The base a slot's percentage applies to.
 *
 * `againstNet` is the only reason this is not simply the door: a gross deal
 * shares everything taken, a net deal shares what is left after the show's
 * deductible costs. Never below zero — a night that cost more than it took
 * leaves the acts a share of nothing, not a share of a negative.
 */
export async function shareBaseCents(input: {
	productionId: string;
	doorCents: number;
	againstNet: boolean;
}): Promise<number> {
	if (!input.againstNet) return Math.max(0, input.doorCents);
	const deductible = await deductibleTotalCents(input.productionId);
	return Math.max(0, input.doorCents - deductible);
}
