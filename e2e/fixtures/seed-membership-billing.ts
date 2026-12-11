/**
 * A sustaining member with a Stripe customer id, so the billing surface on
 * `/member/membership` has somebody to render for.
 *
 * Cards and invoices are deliberately not seeded: they live in the fake
 * gateway's store rather than D1, and the spec this serves is the round trip
 * that puts one there. Run by `e2e/prepare.ts`; idempotent.
 */
import 'dotenv/config';
import { eq } from 'drizzle-orm';
import { user, account } from '../../src/lib/server/db/schema/authentication';
import { creditTransaction } from '../../src/lib/server/db/schema/finance';
import { withPlatformDb } from './platform-db';
import { scryptHash } from './seed-pay-reservation';

export const SEED_BILLING_EMAIL = 'e2e.billing@example.com';
export const SEED_BILLING_PASSWORD = 'e2e-password-123';
export const SEED_BILLING_USER_ID = 'e2e-billing-user';
// Deliberately NOT `cus_seed_…`: the fake gateway materialises a card and six
// months of invoices for that prefix so the dev seed's members have something
// to look at. This spec is about the round trip that puts the first card there,
// so it needs a customer with nothing on it.
export const SEED_BILLING_CUSTOMER_ID = 'cus_e2e_billing';

export async function seedMembershipBilling(): Promise<void> {
	await withPlatformDb(async (db) => {
		await db.delete(account).where(eq(account.userId, SEED_BILLING_USER_ID));
		await db.delete(user).where(eq(user.id, SEED_BILLING_USER_ID));

		const now = new Date();
		const periodEnd = new Date(now.getTime() + 20 * 24 * 60 * 60 * 1000);

		await db.insert(user).values({
			id: SEED_BILLING_USER_ID,
			name: 'E2E Billing',
			email: SEED_BILLING_EMAIL,
			emailVerified: true,
			stripeId: SEED_BILLING_CUSTOMER_ID,
			// The snapshot is what makes them a sustaining member — the legacy role
			// is not maintained by the Stripe flow (see `isSustainingMember`).
			subscription: {
				startedAt: now.toISOString(),
				stripeSubscriptionId: 'sub_seed_e2ebilling',
				hoursPerReset: 8,
				creditsResetAt: periodEnd.toISOString(),
				coveringFees: false,
				cancelAtPeriodEnd: false
			},
			creditFreeHours: 8,
			creditEquipment: 0,
			createdAt: now,
			updatedAt: now
		});
		// Free hours are the ledger replayed: the eight lapse with the period.
		await db.insert(creditTransaction).values({
			userId: SEED_BILLING_USER_ID,
			creditType: 'free_hours',
			amount: 8,
			balanceAfter: 8,
			source: 'monthly_allocation',
			description: 'Monthly credit allocation',
			origin: 'subscription',
			expiresAt: periodEnd
		});

		await db.insert(account).values({
			id: 'e2e-billing-account',
			accountId: SEED_BILLING_USER_ID,
			providerId: 'credential',
			userId: SEED_BILLING_USER_ID,
			password: await scryptHash(SEED_BILLING_PASSWORD),
			createdAt: now,
			updatedAt: now
		});
	});
}
