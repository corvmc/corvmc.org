import { expenseLines } from '#lib/server/production/expense-service.js';
import {
	listForSubject,
	recordEntries,
	reverseEntriesForSubject,
	type RecordEntryInput
} from './financial-entry-service';
import { showProjectIdForProduction } from './show-project';

/**
 * A show's costs, posted to the ledger when the night is settled (#1173).
 *
 * Its own `production` category rather than a mapping onto `contractor` and
 * `facility`: what the shows cost to put on is a line a board asks for, and
 * splitting it across three buries it. The cost sheet's own category rides in
 * metadata, so the finer distinction is still collected.
 */

/**
 * Posted at settlement, not when a producer types the line.
 *
 * `occurredAt` means when the money moved, and a cost sheet is a worksheet
 * until the night is settled — lines get revised and deleted while a show is
 * being worked. Settlement is when the collective commits to the number, so
 * that is the honest date and the honest moment to write a fact.
 */
export async function postProductionExpenses(productionId: string, eventId: string): Promise<void> {
	const lines = await expenseLines(productionId);
	if (lines.length === 0) return;

	const occurredAt = new Date();
	const projectId = await showProjectIdForProduction(productionId);
	const entries: RecordEntryInput[] = [];

	for (const line of lines) {
		if (line.amountCents <= 0) continue;
		// Per line rather than per production, so a line removed after settlement
		// reverses on its own and a line added between `settled` and `closed` is
		// picked up by the next transition rather than skipped as already posted.
		// Net rather than "any row": a show walked back below `settled` reversed
		// the line, and settling it again has to post it again.
		// Only the cost: a gift's donation beside it would cancel the sum.
		const already = (await listForSubject('production_expense', line.id)).filter(
			(e) => e.kind === 'spent'
		);
		if (already.reduce((t, e) => t + e.amountCents, 0) !== 0) continue;

		const gift = line.paidBy === 'gift';
		const shared = {
			occurredAt,
			// Cash or a transfer out of the till. A show cost never touches Stripe,
			// which is the whole reason the ledger has to hold it.
			// A gift never passes through CMC's hands.
			settlement: gift ? ('none' as const) : ('cash' as const),
			subjectType: 'production_expense' as const,
			subjectId: line.id,
			projectId,
			// The show's group, so what a night cost and what it took net together.
			// `getSettlement` still reads `production_expense` for its own figure
			// and never these rows, so nothing is counted twice (#1170).
			settlementGroup: eventId,
			description: line.paidTo ? `${line.label} — ${line.paidTo}` : line.label,
			metadata: { productionId, category: line.category, deductible: line.deductible }
		};
		entries.push({
			...shared,
			amountCents: -line.amountCents,
			kind: 'spent',
			category: 'production'
		});
		if (gift) {
			entries.push({
				...shared,
				amountCents: line.amountCents,
				kind: 'earned',
				category: 'donation',
				userId: line.paidByUserId
			});
		}
	}

	await recordEntries(entries);
}

/** A line removed after the night was settled is a reversing entry, not a gap. */
export async function reverseProductionExpense(expenseId: string): Promise<void> {
	await reverseEntriesForSubject('production_expense', expenseId);
}
