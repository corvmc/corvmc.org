<script lang="ts">
	import type { RemoteFormField } from '$app/server';
	import { m } from '#lib/paraglide/messages.js';
	import { Field, MoneyField } from '#lib/components/ui/Form/index.js';
	import MemberPicker from '#lib/components/ui/MemberPicker.svelte';
	import { expensePayers, type ExpensePayer } from '#lib/config.js';
	import { toLocalDate } from '#lib/utils/format.js';

	/** Amount, date and who paid: what an expense and a bill's month both ask for. */
	let {
		fields,
		value,
		amountHint
	}: {
		fields: {
			amountCents: RemoteFormField<number>;
			paidAt: RemoteFormField<string>;
			paidBy: RemoteFormField<ExpensePayer>;
			paidByUserId: RemoteFormField<string>;
			notes: RemoteFormField<string>;
		};
		value?: {
			amountCents?: number | null;
			/** `YYYY-MM-DD` */
			paidOn?: string;
			paidBy?: ExpensePayer;
			paidByUserId?: string | null;
			paidByName?: string | null;
			notes?: string | null;
		};
		amountHint?: string;
	} = $props();

	const today = toLocalDate(new Date());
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

<div class="grid grid-cols-2 gap-3">
	<MoneyField
		field={fields.amountCents}
		label={m.staff_amount_label()}
		value={value?.amountCents}
		description={amountHint}
		required
	/>
	<Field
		field={fields.paidAt}
		type="date"
		label={m.staff_money_paid_on_label()}
		value={value?.paidOn ?? today}
		max={today}
		required
	/>
</div>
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
	/>
{/if}
<Field
	field={fields.notes}
	type="textarea"
	label={m.staff_notes_label()}
	value={value?.notes ?? ''}
/>
