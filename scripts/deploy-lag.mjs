// Finds commits on `main` that production has not caught up with.
//
// A failed Workers Builds check is not a required check, so the queue keeps merging past it: from
// 2026-12-08 nothing published for three weeks and nothing said so (#3544). This compares what the
// site serves with what `main` holds, not each build's verdict, because a build older than the
// schema fails on purpose (operations-manual.md §1). `.github/workflows/deploy-lag.yml` runs it.
import { appendFileSync } from 'node:fs';

/** Longest a merged commit may take to reach production before it counts as stuck. */
export const GRACE_MS = 60 * 60 * 1000;

/**
 * Commits past the grace period that were committed after the live build was made.
 *
 * @template {{ committedAt: string }} Commit
 * @param {{ builtAt: number, commits: Commit[], now: number, graceMs?: number }} input
 *   `builtAt` is `/_app/version.json`: Kit's version, the build's own clock in milliseconds.
 * @returns {Commit[]}
 */
export function undeployed({ builtAt, commits, now, graceMs = GRACE_MS }) {
	if (!Number.isFinite(builtAt)) throw new Error('The live build has no numeric version.');
	return commits.filter((c) => {
		const at = Date.parse(c.committedAt);
		return at > builtAt && now - at > graceMs;
	});
}

/**
 * @param {{ builtAt: number, stuck: { sha: string, title: string }[] }} input
 */
export function lagReport({ builtAt, stuck }) {
	const shown = stuck.slice(0, 20).map((c) => `- ${c.sha.slice(0, 9)} ${c.title}`);
	const rest = stuck.length - shown.length;
	return [
		`Production is serving a build from ${new Date(builtAt).toISOString()}. These commits on ` +
			`\`main\` are more than an hour old and not live:`,
		'',
		...shown,
		...(rest > 0 ? [`- and ${rest} more`] : []),
		'',
		'Open the failed `Workers Builds: corvmc` check on the newest commit for the build log. ' +
			'`docs/architecture/operations-manual.md` §1 lists the refusals. This issue closes itself ' +
			'once production catches up.'
	].join('\n');
}

/** @param {string} url @param {Record<string, string>} [headers] */
async function getJson(url, headers) {
	const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
	if (!res.ok) throw new Error(`${url} answered ${res.status}`);
	return res.json();
}

async function main() {
	const { SITE_URL, GH_REPO, GH_TOKEN, GITHUB_OUTPUT } = process.env;
	const now = Date.now();
	// The query string gets past the edge cache, which can hold the previous version.
	const { version } = await getJson(`${SITE_URL}/_app/version.json?t=${now}`);
	const builtAt = Number(version);
	const raw = await getJson(
		`https://api.github.com/repos/${GH_REPO}/commits?sha=main&per_page=100`,
		GH_TOKEN ? { Authorization: `Bearer ${GH_TOKEN}` } : {}
	);
	/** @type {{ sha: string, title: string, committedAt: string }[]} */
	const commits = raw.map((/** @type {any} */ c) => ({
		sha: c.sha,
		title: c.commit.message.split('\n')[0],
		committedAt: c.commit.committer.date
	}));
	const stuck = undeployed({ builtAt, commits, now });
	const report = stuck.length > 0 ? lagReport({ builtAt, stuck }) : '';
	console.log(report || 'Production is up to date.');
	if (GITHUB_OUTPUT) {
		appendFileSync(GITHUB_OUTPUT, `stuck=${stuck.length}\nreport<<LAG_EOF\n${report}\nLAG_EOF\n`);
	}
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main().catch((err) => {
		console.error(err);
		process.exit(1);
	});
}
