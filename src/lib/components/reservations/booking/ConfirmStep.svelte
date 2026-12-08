<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import type { BookerType } from '#lib/config.js';
	import {
		getReservationPricing,
		previewRecurringInstances
	} from '#lib/remote/reservations.remote.js';
	import { getFormContext } from '#lib/components/ui/Form/Form.svelte';
	import { formValue } from '#lib/components/ui/Form/form-value.js';
	import * as Form from '#lib/components/ui/Form/index.js';
	import Button from '#lib/components/ui/Button.svelte';
	import {
		clubInstant,
		formatDate,
		formatDollars,
		formatScheduleLabel,
		formatTimeRange,
		fullDate,
		toLocalDate,
		toLocalTime
	} from '#lib/utils/format.js';
	import { creditsToHours } from '#lib/config.js';
	import type { RemoteFormField } from '$app/server';

	let {
		reservation,
		fields = {},
		band = false,
		bookerType = undefined,
		submitLabel = m.reservations_booking_confirm_step_submit_label()
	}: {
		reservation?: { id: string; startsAt: Date; endsAt: Date };
		fields?: { id?: RemoteFormField<string> };
		/**
		 * A band booking its practice space. Book leaves it owed; Pay Ahead goes
		 * to the payment step, whose submit sets `payNow` (#2095).
		 */
		band?: boolean;
		/**
		 * Who is booking, so the quote uses their rate. Undefined means member
		 * terms, which is what every existing caller wants.
		 */
		bookerType?: BookerType;
		/**
		 * What the primary action is called. It names the dialog it finishes, so
		 * each caller passes its own — "Book teaching time" is not a session
		 * (#1027).
		 */
		submitLabel?: string;
	} = $props();

	const formCtx = getFormContext()!;
	// A booking can take seconds to answer: the submit shows it and takes no second press.
	const pending = $derived(formCtx.status === 'pending');

	const activeStep = $derived(reservation ? 0 : 1);

	let el: HTMLDivElement;

	function extractTimeFields(d: Date) {
		return { date: toLocalDate(d), time: toLocalTime(d) };
	}

	let pricing = $state<{
		durationHours: number;
		hourlyRateCents: number;
		totalCents: number;
		creditsApplicable: number;
		remainingCents: number;
	} | null>(null);

	// A failed quote shows an error line, not a skeleton that never resolves.
	let pricingFailed = $state(false);
	let dateLabel = $state('');
	let timeLabel = $state('');
	let recurringFrequency = $state('');
	let recurringPreview = $state<{ dates: string[]; totalInWindow: number } | null>(null);
	let scheduleLabel = $state('');

	const isRecurring = $derived(recurringFrequency !== '');

	// Booking already spends the free hours, so Pay Ahead is offered only for a
	// balance, or for a band or teaching, whose booking leaves everything owed
	// (#2095, #3025).
	const leavesOwed = $derived(band || bookerType === 'instructor');
	const showPayAhead = $derived(!!pricing && (pricing.remainingCents > 0 || leavesOwed));

	function formatPreviewDate(iso: string): string {
		return formatDate(new Date(iso));
	}

	$effect(() => {
		if (formCtx.currentStep === activeStep && el) {
			let date: string | null = null;
			let startTime: string | null = null;
			let endTime: string | null = null;

			if (reservation) {
				const start = extractTimeFields(reservation.startsAt);
				const end = extractTimeFields(reservation.endsAt);
				date = start.date;
				startTime = start.time;
				endTime = end.time;
				dateLabel = fullDate(reservation.startsAt);
				timeLabel = formatTimeRange(reservation.startsAt, reservation.endsAt);
				recurringFrequency = '';
			} else {
				const form = el.closest('form');
				if (form) {
					date = formValue(form, 'date');
					startTime = formValue(form, 'startTime');
					endTime = formValue(form, 'endTime');
					recurringFrequency = formValue(form, 'recurring') || '';
					const monthlyMode =
						(formValue(form, 'monthlyMode') as 'weekday' | 'monthday' | null) || 'weekday';
					const until = formValue(form, 'recurringUntil') || undefined;
					if (date && startTime) {
						const startIso = clubInstant(date, startTime);
						const endIso = endTime ? clubInstant(date, endTime) : startIso;
						dateLabel = fullDate(startIso);
						timeLabel = formatTimeRange(startIso, endIso);
					}

					if (recurringFrequency && date && startTime) {
						// `formatScheduleLabel` matches on these exact strings — they are
						// the keys `describeFrequency` produces, not the picker's labels.
						const freqLabel =
							recurringFrequency === 'weekly'
								? 'Weekly'
								: recurringFrequency === 'biweekly'
									? 'Every other week'
									: 'Monthly';
						scheduleLabel = formatScheduleLabel(
							freqLabel,
							clubInstant(date, startTime),
							monthlyMode
						);
						recurringPreview = null;
						previewRecurringInstances({
							date,
							startTime,
							frequency: recurringFrequency as 'weekly' | 'biweekly' | 'monthly',
							monthlyMode,
							until
						}).then((result) => {
							recurringPreview = result;
						});
					}
				}
			}

			if (date && startTime && endTime) {
				pricing = null;
				pricingFailed = false;
				getReservationPricing({
					date,
					startTime,
					endTime,
					bookerType,
					reservationId: reservation?.id
				}).then(
					(result) => {
						pricing = result;
					},
					() => {
						pricingFailed = true;
					}
				);
			}
		}
	});
</script>

<div bind:this={el}>
	<Form.Step>
		{#if reservation && fields.id}
			<input {...fields.id.as('hidden', reservation.id)} />
		{/if}

		<div class="rounded-lg border border-base-300 bg-base-200/50 px-4 py-3">
			{#if dateLabel}
				<p class="font-medium" data-testid="confirm-slot">{dateLabel}</p>
				<p class="text-muted">{timeLabel}</p>
			{:else}
				<div class="h-5 w-48 skeleton"></div>
			{/if}
		</div>

		{#if pricingFailed}
			<p class="py-2 text-sm text-error" data-testid="confirm-pricing-error">
				{m.reservations_booking_confirm_step_pricing_failed_text()}
			</p>
		{:else if !pricing}
			<div class="flex justify-between py-2">
				<div class="h-5 w-32 skeleton"></div>
				<div class="h-5 w-16 skeleton"></div>
			</div>
		{:else}
			<!--
				A description list, and each figure named: with credits applied the
				struck-through price and the discounted one sit adjacent, so which
				was the total and which the amount due was conveyed by position
				alone — a non-visual reader heard "$15.00 $0.00". The labels are
				`sr-only` because the strike-through already says it visually.
			-->
			{@const creditsCommitNow = pricing.creditsApplicable > 0}
			<dl class="space-y-2 py-4 text-sm" data-testid="confirm-pricing">
				<div class="flex justify-between">
					<dt>
						{m.reservations_booking_confirm_step_hr_hr_label({
							durationHours: pricing.durationHours,
							formatDollars: formatDollars(pricing.hourlyRateCents)
						})}
					</dt>
					{#if creditsCommitNow}
						<dd>
							<span class="line-through opacity-60">
								<span class="sr-only">
									{m.reservations_booking_confirm_step_before_free_hours_text()}
								</span>${formatDollars(pricing.totalCents)}
							</span>
							<span class="ml-1 font-medium text-success">
								<span class="sr-only">
									{m.reservations_booking_confirm_step_pay_text()}
								</span>${formatDollars(pricing.remainingCents)}
							</span>
						</dd>
					{:else}
						<dd>${formatDollars(pricing.totalCents)}</dd>
					{/if}
				</div>
				{#if pricing.creditsApplicable > 0}
					{@const freeHours = creditsToHours(pricing.creditsApplicable)}
					<div class="flex justify-between text-success">
						<dt>{m.reservations_booking_confirm_step_free_hours_applied_label()}</dt>
						<dd>
							−{freeHours}
							{freeHours === 1
								? m.reservations_booking_confirm_step_hr_text()
								: m.reservations_booking_confirm_step_hrs_text()}
						</dd>
					</div>
				{/if}
			</dl>
		{/if}

		{#if isRecurring}
			<div class="mt-2 rounded-lg border border-base-300 bg-base-200/50 px-4 py-3">
				{#if scheduleLabel}
					<p class="text-sm font-medium">{scheduleLabel}</p>
				{/if}
				<div class="mt-2">
					<p class="mb-1 text-subtle font-medium">
						{m.reservations_booking_confirm_step_upcoming_instances_text()}
					</p>
					{#if !recurringPreview}
						<div class="space-y-1">
							{#each Array(3), i (i)}
								<div class="h-4 w-36 skeleton rounded"></div>
							{/each}
						</div>
					{:else if recurringPreview.dates.length === 0}
						<p class="text-subtle">
							{m.reservations_booking_confirm_step_no_upcoming_instances_next_text()}
						</p>
					{:else}
						<ul class="space-y-0.5 text-xs">
							{#each recurringPreview.dates as iso, i (i)}
								<li class="opacity-70">{formatPreviewDate(iso)}</li>
							{/each}
						</ul>
						{#if recurringPreview.totalInWindow > recurringPreview.dates.length}
							<p class="mt-1 text-xs opacity-50">
								{m.reservations_booking_confirm_step_more_text({
									value: recurringPreview.totalInWindow - recurringPreview.dates.length
								})}
							</p>
						{/if}
					{/if}
				</div>
				<p class="mt-2 text-xs opacity-50">
					{m.reservations_booking_confirm_step_future_instances_generated_text()}
				</p>
			</div>
		{/if}

		{#if band}
			<!-- Worth saying out loud: two bandmates opening this dialog for the
			     same slot can see different prices, because credits are keyed to
			     `createdByUserId` and a band has no balance of its own. Unexplained
			     that reads as a bug. -->
			<p class="text-subtle" data-testid="band-credit-note">
				{m.reservations_booking_confirm_step_bands_don_t_have_their_text()}
				{#if pricing && pricing.creditsApplicable > 0}
					{@const freeHours = creditsToHours(pricing.creditsApplicable)}
					{m.reservations_booking_confirm_step_hrs_own_free_hours_apply_text({ freeHours })}
				{:else}{m.reservations_booking_confirm_step_s_booked_name_have_no_text()}{/if}
			</p>
		{/if}

		<div class="flex justify-end gap-2 pt-2">
			{#if formCtx.currentStep > 0}
				<Button type="button" variant="ghost" onclick={() => formCtx.back()}>
					{m.reservations_booking_confirm_step_back_label()}
				</Button>
			{/if}
			{#if band}
				<Button type="submit" variant="primary" disabled={pending}>
					{#if pending}<span class="loading loading-sm loading-spinner"></span>{/if}
					{m.reservations_booking_confirm_step_book_session_label()}
				</Button>
				{#if showPayAhead}
					<Button type="button" variant="ghost" onclick={() => formCtx.next()}>
						{m.reservations_booking_confirm_step_pay_ahead_label()}
					</Button>
				{/if}
			{:else}
				<!-- Native submit: the button's name/value sets skipPayment only when
				     it's the submitter. Named for the dialog it finishes, and primary
				     even beside Pay Ahead — booking is the action, paying early is the
				     option (#1027). -->
				<Button
					{...formCtx.fields.skipPayment.as('submit', 'on')}
					variant="primary"
					disabled={pending}
				>
					{#if pending}<span class="loading loading-sm loading-spinner"></span>{/if}
					{submitLabel}
				</Button>
				{#if showPayAhead}
					<Button type="button" variant="ghost" onclick={() => formCtx.next()}>
						{m.reservations_booking_confirm_step_pay_ahead_label()}
					</Button>
				{/if}
			{/if}
		</div>
	</Form.Step>
</div>
