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
import {
	MAX_GIFT_CENTS,
	MAX_GIFTER_NAME_LENGTH,
	MembershipGiftError,
	createOrRotateLink,
	defaultMonthlyCents,
	getGiftCredit,
	getLinkByToken,
	getGiftForResend,
	getLinkForMember,
	listGiftsForRecipient,
	listGiftsForStaff,
	refundGift,
	resendGift as resendGiftService,
	revokeLink,
	setLinkMonthlyCents,
	startEmailGift as startEmailGiftService,
	startGiftCheckout
} from '#lib/server/finance/membership-gift-service.js';

/**
 * Membership gifts (#3464). The member's own remotes guard with
 * `requireMember` and read the caller's id from the session, never from the
 * request. The two public ones take a link token and nothing else: the token
 * is the only way in, and what comes back is the recipient's display name and
 * the amount a month costs, never an id, an email or a subscription.
 */

const token = z.string().min(1).max(128);
const monthlyCents = z.number().int().min(1, 'Enter a monthly amount').max(MAX_GIFT_CENTS);

/** The member's link: whether there is one, what it is, and what a new one would measure in. */
export const getMyGiftLink = query(async () => {
	const user = await requireMember();
	const [link, unitCents, suggestedMonthlyCents] = await Promise.all([
		getLinkForMember(user.id),
		getProductConfig('contribution').then((c) => c.unitAmountCents),
		defaultMonthlyCents(user.id)
	]);
	return {
		unitCents,
		suggestedMonthlyCents,
		link: link
			? {
					token: link.token,
					path: `/gift/${link.token}`,
					monthlyCents: link.monthlyCents,
					active: link.revokedAt == null
				}
			: null
	};
});

/** Gifts the member has received. A checkout nobody finished is left out. */
export const listMyGifts = query(async () => {
	const user = await requireMember();
	const gifts = await listGiftsForRecipient(user.id);
	return gifts.map((g) => ({
		id: g.id,
		gifterName: g.gifterName,
		amountCents: g.amountCents,
		monthsCovered: g.monthsCovered,
		refunded: g.status === 'refunded',
		paidAt: g.paidAt
	}));
});

/** Make the link, switch it back on, or give it a new address. The old address stops working. */
export const saveGiftLink = form(z.object({ monthlyCents }), async (data, issue) => {
	const user = await requireMember();
	try {
		await createOrRotateLink(user.id, data.monthlyCents);
	} catch (err) {
		if (err instanceof MembershipGiftError) invalid(issue.monthlyCents(err.message));
		throw err;
	}
	void getMyGiftLink().refresh();
	return { success: true };
});

/** Change the monthly amount on the link, keeping its address. */
export const setGiftAmount = form(z.object({ monthlyCents }), async (data, issue) => {
	const user = await requireMember();
	try {
		const link = await setLinkMonthlyCents(user.id, data.monthlyCents);
		if (!link) error(404, 'You have no gift link');
	} catch (err) {
		if (err instanceof MembershipGiftError) invalid(issue.monthlyCents(err.message));
		throw err;
	}
	void getMyGiftLink().refresh();
	return { success: true };
});

export const revokeGiftLink = form('unchecked', async () => {
	const user = await requireMember();
	await revokeLink(user.id);
	void getMyGiftLink().refresh();
	return { success: true };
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

/** Every paid gift with its balance left. Refunding is a separate capability, so the page learns it here. */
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
// Public: the gifter has no account
// ---------------------------------------------------------------------------

/**
 * What the gift page shows. An unknown and a turned-off token answer the same
 * 404, so the page cannot be used to tell which links ever existed.
 */
export const getGiftPage = query(token, async (value) => {
	const link = await getLinkByToken(value);
	if (!link) error(404, 'This gift link is not active');
	return {
		recipientName: link.recipientName,
		monthlyCents: link.monthlyCents,
		maxCents: MAX_GIFT_CENTS
	};
});

/**
 * Start the gifter's payment. Turnstile and a per-address limit stand in for
 * an account, as on the guest pledge. Each call mints a Stripe session and a
 * pending row, so both run before the service does.
 */
export const startGift = form(
	z.object({
		token,
		gifterName: z
			.string()
			.trim()
			.min(1, 'Enter your name')
			.max(MAX_GIFTER_NAME_LENGTH, `Use ${MAX_GIFTER_NAME_LENGTH} characters or fewer`),
		gifterEmail: z.string().trim().email('Enter an email for your receipt').max(320),
		amountCents: z.number().int().min(1, 'Enter an amount').max(MAX_GIFT_CENTS),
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
		try {
			const { checkoutUrl } = await startGiftCheckout({
				token: data.token,
				gifterName: data.gifterName,
				gifterEmail: email,
				amountCents: data.amountCents,
				successUrl: `${url.origin}/gift/thanks`,
				cancelUrl: `${url.origin}/gift/${data.token}`
			});
			return { redirectUrl: checkoutUrl };
		} catch (err) {
			// A bad token is a 404 and reaches the caller as one; only the amount is the gifter's to fix.
			if (err instanceof MembershipGiftError && err.httpStatus === 400) {
				invalid(issue.amountCents(err.message));
			}
			throw err;
		}
	}
);

// ---------------------------------------------------------------------------
// Public: a gift addressed by email (#3514)
// ---------------------------------------------------------------------------

/** What the gift form needs to bound the amount. The same for every visitor. */
export const getGiftTerms = query(async () => ({
	unitCents: (await getProductConfig('contribution')).unitAmountCents,
	maxCents: MAX_GIFT_CENTS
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
		amountCents: z.number().int().min(1, 'Enter an amount').max(MAX_GIFT_CENTS),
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
		try {
			const { checkoutUrl } = await startEmailGiftService({
				recipientEmail: data.recipientEmail,
				gifterName: data.gifterName,
				gifterEmail: email,
				amountCents: data.amountCents,
				successUrl: `${url.origin}/gift/thanks`,
				cancelUrl: `${url.origin}/gift`
			});
			return { redirectUrl: checkoutUrl };
		} catch (err) {
			if (err instanceof MembershipGiftError) invalid(issue.amountCents(err.message));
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
