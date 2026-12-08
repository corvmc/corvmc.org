<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { onMount } from 'svelte';
	import type { Stripe, StripeElements, StripePaymentElement, Appearance } from '@stripe/stripe-js';
	import {
		loadStripeOrReport,
		PAYMENTS_UNAVAILABLE,
		STRIPE_CONFIRM_TIMED_OUT,
		watchElementLoad,
		withStripeDeadline
	} from '#lib/stripe.js';
	import { reportError } from '#lib/report-error.js';
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import { finishAddCard } from '#lib/remote/billing.remote.js';

	/**
	 * Stripe's Payment Element in setup mode — saving a card without charging it.
	 *
	 * Sibling of `routes/checkout/[id]/PaymentElement.svelte`, same bargain: card
	 * fields in Stripe's iframe, the Element in a plain `<div>`, one `Button`
	 * rather than a `Form`. A SetupIntent, so `elements()` + `confirmSetup`
	 * rather than the Checkout SDK.
	 */
	let {
		clientSecret,
		onsaved
	}: {
		clientSecret: string;
		onsaved: () => void;
	} = $props();

	let mountNode: HTMLDivElement;
	let stripe: Stripe | undefined;
	let elements: StripeElements | undefined;
	let ready = $state(false);
	let saving = $state(false);
	let errorMessage = $state<string | null>(null);

	/** daisyUI's own tokens, read off the live document. Same as the checkout page. */
	function daisyAppearance(): Appearance {
		const styles = getComputedStyle(document.documentElement);
		const token = (name: string) => styles.getPropertyValue(name).trim() || undefined;

		return {
			variables: {
				colorBackground: token('--color-base-100'),
				colorText: token('--color-base-content'),
				colorPrimary: token('--color-primary'),
				colorDanger: token('--color-error'),
				borderRadius: token('--radius-field'),
				fontFamily: token('--font-sans')
			}
		};
	}

	onMount(() => {
		let element: StripePaymentElement | undefined;
		let stopWatching: (() => void) | undefined;

		(async () => {
			stripe = (await loadStripeOrReport('add-card')) ?? undefined;
			if (!stripe) {
				errorMessage = PAYMENTS_UNAVAILABLE;
				return;
			}

			elements = stripe.elements({ clientSecret, appearance: daisyAppearance() });
			element = elements.create('payment');
			stopWatching = watchElementLoad(element, 'add-card', () => {
				errorMessage = m.member_membership_setup_element_load_failed_body();
			});
			element.mount(mountNode);
			ready = true;
		})().catch((err) => {
			reportError(err, { surface: 'add-card' });
			errorMessage = PAYMENTS_UNAVAILABLE;
		});

		return () => {
			stopWatching?.();
			element?.unmount();
		};
	});

	async function save() {
		if (!stripe || !elements || saving) return;

		saving = true;
		errorMessage = null;

		try {
			// `redirect: 'if_required'` keeps the member in the modal for a card that
			// needs no 3DS step, which is nearly all of them. One that does need it
			// is sent away and comes back to this page, where the modal is closed —
			// so the server is told about the intent rather than the browser being
			// trusted to report success.
			const result = await withStripeDeadline(
				stripe.confirmSetup({ elements, redirect: 'if_required' }),
				'add-card'
			);

			if (result === STRIPE_CONFIRM_TIMED_OUT) {
				errorMessage = m.member_membership_setup_element_timed_out_body();
				return;
			}
			if (result.error) {
				errorMessage = result.error.message ?? 'That card could not be saved.';
				return;
			}

			await finishAddCard({ setupIntentId: result.setupIntent.id });
			onsaved();
		} catch (err) {
			console.error('[billing] Failed to save the card:', err);
			errorMessage = 'That card could not be saved. Please try again.';
		} finally {
			saving = false;
		}
	}
</script>

{#if errorMessage}
	<div class="mb-4">
		<Alert type="error">{errorMessage}</Alert>
	</div>
{/if}

<div bind:this={mountNode}></div>

<div class="mt-6">
	<Button
		shape="block"
		disabled={!ready || saving}
		onclick={save}
		title={ready ? undefined : m.member_membership_setup_element_title()}
	>
		{saving
			? m.member_membership_setup_element_saving_label()
			: m.member_membership_setup_element_save_card_label()}
	</Button>
</div>
