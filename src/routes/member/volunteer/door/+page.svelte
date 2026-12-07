<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { ParaglideMessage } from '@inlang/paraglide-js-svelte';
	import { browser } from '$app/env';
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { pageTitle, TICKET_MIN_CHARGE_CENTS } from '#lib/config.js';
	import PageHeader from '#lib/components/ui/PageHeader.svelte';
	import PageContent from '#lib/components/ui/PageContent.svelte';
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import EmptyState from '#lib/components/ui/EmptyState.svelte';
	import Form from '#lib/components/ui/Form/Form.svelte';
	import FormField from '#lib/components/ui/Form/FormField.svelte';
	import MoneyField from '#lib/components/ui/Form/MoneyField.svelte';
	import SubmitButton from '#lib/components/ui/Form/SubmitButton.svelte';
	import { formatCents, formatTime } from '#lib/utils/format.js';
	import {
		cancelDoorSale,
		getDoorEvents,
		getTerminalConnection,
		simulateDoorTap,
		startDoorDonation,
		startDoorSale
	} from '#lib/remote/door.remote.js';
	import {
		connectDoorReader,
		describeTapError,
		takeTap,
		tapToPayBridge,
		type TapToPayBridge
	} from '#lib/door/tap-to-pay.js';
	import { capacityNote } from '#lib/door/capacity.js';
	import DoorSaleStatus from './DoorSaleStatus.svelte';

	/**
	 * Door sales (#612): pick tonight's show, say how many and what they are
	 * paying, and hand the phone over. Inside the Android shell the phone is
	 * the reader; in a browser there is no reader, and the other path is shown.
	 */
	const fields = startDoorSale.fields;
	const giftFields = startDoorDonation.fields;
	// The server has no bridge. Everything that reads it sits under `sale`,
	// which is null at hydration, so the two renders cannot disagree.
	const bridge: TapToPayBridge | null = $derived(browser ? tapToPayBridge() : null);

	type CardSale = {
		eventId: string;
		paymentIntentId: string;
		clientSecret: string;
		chargeCents: number;
	};
	let sale = $state<CardSale | null>(null);
	let tapped = $state(false);
	let busy = $state(false);
	let tapError = $state<string | null>(null);
	let freeLetIn = $state<number | null>(null);
	let cashSale = $state<{ quantity: number; chargeCents: number } | null>(null);
	let payment = $state<'card' | 'cash'>('card');
	const paymentOptions = [
		{ value: 'card', label: m.member_volunteer_door_payment_card_label() },
		{ value: 'cash', label: m.member_volunteer_door_payment_cash_label() }
	];
	// A show's staff page opens the till on that show (#1809).
	let chosenEventId = $state<string | undefined>(page.url.searchParams.get('event') ?? undefined);
	let quantity = $state<number | undefined>(1);

	function reset() {
		sale = null;
		tapped = false;
		tapError = null;
		freeLetIn = null;
		cashSale = null;
	}

	// A donation (#2548) opens the same card sale a ticket does, and shares its tap.
	async function onsuccess(
		result?:
			| { kind: 'free'; purchaseId: string; quantity: number }
			| { kind: 'cash'; purchaseId: string; quantity: number; chargeCents: number }
			| ({ kind: 'card' } & CardSale)
	) {
		reset();
		if (!result) return;
		if (result.kind === 'free') {
			freeLetIn = result.quantity;
			return;
		}
		// Cash is in the drawer already: checked in, nothing to tap (#2800).
		if (result.kind === 'cash') {
			cashSale = result;
			return;
		}
		sale = result;
		if (bridge) await tap();
	}

	async function tap() {
		if (!sale || !bridge) return;
		busy = true;
		tapError = null;
		try {
			const eventId = sale.eventId;
			await connectDoorReader(bridge, () => getTerminalConnection(eventId));
			await takeTap(bridge, sale.clientSecret);
			tapped = true;
		} catch (err) {
			tapError = describeTapError(err);
		} finally {
			busy = false;
		}
	}

	async function simulate() {
		if (!sale) return;
		busy = true;
		try {
			await simulateDoorTap(sale.paymentIntentId);
			tapped = true;
		} finally {
			busy = false;
		}
	}

	async function cancel() {
		if (!sale) return;
		busy = true;
		try {
			await cancelDoorSale(sale.paymentIntentId);
			reset();
		} finally {
			busy = false;
		}
	}

	// Last: anything declared after a top-level await is async-gated.
	const door = $derived(await getDoorEvents());
	const eventOptions = $derived(
		door.events.map((e) => ({ value: e.id, label: `${e.title} · ${formatTime(e.startsAt)}` }))
	);
	// Capacity only warns (#1631): past zero the person at the door decides.
	const chosen = $derived(door.events.find((e) => e.id === chosenEventId) ?? door.events[0]);
	const capacity = $derived(chosen ? capacityNote(chosen.remaining, quantity || 1) : null);
	// The chosen show's door list, staff's or the caller's own shift's (#2798).
	const doorList = $derived(door.doorLists.find((d) => d.eventId === chosen?.id) ?? null);
</script>

<svelte:head>
	<title>{pageTitle('Door sales')}</title>
</svelte:head>

<PageHeader width="2xl" title={m.member_volunteer_door_door_sales_title()}>
	{#snippet primary()}
		{#if doorList}
			<Button
				href={doorList.signupId
					? resolve('/member/volunteer/shifts/[signupId]/check-in', {
							signupId: doorList.signupId
						})
					: resolve('/staff/events/[id]/check-in', { id: doorList.eventId })}
				size="sm"
			>
				{m.member_volunteer_shifts_signup_id_check_people_label()}
			</Button>
		{/if}
	{/snippet}
</PageHeader>
<PageContent width="2xl">
	{#if door.events.length === 0}
		<EmptyState
			title={m.member_volunteer_door_no_show_at_door_title()}
			description={m.member_volunteer_door_collective_shows_starting_within_day_body()}
		/>
	{:else if sale}
		<Alert>
			{m.member_volunteer_door_charging_body({ formatCents: formatCents(sale.chargeCents) })}
			{#if !tapped && bridge}{m.member_volunteer_door_hand_phone_over_have_them_body()}{/if}
		</Alert>

		{#if tapError}
			<Alert type="error">{tapError}</Alert>
		{/if}

		{#if tapped}
			<DoorSaleStatus paymentIntentId={sale.paymentIntentId} />
			<Button variant="primary" class="min-h-11" onclick={reset}>
				{m.member_volunteer_door_next_sale_label()}
			</Button>
		{:else}
			<div class="flex flex-wrap gap-3">
				{#if bridge}
					<Button variant="primary" class="min-h-11" disabled={busy} onclick={tap}>
						{tapError
							? m.member_volunteer_door_try_tap_again_label()
							: m.member_volunteer_door_tap_pay_label()}
					</Button>
				{:else if door.canSimulate}
					<Button variant="primary" class="min-h-11" disabled={busy} onclick={simulate}>
						{m.member_simulate_tap_label()}
					</Button>
				{:else}
					<Alert type="warning">
						{m.member_volunteer_door_no_card_reader_here_door_body()}
					</Alert>
				{/if}
				<Button variant="ghost" class="min-h-11" disabled={busy} onclick={cancel}>
					{m.member_volunteer_door_cancel_sale_label()}
				</Button>
			</div>
		{/if}
	{:else}
		{#if freeLetIn !== null}
			<Alert type="success">
				{m.member_volunteer_door_free_tickets_checked_let_them_body({ freeLetIn })}
			</Alert>
		{/if}
		{#if cashSale}
			<Alert type="success">
				{m.member_volunteer_door_cash_sale_body({
					count: cashSale.quantity,
					amount: formatCents(cashSale.chargeCents)
				})}
			</Alert>
		{/if}

		<Form remote={startDoorSale} {onsuccess} class="space-y-4">
			<FormField
				field={fields.eventId}
				label={m.member_show_label()}
				type="select"
				options={eventOptions}
				bind:value={chosenEventId}
				required
			/>
			<FormField
				field={fields.quantity}
				label={m.member_volunteer_door_how_many_label()}
				type="number"
				bind:value={quantity}
				required
			/>
			{#if capacity}
				<Alert type={capacity.level}>{capacity.text}</Alert>
			{/if}
			<MoneyField
				field={fields.unitPriceCents}
				label={m.member_volunteer_door_each_ticket_label()}
				value={door.events[0].suggestedCents}
				description={m.member_volunteer_door_whatever_they_can_pay_at_body({
					formatCents: formatCents(TICKET_MIN_CHARGE_CENTS)
				})}
			/>
			<FormField
				field={fields.payment}
				label={m.member_volunteer_door_payment_label()}
				type="select"
				options={paymentOptions}
				bind:value={payment}
			/>
			<SubmitButton label={m.member_volunteer_door_take_payment_label()} class="min-h-11" />
		</Form>

		{#if chosen}
			<section class="space-y-4">
				<h2 class="font-semibold">{m.member_volunteer_door_donation_title()}</h2>
				<Form remote={startDoorDonation} {onsuccess} class="space-y-4">
					<input {...giftFields.eventId.as('hidden', chosen.id)} />
					<MoneyField
						field={giftFields.amountCents}
						label={m.member_volunteer_door_donation_amount_label()}
						required
						description={m.member_volunteer_door_donation_minimum_body({
							formatCents: formatCents(TICKET_MIN_CHARGE_CENTS)
						})}
					/>
					<SubmitButton label={m.member_volunteer_door_take_donation_label()} class="min-h-11" />
				</Form>
			</section>
		{/if}

		{#if door.briefings.length > 0}
			<section class="space-y-2">
				<h2 class="font-semibold">{m.member_volunteer_door_briefings_title()}</h2>
				<ul class="space-y-2">
					{#each door.briefings as briefing (briefing.id)}
						<li>
							<a class="link font-medium" href={resolve(`member/help/${briefing.slug}`)}>
								{briefing.title}
							</a>
							<span class="text-subtle">· {briefing.roleName}</span>
							{#if briefing.summary}
								<p class="text-muted">{briefing.summary}</p>
							{/if}
						</li>
					{/each}
				</ul>
			</section>
		{/if}

		<!-- Always here, not only after a failure: a card that cannot tap, and a
		     staffer whose screen reader blocks PIN entry, never see an error. -->
		<section class="space-y-2">
			<h2 class="font-semibold">{m.member_volunteer_door_card_will_not_tap_title()}</h2>
			{#each door.events as event (event.id)}
				<p class="text-muted">
					{m.member_volunteer_door_event_suggested_text({
						title: event.title,
						price: formatCents(event.suggestedCents)
					})}{#if event.floorCents}{m.member_volunteer_door_event_floor_text({
							floor: formatCents(event.floorCents)
						})}{/if}{#if event.remaining !== null && event.remaining >= 0}{m.member_volunteer_door_event_left_text(
							{ count: event.remaining }
						)}{:else if event.remaining !== null}{m.member_volunteer_door_event_over_text({
							count: -event.remaining
						})}{/if}.
					{#if event.onlineSales}
						<ParaglideMessage
							message={m.member_volunteer_door_they_can_buy_their_own_text}
							inputs={{
								id: event.id
							}}
						>
							{#snippet a({ children })}<a class="link" href={resolve(`events/${event.id}`)}>
									{@render children?.()}
								</a>{/snippet}
						</ParaglideMessage>
					{:else}
						{m.member_volunteer_door_online_sales_closed_show_text()}
					{/if}
				</p>
			{/each}
		</section>
	{/if}
</PageContent>
