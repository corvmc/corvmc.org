<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import Action from '../ui/Action.svelte';
	import type { ButtonSize, ButtonVariant } from '../ui/Button.svelte';
	import { formatCents } from '#lib/utils/format.js';
	import { refreshAll } from '$app/navigation';
	import { refundGiftForm } from '#lib/remote/membership-gift.remote.js';

	let {
		gift,
		variant = 'ghost',
		size = 'sm',
		outline = false,
		class: className = '',
		onsuccess
	}: {
		gift: { id: string; gifterName: string; recipientName: string; amountCents: number };
		variant?: ButtonVariant;
		size?: ButtonSize;
		outline?: boolean;
		class?: string;
		onsuccess?: () => void;
	} = $props();

	const action = $derived(refundGiftForm.for(gift.id));
</script>

<Action
	{action}
	label={m.actions_refund_gift_refund_label()}
	modalTitle={m.actions_refund_gift_modal_title()}
	submitLabel={m.actions_refund_gift_refund_label()}
	submitVariant="error"
	successToast={m.actions_refund_gift_toast()}
	{variant}
	{size}
	{outline}
	class={className}
	onsuccess={onsuccess ?? (() => refreshAll())}
>
	{#snippet form()}
		<input {...action.fields.giftId.as('hidden', gift.id)} />
		<p>
			{m.actions_refund_gift_text({
				amount: formatCents(gift.amountCents),
				gifter: gift.gifterName,
				recipient: gift.recipientName
			})}
		</p>
	{/snippet}
</Action>
