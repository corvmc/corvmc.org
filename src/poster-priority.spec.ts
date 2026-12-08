import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Guards the class behind #3158's poster LCP: a poster is the largest paint on
 * a page, and `PosterCard` loads lazily unless the page marks it `priority`.
 * So a grid of posters must prioritise its first card only. Prioritising every
 * card competes for bandwidth; prioritising none leaves the LCP image to the
 * browser's guess (6.5 s on home before #3455).
 */

const ROUTES = new URL('./routes/', import.meta.url).pathname;

/** Grids that open the page, so their first card is the likely LCP element. */
const ABOVE_THE_FOLD = [
	'(public)/+page.svelte',
	'(public)/events/+page.svelte',
	'member/events/+page.svelte'
];

function svelteFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...svelteFiles(full));
		else if (entry.name.endsWith('.svelte')) out.push(full);
	}
	return out;
}

/** The attribute text of every `<PosterCard ...>` opening tag inside an `{#each}` block. */
function eachCards(source: string): { index: string | null; tag: string }[] {
	const cards: { index: string | null; tag: string }[] = [];
	const eachRe = /\{#each [^}]*? as \w+(?:, (\w+))? \([^}]*\)\}([\s\S]*?)\{\/each\}/g;
	for (const each of source.matchAll(eachRe)) {
		for (const tag of each[2].matchAll(/<PosterCard\b([\s\S]*?)\/>/g)) {
			cards.push({ index: each[1] ?? null, tag: tag[1] });
		}
	}
	return cards;
}

const files = svelteFiles(ROUTES).map((file) => ({
	name: relative(ROUTES, file),
	source: readFileSync(file, 'utf8')
}));

describe('PosterCard priority in route grids', () => {
	it('finds the grids this spec is about', () => {
		const withCards = files.filter((f) => eachCards(f.source).length > 0).map((f) => f.name);
		expect(withCards).toEqual(expect.arrayContaining(ABOVE_THE_FOLD));
	});

	it('never prioritises more than the first card of a grid', () => {
		const offenders: string[] = [];
		for (const { name, source } of files) {
			for (const { index, tag } of eachCards(source)) {
				const priority = tag.match(/\bpriority(?:=\{([^}]*)\})?/);
				if (!priority) continue;
				const expr = priority[1]?.replace(/\s/g, '');
				if (!index || expr !== `${index}===0`) offenders.push(name);
			}
		}
		expect(offenders).toEqual([]);
	});

	it.each(ABOVE_THE_FOLD)('%s prioritises the first card of its grid', (name) => {
		const file = files.find((f) => f.name === name);
		const cards = eachCards(file?.source ?? '');
		expect(cards.length).toBeGreaterThan(0);
		for (const { index, tag } of cards) {
			expect(index).not.toBeNull();
			expect(tag.replace(/\s/g, '')).toContain(`priority={${index}===0}`);
		}
	});
});
