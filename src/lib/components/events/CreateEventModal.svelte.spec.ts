import { page } from 'vitest/browser';
import { describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-svelte';
import { forEachClockEdge } from '#lib/test/clock-edges.js';

vi.mock('#lib/remote/events.remote.js', () => {
	const field = (name: string) => ({
		as: (type: string, value?: unknown) => ({ type, name, value }),
		issues: () => null
	});
	const fields = new Proxy({ allIssues: () => null } as Record<string, unknown>, {
		get: (target, key: string) => target[key] ?? field(key)
	});
	return {
		createEvent: {
			enhance: () => ({ method: 'POST', action: '?/createEvent' }),
			fields,
			result: undefined
		},
		getProgramGroups: vi.fn(async () => [{ id: 'g1', name: 'Facilities' }])
	};
});

vi.mock('#lib/remote/productions.remote.js', () => {
	const createShow = {
		enhance: () => ({ method: 'POST', action: '?/createShow' }),
		fields: new Proxy({ allIssues: () => null } as Record<string, unknown>, {
			get: (target, key: string) =>
				target[key] ?? {
					as: (type: string, value?: unknown) => ({ type, name: key, value }),
					issues: () => null
				}
		}),
		result: undefined,
		for: () => createShow
	};
	return { createShow };
});

// `FormGuard`, which `<Form>` always imports, reaches for `beforeNavigate`.
vi.mock('$app/navigation', () => ({
	refreshAll: vi.fn(),
	goto: vi.fn(),
	beforeNavigate: vi.fn()
}));

const CreateEventModal = (await import('./CreateEventModal.svelte')).default;

describe('CreateEventModal', () => {
	// #1822's rule: the modal holds what the row cannot exist without, and the
	// event page holds the rest.
	it('asks only for what the row needs', async () => {
		await render(CreateEventModal, { open: true });

		await expect.element(page.getByLabelText('Title')).toBeVisible();
		await expect.element(page.getByLabelText('Date')).toBeVisible();
		await expect.element(page.getByLabelText('Start time')).toBeVisible();
		await expect.element(page.getByLabelText('End time')).toBeVisible();

		for (const gone of ['Description', 'Doors time', 'Tags', 'Address line', 'Ticket price ($)']) {
			await expect.element(page.getByLabelText(gone)).not.toBeInTheDocument();
		}
		// No room hold and no repeat: the form posts the row's own fields and
		// nothing else, and its only buttons are Cancel and the submit.
		const form = document.querySelector('[role="dialog"] form')!;
		const posted = new Set(
			[...form.querySelectorAll('[name]')].map((el) => el.getAttribute('name'))
		);
		expect([...posted].sort()).toEqual(
			['eventDate', 'eventEndTime', 'eventStartTime', 'groupId', 'kind', 'title'].sort()
		);
		expect(form.querySelectorAll('button')).toHaveLength(2);
	});

	it('posts a plain listing from the Calendar, with its kind and who runs it', async () => {
		await render(CreateEventModal, { open: true });

		await expect.element(page.getByLabelText('Kind')).toBeVisible();
		await expect.element(page.getByLabelText('Run by')).toBeVisible();
		expect(document.querySelector('form')?.getAttribute('action')).toBe('?/createEvent');
	});

	// #1984: 6pm PDT on Oct 26 was already Oct 27 in UTC.
	forEachClockEdge(
		'defaults the date to the club day',
		async ({ clubDate }) => {
			await render(CreateEventModal, { open: true });

			await expect.element(page.getByLabelText('Date')).toHaveValue(clubDate);
		},
		{ fakeTimers: true }
	);
});
