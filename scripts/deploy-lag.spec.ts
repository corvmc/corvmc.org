import { describe, expect, it } from 'vitest';
import { GRACE_MS, lagReport, published, undeployed } from './deploy-lag.mjs';

const run = (external_id: string, started_at: string, conclusion: string | null) => ({
	external_id,
	started_at,
	conclusion
});

describe('published', () => {
	const queue = run('queue', '2026-12-11T23:59:30Z', 'success');

	it('is false when the queue build passed and the main build failed: every merge in #3544', () => {
		expect(published([run('main', '2026-12-12T00:05:50Z', 'failure'), queue])).toBe(false);
	});

	it('is true when the main build passed, with an entry for its start and its end', () => {
		expect(
			published([
				run('main', '2026-12-12T00:10:58Z', 'success'),
				run('main', '2026-12-12T00:05:50Z', null),
				queue
			])
		).toBe(true);
	});

	it('ignores a later branch build of the same commit, as on 496cc4939', () => {
		expect(
			published([
				run('branch', '2026-12-12T01:53:03Z', 'success'),
				run('main', '2026-12-12T00:05:50Z', 'failure'),
				queue
			])
		).toBe(false);
	});

	it('is false while the main build runs, before it starts, and with no build', () => {
		expect(published([queue, run('main', '2026-12-12T00:05:50Z', null)])).toBe(false);
		expect(published([queue])).toBe(false);
		expect(published([])).toBe(false);
	});
});

describe('undeployed', () => {
	const now = Date.parse('2026-12-30T00:00:00Z');
	const commit = (sha: string, age: number) => ({
		sha,
		title: sha,
		committedAt: new Date(now - age).toISOString()
	});
	const live = async (sha: string) => sha === 'live';

	it('names the commits after the last published one, and none before it', async () => {
		const commits = [
			commit('b', 2 * GRACE_MS),
			commit('a', 3 * GRACE_MS),
			commit('live', 4 * GRACE_MS),
			commit('superseded', 5 * GRACE_MS)
		];
		const stuck = await undeployed({ commits, isPublished: live, now });
		expect(stuck.map((c) => c.sha)).toEqual(['b', 'a']);
	});

	it('gives a fresh merge an hour to build', async () => {
		const at = (age: number) =>
			undeployed({ commits: [commit('a', age), commit('live', age + 1)], isPublished: live, now });
		expect(await at(GRACE_MS)).toEqual([]);
		expect(await at(GRACE_MS + 1)).toHaveLength(1);
	});
});

it('lists at most twenty commits and counts the rest', () => {
	const report = lagReport(
		Array.from({ length: 23 }, (_, i) => ({ sha: `sha${i}`, title: `Change ${i}` }))
	);
	expect(report.match(/^- sha/gm)).toHaveLength(20);
	expect(report).toContain('and 3 more');
});
