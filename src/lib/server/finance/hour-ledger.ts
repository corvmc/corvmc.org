/**
 * Practice hours by replay (#3512). The ledger holds rows; a member's lots, what each
 * lot has left, and which lot paid for which spend all follow from replaying them in id
 * order. Nothing is stored per lot, so there is no second table to drift from the ledger.
 *
 * Pure: times are epoch milliseconds, and nothing here reads the clock or the database.
 */
import type { CreditOrigin } from '#lib/server/db/schema/finance.js';

export interface LedgerRow {
	id: number;
	amount: number;
	balanceAfter: number;
	source: string;
	sourceId: string | null;
	origin: CreditOrigin | null;
	expiresAt: number | null;
	appliesAt: number | null;
	createdAt: number;
}

/** A block of hours that came in together, with the expiry it came with. */
export interface Lot {
	/** The id of the row that opened it. */
	id: number;
	source: string;
	sourceId: string | null;
	origin: CreditOrigin | null;
	expiresAt: number | null;
	remaining: number;
}

export interface Draw {
	lotId: number;
	amount: number;
}

export interface Replay {
	lots: Lot[];
	/** Spend row id -> the lots it drew from. */
	draws: Map<number, Draw[]>;
}

const sortKey = (lot: Lot) => lot.expiresAt ?? Number.POSITIVE_INFINITY;

/** Soonest expiry first, never-expiring last, ties by the older lot. */
function bySoonest(a: Lot, b: Lot): number {
	const diff = sortKey(a) - sortKey(b);
	return diff === 0 ? a.id - b.id : diff < 0 ? -1 : 1;
}

export function isLive(lot: Lot, at: number): boolean {
	return lot.expiresAt === null || lot.expiresAt > at;
}

/** Hours a session at `at` may spend: what the lots live at that moment still hold. */
export function liveBalance(lots: Lot[], at: number): number {
	return lots.reduce((sum, lot) => sum + (isLive(lot, at) ? lot.remaining : 0), 0);
}

/** Every lot's remainder, expired or not: what the cached balance holds. */
export function totalRemaining(lots: Lot[]): number {
	return lots.reduce((sum, lot) => sum + lot.remaining, 0);
}

/** Lots past their expiry that still hold hours: what the next write must write off. */
export function dueExpiries(lots: Lot[], now: number): Lot[] {
	return lots.filter((l) => l.remaining > 0 && !isLive(l, now));
}

function take(lot: Lot, need: number, draws: Draw[]): number {
	const got = Math.min(lot.remaining, need);
	if (got <= 0) return 0;
	lot.remaining -= got;
	draws.push({ lotId: lot.id, amount: got });
	return got;
}

function drawSpend(lots: Lot[], row: LedgerRow): Draw[] {
	const draws: Draw[] = [];
	let need = -row.amount;

	if (row.source === 'expired') {
		const target = lots.find((l) => String(l.id) === row.sourceId);
		if (target) take(target, need, draws);
		return draws;
	}

	// A clawback takes back its own grant first, whatever the expiry order says.
	if ((row.source === 'volunteering' || row.source === 'gift') && row.sourceId !== null) {
		for (const lot of lots.filter((l) => l.source === row.source && l.sourceId === row.sourceId)) {
			need -= take(lot, need, draws);
		}
	}

	// Hours pay only for a session before they expire, so a booking made now for a
	// later session draws from what is still live then.
	const at = Math.max(row.createdAt, row.appliesAt ?? 0);
	for (const lot of lots.filter((l) => isLive(l, at)).sort(bySoonest)) {
		if (need <= 0) break;
		need -= take(lot, need, draws);
	}

	// Only a race gets here: a spend larger than the live lots. Take the rest from any
	// lot, so no lot goes below zero and the ledger still replays.
	for (const lot of [...lots].sort(bySoonest)) {
		if (need <= 0) break;
		need -= take(lot, need, draws);
	}
	return draws;
}

/**
 * Replays rows from the member's latest opening row. The opening row opens a lot the size
 * of its `balanceAfter` and everything before it is ignored; a member with none replays
 * from the first row.
 */
export function replay(rows: LedgerRow[]): Replay {
	const sorted = [...rows].sort((a, b) => a.id - b.id);
	let start = 0;
	for (let i = sorted.length - 1; i >= 0; i--) {
		if (sorted[i].source === 'opening_balance') {
			start = i;
			break;
		}
	}

	const lots: Lot[] = [];
	const draws = new Map<number, Draw[]>();
	for (const row of sorted.slice(start)) {
		const opens = row.source === 'opening_balance' ? row.balanceAfter : Math.max(0, row.amount);
		if (opens > 0) {
			lots.push({
				id: row.id,
				source: row.source,
				sourceId: row.sourceId,
				origin: row.origin,
				expiresAt: row.expiresAt,
				remaining: opens
			});
		} else if (row.amount < 0) {
			draws.set(row.id, drawSpend(lots, row));
		}
	}
	return { lots, draws };
}

export interface ReturnGroup {
	origin: CreditOrigin | null;
	expiresAt: number | null;
	amount: number;
}

/**
 * What a refund hands back: the hours the given spend rows drew, one group per origin and
 * expiry. The part whose lot has already lapsed at `now` is dropped and counted in `lapsed`.
 */
export function returnGroups(
	result: Replay,
	spendRowIds: number[],
	now: number
): { groups: ReturnGroup[]; lapsed: number } {
	const byLot = new Map(result.lots.map((l) => [l.id, l]));
	const groups = new Map<string, ReturnGroup>();
	let lapsed = 0;
	for (const id of spendRowIds) {
		for (const draw of result.draws.get(id) ?? []) {
			const lot = byLot.get(draw.lotId);
			if (!lot) continue;
			if (!isLive(lot, now)) {
				lapsed += draw.amount;
				continue;
			}
			const key = `${lot.origin}|${lot.expiresAt}`;
			const group = groups.get(key) ?? { origin: lot.origin, expiresAt: lot.expiresAt, amount: 0 };
			group.amount += draw.amount;
			groups.set(key, group);
		}
	}
	return { groups: [...groups.values()], lapsed };
}
