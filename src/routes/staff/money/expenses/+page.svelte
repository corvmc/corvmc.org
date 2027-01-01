<script lang="ts">
	import { goto, refreshAll } from '$app/navigation';
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { m } from '#lib/paraglide/messages.js';
	import Action from '#lib/components/ui/Action.svelte';
	import Badge from '#lib/components/ui/Badge.svelte';
	import EmptyState from '#lib/components/ui/EmptyState.svelte';
	import FilterBar from '#lib/components/ui/FilterBar.svelte';
	import PageContent from '#lib/components/ui/PageContent.svelte';
	import PageHeader from '#lib/components/ui/PageHeader.svelte';
	import Pagination from '#lib/components/ui/Pagination.svelte';
	import Select from '#lib/components/ui/Form/Select.svelte';
	import Table from '#lib/components/ui/Table.svelte';
	import { rowLink } from '#lib/actions/row-link.js';
	import { financialCategoryLabels, spendingCategories } from '#lib/config.js';
	import { getExpensesPage, recordExpense, reimburseShowCost } from '#lib/remote/money.remote.js';
	import { formatCents, formatDateShortYear } from '#lib/utils/format.js';
	import { withQuery } from '#lib/utils/with-query.js';
	import StaffViews from '../../StaffViews.svelte';
	import BillsDue from '../BillsDue.svelte';
	import PayeeFields from '../PayeeFields.svelte';
	import PaymentFields from '../PaymentFields.svelte';
	import { moneyViews } from '../views';

	// Filters live in the URL, so a link to a month or to what is owed can be shared.
	const params = $derived(page.url.searchParams);
	const category = $derived(spendingCategories.find((c) => c === params.get('category')));
	const from = $derived(params.get('from') ?? '');
	const to = $derived(params.get('to') ?? '');
	const owed = $derived(params.get('owed') === '1');
	const pageNo = $derived(Math.max(1, Number.parseInt(params.get('page') ?? '1', 10) || 1));
	const activeCount = $derived([category, from, to, owed].filter(Boolean).length);

	function apply(change: Record<string, string>) {
		const next = {
			category: category ?? '',
			from,
			to,
			owed: owed ? '1' : '',
			page: '',
			...change
		};
		const search = Object.entries(next)
			.filter(([, v]) => v)
			.map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
			.join('&');
		void goto(withQuery(resolve('staff/money/expenses'), search), { replace: true, reset: false });
	}

	const data = $derived(
		await getExpensesPage({
			category,
			from: from || undefined,
			to: to || undefined,
			owed: owed || undefined,
			page: pageNo
		})
	);
	type Row = (typeof data.rows)[number];

	/** Where a line was entered, when the viewer may open it. */
	function hrefFor(row: Row) {
		if (row.subjectType === 'expense') return resolve(`staff/money/expenses/${row.subjectId}`);
		if (row.acquisitionId && data.opens.inventory)
			return resolve(`staff/inventory/acquisitions/${row.acquisitionId}`);
		if (row.workOrderId && data.opens.tasks) return resolve(`staff/tasks/${row.workOrderId}`);
		if (row.eventId && data.opens.events) return resolve(`staff/events/${row.eventId}`);
		return null;
	}
</script>

<PageHeader title={m.staff_money_title()} documentTitle={m.staff_money_expenses_title()}>
	<StaffViews views={moneyViews} active="expenses" />
	{#if data.canRecord}
		<Action
			action={recordExpense}
			data-testid="record-expense"
			label={m.staff_money_record_expense_label()}
			modalTitle={m.staff_money_record_expense_title()}
			submitLabel={m.staff_money_record_expense_label()}
			successToast={m.staff_money_expense_recorded_toast()}
			onsuccess={(result) => {
				const { id } = result as { id: string };
				void goto(resolve(`staff/money/expenses/${id}`));
			}}
		>
			{#snippet form()}
				<PayeeFields fields={recordExpense.fields} />
				<PaymentFields fields={recordExpense.fields} />
			{/snippet}
		</Action>
	{/if}
</PageHeader>

<PageContent>
	{#if data.due.length > 0}
		<BillsDue due={data.due} canRecord={data.canRecord} />
	{/if}

	<FilterBar {activeCount} onclear={() => apply({ category: '', from: '', to: '', owed: '' })}>
		<Select
			size="sm"
			aria-label={m.staff_category_label()}
			value={category ?? ''}
			onchange={(e: Event) => apply({ category: (e.currentTarget as HTMLSelectElement).value })}
		>
			<option value="">{m.staff_money_all_categories_label()}</option>
			{#each spendingCategories as c (c)}
				<option value={c}>{financialCategoryLabels[c]}</option>
			{/each}
		</Select>
		<input
			type="date"
			class="input input-sm"
			aria-label={m.staff_from_date_label()}
			value={from}
			onchange={(e) => apply({ from: e.currentTarget.value })}
		/>
		<input
			type="date"
			class="input input-sm"
			aria-label={m.staff_date_2_label()}
			value={to}
			onchange={(e) => apply({ to: e.currentTarget.value })}
		/>
		<label class="label text-sm">
			<input
				type="checkbox"
				class="checkbox checkbox-sm"
				checked={owed}
				onchange={(e) => apply({ owed: e.currentTarget.checked ? '1' : '' })}
			/>
			{m.staff_awaiting_reimbursement_label()}
		</label>
	</FilterBar>

	{#if data.rows.length === 0}
		<EmptyState title={m.staff_money_no_expenses_title()} />
	{:else}
		<p class="text-subtle text-sm">
			{m.staff_money_expenses_total_text({
				count: data.pagination.total,
				total: formatCents(data.totalCents)
			})}
		</p>
		<Table>
			{#snippet head()}
				<th>{m.staff_money_paid_to_label()}</th>
				<th class="whitespace-nowrap">{m.staff_date_label()}</th>
				<th class="cell-num">{m.staff_amount_label()}</th>
				<th class="col-support">{m.staff_money_paid_by_label()}</th>
				<th class="w-px"><span class="sr-only">{m.staff_actions_label()}</span></th>
			{/snippet}
			{#each data.rows as row (`${row.subjectType}:${row.subjectId}:${row.category}`)}
				{@const href = hrefFor(row)}
				<tr class="hover" class:cursor-pointer={href} use:rowLink={href ?? (() => {})}>
					<td class="cell-primary">
						{#if href}<a class="font-medium" {href}>{row.paidTo}</a>{:else}{row.paidTo}{/if}
						<div class="text-subtle text-xs">{financialCategoryLabels[row.category]}</div>
					</td>
					<td class="whitespace-nowrap">{formatDateShortYear(row.paidAt)}</td>
					<td class="cell-num">{formatCents(row.amountCents)}</td>
					<td class="col-support">
						{#if row.owed}
							<Badge variant="warning" size="sm">
								{row.payerName
									? m.staff_money_owed_to_label({ name: row.payerName })
									: m.staff_money_owed_label()}
							</Badge>
						{:else if row.gift}
							<Badge variant="info" size="sm">
								{row.payerName
									? m.staff_money_gift_from_label({ name: row.payerName })
									: m.staff_money_gift_label()}
							</Badge>
						{/if}
					</td>
					<td class="w-px">
						{#if data.canRecord && row.owed && row.subjectType === 'production_expense'}
							{@const repay = reimburseShowCost.for(row.subjectId)}
							<Action
								action={repay}
								label={m.actions_mark_reimbursed_label()}
								modalTitle={m.actions_mark_reimbursed_modal_title()}
								confirm={m.staff_money_reimburse_body({
									name: row.payerName ?? m.staff_money_payer_unknown_text(),
									amount: formatCents(row.amountCents)
								})}
								successToast={m.actions_mark_reimbursed_success_toast()}
								variant="ghost"
								size="xs"
								onsuccess={() => refreshAll()}
							>
								{#snippet form()}
									<input {...repay.fields.id.as('hidden', row.subjectId)} />
								{/snippet}
							</Action>
						{/if}
					</td>
				</tr>
			{/each}
		</Table>
		<Pagination {...data.pagination} onpage={(n) => apply({ page: String(n) })} />
	{/if}
</PageContent>
