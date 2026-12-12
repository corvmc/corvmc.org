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

	let kind = $state<'membership' | 'hours'>('membership');
	let hours = $state<number | null>(null);

	const terms = $derived(await getGiftTerms());
	const kinds = $derived([
		{
			value: 'membership' as const,
			label: m.public_gift_kind_membership_label(),
			description: m.public_gift_kind_membership_body()
		},
		{
			value: 'hours' as const,
			label: m.public_gift_kind_hours_label(),
			description: m.public_gift_kind_hours_body()
		}
	]);

	async function onsuccess(result?: { redirectUrl: string }) {
		if (result?.redirectUrl) await goToCheckout(result.redirectUrl);
	}
</script>

<svelte:head>
	<title>{pageTitle(m.public_gift_title())}</title>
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
		<FormField field={fields.kind} label={m.public_gift_kind_label()}>
			<div class="space-y-2">
				{#each kinds as option (option.value)}
					<label class="label cursor-pointer justify-start gap-3">
						<input
							{...fields.kind.as('radio', option.value)}
							class="radio"
							checked={kind === option.value}
							onchange={() => (kind = option.value)}
						/>
						<div>
							<p>{option.label}</p>
							<p class="text-xs opacity-50">{option.description}</p>
						</div>
					</label>
				{/each}
			</div>
		</FormField>
		{#if kind === 'hours'}
			<FormField
				field={fields.hours}
				type="number"
				label={m.public_gift_hours_label()}
				description={m.public_gift_hours_body({
					rate: formatCents(terms.hourCents),
					max: terms.maxHours
				})}
				min="1"
				max={terms.maxHours}
				step="1"
				inputmode="numeric"
				required
				oninput={(e: Event) => {
					const typed = (e.currentTarget as HTMLInputElement).valueAsNumber;
					hours = Number.isFinite(typed) ? typed : null;
				}}
			/>
			{#if hours != null && hours >= 1}
				<p class="text-sm" data-testid="gift-total">
					{m.public_gift_hours_total_text({ total: formatCents(hours * terms.hourCents) })}
				</p>
			{/if}
		{:else}
			<MoneyField
				field={fields.amountCents}
				label={m.public_gift_amount_label()}
				description={m.public_gift_amount_body({
					unit: formatCents(terms.unitCents),
					max: formatCents(terms.maxCents)
				})}
				value={terms.unitCents}
			/>
		{/if}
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
