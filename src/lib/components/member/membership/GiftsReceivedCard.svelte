<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import InfoCard from '#lib/components/ui/InfoCard.svelte';
	import Badge from '#lib/components/ui/Badge.svelte';
	import EmptyState from '#lib/components/ui/EmptyState.svelte';
	import { formatCents, formatMonthDayYear } from '#lib/utils/format.js';
	import GiftCredit from './GiftCredit.svelte';
	import { listMyGifts } from '#lib/remote/membership-gift.remote.js';

	const gifts = $derived(await listMyGifts());
</script>

<InfoCard title={m.member_membership_gifts_title()} state={gifts.length} testid="gifts-received">
	{#if gifts.length === 0}
		<EmptyState
			title={m.member_membership_gifts_empty_title()}
			description={m.member_membership_gifts_empty_body()}
		/>
	{:else}
		<!-- Its own boundary: a Stripe read must not hold the gifts back. -->
		<svelte:boundary pending={null}>
			<GiftCredit />
			{#snippet failed()}{/snippet}
		</svelte:boundary>
		<div class="overflow-x-auto">
			<table class="table">
				<thead>
					<tr>
						<th>{m.member_membership_gifts_gifter_label()}</th>
						<th>{m.member_membership_gifts_amount_label()}</th>
						<th>{m.member_membership_gifts_covers_label()}</th>
						<th>{m.member_membership_gifts_date_label()}</th>
					</tr>
				</thead>
				<tbody>
					{#each gifts as gift (gift.id)}
						<tr data-testid="gift-row">
							<td>
								{gift.gifterName}
								{#if gift.refunded}
									<Badge variant="warning">{m.member_membership_gifts_refunded_label()}</Badge>
								{/if}
							</td>
							<td class="tabular-nums">{formatCents(gift.amountCents)}</td>
							<td class="tabular-nums">
								{#if gift.kind === 'hours'}
									{m.member_membership_gifts_hours_text({ count: gift.hours ?? 0 })}
								{:else}
									{m.member_membership_gifts_months_text({ count: gift.monthsCovered })}
								{/if}
							</td>
							<td>{gift.paidAt ? formatMonthDayYear(gift.paidAt) : ''}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{/if}
</InfoCard>
