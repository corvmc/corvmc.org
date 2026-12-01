import { describe, expect, it, vi } from 'vitest';
import { render } from 'svelte/server';

// The sign-in form must be in the server HTML (#3452). A pending boundary there
// paints a spinner until the page's chunks hydrate, which put FCP 2.4 s behind TTFB.
vi.mock('#lib/remote/layout.remote.js', () => ({
	getMe: () => ({ current: undefined })
}));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/login') } }));
vi.mock('$app/navigation', () => ({ goto: () => Promise.resolve() }));
vi.mock('$app/paths', () => ({
	resolve: (p: string) => (p.startsWith('/') ? p : `/${p}`)
}));
vi.mock('svelte-turnstile', () => ({ Turnstile: () => {} }));

const Page = (await import('./+page.svelte')).default;

describe('/login server rendering', () => {
	it('renders the form, not a spinner', async () => {
		const { body } = await render(Page);

		expect(body).toMatch(/<form[\s>]/);
		expect(body).toContain('name="email"');
		expect(body).toContain('name="password"');
		expect(body).not.toContain('loading-spinner');
	});

	it('holds the fields disabled until hydration', async () => {
		const { body } = await render(Page);

		expect(body).toMatch(/<fieldset[^>]*\sdisabled/);
	});
});
