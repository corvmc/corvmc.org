import type { Bill } from '#lib/server/db/schema/expense.js';
import { toLocalDate } from '#lib/utils/format.js';

/** How far ahead of its due date a bill's month can be recorded. */
export const BILL_LEAD_DAYS = 14;

const DAY_MS = 86_400_000;
const pad = (n: number) => String(n).padStart(2, '0');

/** A bill's due date in one month, as `YYYY-MM-DD`. Day 31 is the 30th in June. */
export function billDueOn(month: string, dueDay: number): string {
	const [y, mo] = month.split('-').map(Number);
	const lastDay = new Date(Date.UTC(y, mo, 0)).getUTCDate();
	return `${month}-${pad(Math.min(dueDay, lastDay))}`;
}

function nextMonth(month: string): string {
	const [y, mo] = month.split('-').map(Number);
	return mo === 12 ? `${y + 1}-01` : `${y}-${pad(mo + 1)}`;
}

/** The months of one bill nobody has recorded, oldest first, in club time. */
export function unrecordedMonths(
	b: Pick<Bill, 'firstMonth' | 'dueDay' | 'endedAt'>,
	recorded: ReadonlySet<string>,
	now = new Date()
): { month: string; dueOn: string }[] {
	if (b.endedAt) return [];
	const horizon = toLocalDate(new Date(now.getTime() + BILL_LEAD_DAYS * DAY_MS));
	const due: { month: string; dueOn: string }[] = [];
	for (let month = b.firstMonth; ; month = nextMonth(month)) {
		const dueOn = billDueOn(month, b.dueDay);
		if (dueOn > horizon) return due;
		if (!recorded.has(month)) due.push({ month, dueOn });
	}
}
