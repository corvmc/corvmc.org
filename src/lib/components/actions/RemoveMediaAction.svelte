<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import Action from '../ui/Action.svelte';
	import type { ButtonSize, ButtonVariant } from '../ui/Button.svelte';
	import { refreshAll } from '$app/navigation';
	import { removeMedia } from '#lib/remote/media.remote.js';

	let {
		attachmentId,
		parent,
		variant = 'ghost',
		size = 'xs',
		class: className = 'text-error',
		onsuccess,
		...rest
	}: {
		/** The `media_attachment` row to detach. */
		attachmentId: string;
		/** What the file is on: an event title or band name. */
		parent: string;
		variant?: ButtonVariant;
		size?: ButtonSize;
		class?: string;
		onsuccess?: () => void;
		[key: string]: unknown;
	} = $props();

	// One instance per row: a table lists many, and one remote form attaches at one site.
	const instance = $derived(removeMedia.for(attachmentId));
	const fields = $derived(instance.fields);
</script>

<Action
	action={instance}
	label={m.actions_remove_media_label()}
	modalTitle={m.actions_confirm_title()}
	successToast={m.actions_remove_media_success_toast()}
	{variant}
	{size}
	class={className}
	onsuccess={onsuccess ?? (() => refreshAll())}
	{...rest}
>
	{#snippet form()}
		<input {...fields.attachmentId.as('hidden', attachmentId)} />
		<p class="py-4">{m.actions_remove_media_text({ parent })}</p>
	{/snippet}
</Action>
