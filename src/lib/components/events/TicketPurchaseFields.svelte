<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { ParaglideMessage } from '@inlang/paraglide-js-svelte';
	// The money half of the ticket purchase form: how much, and where it goes.
	// Shared by the public checkout page and the member event page. Both surfaces
	// charge through the same remote, so the arithmetic they preview has to be the
	// same arithmetic — kept in one component rather than written twice and
	// drifting, and computed by the same module the server re-derives with.
	import FormField from '#lib/components/ui/Form/FormField.svelte';
	import { Field } from '#lib/components/ui/Form/index.js';
	import SubmitButton from '#lib/components/ui/Form/SubmitButton.svelte';
	import SplitBar from '#lib/components/ui/SplitBar.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import { formatCents } from '#lib/utils/format.js';
	import {
		actsAnchoredCollectiveCents,
		actsMinCents,
		computeTicketSplit
	} from '#lib/finance/ticket-split.js';
	import { TICKET_MIN_CHARGE_CENTS } from '#lib/config.js';
	import type { RemoteFormField, RemoteFormFieldValue } from '$app/server';

	let {
		/** The event's suggested price in cents — where the scale opens. */
		suggestedUnitCents,
		/** The least a buyer may pay per ticket. 0 runs the scale to free. */
		floorCents,
		quantity,
		/** The names on the bill, for the split bar's label. */
		acts = [],
		collectiveShareBps,
		fields,
		/**
		 * Render the submit button here. The public checkout page wants it — only
		 * this component knows what the card is charged, and that number is the
		 * button's label. The member page mounts these fields inside an `Action`
		 * modal, which brings its own button, so it turns this off and reads
		 * `chargeCents`/`blocked` instead.
		 */
		submit = true,
		onstate
	}: {
		suggestedUnitCents: number;
		floorCents: number;
		quantity: number;
		acts?: string[];
		collectiveShareBps: number;
		/** `purchaseTickets.fields` — the two hidden amounts are rendered here. */
		fields: {
			unitPriceCents: RemoteFormField<RemoteFormFieldValue>;
			collectiveCents: RemoteFormField<RemoteFormFieldValue>;
			coverFees: RemoteFormField<RemoteFormFieldValue>;
		};
		submit?: boolean;
		/**
		 * What the card will be charged, and whether the amount is one the remote
		 * will refuse. A callback rather than `$bindable`, matching `SplitBar`: the
		 * parent holds these as its own state, and nothing here reads them back.
		 */
		onstate?: (state: { chargeCents: number; blocked: boolean }) => void;
	} = $props();

	// Both are `null` until touched, and read through a `$derived` fallback rather
	// than `$state` seeded from a prop. SvelteKit reuses this component across a
	// change of `[id]`, and seeded state would carry one show's price onto the
	// next one.
	let typedAmount = $state<string | null>(null);
	let collectiveOverride = $state<number | null>(null);
	let coverFees = $state(false);

	const unitCents = $derived.by(() => {
		if (typedAmount === null) return suggestedUnitCents;
		const parsed = Number.parseFloat(typedAmount);
		// Unparseable previews as nothing rather than as a guess; the remote
		// rejects it on submit with a field issue.
		return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed * 100) : 0;
	});
	const amountDollars = $derived(typedAmount ?? (suggestedUnitCents / 100).toFixed(2));
	const totalCents = $derived(unitCents * quantity);

	// Computed twice on purpose: once at the current allocation, and once as if
	// fees were covered, so the checkbox can quote its own surcharge before it is
	// ticked.
	const atZero = $derived(
		computeTicketSplit({
			unitPriceCents: unitCents,
			quantity,
			collectiveCents: 0,
			coverFees,
			suggestedUnitCents
		})
	);
	const divisibleCents = $derived(atZero.chargeCents - atZero.stripeFeeCents);
	// The acts' guarantee is a share of the *suggested* price, so the bar has a
	// **ceiling** as well as a floor of zero — and above the suggestion that
	// ceiling sits well clear of where the bar opens, which is what makes the
	// surplus the buyer's to direct. Same number the server validates against:
	// `validateTicketSplit` calls `actsMinCents` too.
	const actsFloorCents = $derived(
		actsMinCents({
			baseCents: suggestedUnitCents * quantity,
			grossPaidCents: totalCents,
			coverFees,
			bps: collectiveShareBps
		})
	);
	const collectiveCeilingCents = $derived(Math.max(0, divisibleCents - actsFloorCents));
	const collective = $derived(
		collectiveOverride ??
			actsAnchoredCollectiveCents({
				baseCents: suggestedUnitCents * quantity,
				grossPaidCents: totalCents,
				coverFees,
				bps: collectiveShareBps
			})
	);
	const split = $derived(
		computeTicketSplit({
			unitPriceCents: unitCents,
			quantity,
			collectiveCents: Math.min(Math.max(0, collective), collectiveCeilingCents),
			coverFees,
			suggestedUnitCents
		})
	);
	const covered = $derived(
		computeTicketSplit({
			unitPriceCents: unitCents,
			quantity,
			collectiveCents: 0,
			coverFees: true,
			suggestedUnitCents
		})
	);

	const actsLabel = $derived(
		acts.length === 1 ? acts[0] : m.events_ticket_purchase_fields_acts_label()
	);
	// Free only when free is actually on offer. On a show with a floor, $0 is a
	// refused amount, and labelling the (disabled) button "Get ticket" beside an
	// error saying the minimum is $5 reads as a contradiction.
	const isFree = $derived(totalCents === 0 && floorCents === 0);
	// The gap between free and Stripe's charge minimum, where card fees would take
	// almost everything. Named on the page rather than only on submit.
	const inDeadZone = $derived(totalCents > 0 && totalCents < TICKET_MIN_CHARGE_CENTS);
	const belowFloor = $derived(unitCents < floorCents);

	// Preset amounts, built off the suggestion and filtered to what this show
	// allows. De-duplicated, because a floor equal to the suggested price collapses
	// every one of them onto the same number.
	$effect(() => {
		onstate?.({ chargeCents: split.chargeCents, blocked: inDeadZone || belowFloor });
	});

	const presets = $derived(
		[
			...new Set([
				floorCents,
				Math.round(suggestedUnitCents / 2),
				suggestedUnitCents,
				suggestedUnitCents * 2
			])
		]
			.filter((c) => c >= floorCents && (c === 0 || c >= TICKET_MIN_CHARGE_CENTS))
			.sort((a, b) => a - b)
	);
</script>

<FormField
	label={m.events_ticket_purchase_fields_how_much_paying_label()}
	id="ticketAmount"
	description={floorCents === 0
		? m.events_ticket_purchase_fields_suggested_ticket_pay_what_can_body({
				formatCents: formatCents(suggestedUnitCents)
			})
		: m.events_ticket_purchase_fields_suggested_ticket_minimum_body({
				formatCents: formatCents(suggestedUnitCents),
				formatCents2: formatCents(floorCents)
			})}
	issues={[]}
>
	<label class="input w-full items-center gap-1">
		<span class="opacity-60">$</span>
		<!-- Named explicitly. The wrapping `<label class="input">` is daisyUI's
		     input group, and it was claiming the accessible name — a screen
		     reader read this field as "$ per ticket" rather than the question
		     above it (#994). -->
		<input
			id="ticketAmount"
			aria-label={m.events_ticket_purchase_fields_aria_label()}
			type="number"
			step="0.01"
			min="0"
			inputmode="decimal"
			class="grow bg-transparent outline-none"
			value={amountDollars}
			oninput={(e) => (typedAmount = e.currentTarget.value)}
		/>
		<span class="text-muted text-sm whitespace-nowrap">
			{m.events_ticket_purchase_fields_per_ticket_label()}
		</span>
	</label>
</FormField>

<div class="flex flex-wrap gap-2">
	{#each presets as preset (preset)}
		<Button
			type="button"
			variant={unitCents === preset ? 'primary' : 'ghost'}
			size="sm"
			onclick={() => (typedAmount = (preset / 100).toFixed(2))}
		>
			{preset === 0 ? m.events_free_label() : formatCents(preset)}
		</Button>
	{/each}
</div>

{#if quantity > 1}
	<p class="text-muted text-sm">
		{quantity} × {formatCents(unitCents)} =
		<span class="font-medium">{formatCents(totalCents)}</span>
	</p>
{/if}

{#if belowFloor}
	<p class="text-sm text-error" data-testid="amount-refused" data-reason="below-floor">
		{m.events_ticket_purchase_fields_least_can_pay_show_ticket_text({
			formatCents: formatCents(floorCents)
		})}
	</p>
{:else if inDeadZone}
	<p class="text-sm text-error" data-testid="amount-refused" data-reason="dead-zone">
		{m.events_ticket_purchase_fields_pay_nothing_at_least_below_text({
			formatCents: formatCents(TICKET_MIN_CHARGE_CENTS)
		})}
	</p>
{/if}

{#if !isFree && !inDeadZone && !belowFloor}
	<div class="space-y-3 border-t border-base-200 pt-4">
		<p class="font-medium">{m.events_ticket_purchase_fields_where_should_go_text()}</p>
		<!-- `otherFloorCents` is the acts' **guarantee**, not the event's price
		     floor. Passing the price floor there is the bug fixed in the music
		     BuyPanel: it consumed the whole amount, clamped the collective's share
		     to zero, and the suggested position never appeared. This number is
		     already clamped to what is divisible, so on a show paid under the
		     suggestion it is the whole divisible amount and the bar correctly has
		     nowhere to go — the acts get everything. #827. -->
		<SplitBar
			{totalCents}
			value={split.collectiveCents}
			onchange={(c) => (collectiveOverride = c)}
			otherFloorCents={actsFloorCents}
			fixedCents={split.stripeFeeCents}
			fixedLabel={m.events_card_processing_label()}
			valueLabel={m.events_ticket_purchase_fields_value_label()}
			otherLabel={actsLabel}
		/>

		<!-- `label=""`: the inline sentence already says what the box does. -->
		<Field
			field={fields.coverFees}
			type="checkbox"
			label=""
			bind:value={coverFees}
			checkboxLabel={m.events_ticket_purchase_fields_checkbox_label_checkbox({
				formatCents: formatCents(covered.feeCoveredCents)
			})}
			description={m.events_ticket_purchase_fields_acts_collective_keep_full_body({
				actsLabel,
				formatCents2: formatCents(totalCents)
			})}
		/>

		{#if collectiveOverride !== null}
			<Button type="button" variant="ghost" size="sm" onclick={() => (collectiveOverride = null)}>
				{m.events_ticket_purchase_fields_reset_suggested_label()}
			</Button>
		{/if}
	</div>
{/if}

<!-- The two figures the buyer chose. The server re-derives the whole split from
     the event's own price and floor and trusts neither of these — they exist so
     the choices survive the round trip, not as an authority on them. `n:` via
     `.as('number', …)`, so SvelteKit coerces them rather than handing the schema
     a string. -->
<input {...fields.unitPriceCents.as('number', String(unitCents))} type="hidden" />
<input
	{...fields.collectiveCents.as('number', String(isFree ? 0 : split.collectiveCents))}
	type="hidden"
/>

<div class="space-y-1 border-t border-base-200 pt-4">
	<div class="flex justify-between text-muted">
		<ParaglideMessage
			message={m.events_ticket_purchase_fields_tickets_text}
			inputs={{
				quantity,
				formatCents: formatCents(split.ticketLineUnitCents),
				formatCents2: formatCents(split.ticketLineUnitCents * quantity)
			}}
		>
			{#snippet span({ children })}<span>{@render children?.()}</span>{/snippet}{#snippet span2({
				children
			})}<span>{@render children?.()}</span>{/snippet}
		</ParaglideMessage>
	</div>
	{#if split.contributionCents > 0}
		<div class="flex justify-between text-muted" data-testid="contribution-line">
			<span>{m.events_ticket_purchase_fields_contribution_text()}</span>
			<span>{formatCents(split.contributionCents)}</span>
		</div>
	{/if}
	{#if coverFees && split.feeCoveredCents > 0}
		<div class="flex justify-between text-muted">
			<span>{m.events_card_processing_text()}</span>
			<span>{formatCents(split.feeCoveredCents)}</span>
		</div>
	{/if}
	<div class="flex justify-between text-lg font-medium" data-testid="purchase-total">
		<span>{m.events_ticket_purchase_fields_total_text()}</span>
		<span>{formatCents(split.chargeCents)}</span>
	</div>
</div>

{#if submit}
	<SubmitButton
		label={isFree
			? m.events_ticket_purchase_fields_get_label({
					value: quantity === 1 ? 'ticket' : `${quantity} tickets`
				})
			: m.events_ticket_purchase_fields_pay_label({ formatCents: formatCents(split.chargeCents) })}
		variant="primary"
		class="w-full"
		disabled={inDeadZone || belowFloor}
	/>
{/if}
