import { db, getRowCount } from '#lib/server/db/index.js';
import { reservation } from '#lib/server/db/schema/reservation.js';
import {
	eq,
	ne,
	and,
	or,
	lt,
	gt,
	gte,
	desc,
	asc,
	count,
	isNull,
	isNotNull,
	inArray,
	notInArray,
	not,
	sql,
	type AnyColumn
} from 'drizzle-orm';
import { validateBooking, hasConflict, getConflictDetails, noticeFor } from './conflict-service';
import { getReservationConfig } from './config';
import { notAProgramHold } from './program-hold';
import { insertReservation, insertReservationWithTour, tourInsert } from './insert-reservation';
import { heldBySameBooker } from './same-booker-hold';
import { tourOf } from './tour';
import { owesMoneySql, paymentDueSql, payableStatusSql } from './payment-due';
import { isPayableStatus } from '#lib/utils/reservation-actions.js';
import { refund } from '#lib/server/finance/payment-service.js';
import { reverseReservationCredits } from './reservation-credit-service';
import { domainEvents } from '#lib/server/event-bus/event-bus.js';
import { user } from '#lib/server/db/schema/authentication.js';
import { groupMember } from '#lib/server/db/schema/group.js';
import { group } from '#lib/server/db/schema/group.js';
import { formatDateInTz, formatTimeInTz } from './timezone';
import { DEFAULT_TIMEZONE } from '#lib/config.js';
import type { ReservationStatus } from '#lib/server/db/schema/reservation.js';
import type { BookerType, ReservationCanceller } from '#lib/config.js';
import { captureException } from '#lib/server/sentry.js';
import { recordAuditEntry, type AuditEntryInput } from '#lib/server/audit/audit-service.js';
import { DomainError } from '#lib/server/domain-error.js';

// ---------------------------------------------------------------------------
// ReservationService — create and cancel reservations
// ---------------------------------------------------------------------------

export class ReservationConflictError extends DomainError {
	readonly httpStatus = 409;
	constructor() {
		super('Time slot is not available');
		this.name = 'ReservationConflictError';
	}
}

/** The booker already holds this time: a duplicate, not a slot to wait for (#3031). */
export class DuplicateBookingError extends DomainError {
	readonly httpStatus = 409;
	constructor() {
		super('You already have this time booked');
		this.name = 'DuplicateBookingError';
	}
}

export class ReservationValidationError extends DomainError {
	readonly httpStatus = 400;
	constructor(message: string) {
		super(message);
		this.name = 'ReservationValidationError';
	}
}

/**
 * Thrown when a reservation can't transition to the requested state — e.g.
 * cancelling an already-cancelled reservation, or a concurrent status change.
 * These are expected conflicts (stale UI, double-click), not server faults.
 */
export class ReservationStateError extends DomainError {
	readonly httpStatus = 409;
	constructor(message: string) {
		super(message);
		this.name = 'ReservationStateError';
	}
}

export class ReservationNotFoundError extends DomainError {
	readonly httpStatus = 404;
	constructor() {
		super('Reservation not found');
		this.name = 'ReservationNotFoundError';
	}
}

export class ReservationAuthorizationError extends DomainError {
	readonly httpStatus = 403;
	constructor(message: string) {
		super(message);
		this.name = 'ReservationAuthorizationError';
	}
}

// ---------------------------------------------------------------------------
// create()
// ---------------------------------------------------------------------------

export interface CreateReservationParams {
	userId: string;
	bookerType: BookerType;
	bookerId: string;
	startsAt: Date;
	endsAt: Date;
	notes?: string;
}

export interface ReservationRow {
	id: string;
	bookerType: string;
	bookerId: string;
	createdByUserId: string;
	status: string;
	startsAt: Date;
	endsAt: Date;
	tourForReservationId: string | null;
	notes: string | null;
	cancellationReason: string | null;
	stripePaymentRecordId: string | null;
	lockAccessId: string | null;
	createdAt: Date;
	updatedAt: Date;
}

export async function create(params: CreateReservationParams): Promise<ReservationRow> {
	const { userId, bookerType, bookerId, endsAt, notes } = params;

	// Validate time constraints
	const validation = await validateBooking(params.startsAt, endsAt, { bookerType, userId });
	if (!validation.valid) {
		throw new ReservationValidationError(validation.error!);
	}
	// A new member's tour is its own booking in the half hour before the time they
	// asked for (#2568, #3511); the room is held from its start.
	const tourMinutes = validation.tourMinutes ?? 0;
	const heldFrom = new Date(params.startsAt.getTime() - tourMinutes * 60_000);

	// Conflict check then insert (D1 doesn't support interactive transactions)
	const conflicts = await db
		.select({ id: reservation.id })
		.from(reservation)
		.where(
			and(
				notInArray(reservation.status, ['cancelled', 'waitlisted']),
				lt(reservation.startsAt, endsAt),
				gt(reservation.endsAt, heldFrom)
			)
		);

	if (conflicts.length > 0) {
		throw new ReservationConflictError();
	}

	// Booking is the confirmation: there is no later step that asks the member
	// to re-assert it (#2502). `cash_due_cents` stays null until priced, so any
	// cash owed settles at the desk or by paying ahead.
	const values = {
		bookerType,
		bookerId,
		createdByUserId: userId,
		status: 'confirmed' as const,
		startsAt: params.startsAt,
		endsAt,
		notes: notes ?? null
	};
	const row =
		tourMinutes > 0
			? await insertReservationWithTour(values, tourMinutes)
			: await insertReservation(values);

	// Post-insert re-check narrows the check-then-insert race: two concurrent
	// bookings can both pass the check above, but at least one of them sees the
	// other here and backs out (compensating delete — no transactions on D1).
	const raced = await db
		.select({ id: reservation.id })
		.from(reservation)
		.where(
			and(
				ne(reservation.id, row.id),
				ne(sql`coalesce(${reservation.tourForReservationId}, '')`, row.id),
				notInArray(reservation.status, ['cancelled', 'waitlisted']),
				lt(reservation.startsAt, endsAt),
				gt(reservation.endsAt, heldFrom)
			)
		);

	if (raced.length > 0) {
		await db.batch([
			db.delete(reservation).where(eq(reservation.tourForReservationId, row.id)),
			db.delete(reservation).where(eq(reservation.id, row.id))
		]);
		throw new ReservationConflictError();
	}

	// After the race check, never before: a booking that gets compensated away
	// above must not have announced itself to anybody.
	await emitCreated(row);
	if (row.status === 'confirmed') await announceConfirmed(row.id);

	return row;
}

/**
 * Tell the bus a booking exists.
 *
 * Costs one `user` read per booking, which `cancel()` already pays for the same
 * reason — a listener needs a name and an address, and re-reading the row from
 * inside a listener would cost the same lookup later and lose the ordering.
 */
async function emitCreated(row: typeof reservation.$inferSelect): Promise<void> {
	const TZ = DEFAULT_TIMEZONE;
	const [owner] = await db
		.select({ name: user.name, email: user.email })
		.from(user)
		.where(eq(user.id, row.createdByUserId))
		.limit(1);

	await domainEvents.emit('reservation.created', {
		reservationId: row.id,
		userId: row.createdByUserId,
		userName: owner?.name ?? '',
		userEmail: owner?.email ?? '',
		date: formatDateInTz(row.startsAt, TZ),
		startTime: formatTimeInTz(row.startsAt, TZ),
		endTime: formatTimeInTz(row.endsAt, TZ),
		bookerType: row.bookerType,
		startsAt: row.startsAt.toISOString(),
		endsAt: row.endsAt.toISOString(),
		createdByStaffId: row.createdByStaffId,
		recurringSeriesId: row.recurringSeriesId
	});
}

// ---------------------------------------------------------------------------
// createWaitlisted() — create with waitlisted status (skip conflict check)
// ---------------------------------------------------------------------------

/**
 * Take a place in the queue, and say nothing about it.
 *
 * A queue position is not a visit: nobody turns up, and the row can still be
 * cancelled out from under itself by `expireWaitlisted()` without a
 * `reservation.cancelled` to clean up after it. `announceWaitlistConfirmed()`
 * is where the announcement happens instead.
 */
export async function createWaitlisted(params: CreateReservationParams): Promise<ReservationRow> {
	const { userId, bookerType, bookerId, endsAt, notes } = params;

	const validation = await validateBooking(params.startsAt, endsAt, { bookerType, userId });
	if (!validation.valid) {
		throw new ReservationValidationError(validation.error!);
	}
	// The queue holds no tour: confirming the place books it (#3511).
	const startsAt = params.startsAt;

	if (await heldBySameBooker({ bookerType, bookerId, startsAt, endsAt })) {
		throw new DuplicateBookingError();
	}

	const row = await insertReservation({
		bookerType,
		bookerId,
		createdByUserId: userId,
		status: 'waitlisted',
		startsAt,
		endsAt,
		notes: notes ?? null
	});

	return row;
}

/**
 * A member takes the place the queue offered them. The tour a new member owes
 * is booked now, with the confirmation, since the queue held none (#3511): the
 * slot has to be free from the tour's start, and the status change and the
 * tour are one batch.
 */
export async function confirmWaitlistedBooking(row: {
	id: string;
	createdByUserId: string;
	bookerType: string;
	startsAt: Date;
	endsAt: Date;
}): Promise<void> {
	const notice = await noticeFor(await getReservationConfig(), {
		userId: row.createdByUserId,
		bookerType: row.bookerType as BookerType
	});
	const heldFrom = new Date(row.startsAt.getTime() - notice.tourMinutes * 60_000);
	const overlapping = () =>
		db
			.select({ id: reservation.id })
			.from(reservation)
			.where(
				and(
					notInArray(reservation.status, ['cancelled', 'waitlisted']),
					lt(reservation.startsAt, row.endsAt),
					gt(reservation.endsAt, heldFrom),
					ne(reservation.id, row.id),
					or(isNull(reservation.tourForReservationId), ne(reservation.tourForReservationId, row.id))
				)
			)
			.limit(1);

	if ((await overlapping()).length > 0) throw new ReservationConflictError();

	const confirm = db
		.update(reservation)
		.set({
			status: 'confirmed',
			waitlistNotifiedAt: null,
			waitlistExpiresAt: null,
			updatedAt: new Date()
		})
		.where(eq(reservation.id, row.id));
	await db.batch(
		notice.tourMinutes > 0 ? [confirm, tourInsert(row, notice.tourMinutes)] : [confirm]
	);

	// Post-write re-check narrows the check-then-write race (no transactions on
	// D1): back out to waitlisted, and drop the tour, rather than leave a
	// double-booked slot.
	if ((await overlapping()).length > 0) {
		await db.batch([
			db.delete(reservation).where(eq(reservation.tourForReservationId, row.id)),
			db
				.update(reservation)
				.set({ status: 'waitlisted', updatedAt: new Date() })
				.where(eq(reservation.id, row.id))
		]);
		throw new ReservationConflictError();
	}
}

/**
 * A queued booking has just become a real one — announce it.
 *
 * The `waitlisted -> confirmed` transition is the moment a queue position turns
 * into somebody turning up, so it is the moment `reservation.created` is owed:
 * a member whose very first booking went through the waitlist gets the same
 * orientation shift as one who booked a free slot outright.
 *
 * Deliberately *not* `promoteNextWaitlisted()`, which is the other candidate and
 * the wrong one. Promotion offers the slot — it stamps the 24h window and
 * emails — and leaves the row `waitlisted`, where `expireWaitlisted()` can still
 * cancel it without emitting `reservation.cancelled`. An orientation raised
 * there would outlive the booking it was raised for.
 *
 * Re-reads under the same status filter the conflict scans use rather than
 * trusting the caller's row, so a confirmation that the post-update race check
 * rolled back to `waitlisted` announces nothing.
 */
export async function announceWaitlistConfirmed(reservationId: string): Promise<void> {
	const [row] = await db
		.select()
		.from(reservation)
		.where(
			and(
				eq(reservation.id, reservationId),
				notInArray(reservation.status, ['cancelled', 'waitlisted'])
			)
		)
		.limit(1);

	if (!row) return;

	await emitCreated(row);
	await announceConfirmed(row.id);
}

/**
 * Tell the bus a booking is confirmed.
 *
 * Call it only where a row *becomes* confirmed — insert, staff insert,
 * recurring generation, waitlist promotion — never where a confirmed row is
 * paid or settled, or the member is told twice (#2502). It re-reads under the
 * status it announces, so a write rolled back afterwards announces nothing.
 */
export async function announceConfirmed(reservationId: string): Promise<void> {
	const [row] = await db
		.select()
		.from(reservation)
		.where(and(eq(reservation.id, reservationId), eq(reservation.status, 'confirmed')))
		.limit(1);

	if (!row) return;

	const TZ = DEFAULT_TIMEZONE;
	const [owner] = await db
		.select({ name: user.name, email: user.email })
		.from(user)
		.where(eq(user.id, row.createdByUserId))
		.limit(1);

	// Best-effort, unlike `reservation.created`. Every caller is mid-payment or
	// mid-confirm, so a listener that throws would fail a member's booking after
	// their money has already moved.
	try {
		await domainEvents.emit('reservation.confirmed', {
			reservationId: row.id,
			userId: row.createdByUserId,
			userName: owner?.name ?? '',
			userEmail: owner?.email ?? '',
			date: formatDateInTz(row.startsAt, TZ),
			startTime: formatTimeInTz(row.startsAt, TZ),
			endTime: formatTimeInTz(row.endsAt, TZ)
		});
	} catch (err) {
		captureException(err, { event: 'reservation.confirmed', reservationId: row.id });
	}
}

// ---------------------------------------------------------------------------
// staffCreate() — skip validation and conflict checks
// ---------------------------------------------------------------------------

export interface StaffCreateReservationParams extends CreateReservationParams {
	status?: ReservationStatus;
	/** The staff member performing the booking — recorded as the audit trail. */
	staffUserId?: string;
	/**
	 * This hold blocks a recurring series outright. Only a show does; a member
	 * booking is soft and can be waitlisted behind one.
	 */
	hardHold?: boolean;
}

export async function staffCreate(params: StaffCreateReservationParams): Promise<ReservationRow> {
	const {
		userId,
		bookerType,
		bookerId,
		startsAt,
		endsAt,
		notes,
		status = 'confirmed',
		staffUserId,
		hardHold = false
	} = params;

	if (startsAt >= endsAt)
		throw new ReservationValidationError('Reservation must end after it starts');

	const row = await insertReservation({
		bookerType,
		bookerId,
		createdByUserId: userId,
		createdByStaffId: staffUserId ?? null,
		status,
		startsAt,
		endsAt,
		notes: notes ?? null,
		hardHold
	});

	// A desk booking on a member's behalf is still that member's first visit —
	// `createdByUserId` is the owning member here by design, and
	// `createdByStaffId` carries the audit trail.
	await emitCreated(row);
	// A row that lands directly in `confirmed` never passes through a confirm
	// path, so this is the only place that moment exists for it.
	if (row.status === 'confirmed') await announceConfirmed(row.id);

	return row;
}

/**
 * Waive what a confirmed or completed booking owes; its status is unchanged. `cashDueCents = 0` is also what retires the
 * member's "Pay online" link, which `getReservationPayment` gates on.
 */
export async function comp(reservationId: string): Promise<void> {
	const [row] = await db
		.select({ status: reservation.status, cashDueCents: reservation.cashDueCents })
		.from(reservation)
		.where(eq(reservation.id, reservationId))
		.limit(1);
	if (!row) throw new ReservationNotFoundError();
	if (!isPayableStatus(row.status))
		throw new ReservationStateError(`Cannot comp a reservation with status "${row.status}"`);

	await db
		.update(reservation)
		.set({ cashDueCents: 0, updatedAt: new Date() })
		.where(and(eq(reservation.id, reservationId), payableStatusSql()));
	await recordReservationAudit(reservationId, (when) => ({
		action: 'reservation.comped',
		details: { ...when, waivedCents: row.cashDueCents ?? 0 }
	}));
}

type ReservationAudit = Extract<
	AuditEntryInput,
	{ action: 'reservation.comped' | 'reservation.refunded' | 'reservation.conflict_overridden' }
>;

/**
 * One audit row about a booking, on the member who booked, with its slot in
 * the space's zone as `reservation.cancelled_by_staff` carries it.
 */
export async function recordReservationAudit(
	reservationId: string,
	build: (when: {
		reservationId: string;
		date: string;
		startTime: string;
		endTime: string;
	}) => Omit<ReservationAudit, 'subject'>
): Promise<void> {
	const [row] = await db
		.select({
			userId: reservation.createdByUserId,
			startsAt: reservation.startsAt,
			endsAt: reservation.endsAt,
			name: user.name
		})
		.from(reservation)
		.leftJoin(user, eq(user.id, reservation.createdByUserId))
		.where(eq(reservation.id, reservationId))
		.limit(1);
	if (!row) return;
	const TZ = DEFAULT_TIMEZONE;
	const entry = build({
		reservationId,
		date: formatDateInTz(row.startsAt, TZ),
		startTime: formatTimeInTz(row.startsAt, TZ),
		endTime: formatTimeInTz(row.endsAt, TZ)
	});
	await recordAuditEntry({
		...entry,
		subject: { type: 'user', id: row.userId, label: row.name }
	} as AuditEntryInput);
}

/**
 * Record that staff put a reservation over others or a closure. Called after
 * the write, and only when something overlaps, so `overrideConflicts` set on a
 * free window leaves no entry. The reservation itself is left out of its own
 * conflicts.
 */
export async function recordConflictOverride(
	reservationId: string,
	kind: 'hold' | 'retime' | 'booking',
	startsAt: Date,
	endsAt: Date
): Promise<void> {
	const overlaps = await getConflictDetails(startsAt, endsAt);
	const conflictingReservationIds = overlaps.flatMap((c) =>
		c.type === 'reservation' && c.id && c.id !== reservationId ? [c.id] : []
	);
	const closureCount = overlaps.filter((c) => c.type === 'closure').length;
	if (conflictingReservationIds.length === 0 && closureCount === 0) return;
	await recordReservationAudit(reservationId, (when) => ({
		action: 'reservation.conflict_overridden',
		details: { ...when, kind, conflictingReservationIds, closureCount }
	}));
}

// ---------------------------------------------------------------------------
// adjustWindow() — re-time a booking without replacing it
// ---------------------------------------------------------------------------

/**
 * Move an existing reservation's window in place.
 *
 * The alternative — cancel the row and create a replacement — loses everything
 * the row carries that is not in the caller's hands, and the expensive one is
 * `lockCode`. A replacement would be minted a second code, and the code already
 * issued keeps working against a cancelled row until its original window ends.
 *
 * Same row, same status, same code. The caller is responsible for re-syncing
 * the lock's own window — that is `lock-service.syncAccessWindow`, and it is
 * deliberately not called from here: this module knows about rooms, not doors.
 *
 * Returns the window as it was, which is what the lock needs to find the
 * temporary user it has to replace.
 */
export async function adjustWindow(
	reservationId: string,
	startsAt: Date,
	endsAt: Date,
	opts?: { overrideConflicts?: boolean }
): Promise<{ previousStartsAt: Date; previousEndsAt: Date }> {
	if (startsAt >= endsAt)
		throw new ReservationValidationError('Reservation must end after it starts');

	const [row] = await db
		.select({
			startsAt: reservation.startsAt,
			endsAt: reservation.endsAt,
			createdByUserId: reservation.createdByUserId
		})
		.from(reservation)
		.where(eq(reservation.id, reservationId))
		.limit(1);

	if (!row) throw new ReservationNotFoundError();

	// A linked tour moves by the same delta, and the room is checked over both.
	const tour = await tourOf(reservationId);
	const shift = startsAt.getTime() - row.startsAt.getTime();
	const tourWindow = tour
		? {
				startsAt: new Date(tour.startsAt.getTime() + shift),
				endsAt: new Date(tour.endsAt.getTime() + shift)
			}
		: null;

	// Excluding this reservation (and its tour) from its own comparison — a
	// booking cannot conflict with the hold it is moving.
	if (!opts?.overrideConflicts) {
		const from = tourWindow ? tourWindow.startsAt : startsAt;
		const excluded = tour ? [reservationId, tour.id] : reservationId;
		if (await hasConflict(from, endsAt, excluded)) {
			throw new ReservationConflictError();
		}
	}

	// Atomic conditional update, in the shape of updateStatus(): only a live
	// booking can be re-timed, and a row cancelled between the read and the
	// write must not silently come back.
	const adjustable: ReservationStatus[] = ['confirmed'];
	const moveRow = db
		.update(reservation)
		.set({ startsAt, endsAt, updatedAt: new Date() })
		.where(and(eq(reservation.id, reservationId), inArray(reservation.status, adjustable)));
	const [result] = await db.batch(
		tourWindow && tour
			? [
					moveRow,
					db
						.update(reservation)
						.set({ ...tourWindow, updatedAt: new Date() })
						.where(and(eq(reservation.id, tour.id), inArray(reservation.status, adjustable)))
				]
			: [moveRow]
	);

	if (getRowCount(result) === 0) {
		const [current] = await db
			.select({ status: reservation.status })
			.from(reservation)
			.where(eq(reservation.id, reservationId))
			.limit(1);

		if (!current) throw new ReservationNotFoundError();
		throw new ReservationStateError(`Cannot re-time a reservation with status "${current.status}"`);
	}

	if (opts?.overrideConflicts)
		await recordConflictOverride(reservationId, 'retime', startsAt, endsAt);

	// Anything pinned to the old window has to move with it — an orientation
	// shift is fifteen minutes before a booking that is no longer at that time.
	await domainEvents.emit('reservation.rescheduled', {
		reservationId,
		userId: row.createdByUserId,
		previousStartsAt: row.startsAt.toISOString(),
		previousEndsAt: row.endsAt.toISOString(),
		startsAt: startsAt.toISOString(),
		endsAt: endsAt.toISOString()
	});

	return { previousStartsAt: row.startsAt, previousEndsAt: row.endsAt };
}

// ---------------------------------------------------------------------------
// cancel()
// ---------------------------------------------------------------------------

export async function cancel(
	reservationId: string,
	userId: string,
	reason?: string,
	options?: {
		/**
		 * Staff acting on someone else's booking. Skips the ownership check AND
		 * the already-started check, and records the cancellation as staff-made
		 * unless the person acting is the one who booked it.
		 */
		staffOverride?: boolean;
		/**
		 * The caller has already established that this user may cancel this
		 * booking on someone else's behalf — today, a band admin cancelling one of
		 * their own band's sessions. Deliberately narrower than `staffOverride`:
		 * it waives *only* the ownership check. A band admin still cannot cancel a
		 * session that has already started, and the cancellation is still recorded
		 * as `member` — the waitlist and notification listeners key on that, so
		 * reusing `staffOverride` here would misattribute it.
		 */
		authorizedActor?: boolean;
		/**
		 * Who this cancellation is *by*, when that is not what `staffOverride`
		 * implies. A cron passes `'system'`: the flag waives the permission and
		 * past-start checks, which a job needs, but it is not evidence that a
		 * person acted — and the member's email says which.
		 */
		actor?: ReservationCanceller;
		/** Recorded as the canceller when `userId` is not the person acting; null for nobody. */
		actorUserId?: string | null;
	}
): Promise<void> {
	// Read current state to check authorization and determine refund eligibility
	const [row] = await db
		.select()
		.from(reservation)
		.where(eq(reservation.id, reservationId))
		.limit(1);

	if (!row) {
		throw new ReservationNotFoundError();
	}

	if (!options?.staffOverride && !options?.authorizedActor && row.createdByUserId !== userId) {
		throw new ReservationAuthorizationError('Not authorized to cancel this reservation');
	}

	const status = row.status as ReservationStatus;

	if (status === 'cancelled' || status === 'completed' || status === 'no_show') {
		throw new ReservationStateError(`Cannot cancel a reservation with status "${status}"`);
	}

	if (!options?.staffOverride && row.startsAt.getTime() <= Date.now()) {
		throw new ReservationStateError('Cannot cancel a reservation that has already started');
	}

	if (row.tourForReservationId && !options?.staffOverride) {
		throw new ReservationAuthorizationError('A tour cancels with its booking');
	}

	// A job passes '' as `userId`; nobody is recorded for it.
	const cancelledByUserId =
		options?.actorUserId !== undefined ? options.actorUserId : userId || null;
	// Decided by relationship, not role: staff cancelling their own booking is a
	// member cancellation, so it is neither emailed nor audited as staff's (#1690).
	const actor: ReservationCanceller =
		options?.actor ??
		(options?.staffOverride && cancelledByUserId !== row.createdByUserId ? 'staff' : 'member');

	// Atomic conditional update — only cancels if status hasn't changed since read
	const cancellable: ReservationStatus[] = ['confirmed', 'waitlisted'];
	const cancelledFields = {
		status: 'cancelled' as const,
		cancellationReason: reason ?? null,
		cancelledBy: actor,
		cancelledByUserId: actor === 'system' ? null : cancelledByUserId,
		cancelledAt: new Date(),
		// Clear the credit-commit marker: credits are reversed below, so a stale
		// cashDueCents/creditsUsed must not survive into any later path
		// (commitReservationCredits treats non-null cashDueCents as committed).
		cashDueCents: null,
		creditsUsed: null,
		updatedAt: new Date()
	};
	const cancelRow = db
		.update(reservation)
		.set(cancelledFields)
		.where(and(eq(reservation.id, reservationId), inArray(reservation.status, cancellable)));

	// A tour is a reservation of its own with no charge and no events, so staff
	// cancelling one touches that row alone (#3511).
	if (row.tourForReservationId) {
		const [tourResult] = await db.batch([cancelRow]);
		if (getRowCount(tourResult) === 0) {
			throw new ReservationStateError('Reservation status changed concurrently');
		}
		return;
	}

	// The practice booking takes its tour with it, in the same batch.
	const [result] = await db.batch([
		cancelRow,
		db
			.update(reservation)
			.set(cancelledFields)
			.where(
				and(
					eq(reservation.tourForReservationId, reservationId),
					inArray(reservation.status, cancellable)
				)
			)
	]);

	if (getRowCount(result) === 0) {
		throw new ReservationStateError('Reservation status changed concurrently');
	}

	// If a payment was recorded, refund it (Stripe-side). Credits committed to the
	// reservation live in the ledger (not the payment record breakdown), so reverse
	// them separately — this also covers cash-owed confirms that have credits
	// committed but no payment record yet. Both paths are idempotent / no-ops when
	// nothing applies (`refund()` returns early on an already-refunded payment).
	let refundError: unknown;
	if (row.stripePaymentRecordId) {
		try {
			await refund({
				// Owner, not the canceller: any checkout credits_breakdown reversal must
				// credit the member who paid (the canceller may be staff or the cron).
				userId: row.createdByUserId,
				stripePaymentRecordId: row.stripePaymentRecordId
			});
			// `paidAt` goes with the money: it is the display's evidence that the
			// member's payment is still with us, and leaving it set made a refunded
			// booking read as Paid (#669).
			await db
				.update(reservation)
				.set({ refundedAt: new Date(), paidAt: null, updatedAt: new Date() })
				.where(eq(reservation.id, reservationId));
		} catch (err) {
			// The row is already `cancelled` at this point and the status guard
			// above rejects a retry, so throwing here left it stranded: credits
			// never reversed, no `reservation.cancelled` event, so no waitlist
			// promotion and no cancellation email (JAVASCRIPT-SVELTEKIT-29).
			// Finish the cancellation, then surface the refund failure.
			refundError = err;
		}
	}
	await reverseReservationCredits(row.createdByUserId, reservationId);

	// Emit cancellation event (enables waitlist promotion)
	const TZ = DEFAULT_TIMEZONE;
	const [cancelledUser] = await db
		.select({ name: user.name, email: user.email })
		.from(user)
		.where(eq(user.id, row.createdByUserId))
		.limit(1);

	await domainEvents.emit('reservation.cancelled', {
		reservationId,
		userId: row.createdByUserId,
		userName: cancelledUser?.name ?? '',
		userEmail: cancelledUser?.email ?? '',
		date: formatDateInTz(row.startsAt, TZ),
		startTime: formatTimeInTz(row.startsAt, TZ),
		endTime: formatTimeInTz(row.endsAt, TZ),
		cancelledBy: actor,
		reason
	});

	// Cancellation is complete and consistent; the refund is not. Surface it so
	// staff can follow up rather than silently keeping the member's money.
	if (refundError) throw refundError;
}

// ---------------------------------------------------------------------------
// Staff resolution actions
// ---------------------------------------------------------------------------

export async function markComplete(reservationId: string): Promise<void> {
	await updateStatus(reservationId, ['confirmed'], 'completed');
}

export async function markNoShow(reservationId: string): Promise<void> {
	await updateStatus(reservationId, ['confirmed'], 'no_show');
}

/**
 * Staff records cash payment for a reservation still owing, confirmed or
 * already completed, and completes it in one action. Returns the Stripe payment record ID for
 * bookkeeping.
 */
export async function recordCashAndComplete(
	reservationId: string,
	stripePaymentRecordId: string
): Promise<void> {
	const result = await db
		.update(reservation)
		.set({
			status: 'completed',
			stripePaymentRecordId,
			paidAt: new Date(),
			cashDueCents: 0,
			updatedAt: new Date()
		})
		.where(and(eq(reservation.id, reservationId), payableStatusSql(), isNull(reservation.paidAt)));

	if (getRowCount(result) === 0) {
		const [row] = await db
			.select({ status: reservation.status })
			.from(reservation)
			.where(eq(reservation.id, reservationId))
			.limit(1);

		if (!row) throw new ReservationNotFoundError();
		throw new ReservationStateError(`Nothing owed on a reservation with status "${row.status}"`);
	}
}

// ---------------------------------------------------------------------------
// autoCompleteExpired() — bulk-complete ended reservations that owe nothing
// ---------------------------------------------------------------------------

export async function autoCompleteExpired(): Promise<number> {
	const now = new Date();
	// Completes every ended booking that is not payment due, by the definition the
	// staff list and the fee gate read, so none is left confirmed with nobody asked
	// to act on it. An unpriced (null) booking is owed in full and stays for staff.
	// A payment record still completes, as it always has.
	const result = await db
		.update(reservation)
		.set({ status: 'completed', updatedAt: now })
		.where(
			and(
				eq(reservation.status, 'confirmed'),
				lt(reservation.endsAt, now),
				or(isNotNull(reservation.stripePaymentRecordId), not(owesMoneySql()))
			)
		);
	return getRowCount(result);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function updateStatus(
	reservationId: string,
	expectedStatuses: ReservationStatus[],
	newStatus: ReservationStatus
): Promise<void> {
	// Atomic conditional update — avoids the select-then-update race condition
	const result = await db
		.update(reservation)
		.set({ status: newStatus, updatedAt: new Date() })
		.where(and(eq(reservation.id, reservationId), inArray(reservation.status, expectedStatuses)));

	if (getRowCount(result) === 0) {
		// Determine whether it's "not found" or "wrong status"
		const [row] = await db
			.select({ status: reservation.status })
			.from(reservation)
			.where(eq(reservation.id, reservationId))
			.limit(1);

		if (!row) throw new ReservationNotFoundError();
		throw new ReservationStateError(`Cannot transition from "${row.status}" to "${newStatus}"`);
	}
}

// ---------------------------------------------------------------------------
// listForMember — one member's bookings, for the staff user record
// ---------------------------------------------------------------------------

export interface MemberReservation {
	id: string;
	startsAt: Date;
	endsAt: Date;
	status: ReservationStatus;
	bookerType: BookerType;
	bookerId: string;
	bandName: string | null;
	cashDueCents: number | null;
	paidAt: Date | null;
	refundedAt: Date | null;
	/** The staff-entered reason, which is the whole point of keeping cancelled
	 *  rows in this list — a status of "cancelled" on its own answers nothing. */
	cancellationReason: string | null;
	/** True when the member booked it themselves; false when it came via a band. */
	own: boolean;
}

export interface MemberReservations {
	upcoming: MemberReservation[];
	past: MemberReservation[];
	counts: { upcoming: number; past: number; unpaid: number; cancelledUpcoming: number };
}

/**
 * A member's bookings split around now, plus counts of the whole set.
 *
 * Two things make this wider than `eq(createdByUserId, …)`:
 *
 * - **Band bookings count.** A member whose band books the room has no
 *   `createdByUserId` row of their own, and "can you add me to my band's
 *   booking?" is one of the questions this page exists to answer. Resolved
 *   through active `groupMember` rows, the same way `getMemberDashboard` does.
 * - **Cancellations are kept.** Filtering them out would defeat the card —
 *   "why was my booking cancelled?" is unanswerable from a list that hides it.
 *
 * Event bookings are excluded: space a staff member took for a venue event is
 * the venue's, not the member's, and it has no member-facing flow at all.
 */
export async function listForMember(
	userId: string,
	options: { upcomingLimit?: number; pastLimit?: number } = {}
): Promise<MemberReservations> {
	const upcomingLimit = options.upcomingLimit ?? 5;
	const pastLimit = options.pastLimit ?? 5;
	const now = new Date();

	const bands = await db
		.select({ bandId: groupMember.groupId, bandName: group.name })
		.from(groupMember)
		.innerJoin(group, eq(group.id, groupMember.groupId))
		.where(and(eq(groupMember.userId, userId), eq(groupMember.status, 'active')));

	const bandNameById = new Map(bands.map((b) => [b.bandId, b.bandName]));
	const bandIds = bands.map((b) => b.bandId);

	// "Theirs" = booked by them, or booked by a band they are actively in.
	const mine = eq(reservation.createdByUserId, userId);
	const theirs =
		bandIds.length > 0
			? or(mine, and(eq(reservation.bookerType, 'group'), inArray(reservation.bookerId, bandIds)))!
			: mine;
	const scope = and(theirs, notAProgramHold())!;

	const columns = {
		id: reservation.id,
		startsAt: reservation.startsAt,
		endsAt: reservation.endsAt,
		status: reservation.status,
		bookerType: reservation.bookerType,
		bookerId: reservation.bookerId,
		cashDueCents: reservation.cashDueCents,
		paidAt: reservation.paidAt,
		refundedAt: reservation.refundedAt,
		cancellationReason: reservation.cancellationReason,
		createdByUserId: reservation.createdByUserId
	};

	const [upcomingRows, pastRows, upcomingCount, pastCount, unpaidCount, cancelledUpcomingCount] =
		await Promise.all([
			db
				.select(columns)
				.from(reservation)
				.where(and(scope, gte(reservation.endsAt, now)))
				.orderBy(asc(reservation.startsAt))
				.limit(upcomingLimit),
			db
				.select(columns)
				.from(reservation)
				.where(and(scope, lt(reservation.endsAt, now)))
				.orderBy(desc(reservation.startsAt))
				.limit(pastLimit),
			db
				.select({ count: count() })
				.from(reservation)
				.where(and(scope, gte(reservation.endsAt, now))),
			db
				.select({ count: count() })
				.from(reservation)
				.where(and(scope, lt(reservation.endsAt, now))),
			db
				.select({ count: count() })
				.from(reservation)
				.where(and(scope, paymentDueSql(now))),
			db
				.select({ count: count() })
				.from(reservation)
				.where(and(scope, gte(reservation.endsAt, now), eq(reservation.status, 'cancelled')))
		]);

	const shape = (r: (typeof upcomingRows)[number]): MemberReservation => ({
		id: r.id,
		startsAt: r.startsAt,
		endsAt: r.endsAt,
		status: r.status,
		bookerType: r.bookerType,
		bookerId: r.bookerId,
		bandName: r.bookerType === 'group' ? (bandNameById.get(r.bookerId) ?? null) : null,
		cashDueCents: r.cashDueCents,
		paidAt: r.paidAt,
		refundedAt: r.refundedAt,
		cancellationReason: r.cancellationReason,
		own: r.createdByUserId === userId
	});

	return {
		upcoming: upcomingRows.map(shape),
		past: pastRows.map(shape),
		counts: {
			upcoming: upcomingCount[0]?.count ?? 0,
			past: pastCount[0]?.count ?? 0,
			unpaid: unpaidCount[0]?.count ?? 0,
			cancelledUpcoming: cancelledUpcomingCount[0]?.count ?? 0
		}
	};
}

// ---------------------------------------------------------------------------
// isFirstReservationSql — the booking that wants a volunteer on the desk
// ---------------------------------------------------------------------------

/**
 * Whether this row is the member's first time renting the space, as a
 * correlated subquery: `select({ isFirstReservation: isFirstReservationSql() })`.
 * Mirrors `isSustainingMemberSql`.
 *
 * Three rules, each of them a decision rather than an implementation detail:
 *
 * - **Member bookings only.** A band's rehearsal hold or a staff-created event
 *   hold is not somebody's first visit, so the flag is gated on `booker_type`.
 * - **Prior history is every live booking that member *created***, whatever its
 *   booker type — someone who has been in before as their band's booker is not
 *   a first-timer. Neither a cancelled booking nor a waitlisted one is a visit,
 *   so neither counts as history, and neither carries the flag itself. The
 *   waitlisted half was missing until this was shared with the orientation
 *   listener: as a badge it merely mislabelled a row, but as a gate a stale
 *   queue position ahead of somebody's real first booking would have silently
 *   suppressed their orientation.
 * - **`starts_at` ties break by `id`**, so exactly one row of a same-instant
 *   pair is the first.
 * - **A tour row is neither a visit nor history** (#3511): it starts before its
 *   practice booking and would otherwise be the "first".
 *
 * The outer references are qualified by hand for the reason spelled out on
 * `isSustainingMemberSql`: drizzle renders an interpolated Column unqualified
 * in a single-table select list, and inside this subquery the bare name would
 * bind to `r0` instead — `r0.created_by_user_id = r0.created_by_user_id` is
 * always true, which would mark every row on the page a first visit.
 * `correlated-sql.spec.ts` pins it.
 */
export function isFirstReservationSql() {
	const outer = (column: AnyColumn) => sql.raw(`"reservation"."${column.name}"`);
	return sql<boolean>`(
		case
			when ${outer(reservation.bookerType)} = 'user'
				and ${outer(reservation.status)} not in ('cancelled', 'waitlisted')
				and ${outer(reservation.tourForReservationId)} is null
				and not exists (
					select 1 from ${reservation} r0
					where r0.created_by_user_id = ${outer(reservation.createdByUserId)}
						and r0.status not in ('cancelled', 'waitlisted')
						and r0.tour_for_reservation_id is null
						and (
							r0.starts_at < ${outer(reservation.startsAt)}
							or (
								r0.starts_at = ${outer(reservation.startsAt)}
								and r0.id < ${outer(reservation.id)}
							)
						)
				)
			then 1
			else 0
		end
	)`;
}

/**
 * How many bookings this member has that come strictly before the given one, by
 * `(starts_at, id)`.
 *
 * The imperative half of `isFirstReservationSql`, stating one rule twice on
 * purpose: the correlated subquery is what a *page* of bookings needs, and a
 * caller holding one booking wants a count, not a select-back-and-coerce. They
 * must not drift, and `correlated-sql.spec.ts` runs both over one fixture to
 * make sure they cannot.
 */
export async function priorBookingCount(
	userId: string,
	startsAt: Date,
	reservationId: string
): Promise<number> {
	const [row] = await db
		.select({ n: count() })
		.from(reservation)
		.where(
			and(
				eq(reservation.createdByUserId, userId),
				notInArray(reservation.status, ['cancelled', 'waitlisted']),
				isNull(reservation.tourForReservationId),
				or(
					lt(reservation.startsAt, startsAt),
					and(eq(reservation.startsAt, startsAt), lt(reservation.id, reservationId))
				)
			)
		);

	return row?.n ?? 0;
}
