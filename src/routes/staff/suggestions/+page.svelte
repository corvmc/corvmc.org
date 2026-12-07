<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { ParaglideMessage } from '@inlang/paraglide-js-svelte';
	import SearchInput from '#lib/components/ui/Form/SearchInput.svelte';
	import PageHeader from '#lib/components/ui/PageHeader.svelte';
	import PageContent from '#lib/components/ui/PageContent.svelte';
	import DataList from '#lib/components/ui/DataList.svelte';
	import FilterBar from '#lib/components/ui/FilterBar.svelte';
	import Table from '#lib/components/ui/Table.svelte';
	import TabBar from '#lib/components/ui/TabBar.svelte';
	import Select from '#lib/components/ui/Form/Select.svelte';
	import StatusBadge from '#lib/components/ui/StatusBadge.svelte';
	import { EntityChip, EntityIdentity } from '#lib/components/ui/entity/index.js';
	import Badge from '#lib/components/ui/Badge.svelte';
	import { rowLink } from '#lib/actions/row-link.js';
	import { resolve } from '$app/paths';
	import { relativeDay } from '#lib/utils/format.js';
	import {
		suggestionCategories,
		suggestionStatuses,
		suggestionCategoryLabels,
		suggestionStatusLabels
	} from '#lib/config.js';
	import { getStaffSuggestionsQueues } from '#lib/remote/suggestions.remote.js';

	// One tab per reason a suggestion is or isn't on the board. "Needs review" is
	// the time-sensitive one: everything in it is invisible to members until
	// somebody acts.
	type TabKey = 'board' | 'review' | 'hidden';
	let tab = $state<TabKey>('board');

	let searchText = $state('');
	let categoryFilter = $state('');
	let statusFilter = $state('');
	let page = $state(1);

	let searchDebounced = $state('');
	// `pending_review` and `under_review` are two different reasons for the same
	// member-visible fact, so the review tab runs them as two queries and shows
	// them together rather than pretending they're one state.
	let baseFilters = $derived({
		search: searchDebounced || undefined,
		category: (categoryFilter || undefined) as (typeof suggestionCategories)[number] | undefined,
		status: (statusFilter || undefined) as (typeof suggestionStatuses)[number] | undefined,
		sort: 'top' as const,
		page
	});

	// One query for all three lists, and three `.then()` views off the single promise rather than
	// an await — awaiting here would suspend the page into the layout boundary's pending snippet
	// and blank it on every filter keystroke, which is what DataList exists to avoid.
	const queues = $derived(
		getStaffSuggestionsQueues({
			...baseFilters,
			visibility: tab === 'board' ? 'visible' : tab === 'hidden' ? 'hidden' : 'pending_review'
		})
	);

	const result = $derived(queues.then((q) => q.primary));
	// The second half of the review tab: `under_review` alongside `pending_review`.
	const underReview = $derived(queues.then((q) => q.underReview));
	const pendingEditsPromise = $derived(queues.then((q) => q.pendingEdits));

	const activeFilterCount = $derived(
		(searchDebounced ? 1 : 0) + (categoryFilter ? 1 : 0) + (statusFilter ? 1 : 0)
	);

	function clearFilters() {
		searchText = '';
		searchDebounced = '';
		categoryFilter = '';
		statusFilter = '';
		page = 1;
	}

	const tabs = $derived([
		{ key: 'board', label: m.staff_suggestions_board_label() },
		{ key: 'review', label: m.staff_suggestions_needs_review_label() },
		{ key: 'hidden', label: m.staff_hidden_label() }
	]);
</script>

<PageHeader title={m.staff_suggestions_title()} subtitle={m.staff_staff_body()}>
	<TabBar
		{tabs}
		active={tab}
		onchange={(k) => {
			tab = k as TabKey;
			page = 1;
		}}
	/>
</PageHeader>

<PageContent width="full">
	<FilterBar activeCount={activeFilterCount} onclear={clearFilters}>
		{#snippet search()}
			<SearchInput
				bind:value={searchText}
				placeholder={m.staff_suggestions_placeholder()}
				onsearch={(q) => {
					searchDebounced = q;
					page = 1;
				}}
			/>
		{/snippet}
		<Select
			size="sm"
			aria-label={m.staff_category_label()}
			value={categoryFilter}
			onchange={(e: Event) => {
				categoryFilter = (e.currentTarget as HTMLSelectElement).value;
				page = 1;
			}}
		>
			<option value="">{m.staff_suggestions_all_categories_label()}</option>
			{#each suggestionCategories as c (c)}
				<option value={c}>{suggestionCategoryLabels[c]}</option>
			{/each}
		</Select>
		<Select
			size="sm"
			aria-label={m.staff_status_label()}
			value={statusFilter}
			onchange={(e: Event) => {
				statusFilter = (e.currentTarget as HTMLSelectElement).value;
				page = 1;
			}}
		>
			<option value="">{m.staff_suggestions_any_status_label()}</option>
			{#each suggestionStatuses as s (s)}
				<option value={s}>{suggestionStatusLabels[s]}</option>
			{/each}
		</Select>
	</FilterBar>

	{#if tab === 'review'}
		<p class="text-muted">
			<ParaglideMessage
				message={m.staff_suggestions_nothing_here_visible_members_reported_text}
				inputs={{ staff_content_flags: m.staff_content_flags_text() }}
			>
				{#snippet a({ children })}<a class="link" href={resolve('staff/moderation/flags')}>
						{@render children?.()}
					</a>{/snippet}
			</ParaglideMessage>
		</p>
	{/if}

	<DataList
		{result}
		empty={tab === 'review'
			? m.staff_suggestions_nothing_waiting_body()
			: m.staff_suggestions_no_suggestions_found_body()}
		onpage={(p) => (page = p)}
	>
		{#snippet children(rows)}
			<Table>
				{#snippet head()}
					<th class="w-px"><span class="sr-only">{m.staff_status_label()}</span></th>
					<th>{m.staff_suggestion_label()}</th>
					<th>{m.staff_suggestions_author_label()}</th>
					<th class="col-support w-px">{m.staff_category_label()}</th>
					<th class="col-support w-px cell-num">{m.staff_votes_label()}</th>
					<th class="col-extra whitespace-nowrap">{m.staff_posted_label()}</th>
				{/snippet}
				{#each rows as s (s.id)}
					{@const href = resolve(`staff/suggestions/${s.id}`)}
					<tr class="hover cursor-pointer" use:rowLink={href}>
						<td class="w-px">
							<StatusBadge status={s.mergedIntoId ? 'merged' : s.status} />
						</td>
						<td class="cell-primary"><EntityIdentity ref={s.ref} /></td>
						<td class="min-w-0"><EntityChip ref={s.author} icon={false} /></td>
						<td class="col-support w-px whitespace-nowrap">
							<Badge size="xs" variant="ghost">
								{suggestionCategoryLabels[s.category as keyof typeof suggestionCategoryLabels] ??
									s.category}
							</Badge>
						</td>
						<td class="col-support w-px cell-num">{s.voteCount}</td>
						<td class="col-extra whitespace-nowrap">{relativeDay(s.createdAt)}</td>
					</tr>
				{/each}
			</Table>
		{/snippet}
	</DataList>

	{#if tab === 'review'}
		<svelte:boundary>
			{@const pendingEdits = await pendingEditsPromise}
			{#if pendingEdits.length > 0}
				<h2 class="text-muted font-medium">{m.staff_suggestions_edits_waiting_approval_title()}</h2>
				<!-- These sit apart from the two lists above: the suggestion itself is
		     still on the board and untouched, it's only the proposed change that
		     is waiting. -->
				<Table>
					{#snippet head()}
						<th class="w-px"><span class="sr-only">{m.staff_status_label()}</span></th>
						<th>{m.staff_suggestions_proposed_change_label()}</th>
						<th>{m.staff_suggestions_requested_by_label()}</th>
						<th class="col-extra whitespace-nowrap">{m.staff_requested_label()}</th>
					{/snippet}
					{#each pendingEdits as e (e.id)}
						{@const href = resolve(`staff/suggestions/${e.suggestionId}`)}
						<tr class="hover cursor-pointer" use:rowLink={href}>
							<td class="w-px"><StatusBadge status="pending_review" /></td>
							<td class="cell-primary">
								<EntityIdentity ref={e.ref}>
									{#snippet subtitle()}{m.staff_suggestions_was_body({
											originalTitle: e.originalTitle
										})}{/snippet}
								</EntityIdentity>
							</td>
							<td class="min-w-0"><EntityChip ref={e.requestedBy} icon={false} /></td>
							<td class="col-extra whitespace-nowrap">{relativeDay(e.createdAt)}</td>
						</tr>
					{/each}
				</Table>
			{/if}
			{#snippet failed()}
				<!-- DataList takes this rejection to the boundary. -->
			{/snippet}
		</svelte:boundary>
	{/if}

	{#if tab === 'review'}
		<h2 class="text-muted font-medium">{m.staff_suggestions_reported_pulled_from_board_title()}</h2>
		<DataList result={underReview} empty={m.staff_suggestions_no_reported_suggestions_body()}>
			{#snippet children(rows)}
				<Table>
					{#snippet head()}
						<th class="w-px"><span class="sr-only">{m.staff_status_label()}</span></th>
						<th>{m.staff_suggestion_label()}</th>
						<th>{m.staff_suggestions_author_label()}</th>
						<th class="col-support w-px cell-num">{m.staff_votes_label()}</th>
						<th class="col-extra whitespace-nowrap">{m.staff_posted_label()}</th>
					{/snippet}
					{#each rows as s (s.id)}
						{@const href = resolve(`staff/suggestions/${s.id}`)}
						<tr class="hover cursor-pointer" use:rowLink={href}>
							<td class="w-px"><StatusBadge status="under_review" /></td>
							<td class="cell-primary"><EntityIdentity ref={s.ref} /></td>
							<td class="min-w-0"><EntityChip ref={s.author} icon={false} /></td>
							<td class="col-support w-px cell-num">{s.voteCount}</td>
							<td class="col-extra whitespace-nowrap">{relativeDay(s.createdAt)}</td>
						</tr>
					{/each}
				</Table>
			{/snippet}
		</DataList>
	{/if}
</PageContent>
