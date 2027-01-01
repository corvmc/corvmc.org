import { resolve } from '$app/paths';
import { m } from '#lib/paraglide/messages.js';
import type { StaffView } from '../views';

export const moneyViews: readonly StaffView<'expenses' | 'bills'>[] = [
	{
		key: 'expenses',
		label: () => m.staff_money_expenses_label(),
		href: resolve('staff/money/expenses'),
		cap: 'finance.read'
	},
	{
		key: 'bills',
		label: () => m.staff_money_bills_label(),
		href: resolve('staff/money/bills'),
		cap: 'finance.read'
	}
];
