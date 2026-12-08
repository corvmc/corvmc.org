import { expect, test } from './fixtures/test';

/**
 * A page opened at https://user:pass@host/ cannot call fetch() against URLs
 * resolved from it, which broke every remote call (#3463). The script in
 * src/app.html drops the userinfo before the app starts.
 */
test('a URL with credentials is cleaned and the app hydrates', async ({ page, baseURL }) => {
	const url = new URL('/', baseURL);
	url.username = 'user';
	url.password = 'pass';
	const errors: string[] = [];
	page.on('pageerror', (e) => errors.push(e.message));

	await page.goto(url.href);
	await expect(page.locator('html[data-hydrated]')).toBeAttached();

	const userinfo = await page.evaluate(() => {
		const u = new URL(location.href);
		return u.username + u.password;
	});
	expect(userinfo).toBe('');
	const status = await page.evaluate(async () => (await fetch(location.href)).status);
	expect(status).toBe(200);
	expect(errors).toEqual([]);
});
