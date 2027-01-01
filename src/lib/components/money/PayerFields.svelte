<script lang="ts">
	import type { RemoteFormField } from '$app/server';
	import { m } from '#lib/paraglide/messages.js';
	import { Field } from '#lib/components/ui/Form/index.js';
	import MemberPicker from '#lib/components/ui/MemberPicker.svelte';
	import { expensePayers, type ExpensePayer } from '#lib/config.js';

	/** Who paid for a cost: CMC, or a person who is owed for it or gave it. */
	let {
		fields,
		value,
		search
	}: {
		fields: {
			paidBy: RemoteFormField<ExpensePayer>;
			paidByUserId: RemoteFormField<string>;
		};
		value?: { paidBy?: ExpensePayer; paidByUserId?: string | null; paidByName?: string | null };
		/** People to pick from, for a viewer who may not list every member. */
		search?: (q: string) => Promise<{ id: string; name: string }[]>;
	} = $props();

	const payerLabels: Record<ExpensePayer, () => string> = {
		cmc: m.staff_money_paid_by_cmc_label,
		owed: m.staff_money_paid_by_owed_label,
		gift: m.staff_money_paid_by_gift_label
	};

	// Seeded from the record, then the person's own choice.
	// svelte-ignore state_referenced_locally
	let paidBy = $state<ExpensePayer>(value?.paidBy ?? 'cmc');
	// svelte-ignore state_referenced_locally
	let payerId = $state(value?.paidByUserId ?? '');
	// svelte-ignore state_referenced_locally
	let payerName = $state(value?.paidByName ?? '');
</script>

<Field
	field={fields.paidBy}
	type="select"
	label={m.staff_money_paid_by_label()}
	bind:value={paidBy}
	options={expensePayers.map((p) => ({ value: p, label: payerLabels[p]() }))}
	description={paidBy === 'gift' ? m.staff_money_paid_by_gift_body() : undefined}
/>
{#if paidBy !== 'cmc'}
	<MemberPicker
		field={fields.paidByUserId}
		bind:value={payerId}
		bind:name={payerName}
		label={m.staff_money_payer_label()}
		{search}
	/>
{/if}
