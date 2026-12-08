<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { resolve } from '$app/paths';
	import { pageTitle } from '#lib/config.js';
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';
</script>

<!-- Names no member and reads nothing: a gifter lands here from Stripe, and the link may have been turned off since. -->
<svelte:head>
	<title>{pageTitle('Thank you')}</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<div class="mx-auto max-w-xl space-y-6 px-4 py-12">
	<h1 class="text-3xl font-bold">{m.public_gift_thanks_title()}</h1>
	<Alert type="success">{m.public_gift_thanks_body()}</Alert>
	<Button variant="primary" href={resolve('')}>{m.public_gift_thanks_home_label()}</Button>
</div>
