<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import Form from '#lib/components/ui/Form/Form.svelte';
	import { Field } from '#lib/components/ui/Form/index.js';
	import SubmitButton from '#lib/components/ui/Form/SubmitButton.svelte';
	import { saveRiderStageNeeds } from '#lib/remote/rider.remote.js';

	/**
	 * One member's chair and music stand.
	 *
	 * `.for(userId)` gives each member their own form instance, so two of these
	 * on the stage plot tab share neither a pending state nor an error. The
	 * server writes only the seat rows, so saving here cannot touch a channel.
	 */
	let {
		bandId,
		userId,
		name,
		chair,
		musicStand,
		onsaved
	}: {
		bandId: string;
		userId: string;
		name: string;
		chair: boolean;
		musicStand: boolean;
		onsaved: () => void;
	} = $props();

	const remote = $derived(saveRiderStageNeeds.for(userId));
</script>

<Form
	{remote}
	guard
	successToast={m.band_slug_rider_stage_needs_saved_toast()}
	onsuccess={onsaved}
	class="flex flex-wrap items-center gap-x-6 gap-y-2"
>
	<input {...remote.fields.bandId.as('hidden', bandId)} />
	<input {...remote.fields.targetUserId.as('hidden', userId)} />
	<span class="min-w-32 text-sm font-medium">{name}</span>
	<Field
		field={remote.fields.chair}
		type="checkbox"
		checkboxLabel={m.band_slug_rider_needs_chair_checkbox()}
		value={chair}
	/>
	<Field
		field={remote.fields.musicStand}
		type="checkbox"
		checkboxLabel={m.band_slug_rider_needs_music_stand_checkbox()}
		value={musicStand}
	/>
	<SubmitButton label={m.band_slug_rider_save_stage_needs_label()} class="ml-auto" />
</Form>
