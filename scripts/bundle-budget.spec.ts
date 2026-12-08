import { describe, expect, it } from 'vitest';

import {
	BUDGETS,
	DEFAULT_ROUTE_KB,
	ENTRY_BUDGET_KB,
	budgetOf,
	overBudget
} from './bundle-budgets.mjs';

describe('bundle budgets', () => {
	it('gives a route its own row before its area', () => {
		expect(budgetOf('/(public)/events').row).toBe('/(public)/events');
		expect(budgetOf('/(public)/about').row).toBe('/(public)/');
		expect(budgetOf('/member/reservations').row).toBe('/member/reservations');
		expect(budgetOf('/member/groups/[slug]').row).toBe('/member/');
	});

	it('keeps public and member routes under the staff cap', () => {
		const staff = budgetOf('/staff/members').kb;
		for (const id of ['/(public)', '/(public)/events', '/(public)/events/[id]', '/member']) {
			expect(budgetOf(id).kb).toBeLessThan(staff);
		}
		expect(budgetOf('/band-site/[slug]').kb).toBeLessThan(budgetOf('/member/x').kb);
	});

	it('falls back to the default for a route no row names', () => {
		expect(budgetOf('/somewhere-new').kb).toBe(DEFAULT_ROUTE_KB);
	});

	it('fails a route over its JavaScript budget', () => {
		const { kb } = budgetOf('/(public)/events');
		const problems = overBudget([{ id: '/(public)/events', kb: kb + 0.1, cssKb: 1 }], 100);
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain('/(public)/events');
	});

	it('fails a route over its CSS budget', () => {
		const { cssKb } = budgetOf('/(public)');
		expect(overBudget([{ id: '/(public)', kb: 1, cssKb: cssKb + 0.1 }], 100)).toHaveLength(1);
	});

	it('fails the app entry over its budget, and passes routes at their budget', () => {
		const at = { id: '/member', kb: budgetOf('/member').kb, cssKb: budgetOf('/member').cssKb };
		expect(overBudget([at], ENTRY_BUDGET_KB)).toEqual([]);
		expect(overBudget([at], ENTRY_BUDGET_KB + 1)).toHaveLength(1);
	});

	it('names each row once', () => {
		const keys = BUDGETS.map(([key]) => key);
		expect(new Set(keys).size).toBe(keys.length);
	});
});
