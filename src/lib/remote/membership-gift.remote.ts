import { z } from 'zod';
import { error, invalid } from '@sveltejs/kit';
import { query, getRequestEvent } from '$app/server';
import { form } from './_remote';
import { can, requireCapability, requireMember } from '#lib/server/authorization.js';
import { writesAudit } from '#lib/server/audit/declared.js';
import { mapDomainError } from '#lib/server/errors.js';
import { verifyTurnstile } from '#lib/server/turnstile.js';
import { allowRateLimited } from '#lib/server/rate-limit.js';
import { getProductConfig } from '#lib/server/finance/product-config-service.js';
import { membershipGiftKinds } from '#lib/server/db/schema/membership-gift.js';
import {
	MAX_GIFT_CENTS,
	MAX_GIFTER_NAME_LENGTH,
	MembershipGiftError,
	getGiftCredit,
	getGiftForResend,
	hourGiftTerms,
	listGiftsForRecipient,
	listGiftsForStaff,
	refundGift,
	resendGift as resendGiftService,
	startEmailGift as startEmailGiftService
} from '#lib/server/finance/membership-gift-service.js';

/**
 * Gifts (#3464, #3514, #3522). The member's own remotes guard with
 * `requireMember` and read the caller's id from the session. The public ones
 * take an email or a receipt token and nothing else, and answer the same
 * whether or not a member holds the address.
 */

const token = z.string().min(1).max(128);

/** Gifts the member has received. A checkout nobody finished is left out. */
export const listMyGifts = query(async () => {
	const user = await requireMember();
	const gifts = await listGiftsForRecipient(user.id);
	return gifts.map((g) => ({
		id: g.id,
		gifterName: g.gifterName,
		amountCents: g.amountCents,
		monthsCovered: g.monthsCovered,
		kind: g.kind,
		hours: g.hours,
		refunded: g.status === 'refunded',
		paidAt: g.paidAt
	}));
});

/**
 * The credit still on the member's balance and the date it stops covering
 * their contribution. Its own query, so a Stripe outage leaves the rest of the
 * page up; `null` when it cannot be read.
 */
export const getMyGiftCredit = query(async () => {
	const user = await requireMember();
	return getGiftCredit(user.id);
});

// ---------------------------------------------------------------------------
// Staff
// ---------------------------------------------------------------------------

/** Every paid or held gift, with the balance or hours left on a paid one and whether staff can refund it. Refunding is a separate capability, so the page learns it here. */
export const getStaffGifts = query(
	z.object({ page: z.number().int().min(1).optional() }),
	async (f) => {
		await requireCapability('finance.read');
		const [gifts, canRefund] = await Promise.all([
			listGiftsForStaff({ page: f.page ?? 1, pageSize: 50 }),
			can('finance.refund')
		]);
		return { ...gifts, canRefund };
	}
);

/** Refund the gifter and take back the unspent credit. Safe to submit twice: the second does nothing. */
export const refundGiftForm = form(
	z.object({ giftId: z.string().min(1) }),
	writesAudit('membership_gift.refunded', async ({ giftId }) => {
		await requireCapability('finance.refund');
		try {
			await refundGift(giftId);
		} catch (err) {
			mapDomainError(err);
		}
		void getStaffGifts({}).refresh();
		return { success: true };
	})
);

// ---------------------------------------------------------------------------
// Public: a gift addressed by email (#3514)
// ---------------------------------------------------------------------------

/** What the gift form needs to bound each kind. The same for every visitor. */
export const getGiftTerms = query(async () => ({
	unitCents: (await getProductConfig('contribution')).unitAmountCents,
	maxCents: MAX_GIFT_CENTS,
	...(await hourGiftTerms())
}));

/**
 * Start a gift to an email address. The response and the work done are the
 * same whether or not a member holds the address: the match is made when the
 * payment lands, and the gifter's receipt is worded the same either way.
 */
export const startEmailGift = form(
	z.object({
		recipientEmail: z.string().trim().email('Enter their email').max(320),
		gifterName: z
			.string()
			.trim()
			.min(1, 'Enter your name')
			.max(MAX_GIFTER_NAME_LENGTH, `Use ${MAX_GIFTER_NAME_LENGTH} characters or fewer`),
		gifterEmail: z.string().trim().email('Enter an email for your receipt').max(320),
		kind: z.enum(membershipGiftKinds),
		// Only the field of the chosen kind is on the page; the other is absent.
		amountCents: z.number().int().max(MAX_GIFT_CENTS).optional(),
		hours: z.number().optional(),
		turnstileToken: z.string().min(1)
	}),
	async ({ turnstileToken, ...data }, issue) => {
		const { request, url } = getRequestEvent();
		if (!(await verifyTurnstile(turnstileToken, request.headers.get('CF-Connecting-IP')))) {
			invalid(issue.turnstileToken('Verification failed. Please try again.'));
		}
		const email = data.gifterEmail.toLowerCase();
		if (!(await allowRateLimited(`membership-gift:${email}`, 5, 86_400))) {
			error(429, 'Too many gifts from this address today. Try again tomorrow.');
		}
		if (data.kind === 'hours' && data.hours === undefined) invalid(issue.hours('Enter the hours'));
		if (data.kind === 'membership' && !data.amountCents)
			invalid(issue.amountCents('Enter an amount'));
		try {
			const { checkoutUrl } = await startEmailGiftService({
				recipientEmail: data.recipientEmail,
				gifterName: data.gifterName,
				gifterEmail: email,
				...(data.kind === 'hours'
					? { kind: 'hours' as const, hours: data.hours ?? 0 }
					: { kind: 'membership' as const, amountCents: data.amountCents ?? 0 }),
				successUrl: `${url.origin}/gift/thanks`,
				cancelUrl: `${url.origin}/gift`
			});
			return { redirectUrl: checkoutUrl };
		} catch (err) {
			if (err instanceof MembershipGiftError) {
				invalid(data.kind === 'hours' ? issue.hours(err.message) : issue.amountCents(err.message));
			}
			throw err;
		}
	}
);

/**
 * The page the receipt links to. The token is the bearer. It returns the
 * address the gifter typed and nothing about whether it was claimed; a
 * token that is unknown or unpaid is a 404.
 */
export const getGiftToResend = query(token, async (value) => {
	const gift = await getGiftForResend(value);
	if (!gift) error(404, 'This link is not active');
	return {
		recipientEmail: gift.recipientEmail,
		amountCents: gift.amountCents,
		gifterName: gift.gifterName
	};
});

/**
 * Correct the address and send the invitation again. The answer is the same
 * for a gift already claimed, so it does not tell the gifter whether the
 * first address was a member. Each send emails a stranger, so a gift is
 * limited to three a day.
 */
export const resendGift = form(
	z.object({
		token,
		recipientEmail: z.string().trim().email('Enter their email').max(320)
	}),
	async (data, issue) => {
		if (!(await allowRateLimited(`membership-gift-resend:${data.token}`, 3, 86_400))) {
			error(429, 'Too many resends today. Try again tomorrow.');
		}
		try {
			await resendGiftService(data.token, data.recipientEmail);
		} catch (err) {
			if (err instanceof MembershipGiftError && err.httpStatus === 400) {
				invalid(issue.recipientEmail(err.message));
			}
			if (err instanceof MembershipGiftError) error(err.httpStatus, err.message);
			throw err;
		}
		return { success: true };
	}
);
