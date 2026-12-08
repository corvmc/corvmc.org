import { page } from 'vitest/browser';
import { describe, expect, it } from 'vitest';
import { render } from 'vitest-browser-svelte';
import RiderElementsEditor from './RiderElementsEditor.svelte';
import Harness from './RiderElementsEditor.test.svelte';
import { riderElementsDraftSchema, type RiderElementRowState } from '#lib/types/rider.js';

const field = { as: (type: string, value = '') => ({ type, name: 'elements', value }) } as never;

const kit = (): RiderElementRowState[] => [
	{
		rowId: 'e1',
		kind: 'bass_rig',
		label: 'Bass rig',
		providedBy: 'band',
		notes: '',
		inputs: [
			{ rowId: 'i1', label: 'Bass DI', source: 'di', providedBy: 'band', phantom: true },
			{ rowId: 'i2', label: 'Bass cab', source: 'mic', providedBy: 'venue', micPref: 'SM57' }
		]
	}
];

/**
 * These editors live inside a `<Form>`, and a `<button>` with no `type`
 * defaults to `submit`. Every control here — add, remove, reorder — therefore
 * submitted the form instead of editing the list: the row appeared for one
 * frame, the form saved the list without it, and the page refetched over the
 * top. The rider and packing editors were both unusable, and both said
 * "saved" while doing it.
 */
describe('RiderElementsEditor', () => {
	it('never leaves an editing control able to submit its enclosing form', async () => {
		await render(RiderElementsEditor, { elements: [], roster: [], idPrefix: 'spec' });

		const buttons = await page.getByRole('button').elements();
		const submitters = buttons.filter((b) => (b as HTMLButtonElement).type === 'submit');

		expect(
			submitters.map((b) => b.textContent?.trim() || b.getAttribute('aria-label')),
			'an editing control that submits saves the list without the row it just added'
		).toEqual([]);
	});

	/**
	 * Class: an editor field the serializer drops. "Bringing it" showed on the
	 * page and never reached `riderElementsDraftSchema`, so every save reset the
	 * answer to the default.
	 */
	it("posts each channel's Bringing it as toggled", async () => {
		const { container } = await render(Harness, { initial: kit(), field });
		const posted = () => {
			const hidden = container.querySelector<HTMLInputElement>('input[type="hidden"]');
			return riderElementsDraftSchema.parse(JSON.parse(hidden?.value ?? '[]'))[0].inputs;
		};

		expect(posted()?.map((i) => i.providedBy)).toEqual(['band', 'venue']);

		container.querySelector<HTMLInputElement>('[id$="_inbring_0_0"]')?.click();
		container.querySelector<HTMLInputElement>('[id$="_inbring_0_1"]')?.click();

		await expect.poll(() => posted()?.map((i) => i.providedBy)).toEqual(['venue', 'band']);
	});

	it('opens Details only on a channel that has something in it', async () => {
		const { container } = await render(RiderElementsEditor, {
			elements: kit().map((el) => ({
				...el,
				inputs: [
					{ rowId: 'i1', label: 'Bass cab', source: 'mic' as const, providedBy: 'venue' as const },
					el.inputs[1]
				]
			})),
			roster: [],
			field,
			idPrefix: 'spec'
		});

		expect([...container.querySelectorAll('details')].map((d) => d.open)).toEqual([false, true]);
	});
});
