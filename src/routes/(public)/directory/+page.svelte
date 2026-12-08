<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { ParaglideMessage } from '@inlang/paraglide-js-svelte';
	import type { ResolvedPathname } from '$app/types';
	import Section from '#lib/components/public/Section.svelte';
	import { page } from '$app/state';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { withQuery } from '#lib/utils/with-query.js';
	import TabBar from '#lib/components/ui/TabBar.svelte';
	import Alert from '#lib/components/ui/Alert.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import EmptyState from '#lib/components/ui/EmptyState.svelte';
	import FormField from '#lib/components/ui/Form/FormField.svelte';
	import IdCard from '#lib/components/directory/IdCard.svelte';
	import IdCardCta from '#lib/components/directory/IdCardCta.svelte';
	import VinylCard from '#lib/components/directory/VinylCard.svelte';
	import VinylCardCta from '#lib/components/directory/VinylCardCta.svelte';
	import { getPublicDirectoryPage } from '#lib/remote/directory.remote.js';
	import { hashIndex } from '#lib/utils/patterns.js';
	import {
		BAND_COLORS,
		genreFacets,
		matchesGenre,
		matchesSearch,
		sortRows,
		directorySortOptions,
		type DirectorySort
	} from '#lib/utils/directory-browse.js';

	type Tab = 'bands' | 'musicians';

	/** Cards rendered before "Show more" appears. */
	const PAGE_SIZE = 24;

	// Everything seeded from the URL, and the effect mirroring it back, is declared
	// above the top-level await below. Declarations that follow one are
	// async-gated, so they don't exist yet during the first render, and an effect
	// created there can be stranded (#2224). `url-mirror.spec.ts` holds the line.

	// Bands are the public front door, so they're the default and the clean URL;
	// musicians carry `?tab=musicians`. Read from the URL rather than mirrored
	// into it, because the tabs are real links and the URL is the authority.
	// Validate-then-fallback so a junk `?tab=` renders bands, not nothing.
	const tab = $derived<Tab>(
		page.url.searchParams.get('tab') === 'musicians' ? 'musicians' : 'bands'
	);

	// Search and genre are local state, not read back out of `page.url`: deriving
	// them from the URL puts the input a navigation behind the keystroke. Seeded
	// once here, mirrored back by the effect below.
	const initial = page.url.searchParams;
	let searchText = $state(initial.get('q') ?? '');
	let genre = $state(initial.get('genre') ?? '');
	let sort = $state<DirectorySort>('newest');

	/** Shared by the tab links and the URL mirror, so they can't disagree. */
	function directoryHref(target: Tab, q: string, g: string): ResolvedPathname {
		// Pairs rather than URLSearchParams — the lint rule bans mutable instances
		// of it — and defaults are simply left out so a clean view has a clean URL.
		const pairs: [string, string][] = [];
		if (target === 'musicians') pairs.push(['tab', 'musicians']);
		if (q.trim()) pairs.push(['q', q.trim()]);
		if (g) pairs.push(['genre', g]);

		const search = pairs.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
		return withQuery(resolve('directory'), search);
	}

	// Writes the URL, never state — `searchText` and `genre` stay the source of
	// truth. `goto(..., { replace: true })` rather than a shallow `goto`: the
	// latter only rewrites the address bar, and the router then overwrites that
	// entry with its own record on the next navigation. Debounced so typing a
	// word costs one rewrite rather than one per character, and `reset: false` so
	// the rewrite doesn't yank the caret out of the search box mid-word.
	$effect(() => {
		// `tab` is read from the URL here, deliberately. Mirroring a state copy of
		// it would re-push the tab you just left the instant you pressed Back.
		const href = directoryHref(tab, searchText, genre);
		const timer = setTimeout(() => {
			if (location.pathname + location.search !== href) {
				void goto(href, { replace: true, reset: false });
			}
		}, 300);
		return () => clearTimeout(timer);
	});

	// One unfiltered payload; searching and faceting happen in the browser. See
	// $lib/utils/directory-browse for why, and for what to do if that stops
	// being the right trade.
	const pageData = $derived(await getPublicDirectoryPage());
	const data = $derived(pageData.directory);
	const user = $derived(pageData.viewer);
	const visibility = $derived(pageData.visibility);
	// Missing for either reason: not public, or nothing on the profile yet.
	const profileIsIncomplete = $derived(user && visibility === 'public' && !pageData.complete);
	const profileIsHidden = $derived(user && visibility !== 'public');

	const members = $derived(data.members);
	const bands = $derived(data.bands);

	function matching<T extends { name: string; genres?: string[] }>(rows: T[]): T[] {
		return sortRows(
			rows.filter((r) => matchesSearch(r, searchText) && matchesGenre(r, genre)),
			sort
		);
	}

	const bandMatches = $derived(matching(bands));
	const musicianMatches = $derived(matching(members));
	const matchCount = $derived(tab === 'bands' ? bandMatches.length : musicianMatches.length);

	// Facets come off the search-filtered but genre-*un*filtered set, so every
	// chip on offer still leads somewhere.
	const searched = $derived(
		(tab === 'bands' ? bands : members).filter((r) => matchesSearch(r, searchText))
	);
	const facets = $derived(genreFacets(searched));
	// Keep the selected genre clickable even when this tab doesn't otherwise
	// offer it, or there'd be no way to switch it off.
	const chips = $derived(genre && !facets.includes(genre) ? [genre, ...facets] : facets);

	// The "Show more" window collapses whenever the listed set changes. Derived
	// off a key rather than reset from an effect, so it can never lag the filters
	// by a frame or expand the tab you just switched to.
	const listKey = $derived(`${tab}\u0000${searchText}\u0000${genre}`);
	let expandedTo = $state(PAGE_SIZE);
	let expandedFor = $state('');
	const limit = $derived(expandedFor === listKey ? expandedTo : PAGE_SIZE);
	// Sliced per tab rather than off a shared `filtered`: a union of band and
	// member rows loses every field that isn't common to both.
	const visibleBands = $derived(bandMatches.slice(0, limit));
	const visibleMusicians = $derived(musicianMatches.slice(0, limit));
	const remaining = $derived(Math.max(0, matchCount - limit));

	function showMore() {
		expandedTo = limit + PAGE_SIZE;
		expandedFor = listKey;
	}

	const hasFilters = $derived(searchText.trim() !== '' || genre !== '');

	function clearFilters() {
		searchText = '';
		genre = '';
	}

	function toggleGenre(value: string) {
		genre = genre === value ? '' : value;
	}

	// Keyed on the band id, not the loop index: an index-keyed colour reshuffles
	// every card in the grid as soon as a filter narrows the list.
	function bandColor(id: string): string {
		return BAND_COLORS[hashIndex(id, BAND_COLORS.length)];
	}
</script>

<svelte:head>
	<title>{m.public_directory_directory_corvallis_music_collective_title()}</title>
	<meta name="description" content="Bands and musicians in the Corvallis Music Collective." />
</svelte:head>

{#snippet empty(singular: string, plural: string, total: number)}
	{#if total === 0}
		<EmptyState message={m.public_directory_message_body({ singular })} />
	{:else}
		<EmptyState>
			<p>{m.public_directory_no_match_search_text({ plural })}</p>
			<Button variant="ghost" size="sm" class="mt-2" onclick={clearFilters}>
				{m.public_directory_clear_filters_label()}
			</Button>
		</EmptyState>
	{/if}
{/snippet}

<Section>
	<div class="mb-8 text-center">
		<h1 class="mb-3 text-4xl font-bold tracking-tight text-cmc-navy">
			{m.public_directory_directory_title()}
		</h1>
		<p class="text-base text-fg-2">
			{m.public_directory_bands_musicians_corvallis_music_collective_text()}
		</p>
	</div>

	{#if data.failed}
		<Alert type="error">{m.public_directory_couldn_t_load_directory_right_body()}</Alert>
	{:else}
		<div class="mb-6 flex justify-center">
			<TabBar
				tabs={[
					{
						key: 'bands',
						label: m.public_bands_label(),
						badge: bandMatches.length,
						href: directoryHref('bands', searchText, genre)
					},
					{
						key: 'musicians',
						label: m.public_musicians_label(),
						badge: musicianMatches.length,
						href: directoryHref('musicians', searchText, genre)
					},
					{
						// Points at a sibling route rather than a `?tab=`: the reader and
						// the columns both differ. TabBar renders an <a> in URL mode, so
						// cross-route tabs compose with no shared state.
						key: 'instructors',
						label: m.public_teachers_label(),
						href: resolve('directory/instructors')
					}
				]}
				active={tab}
			/>
		</div>

		<div class="mb-10 flex flex-col items-center gap-3">
			<FormField
				type="text"
				name="q"
				label={m.public_search_label()}
				class="w-full max-w-sm"
				placeholder={tab === 'bands'
					? m.public_directory_search_bands_by_name_placeholder()
					: m.public_directory_search_musicians_by_name_placeholder()}
				bind:value={searchText}
			/>
			<FormField
				type="select"
				name="sort"
				label={m.public_directory_sort_label()}
				class="w-full max-w-sm"
				options={directorySortOptions}
				bind:value={sort}
			/>

			{#if chips.length > 0}
				<div class="flex flex-wrap justify-center gap-1">
					{#each chips as value, i (i)}
						<Button
							variant="default"
							size="xs"
							class={genre === value ? 'btn-primary' : 'btn-ghost'}
							aria-pressed={genre === value}
							onclick={() => toggleGenre(value)}
						>
							{value}
						</Button>
					{/each}
				</div>
			{/if}

			{#if hasFilters}
				<Button variant="ghost" size="xs" onclick={clearFilters}>
					{m.public_directory_clear_filters_label()}
				</Button>
			{/if}
		</div>

		{#if tab === 'bands'}
			{#if matchCount === 0}
				{@render empty('band', 'bands', bands.length)}
			{:else}
				<!-- Its own container: these pages do not use `PageContent`, which is
				     what supplies the `@container` the gallery tiers measure (#1036). -->
				<div class="@container">
					<div class="grid-gallery-tight">
						{#each visibleBands as b (b.id)}
							<VinylCard
								href="/directory/bands/{b.slug}"
								id={b.id}
								name={b.name}
								avatarUrl={b.avatarUrl}
								tagline={b.tagline}
								genres={b.genres}
								lookingForMembers={b.lookingForMembers}
								color={bandColor(b.id)}
							/>
						{/each}
						{#if !user && remaining === 0}<VinylCardCta />{/if}
					</div>
				</div>
			{/if}
		{:else if matchCount === 0}
			{@render empty('musician', 'musicians', members.length)}
		{:else}
			<div class="@container">
				<div class="grid-gallery">
					{#each visibleMusicians as member (member.id)}
						<IdCard
							href="/directory/members/{member.id}"
							name={member.name}
							image={member.image}
							pronouns={member.pronouns}
							tagline={member.tagline}
							instruments={member.instruments}
							genres={member.genres}
							bands={member.bands}
							lookingForBand={member.lookingForBand}
							availableForHire={member.availableForHire}
							teachesLessons={member.teachesLessons}
							openToCollaboration={member.openToCollaboration}
							memberSince={new Date(member.memberSince).getFullYear()}
						/>
					{/each}
					{#if !user && remaining === 0}<IdCardCta />{/if}
				</div>
			</div>
		{/if}

		{#if remaining > 0}
			<div class="mt-8 flex justify-center">
				<Button variant="default" size="sm" outline onclick={showMore}>
					{m.public_directory_show_more_left_label({ remaining })}
				</Button>
			</div>
		{/if}

		{#if profileIsHidden}
			<p class="mt-10 text-center text-sm text-fg-3">
				<ParaglideMessage
					message={visibility === 'hidden'
						? m.public_directory_don_t_see_name_profile_2_text
						: m.public_directory_don_t_see_name_profile_text}
					inputs={{}}
				>
					{#snippet strong({ children })}<strong>
							{@render children?.()}
						</strong>{/snippet}{#snippet a({ children })}<a
							href={resolve('member/directory')}
							class="text-cmc-teal underline"
						>
							{@render children?.()}
						</a>{/snippet}
				</ParaglideMessage>
			</p>
		{:else if profileIsIncomplete}
			<p class="mt-10 text-center text-sm text-fg-3">
				<ParaglideMessage message={m.public_directory_don_t_see_name_profiles_text} inputs={{}}>
					{#snippet a({ children })}<a
							href={resolve('member/profile')}
							class="text-cmc-teal underline"
						>
							{@render children?.()}
						</a>{/snippet}
				</ParaglideMessage>
			</p>
		{/if}
	{/if}
</Section>
