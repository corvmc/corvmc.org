<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { resolve } from '$app/paths';
	import PageHeader from '#lib/components/ui/PageHeader.svelte';
	import PageContent from '#lib/components/ui/PageContent.svelte';
	import DataList from '#lib/components/ui/DataList.svelte';
	import Table from '#lib/components/ui/Table.svelte';
	import FilterBar from '#lib/components/ui/FilterBar.svelte';
	import Select from '#lib/components/ui/Form/Select.svelte';
	import Badge from '#lib/components/ui/Badge.svelte';
	import RestoreMediaAction from '#lib/components/actions/RestoreMediaAction.svelte';
	import RemoveMediaAction from '#lib/components/actions/RemoveMediaAction.svelte';
	import { urlState, oneOf, positiveInt } from '#lib/urlState.svelte.js';
	import { getMediaLibrary } from '#lib/remote/media.remote.js';
	import { formatDateShortYear } from '#lib/utils/format.js';
	import type { MediaSlot } from '#lib/server/db/schema/media.js';

	const f = urlState(resolve('staff/media'), {
		source: oneOf(['', 'cmc', 'bands'] as const, ''),
		state: oneOf(['', 'attached', 'removed'] as const, ''),
		page: positiveInt(1)
	});

	const result = $derived(
		getMediaLibrary({
			source: f.source || undefined,
			state: f.state || undefined,
			page: f.page
		})
	);

	const slotLabels: Partial<Record<MediaSlot, () => string>> = {
		poster: m.staff_media_slot_poster_text,
		gallery: m.staff_media_slot_gallery_text,
		hero: m.staff_media_slot_hero_text,
		avatar: m.staff_media_slot_avatar_text,
		rider: m.staff_media_slot_rider_text,
		stage_plot: m.staff_media_slot_stage_plot_text
	};

	function parentHref(source: 'cmc' | 'bands', id: string) {
		return source === 'cmc' ? resolve(`staff/events/${id}`) : resolve(`staff/bands/${id}`);
	}
</script>

<PageHeader title={m.staff_media_title()} subtitle={m.staff_media_body()} />

<PageContent>
	<FilterBar
		activeCount={(f.source ? 1 : 0) + (f.state ? 1 : 0)}
		onclear={() => {
			f.source = '';
			f.state = '';
			f.page = 1;
		}}
	>
		<Select
			size="sm"
			aria-label={m.staff_media_source_label()}
			value={f.source}
			onchange={(e: Event) => {
				f.source = (e.currentTarget as HTMLSelectElement).value as typeof f.source;
				f.page = 1;
			}}
		>
			<option value="">{m.staff_media_all_sources_label()}</option>
			<option value="cmc">{m.staff_media_cmc_label()}</option>
			<option value="bands">{m.staff_media_bands_label()}</option>
		</Select>
		<Select
			size="sm"
			aria-label={m.staff_media_state_label()}
			value={f.state}
			onchange={(e: Event) => {
				f.state = (e.currentTarget as HTMLSelectElement).value as typeof f.state;
				f.page = 1;
			}}
		>
			<option value="">{m.staff_media_any_state_label()}</option>
			<option value="attached">{m.staff_media_attached_label()}</option>
			<option value="removed">{m.staff_media_removed_label()}</option>
		</Select>
	</FilterBar>

	<DataList
		{result}
		emptyTitle={m.staff_media_empty_title()}
		empty={m.staff_media_empty_body()}
		onpage={(p) => (f.page = p)}
	>
		{#snippet children(rows)}
			<!-- A table: a row is a picture and seven facts, so no card layout reads better. -->
			<Table>
				{#snippet head()}
					<th class="w-px"><span class="sr-only">{m.staff_media_preview_label()}</span></th>
					<th class="cell-primary">{m.staff_media_used_on_label()}</th>
					<th class="col-support">{m.staff_media_slot_label()}</th>
					<th>{m.staff_media_state_label()}</th>
					<th class="whitespace-nowrap">{m.staff_media_date_label()}</th>
					<th class="col-support">{m.staff_media_removed_by_label()}</th>
					<th class="col-support whitespace-nowrap">{m.staff_media_kept_until_label()}</th>
					<th class="w-px"><span class="sr-only">{m.staff_media_actions_label()}</span></th>
				{/snippet}
				{#each rows as row (row.id)}
					<tr>
						<td class="w-px">
							{#if row.url && row.contentType.startsWith('image/')}
								<img
									src={row.url}
									alt={row.altText ?? ''}
									class="size-12 rounded object-cover"
									loading="lazy"
								/>
							{/if}
						</td>
						<td class="cell-primary">
							{#if row.parentLabel}
								<a class="font-medium link-hover" href={parentHref(row.source, row.parentId)}>
									{row.parentLabel}
								</a>
							{:else}
								<span class="text-base-content/60">{m.staff_media_deleted_parent_text()}</span>
							{/if}
						</td>
						<td class="col-support whitespace-nowrap">{slotLabels[row.slot]?.() ?? row.slot}</td>
						<td>
							<Badge variant={row.state === 'removed' ? 'warning' : 'success'}>
								{row.state === 'removed'
									? m.staff_media_removed_label()
									: m.staff_media_attached_label()}
							</Badge>
						</td>
						<td class="whitespace-nowrap">{formatDateShortYear(row.at)}</td>
						<td class="col-support">{row.removedBy ?? '—'}</td>
						<td class="col-support whitespace-nowrap">
							{row.sweepAfter ? formatDateShortYear(row.sweepAfter) : '—'}
						</td>
						<td class="w-px whitespace-nowrap">
							{#if row.state === 'attached' && row.parentLabel}
								<RemoveMediaAction attachmentId={row.id} parent={row.parentLabel} />
							{:else if row.state === 'removed' && row.parentLabel}
								<RestoreMediaAction removalId={row.id} parent={row.parentLabel} />
							{/if}
						</td>
					</tr>
				{/each}
			</Table>
		{/snippet}
	</DataList>
</PageContent>
