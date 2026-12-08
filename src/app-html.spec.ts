import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';

vi.mock('@sveltejs/adapter-cloudflare', () => ({ default: () => ({ name: 'stub' }) }));
const { default: config } = await import('../kit.config.js');

const html = readFileSync(new URL('./app.html', import.meta.url), 'utf8');
const body = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';

// Runs the inline script against a stand-in location and history.
function run(href: string, replaceStateClears = true) {
	let current = new URL(href);
	const calls: string[] = [];
	const location = {
		get username() {
			return current.username;
		},
		get password() {
			return current.password;
		},
		get href() {
			return current.href;
		},
		replace: (to: string) => calls.push(`replace ${to}`)
	};
	const history = {
		state: null,
		replaceState: (_s: unknown, _t: string, to: string) => {
			calls.push(`replaceState ${to}`);
			if (replaceStateClears) current = new URL(to);
		}
	};
	new Function('location', 'history', 'URL', body)(location, history, URL);
	return calls;
}

// Browsers refuse fetch() against a URL with userinfo, so a page opened at
// https://user:pass@host/ cannot make a single remote call (#3463).
describe('app.html userinfo script', () => {
	it('leaves a clean URL alone', () => {
		expect(run('https://corvmc.org/a?b=1#c')).toEqual([]);
	});

	it('replaces the URL without credentials, keeping path, query and hash', () => {
		expect(run('https://user:pass@corvmc.org/a?b=1#c')).toEqual([
			'replaceState https://corvmc.org/a?b=1#c'
		]);
	});

	it('handles a username with no password', () => {
		expect(run('https://user@corvmc.org/')).toEqual(['replaceState https://corvmc.org/']);
	});

	it('navigates to the clean URL when replaceState leaves the credentials', () => {
		expect(run('https://user:pass@corvmc.org/a', false)).toEqual([
			'replaceState https://corvmc.org/a',
			'replace https://corvmc.org/a'
		]);
	});

	// Kit's nonce covers only its own scripts, so this one runs on its hash.
	it('is allowed by script-src through its hash', () => {
		const hash = `sha256-${createHash('sha256').update(body).digest('base64')}`;
		expect(config.csp?.directives?.['script-src']).toContain(hash);
	});
});
