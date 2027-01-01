import { describe, it, expect } from 'vitest';
import { billDueOn, unrecordedMonths } from './bill-months';

const bill = (over = {}) => ({ firstMonth: '2026-10', dueDay: 1, endedAt: null, ...over });
const at = (iso: string) => new Date(`${iso}T20:00:00Z`);
const months = (...args: Parameters<typeof unrecordedMonths>) =>
	unrecordedMonths(...args).map((d) => d.month);

describe('billDueOn', () => {
	it.each([
		['2026-06', 31, '2026-06-30'],
		['2027-02', 30, '2027-02-28'],
		['2028-02', 30, '2028-02-29'],
		['2026-12', 5, '2026-12-05']
	])('%s with due day %i is %s', (month, day, due) => {
		expect(billDueOn(month, day)).toBe(due);
	});
});

describe('unrecordedMonths', () => {
	it('lists every month since the first, across a year end, without the recorded ones', () => {
		expect(months(bill(), new Set(['2026-11']), at('2027-01-05'))).toEqual([
			'2026-10',
			'2026-12',
			'2027-01'
		]);
	});

	it('opens a month two weeks before it is due, and not sooner', () => {
		const recorded = new Set(['2026-10', '2026-11', '2026-12']);
		expect(months(bill(), recorded, at('2026-12-17'))).toEqual([]);
		expect(months(bill(), recorded, at('2026-12-18'))).toEqual(['2027-01']);
	});

	it('has nothing due before the first month or after the bill ends', () => {
		expect(months(bill({ firstMonth: '2027-06' }), new Set(), at('2027-01-05'))).toEqual([]);
		expect(months(bill({ endedAt: at('2026-11-01') }), new Set(), at('2027-01-05'))).toEqual([]);
	});
});
