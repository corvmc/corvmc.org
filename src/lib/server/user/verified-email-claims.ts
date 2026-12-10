import { linkExistingSubscriberToUser } from '#lib/server/marketing/subscriber-service.js';
import { captureException } from '#lib/server/sentry.js';
import { linkGuestTicketsToUser } from '#lib/server/ticket/ticket-service.js';
import { verifiedAccountIdForEmail } from './email-accounts';

export { verifiedAccountIdForEmail, hasAccountForEmail } from './email-accounts';

/**
 * Every record keyed by an address waits for that address to be verified
 * (#757, #3408), and every path that verifies one calls this: better-auth's
 * link click and a confirmed email change. A new "claim by address" record
 * is added here, not at the call sites. Each claim is non-fatal.
 */
export async function claimVerifiedEmail(userId: string, email: string): Promise<void> {
	try {
		await linkExistingSubscriberToUser(userId, email);
	} catch (err) {
		captureException(err);
	}
	try {
		await linkGuestTicketsToUser(userId, email);
	} catch (err) {
		captureException(err);
	}
	try {
		// Loaded here: the gift service reads accounts through `email-accounts`, and a
		// static import would pull its payment stack into every verification path.
		const { claimHeldGifts } = await import('#lib/server/finance/membership-gift-service.js');
		await claimHeldGifts(userId, email);
	} catch (err) {
		captureException(err);
	}
}

/**
 * Who a purchase belongs to: the signed-in buyer, else the verified account
 * under the address. A failed lookup leaves the ticket a guest ticket, which
 * the next verification still claims, so it never fails the purchase.
 */
export async function purchaseOwnerId(
	signedInUserId: string | null | undefined,
	email: string
): Promise<string | undefined> {
	if (signedInUserId) return signedInUserId;
	try {
		return (await verifiedAccountIdForEmail(email)) ?? undefined;
	} catch (err) {
		captureException(err);
		return undefined;
	}
}
