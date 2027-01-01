import { expect, test, type Page } from './fixtures/test';
import { signInAs } from './fixtures/auth';
import { SEED_STAFF_EMAIL, SEED_STAFF_PASSWORD } from './fixtures/seed-staff-user';

/** Money (#3560): a bill's first month and a one-off expense, entered and then corrected. */

const dialog = (page: Page) => page.locator('dialog[open]');
const field = (page: Page, name: string) => dialog(page).locator(`[name$="${name}"]`);
const submit = (page: Page) => dialog(page).locator('button[type="submit"]').click();
/** The dollars box shares its field with the hidden input that carries the cents. */
const amount = (page: Page) => dialog(page).locator('input[step="0.01"]');

const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(
	new Date()
);

test('a treasurer records a bill and an expense, and corrects one', async ({ page }) => {
	const landlord = `E2E Landlord ${Date.now()}`;
	const shop = `E2E Shop ${Date.now()}`;
	await signInAs(page, { email: SEED_STAFF_EMAIL, password: SEED_STAFF_PASSWORD });

	await page.goto('/staff/money/bills');
	await page.getByRole('main').getByRole('button', { name: /bill/i }).first().click();
	await field(page, 'paidTo').fill(landlord);
	await amount(page).fill('900');
	await field(page, 'firstDueOn').fill(today);
	await submit(page);
	await expect(page.getByRole('row').filter({ hasText: landlord })).toBeVisible();

	// The bill is due and nothing has posted; recording it moves it to the list.
	await page.goto('/staff/money');
	await expect(page).toHaveURL(/\/staff\/money\/expenses$/);
	const due = page.getByTestId('bills-due').getByRole('row').filter({ hasText: landlord });
	await due.getByRole('button').click();
	await expect(amount(page)).toHaveValue('900.00');
	await submit(page);
	await expect(due).toHaveCount(0);
	await expect(page.getByRole('link', { name: landlord })).toBeVisible();

	// A new expense opens its own page, where the amount is corrected.
	await page
		.locator('header button, [data-status]')
		.filter({ hasText: /expense/i })
		.first()
		.click();
	await field(page, 'paidTo').fill(shop);
	await amount(page).fill('12.50');
	await submit(page);
	await expect(page).toHaveURL(/\/staff\/money\/expenses\/[0-9a-f-]{36}$/);
	await expect(page.getByRole('heading', { level: 1 })).toContainText(shop);

	await page.getByRole('button', { name: 'Edit' }).click();
	await expect(amount(page)).toHaveValue('12.50');
	await amount(page).fill('15.25');
	await submit(page);
	await expect(page.getByRole('main')).toContainText('$15.25');

	await page.goto('/staff/money/expenses');
	await expect(page.getByRole('row').filter({ hasText: shop })).toContainText('$15.25');
});
