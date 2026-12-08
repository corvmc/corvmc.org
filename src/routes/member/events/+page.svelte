<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { ParaglideMessage } from '@inlang/paraglide-js-svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import PageHeader from '#lib/components/ui/PageHeader.svelte';
	import PageContent from '#lib/components/ui/PageContent.svelte';
	import PosterCard from '#lib/components/events/PosterCard.svelte';
	import GigList from '#lib/components/events/GigList.svelte';
	import TicketStub from '#lib/components/events/TicketStub.svelte';
	import TicketQRModal from '#lib/components/events/TicketQRModal.svelte';
	import SectionLabel from '#lib/components/ui/SectionLabel.svelte';
	import Carousel from '#lib/components/ui/Carousel.svelte';
	import ButtonGroup from '#lib/components/ui/ButtonGroup.svelte';
	import { tagToTapeVariant } from '#lib/utils/tag-colors.js';
	import { getMemberEventsPage } from '#lib/remote/events.remote.js';
	// Still needed on its own for the lazy "show more" pager, which is not a fan-out.
	import { getMemberGigGuide } from '#lib/remote/calendar.remote.js';
	import MyListingsSection from './MyListingsSection.svelte';
	import CreateMemberEventAction, {
		eventHosts
	} from '#lib/components/events/CreateMemberEventAction.svelte';
	import { getMemberLayoutContext } from '../layout-context';
	import type { CalendarEntry } from '#lib/types/calendar.js';

	interface EventItem {
		id: string;
		title: string;
		startsAt: Date;
		/** Null when unknown — common on backfilled band gigs. */
		endsAt: Date | null;
		doorsAt: Date | null;
		tags: string | null;
		ticketingEnabled: boolean;
		ticketPrice: number | null;
		externalTicketUrl: string | null;
		posterUrl: string | null;
		location: string | null;
		source: string;
		status: string;
	}

	// Above the await: the bands come from the layout, not a second query.
	const memberLayout = getMemberLayoutContext();

	const pageData = $derived(await getMemberEventsPage());
	const { upcoming, past }: { upcoming: EventItem[]; past: EventItem[] } = $derived(
		pageData.events
	);
	const tickets = $derived(pageData.tickets);
	const guide = $derived(pageData.guide);
	const rsvpEventIds = $derived(pageData.rsvpEventIds);

	// Past shows are rows, a few at a time, so they never outweigh what is coming.
	const PAST_PREVIEW = 4;
	let showAllPast = $state(false);
	const pastRows: CalendarEntry[] = $derived(
		(showAllPast ? past : past.slice(0, PAST_PREVIEW)).map((e) => ({
			...e,
			bandName: null,
			bandSlug: null
		}))
	);

	// "Show more" appends pages client-side, the same pager `/events` uses.
	let extra: CalendarEntry[] = $state([]);
	let extraHasMore = $state<boolean | null>(null);
	let loadingMore = $state(false);

	const allEvents = $derived([...guide.events, ...extra]);
	const hasMore = $derived(extraHasMore !== null ? extraHasMore : guide.hasMore);
	const remaining = $derived(Math.max(0, guide.total - allEvents.length));

	async function showMore() {
		loadingMore = true;
		try {
			const next = await getMemberGigGuide({ offset: allEvents.length });
			extra = [...extra, ...next.events];
			extraHasMore = next.hasMore;
		} finally {
			loadingMore = false;
		}
	}

	const activeTickets = $derived(
		tickets.filter((t) => t.event && t.event.startsAt > new Date() && t.status !== 'cancelled')
	);

	const ticketedEventIds = $derived(new Set(activeTickets.map((t) => t.eventId)));

	const eventTagMap = $derived(new Map(upcoming.map((e) => [e.id, e.tags])));

	const allTags = $derived.by(() => {
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- local accumulator within a pure $derived, not reactive state
		const tags = new Set<string>();
		for (const evt of upcoming) {
			if (evt.tags) {
				for (const t of evt.tags.split(',')) {
					const trimmed = t.trim();
					if (trimmed) tags.add(trimmed);
				}
			}
		}
		return [...tags];
	});

	let activeFilter = $state<string | null>(null);
	let qrOpen = $state(false);
	let selectedEventId = $state<string | null>(null);
	let selectedIndex = $state(0);

	const selectedTickets = $derived(
		selectedEventId ? activeTickets.filter((t) => t.eventId === selectedEventId) : []
	);

	const filteredEvents = $derived(
		activeFilter
			? upcoming.filter((e) => {
					if (!e.tags) return false;
					return e.tags.split(',').some((t) => t.trim() === activeFilter);
				})
			: upcoming
	);

	function primaryTag(tags: string | null | undefined): string | undefined {
		if (!tags) return undefined;
		return tags.split(',')[0]?.trim() || undefined;
	}
</script>

<PageHeader title={m.member_events_title()}>
	<CreateMemberEventAction
		hosts={eventHosts(memberLayout.current.userBands)}
		data-testid="add-show"
	/>
</PageHeader>
<PageContent>
	<MyListingsSection />

	{#if activeTickets.length > 0}
		<section>
			<SectionLabel label={m.member_events_my_tickets_label()} count={activeTickets.length} />
			<Carousel itemCount={activeTickets.length} cardWidth={360}>
				{#each activeTickets as ticket (ticket.id)}
					<TicketStub
						{ticket}
						tags={eventTagMap.get(ticket.eventId) ?? null}
						onclick={() => {
							selectedEventId = ticket.eventId;
							const siblings = activeTickets.filter((t) => t.eventId === ticket.eventId);
							selectedIndex = siblings.indexOf(ticket);
							qrOpen = true;
						}}
					/>
				{/each}
			</Carousel>
		</section>
	{/if}

	<!-- Hidden outright when the Collective has nothing on. An empty-state under
	     a poster grid said "no upcoming events" while the gig guide below it
	     listed a dozen (#1025). -->
	{#if upcoming.length > 0}
		<section>
			<SectionLabel label={m.member_events_at_collective_label()} count={upcoming.length} />

			{#if allTags.length > 1}
				<div class="mb-4">
					<ButtonGroup wrap>
						<Button
							variant={activeFilter === null ? 'primary' : 'default'}
							size="sm"
							class="join-item {activeFilter === null ? 'latched' : ''}"
							onclick={() => (activeFilter = null)}
						>
							<ParaglideMessage
								message={m.member_events_all_label}
								inputs={{ length: upcoming.length }}
							>
								{#snippet span({ children })}<span class="ml-1 opacity-60">
										{@render children?.()}
									</span>{/snippet}
							</ParaglideMessage>
						</Button>
						{#each allTags as tag, i (i)}
							<Button
								variant={activeFilter === tag ? 'primary' : 'default'}
								size="sm"
								class="join-item {activeFilter === tag ? 'latched' : ''}"
								onclick={() => (activeFilter = activeFilter === tag ? null : tag)}
							>
								{tag}
								<span class="ml-1 opacity-60">
									{upcoming.filter((e) => e.tags?.split(',').some((t) => t.trim() === tag)).length}
								</span>
							</Button>
						{/each}
					</ButtonGroup>
				</div>
			{/if}

			<!-- Posters over the dense reader, the pairing `/events` uses. The member
			     saw the same shows through a flat run of ~490px cards — one per
			     screen-and-a-half on a phone (#1055). -->
			<div class="pgrid">
				{#each filteredEvents.slice(0, 3) as evt, i (evt.id)}
					<PosterCard
						priority={i === 0}
						href="/member/events/{evt.id}"
						title={evt.title}
						posterUrl={evt.posterUrl}
						startsAt={evt.startsAt}
						ticketingEnabled={evt.ticketingEnabled}
						ticketPrice={evt.ticketPrice}
						externalTicketUrl={evt.externalTicketUrl}
						tags={evt.tags}
						tapeLabel={primaryTag(evt.tags)}
						tapeColor={primaryTag(evt.tags) ? tagToTapeVariant(primaryTag(evt.tags)!) : ''}
						hasTicket={ticketedEventIds.has(evt.id)}
						class="w-full"
					/>
				{/each}
			</div>
		</section>
	{/if}

	<!-- The same gig guide the public calendar shows, so a member reads one
	     calendar rather than the subset we happen to produce (#1025). -->
	<section>
		{#if allEvents.length === 0}
			<div class="py-8 text-center opacity-60">
				<p class="text-base">{m.member_events_nothing_calendar_yet_check_back_text()}</p>
			</div>
		{:else}
			<GigList events={allEvents} eventBase="/member/events" {rsvpEventIds} />
			{#if hasMore}
				<div class="mt-8 text-center">
					<Button type="button" variant="ghost" disabled={loadingMore} onclick={showMore}>
						{loadingMore
							? m.member_events_loading_label()
							: m.member_show_more_left_label({ remaining })}
					</Button>
				</div>
			{/if}
		{/if}
	</section>

	{#if past.length > 0}
		<section class="opacity-75">
			<SectionLabel label={m.member_events_past_events_label()} />
			<GigList events={pastRows} eventBase="/member/events" />
			{#if !showAllPast && past.length > PAST_PREVIEW}
				<div class="mt-4 text-center">
					<Button type="button" variant="ghost" size="sm" onclick={() => (showAllPast = true)}>
						{m.member_events_show_more_label()}
					</Button>
				</div>
			{/if}
		</section>
	{/if}

	{#if selectedTickets.length > 0}
		<TicketQRModal bind:open={qrOpen} tickets={selectedTickets} initialIndex={selectedIndex} />
	{/if}
</PageContent>
