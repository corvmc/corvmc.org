<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { pageTitle } from '#lib/config.js';
	import Form from '#lib/components/ui/Form/Form.svelte';
	import FormField from '#lib/components/ui/Form/FormField.svelte';
	import SubmitButton from '#lib/components/ui/Form/SubmitButton.svelte';
	import { formatCents } from '#lib/utils/format.js';
	import { routeParams } from '#lib/route-params.svelte.js';
	import { getGiftToResend, resendGift } from '#lib/remote/membership-gift.remote.js';

	const params = routeParams('token');

	// Declared above the awaited query: see the gift page.
	const fields = resendGift.fields;

	const token = $derived(params.token);
	const gift = $derived(await getGiftToResend(token));
</script>

<svelte:head>
	<title>{pageTitle('Correct email')}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<div class="mx-auto max-w-xl space-y-6 px-4 py-12">
	<div>
		<h1 class="text-3xl font-bold">{m.public_gift_resend_title()}</h1>
		<p class="text-muted">
			{m.public_gift_resend_intro_text({ amount: formatCents(gift.amountCents) })}
		</p>
	</div>

	<Form remote={resendGift} successToast={m.public_gift_resend_sent_toast()} class="space-y-4">
		<input {...fields.token.as('hidden', token)} />
		<FormField
			field={fields.recipientEmail}
			type="email"
			label={m.public_gift_resend_recipient_label()}
			description={m.public_gift_resend_recipient_body()}
			value={gift.recipientEmail}
			autocomplete="off"
			required
		/>
		<SubmitButton label={m.public_gift_resend_submit_label()} />
	</Form>
</div>
