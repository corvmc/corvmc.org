import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'svelte/server';

// The pages an emailed link opens. The server awaits the token's query, so a dead
// link must answer with the page's own alert, and a live one with its form (#3456).
const { live, remoteForm } = vi.hoisted(() => ({
	live: { value: true },
	remoteForm: () => ({
		fields: { token: { as: (type: string, value: string) => ({ name: 'token', type, value }) } },
		result: undefined,
		enhance: () => ({ method: 'POST', action: '?/remote' })
	})
}));

vi.mock('#lib/remote/email-change.remote.js', () => ({
	getEmailChangeRequest: async () => (live.value ? { email: 'new@example.org' } : null),
	confirmEmailChange: remoteForm()
}));
vi.mock('#lib/remote/inventory.remote.js', () => ({
	getWishlistPledgeConfirmation: async () => (live.value ? { entryName: 'Mic stand' } : null),
	confirmWishlistPledge: remoteForm()
}));
vi.mock('$app/state', () => ({
	page: {
		url: new URL('http://localhost/'),
		params: { token: 'tok' },
		route: { id: '/(public)/any/[token]' }
	},
	updated: { current: false }
}));
vi.mock('$app/navigation', () => ({ goto: async () => {}, beforeNavigate: () => {} }));
vi.mock('$app/paths', () => ({ resolve: (p: string) => `/${p}` }));

const pages = {
	'confirm-email': (await import('./confirm-email/[token]/+page.svelte')).default,
	'contribute/pledge': (await import('./contribute/pledge/[token]/+page.svelte')).default
};

describe.each(Object.entries(pages))('/%s/[token] server rendering', (_name, Page) => {
	beforeEach(() => {
		live.value = true;
	});

	it('renders the form for a live link', async () => {
		const { body } = await render(Page);
		expect(body).toMatch(/<form[\s>]/);
		expect(body).toContain('value="tok"');
		expect(body).not.toContain('loading-spinner');
	});

	it('renders the alert and no form for a dead link', async () => {
		live.value = false;
		const { body } = await render(Page);
		expect(body).toContain('alert-error');
		expect(body).not.toMatch(/<form[\s>]/);
	});
});
