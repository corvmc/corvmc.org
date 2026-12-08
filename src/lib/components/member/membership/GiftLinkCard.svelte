<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { page } from '$app/state';
	import { toast } from 'svelte-sonner';
	import InfoCard from '#lib/components/ui/InfoCard.svelte';
	import Action from '#lib/components/ui/Action.svelte';
	import ShareButton from '#lib/components/ui/ShareButton.svelte';
	import Form from '#lib/components/ui/Form/Form.svelte';
	import MoneyField from '#lib/components/ui/Form/MoneyField.svelte';
	import SubmitButton from '#lib/components/ui/Form/SubmitButton.svelte';
	import {
		getMyGiftLink,
		saveGiftLink,
		setGiftAmount,
		revokeGiftLink
	} from '#lib/remote/membership-gift.remote.js';

	// Declared above the awaited query: a declaration after a top-level await is
	// async-gated, which would compile `.as()` into an async derived.
	const saveFields = saveGiftLink.fields;
	const amountFields = setGiftAmount.fields;
	const newAddress = saveGiftLink.for('new-address');

	const data = $derived(await getMyGiftLink());
	const link = $derived(data.link);
	const address = $derived(link ? `${page.url.origin}${link.path}` : '');
</script>

<InfoCard title={m.member_membership_gift_link_title()} testid="gift-link">
	{#if !link || !link.active}
		<p class="text-muted">
			{link ? m.member_membership_gift_link_off_text() : m.member_membership_gift_link_none_text()}
		</p>
		<Form
			remote={saveGiftLink}
			class="space-y-4"
			onsuccess={() => toast.success(m.member_membership_gift_link_created_toast())}
		>
			<MoneyField
				field={saveFields.monthlyCents}
				label={m.member_membership_gift_link_monthly_label()}
				description={m.member_membership_gift_link_monthly_body()}
				value={link?.monthlyCents ?? data.suggestedMonthlyCents}
			/>
			<SubmitButton
				label={link
					? m.member_membership_gift_link_turn_on_label()
					: m.member_membership_gift_link_create_label()}
			/>
		</Form>
	{:else}
		<div class="flex flex-wrap items-center gap-2">
			<code class="min-w-0 break-all" data-testid="gift-link-address">{address}</code>
			<ShareButton
				url={address}
				title={m.member_membership_gift_link_copy_title()}
				label={m.member_membership_gift_link_copy_label()}
			/>
		</div>

		<Form
			remote={setGiftAmount}
			class="mt-4 space-y-4"
			onsuccess={() => toast.success(m.member_membership_gift_link_saved_toast())}
		>
			<MoneyField
				field={amountFields.monthlyCents}
				label={m.member_membership_gift_link_monthly_label()}
				description={m.member_membership_gift_link_monthly_body()}
				value={link.monthlyCents}
			/>
			<SubmitButton label={m.member_membership_gift_link_save_label()} />
		</Form>

		<div class="mt-4 flex flex-wrap gap-2">
			<Action
				action={newAddress}
				label={m.member_membership_gift_link_new_label()}
				modalTitle={m.member_membership_gift_link_new_title()}
				variant="default"
				size="sm"
				outline
				successToast={m.member_membership_gift_link_created_toast()}
			>
				{#snippet form()}
					<p class="py-4">{m.member_membership_gift_link_new_text()}</p>
					<input
						{...newAddress.fields.monthlyCents.as('number', link.monthlyCents)}
						type="hidden"
					/>
				{/snippet}
			</Action>
			<Action
				action={revokeGiftLink}
				label={m.member_membership_gift_link_turn_off_label()}
				modalTitle={m.member_membership_gift_link_turn_off_title()}
				variant="error"
				size="sm"
				outline
				successToast={m.member_membership_gift_link_turned_off_toast()}
			>
				{#snippet form()}
					<p class="py-4">{m.member_membership_gift_link_turn_off_text()}</p>
				{/snippet}
			</Action>
		</div>
	{/if}
</InfoCard>
