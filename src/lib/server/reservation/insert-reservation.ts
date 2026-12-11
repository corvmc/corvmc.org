import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { group } from '#lib/server/db/schema/group.js';
import { reservation } from '#lib/server/db/schema/reservation.js';

type NewReservation = typeof reservation.$inferInsert;

/**
 * The one way a reservation row is written. A club or committee holds the room
 * free (#247), so its booking is written settled, `cashDueCents = 0`;
 * a null there reads as owed in full. `scripts/reservation-insert.spec.ts`
 * keeps every other insert out. An empty `bookerId` is refused: `(bookerType,
 * bookerId)` is how a booking is matched to its booker (#3447).
 */
export async function insertReservation(values: NewReservation) {
	if (!values.bookerId) throw new Error('A reservation needs a booker id');
	const free = values.bookerType === 'group' && (await isProgram(values.bookerId));
	const [row] = await db
		.insert(reservation)
		.values(free ? { ...values, cashDueCents: 0 } : values)
		.returning();
	return row;
}

async function isProgram(groupId: string): Promise<boolean> {
	const [row] = await db
		.select({ kind: group.kind })
		.from(group)
		.where(eq(group.id, groupId))
		.limit(1);
	return !!row && row.kind !== 'band';
}

/**
 * The tour a new member walks through before a booking: its own confirmed
 * reservation for the `tourMinutes` before `practice` starts, linked to it,
 * with no charge. Returned unexecuted so a caller can batch it with the write
 * that makes the booking real (#3511). The booker is the toured member.
 */
export function tourInsert(
	practice: { id: string; createdByUserId: string; startsAt: Date },
	tourMinutes: number
) {
	return db.insert(reservation).values({
		bookerType: 'user',
		bookerId: practice.createdByUserId,
		createdByUserId: practice.createdByUserId,
		status: 'confirmed',
		startsAt: new Date(practice.startsAt.getTime() - tourMinutes * 60_000),
		endsAt: practice.startsAt,
		cashDueCents: 0,
		creditsUsed: 0,
		tourForReservationId: practice.id
	});
}

/** A booking and its tour, written together or not at all. */
export async function insertReservationWithTour(values: NewReservation, tourMinutes: number) {
	if (!values.bookerId) throw new Error('A reservation needs a booker id');
	const id = values.id ?? crypto.randomUUID();
	const [rows] = await db.batch([
		db
			.insert(reservation)
			.values({ ...values, id })
			.returning(),
		tourInsert(
			{ id, createdByUserId: values.createdByUserId, startsAt: values.startsAt },
			tourMinutes
		)
	]);
	return rows[0];
}
