<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { resolve } from '$app/paths';
	import { pageTitle } from '#lib/config.js';
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';
</script>

<!-- Reads nothing and names no one: the page is the same for a member's address and a stranger's. -->
<svelte:head>
	<title>{pageTitle('Thank you')}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<div class="mx-auto max-w-xl space-y-6 px-4 py-12">
	<h1 class="text-3xl font-bold">{m.public_gift_thanks_title()}</h1>
	<Alert type="success">{m.public_gift_thanks_body()}</Alert>
	<Button variant="primary" href={resolve('')}>{m.public_gift_thanks_home_label()}</Button>
</div>
