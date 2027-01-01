import { bill, expense } from '../../src/lib/server/db/schema/expense';
import { financialEntry } from '../../src/lib/server/db/schema/financial';
import { toLocalDate } from '../../src/lib/utils/format';
import { batchInsert } from './db';
import { type SeedUser } from './types';

/**
 * Monthly bills and expenses (#3560), with the entries the service posts for
 * each. Every payer state is here, a month with no charge, and a removed
 * expense whose entries net to zero. The last months of each running bill are
 * left unrecorded, so the list opens with bills due.
 */
export async function seedExpenses(users: SeedUser[]) {
	console.log('Seeding expenses...');
	const day = 86_400_000;
	const ago = (days: number) => new Date(Date.now() - days * day);
	const monthsAgo = (n: number) => {
		const [y, m] = toLocalDate(new Date()).split('-').map(Number);
		return new Date(Date.UTC(y, m - 1 - n, 1)).toISOString().slice(0, 7);
	};
	const paidIn = (month: string, d: number) =>
		new Date(`${month}-${String(d).padStart(2, '0')}T20:00:00Z`);
	const [payer, recorder] = users;

	const bills = [
		{
			id: 'seed-bill-rent',
			paidTo: 'Riverside Properties',
			category: 'facility' as const,
			amountCents: 120_000,
			dueDay: 1,
			firstMonth: monthsAgo(4)
		},
		{
			id: 'seed-bill-power',
			paidTo: 'Valley Electric',
			category: 'utilities' as const,
			amountCents: null,
			dueDay: 31,
			firstMonth: monthsAgo(3)
		},
		{
			id: 'seed-bill-ended',
			paidTo: 'Old Phone Co-op',
			category: 'utilities' as const,
			amountCents: 2500,
			dueDay: 12,
			firstMonth: monthsAgo(8),
			endedAt: ago(90)
		}
	];
	await batchInsert(bill, bills);

	const base = { recordedByUserId: recorder?.id ?? null };
	const rows: (typeof expense.$inferInsert & { id: string })[] = [
		...[4, 3, 2].map((n) => ({
			...base,
			id: `seed-expense-rent-${n}`,
			paidTo: 'Riverside Properties',
			category: 'facility' as const,
			amountCents: 120_000,
			paidAt: paidIn(monthsAgo(n), 1),
			// The oldest was covered by a member as a gift.
			...(n === 4 ? { paidBy: 'gift' as const, paidByUserId: payer?.id ?? null } : {}),
			billId: 'seed-bill-rent',
			billMonth: monthsAgo(n)
		})),
		{
			...base,
			id: 'seed-expense-power-3',
			paidTo: 'Valley Electric',
			category: 'utilities',
			amountCents: 6240,
			paidAt: paidIn(monthsAgo(3), 28),
			billId: 'seed-bill-power',
			billMonth: monthsAgo(3)
		},
		{
			...base,
			id: 'seed-expense-power-2',
			paidTo: 'Valley Electric',
			category: 'utilities',
			amountCents: 0,
			paidAt: paidIn(monthsAgo(2), 28),
			billId: 'seed-bill-power',
			billMonth: monthsAgo(2),
			notes: 'Credit from last month covered it'
		},
		{
			...base,
			id: 'seed-expense-owed',
			paidTo: 'Corner Hardware',
			category: 'other',
			amountCents: 4350,
			paidAt: ago(6),
			paidBy: 'owed',
			paidByUserId: payer?.id ?? null,
			notes: 'Light bulbs and a door stop'
		},
		{
			...base,
			id: 'seed-expense-reimbursed',
			paidTo: 'Domain Registry',
			category: 'software',
			amountCents: 1800,
			paidAt: ago(40),
			paidBy: 'owed',
			paidByUserId: payer?.id ?? null,
			reimbursedAt: ago(30)
		},
		{
			...base,
			id: 'seed-expense-insurance',
			paidTo: 'Mutual Nonprofit Insurance',
			category: 'insurance',
			amountCents: 9900,
			paidAt: ago(15)
		},
		{
			...base,
			id: 'seed-expense-removed',
			paidTo: 'Entered twice',
			category: 'other',
			amountCents: 9900,
			paidAt: ago(15),
			removedAt: ago(14)
		}
	];
	await batchInsert(expense, rows);

	const entries = rows.flatMap((r) => {
		const gift = r.paidBy === 'gift';
		const spent: typeof financialEntry.$inferInsert = {
			id: `${r.id}-spent`,
			amountCents: 0 - r.amountCents,
			kind: 'spent',
			category: r.category,
			occurredAt: r.paidAt,
			settlement: gift ? 'none' : 'cash',
			settlementGroup: gift ? r.id : null,
			subjectType: 'expense',
			subjectId: r.id,
			description: r.paidTo,
			recordedByUserId: r.recordedByUserId
		};
		const posted = [spent];
		if (gift) {
			posted.push({
				...spent,
				id: `${r.id}-donation`,
				amountCents: r.amountCents,
				kind: 'earned',
				category: 'donation',
				userId: r.paidByUserId
			});
		}
		if (r.removedAt) {
			posted.push({
				...spent,
				id: `${r.id}-reversal`,
				amountCents: r.amountCents,
				description: `Correction — ${r.paidTo}`,
				metadata: { reversalOf: spent.id }
			});
		}
		return posted;
	});
	await batchInsert(financialEntry, entries);

	return { bills: bills.length, expenses: rows.length };
}
