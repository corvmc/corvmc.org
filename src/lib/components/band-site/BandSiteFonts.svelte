<script lang="ts">
	// Only the faces and weights the themes name, latin subset, from our own
	// origin. A browser fetches a `@font-face` file only when a rule uses it, so
	// a band whose theme uses Oswald never downloads Lora.
	import '@fontsource/jetbrains-mono/latin-400.css';
	import '@fontsource/jetbrains-mono/latin-700.css';
	import '@fontsource/lora/latin-400.css';
	import '@fontsource/lora/latin-600.css';
	import '@fontsource/oswald/latin-400.css';
	import '@fontsource/oswald/latin-600.css';
	import '@fontsource/playfair-display/latin-600.css';
	import '@fontsource/playfair-display/latin-700.css';
	import jetbrainsMono from '@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff2?url';
	import lora from '@fontsource/lora/files/lora-latin-400-normal.woff2?url';
	import oswald from '@fontsource/oswald/files/oswald-latin-400-normal.woff2?url';
	import playfair from '@fontsource/playfair-display/files/playfair-display-latin-700-normal.woff2?url';

	// The face the theme paints first: body text for three, the headings for jazz.
	const FIRST_PAINT: Record<string, string> = {
		electronic: jetbrainsMono,
		folk: lora,
		jazz: playfair,
		metal: oswald
	};

	let { theme }: { theme?: string } = $props();

	const preload = $derived(theme ? FIRST_PAINT[theme] : undefined);
</script>

<!--
	The faces the band-site themes are built around: declared in five
	`font-family` rules and loaded by nobody, so `metal` rendered in Impact
	(#914). Mounted here rather than in the app layout so a band's audience pays
	for them and the rest of the app does not. `indie` is absent: its Inter is
	close enough to `system-ui` that a request buys nothing.
-->
<svelte:head>
	{#if preload}
		<link rel="preload" as="font" type="font/woff2" href={preload} crossorigin="anonymous" />
	{/if}
</svelte:head>
