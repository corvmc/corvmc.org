import { db } from '#lib/server/db/index.js';
import { financialEntry, type FinancialEntry } from '#lib/server/db/schema/financial.js';
import { and, asc, eq, gte, inArray, lt, sql, sum } from 'drizzle-orm';
import { captureException } from '#lib/server/sentry.js';
import type {
	FinancialCategory,
	FinancialEntryKind,
	FinancialSettlement,
	FinancialSubject
} from '#lib/config.js';

/**
 * Writing and reading the financial record.
 *
 * Append-only: there is no update and no delete here, and a correction is a
 * reversing entry. See `docs/architecture/domain-model.md#4-the-append-only-ledger-one-per-vertical-plus-money`.
 */

export interface RecordEntryInput {
	amountCents: number;
	kind: FinancialEntryKind;
	category: FinancialCategory;
	occurredAt: Date;
	settlement: FinancialSettlement;
	subjectType: FinancialSubject;
	subjectId: string;
	description: string;
	stripePaymentRecordId?: string | null;
	settlementGroup?: string | null;
	projectId?: string | null;
	userId?: string | null;
	recordedByUserId?: string | null;
	metadata?: Record<string, unknown> | null;
}

/** One entry. Callers that write several should use `recordEntries`. */
export async function recordEntry(input: RecordEntryInput): Promise<void> {
	await recordEntries([input]);
}

/**
 * Several entries as one statement.
 *
 * A sale writes three or four rows that only make sense together — the earned
 * share, the acts' pass-through, the card fee — so they go in one insert rather
 * than a loop. D1 has no interactive transactions and `db.batch` is the local
 * substitute, but a single multi-row insert is already atomic and cheaper.
 */
export async function recordEntries(inputs: RecordEntryInput[]): Promise<void> {
	if (inputs.length === 0) return;
	await entriesStatement(inputs as [RecordEntryInput, ...RecordEntryInput[]]);
}

/** The insert `recordEntries` runs, for a caller that commits it in its own `db.batch`. */
export function entriesStatement(inputs: [RecordEntryInput, ...RecordEntryInput[]]) {
	return db.insert(financialEntry).values(
		inputs.map((i) => ({
			amountCents: i.amountCents,
			kind: i.kind,
			category: i.category,
			occurredAt: i.occurredAt,
			settlement: i.settlement,
			stripePaymentRecordId: i.stripePaymentRecordId ?? null,
			settlementGroup: i.settlementGroup ?? null,
			subjectType: i.subjectType,
			subjectId: i.subjectId,
			projectId: i.projectId ?? null,
			userId: i.userId ?? null,
			description: i.description,
			recordedByUserId: i.recordedByUserId ?? null,
			metadata: i.metadata ?? null
		}))
	);
}

/**
 * Best-effort write, for a path that has already taken the member's money.
 *
 * A ledger row that fails must not fail the checkout it describes — the same
 * rule the cache writes follow, and the reason the reconciliation query exists.
 */
export async function recordEntriesBestEffort(inputs: RecordEntryInput[]): Promise<void> {
	try {
		await recordEntries(inputs);
	} catch (err) {
		captureException(err, { event: 'financial-entry.record', count: inputs.length });
	}
}

/** Half-open, `[from, to)`: `to` is the first instant not counted. */
export interface RangeFilter {
	from: Date;
	to: Date;
}

const inRange = (r: RangeFilter) =>
	and(gte(financialEntry.occurredAt, r.from), lt(financialEntry.occurredAt, r.to));

const asCents = (v: string | null) => Number(v ?? 0);

/**
 * Reverse everything a settled sale wrote.
 *
 * A refund is a reversing entry, never a mutation: a January refund against a
 * November sale must not change a month that may already have been reported.
 * Keyed on the payment record, which is what a refund knows.
 */
export async function reverseEntriesForPaymentRecord(
	stripePaymentRecordId: string,
	occurredAt: Date = new Date()
): Promise<number> {
	const rows = await db
		.select()
		.from(financialEntry)
		.where(eq(financialEntry.stripePaymentRecordId, stripePaymentRecordId));

	return reverseAll(rows, occurredAt);
}

/**
 * The same reversal, keyed on what the money was about.
 *
 * A Connect sale has no payment record to key on: `refundPurchase` reverses a
 * transfer and an application fee on the *charge*, and never reaches the
 * `refund()` that writes `stripePaymentRecordId`. The subject is the key both
 * halves of such a sale already share.
 */
export async function reverseEntriesForSubject(
	subjectType: FinancialSubject,
	subjectId: string,
	occurredAt: Date = new Date(),
	/**
	 * `metadata` narrows to the rows carrying those values — one act's payout of
	 * the several filed under a show. `label` replaces "Refund" on the reversal.
	 */
	opts: { metadata?: Record<string, string>; label?: string } = {}
): Promise<number> {
	const rows = await db
		.select()
		.from(financialEntry)
		.where(
			and(eq(financialEntry.subjectType, subjectType), eq(financialEntry.subjectId, subjectId))
		);

	const want = Object.entries(opts.metadata ?? {});
	const matching = rows.filter((r) => {
		const meta = readMetadata(r.metadata);
		return meta?.reversalOf || want.every(([k, v]) => meta?.[k] === v);
	});
	return reverseAll(matching, occurredAt, opts.label);
}

/**
 * Idempotent on its own, not only through a caller's guard.
 *
 * A reversal carries the same key as what it reverses, so without the
 * `reversalOf` check a second pass negates both the sale and its reversal —
 * the total stays right and the rows become nonsense.
 */
async function reverseAll(
	rows: FinancialEntry[],
	occurredAt: Date,
	label?: string
): Promise<number> {
	const reversals = reversalsOf(rows, { occurredAt, label });
	await recordEntries(reversals);
	return reversals.length;
}

/**
 * The entries that undo what a mistyped record posted, each on the date of the
 * one it undoes. For a caller that commits them with the corrected entries;
 * money that came back is `reverseEntriesForSubject`, dated when it did.
 */
export async function reversalsForSubject(
	subjectType: FinancialSubject,
	subjectId: string,
	recordedByUserId: string
): Promise<RecordEntryInput[]> {
	const rows = await listForSubject(subjectType, subjectId);
	return reversalsOf(rows, { label: 'Correction' }).map((r) => ({ ...r, recordedByUserId }));
}

/** Without `occurredAt`, each reversal keeps the date of the entry it undoes. */
function reversalsOf(
	rows: FinancialEntry[],
	{ occurredAt, label = 'Refund' }: { occurredAt?: Date; label?: string }
): RecordEntryInput[] {
	const reversed = new Set<string>();
	for (const r of rows) {
		const of = readMetadata(r.metadata)?.reversalOf;
		if (typeof of === 'string') reversed.add(of);
	}

	const originals = rows.filter(
		(r) => !readMetadata(r.metadata)?.reversalOf && !reversed.has(r.id)
	);
	return originals.map((r) => ({
		amountCents: -r.amountCents,
		kind: r.kind,
		category: r.category,
		occurredAt: occurredAt ?? r.occurredAt,
		settlement: r.settlement,
		stripePaymentRecordId: r.stripePaymentRecordId,
		settlementGroup: r.settlementGroup,
		subjectType: r.subjectType,
		subjectId: r.subjectId,
		projectId: r.projectId,
		userId: r.userId,
		description: `${label} — ${r.description}`,
		metadata: { reversalOf: r.id }
	}));
}

function readMetadata(raw: unknown): Record<string, unknown> | null {
	if (!raw) return null;
	if (typeof raw === 'object') return raw as Record<string, unknown>;
	try {
		return JSON.parse(String(raw)) as Record<string, unknown>;
	} catch {
		return null;
	}
}

/** Totals by category for one kind — the shape every report line is built from. */
export async function totalsByCategory(
	kind: FinancialEntryKind,
	range: RangeFilter
): Promise<{ category: FinancialCategory; totalCents: number }[]> {
	const rows = await db
		.select({ category: financialEntry.category, total: sum(financialEntry.amountCents) })
		.from(financialEntry)
		.where(and(inRange(range), eq(financialEntry.kind, kind)))
		.groupBy(financialEntry.category);
	return rows.map((r) => ({ category: r.category, totalCents: asCents(r.total) }));
}

/**
 * What a pool still holds, read per group.
 *
 * `0` is settled, `> 0` money held and still owed, `< 0` paid out more than came
 * in — which after settlement is a refund the collective absorbed. Whether a
 * pool is *closed* is `production.status`, not this number.
 */
export async function poolBalanceCents(settlementGroup: string): Promise<number> {
	const [row] = await db
		.select({ total: sum(financialEntry.amountCents) })
		.from(financialEntry)
		.where(
			and(
				eq(financialEntry.settlementGroup, settlementGroup),
				eq(financialEntry.kind, 'pass_through')
			)
		);
	return asCents(row?.total ?? null);
}

/** The Stripe cross-check: what the record says cleared over a window. */
export async function stripeSettledCents(range: RangeFilter): Promise<number> {
	const [row] = await db
		.select({ total: sum(financialEntry.amountCents) })
		.from(financialEntry)
		.where(and(inRange(range), eq(financialEntry.settlement, 'stripe')));
	return asCents(row?.total ?? null);
}

/** Everything recorded against one thing, oldest first — the audit view. */
export async function listForSubject(subjectType: FinancialSubject, subjectId: string) {
	return db
		.select()
		.from(financialEntry)
		.where(
			and(eq(financialEntry.subjectType, subjectType), eq(financialEntry.subjectId, subjectId))
		)
		.orderBy(sql`${financialEntry.occurredAt} asc`);
}

/**
 * Every kind and category over one window, in one query.
 *
 * `totalsByCategory` answers one kind and the annual report needs all four.
 * Four round trips would also let the kinds disagree if a write landed between
 * them, which on a page whose whole claim is that the numbers reconcile is the
 * wrong failure to leave available.
 */
export async function totalsByKindAndCategory(
	range: RangeFilter,
	opts: { projectIds?: string[] } = {}
): Promise<{ kind: FinancialEntryKind; category: FinancialCategory; totalCents: number }[]> {
	// An empty list is an owner with no projects, whose ledger is empty.
	if (opts.projectIds?.length === 0) return [];
	const rows = await db
		.select({
			kind: financialEntry.kind,
			category: financialEntry.category,
			total: sum(financialEntry.amountCents)
		})
		.from(financialEntry)
		.where(
			and(
				inRange(range),
				opts.projectIds ? inArray(financialEntry.projectId, opts.projectIds) : undefined
			)
		)
		.groupBy(financialEntry.kind, financialEntry.category);
	return rows.map((r) => ({ kind: r.kind, category: r.category, totalCents: asCents(r.total) }));
}

/**
 * The oldest thing the record knows about, or null on an empty ledger.
 *
 * A report asked for a range that starts before this is not wrong so much as
 * incomplete, and it cannot tell on its own: a year with no rows and a year
 * before the ledger existed both sum to zero. The caller compares.
 */
export async function ledgerStartsAt(): Promise<Date | null> {
	// The oldest row rather than `min()`: drizzle types an aggregate over a
	// timestamp column as a string and hands back the raw epoch integer, where
	// selecting the column itself maps to a Date. `idx_financial_entry_occurred`
	// makes the ordered limit as cheap as the aggregate.
	const [row] = await db
		.select({ occurredAt: financialEntry.occurredAt })
		.from(financialEntry)
		.orderBy(asc(financialEntry.occurredAt))
		.limit(1);
	return row?.occurredAt ?? null;
}
