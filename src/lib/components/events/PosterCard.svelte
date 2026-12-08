<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { parseTagList, uniqueTags } from '#lib/utils/unique-tags.js';
	import type { ResolvedPathname } from '$app/types';
	import { formatDate, formatTime } from '#lib/utils/format.js';
	import { priceDisplay } from '#lib/utils/event-ticketing.js';
	import { hashPattern, darkTextPatterns } from '#lib/utils/patterns.js';
	import { imageSrc } from '#lib/utils/images.js';

	interface Props {
		href: ResolvedPathname;
		/**
		 * An off-site destination — a third-party ticket seller. Rendered instead
		 * of `href`, with `rel="external"`. Separate from `href` for the same
		 * reason as `NavItem`: widening `href` to `string` would give up the
		 * check on every in-app card to accommodate the few that leave.
		 */
		externalHref?: string;
		title: string;
		posterUrl?: string | null;
		startsAt: Date;
		ticketingEnabled?: boolean;
		ticketPrice?: number | null;
		/** Set when somebody else sells the tickets — keeps the card off "Free". */
		externalTicketUrl?: string | null;
		tags?: string | null;
		tapeLabel?: string;
		tapeColor?: 'orange' | 'teal' | 'red' | 'navy' | '';
		hasTicket?: boolean;
		isFree?: boolean;
		isPast?: boolean;
		isSoldOut?: boolean;
		isStatic?: boolean;
		/** The likely LCP image: fetched at high priority. One per page, passed by the page; every other poster loads lazily. */
		priority?: boolean;
		/** Overrides the poster preset's `sizes` where the page's grid differs from it. */
		sizes?: string;
		class?: string;
	}

	let {
		href,
		externalHref,
		title,
		posterUrl,
		startsAt,
		ticketingEnabled = false,
		ticketPrice,
		externalTicketUrl,
		tags,
		tapeLabel,
		tapeColor = '',
		hasTicket = false,
		isFree = false,
		isPast = false,
		isSoldOut = false,
		isStatic = false,
		priority = false,
		sizes,
		class: className = ''
	}: Props = $props();

	const tagList = $derived(parseTagList(tags));
	// Everything the tape is not already showing. The tape carries one tag; the
	// badges carry the rest, rather than the row vanishing whole (#1041).
	const badgeTags = $derived(uniqueTags(tagList.filter((t) => t !== tapeLabel)));

	const poster = $derived(imageSrc(posterUrl, 'poster'));

	// `isFree` is an explicit override (member ticket lists); otherwise the price
	// comes from the event's own ticketing fields.
	const price = $derived(
		priceDisplay({ ticketingEnabled, ticketPrice: ticketPrice ?? null, externalTicketUrl })
	);

	const pattern = $derived(hashPattern(title));
	const patternClass = $derived(`poster-gen--${pattern}`);
	const needsDarkText = $derived(darkTextPatterns.has(pattern));

	const stateClasses = $derived(
		[isPast && 'polaroid--past', isSoldOut && 'polaroid--soldout', isStatic && 'polaroid--static']
			.filter(Boolean)
			.join(' ')
	);
</script>

{#if isStatic}
	<div class="poster-card {stateClasses} {className}">
		{#if tapeLabel}
			<span class="polaroid__tape {tapeColor ? `polaroid__tape--${tapeColor}` : ''}">
				{tapeLabel}
			</span>
		{/if}
		<figure class="poster-card__figure">
			{#if posterUrl}
				<img
					src={poster.src}
					srcset={poster.srcset}
					sizes={sizes ?? poster.sizes}
					width="425"
					height="550"
					fetchpriority={priority ? 'high' : undefined}
					loading={priority ? undefined : 'lazy'}
					alt={title}
				/>
			{:else}
				<div class="poster-gen {patternClass}">
					<span class="poster-gen__eyebrow">{formatDate(startsAt)}</span>
					<span class="poster-gen__title {needsDarkText ? 'poster-gen__title--dark' : ''}">
						{title}
					</span>
					<span class="poster-gen__spacer"></span>
					<span class="poster-gen__date {needsDarkText ? 'poster-gen__date--dark' : ''}">
						{formatTime(startsAt)}
					</span>
				</div>
			{/if}
		</figure>
		<div class="poster-card__caption">
			<div class="poster-card__title">{title}</div>
			<div class="poster-card__date">
				{formatDate(startsAt)} · {formatTime(startsAt)}
			</div>
			{@render priceLine()}
			{@render tagBadges()}
		</div>
	</div>
{:else}
	{#if externalHref}
		<a href={externalHref} rel="external noopener" class="poster-card {stateClasses} {className}">
			{#if tapeLabel}
				<span class="polaroid__tape {tapeColor ? `polaroid__tape--${tapeColor}` : ''}">
					{tapeLabel}
				</span>
			{/if}
			<figure class="poster-card__figure">
				{#if posterUrl}
					<img
						src={poster.src}
						srcset={poster.srcset}
						sizes={sizes ?? poster.sizes}
						width="425"
						height="550"
						fetchpriority={priority ? 'high' : undefined}
						loading={priority ? undefined : 'lazy'}
						alt={title}
					/>
				{:else}
					<div class="poster-gen {patternClass}">
						<span class="poster-gen__eyebrow">{formatDate(startsAt)}</span>
						<span class="poster-gen__title {needsDarkText ? 'poster-gen__title--dark' : ''}">
							{title}
						</span>
						<span class="poster-gen__spacer"></span>
						<span class="poster-gen__date {needsDarkText ? 'poster-gen__date--dark' : ''}">
							{formatTime(startsAt)}
						</span>
					</div>
				{/if}
			</figure>
			<div class="poster-card__caption">
				<div class="poster-card__title">{title}</div>
				<div class="poster-card__date">
					{formatDate(startsAt)} · {formatTime(startsAt)}
				</div>
				{@render priceLine()}
				{@render tagBadges()}
			</div>
		</a>
	{:else}
		<a {href} class="poster-card {stateClasses} {className}">
			{#if tapeLabel}
				<span class="polaroid__tape {tapeColor ? `polaroid__tape--${tapeColor}` : ''}">
					{tapeLabel}
				</span>
			{/if}
			<figure class="poster-card__figure">
				{#if posterUrl}
					<img
						src={poster.src}
						srcset={poster.srcset}
						sizes={sizes ?? poster.sizes}
						width="425"
						height="550"
						fetchpriority={priority ? 'high' : undefined}
						loading={priority ? undefined : 'lazy'}
						alt={title}
					/>
				{:else}
					<div class="poster-gen {patternClass}">
						<span class="poster-gen__eyebrow">{formatDate(startsAt)}</span>
						<span class="poster-gen__title {needsDarkText ? 'poster-gen__title--dark' : ''}">
							{title}
						</span>
						<span class="poster-gen__spacer"></span>
						<span class="poster-gen__date {needsDarkText ? 'poster-gen__date--dark' : ''}">
							{formatTime(startsAt)}
						</span>
					</div>
				{/if}
			</figure>
			<div class="poster-card__caption">
				<div class="poster-card__title">{title}</div>
				<div class="poster-card__date">
					{formatDate(startsAt)} · {formatTime(startsAt)}
				</div>
				{@render priceLine()}
				{@render tagBadges()}
			</div>
		</a>
	{/if}
{/if}

{#snippet priceLine()}
	{#if hasTicket}
		<div class="poster-card__price poster-card__price--ticketed">
			<svg
				xmlns="http://www.w3.org/2000/svg"
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				stroke-width="2.2"
				stroke-linecap="round"
				stroke-linejoin="round"
				style="width:14px;height:14px"
			>
				<path
					d="M3 8a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2a2 2 0 0 0 0-4Z"
				/><path d="M13 6v12" />
			</svg>
			{m.events_poster_card_ticketed_text()}
		</div>
	{:else if isFree}
		<div class="poster-card__price poster-card__price--free">{m.events_free_text()}</div>
	{:else}
		<div class="poster-card__price {price.label === 'Free' ? 'poster-card__price--free' : ''}">
			{price.label}
		</div>
	{/if}
{/snippet}

{#snippet tagBadges()}
	<!-- The tape carries the *first* tag, so suppressing the whole row for it
	     dropped every tag after it — the same event showed one tag on
	     /member/events and all of them on /events (#1041). Only the tag already
	     on the tape is redundant. -->
	{#if badgeTags.length > 0}
		<div class="poster-card__tags">
			{#each badgeTags as tag (tag)}
				<span class="sticker-badge sticker-badge--sm">{tag}</span>
			{/each}
		</div>
	{/if}
{/snippet}

<style>
	.poster-card {
		position: relative;
		display: flex;
		flex-direction: column;
		width: 100%;
		padding: 10px 10px 14px;
		border: 2.5px solid var(--cmc-brown);
		border-radius: 8px;
		background: var(--bg-card);
		text-decoration: none;
		color: inherit;
		cursor: pointer;
		transform: rotate(var(--tilt, 0deg));
		transition:
			transform 180ms ease,
			box-shadow 180ms ease;
		isolation: isolate;
	}
	.poster-card:hover {
		transform: rotate(0deg) translateY(-3px);
		box-shadow: 0 6px 0 var(--cmc-brown);
		z-index: 2;
	}
	.poster-card:active {
		transform: rotate(0deg) translateY(2px);
		box-shadow: 0 2px 0 var(--cmc-brown);
	}
	.poster-card:nth-child(3n + 1) {
		--tilt: -1deg;
	}
	.poster-card:nth-child(3n + 2) {
		--tilt: 1.4deg;
	}
	.poster-card:nth-child(3n + 3) {
		--tilt: -0.6deg;
	}
	.poster-card:nth-child(5n) {
		--tilt: 1deg;
	}
	.poster-card:nth-child(7n) {
		--tilt: -1.5deg;
	}

	.poster-card:global(.polaroid--static),
	.poster-card:global(.polaroid--static):hover,
	.poster-card:global(.polaroid--static):active {
		box-shadow: none;
		transform: none;
		cursor: default;
	}

	.poster-card__figure {
		/* US Letter (8.5 x 11) portrait — standard show-poster proportions */
		aspect-ratio: 8.5 / 11;
		background: color-mix(in oklch, var(--cmc-light-blue) 60%, transparent);
		border: 2px solid var(--cmc-brown);
		border-radius: 4px;
		position: relative;
		display: flex;
		align-items: center;
		justify-content: center;
		overflow: hidden;
	}
	.poster-card__figure img {
		width: 100%;
		height: 100%;
		object-fit: cover;
		display: block;
	}

	.poster-card__caption {
		padding: 10px 6px 0;
		text-align: center;
	}
	.poster-card__title {
		font-weight: 700;
		font-size: 15px;
		line-height: 1.15;
		color: var(--color-secondary);
		letter-spacing: -0.005em;
		text-wrap: balance;
	}
	.poster-card__date {
		font-size: 11px;
		font-weight: 600;
		letter-spacing: 0.03em;
		text-transform: uppercase;
		color: var(--fg-2);
		margin-top: 6px;
		font-feature-settings: 'tnum';
		line-height: 1.35;
	}

	.poster-card__price {
		margin-top: 3px;
		text-transform: uppercase;
		color: var(--cmc-orange);
		font-weight: 700;
		font-size: 11.5px;
		letter-spacing: 0.04em;
	}
	.poster-card__tags {
		display: flex;
		flex-wrap: wrap;
		justify-content: center;
		gap: 4px;
		margin-top: 6px;
	}

	.poster-card__price--free {
		color: var(--cmc-teal);
	}
	.poster-card__price--ticketed {
		color: var(--cmc-green);
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 4px;
	}
</style>
