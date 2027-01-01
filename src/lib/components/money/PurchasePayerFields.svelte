<script lang="ts">
	import type { RemoteFormField } from '$app/server';
	import { m } from '#lib/paraglide/messages.js';
	import { Field } from '#lib/components/ui/Form/index.js';
	import MemberPicker from '#lib/components/ui/MemberPicker.svelte';

	/** Who fronted a purchase, and whether they want it back. Blank means CMC paid. */
	let {
		fields,
		value = $bindable(''),
		name = $bindable(''),
		gift = false
	}: {
		fields: { paidByUserId: RemoteFormField<string>; paidAsGift: RemoteFormField<boolean> };
		value?: string;
		name?: string;
		gift?: boolean;
	} = $props();
</script>

<MemberPicker
	field={fields.paidByUserId}
	bind:value
	bind:name
	label={m.staff_money_purchase_payer_label()}
/>
{#if value}
	<Field
		field={fields.paidAsGift}
		type="checkbox"
		label={m.staff_money_repayment_label()}
		checkboxLabel={m.staff_money_paid_as_gift_checkbox()}
		description={m.staff_money_paid_by_gift_body()}
		value={gift}
	/>
{/if}
