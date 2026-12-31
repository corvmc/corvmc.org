import { describe, expect, it } from 'vitest';
import { lagReport, undeployed } from './deploy-lag.mjs';

const HOUR = 60 * 60 * 1000;
const builtAt = Date.parse('2026-12-08T00:08:38Z');
const commit = (sha: string, committedAt: string) => ({ sha, committedAt, title: `Change ${sha}` });

describe('undeployed', () => {
	it('names the commits merged after the live build: the three weeks of #3544', () => {
		const commits = [
			commit('63d949853', '2026-12-29T01:11:19Z'),
			commit('3db8b9f60', '2026-12-08T00:54:03Z'),
			commit('7090f82e9', '2026-12-07T23:58:21Z')
		];
		const now = Date.parse('2026-12-30T00:00:00Z');
		expect(undeployed({ builtAt, commits, now }).map((c) => c.sha)).toEqual([
			'63d949853',
			'3db8b9f60'
		]);
	});

	it('gives a fresh merge an hour to build', () => {
		const commits = [commit('a', '2026-12-08T00:54:03Z')];
		const merged = Date.parse(commits[0].committedAt);
		expect(undeployed({ builtAt, commits, now: merged + HOUR })).toEqual([]);
		expect(undeployed({ builtAt, commits, now: merged + HOUR + 1 })).toHaveLength(1);
	});

	it('throws on a version it cannot read rather than reporting all clear', () => {
		expect(() => undeployed({ builtAt: Number('abc'), commits: [], now: 0 })).toThrow();
	});
});

it('lists at most twenty commits and counts the rest', () => {
	const stuck = Array.from({ length: 23 }, (_, i) => commit(`sha${i}`, '2026-12-09T00:00:00Z'));
	const report = lagReport({ builtAt, stuck });
	expect(report.match(/^- sha/gm)).toHaveLength(20);
	expect(report).toContain('and 3 more');
});
