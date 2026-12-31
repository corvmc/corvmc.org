// Finds commits on `main` that production has not caught up with, for
// `.github/workflows/deploy-lag.yml`.
//
// A failed Workers Builds check is not a required check, so the queue keeps merging past it: from
// 2026-12-08 nothing published for three weeks and nothing said so (#3544). Reads the builds from
// GitHub, not the live site: Cloudflare answers a GitHub runner with a 403.
import { appendFileSync } from 'node:fs';

/** Longest a merged commit may take to reach production before it counts as stuck. */
export const GRACE_MS = 60 * 60 * 1000;

const CHECK = 'Workers Builds: corvmc';

/**
 * Whether the build for `main` succeeded: a merged commit's second. The merge queue's comes first
 * and passes without publishing. A third is a new branch at the same commit, which publishes
 * nothing, or a manual retry; the two look the same here, so neither counts.
 *
 * @param {{ started_at: string, conclusion: string | null, external_id: string }[]} runs
 *   One build can have several entries, sharing an `external_id`.
 */
export function published(runs) {
	const byStart = [...runs].sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at));
	const mainBuild = [...new Set(byStart.map((r) => r.external_id))][1];
	return runs.some((r) => r.external_id === mainBuild && r.conclusion === 'success');
}

/**
 * The commits newer than the last published one that are past the grace period.
 *
 * @template {{ sha: string, committedAt: string }} Commit
 * @param {{ commits: Commit[], isPublished: (sha: string) => Promise<boolean>, now: number }} input
 *   `commits` is newest first.
 * @returns {Promise<Commit[]>}
 */
export async function undeployed({ commits, isPublished, now }) {
	const waiting = [];
	for (const commit of commits) {
		if (await isPublished(commit.sha)) break;
		waiting.push(commit);
	}
	return waiting.filter((c) => now - Date.parse(c.committedAt) > GRACE_MS);
}

/** @param {{ sha: string, title: string }[]} stuck */
export function lagReport(stuck) {
	const shown = stuck.slice(0, 20).map((c) => `- ${c.sha.slice(0, 9)} ${c.title}`);
	const rest = stuck.length - shown.length;
	return [
		'These commits on `main` are more than an hour old, and no build has published them:',
		'',
		...shown,
		...(rest > 0 ? [`- and ${rest} more`] : []),
		'',
		`Open the failed \`${CHECK}\` check on the newest commit for the build log. ` +
			'`docs/architecture/operations-manual.md` §1 lists the refusals. This issue closes ' +
			'itself after the next merge that publishes; a retried build does not close it.'
	].join('\n');
}

async function main() {
	const { GH_REPO, GH_TOKEN, GITHUB_OUTPUT } = process.env;
	/** @param {string} path */
	const api = async (path) => {
		const res = await fetch(`https://api.github.com/repos/${GH_REPO}/${path}`, {
			headers: { Authorization: `Bearer ${GH_TOKEN}` },
			signal: AbortSignal.timeout(20_000)
		});
		if (!res.ok) throw new Error(`${path} answered ${res.status}`);
		return res.json();
	};
	const raw = await api('commits?sha=main&per_page=100');
	/** @type {{ sha: string, title: string, committedAt: string }[]} */
	const commits = raw.map((/** @type {any} */ c) => ({
		sha: c.sha,
		title: c.commit.message.split('\n')[0],
		committedAt: c.commit.committer.date
	}));
	const name = encodeURIComponent(CHECK);
	const stuck = await undeployed({
		commits,
		isPublished: async (sha) =>
			published(
				(await api(`commits/${sha}/check-runs?check_name=${name}&filter=all&per_page=100`))
					.check_runs
			),
		now: Date.now()
	});
	const report = stuck.length > 0 ? lagReport(stuck) : '';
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
