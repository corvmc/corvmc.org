import {
	sqliteTable,
	text,
	index,
	uniqueIndex,
	check,
	integer,
	real,
	type AnySQLiteColumn
} from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { user } from './authentication';
import { accessHoldingKinds, bookerTypes, reservationCancellers } from '../../../config';
import { recurringSeries } from './recurring';

// ---------------------------------------------------------------------------
// Reservation domain types
// ---------------------------------------------------------------------------

export const reservationStatuses = [
	'confirmed',
	'completed',
	'no_show',
	'cancelled',
	'waitlisted'
] as const;
export type ReservationStatus = (typeof reservationStatuses)[number];

export interface TimeSlot {
	startTime: string;
	endTime: string;
	available: boolean;
}

export const createReservationSchema = z.object({
	date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date format'),
	startTime: z.string().regex(/^\d{2}:\d{2}$/, 'Invalid time format'),
	endTime: z.string().regex(/^\d{2}:\d{2}$/, 'Invalid time format'),
	notes: z.string().optional(),
	// Only submitted by members who have no usable number on file, so presence is
	// decided in the handler (which knows what's stored) rather than here.
	phone: z.string().trim().optional()
});

export type CreateReservationInput = z.infer<typeof createReservationSchema>;

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

export const reservation = sqliteTable(
	'reservation',
	{
		id: text('id')
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		bookerType: text('booker_type', { enum: bookerTypes }).notNull(),
		bookerId: text('booker_id').notNull(),
		createdByUserId: text('created_by_user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		// Audit trail: set only when a staff member books on the member's behalf.
		// `createdByUserId` stays the owning member (it drives owner authorization
		// and list joins throughout the app).
		createdByStaffId: text('created_by_staff_id').references(() => user.id, {
			onDelete: 'set null'
		}),
		status: text('status', { enum: reservationStatuses }).notNull().default('confirmed'),
		startsAt: integer('starts_at', { mode: 'timestamp' }).notNull(),
		endsAt: integer('ends_at', { mode: 'timestamp' }).notNull(),
		// A show holds the room outright; a member booking does not. Explicit
		// rather than inferred from `booker_type`, which asked "was this created
		// via a listing?" — so advertising a session quietly upgraded its
		// priority. `checkEventAndClosureConflict` is the only reader.
		hardHold: integer('hard_hold', { mode: 'boolean' }).notNull().default(false),
		notes: text('notes'),
		cancellationReason: text('cancellation_reason'),
		// Null on a cancelled row means nobody recorded who: it predates the
		// columns and the backfill found no evidence. `system` has no user.
		cancelledBy: text('cancelled_by', { enum: reservationCancellers }),
		cancelledByUserId: text('cancelled_by_user_id').references(() => user.id, {
			onDelete: 'set null'
		}),
		cancelledAt: integer('cancelled_at', { mode: 'timestamp' }),
		stripePaymentRecordId: text('stripe_payment_record_id'),
		paidAt: integer('paid_at', { mode: 'timestamp' }),
		refundedAt: integer('refunded_at', { mode: 'timestamp' }),
		// Free credit-hours applied to this booking (legacy: reservations.free_hours_used).
		creditsUsed: real('credits_used'),
		// Cash owed at the door after free-hour credits are committed at Confirm.
		// null = not yet committed; 0 = settled (fully credit-covered
		// or comped); > 0 = cash owed. Combined with paidAt: paidAt set ⇒ paid,
		// paidAt null & >0 ⇒ cash owed, paidAt null & 0 ⇒ comped/credit-settled.
		cashDueCents: integer('cash_due_cents'),
		// The lock-assigned user id, recovered by diffing the lock's user list
		// around the add — U-tec's `add` ack carries no id of its own.
		lockAccessId: text('lock_access_id'),
		// Per-reservation door lock code (not backfilled from legacy data).
		lockCode: text('lock_code'),
		// When the code was observed on the physical lock (`sync_status` 1), as
		// opposed to merely queued in U-tec's cloud. Null means we have issued a
		// code but cannot yet promise it opens the door.
		lockSyncedAt: integer('lock_synced_at', { mode: 'timestamp' }),
		// When the member was shown the break-glass code because their own could
		// not be confirmed. This is the audit trail for who was handed it.
		lockFallbackRevealedAt: integer('lock_fallback_revealed_at', { mode: 'timestamp' }),
		recurringSeriesId: text('recurring_series_id').references(() => recurringSeries.id, {
			onDelete: 'set null'
		}),
		// Set on the tour row only: the practice booking it precedes. A tour is its own
		// reservation (no door code, no charge, no events); readers that count or
		// message bookings skip rows where this is set.
		tourForReservationId: text('tour_for_reservation_id').references(
			(): AnySQLiteColumn => reservation.id,
			{ onDelete: 'cascade' }
		),
		waitlistNotifiedAt: integer('waitlist_notified_at', { mode: 'timestamp' }),
		waitlistExpiresAt: integer('waitlist_expires_at', { mode: 'timestamp' }),
		createdAt: integer('created_at', { mode: 'timestamp' })
			.notNull()
			.default(sql`(unixepoch())`),
		updatedAt: integer('updated_at', { mode: 'timestamp' })
			.notNull()
			.default(sql`(unixepoch())`)
	},
	(t) => [
		index('idx_reservation_conflict').on(t.startsAt, t.endsAt),
		index('idx_reservation_user').on(t.createdByUserId, t.status),
		index('idx_reservation_booker').on(t.bookerType, t.bookerId),
		uniqueIndex('uq_recurring_instance')
			.on(t.recurringSeriesId, t.startsAt)
			.where(sql`recurring_series_id IS NOT NULL AND status != 'cancelled'`),
		uniqueIndex('uq_reservation_tour')
			.on(t.tourForReservationId)
			.where(sql`tour_for_reservation_id IS NOT NULL AND status != 'cancelled'`),
		index('idx_reservation_waitlist_expires')
			.on(t.waitlistExpiresAt)
			.where(sql`status = 'waitlisted' AND waitlist_expires_at IS NOT NULL`),
		check('reservation_time_order', sql`ends_at > starts_at`)
	]
);

export const closure = sqliteTable(
	'closure',
	{
		id: text('id')
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		reason: text('reason').notNull(),
		startsAt: integer('starts_at', { mode: 'timestamp' }).notNull(),
		endsAt: integer('ends_at', { mode: 'timestamp' }).notNull(),
		createdAt: integer('created_at', { mode: 'timestamp' })
			.notNull()
			.default(sql`(unixepoch())`)
	},
	(t) => [
		index('idx_closure_time').on(t.startsAt, t.endsAt),
		check('closure_time_order', sql`ends_at > starts_at`)
	]
);

/**
 * The break-glass door code. Only *changes* need connectivity, so a code synced
 * last month still opens the door during today's outage.
 *
 * Exactly one row is active — `syncedAt` set, `retiredAt` null — and a
 * successor is minted before the incumbent is retired, never after, or there
 * would be a window with no working code.
 */
export const lockFallbackCode = sqliteTable(
	'lock_fallback_code',
	{
		id: text('id')
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		/** The keypad code itself. */
		code: text('code').notNull(),
		/** Lock-assigned user id; null until the add is reconciled. */
		lockAccessId: text('lock_access_id'),
		/** Set when the lock reports sync_status 1 — until then it opens nothing. */
		syncedAt: integer('synced_at', { mode: 'timestamp' }),
		/** Set when a confirmed successor has taken over. */
		retiredAt: integer('retired_at', { mode: 'timestamp' }),
		createdAt: integer('created_at', { mode: 'timestamp' })
			.notNull()
			.default(sql`(unixepoch())`)
	},
	(t) => [index('idx_lock_fallback_active').on(t.retiredAt, t.syncedAt)]
);

/**
 * Spare door codes (#2120): lock users added ahead of time, so a booking can be
 * handed a code the lock already holds. Ready means synced, unclaimed and not
 * removed. A claim copies the code onto the booking's lock columns and lasts
 * until the booking ends; a claimed code is never handed out again.
 */
export const lockPoolCode = sqliteTable(
	'lock_pool_code',
	{
		id: text('id')
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		/** The keypad code itself. */
		code: text('code').notNull(),
		/** Lock-assigned user id; null until the add is found in the lock's list. */
		lockAccessId: text('lock_access_id'),
		/** Set when the lock reports sync_status 1. Until then it opens nothing. */
		syncedAt: integer('synced_at', { mode: 'timestamp' }),
		claimedByReservationId: text('claimed_by_reservation_id').references(() => reservation.id, {
			onDelete: 'set null'
		}),
		claimedAt: integer('claimed_at', { mode: 'timestamp' }),
		/** When the lock user was seen gone. Until then a spent code still opens the door. */
		removedAt: integer('removed_at', { mode: 'timestamp' }),
		createdAt: integer('created_at', { mode: 'timestamp' })
			.notNull()
			.default(sql`(unixepoch())`)
	},
	(t) => [
		// One live code per booking, so two passes at once cannot each claim one.
		uniqueIndex('uq_lock_pool_live_claim')
			.on(t.claimedByReservationId)
			.where(sql`removed_at IS NULL`)
	]
);

/**
 * A member's persistent door code. These predate the app, so nothing revoked
 * one when a person stopped being a member.
 *
 * `userId` is nullable because an adopted code may not match an account yet: a
 * row can record that a code is accounted for before anyone has worked out
 * whose it is.
 */
export const lockMemberCode = sqliteTable(
	'lock_member_code',
	{
		id: text('id')
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		userId: text('user_id').references(() => user.id, { onDelete: 'set null' }),
		/** The lock-assigned user id. The handle for revoking: names collide. */
		lockAccessId: text('lock_access_id').notNull(),
		code: text('code'),
		/** The name as it reads on the lock, which is how staff recognise it. */
		label: text('label').notNull(),
		grantedByStaffId: text('granted_by_staff_id').references(() => user.id, {
			onDelete: 'set null'
		}),
		/** Set when the lock reports sync_status 1. */
		syncedAt: integer('synced_at', { mode: 'timestamp' }),
		revokedAt: integer('revoked_at', { mode: 'timestamp' }),
		revokedReason: text('revoked_reason'),
		/** Set on a row created by reconciliation rather than by a staff grant. */
		adoptedAt: integer('adopted_at', { mode: 'timestamp' }),
		createdAt: integer('created_at', { mode: 'timestamp' })
			.notNull()
			.default(sql`(unixepoch())`)
	},
	(t) => [
		// One row per lock user: reconciliation matches on this to decide what is
		// unmanaged, so a duplicate would make a code look adopted twice.
		uniqueIndex('uq_lock_member_code_access').on(t.lockAccessId),
		index('idx_lock_member_code_user').on(t.userId, t.revokedAt)
	]
);

/**
 * One issue of a physical key or an alarm code, closed by its return. Rows are
 * never edited or deleted otherwise, so the table is the issue/return log.
 *
 * `holderName` is required and `holderUserId` is not: a landlord or a
 * contractor can hold a key without an account. `label` names the thing
 * ("Front door key 3", "Alarm user 12"), never the code itself.
 */
export const accessHolding = sqliteTable(
	'access_holding',
	{
		id: text('id')
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		kind: text('kind', { enum: accessHoldingKinds }).notNull(),
		label: text('label').notNull(),
		holderUserId: text('holder_user_id').references(() => user.id, { onDelete: 'set null' }),
		holderName: text('holder_name').notNull(),
		issuedAt: integer('issued_at', { mode: 'timestamp' }).notNull(),
		issuedByUserId: text('issued_by_user_id').references(() => user.id, {
			onDelete: 'set null'
		}),
		notes: text('notes'),
		returnedAt: integer('returned_at', { mode: 'timestamp' }),
		returnedByUserId: text('returned_by_user_id').references(() => user.id, {
			onDelete: 'set null'
		}),
		returnNotes: text('return_notes'),
		createdAt: integer('created_at', { mode: 'timestamp' })
			.notNull()
			.default(sql`(unixepoch())`)
	},
	(t) => [
		index('idx_access_holding_open').on(t.returnedAt, t.issuedAt),
		index('idx_access_holding_holder').on(t.holderUserId)
	]
);

// ---------------------------------------------------------------------------
// Client-safe serialized types
// ---------------------------------------------------------------------------

export type Reservation = typeof reservation.$inferSelect;
export type Closure = typeof closure.$inferSelect;
export type LockFallbackCode = typeof lockFallbackCode.$inferSelect;
export type LockPoolCode = typeof lockPoolCode.$inferSelect;
export type LockMemberCode = typeof lockMemberCode.$inferSelect;
export type AccessHolding = typeof accessHolding.$inferSelect;
