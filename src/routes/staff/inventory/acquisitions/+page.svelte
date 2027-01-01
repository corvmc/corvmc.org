<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import PageHeader from '#lib/components/ui/PageHeader.svelte';
	import PageContent from '#lib/components/ui/PageContent.svelte';
	import Table from '#lib/components/ui/Table.svelte';
	import EmptyState from '#lib/components/ui/EmptyState.svelte';
	import Pagination from '#lib/components/ui/Pagination.svelte';
	import Badge from '#lib/components/ui/Badge.svelte';
	import { Field } from '#lib/components/ui/Form/index.js';
	import Button from '#lib/components/ui/Button.svelte';
	import { getAcquisitions } from '#lib/remote/inventory.remote.js';
	import StaffViews from '../../StaffViews.svelte';
	import { gearViews } from '../views';
	import Form8282List from './Form8282List.svelte';
	import { acquisitionKinds, acquisitionKindLabels } from '#lib/config.js';
	import { formatCents, formatDateShort } from '#lib/utils/format.js';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { withQuery } from '#lib/utils/with-query.js';

	/**
	 * Everything the collective has taken in, and what it cost.
	 *
	 * Receiving has written these rows since Phase 1; nothing has ever read them
	 * back. That gap is why the disclosure columns sat empty in production — a
	 * Form 8283 is signed weeks after a gift arrives, and there was no acquisition
	 * to return to.
	 *
	 * Filters live in the URL rather than in a shallow `goto`, which updates neither
	 * `page.url` nor the router. `show=form-8282` swaps the list for the donated
	 * units owing a Form 8282, which were the Compliance tab.
	 */
	let show = $state(page.url.searchParams.get('show') ?? '');
	let kind = $state(page.url.searchParams.get('kind') ?? '');
	let from = $state(page.url.searchParams.get('from') ?? '');
	let to = $state(page.url.searchParams.get('to') ?? '');
	let owed = $state(page.url.searchParams.get('owed') === '1');
	let pageNo = $state(Number(page.url.searchParams.get('page') ?? '1'));

	const data = $derived(
		await getAcquisitions({
			kind: (kind || undefined) as (typeof acquisitionKinds)[number] | undefined,
			from: from || undefined,
			to: to || undefined,
			awaitingReimbursement: owed || undefined,
			page: pageNo
		})
	);

	function apply(toPage = 1) {
		pageNo = toPage;
		// Assembled by hand for the same reason as the spend report: the lint rule
		// bans a mutable `URLSearchParams` in a component, and `resolve()` takes a
		// literal route id and nothing else.
		const parts: string[] = [];
		if (show) parts.push(`show=${encodeURIComponent(show)}`);
		if (kind) parts.push(`kind=${encodeURIComponent(kind)}`);
		if (from) parts.push(`from=${encodeURIComponent(from)}`);
		if (to) parts.push(`to=${encodeURIComponent(to)}`);
		if (owed) parts.push('owed=1');
		if (pageNo > 1) parts.push(`page=${pageNo}`);
		const qs = parts.length > 0 ? `?${parts.join('&')}` : '';
		goto(withQuery(resolve('staff/inventory/acquisitions'), qs), {
			replace: true,
			reset: false
		});
	}
</script>

<PageHeader title={m.staff_gear_title()} documentTitle={m.staff_acquisitions_title()}>
	<StaffViews views={gearViews} active="acquisitions" />
</PageHeader>

<PageContent>
	<div class="mb-4 flex flex-wrap items-end gap-3">
		<Field
			name="show"
			type="select"
			label={m.staff_show_label()}
			bind:value={show}
			onchange={(e: Event) => {
				show = (e.currentTarget as HTMLSelectElement).value;
				apply();
			}}
			options={[
				{ value: '', label: m.staff_all_label() },
				{ value: 'form-8282', label: m.staff_acquisitions_form_8282_due_label() }
			]}
		/>
		{#if show !== 'form-8282'}
			<Field
				name="kind"
				type="select"
				label={m.staff_kind_label()}
				bind:value={kind}
				options={[
					{ value: '', label: m.staff_all_label() },
					...acquisitionKinds.map((k) => ({ value: k, label: acquisitionKindLabels[k] }))
				]}
			/>
			<Field name="from" type="date" label={m.staff_from_label()} bind:value={from} />
			<Field name="to" type="date" label={m.staff_text_label()} bind:value={to} />
			<Field
				name="owed"
				type="checkbox"
				label={m.staff_awaiting_reimbursement_label()}
				bind:value={owed}
				checkboxLabel={m.staff_inventory_acquisitions_checkbox_label_checkbox()}
			/>
			<Button variant="default" size="sm" onclick={() => apply()}>{m.staff_apply_label()}</Button>
		{/if}
	</div>

	{#if show === 'form-8282'}
		<Form8282List />
	{:else}
		{#if data.owedCount > 0 && !owed}
			<p class="mb-4 text-subtle">
				{data.owedCount === 1
					? m.staff_inventory_acquisitions_one_acquisition_awaiting_reimbu_text()
					: m.staff_inventory_acquisitions_acquisitions_awaiting_reimburse_text({
							owedCount: data.owedCount
						})}
			</p>
		{/if}

		{#if data.rows.length === 0}
			<EmptyState
				title={m.staff_inventory_acquisitions_nothing_recorded_title()}
				description={owed
					? m.staff_inventory_acquisitions_nobody_currently_owed_anything_body()
					: m.staff_inventory_acquisitions_receiving_stock_against_item_wh_body()}
			/>
		{:else}
			<Table>
				{#snippet head()}
					<th class="whitespace-nowrap">{m.staff_date_label()}</th>
					<th>{m.staff_source_label()}</th>
					<th class="col-support">{m.staff_kind_label()}</th>
					<th class="col-extra">{m.staff_reference_label()}</th>
					<th class="col-support cell-num">{m.staff_inventory_acquisitions_lines_label()}</th>
					<th class="cell-num">{m.staff_value_label()}</th>
					<th>{m.staff_inventory_acquisitions_reimbursement_label()}</th>
				{/snippet}
				{#each data.rows as row (row.id)}
					<tr class="hover">
						<td class="whitespace-nowrap">
							<a class="font-medium" href={resolve(`staff/inventory/acquisitions/${row.id}`)}>
								{formatDateShort(row.occurredAt)}
							</a>
						</td>
						<td class="cell-primary">
							{row.donorName ?? '—'}
							{#if row.kind === 'donation' && row.acknowledgedAt}
								<Badge variant="outline" size="xs">
									{m.staff_inventory_acquisitions_8283_signed_label()}
								</Badge>
							{/if}
						</td>
						<td class="col-support">{acquisitionKindLabels[row.kind]}</td>
						<td class="col-extra">{row.reference ?? '—'}</td>
						<td class="col-support cell-num">{row.lineCount}</td>
						<td class="cell-num">{formatCents(row.totalCents)}</td>
						<td>
							{#if row.awaitingReimbursement}
								<Badge variant="warning" size="sm">
									{m.staff_inventory_acquisitions_owed_label({
										paidByName: row.paidByName ?? ''
									})}
								</Badge>
							{:else if row.paidAsGift}
								<Badge variant="info" size="sm">
									{m.staff_money_gift_from_label({ name: row.paidByName ?? '' })}
								</Badge>
							{:else if row.reimbursedAt}
								<span class="text-subtle">
									{m.staff_inventory_acquisitions_repaid_text({
										formatDateShort: formatDateShort(row.reimbursedAt)
									})}
								</span>
							{:else}
								<span class="text-subtle">—</span>
							{/if}
						</td>
					</tr>
				{/each}
			</Table>
			<Pagination {...data.pagination} onpage={(n) => apply(n)} />
		{/if}
	{/if}
</PageContent>
