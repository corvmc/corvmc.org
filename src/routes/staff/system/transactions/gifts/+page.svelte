<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import PageHeader from '#lib/components/ui/PageHeader.svelte';
	import PageContent from '#lib/components/ui/PageContent.svelte';
	import DataList from '#lib/components/ui/DataList.svelte';
	import Table from '#lib/components/ui/Table.svelte';
	import Badge from '#lib/components/ui/Badge.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import { RefundGiftAction } from '#lib/components/actions/index.js';
	import { getStaffGifts } from '#lib/remote/membership-gift.remote.js';
	import StaffViews from '../../../StaffViews.svelte';
	import { transactionViews } from '../views';
	import { formatCents, formatDateTimeShort } from '#lib/utils/format.js';
	import { creditsToHours } from '#lib/config.js';

	let page = $state(1);
	let result = $derived(getStaffGifts({ page }));
</script>

<PageHeader title={m.staff_transactions_title()}>
	<StaffViews views={transactionViews} active="gifts" />
</PageHeader>
<PageContent>
	<DataList {result} empty={m.staff_gifts_empty_body()} onpage={(p) => (page = p)}>
		{#snippet children(gifts)}
			<Table>
				{#snippet head()}
					<th class="w-px"><span class="sr-only">{m.staff_status_label()}</span></th>
					<th>{m.staff_gifts_gifter_label()}</th>
					<th>{m.staff_gifts_recipient_label()}</th>
					<th class="cell-num">{m.staff_amount_label()}</th>
					<th class="col-support cell-num">{m.staff_gifts_covers_label()}</th>
					<th class="col-support cell-num">{m.staff_gifts_balance_left_label()}</th>
					<th class="col-support whitespace-nowrap">{m.staff_paid_label()}</th>
					<th class="w-px"><span class="sr-only">{m.staff_gifts_label()}</span></th>
				{/snippet}

				{#each gifts as g (g.id)}
					<tr class="hover" data-testid="gift-row">
						<td class="w-px">
							{#if g.status === 'refunded'}
								<Badge variant="warning">{m.staff_refunded_label()}</Badge>
							{:else if g.status === 'held'}
								<Badge variant="info">{m.staff_gifts_held_label()}</Badge>
							{:else}
								<Badge variant="success">{m.staff_paid_label()}</Badge>
							{/if}
						</td>
						<td class="cell-primary">
							{g.gifterName}
							<div class="text-xs text-base-content/60">{g.gifterEmail}</div>
						</td>
						<td>
							{#if g.recipientUserId}
								<Button href="/staff/members/{g.recipientUserId}" variant="link" size="xs">
									{g.recipientName}
								</Button>
							{:else}
								{g.recipientEmail}
								<div class="text-xs text-base-content/60">{m.staff_gifts_unclaimed_text()}</div>
							{/if}
						</td>
						<td class="cell-num font-medium">{formatCents(g.amountCents)}</td>
						<td class="col-support cell-num">
							{#if g.kind === 'hours'}
								{m.staff_gifts_hours_text({ count: g.hours ?? 0 })}
							{:else}
								{m.staff_gifts_months_text({ count: g.monthsCovered })}
							{/if}
						</td>
						<td class="col-support cell-num">
							{#if g.hoursLeft != null}
								{m.staff_gifts_hours_text({ count: creditsToHours(g.hoursLeft) })}
							{:else if g.balanceLeftCents != null}
								{formatCents(g.balanceLeftCents)}
							{/if}
						</td>
						<td class="col-support whitespace-nowrap">
							{g.paidAt ? formatDateTimeShort(new Date(g.paidAt)) : ''}
						</td>
						<td class="w-px">
							{#if (await result).canRefund && (g.status === 'paid' || g.status === 'held')}
								{#if g.refundable}
									<RefundGiftAction
										gift={{
											...g,
											held: g.status === 'held',
											recipientName: g.recipientName ?? g.recipientEmail
										}}
									/>
								{:else}
									<Button
										variant="ghost"
										size="sm"
										disabled
										title={m.staff_gifts_refund_blocked_title()}
									>
										{m.actions_refund_gift_refund_label()}
									</Button>
								{/if}
							{/if}
						</td>
					</tr>
				{/each}
			</Table>
		{/snippet}
	</DataList>
</PageContent>
