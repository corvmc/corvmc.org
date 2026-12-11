<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { formatMonthDayYear } from '#lib/utils/format.js';
	import { creditsToHours, creditOriginLabels } from '#lib/config.js';
	import type { getMemberMembership } from '#lib/remote/membership.remote.js';

	type Hours = Awaited<ReturnType<typeof getMemberMembership>>['hours'];

	let { hours }: { hours: Hours } = $props();

	const hrs = (credits: number) =>
		m.member_membership_hour_sources_hours_text({ hours: creditsToHours(credits) });

	// A member whose hours are all membership hours has nothing to break down.
	const rows = $derived(
		[
			{ key: 'subscription', label: creditOriginLabels.subscription },
			{ key: 'volunteering', label: creditOriginLabels.volunteering },
			{ key: 'gift', label: creditOriginLabels.gift }
		].filter((r) => hours.bySource[r.key as keyof typeof hours.bySource] > 0)
	);
	const showRows = $derived(
		rows.length > 1 || (rows.length === 1 && rows[0].key !== 'subscription')
	);
</script>

{#if showRows}
	<ul class="space-y-1" data-testid="hours-by-source">
		{#each rows as row (row.key)}
			<li class="flex justify-between gap-4" data-source={row.key}>
				<span>{row.label}</span>
				<span class="font-medium">
					{hrs(hours.bySource[row.key as keyof typeof hours.bySource])}
				</span>
			</li>
		{/each}
	</ul>
{/if}

{#if hours.nextExpiry}
	<p class="text-muted" data-testid="hours-next-expiry">
		{m.member_membership_hour_sources_expiry_text({
			hours: creditsToHours(hours.nextExpiry.credits),
			date: formatMonthDayYear(new Date(hours.nextExpiry.at))
		})}
	</p>
{/if}

{#if hours.gifts.length > 0}
	<div class="space-y-1">
		<h4 class="font-medium">{m.member_membership_hour_sources_gifts_title()}</h4>
		<ul class="space-y-1" data-testid="hours-gifts">
			{#each hours.gifts as gift (gift.at + gift.reason)}
				<li>
					<span class="font-medium">{hrs(gift.credits)}</span>
					<span>{gift.reason}</span>
					<span class="text-muted">{formatMonthDayYear(new Date(gift.at))}</span>
				</li>
			{/each}
		</ul>
	</div>
{/if}
