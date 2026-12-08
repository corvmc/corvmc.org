<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import Action from '../ui/Action.svelte';
	import type { ButtonSize, ButtonVariant } from '../ui/Button.svelte';
	import { refreshAll } from '$app/navigation';
	import { restoreMedia } from '#lib/remote/media.remote.js';

	let {
		removalId,
		parent,
		variant = 'ghost',
		size = 'xs',
		class: className = '',
		onsuccess,
		...rest
	}: {
		/** The `media_removal` row to put back. */
		removalId: string;
		/** What the file was on: an event title or band name. */
		parent: string;
		variant?: ButtonVariant;
		size?: ButtonSize;
		class?: string;
		onsuccess?: () => void;
		[key: string]: unknown;
	} = $props();

	// One instance per row: a table lists many, and one remote form attaches at one site.
	const instance = $derived(restoreMedia.for(removalId));
	const fields = $derived(instance.fields);
</script>

<Action
	action={instance}
	label={m.actions_restore_media_label()}
	modalTitle={m.actions_confirm_title()}
	successToast={m.actions_restore_media_success_toast()}
	{variant}
	{size}
	class={className}
	onsuccess={onsuccess ?? (() => refreshAll())}
	{...rest}
>
	{#snippet form()}
		<input {...fields.removalId.as('hidden', removalId)} />
		<p class="py-4">{m.actions_restore_media_text({ parent })}</p>
	{/snippet}
</Action>
