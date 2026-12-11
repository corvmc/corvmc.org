/**
 * Reservation credit policy: nothing is priced at booking. Free-hour credits
 * are committed exactly once, when the booking is paid or confirmed in its
 * window, tagged in the ledger (`source: 'reservation'`, `sourceId`). The cash
 * remainder goes on `reservation.cashDueCents` (null = not yet priced). Only
 * committed credits are reversed on cancel (#2108).
 *
 * This keeps reservation-specific credit rules out of the generic credit- and
 * payment-services.
 */
import { db } from '#lib/server/db/index.js';
import { reservation } from '#lib/server/db/schema/reservation.js';
import { creditTransaction } from '#lib/server/db/schema/finance.js';
import { user, type Subscription } from '#lib/server/db/schema/authentication.js';
import { and, eq, sql } from 'drizzle-orm';
import * as creditService from '#lib/server/finance/credit-service.js';
import { liveBalance, type Lot } from '#lib/server/finance/hour-ledger.js';
import { creditValueCents, creditsToHours, hoursToCredits, type BookerType } from '#lib/config.js';
import { termsFor, type ReservationConfig } from './config';

export interface ReservationCreditResult {
	/** Free-hour credit units applied to this reservation (committed or already-committed). */
	creditUnits: number;
	/** Cents covered by the applied credits. */
	creditDiscountCents: number;
	/** Cash still owed after credits (what `cashDueCents` is set to). */
	remainingCents: number;
	/** True when a prior commit existed and nothing was deducted this call. */
	alreadyCommitted: boolean;
}

/**
 * The hours a reservation is charged for: its window less the tour at its
 * start. Every price and free-hours figure for a stored row reads this, never
 * the raw window; `billable-hours.spec.ts` enforces it.
 */
export function billableHours(r: {
	startsAt: Date;
	endsAt: Date;
	tourMinutes: number;
	tourForReservationId: string | null;
}): number {
	// A tour is its own reservation and is never charged (#3511).
	if (r.tourForReservationId) return 0;
	const ms = r.endsAt.getTime() - r.startsAt.getTime() - r.tourMinutes * 60_000;
	return Math.max(0, ms) / (1000 * 60 * 60);
}

/**
 * Pure pricing: how many free-hour credits apply to a reservation total, and the
 * resulting cash remainder. Single source of truth shared by display
 * (`getReservationPricing`) and settlement (`commitReservationCredits`) so the
 * member is never shown a different remainder than they're charged.
 */
export function computeReservationCredit(params: {
	totalCents: number;
	durationHours: number;
	hourlyRateCents: number;
	freeHoursBalance: number;
}): { creditUnits: number; creditDiscountCents: number; remainingCents: number } {
	const { totalCents, durationHours, hourlyRateCents, freeHoursBalance } = params;
	const unitValue = creditValueCents(hourlyRateCents);
	const unitsNeeded = hoursToCredits(durationHours);
	const creditUnits = Math.max(0, Math.min(freeHoursBalance, unitsNeeded));
	const creditDiscountCents = Math.min(creditUnits * unitValue, totalCents);
	const remainingCents = totalCents - creditDiscountCents;
	return { creditUnits, creditDiscountCents, remainingCents };
}

/**
 * When the member's free hours next reset: the date "Resets to N on <date>"
 * shows. Null without a subscription, and then free hours apply to nothing.
 */
export function freeHoursResetAt(sub: Subscription | null | undefined): Date | null {
	return sub?.creditsResetAt ? new Date(sub.creditsResetAt) : null;
}

/**
 * Free hours pay only for a session that starts before they expire. This is the rule
 * for a wallet that knows only a balance and the next reset; a wallet with lots reads
 * each lot's own expiry instead (`usableFreeHours`).
 */
export function freeHoursApplyTo(startsAt: Date, resetAt: Date | null): boolean {
	return resetAt != null && startsAt.getTime() < resetAt.getTime();
}

export interface FreeHoursWallet {
	/** Hours live now. */
	balance: number;
	/** The subscription's next reset, shown as "Resets to"; null without a subscription. */
	resetAt: Date | null;
	/** The member's lots and the instant they were read at. Absent: balance and resetAt only. */
	lots?: { lots: Lot[]; now: number };
}

/** The member's free-hour balance and lots, and the reset the member sees. */
export async function getFreeHoursWallet(userId: string): Promise<FreeHoursWallet> {
	const [row] = await db
		.select({ subscription: user.subscription })
		.from(user)
		.where(eq(user.id, userId))
		.limit(1);
	const resetAt = freeHoursResetAt(row?.subscription as Subscription | null);
	const held = await creditService.getHourLots(userId);
	return { balance: liveBalance(held.lots, held.now), resetAt, lots: held };
}

/**
 * The part of the wallet a session starting at `startsAt` may spend: the lots still
 * live when it starts, never the ones that lapse first.
 */
export function usableFreeHours(wallet: FreeHoursWallet, startsAt: Date): number {
	if (wallet.lots) {
		return liveBalance(wallet.lots.lots, Math.max(wallet.lots.now, startsAt.getTime()));
	}
	return freeHoursApplyTo(startsAt, wallet.resetAt) ? wallet.balance : 0;
}

/**
 * Whether the wallet would cover the whole booking if it were paid now. A live
 * figure for display: nothing is held, so two bookings can each read covered
 * against the same hours, and the first one paid takes them.
 */
export function coveredByFreeHours(
	r: {
		startsAt: Date;
		endsAt: Date;
		tourMinutes: number;
		tourForReservationId: string | null;
		bookerType: BookerType;
	},
	wallet: FreeHoursWallet,
	cfg: ReservationConfig
): boolean {
	const freeHoursBalance = usableFreeHours(wallet, r.startsAt);
	if (freeHoursBalance <= 0) return false;
	const { hourlyRateCents } = termsFor(r.bookerType, cfg);
	const durationHours = billableHours(r);
	return (
		computeReservationCredit({
			totalCents: Math.round(durationHours * hourlyRateCents),
			durationHours,
			hourlyRateCents,
			freeHoursBalance
		}).remainingCents <= 0
	);
}

/** Sum the free-hour credit units already committed to a reservation (ledger-driven). */
async function sumCommittedUnits(reservationId: string): Promise<number> {
	const [row] = await db
		.select({ units: sql<number>`coalesce(-sum(${creditTransaction.amount}), 0)` })
		.from(creditTransaction)
		.where(
			and(
				eq(creditTransaction.source, 'reservation'),
				eq(creditTransaction.sourceId, reservationId),
				eq(creditTransaction.creditType, 'free_hours')
			)
		);
	return row?.units ?? 0;
}

/**
 * Commit free-hour credits to a reservation exactly once. Idempotent: if the
 * reservation has already been committed (`cashDueCents` is non-null), nothing is
 * deducted and the existing remainder is returned — so Confirm → Pay-Ahead and
 * Confirm → Cash-Received never double-deduct. On first commit it deducts the
 * applicable credits and sets `reservation.cashDueCents = remainingCents`.
 */
export async function commitReservationCredits(params: {
	userId: string;
	reservationId: string;
	totalCents: number;
	durationHours: number;
	hourlyRateCents: number;
}): Promise<ReservationCreditResult> {
	const { userId, reservationId, totalCents, durationHours, hourlyRateCents } = params;

	const [row] = await db
		.select({ cashDueCents: reservation.cashDueCents, startsAt: reservation.startsAt })
		.from(reservation)
		.where(eq(reservation.id, reservationId))
		.limit(1);
	if (!row) throw new Error(`Reservation ${reservationId} not found`);

	if (row.cashDueCents !== null) {
		const committedUnits = await sumCommittedUnits(reservationId);
		return {
			creditUnits: committedUnits,
			creditDiscountCents: totalCents - row.cashDueCents,
			remainingCents: row.cashDueCents,
			alreadyCommitted: true
		};
	}

	const freeHoursBalance = usableFreeHours(await getFreeHoursWallet(userId), row.startsAt);
	const { creditUnits, creditDiscountCents, remainingCents } = computeReservationCredit({
		totalCents,
		durationHours,
		hourlyRateCents,
		freeHoursBalance
	});

	if (creditUnits > 0) {
		await creditService.spendHours(userId, creditUnits, {
			source: 'reservation',
			sourceId: reservationId,
			description: `${creditUnits} free_hours applied to reservation`,
			appliesAt: row.startsAt
		});
	}

	await db
		.update(reservation)
		.set({
			cashDueCents: remainingCents,
			// Record applied credits (in hours) for partial coverage too — the
			// fully-covered settle path writes the same value, but without this a
			// partially covered reservation under-reports credit usage in staff views.
			creditsUsed: creditUnits > 0 ? creditsToHours(creditUnits) : null,
			updatedAt: new Date()
		})
		.where(eq(reservation.id, reservationId));

	return { creditUnits, creditDiscountCents, remainingCents, alreadyCommitted: false };
}

/**
 * Reverse the free-hour credits committed to a reservation, exactly once.
 * No-op when nothing was committed (e.g. comped reservations, or legacy
 * reservations whose credits live under a Stripe payment record instead).
 *
 * The hours go back to the lots they came from, with those lots' origin and expiry.
 * A cancel after the period renews returns nothing that has lapsed, so it cannot mint
 * hours on top of the new allocation (confirm, renew, cancel).
 */
export async function reverseReservationCredits(
	userId: string,
	reservationId: string
): Promise<void> {
	// Idempotency guard: don't reverse twice across retried cancels.
	if (await creditService.hasTransaction('cancelled', reservationId, 'free_hours')) return;

	const units = await sumCommittedUnits(reservationId);
	if (units <= 0) return;

	await creditService.returnHours(userId, {
		spendSource: 'reservation',
		spendRef: reservationId,
		credits: units,
		source: 'cancelled',
		sourceId: reservationId,
		describe: (n) => `Reversed ${n} free_hours from cancelled reservation`
	});
}
