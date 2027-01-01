import {
	production,
	productionExpense,
	productionTillCount
} from '../../src/lib/server/db/schema/production';
import { eventListing } from '../../src/lib/server/db/schema/event';
import { project } from '../../src/lib/server/db/schema/project';
import { batchInsert, db } from './db';
import { insertShowProductions, syncShowProjects } from './show-project';
import { eq, inArray } from 'drizzle-orm';
import { type SeedEvent, type SeedUser } from './types';

/**
 * The ops record behind a CMC show.
 *
 * Every status the enum allows appears here, including the awkward ones: an
 * index whose status column only ever shows two values proves nothing about the
 * six-state machine underneath it, and `settled` and `closed` have no button to
 * reach them yet — the settlement worksheet and the close-out are later phases —
 * so seeding is the only way either renders at all.
 *
 * One CMC show is deliberately left **without** a production, because the empty
 * cell on the index and the "Add production" button on the event page are both
 * states that need to be reachable locally.
 */

/** Times relative to a show's own start, in hours. */
function schedule(startsAt: Date) {
	const at = (hours: number) => new Date(startsAt.getTime() + hours * 3_600_000);
	return {
		loadInAt: at(-3),
		soundcheckAt: at(-1.5),
		firstSetAt: at(0.5),
		curfewAt: at(3),
		loadOutBy: at(4)
	};
}

export async function seedProductions(events: SeedEvent[], users: SeedUser[]) {
	console.log('Seeding productions...');

	const producer = users[0]?.id ?? null;
	const now = new Date();

	const past = events.filter((e) => e.status === 'published' && e.startsAt < now);
	const upcoming = events.filter((e) => e.status === 'published' && e.startsAt >= now);
	const drafts = events.filter((e) => e.status === 'draft');
	const cancelled = events.filter((e) => e.status === 'cancelled');

	const rows: (typeof production.$inferInsert)[] = [];
	const used = new Set<string>();

	// The listing names the production now (#1202), so the event id rides
	// alongside the insert payload rather than in it, positionally paired.
	const eventIds: string[] = [];

	function add(
		event: SeedEvent | undefined,
		status: NonNullable<(typeof production.$inferSelect)['status']>,
		extras: Partial<typeof production.$inferInsert> = {}
	) {
		if (!event || used.has(event.id)) return;
		used.add(event.id);
		eventIds.push(event.id);
		rows.push({
			status,
			createdByUserId: producer,
			...extras
		});
	}

	// A night that has been run, settled and closed out — the far end of the
	// machine, and the only way `settled` and `closed` appear on screen at all.
	add(past[0], 'closed', {
		...schedule(past[0]?.startsAt ?? now),
		internalNotes: 'Settled in cash the same night. Receipts in the folder.'
	});
	add(past[1], 'settled', {
		...schedule(past[1]?.startsAt ?? now),
		internalNotes: 'Payouts sent; close-out still owed.'
	});
	add(past[2], 'completed', {
		...schedule(past[2]?.startsAt ?? now)
	});

	// The live work: one show fully advanced, one still waiting on an answer.
	add(upcoming[0], 'confirmed', {
		...schedule(upcoming[0]?.startsAt ?? now),
		// Met: the bill has as many acts as it asked for, so it is finished
		// rather than short. The contrast with `upcoming[1]` is the point.
		actsWanted: 3,
		internalNotes: 'Backline is ours except the drum kit — headliner brings their own.'
	});
	// A bill that says out loud it is not finished. Six is comfortably above
	// what the event seed credits this listing, so the Short-of-acts filter
	// always has something to find — which is the whole question #859 made
	// askable.
	add(upcoming[1], 'offered', {
		actsWanted: 6,
		internalNotes: 'Offer out to the booking agent; no answer as of this morning.'
	});

	// A show somebody has started thinking about, with no times yet — the shape
	// a production has for most of its life.
	add(drafts[0], 'draft');

	// Cancelled listings drag their production back with them; seeding one that
	// way keeps the index honest about what a cancelled row looks like.
	add(cancelled[0], 'cancelled', { internalNotes: 'Headliner cancelled the tour.' });

	// upcoming[2] and everything after it stay production-less on purpose.

	// A show that holds its own room already has a production (seed/events.ts);
	// that one takes the status, so its hold stays booked to what the listing
	// announces (#2143). The rest get a new one. The rows come back because the
	// run of show hangs off them.
	const existing = new Map(
		(
			await db
				.select({ eventId: eventListing.id, productionId: production.id })
				.from(eventListing)
				.innerJoin(production, eq(production.projectId, eventListing.projectId))
				.where(inArray(eventListing.id, eventIds))
		).map((r) => [r.eventId, r.productionId])
	);
	const fresh = await insertShowProductions(rows.filter((_, i) => !existing.has(eventIds[i])));
	const inserted: (typeof production.$inferSelect)[] = [];
	for (const [i, row] of rows.entries()) {
		const productionId = existing.get(eventIds[i]);
		if (productionId) {
			const [updated] = await db
				.update(production)
				.set(row)
				.where(eq(production.id, productionId))
				.returning();
			inserted.push(updated);
		} else {
			const created = fresh.shift()!;
			await db
				.update(eventListing)
				.set({ projectId: created.projectId })
				.where(eq(eventListing.id, eventIds[i]));
			inserted.push(created);
		}
	}
	await syncShowProjects();

	// A show started from the Production template, before its listing exists (#2387).
	const [unlisted] = await insertShowProductions([{ status: 'draft', createdByUserId: producer }]);
	await db
		.update(project)
		.set({ name: 'Winter benefit' })
		.where(eq(project.id, unlisted.projectId!));

	/** What the downstream seeds ask for: the row plus the listing it announces. */
	const withEvent = inserted.map((row, i) => ({ ...row, eventId: eventIds[i] }));

	// One show's costs, so a net deal has a denominator and the settlement
	// worksheet has something to subtract. The insurance line is deliberately
	// not deductible: it is the collective's cost whatever happens, and an act
	// on a percentage of net does not share it.
	const settledShow = withEvent.find((p) => p.status === 'completed') ?? inserted[0];
	// Already settled, so these costs are in the ledger and on Money's list.
	const booked = withEvent.find((p) => p.status === 'settled');
	if (booked) {
		await batchInsert(productionExpense, [
			{
				productionId: booked.id,
				label: 'Sound engineer',
				category: 'sound' as const,
				amountCents: 12_000
			},
			{
				productionId: booked.id,
				label: 'Ice and water',
				category: 'hospitality' as const,
				amountCents: 1_800,
				paidBy: 'owed' as const,
				paidByUserId: users[1].id
			},
			{
				productionId: booked.id,
				label: 'Poster printing',
				category: 'other' as const,
				amountCents: 3_000,
				paidBy: 'gift' as const,
				paidByUserId: users[2].id
			}
		]);
	}
	if (settledShow) {
		await batchInsert(productionExpense, [
			{
				productionId: settledShow.id,
				label: 'Sound engineer',
				category: 'sound' as const,
				amountCents: 15_000,
				deductible: true
			},
			{
				productionId: settledShow.id,
				label: 'Door staff',
				category: 'staffing' as const,
				amountCents: 8_000,
				paidBy: 'gift' as const,
				paidByUserId: users[2].id,
				deductible: true
			},
			{
				productionId: settledShow.id,
				label: 'Rider — green room',
				category: 'hospitality' as const,
				amountCents: 4_500,
				paidBy: 'owed' as const,
				paidByUserId: users[1].id,
				deductible: true
			},
			{
				productionId: settledShow.id,
				label: 'PA insurance, annual share',
				category: 'other' as const,
				amountCents: 12_000,
				deductible: false
			}
		]);

		// Two handoffs by two people and a staff count that matches their sum:
		// the agreed case, with no warning to show.
		const night =
			events.find((e) => 'eventId' in settledShow && e.id === settledShow.eventId)?.startsAt ?? now;
		const counter = users[1]?.id ?? producer;
		const minutesAfter = (m: number) => new Date(night.getTime() + m * 60_000);
		await batchInsert(productionTillCount, [
			{
				productionId: settledShow.id,
				kind: 'handoff' as const,
				cashCents: 21_000,
				countedByUserId: producer,
				countedAt: minutesAfter(90)
			},
			{
				productionId: settledShow.id,
				kind: 'handoff' as const,
				cashCents: 18_500,
				countedByUserId: counter,
				countedAt: minutesAfter(180)
			},
			{
				productionId: settledShow.id,
				kind: 'staff' as const,
				cashCents: 39_500,
				countedByUserId: producer,
				countedAt: minutesAfter(210)
			}
		]);
	}

	return {
		productions: rows.length,
		withoutProduction: upcoming.length - 2,
		rows: withEvent
	};
}
