import { describe, it, expect } from 'vitest';
import { load } from './+page';

// The build wraps each load for Sentry, which reads the URL and route.
const event = {
	url: new URL('https://corvmc.test/gift/abc'),
	params: { token: 'abc' },
	route: { id: '/(public)/gift/[token]' }
} as never;

describe('a retired gift link', () => {
	it('redirects to the email page, whatever the token', async () => {
		let thrown: unknown;
		try {
			await load(event);
		} catch (err) {
			thrown = err;
		}

		expect(thrown).toMatchObject({ status: 307, location: '/gift' });
	});
});
