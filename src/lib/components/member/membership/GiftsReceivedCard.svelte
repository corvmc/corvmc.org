<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import InfoCard from '#lib/components/ui/InfoCard.svelte';
	import Badge from '#lib/components/ui/Badge.svelte';
	import EmptyState from '#lib/components/ui/EmptyState.svelte';
	import { formatCents, formatMonthDayYear } from '#lib/utils/format.js';
	import { getMyGiftCredit, listMyGifts } from '#lib/remote/membership-gift.remote.js';

	const gifts = $derived(await listMyGifts());
	const credit = $derived(await getMyGiftCredit());
</script>

<InfoCard title={m.member_membership_gifts_title()} state={gifts.length} testid="gifts-received">
	{#if gifts.length === 0}
		<EmptyState
			title={m.member_membership_gifts_empty_title()}
			description={m.member_membership_gifts_empty_body()}
		/>
	{:else}
		{#if credit && credit.creditCents > 0}
			<p class="mb-3 text-sm" data-testid="gift-credit">
				{#if credit.coversUntil}
					{m.member_membership_gift_credit_until_text({
						amount: formatCents(credit.creditCents),
						date: formatMonthDayYear(new Date(credit.coversUntil))
					})}
					{m.member_membership_gift_credit_card_text()}
				{:else}
					{m.member_membership_gift_credit_text({ amount: formatCents(credit.creditCents) })}
				{/if}
			</p>
		{/if}
		<div class="overflow-x-auto">
			<table class="table">
				<thead>
					<tr>
						<th>{m.member_membership_gifts_gifter_label()}</th>
						<th>{m.member_membership_gifts_amount_label()}</th>
						<th>{m.member_membership_gifts_months_label()}</th>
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
							<td class="tabular-nums">{gift.monthsCovered}</td>
							<td>{gift.paidAt ? formatMonthDayYear(gift.paidAt) : ''}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{/if}
</InfoCard>
