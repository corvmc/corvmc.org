import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { sourceFiles } from './lib/source-files';

/**
 * The typography plugin lives in `src/lib/prose.css`, not in the root layout's
 * stylesheet, so a `prose` class styles nothing unless its component imports that
 * file (#3158). Only the sizes in its `@source inline` list are generated.
 */
const PROSE_CLASS = /class(?::[\w-]+)?="[^"]*(?<![\w-])(prose(?:-[a-z]+)?)(?![\w-])/g;
const sizes = new Set(
	[
		...readFileSync('src/lib/prose.css', 'utf8').matchAll(/@source inline\(["']([^"']*)["']\)/g)
	].flatMap((m) => m[1].split(/\s+/))
);

describe('prose classes', () => {
	const users = sourceFiles(['src/**/*.svelte'], new Set()).flatMap((file) => {
		const classes = [...readFileSync(file, 'utf8').matchAll(PROSE_CLASS)].map((m) => m[1]);
		return classes.length ? [{ file, classes }] : [];
	});

	it('finds the components that use it', () => {
		expect(users.length).toBeGreaterThan(0);
	});

	it('every component using one imports prose.css', () => {
		expect(
			users
				.filter(({ file }) => !readFileSync(file, 'utf8').includes("import '#lib/prose.css'"))
				.map(({ file }) => file)
		).toEqual([]);
	});

	it('every size used is generated', () => {
		const missing = users.flatMap(({ file, classes }) =>
			classes.filter((c) => !sizes.has(c)).map((c) => `${file}: ${c}`)
		);
		expect(missing).toEqual([]);
	});
});
