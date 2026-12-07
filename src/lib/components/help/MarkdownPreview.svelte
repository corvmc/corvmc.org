<script lang="ts">
	import '#lib/prose.css';
	import { renderMarkdown } from '#lib/utils/markdown.js';

	let { content }: { content: string } = $props();

	let html = $derived(renderMarkdown(content));
</script>

<div class="prose-sm prose max-w-none">
	<!-- eslint-disable-next-line svelte/no-at-html-tags -- trusted/sanitized HTML (markdown render) -->
	{@html html}
</div>
