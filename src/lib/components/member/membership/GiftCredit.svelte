<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { formatCents, formatMonthDayYear } from '#lib/utils/format.js';
	import { getMyGiftCredit } from '#lib/remote/membership-gift.remote.js';

	const credit = $derived(await getMyGiftCredit());
</script>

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
