import { and, eq, ne, sql, type SQL } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { reservation } from '#lib/server/db/schema/reservation.js';

/**
 * A tour is its own reservation, linked to its practice booking by
 * `tour_for_reservation_id`: it holds the room, with no charge, door code or
 * events. Identifiers are spelled out, as `notAProgramGroup` does, so a
 * correlated subquery cannot bind them to an inner alias.
 */
export function notATourSql(): SQL {
	return sql`"reservation"."tour_for_reservation_id" is null`;
}

/** The live tour row of a practice booking, or null when it has none. */
export async function tourOf(reservationId: string) {
	const [row] = await db
		.select()
		.from(reservation)
		.where(
			and(eq(reservation.tourForReservationId, reservationId), ne(reservation.status, 'cancelled'))
		)
		.limit(1);
	return row ?? null;
}
