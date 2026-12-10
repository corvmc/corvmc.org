<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { Turnstile } from 'svelte-turnstile';
	import { pageTitle } from '#lib/config.js';
	import Alert from '#lib/components/ui/Alert.svelte';
	import Form from '#lib/components/ui/Form/Form.svelte';
	import FormField from '#lib/components/ui/Form/FormField.svelte';
	import MoneyField from '#lib/components/ui/Form/MoneyField.svelte';
	import SubmitButton from '#lib/components/ui/Form/SubmitButton.svelte';
	import { formatCents } from '#lib/utils/format.js';
	import { goToCheckout } from '#lib/utils/checkout-navigation.js';
	import { TURNSTILE_SITE_KEY, turnstileFailureMessage } from '#lib/turnstile.js';
	import { getGiftTerms, startEmailGift } from '#lib/remote/membership-gift.remote.js';
	import type { RemoteFormIssue } from '$app/server';

	// Declared above the awaited query: a declaration after a top-level await is
	// async-gated, which would compile `.as()` into an async derived.
	const fields = startEmailGift.fields;
	let failure = $state<string | null>(null);
	let resetTurnstile = $state<() => void>();

	const terms = $derived(await getGiftTerms());

	async function onsuccess(result?: { redirectUrl: string }) {
		if (result?.redirectUrl) await goToCheckout(result.redirectUrl);
	}
</script>

<svelte:head>
	<title>{pageTitle('Gift a membership')}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<div class="mx-auto max-w-xl space-y-6 px-4 py-12">
	<div>
		<h1 class="text-3xl font-bold">{m.public_gift_title()}</h1>
		<p class="text-muted">{m.public_gift_intro_text()}</p>
	</div>

	<Form
		remote={startEmailGift}
		{onsuccess}
		onfailure={(issues) => {
			resetTurnstile?.();
			failure = turnstileFailureMessage((issues as RemoteFormIssue[] | null) ?? null);
		}}
		class="space-y-4"
	>
		<FormField
			field={fields.recipientEmail}
			type="email"
			label={m.public_gift_recipient_label()}
			description={m.public_gift_recipient_body()}
			autocomplete="off"
			required
		/>
		<FormField
			field={fields.gifterName}
			type="text"
			label={m.public_gift_name_label()}
			description={m.public_gift_name_body()}
			autocomplete="name"
			required
		/>
		<FormField
			field={fields.gifterEmail}
			type="email"
			label={m.public_gift_email_label()}
			description={m.public_gift_email_body()}
			autocomplete="email"
			required
		/>
		<MoneyField
			field={fields.amountCents}
			label={m.public_gift_amount_label()}
			description={m.public_gift_amount_body({
				unit: formatCents(terms.unitCents),
				max: formatCents(terms.maxCents)
			})}
			value={terms.unitCents}
		/>
		<Turnstile
			siteKey={TURNSTILE_SITE_KEY}
			responseFieldName={fields.turnstileToken.as('hidden', '').name}
			theme="auto"
			bind:reset={resetTurnstile}
		/>
		{#if failure}
			<Alert type="error">{failure}</Alert>
		{/if}
		<SubmitButton label={m.public_gift_submit_label()} />
	</Form>
</div>
