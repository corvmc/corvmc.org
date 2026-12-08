<!--
	Test harness for RiderElementsEditor: the editor mutates its rows in place, so
	they need to be `$state` the way `RiderCorner` holds them.
-->
<script lang="ts">
	import type { RemoteFormField, RemoteFormFieldValue } from '$app/server';
	import type { RiderElementRowState } from '#lib/types/rider.js';
	import RiderElementsEditor from './RiderElementsEditor.svelte';

	let {
		initial,
		field
	}: { initial: RiderElementRowState[]; field: RemoteFormField<RemoteFormFieldValue> } = $props();
	// svelte-ignore state_referenced_locally
	let elements = $state(initial);
</script>

<RiderElementsEditor bind:elements roster={[]} {field} idPrefix="spec" />
