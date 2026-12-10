import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { user } from '#lib/server/db/schema/authentication.js';

/**
 * The live account whose address is already verified, for a purchase made
 * under that address. The owner proved it, so the tickets link at purchase;
 * an unverified account does not claim them until its link is clicked.
 * Returns the user id, or null.
 */
export async function verifiedAccountIdForEmail(email: string): Promise<string | null> {
	const normalized = email.toLowerCase().trim();
	const [owner] = await db
		.select({ id: user.id })
		.from(user)
		.where(
			and(
				sql`lower(${user.email}) = ${normalized}`,
				eq(user.emailVerified, true),
				isNull(user.deletedAt)
			)
		)
		.limit(1);
	return owner?.id ?? null;
}

/**
 * Whether a live account holds the address, verified or not. Only for mail
 * going to that address: the answer must never reach a page, because anyone
 * can type an address into a form.
 */
export async function hasAccountForEmail(email: string): Promise<boolean> {
	const [owner] = await db
		.select({ id: user.id })
		.from(user)
		.where(and(sql`lower(${user.email}) = ${email.toLowerCase().trim()}`, isNull(user.deletedAt)))
		.limit(1);
	return Boolean(owner);
}
