<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import Action from '#lib/components/ui/Action.svelte';
	import { Field } from '#lib/components/ui/Form/index.js';
	import { createShow } from '#lib/remote/productions.remote.js';

	/**
	 * Open a show, then land on its console. Creating it attaches this committee
	 * to the show's project, so the console is theirs to work on from there.
	 */
	const showForm = createShow.for('group-page');
	const fields = showForm.fields;
</script>

<Action
	action={showForm}
	label={m.member_groups_slug_new_show_new_show_label()}
	modalTitle={m.member_groups_slug_new_show_modal_title()}
	submitLabel={m.member_open_label()}
	successToast={m.member_groups_slug_new_show_success_toast()}
	size="sm"
	onsuccess={(result) => {
		const eventId = (result as { eventId?: string } | undefined)?.eventId;
		// A new show lands on its Listing tab, like every new event (#3270).
		if (eventId) goto(resolve(`staff/events/${eventId}`));
	}}
>
	{#snippet form()}
		<Field
			field={fields.title}
			label={m.member_name_label()}
			description={m.member_groups_slug_new_show_description_body()}
		/>
		<Field field={fields.eventDate} type="date" label={m.member_date_label()} />
		<div class="grid grid-cols-2 gap-3">
			<Field
				field={fields.eventStartTime}
				type="time"
				label={m.member_groups_slug_new_show_starts_label()}
			/>
			<Field
				field={fields.eventEndTime}
				type="time"
				label={m.member_groups_slug_new_show_ends_label()}
			/>
		</div>
	{/snippet}
</Action>
