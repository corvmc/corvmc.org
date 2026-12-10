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
 * One gift: `pending` at checkout, `held` once the webhook sees it paid with
 * no recipient account, `paid` once attached to a verified account. A held
 * gift waits until claimed, with no time limit. `recipientEmail` is the
 * lower-cased address the gift went to and is always set; `recipientUserId`
 * stays null until that address is verified. A gift is booked as revenue when paid.
 */
export const membershipGift = sqliteTable(
	'membership_gift',
	{
		id: text('id')
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		recipientUserId: text('recipient_user_id').references(() => user.id, { onDelete: 'cascade' }),
		recipientEmail: text('recipient_email').notNull(),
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
		// SHA-256 of the token in the gifter's receipt link; null on link-era gifts.
		resendTokenHash: text('resend_token_hash'),
		paidAt: integer('paid_at', { mode: 'timestamp' }),
		refundedAt: integer('refunded_at', { mode: 'timestamp' }),
		createdAt: integer('created_at', { mode: 'timestamp' })
			.notNull()
			.default(sql`(unixepoch())`)
	},
	(t) => [
		uniqueIndex('uq_membership_gift_checkout_session').on(t.checkoutSessionId),
		uniqueIndex('uq_membership_gift_resend_token').on(t.resendTokenHash),
		index('idx_membership_gift_recipient').on(t.recipientUserId),
		index('idx_membership_gift_email').on(t.recipientEmail),
		index('idx_membership_gift_held').on(t.status, t.paidAt)
	]
);

export const membershipGiftReminderKinds = ['day_7', 'day_30'] as const;
export type MembershipGiftReminderKind = (typeof membershipGiftReminderKinds)[number];

/**
 * A reminder sent to a held gift's address, 7 and 30 days after it was paid.
 * The unique pair stops a second send of the same reminder.
 */
export const membershipGiftReminder = sqliteTable(
	'membership_gift_reminder',
	{
		id: text('id')
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		giftId: text('gift_id')
			.notNull()
			.references(() => membershipGift.id, { onDelete: 'cascade' }),
		kind: text('kind', { enum: membershipGiftReminderKinds }).notNull(),
		sentAt: integer('sent_at', { mode: 'timestamp' })
			.notNull()
			.default(sql`(unixepoch())`)
	},
	(t) => [uniqueIndex('uq_membership_gift_reminder').on(t.giftId, t.kind)]
);

export type MembershipGiftLink = typeof membershipGiftLink.$inferSelect;
export type MembershipGift = typeof membershipGift.$inferSelect;
export type MembershipGiftReminder = typeof membershipGiftReminder.$inferSelect;
