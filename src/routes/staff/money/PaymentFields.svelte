<script lang="ts">
	import type { RemoteFormField } from '$app/server';
	import { m } from '#lib/paraglide/messages.js';
	import { Field, MoneyField } from '#lib/components/ui/Form/index.js';
	import PayerFields from '#lib/components/money/PayerFields.svelte';
	import type { ExpensePayer } from '#lib/config.js';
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
<PayerFields {fields} {value} />
<Field
	field={fields.notes}
	type="textarea"
	label={m.staff_notes_label()}
	value={value?.notes ?? ''}
/>
