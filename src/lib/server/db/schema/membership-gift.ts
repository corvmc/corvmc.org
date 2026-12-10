import { sqliteTable, text, integer, index, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { user } from './authentication';

export const membershipGiftStatuses = ['pending', 'held', 'paid', 'refunded'] as const;
export type MembershipGiftStatus = (typeof membershipGiftStatuses)[number];

/**
 * A member's public link for receiving gifted membership (#3464). The token
 * is stored plain: the member must see the link again, and it only lets
 * someone pay. One row per member; "New link" rotates the token in place.
 */
export const membershipGiftLink = sqliteTable('membership_gift_link', {
	id: text('id')
		.primaryKey()
		.$defaultFn(() => crypto.randomUUID()),
	userId: text('user_id')
		.notNull()
		.unique()
		.references(() => user.id, { onDelete: 'cascade' }),
	token: text('token').notNull().unique(),
	// The monthly contribution a gift is measured in; the recipient sets it.
	monthlyCents: integer('monthly_cents').notNull(),
	revokedAt: integer('revoked_at', { mode: 'timestamp' }),
	createdAt: integer('created_at', { mode: 'timestamp' })
		.notNull()
		.default(sql`(unixepoch())`)
});

/**
 * One gift, minted `pending` when the gifter's checkout is created. The
 * webhook claims it to `held` (paid, no recipient yet), and attaching it to
 * a verified account flips it to `paid`. A held gift with no recipient is
 * refunded after `heldUntil`. A gift cannot be declined: it is booked as
 * membership revenue when paid. `refunded` is a refund by staff or expiry.
 * `recipientUserId` is null while held; `recipientEmail` is the typed
 * address, lower-cased, and null on link-era rows.
 */
export const membershipGift = sqliteTable(
	'membership_gift',
	{
		id: text('id')
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		recipientUserId: text('recipient_user_id').references(() => user.id, { onDelete: 'cascade' }),
		recipientEmail: text('recipient_email'),
		linkId: text('link_id').references(() => membershipGiftLink.id, { onDelete: 'set null' }),
		gifterName: text('gifter_name').notNull(),
		gifterEmail: text('gifter_email').notNull(),
		amountCents: integer('amount_cents').notNull(),
		// The link's amount when the gift was made, so months stay what was promised.
		monthlyCents: integer('monthly_cents').notNull(),
		monthsCovered: integer('months_covered').notNull(),
		status: text('status', { enum: membershipGiftStatuses }).notNull().default('pending'),
		checkoutSessionId: text('checkout_session_id').notNull(),
		paymentIntentId: text('payment_intent_id'),
		balanceTransactionId: text('balance_transaction_id'),
		subscriptionId: text('subscription_id'),
		paidAt: integer('paid_at', { mode: 'timestamp' }),
		heldUntil: integer('held_until', { mode: 'timestamp' }),
		refundedAt: integer('refunded_at', { mode: 'timestamp' }),
		createdAt: integer('created_at', { mode: 'timestamp' })
			.notNull()
			.default(sql`(unixepoch())`)
	},
	(t) => [
		uniqueIndex('uq_membership_gift_checkout_session').on(t.checkoutSessionId),
		index('idx_membership_gift_recipient').on(t.recipientUserId),
		index('idx_membership_gift_email').on(t.recipientEmail),
		index('idx_membership_gift_held').on(t.status, t.heldUntil)
	]
);

export type MembershipGiftLink = typeof membershipGiftLink.$inferSelect;
export type MembershipGift = typeof membershipGift.$inferSelect;
