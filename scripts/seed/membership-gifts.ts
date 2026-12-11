import { eq } from 'drizzle-orm';
import { user } from '../../src/lib/server/db/schema/authentication';
import { financialEntry } from '../../src/lib/server/db/schema/financial';
import { creditTransaction } from '../../src/lib/server/db/schema/finance';
import {
	membershipGift,
	membershipGiftReminder
} from '../../src/lib/server/db/schema/membership-gift';
import { batchInsert, db } from './db';

/**
 * Gifts for the sustaining personas (#3464), after `seedSustainingPersonas`.
 * `seed-sus-active` has a subscription, so its gifts draw it down; `seed-sus-lapsed`
 * has none, so its paid gift created one. Refunded gifts carry the reversing pair;
 * held gifts (#3514) have no recipient yet. Two hours gifts (#3522), one claimed
 * and one held, are booked as `gift`.
 */
const ACTIVE = 'seed-sus-active';
const LAPSED = 'seed-sus-lapsed';
const EMAIL = { [ACTIVE]: 'sustaining@corvallismusic.org', [LAPSED]: 'lapsed@corvallismusic.org' };

export async function seedMembershipGifts() {
	console.log('Seeding membership gifts...');
	const day = 86_400_000;
	const ago = (days: number) => new Date(Date.now() - days * day);

	const gifter = (n: number) => ({
		gifterName: `Gifter ${n}`,
		gifterEmail: `gifter${n}@example.com`
	});
	const gifts = [
		// An abandoned checkout: never paid, so nothing is booked.
		{
			id: 'seed-gift-pending',
			recipientUserId: ACTIVE,
			recipientEmail: EMAIL[ACTIVE],
			...gifter(1),
			amountCents: 2500,
			monthlyCents: 2500,
			monthsCovered: 1,
			status: 'pending' as const,
			checkoutSessionId: 'cs_seed_gift_pending',
			createdAt: ago(3)
		},
		// To a sustaining member: the credit draws down their subscription.
		{
			id: 'seed-gift-paid',
			recipientUserId: ACTIVE,
			recipientEmail: EMAIL[ACTIVE],
			...gifter(2),
			amountCents: 7500,
			monthlyCents: 2500,
			monthsCovered: 3,
			status: 'paid' as const,
			checkoutSessionId: 'cs_seed_gift_paid',
			paymentIntentId: 'pi_seed_gift_paid',
			balanceTransactionId: 'cbtxn_seed_gift_paid',
			paidAt: ago(20),
			createdAt: ago(20)
		},
		// To a member with no subscription: the gift created one that ends on its own.
		{
			id: 'seed-gift-subscribed',
			recipientUserId: LAPSED,
			recipientEmail: EMAIL[LAPSED],
			...gifter(3),
			amountCents: 4500,
			monthlyCents: 1500,
			monthsCovered: 3,
			status: 'paid' as const,
			checkoutSessionId: 'cs_seed_gift_subscribed',
			paymentIntentId: 'pi_seed_gift_subscribed',
			balanceTransactionId: 'cbtxn_seed_gift_subscribed',
			subscriptionId: 'sub_seed_gift_subscribed',
			paidAt: ago(10),
			createdAt: ago(10)
		},
		// A staff correction: refunded to the gifter, ledger reversed.
		{
			id: 'seed-gift-refunded',
			recipientUserId: LAPSED,
			recipientEmail: EMAIL[LAPSED],
			...gifter(4),
			amountCents: 1500,
			monthlyCents: 1500,
			monthsCovered: 1,
			status: 'refunded' as const,
			checkoutSessionId: 'cs_seed_gift_refunded',
			paymentIntentId: 'pi_seed_gift_refunded',
			balanceTransactionId: 'cbtxn_seed_gift_refunded',
			paidAt: ago(45),
			refundedAt: ago(44),
			createdAt: ago(45)
		},
		// By email to an address with no account: paid, held, invited to join.
		{
			id: 'seed-gift-held-stranger',
			recipientUserId: null,
			recipientEmail: 'new-neighbour@example.com',
			...gifter(5),
			amountCents: 3000,
			monthlyCents: 1500,
			monthsCovered: 2,
			status: 'held' as const,
			checkoutSessionId: 'cs_seed_gift_held_stranger',
			paymentIntentId: 'pi_seed_gift_held_stranger',
			balanceTransactionId: 'cbtxn_seed_gift_held_stranger',
			paidAt: ago(5),
			createdAt: ago(5)
		},
		// By email to an account whose address is not verified: held like a stranger's.
		{
			id: 'seed-gift-held-unverified',
			recipientUserId: null,
			recipientEmail: 'undecided@corvallismusic.org',
			...gifter(6),
			amountCents: 2500,
			monthlyCents: 1500,
			monthsCovered: 1,
			status: 'held' as const,
			checkoutSessionId: 'cs_seed_gift_held_unverified',
			paymentIntentId: 'pi_seed_gift_held_unverified',
			balanceTransactionId: 'cbtxn_seed_gift_held_unverified',
			paidAt: ago(12),
			createdAt: ago(12)
		},
		// Held since the day-7 reminder went out; the day-30 one is not due yet.
		{
			id: 'seed-gift-held-reminded',
			recipientUserId: null,
			recipientEmail: 'never-replied@example.com',
			...gifter(7),
			amountCents: 4000,
			monthlyCents: 1500,
			monthsCovered: 2,
			status: 'held' as const,
			checkoutSessionId: 'cs_seed_gift_held_reminded',
			paymentIntentId: 'pi_seed_gift_held_reminded',
			balanceTransactionId: 'cbtxn_seed_gift_held_reminded',
			paidAt: ago(9),
			createdAt: ago(9)
		}
	];
	const hoursGifts = [
		// Hours to a member: a ledger grant that never expires, booked as `gift` income.
		{
			id: 'seed-gift-hours-claimed',
			kind: 'hours' as const,
			hours: 3,
			recipientUserId: LAPSED,
			recipientEmail: EMAIL[LAPSED],
			...gifter(8),
			amountCents: 4500,
			monthlyCents: 0,
			monthsCovered: 0,
			status: 'paid' as const,
			checkoutSessionId: 'cs_seed_gift_hours_claimed',
			paymentIntentId: 'pi_seed_gift_hours_claimed',
			paidAt: ago(8),
			createdAt: ago(8)
		},
		// Hours by email to an address with no account: held, nothing granted yet.
		{
			id: 'seed-gift-hours-held',
			kind: 'hours' as const,
			hours: 2,
			recipientUserId: null,
			recipientEmail: 'hours-neighbour@example.com',
			...gifter(9),
			amountCents: 3000,
			monthlyCents: 0,
			monthsCovered: 0,
			status: 'held' as const,
			checkoutSessionId: 'cs_seed_gift_hours_held',
			paymentIntentId: 'pi_seed_gift_hours_held',
			paidAt: ago(4),
			createdAt: ago(4)
		}
	];
	await batchInsert(membershipGift, [...gifts, ...hoursGifts]);

	// The claimed gift's grant, with the cached balance a replay of the ledger gives.
	const claimed = hoursGifts[0];
	const credits = claimed.hours * 2;
	await db.insert(creditTransaction).values({
		userId: LAPSED,
		creditType: 'free_hours',
		amount: credits,
		balanceAfter: credits,
		source: 'gift',
		sourceId: claimed.id,
		description: `Gift from ${claimed.gifterName}`,
		metadata: {},
		origin: 'gift',
		expiresAt: null,
		createdAt: claimed.paidAt
	});
	await db.update(user).set({ creditFreeHours: credits }).where(eq(user.id, LAPSED));
	await batchInsert(membershipGiftReminder, [
		{
			id: 'seed-gift-reminder-7',
			giftId: 'seed-gift-held-reminded',
			kind: 'day_7' as const,
			sentAt: ago(2)
		}
	]);

	// Stripe's fee is 2.9% + 30 cents, as `fees.ts` computes it.
	const fee = (cents: number) => Math.round(cents * 0.029) + 30;
	const ledger = [...gifts, ...hoursGifts]
		.filter((g) => g.status !== 'pending')
		.flatMap((g) => {
			const isHours = 'kind' in g && g.kind === 'hours';
			const base = {
				occurredAt: g.paidAt,
				settlement: 'stripe' as const,
				stripePaymentRecordId: g.paymentIntentId,
				subjectType: 'membership' as const,
				subjectId: g.id,
				userId: g.recipientUserId
			};
			const rows = [
				{
					...base,
					amountCents: g.amountCents,
					kind: 'earned' as const,
					category: isHours ? ('gift' as const) : ('membership' as const),
					description: `${isHours ? 'Practice hours gift' : 'Membership gift'} from ${g.gifterName}`
				},
				{
					...base,
					amountCents: -fee(g.amountCents),
					kind: 'spent' as const,
					category: 'card_fees' as const,
					description: 'Card processing'
				}
			];
			if (g.status !== 'refunded') return rows;
			return [
				...rows,
				...rows.map((r) => ({
					...r,
					amountCents: -r.amountCents,
					occurredAt: g.refundedAt,
					description: `Refund: ${r.description}`
				}))
			];
		});
	await batchInsert(financialEntry, ledger);

	return { gifts: gifts.length + hoursGifts.length };
}
