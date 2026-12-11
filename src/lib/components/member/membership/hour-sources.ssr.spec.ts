import { describe, it, expect } from 'vitest';
import { render } from 'svelte/server';
import type { ComponentProps } from 'svelte';
import HourSources from './HourSources.svelte';
import CreditBalanceCard from './CreditBalanceCard.svelte';

const none = { subscription: 0, volunteering: 0, gift: 0 };

type Hours = ComponentProps<typeof HourSources>['hours'];

function summary(over: Partial<Hours>): Hours {
	return { total: 0, bySource: none, nextExpiry: null, gifts: [], ...over };
}

async function sources(hours: Hours) {
	const { body } = await render(HourSources, { props: { hours } });
	return body;
}

describe('hours by source', () => {
	it('lists each source that holds hours, and none that hold nothing', async () => {
		const body = await sources(
			summary({ total: 6, bySource: { subscription: 4, volunteering: 0, gift: 2 } })
		);
		expect(body).toContain('data-source="subscription"');
		expect(body).toContain('data-source="gift"');
		expect(body).not.toContain('data-source="volunteering"');
	});

	it('breaks nothing down for a member whose hours are all membership hours', async () => {
		const body = await sources(
			summary({ total: 4, bySource: { subscription: 4, volunteering: 0, gift: 0 } })
		);
		expect(body).not.toContain('hours-by-source');
	});

	it('shows hours with no subscription as one gift row, with no expiry', async () => {
		const body = await sources(
			summary({ total: 6, bySource: { subscription: 0, volunteering: 0, gift: 6 } })
		);
		expect(body).toContain('data-source="gift"');
		expect(body).not.toContain('hours-next-expiry');
	});

	it('shows the next expiry when hours lapse', async () => {
		const body = await sources(
			summary({
				total: 4,
				bySource: { subscription: 4, volunteering: 0, gift: 0 },
				nextExpiry: { at: '2026-03-10T20:00:00.000Z', credits: 4 }
			})
		);
		expect(body).toContain('hours-next-expiry');
	});

	it('shows each gift with the reason staff wrote', async () => {
		const body = await sources(
			summary({
				total: 2,
				bySource: { subscription: 0, volunteering: 0, gift: 2 },
				gifts: [{ credits: 2, reason: 'Ran the door on Friday', at: '2026-02-01T20:00:00.000Z' }]
			})
		);
		expect(body).toContain('hours-gifts');
		expect(body).toContain('Ran the door on Friday');
	});
});

describe('the credit card without a subscription', () => {
	const hours = summary({
		total: 6,
		bySource: { subscription: 0, volunteering: 0, gift: 6 }
	});

	it('leaves out the monthly allocation and use, which belong to a plan', async () => {
		const { body } = await render(CreditBalanceCard, {
			props: {
				credits: { free_hours: 6 },
				hours,
				subscription: null,
				allocatedThisMonth: 0,
				usedThisMonth: 0
			}
		});
		expect(body).toContain('data-source="gift"');
		expect(body).not.toContain('sm:grid-cols-3');
	});
});
