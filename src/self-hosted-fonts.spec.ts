import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Fonts come from our own origin (#3368, #3158). A third-party stylesheet is
 * render-blocking and costs a DNS, TCP and TLS setup before first paint.
 */

const SRC = new URL('.', import.meta.url).pathname;
const THIRD_PARTY_FONTS = /fonts\.(googleapis|gstatic|bunny)\./;
// Email markup, not the app: mail clients cannot read our origin.
const EXEMPT = ['lib/server/marketing/campaign-layout.ts'];

function sources(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...sources(path));
		else if (/\.(svelte|css|html|ts)$/.test(entry.name) && !entry.name.includes('.spec.'))
			out.push(path);
	}
	return out;
}

describe('self-hosted fonts', () => {
	it('no app source names a third-party font host', () => {
		const offenders = sources(SRC)
			.filter((file) => !EXEMPT.includes(relative(SRC, file)))
			.filter((file) => THIRD_PARTY_FONTS.test(readFileSync(file, 'utf8')))
			.map((file) => relative(SRC, file));
		expect(offenders).toEqual([]);
	});
});
