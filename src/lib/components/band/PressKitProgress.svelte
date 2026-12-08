<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import Card from '#lib/components/ui/Card/Card.svelte';
	import CardBody from '#lib/components/ui/Card/CardBody.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import { IconCheck, IconCircle, IconLock } from '@tabler/icons-svelte';
	import { resolve } from '$app/paths';
	import { withHash } from '#lib/utils/with-query.js';
	import type { EpkSection } from '#lib/server/band/epk-completeness.js';

	/**
	 * The ladder, as a named destination rather than a percentage.
	 *
	 * `compact` is the dashboard's form — a count and the single next thing. The
	 * full form enumerates every rung, which is the point: LinkedIn's profile
	 * strength works because the target has a name and the missing pieces are
	 * listed, and "68% complete" tells a band nothing it can act on.
	 */
	let {
		slug,
		sections,
		done,
		total,
		next,
		compact = false
	}: {
		slug: string;
		sections: EpkSection[];
		done: number;
		total: number;
		next: EpkSection | null;
		compact?: boolean;
	} = $props();

	// Opens at the field the rung asks for, not the top of its page.
	const href = (section: EpkSection) =>
		section.anchor
			? withHash(resolve(section.route, { slug }), section.anchor)
			: resolve(section.route, { slug });

	const premiumSections = $derived(sections.filter((s) => s.tier === 'premium'));
	const freeSections = $derived(sections.filter((s) => s.tier === 'free'));
</script>

<Card>
	<CardBody>
		<div class="flex flex-wrap items-center justify-between gap-3">
			<div>
				<h2 class="font-semibold">{m.band_press_kit_progress_press_kit_title()}</h2>
				<p class="text-muted text-sm">
					{m.band_press_kit_progress_pieces_text({ done, total })}
					{#if next}{m.band_press_kit_progress_next_text({
							label: next.label
						})}{:else}{m.band_press_kit_progress_ready_send_text()}{/if}
				</p>
			</div>
			{#if compact}
				<Button href={href(next ?? sections[0])} variant="default" size="sm" outline>
					{next ? m.band_press_kit_progress_finish_label() : m.band_press_kit_progress_view_label()}
				</Button>
			{/if}
		</div>

		<progress
			class="progress w-full"
			value={done}
			max={total}
			aria-label={m.band_press_kit_progress_aria_label()}
		></progress>

		{#if !compact}
			<ul class="mt-2 grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-2">
				{#each freeSections as section (section.key)}
					<li class="flex items-start gap-2 py-1 text-sm">
						{#if section.done}
							<IconCheck size={16} class="mt-0.5 shrink-0 text-success" />
							<span>{section.label}</span>
						{:else}
							<IconCircle size={16} class="mt-0.5 shrink-0 opacity-40" />
							<span>
								<a
									href={section.anchor
										? withHash(resolve(section.route, { slug }), section.anchor)
										: resolve(section.route, { slug })}
									class="link"
								>
									{section.label}
								</a>
								<span class="block text-muted text-xs">{section.hint}</span>
							</span>
						{/if}
					</li>
				{/each}
			</ul>

			<!-- The rungs a band site adds. Absent rather than locked when there are
			     none, because a ladder that simply ends reads better than a teaser. -->
			{#if premiumSections.length > 0}
				<div class="mt-3 border-t pt-3">
					<p class="mb-1 text-muted text-xs">{m.band_press_kit_progress_with_band_site_text()}</p>
					<ul class="grid grid-cols-1 gap-x-6 sm:grid-cols-2">
						{#each premiumSections as section (section.key)}
							<li class="flex items-start gap-2 py-1 text-sm">
								{#if section.done}
									<IconCheck size={16} class="mt-0.5 shrink-0 text-success" />
								{:else}
									<IconLock size={16} class="mt-0.5 shrink-0 opacity-40" />
								{/if}
								<span class:opacity-60={!section.done}>{section.label}</span>
							</li>
						{/each}
					</ul>
				</div>
			{/if}
		{/if}
	</CardBody>
</Card>
