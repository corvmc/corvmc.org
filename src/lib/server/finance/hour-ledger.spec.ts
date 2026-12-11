import { describe, it, expect } from 'vitest';
import {
	replay,
	liveBalance,
	totalRemaining,
	dueExpiries,
	returnGroups,
	type LedgerRow
} from './hour-ledger';

const HOUR = 3_600_000;
const T0 = 1_750_000_000_000;

let nextId = 1;
function row(over: Partial<LedgerRow> & Pick<LedgerRow, 'amount'>): LedgerRow {
	const id = over.id ?? nextId++;
	return {
		id,
		balanceAfter: 0,
		source: over.amount < 0 ? 'reservation' : 'monthly_allocation',
		sourceId: null,
		origin: over.amount > 0 ? 'subscription' : null,
		expiresAt: null,
		appliesAt: null,
		createdAt: T0,
		...over
	};
}

const grant = (amount: number, expiresAt: number | null, over: Partial<LedgerRow> = {}) =>
	row({ amount, expiresAt, ...over });
const spend = (amount: number, over: Partial<LedgerRow> = {}) => row({ amount: -amount, ...over });

const remaining = (rows: LedgerRow[]) => replay(rows).lots.map((l) => [l.id, l.remaining]);

describe('replay: which lot pays for a spend', () => {
	it('draws the soonest-expiring lot first, never-expiring last', () => {
		nextId = 1;
		const rows = [
			grant(4, null, { origin: 'gift', source: 'gift' }),
			grant(4, T0 + 10 * HOUR),
			grant(4, T0 + 5 * HOUR),
			spend(6)
		];
		expect(remaining(rows)).toEqual([
			[1, 4],
			[2, 2],
			[3, 0]
		]);
	});

	it('breaks a tie in expiry by the older lot', () => {
		nextId = 1;
		const rows = [grant(2, T0 + HOUR), grant(2, T0 + HOUR), spend(3)];
		expect(remaining(rows)).toEqual([
			[1, 0],
			[2, 1]
		]);
	});

	it('skips a lot that lapses before the session the spend is for', () => {
		nextId = 1;
		const rows = [
			grant(4, T0 + 2 * HOUR),
			grant(4, T0 + 100 * HOUR),
			spend(2, { appliesAt: T0 + 50 * HOUR })
		];
		expect(remaining(rows)).toEqual([
			[1, 4],
			[2, 2]
		]);
	});

	it('does not draw a lot that had already lapsed when the spend was written', () => {
		nextId = 1;
		const rows = [grant(4, T0 - HOUR), grant(4, null), spend(2)];
		expect(remaining(rows)).toEqual([
			[1, 4],
			[2, 2]
		]);
	});

	it('lets an expired row draw only the lot it names', () => {
		nextId = 1;
		const rows = [
			grant(4, T0 + HOUR),
			grant(4, T0 + 2 * HOUR),
			spend(4, { source: 'expired', sourceId: '2' })
		];
		expect(remaining(rows)).toEqual([
			[1, 4],
			[2, 0]
		]);
	});

	it('takes a clawback from its own grant before any other lot', () => {
		nextId = 1;
		const rows = [
			grant(4, T0 + HOUR),
			grant(2, null, { source: 'volunteering', sourceId: 'log-1', origin: 'volunteering' }),
			spend(2, { source: 'volunteering', sourceId: 'log-1' })
		];
		expect(remaining(rows)).toEqual([
			[1, 4],
			[2, 0]
		]);
	});

	it('never takes a lot below zero when a spend outruns the live lots', () => {
		nextId = 1;
		const rows = [grant(2, T0 + HOUR), spend(5)];
		expect(remaining(rows)).toEqual([[1, 0]]);
	});

	it('does not move on an amount-0 row', () => {
		nextId = 1;
		expect(remaining([grant(3, null), row({ amount: 0, source: 'cancelled' })])).toEqual([[1, 3]]);
	});
});

describe('replay: the opening row', () => {
	it('opens a lot the size of its balance and ignores what came before', () => {
		nextId = 1;
		const rows = [
			grant(10, null),
			spend(3),
			row({
				amount: 0,
				source: 'opening_balance',
				balanceAfter: 5,
				origin: 'subscription',
				expiresAt: T0 + HOUR
			}),
			spend(1)
		];
		const { lots } = replay(rows);
		expect(lots).toHaveLength(1);
		expect(lots[0]).toMatchObject({ id: 3, remaining: 4, origin: 'subscription' });
	});

	it('replays from the latest opening row when there are two', () => {
		nextId = 1;
		const opening = (balanceAfter: number) =>
			row({ amount: 0, source: 'opening_balance', balanceAfter, expiresAt: null });
		expect(remaining([opening(5), opening(2)])).toEqual([[2, 2]]);
	});
});

describe('balance at an instant', () => {
	it('counts only lots live then, so a lapsed lot the sweep has not written is gone', () => {
		nextId = 1;
		const { lots } = replay([grant(4, T0 + HOUR), grant(3, null)]);
		expect(liveBalance(lots, T0)).toBe(7);
		expect(liveBalance(lots, T0 + HOUR - 1)).toBe(7);
		expect(liveBalance(lots, T0 + HOUR)).toBe(3);
		expect(totalRemaining(lots)).toBe(7);
		expect(dueExpiries(lots, T0 + HOUR).map((l) => l.id)).toEqual([1]);
	});
});

describe('returnGroups', () => {
	it('groups what a spend drew by origin and expiry, and drops the lapsed part', () => {
		nextId = 1;
		const rows = [
			grant(2, T0 + HOUR),
			grant(2, T0 + 10 * HOUR),
			grant(2, null, { origin: 'gift', source: 'gift' }),
			spend(5, { sourceId: 'res-1' })
		];
		const result = replay(rows);
		const ids = [4];
		expect(returnGroups(result, ids, T0 + 2 * HOUR)).toEqual({
			groups: [
				{ origin: 'subscription', expiresAt: T0 + 10 * HOUR, amount: 2 },
				{ origin: 'gift', expiresAt: null, amount: 1 }
			],
			lapsed: 2
		});
	});
});

describe('replay never invents hours', () => {
	// Class: replay misattributes a draw. For any run of grants, spends and expiries,
	// no lot goes negative, and what is left is what came in less what went out.
	function rng(seed: number) {
		let s = seed;
		return () => {
			s = (s * 1664525 + 1013904223) % 4294967296;
			return s / 4294967296;
		};
	}

	it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])('holds for random ledger %i', (seed) => {
		nextId = 1;
		const next = rng(seed);
		const rows: LedgerRow[] = [];
		let clock = T0;
		for (let i = 0; i < 60; i++) {
			clock += Math.floor(next() * 6) * HOUR;
			const pick = next();
			if (pick < 0.4) {
				const expires = next() < 0.3 ? null : clock + Math.floor(next() * 40) * HOUR;
				rows.push(grant(1 + Math.floor(next() * 6), expires, { createdAt: clock }));
			} else if (pick < 0.9) {
				const applies = next() < 0.5 ? clock + Math.floor(next() * 60) * HOUR : null;
				rows.push(spend(1 + Math.floor(next() * 4), { createdAt: clock, appliesAt: applies }));
			} else {
				const { lots } = replay(rows);
				for (const lot of dueExpiries(lots, clock)) {
					rows.push(
						spend(lot.remaining, { source: 'expired', sourceId: String(lot.id), createdAt: clock })
					);
				}
			}
		}
		const { lots, draws } = replay(rows);
		expect(lots.every((l) => l.remaining >= 0)).toBe(true);

		const granted = rows.filter((r) => r.amount > 0).reduce((n, r) => n + r.amount, 0);
		const drawn = [...draws.values()].flat().reduce((n, d) => n + d.amount, 0);
		expect(totalRemaining(lots)).toBe(granted - drawn);
		// A spend never draws more than it asked for.
		for (const r of rows.filter((x) => x.amount < 0)) {
			const took = (draws.get(r.id) ?? []).reduce((n, d) => n + d.amount, 0);
			expect(took).toBeLessThanOrEqual(-r.amount);
		}
	});
});
