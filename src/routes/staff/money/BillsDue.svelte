<script lang="ts">
	import { refreshAll } from '$app/navigation';
	import { m } from '#lib/paraglide/messages.js';
	import Action from '#lib/components/ui/Action.svelte';
	import InfoCard from '#lib/components/ui/InfoCard.svelte';
	import Table from '#lib/components/ui/Table.svelte';
	import { recordBillMonth } from '#lib/remote/money.remote.js';
	import { financialCategoryLabels, type ExpenseCategory } from '#lib/config.js';
	import { clubInstant, formatCents, formatDateShortYear, toLocalDate } from '#lib/utils/format.js';
	import PaymentFields from './PaymentFields.svelte';

	let {
		due,
		canRecord
	}: {
		due: {
			billId: string;
			month: string;
			dueOn: string;
			paidTo: string;
			category: ExpenseCategory;
			amountCents: number | null;
		}[];
		canRecord: boolean;
	} = $props();

	const today = toLocalDate(new Date());
</script>

<InfoCard title={m.staff_money_bills_due_title()} state={due.length} testid="bills-due">
	<Table>
		{#snippet head()}
			<th>{m.staff_money_bill_label()}</th>
			<th class="whitespace-nowrap">{m.staff_money_due_label()}</th>
			<th class="cell-num">{m.staff_amount_label()}</th>
			<th class="w-px"><span class="sr-only">{m.staff_money_record_bill_label()}</span></th>
		{/snippet}
		{#each due as d (`${d.billId}:${d.month}`)}
			{@const action = recordBillMonth.for(`${d.billId}:${d.month}`)}
			<tr>
				<td class="cell-primary">
					{d.paidTo}
					<div class="text-subtle text-xs">{financialCategoryLabels[d.category]}</div>
				</td>
				<td class="whitespace-nowrap">{formatDateShortYear(clubInstant(d.dueOn, '12:00'))}</td>
				<td class="cell-num">
					{d.amountCents === null ? m.staff_money_varies_label() : formatCents(d.amountCents)}
				</td>
				<td class="w-px">
					{#if canRecord}
						<Action
							{action}
							label={m.staff_money_record_bill_label()}
							modalTitle={m.staff_money_record_bill_title({ name: d.paidTo })}
							submitLabel={m.staff_money_record_bill_label()}
							successToast={m.staff_money_record_bill_toast()}
							size="sm"
							onsuccess={() => refreshAll()}
						>
							{#snippet form()}
								<input {...action.fields.billId.as('hidden', d.billId)} />
								<input {...action.fields.month.as('hidden', d.month)} />
								<PaymentFields
									fields={action.fields}
									value={{
										amountCents: d.amountCents,
										paidOn: d.dueOn < today ? d.dueOn : today
									}}
									amountHint={m.staff_money_zero_amount_body()}
								/>
							{/snippet}
						</Action>
					{/if}
				</td>
			</tr>
		{/each}
	</Table>
</InfoCard>
