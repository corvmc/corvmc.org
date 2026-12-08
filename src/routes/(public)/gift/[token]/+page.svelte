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
	import { routeParams } from '#lib/route-params.svelte.js';
	import { TURNSTILE_SITE_KEY, turnstileFailureMessage } from '#lib/turnstile.js';
	import { getGiftPage, startGift } from '#lib/remote/membership-gift.remote.js';
	import type { RemoteFormIssue } from '$app/server';

	const params = routeParams('token');

	// Declared above the awaited query: a declaration after a top-level await is
	// async-gated, which would compile `.as()` into an async derived.
	const fields = startGift.fields;
	let failure = $state<string | null>(null);
	let resetTurnstile = $state<() => void>();

	const token = $derived(params.token);
	const gift = $derived(await getGiftPage(token));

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
		<h1 class="text-3xl font-bold">{m.public_gift_token_title()}</h1>
		<p class="text-muted">
			{m.public_gift_token_intro_text({ recipientName: gift.recipientName })}
		</p>
	</div>

	<Form
		remote={startGift}
		{onsuccess}
		onfailure={(issues) => {
			resetTurnstile?.();
			failure = turnstileFailureMessage((issues as RemoteFormIssue[] | null) ?? null);
		}}
		class="space-y-4"
	>
		<input {...fields.token.as('hidden', token)} />
		<FormField
			field={fields.gifterName}
			type="text"
			label={m.public_gift_token_name_label()}
			description={m.public_gift_token_name_body({ recipientName: gift.recipientName })}
			autocomplete="name"
			required
		/>
		<FormField
			field={fields.gifterEmail}
			type="email"
			label={m.public_gift_token_email_label()}
			description={m.public_gift_token_email_body()}
			autocomplete="email"
			required
		/>
		<MoneyField
			field={fields.amountCents}
			label={m.public_gift_token_amount_label()}
			description={m.public_gift_token_amount_body({
				monthly: formatCents(gift.monthlyCents),
				max: formatCents(gift.maxCents)
			})}
			value={gift.monthlyCents}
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
		<SubmitButton label={m.public_gift_token_submit_label()} />
	</Form>
</div>
