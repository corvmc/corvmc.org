<script lang="ts">
	import { goto, refreshAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { IconFileText, IconUpload } from '@tabler/icons-svelte';
	import { toast } from 'svelte-sonner';
	import { m } from '#lib/paraglide/messages.js';
	import Action from '#lib/components/ui/Action.svelte';
	import Badge from '#lib/components/ui/Badge.svelte';
	import DefinitionList from '#lib/components/ui/DefinitionList/DefinitionList.svelte';
	import EmptyState from '#lib/components/ui/EmptyState.svelte';
	import Fact from '#lib/components/ui/DefinitionList/Fact.svelte';
	import { FileUpload } from '#lib/components/ui/Form/index.js';
	import InfoCard from '#lib/components/ui/InfoCard.svelte';
	import PageContent from '#lib/components/ui/PageContent.svelte';
	import PageHeader from '#lib/components/ui/PageHeader.svelte';
	import { financialCategoryLabels } from '#lib/config.js';
	import {
		getExpenseDetail,
		reimburseExpense,
		removeExpense,
		updateExpense
	} from '#lib/remote/money.remote.js';
	import { routeParams } from '#lib/route-params.svelte.js';
	import {
		clubInstant,
		formatCents,
		formatDateShortYear,
		formatMonthYear,
		toLocalDate
	} from '#lib/utils/format.js';
	import PayeeFields from '../../PayeeFields.svelte';
	import PaymentFields from '../../PaymentFields.svelte';

	const params = routeParams('id');
	const id = $derived(params.id);
	const data = $derived(await getExpenseDetail(id));
	const owed = $derived(data.paidBy === 'owed' && !data.reimbursedAt);
	const payer = $derived(data.paidByName ?? m.staff_money_payer_unknown_text());

	async function uploadReceipt(file: File) {
		const body = new FormData();
		body.append('file', file);
		body.append('slot', 'receipt');
		body.append('attachableType', 'expense');
		body.append('attachableId', id);

		const res = await fetch('/api/inventory/media', { method: 'POST', body });
		if (!res.ok) {
			const detail = (await res.json().catch(() => null)) as { message?: string } | null;
			throw new Error(detail?.message ?? 'Upload failed');
		}
		await getExpenseDetail(id).refresh();
		toast.success(m.staff_inventory_acquisitions_id_toast());
	}
</script>

<PageHeader width="3xl" title={data.paidTo} subtitle={m.staff_money_expense_body()}>
	{#if data.canRecord}
		{#if owed}
			<Action
				action={reimburseExpense}
				label={m.actions_mark_reimbursed_label()}
				modalTitle={m.actions_mark_reimbursed_modal_title()}
				confirm={m.staff_money_reimburse_body({
					name: payer,
					amount: formatCents(data.amountCents)
				})}
				successToast={m.actions_mark_reimbursed_success_toast()}
				onsuccess={() => refreshAll()}
			>
				{#snippet form()}
					<input {...reimburseExpense.fields.id.as('hidden', id)} />
				{/snippet}
			</Action>
		{/if}
		<Action
			action={updateExpense}
			data-testid="edit-expense"
			label={m.staff_edit_label()}
			modalTitle={m.staff_money_edit_expense_title()}
			submitLabel={m.staff_save_label()}
			successToast={m.staff_money_expense_updated_toast()}
			variant="default"
			onsuccess={() => refreshAll()}
		>
			{#snippet form()}
				<input {...updateExpense.fields.id.as('hidden', id)} />
				<PayeeFields fields={updateExpense.fields} value={data} />
				<PaymentFields
					fields={updateExpense.fields}
					value={{ ...data, paidOn: toLocalDate(data.paidAt) }}
					amountHint={data.billId ? m.staff_money_zero_amount_body() : undefined}
				/>
			{/snippet}
		</Action>
		<Action
			action={removeExpense}
			label={m.staff_remove_label()}
			modalTitle={m.staff_money_remove_expense_title()}
			confirm={m.staff_money_remove_expense_body({
				name: data.paidTo,
				amount: formatCents(data.amountCents)
			})}
			submitLabel={m.staff_remove_label()}
			submitVariant="error"
			successToast={m.staff_money_expense_removed_toast()}
			variant="ghost"
			onsuccess={() => void goto(resolve('staff/money/expenses'))}
		>
			{#snippet form()}
				<input {...removeExpense.fields.id.as('hidden', id)} />
			{/snippet}
		</Action>
	{/if}
</PageHeader>

<PageContent width="3xl">
	<div class="grid gap-6 lg:grid-cols-2">
		<InfoCard title={m.staff_details_title()}>
			<DefinitionList>
				<Fact label={m.staff_amount_label()}>{formatCents(data.amountCents)}</Fact>
				<Fact label={m.staff_money_paid_on_label()}>{formatDateShortYear(data.paidAt)}</Fact>
				<Fact label={m.staff_category_label()}>{financialCategoryLabels[data.category]}</Fact>
				<Fact label={m.staff_money_paid_by_label()}>
					{#if data.paidBy === 'cmc'}
						{m.staff_money_paid_by_cmc_text()}
					{:else if data.paidBy === 'gift'}
						{payer}
						<Badge variant="info" size="sm">{m.staff_money_gift_label()}</Badge>
					{:else if data.reimbursedAt}
						{payer}
						<span class="text-subtle">
							{m.staff_money_reimbursed_text({ date: formatDateShortYear(data.reimbursedAt) })}
						</span>
					{:else}
						{payer}
						<Badge variant="warning" size="sm">{m.staff_awaiting_reimbursement_label()}</Badge>
					{/if}
				</Fact>
				{#if data.billMonth}
					<Fact label={m.staff_money_bill_month_label()}>
						{formatMonthYear(clubInstant(`${data.billMonth}-01`, '12:00'))}
					</Fact>
				{/if}
				{#if data.notes}
					<Fact label={m.staff_notes_label()}>{data.notes}</Fact>
				{/if}
				{#if data.recordedByName}
					<Fact label={m.staff_money_recorded_by_label()}>{data.recordedByName}</Fact>
				{/if}
			</DefinitionList>
		</InfoCard>

		<InfoCard title={m.staff_inventory_acquisitions_id_receipts_title()}>
			{#if data.receipts.length === 0}
				<EmptyState description={m.staff_money_no_receipts_body()} />
			{:else}
				<ul class="space-y-2">
					{#each data.receipts as receipt (receipt.attachmentId)}
						<li class="flex items-center gap-2">
							<IconFileText size={18} class="shrink-0 opacity-60" />
							<a class="grow link" href={receipt.url} target="_blank" rel="noopener external">
								{receipt.filename ?? m.staff_inventory_acquisitions_id_receipt_text()}
							</a>
						</li>
					{/each}
				</ul>
			{/if}
			{#if data.canRecord}
				<div class="mt-4">
					<FileUpload
						upload={uploadReceipt}
						accept=".pdf,image/*"
						showPreview={false}
						variant="ghost"
					>
						<IconUpload size={16} />
						{m.staff_inventory_acquisitions_id_attach_receipt_text()}
					</FileUpload>
				</div>
			{/if}
		</InfoCard>
	</div>
</PageContent>
