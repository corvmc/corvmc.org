<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import DoorCode from '#lib/components/reservations/DoorCode.svelte';
	import Action from '#lib/components/ui/Action.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import {
		CancelReservationAction,
		ConfirmWaitlistedAction
	} from '#lib/components/actions/index.js';
	import ReservationCardShell from '#lib/components/reservations/ReservationCardShell.svelte';
	import ReservationSummary from '#lib/components/reservations/ReservationSummary.svelte';
	import type { Reservation } from '#lib/server/db/schema.js';
	import { resolve } from '$app/paths';
	import { memberPayAction, reservationTrack } from '#lib/utils/reservation-actions.js';
	import { payForReservation } from '#lib/remote/reservations.remote.js';

	let {
		reservation,
		onchange
	}: {
		reservation: Reservation & {
			payableWithCredits?: boolean;
			codeWithheld?: boolean;
			/** A booking before this one runs into its early-open minutes until then. */
			bookedUntil?: Date | null;
			/** The band a group booking is for. */
			groupName?: string | null;
			/** A tour has no cancel, pay or door code: it goes with its booking. */
			isTour?: boolean;
		};
		onchange?: () => void;
	} = $props();

	let isPast = $derived(reservation.startsAt.getTime() <= Date.now());
	let payAction = $derived(reservation.isTour ? null : memberPayAction(reservation));
	// Settles from free hours alone, so it stands in for the pay link.
	let withCredits = $derived(reservation.payableWithCredits === true);
	const creditPay = $derived(payForReservation.for(reservation.id));
</script>

<ReservationCardShell
	startsAt={reservation.startsAt}
	ended={reservation.endsAt.getTime() < Date.now()}
	track={reservationTrack(reservation)}
>
	<a
		href={resolve('/member/reservations/[id]', { id: reservation.id })}
		class="block hover:bg-base-200/40"
	>
		<ReservationSummary {reservation} class="space-y-1 p-2 px-3" />
		{#if reservation.isTour}
			<p class="px-3 pb-1">
				<span class="badge badge-sm" data-testid="tour-booking">
					{m.member_reservations_tour_badge_text()}
				</span>
			</p>
		{:else if reservation.bookerType === 'instructor'}
			<p class="px-3 pb-1">
				<span class="badge badge-sm" data-testid="teaching-booking">
					{m.member_reservations_teaching_badge_text()}
				</span>
			</p>
		{:else if reservation.groupName}
			<p class="px-3 pb-1">
				<span class="badge badge-sm" data-testid="group-booking">{reservation.groupName}</span>
			</p>
		{/if}
		{#if reservation.notes}
			<!-- The one thing that tells an old booking apart from the fortnightly
			     ones either side of it. It was on the detail page only, so a member
			     searching their history for "Recording session" found nothing (#904). -->
			<p class="line-clamp-2 px-3 pb-1 text-subtle">{reservation.notes}</p>
		{/if}
		{#if reservation.status === 'confirmed' && reservation.codeWithheld}
			<!-- The remote held the code for a fee owed (#2874); the detail page
			     this links to says which and offers Message staff. -->
			<p class="px-3 pb-1 text-sm text-warning" data-testid="door-code-held">
				{m.member_reservations_reservation_card_door_code_held_text()}
			</p>
		{:else if reservation.status === 'confirmed' && reservation.lockCode}
			<p class="px-3 pb-1 text-sm">
				{#if reservation.lockSyncedAt}
					{m.member_reservations_reservation_card_door_code_text()}
					<DoorCode
						code={reservation.lockCode}
						startsAt={reservation.startsAt}
						endsAt={reservation.endsAt}
						bookedUntil={reservation.bookedUntil}
						size="sm"
					/>
				{:else}
					<!-- Issued, but the lock has not confirmed it. Showing the digits
					     here would be a promise we cannot keep; the detail page has
					     the break-glass code once they are due in. -->
					<span class="text-muted">
						{m.member_reservations_reservation_card_door_code_pending_text()}
					</span>
				{/if}
			</p>
		{/if}
	</a>
	{#snippet actions()}
		{#if reservation.isTour}
			<!-- Nothing to do: a tour is cancelled with its booking. -->
		{:else if !isPast && ['waitlisted', 'confirmed'].includes(reservation.status)}
			<CancelReservationAction
				{reservation}
				onsuccess={onchange}
				variant="error"
				size="md"
				outline
			/>
			{#if reservation.status === 'waitlisted' && reservation.waitlistNotifiedAt}
				<ConfirmWaitlistedAction {reservation} onsuccess={onchange} variant="success" size="md" />
			{/if}
		{/if}
		{#if withCredits}
			<Action
				action={creditPay}
				label={m.member_reservations_reservation_card_label()}
				modalTitle={m.member_reservations_reservation_card_title()}
				submitLabel={m.member_reservations_reservation_card_label()}
				successToast={m.member_reservations_reservation_card_success_toast()}
				variant="primary"
				onsuccess={onchange}
			>
				{#snippet form()}
					<input {...creditPay.fields.id.as('hidden', reservation.id)} />
					<input {...creditPay.fields.skipPayment.as('hidden', 'on')} />
					<p>{m.member_reservations_reservation_card_uses_free_hours_nothing_text()}</p>
				{/snippet}
			</Action>
		{:else if payAction}
			<!-- Outside the !isPast gate: a balance is still owed once the session
			     has ended (#1952). The amount is already in the body (#1783). -->
			<Button
				href={resolve('/member/reservations/[id]/pay', { id: reservation.id })}
				variant="primary"
				outline
			>
				{m.member_pay_online_label()}
			</Button>
		{/if}
	{/snippet}
</ReservationCardShell>
