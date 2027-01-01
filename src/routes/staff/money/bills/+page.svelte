<script lang="ts">
	import { refreshAll } from '$app/navigation';
	import { m } from '#lib/paraglide/messages.js';
	import Action from '#lib/components/ui/Action.svelte';
	import Badge from '#lib/components/ui/Badge.svelte';
	import EmptyState from '#lib/components/ui/EmptyState.svelte';
	import { Field, MoneyField } from '#lib/components/ui/Form/index.js';
	import PageContent from '#lib/components/ui/PageContent.svelte';
	import PageHeader from '#lib/components/ui/PageHeader.svelte';
	import Table from '#lib/components/ui/Table.svelte';
	import { financialCategoryLabels } from '#lib/config.js';
	import { addBill, endBill, getBillsPage, updateBill } from '#lib/remote/money.remote.js';
	import { formatCents } from '#lib/utils/format.js';
	import StaffViews from '../../StaffViews.svelte';
	import PayeeFields from '../PayeeFields.svelte';
	import { moneyViews } from '../views';

	const data = $derived(await getBillsPage());
</script>

<PageHeader title={m.staff_money_title()} documentTitle={m.staff_money_bills_title()}>
	<StaffViews views={moneyViews} active="bills" />
	{#if data.canRecord}
		<Action
			action={addBill}
			data-testid="add-bill"
			label={m.staff_money_add_bill_label()}
			modalTitle={m.staff_money_add_bill_title()}
			submitLabel={m.staff_money_add_bill_label()}
			successToast={m.staff_money_bill_added_toast()}
			onsuccess={() => refreshAll()}
		>
			{#snippet form()}
				<PayeeFields fields={addBill.fields} />
				<MoneyField
					field={addBill.fields.amountCents}
					label={m.staff_amount_label()}
					description={m.staff_money_bill_amount_body()}
				/>
				<Field
					field={addBill.fields.firstDueOn}
					type="date"
					label={m.staff_money_first_due_label()}
					required
				/>
			{/snippet}
		</Action>
	{/if}
</PageHeader>

<PageContent>
	{#if data.bills.length === 0}
		<EmptyState
			title={m.staff_money_no_bills_title()}
			description={m.staff_money_no_bills_body()}
		/>
	{:else}
		<Table>
			{#snippet head()}
				<th>{m.staff_money_bill_label()}</th>
				<th class="cell-num">{m.staff_money_due_day_label()}</th>
				<th class="cell-num">{m.staff_money_monthly_label()}</th>
				<th class="w-px"><span class="sr-only">{m.staff_edit_label()}</span></th>
			{/snippet}
			{#each data.bills as b (b.id)}
				{@const edit = updateBill.for(b.id)}
				{@const end = endBill.for(b.id)}
				<tr class="hover">
					<td class="cell-primary">
						{b.paidTo}
						{#if b.endedAt}<Badge size="sm">{m.staff_money_ended_label()}</Badge>{/if}
						<div class="text-subtle text-xs">{financialCategoryLabels[b.category]}</div>
					</td>
					<td class="cell-num">{b.dueDay}</td>
					<td class="cell-num">
						{b.amountCents === null ? m.staff_money_varies_text() : formatCents(b.amountCents)}
					</td>
					<td class="w-px">
						{#if data.canRecord && !b.endedAt}
							<div class="flex w-max justify-end gap-1">
								<Action
									action={edit}
									label={m.staff_edit_label()}
									modalTitle={m.staff_money_edit_bill_title()}
									submitLabel={m.staff_save_label()}
									successToast={m.staff_money_bill_updated_toast()}
									variant="ghost"
									size="sm"
									onsuccess={() => refreshAll()}
								>
									{#snippet form()}
										<input {...edit.fields.id.as('hidden', b.id)} />
										<PayeeFields fields={edit.fields} value={b} />
										<MoneyField
											field={edit.fields.amountCents}
											label={m.staff_amount_label()}
											value={b.amountCents}
											description={m.staff_money_bill_amount_body()}
										/>
										<Field
											field={edit.fields.dueDay}
											type="number"
											label={m.staff_money_due_day_label()}
											description={m.staff_money_due_day_body()}
											value={b.dueDay}
											min={1}
											max={31}
											required
										/>
									{/snippet}
								</Action>
								<Action
									action={end}
									label={m.staff_money_end_bill_label()}
									modalTitle={m.staff_money_end_bill_title()}
									confirm={m.staff_money_end_bill_body({ name: b.paidTo })}
									submitLabel={m.staff_money_end_bill_label()}
									submitVariant="error"
									successToast={m.staff_money_bill_ended_toast()}
									variant="ghost"
									size="sm"
									onsuccess={() => refreshAll()}
								>
									{#snippet form()}
										<input {...end.fields.id.as('hidden', b.id)} />
									{/snippet}
								</Action>
							</div>
						{/if}
					</td>
				</tr>
			{/each}
		</Table>
	{/if}
</PageContent>
