import { eventListing } from '../../src/lib/server/db/schema/event';
import { insertShowProductions, syncShowProjects } from './show-project';
import { ticketSale } from '../../src/lib/server/db/schema/ticket';
import { claimRoom } from './room';
import { media, mediaAttachment, mediaRemoval } from '../../src/lib/server/db/schema/media';
import { recurringSeries } from '../../src/lib/server/db/schema/recurring';
import { reservation } from '../../src/lib/server/db/schema/reservation';
import { buildSeedRRule as seedRRule } from '../seed-rrule';
import { batchInsert, db } from './db';
import { EVENT_TAGS_POOL, EVENT_TITLES } from './pools';
import { type SeedEvent, type SeedUser } from './types';
import { pick, pickN, ptDate, random, randomInt } from './util';
import { sql } from 'drizzle-orm';

/**
 * One poster, attached to every event that shares it.
 *
 * `media_attachment` is the source of truth; `poster_key` is mirrored because
 * every writer still mirrors it. Several ids share ONE `media` row — a weekly
 * series holds one JPEG, not one per occurrence. The keys name no real object,
 * which is why `backfill-media.ts` refuses to invent sizes and the seed may.
 */
async function attachSeedPoster(
	eventIds: string[],
	slug: string,
	altText: string | null
): Promise<void> {
	if (eventIds.length === 0) return;
	const key = `events/posters/${slug}.jpg`;

	const [row] = await db
		.insert(media)
		.values({ key, contentType: 'image/jpeg', byteSize: 180_000, altText })
		.returning();

	await batchInsert(
		mediaAttachment,
		eventIds.map((id) => ({
			mediaId: row.id,
			attachableType: 'event_listing' as const,
			attachableId: id,
			slot: 'poster' as const
		}))
	);
}

export async function seedEvents(users: SeedUser[]): Promise<SeedEvent[]> {
	console.log('Seeding events...');
	const rows: SeedEvent[] = [];
	const staffUsers = users.slice(0, 6);

	async function createEventReservation(
		eventId: string,
		day: number,
		eventStartHour: number,
		eventEndHour: number,
		createdByUserId: string,
		reservationStatus: (typeof reservation.$inferSelect)['status']
	): Promise<{ reservationId: string; productionId: string; projectId: string } | undefined> {
		const startsAt = ptDate(day, eventStartHour, -30);
		const endsAt = ptDate(day, eventEndHour, 30);
		// A show whose room is already taken simply has no hold, which is the
		// state a quarter of these are in anyway. Shifting the hold instead would
		// make it disagree with the listing it is the room for (#966).
		if (reservationStatus !== 'cancelled' && !claimRoom(startsAt, endsAt, 'event')) {
			return undefined;
		}
		// The show holds its own room (#855). Minted here so the hold can name it
		// before either row exists, the ordering event-service.create() uses.
		const productionId = crypto.randomUUID();
		const [{ projectId }] = await insertShowProductions([{ id: productionId, createdByUserId }]);

		const [r] = await db
			.insert(reservation)
			.values({
				bookerType: 'production',
				bookerId: productionId,
				createdByUserId,
				status: reservationStatus,
				startsAt,
				endsAt,
				notes: 'Event space reservation',
				cancellationReason: reservationStatus === 'cancelled' ? 'Event cancelled' : null,
				cancelledBy: reservationStatus === 'cancelled' ? 'staff' : null,
				cancelledAt:
					reservationStatus === 'cancelled' ? new Date(startsAt.getTime() - 86_400_000) : null
			})
			.returning();
		return { reservationId: r.id, productionId, projectId: projectId! };
	}

	for (let i = 0; i < 6; i++) {
		const day = -randomInt(3, 30);
		const hour = randomInt(18, 20);
		const duration = pick([2, 3]);
		const tags = pickN(EVENT_TAGS_POOL, randomInt(1, 3)).join(', ');
		const startsAt = ptDate(day, hour);
		const endsAt = ptDate(day, hour + duration);
		const publishedAt = new Date(startsAt.getTime() - randomInt(7, 21) * 86400000);
		const creator = pick(staffUsers);

		// The id is minted up front so the hold can point at the event, the same
		// ordering event-service.create() uses.
		const eventId = crypto.randomUUID();
		let held: { reservationId: string; productionId: string; projectId: string } | undefined;
		if (random() < 0.75) {
			held = await createEventReservation(
				eventId,
				day,
				hour,
				hour + duration,
				creator.id,
				'completed'
			);
		}

		const [e] = await db
			.insert(eventListing)
			.values({
				id: eventId,
				title: pick(EVENT_TITLES),
				description: 'Join us for an evening of live music and community.',
				startsAt,
				endsAt,
				doorsAt: ptDate(day, hour - 0.5),
				status: 'published',
				publishedAt,
				tags,
				reservationId: held?.reservationId,
				projectId: held?.projectId,
				createdByUserId: creator.id
			})
			.returning();
		rows.push(e);
	}

	// Future events, one per ticketing shape: 3 paid ticketed across the three
	// sliding-scale settings, 2 free-ticketed, 1 sold off-site with a price,
	// 1 door price, 1 genuinely free.
	//
	// The three paid shapes are the point of the scale and all three have to be
	// reachable locally: a scale open all the way to free, a scale with a floor
	// under it, and a floor equal to the suggested price — which is a fixed
	// price, and is what every show looked like before the scale existed.
	const futureConfigs: {
		ticketingEnabled: boolean;
		ticketPrice: number | null;
		ticketPriceFloorCents?: number;
		ticketQuantity: number | null;
		externalTicketUrl?: string;
	}[] = [
		{ ticketingEnabled: true, ticketPrice: 1500, ticketPriceFloorCents: 0, ticketQuantity: 50 },
		{ ticketingEnabled: true, ticketPrice: 2000, ticketPriceFloorCents: 500, ticketQuantity: 30 },
		{ ticketingEnabled: true, ticketPrice: 1500, ticketPriceFloorCents: 1500, ticketQuantity: 60 },
		{ ticketingEnabled: true, ticketPrice: null, ticketQuantity: 40 },
		{ ticketingEnabled: true, ticketPrice: null, ticketQuantity: null },
		{
			ticketingEnabled: false,
			ticketPrice: 1800,
			ticketQuantity: null,
			externalTicketUrl: 'https://eventbrite.com/e/424242'
		},
		{ ticketingEnabled: false, ticketPrice: 1000, ticketQuantity: null },
		{ ticketingEnabled: false, ticketPrice: null, ticketQuantity: null }
	];

	for (let i = 0; i < futureConfigs.length; i++) {
		const day = randomInt(3, 28);
		const hour = randomInt(18, 20);
		const duration = pick([2, 3]);
		const tags = pickN(EVENT_TAGS_POOL, randomInt(1, 3)).join(', ');
		const startsAt = ptDate(day, hour);
		const endsAt = ptDate(day, hour + duration);
		const creator = pick(staffUsers);
		const config = futureConfigs[i];

		const eventId = crypto.randomUUID();
		let held: { reservationId: string; productionId: string; projectId: string } | undefined;
		if (random() < 0.75) {
			held = await createEventReservation(
				eventId,
				day,
				hour,
				hour + duration,
				creator.id,
				'confirmed'
			);
		}

		const [e] = await db
			.insert(eventListing)
			.values({
				id: eventId,
				title: pick(EVENT_TITLES),
				description: config.externalTicketUrl
					? 'Tickets for this one are sold through our partner venue.'
					: config.ticketingEnabled && !config.ticketPrice
						? 'A free community event — grab a ticket to reserve your spot!'
						: 'An evening of live performances at the Collective.',
				startsAt,
				endsAt,
				doorsAt: ptDate(day, hour - 0.5),
				status: 'published',
				publishedAt: new Date(),
				tags,
				reservationId: held?.reservationId,
				projectId: held?.projectId,
				externalTicketUrl: config.externalTicketUrl ?? null,
				createdByUserId: creator.id
			})
			.returning();
		rows.push(e);
		if (config.ticketingEnabled || config.ticketPrice != null) {
			await db.insert(ticketSale).values({
				eventListingId: eventId,
				enabled: config.ticketingEnabled,
				priceCents: config.ticketPrice,
				priceFloorCents: config.ticketPriceFloorCents ?? 0,
				quantity: config.ticketQuantity
			});
		}
	}

	for (let i = 0; i < 2; i++) {
		const day = randomInt(14, 45);
		const hour = randomInt(18, 20);
		const creator = pick(staffUsers);

		const eventId = crypto.randomUUID();
		let held: { reservationId: string; productionId: string; projectId: string } | undefined;
		if (random() < 0.75) {
			held = await createEventReservation(eventId, day, hour, hour + 3, creator.id, 'confirmed');
		}

		const [e] = await db
			.insert(eventListing)
			.values({
				id: eventId,
				title: pick(EVENT_TITLES),
				description: 'Details TBD',
				startsAt: ptDate(day, hour),
				endsAt: ptDate(day, hour + 3),
				status: 'draft',
				tags: pick(EVENT_TAGS_POOL),
				reservationId: held?.reservationId,
				projectId: held?.projectId,
				createdByUserId: creator.id
			})
			.returning();
		rows.push(e);
	}

	const cancelledCreator = pick(staffUsers);
	const cancelledEventId = crypto.randomUUID();
	const cancelledHeld = await createEventReservation(
		cancelledEventId,
		7,
		14,
		20,
		cancelledCreator.id,
		'cancelled'
	);
	const [cancelled] = await db
		.insert(eventListing)
		.values({
			id: cancelledEventId,
			title: 'Cancelled: Outdoor Festival',
			description: 'Unfortunately cancelled due to weather.',
			startsAt: ptDate(7, 14),
			endsAt: ptDate(7, 20),
			status: 'cancelled',
			tags: 'community, all ages',
			reservationId: cancelledHeld?.reservationId,
			projectId: cancelledHeld?.projectId,
			createdByUserId: cancelledCreator.id
		})
		.returning();
	rows.push(cancelled);

	const [cancelledNoRes] = await db
		.insert(eventListing)
		.values({
			title: 'Cancelled: Benefit Concert',
			description: 'Cancelled — performer unavailable.',
			startsAt: ptDate(14, 19),
			endsAt: ptDate(14, 22),
			status: 'cancelled',
			tags: 'ticketed, community',
			createdByUserId: pick(staffUsers).id
		})
		.returning();
	rows.push(cancelledNoRes);

	// A CMC workshop with no production and no group, holding the room in its
	// own name (#2004). Fixed times, so it takes no draw from the seeded random.
	{
		const workshopId = crypto.randomUUID();
		const startsAt = ptDate(10, 18);
		const endsAt = ptDate(10, 20);
		let reservationId: string | undefined;
		if (claimRoom(ptDate(10, 17, 30), ptDate(10, 20, 30), 'event')) {
			const [r] = await db
				.insert(reservation)
				.values({
					bookerType: 'event_listing',
					bookerId: workshopId,
					hardHold: true,
					createdByUserId: staffUsers[0].id,
					status: 'confirmed',
					startsAt: ptDate(10, 17, 30),
					endsAt: ptDate(10, 20, 30),
					notes: 'Event space reservation'
				})
				.returning();
			reservationId = r.id;
		}
		const [workshop] = await db
			.insert(eventListing)
			.values({
				id: workshopId,
				title: 'Workshop: Live Sound Basics',
				description: 'A hands-on intro to running the board.',
				startsAt,
				endsAt,
				status: 'published',
				publishedAt: ptDate(-3, 12),
				kind: 'class',
				tags: 'workshop, all ages',
				reservationId,
				createdByUserId: staffUsers[0].id
			})
			.returning();
		rows.push(workshop);
	}

	// A published CMC event that is deliberately not a show. It belongs on the
	// public calendar — a work party nobody is told about is a work party nobody
	// comes to — but not in the homepage posters or "show tonight", which are the
	// three surfaces `kind` exists to keep honest. Rendering it locally is the
	// only way that distinction is visible before production.
	const [workParty] = await db
		.insert(eventListing)
		.values({
			title: 'Work party: practice room deep clean',
			description:
				'Bring gloves. We are pulling everything out of the back room, cleaning behind it, and putting it back better than we found it.',
			startsAt: ptDate(9, 10),
			endsAt: ptDate(9, 14),
			status: 'published',
			publishedAt: new Date(),
			kind: 'work_party',
			tags: 'volunteer, all ages',
			createdByUserId: pick(staffUsers).id
		})
		.returning();
	rows.push(workParty);

	/** The prototype and its occurrences, which share one poster object below. */
	const seriesEventIds: string[] = [];

	// Recurring CMC event: a weekly open mic. Prototype is a published past
	// occurrence; future occurrences are materialized as drafts (as the
	// generation job would produce), each with its own space reservation.
	{
		const creator = pick(staffUsers);
		const protoDay = -7;
		const hour = 19;
		const duration = 3;
		const protoStart = ptDate(protoDay, hour);

		const protoEventId = crypto.randomUUID();
		const protoHeld = await createEventReservation(
			protoEventId,
			protoDay,
			hour,
			hour + duration,
			creator.id,
			'completed'
		);

		const [proto] = await db
			.insert(eventListing)
			.values({
				id: protoEventId,
				title: 'Weekly Open Mic',
				description: 'Sign up at the door — all skill levels welcome.',
				startsAt: protoStart,
				endsAt: ptDate(protoDay, hour + duration),
				doorsAt: ptDate(protoDay, hour - 0.5),
				status: 'published',
				publishedAt: new Date(protoStart.getTime() - 14 * 86400000),
				tags: 'open mic, all ages, community',
				reservationId: protoHeld?.reservationId,
				projectId: protoHeld?.projectId,
				createdByUserId: creator.id
			})
			.returning();
		rows.push(proto);
		seriesEventIds.push(proto.id);

		const rrule = seedRRule(protoStart, 'weekly');
		const [series] = await db
			.insert(recurringSeries)
			.values({
				prototypeType: 'event_listing',
				prototypeId: proto.id,
				rrule,
				createdBy: creator.id
			})
			.returning();

		await db.run(
			sql`UPDATE event_listing SET recurring_series_id = ${series.id} WHERE id = ${proto.id}`
		);

		for (let w = 1; w <= 2; w++) {
			const instDay = protoDay + w * 7;
			const instEventId = crypto.randomUUID();
			const instHeld = await createEventReservation(
				instEventId,
				instDay,
				hour,
				hour + duration,
				creator.id,
				'confirmed'
			);
			const [inst] = await db
				.insert(eventListing)
				.values({
					id: instEventId,
					title: proto.title,
					description: proto.description,
					startsAt: ptDate(instDay, hour),
					endsAt: ptDate(instDay, hour + duration),
					doorsAt: ptDate(instDay, hour - 0.5),
					status: 'draft',
					tags: proto.tags,
					reservationId: instHeld?.reservationId,
					projectId: instHeld?.projectId,
					recurringSeriesId: series.id,
					createdByUserId: creator.id
				})
				.returning();
			rows.push(inst);
			seriesEventIds.push(inst.id);
		}
	}

	// Posters. The series shares one object across all three of its events; the
	// rest get their own. Two published shows are deliberately left bare so the
	// no-poster card and detail states stay reachable without editing the seed,
	// and every draft and cancelled listing stays bare for the same reason.
	await attachSeedPoster(seriesEventIds, 'weekly-open-mic', 'Weekly Open Mic at the Collective');

	const posterable = rows.filter((e) => e.status === 'published' && !seriesEventIds.includes(e.id));
	for (const [i, e] of posterable.slice(2).entries()) {
		// Alt text on every other one: both the described and the undescribed case
		// have to be renderable, since the poster had nowhere to put it before.
		await attachSeedPoster(
			[e.id],
			`show-${i}`,
			i % 2 === 0 ? 'Gig poster: band name over a photograph of the room' : null
		);
	}

	// A poster staff cleared three days ago: unattached, but kept by its removal record.
	const clearedFor = posterable[0];
	if (clearedFor) {
		const [cleared] = await db
			.insert(media)
			.values({ key: 'events/posters/cleared.jpg', contentType: 'image/jpeg', byteSize: 180_000 })
			.returning();
		await db.insert(mediaRemoval).values({
			mediaId: cleared.id,
			attachableType: 'event_listing',
			attachableId: clearedFor.id,
			slot: 'poster',
			removedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000)
		});
	}

	// Stamp the back-link every event reservation needs.
	//
	// The app books the room *after* the event exists, so `bookerId` is the event
	// id (`event-service.ts`, `generation-job.ts`). This seed has to go the other
	// way round — `event.reservationId` is set at insert — so the reservation is
	// written first and its booker id is filled in here, once every event exists.
	// Without this pass every seeded event booking has a dangling booker, and the
	// staff reservations list reports the whole lot as "Unknown event".
	await db.run(sql`
		update reservation
		set booker_id = (select id from event_listing where event_listing.reservation_id = reservation.id)
		where booker_type = 'event_listing'
			and exists (select 1 from event_listing where event_listing.reservation_id = reservation.id)
	`);
	await syncShowProjects();

	return rows;
}
