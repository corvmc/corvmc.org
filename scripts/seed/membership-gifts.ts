import { financialEntry } from '../../src/lib/server/db/schema/financial';
import { membershipGift, membershipGiftLink } from '../../src/lib/server/db/schema/membership-gift';
import { batchInsert, db } from './db';

/**
 * Gift links and gifts for the sustaining personas (#3464).
 *
 * `seed-sus-active` is a sustaining recipient, so its gifts draw down the
 * subscription it already has. `seed-sus-lapsed` is not, so its paid gift is
 * the one that created a subscription. A paid gift is booked as membership
 * revenue with its card fee; the refunded one carries the reversing pair.
 * Runs after `seedSustainingPersonas`, whose users these rows reference.
 */
const ACTIVE = 'seed-sus-active';
const LAPSED = 'seed-sus-lapsed';

export const SEED_GIFT_TOKENS = {
	active: 'seed-gift-token-active',
	lapsed: 'seed-gift-token-lapsed'
} as const;

export async function seedMembershipGifts() {
	console.log('Seeding membership gifts...');
	const day = 86_400_000;
	const ago = (days: number) => new Date(Date.now() - days * day);

	await batchInsert(membershipGiftLink, [
		{
			id: 'seed-gift-link-active',
			userId: ACTIVE,
			token: SEED_GIFT_TOKENS.active,
			monthlyCents: 2500,
			createdAt: ago(40)
		},
		{
			id: 'seed-gift-link-lapsed',
			userId: LAPSED,
			token: SEED_GIFT_TOKENS.lapsed,
			monthlyCents: 1500,
			createdAt: ago(30)
		}
	]);

	const gifter = (n: number) => ({
		gifterName: `Gifter ${n}`,
		gifterEmail: `gifter${n}@example.com`
	});
	const gifts = [
		// An abandoned checkout: never paid, so nothing is booked.
		{
			id: 'seed-gift-pending',
			recipientUserId: ACTIVE,
			linkId: 'seed-gift-link-active',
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
			linkId: 'seed-gift-link-active',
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
			linkId: 'seed-gift-link-lapsed',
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
			linkId: 'seed-gift-link-lapsed',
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
		}
	];
	await batchInsert(membershipGift, gifts);

	// Stripe's fee is 2.9% + 30 cents, as `fees.ts` computes it.
	const fee = (cents: number) => Math.round(cents * 0.029) + 30;
	const ledger = gifts
		.filter((g) => g.status !== 'pending')
		.flatMap((g) => {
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
					category: 'membership' as const,
					description: `Membership gift from ${g.gifterName}`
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

	return { links: 2, gifts: gifts.length };
}
