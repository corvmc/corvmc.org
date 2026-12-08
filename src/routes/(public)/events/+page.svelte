<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import Section from '#lib/components/public/Section.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import { page } from '$app/state';
	import PosterCard from '#lib/components/events/PosterCard.svelte';
	import MiniCalendar from '#lib/components/public/calendar/MiniCalendar.svelte';
	import GigList from '#lib/components/events/GigList.svelte';
	import RecentRecaps from './RecentRecaps.svelte';
	import { getPublicEventsPage } from '#lib/remote/events.remote.js';
	// Still needed on its own for the lazy "show more" pager below, which is not a fan-out.
	import { getPublicGigGuide } from '#lib/remote/calendar.remote.js';
	import { toLocalDate } from '#lib/utils/format.js';
	import type { CalendarEntry } from '#lib/types/calendar.js';

	const FROM_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
	const today = toLocalDate(new Date());

	// Malformed ?from= params fall back to today before querying.
	const from = $derived.by(() => {
		const param = page.url.searchParams.get('from');
		return param && FROM_RE.test(param) ? param : today;
	});

	const pageData = $derived(await getPublicEventsPage(from));
	const { upcoming } = $derived(pageData.events);
	const guide = $derived(pageData.guide);
	const recaps = $derived(pageData.recaps);
	const rsvpEventIds = $derived(pageData.rsvpEventIds);

	// "Show more" appends pages client-side; reset when the anchor changes.
	let extra: CalendarEntry[] = $state([]);
	let extraHasMore = $state<boolean | null>(null);
	let loadingMore = $state(false);
	let extraFor = $state('');

	const allEvents = $derived(extraFor === from ? [...guide.events, ...extra] : guide.events);
	const hasMore = $derived(
		extraFor === from && extraHasMore !== null ? extraHasMore : guide.hasMore
	);
	const remaining = $derived(Math.max(0, guide.total - allEvents.length));

	async function showMore() {
		loadingMore = true;
		try {
			const next = await getPublicGigGuide({
				from,
				offset: extraFor === from ? guide.events.length + extra.length : guide.events.length
			});
			extra = extraFor === from ? [...extra, ...next.events] : next.events;
			extraFor = from;
			extraHasMore = next.hasMore;
		} finally {
			loadingMore = false;
		}
	}

	// webcal: hands the feed to the visitor's calendar app as a subscription,
	// where an https link would download a one-off copy.
	const webcalHref = $derived(`webcal://${page.url.host}/events/calendar.ics`);

	let dismissed = $state(false);
	let showNotice = $derived(
		page.url.searchParams.get('notice') === 'no-show-tonight' && !dismissed
	);
</script>

<svelte:head>
	<title>{m.public_events_events_corvallis_music_collective_title()}</title>
	<meta
		name="description"
		content="Shows at the Collective and gigs from our member bands around the region."
	/>
	<meta property="og:title" content="Events | Corvallis Music Collective" />
	<meta
		property="og:description"
		content="Shows at the Collective and gigs from our member bands around the region."
	/>
	<link
		rel="alternate"
		type="application/rss+xml"
		title={m.public_events_title_label()}
		href="{page.url.origin}/events/feed.xml"
	/>
</svelte:head>

<Section>
	<div class="mb-10 text-center">
		<h1 class="mb-2 text-4xl font-bold tracking-tight text-cmc-navy">{m.public_events_title()}</h1>
		<p class="text-base text-fg-2">
			{m.public_events_shows_at_collective_gigs_from_text()}
		</p>
	</div>

	{#if showNotice}
		<div class="mb-8 flex items-center justify-between gap-4 notice-bar" role="status">
			<p class="text-sm font-medium">
				{m.public_events_no_show_at_collective_tonight_text()}
			</p>
			<button
				type="button"
				class="shrink-0 text-sm font-semibold underline"
				onclick={() => (dismissed = true)}
			>
				{m.public_events_dismiss_label()}
			</button>
		</div>
	{/if}

	{#if upcoming.length > 0}
		<!-- Its own container: this page does not use `PageContent` (#1036). -->
		<div class="@container mb-14">
			<div class="grid-gallery gap-8">
				{#each upcoming as evt, i (evt.id)}
					<PosterCard
						priority={i === 0}
						sizes="(max-width: 639px) 90vw, (max-width: 1023px) 45vw, 320px"
						href="/events/{evt.id}"
						title={evt.title}
						posterUrl={evt.posterUrl}
						startsAt={evt.startsAt}
						ticketingEnabled={evt.ticketingEnabled}
						ticketPrice={evt.ticketPrice}
						externalTicketUrl={evt.externalTicketUrl}
						tags={evt.tags}
					/>
				{/each}
			</div>
		</div>
	{/if}

	<div class="guide">
		<aside class="guide__side">
			<MiniCalendar anchor={from} />
			{#if from !== today}
				<Button href="/events" variant="ghost" size="sm" class="mt-3">
					{m.public_events_back_today_label()}
				</Button>
			{/if}
			<p class="mt-6 text-sm text-fg-2">
				<a class="link" href={webcalHref} rel="external">
					{m.public_events_subscribe_calendar_text()}
				</a>
				· <a class="link" href="/events/feed.xml" rel="external">{m.public_events_rss_text()}</a>
			</p>
		</aside>
		<div class="guide__main">
			{#if allEvents.length === 0}
				<div class="py-12 text-center opacity-60">
					<p class="text-base">{m.public_events_nothing_calendar_yet_check_back_text()}</p>
				</div>
			{:else}
				<GigList events={allEvents} {rsvpEventIds} />
				{#if hasMore}
					<div class="mt-8 text-center">
						<!-- Says what is left, like the directory's pager: a bare "Show
						     more" cannot tell two remaining from two hundred (#1059). -->
						<Button type="button" variant="ghost" disabled={loadingMore} onclick={showMore}>
							{loadingMore
								? m.public_events_loading_label()
								: m.public_events_show_more_left_label({ remaining })}
						</Button>
					</div>
				{/if}
			{/if}
		</div>
	</div>

	{#if recaps.length > 0}
		<RecentRecaps {recaps} />
	{/if}
</Section>

<style>
	.guide {
		display: flex;
		flex-direction: column;
		gap: 2rem;
	}

	.guide__side {
		display: flex;
		flex-direction: column;
		align-items: center;
	}

	.guide__main {
		flex: 1;
		min-width: 0;
	}

	@media (min-width: 768px) {
		.guide {
			flex-direction: row;
			align-items: flex-start;
		}

		.guide__side {
			position: sticky;
			top: 5rem;
			align-items: flex-start;
		}
	}
</style>
