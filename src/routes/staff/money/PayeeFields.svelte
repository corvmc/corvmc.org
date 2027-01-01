<script lang="ts">
	import type { RemoteFormField } from '$app/server';
	import { m } from '#lib/paraglide/messages.js';
	import { Field } from '#lib/components/ui/Form/index.js';
	import { expenseCategories, financialCategoryLabels, type ExpenseCategory } from '#lib/config.js';

	/** Who is paid and what for: shared by expenses and monthly bills. */
	let {
		fields,
		value
	}: {
		fields: { paidTo: RemoteFormField<string>; category: RemoteFormField<ExpenseCategory> };
		value?: { paidTo: string; category: ExpenseCategory };
	} = $props();
</script>

<Field
	field={fields.paidTo}
	type="text"
	label={m.staff_money_paid_to_label()}
	value={value?.paidTo ?? ''}
	maxlength={200}
	required
/>
<Field
	field={fields.category}
	type="select"
	label={m.staff_category_label()}
	value={value?.category ?? expenseCategories[0]}
	options={expenseCategories.map((c) => ({ value: c, label: financialCategoryLabels[c] }))}
/>
