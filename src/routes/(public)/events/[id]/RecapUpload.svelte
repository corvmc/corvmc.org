<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import InfoCard from '#lib/components/ui/InfoCard.svelte';
	import Form from '#lib/components/ui/Form/Form.svelte';
	import FormField from '#lib/components/ui/Form/FormField.svelte';
	import SubmitButton from '#lib/components/ui/Form/SubmitButton.svelte';
	import { uploadEventPhotos } from '#lib/remote/event-photos.remote.js';

	let {
		eventId,
		recap
	}: {
		eventId: string;
		recap: { closedReason: string | null; remaining: number; maxPerUpload: number };
	} = $props();

	const uploadForm = uploadEventPhotos.for('public');
	const uploadFields = uploadForm.fields;
</script>

<!-- A volunteer photographer's way in (#1398). The recap text card sits beside
     it (#2544); captions, alt text and removal stay on the staff event page. -->
<InfoCard title={m.public_events_id_recap_upload_title()} state="{recap.remaining} left">
	{#if recap.closedReason}
		<p class="text-muted">{recap.closedReason}</p>
	{:else if recap.remaining === 0}
		<p class="text-muted">{m.public_events_id_recap_upload_event_s_recap_full_text()}</p>
	{:else}
		<Form
			remote={uploadForm}
			enctype="multipart/form-data"
			successToast={m.public_events_id_recap_upload_success_toast()}
		>
			<input {...uploadFields.eventId.as('hidden', eventId)} />
			<FormField
				field={uploadFields.photos}
				label={m.public_photos_label()}
				description={m.public_events_id_recap_upload_description_body({
					maxPerUpload: recap.maxPerUpload
				})}
			>
				{#snippet input(id)}
					<input
						{...uploadFields.photos.as('file multiple')}
						{id}
						accept="image/jpeg,image/png,image/webp"
						class="file-input w-full"
					/>
				{/snippet}
			</FormField>
			<SubmitButton label={m.public_events_id_recap_upload_upload_label()} />
		</Form>
	{/if}
</InfoCard>
