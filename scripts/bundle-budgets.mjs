// The size budgets `scripts/bundle-budget.mjs` enforces, and the rule that picks a
// route's budget. No build needed to import it, so `bundle-budget.spec.ts` can test it.

/** Gzipped KB the app entry (`start`, `app` and their imports) may weigh. */
export const ENTRY_BUDGET_KB = 150;

/**
 * Gzipped KB of JavaScript a route preloads, entry included, when no row below
 * names it. Staff pages are the only ones near it; see the `/staff/` row.
 */
export const DEFAULT_ROUTE_KB = 520;

/**
 * Gzipped KB of stylesheet a route loads before first paint, layouts and leaf
 * together, when no row below names it. A browser holds paint until all of it has
 * arrived, so on a slow link every KB here is LCP (#3158).
 */
export const DEFAULT_CSS_KB = 45;

/**
 * Budgets as `[route id or prefix, JavaScript KB, CSS KB]`. A row ending in `/`
 * covers every route under it; any other row covers that one route and wins over a
 * prefix. Among prefixes the longest wins. Each figure is the measured size after
 * #3470, #3475, #3479, #3476 and #3488, plus about 5%: lower it when a route
 * shrinks, and raise it only with the reason beside the row.
 * @type {ReadonlyArray<readonly [string, number, number]>}
 */
export const BUDGETS = [
	['/(public)', 261, 40.5],
	['/(public)/events', 263, 42],
	['/(public)/events/[id]', 326, 44],
	['/(public)/', 326, 45],
	['/band-site/', 304, 41],
	['/member', 407, 45],
	['/member/reservations', 428, 45],
	['/member/', 472, 45],
	// Band management pages: the heaviest, an event editor, is 390 KB.
	['/band/', 410, 45],
	// Looser on purpose: staff-only, on a fast connection, and the data tables
	// and editors they load are the point of the page.
	['/staff', 349, 41],
	['/staff/', 520, 45]
];

/**
 * @param {string} id
 * @returns {{ kb: number; cssKb: number; row: string }}
 */
export function budgetOf(id) {
	let best;
	for (const row of BUDGETS) {
		const [key] = row;
		if (key === id) {
			best = row;
			break;
		}
		if (key.endsWith('/') && id.startsWith(key) && (!best || key.length > best[0].length)) {
			best = row;
		}
	}
	return best
		? { kb: best[1], cssKb: best[2], row: best[0] }
		: { kb: DEFAULT_ROUTE_KB, cssKb: DEFAULT_CSS_KB, row: '(default)' };
}

/**
 * @typedef {{ id: string; kb: number; cssKb: number }} RouteSize
 * @param {RouteSize[]} routes
 * @param {number} entryKb
 * @returns {string[]} one line per budget that was exceeded
 */
export function overBudget(routes, entryKb) {
	/** @type {string[]} */
	const problems = [];
	if (entryKb > ENTRY_BUDGET_KB) {
		problems.push(`app entry: ${entryKb.toFixed(1)} KB, budget ${ENTRY_BUDGET_KB} KB`);
	}
	for (const r of routes) {
		const b = budgetOf(r.id);
		if (r.kb > b.kb) {
			problems.push(`${r.id}: JavaScript ${r.kb.toFixed(1)} KB, budget ${b.kb} KB (${b.row})`);
		}
		if (r.cssKb > b.cssKb) {
			problems.push(`${r.id}: CSS ${r.cssKb.toFixed(1)} KB, budget ${b.cssKb} KB (${b.row})`);
		}
	}
	return problems;
}
