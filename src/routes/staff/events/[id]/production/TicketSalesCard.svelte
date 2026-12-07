<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import InfoCard from '#lib/components/ui/InfoCard.svelte';
	import { formatCents } from '#lib/utils/format.js';
	import { eventTabHref } from '../tabs.js';

	/**
	 * Read-only sales for a ticketed show: sold against capacity and gross. The
	 * ticket list and comps stay on the Listing tab. Gross is ticket revenue plus
	 * contributions; processing surcharges are not the show's money.
	 */
	let {
		eventId,
		capacity,
		sold,
		money
	}: {
		eventId: string;
		capacity: number | null;
		sold: number;
		money: { ticketsCents: number; contributionsCents: number } | null;
	} = $props();

	const state = $derived(
		capacity === null
			? m.staff_events_id_production_ticket_sales_sold_state_text({ sold })
			: m.staff_events_id_production_ticket_sales_sold_of_state_text({ sold, capacity })
	);
</script>

<InfoCard title={m.staff_events_id_production_ticket_sales_title()} {state}>
	{#snippet action()}
		<a class="link text-sm" href={eventTabHref(eventId, 'listing')}>
			{m.staff_events_id_production_ticket_sales_list_text()}
		</a>
	{/snippet}
	<p class="text-muted">{m.staff_events_id_production_ticket_sales_gross_text()}</p>
	<p class="text-lg font-medium" data-testid="ticket-gross">
		{formatCents(money ? money.ticketsCents + money.contributionsCents : 0)}
	</p>
</InfoCard>
