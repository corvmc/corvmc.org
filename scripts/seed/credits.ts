import { eq } from 'drizzle-orm';
import { creditTransaction } from '../../src/lib/server/db/schema/finance';
import { user } from '../../src/lib/server/db/schema/authentication';
import { replay, totalRemaining, type LedgerRow } from '../../src/lib/server/finance/hour-ledger';
import { db } from './db';
import { type SeedUser } from './types';
import { random, randomInt } from './util';

export async function seedCreditTransactions(users: SeedUser[]) {
	console.log('Seeding credit transactions...');
	for (const [i, u] of users.slice(0, 12).entries()) {
		const hours = randomInt(2, 8);
		let balance = hours;
		await db.insert(creditTransaction).values({
			userId: u.id,
			creditType: 'free_hours',
			amount: hours,
			balanceAfter: hours,
			source: 'monthly_allocation',
			description: 'Monthly credit allocation',
			metadata: { period: 'May 2026' },
			origin: 'subscription',
			expiresAt: new Date(Date.now() + 10 * 86400000)
		});

		if (random() > 0.4) {
			const used = randomInt(1, Math.min(3, hours));
			balance -= used;
			await db.insert(creditTransaction).values({
				userId: u.id,
				creditType: 'free_hours',
				amount: -used,
				balanceAfter: balance,
				source: 'reservation',
				description: 'Applied to reservation',
				metadata: {}
			});
		}

		// One front-desk comp, so the ledger shows a `staff_comp` row (#579).
		if (i === 0) {
			await db.insert(creditTransaction).values({
				userId: u.id,
				creditType: 'free_hours',
				amount: 2,
				balanceAfter: balance + 2,
				source: 'staff_comp',
				description: 'Session cut short by a power outage',
				metadata: {}
			});
		}
	}
}

/**
 * Last of the seeders, because it reads what the others wrote. Many personas set
 * `user.credit_free_hours` directly, or write a ledger that no longer adds up to it;
 * either would read as an empty wallet now that free hours are the ledger replayed.
 * A member whose replay disagrees with their cached balance gets an opening row for
 * the balance they were given, as the migration writes for production (#3512).
 */
export async function seedOpeningBalances() {
	console.log('Seeding opening hour balances...');
	const members = await db
		.select({ id: user.id, cache: user.creditFreeHours, subscription: user.subscription })
		.from(user);
	let opened = 0;
	for (const m of members) {
		const found = await db
			.select()
			.from(creditTransaction)
			.where(eq(creditTransaction.userId, m.id));
		const rows: LedgerRow[] = found
			.filter((r) => r.creditType === 'free_hours')
			.map((r) => ({
				id: r.id,
				amount: r.amount,
				balanceAfter: r.balanceAfter,
				source: r.source,
				sourceId: r.sourceId,
				origin: r.origin,
				expiresAt: r.expiresAt?.getTime() ?? null,
				appliesAt: r.appliesAt?.getTime() ?? null,
				createdAt: r.createdAt.getTime()
			}));
		if (totalRemaining(replay(rows).lots) === m.cache) continue;

		const resetAt = (m.subscription as { creditsResetAt?: string } | null)?.creditsResetAt;
		await db.insert(creditTransaction).values({
			userId: m.id,
			creditType: 'free_hours',
			amount: 0,
			balanceAfter: m.cache,
			source: 'opening_balance',
			description: resetAt
				? 'Opening balance'
				: 'Opening balance, carried over without a subscription',
			metadata: {},
			origin: resetAt ? 'subscription' : 'gift',
			expiresAt: resetAt ? new Date(resetAt) : null
		});
		opened++;
	}
	console.log(`  ${opened} members opened`);
}
