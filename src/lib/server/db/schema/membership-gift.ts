import { sqliteTable, text, integer, index, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { user } from './authentication';

export const membershipGiftStatuses = ['pending', 'held', 'paid', 'refunded'] as const;
export type MembershipGiftStatus = (typeof membershipGiftStatuses)[number];

export const membershipGiftKinds = ['membership', 'hours'] as const;
export type MembershipGiftKind = (typeof membershipGiftKinds)[number];

/**
 * One gift: `pending` at checkout, `held` once paid with no recipient account,
 * `paid` once attached to a verified account; a held gift waits without limit.
 * `recipientEmail` is always set; `recipientUserId` stays null until verified.
 * One kind per gift: a membership amount, or whole practice hours granted on
 * the ledger when attached (`monthlyCents` and `monthsCovered` are then 0).
 */
export const membershipGift = sqliteTable(
	'membership_gift',
	{
		id: text('id')
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		recipientUserId: text('recipient_user_id').references(() => user.id, { onDelete: 'cascade' }),
		recipientEmail: text('recipient_email').notNull(),
		gifterName: text('gifter_name').notNull(),
		gifterEmail: text('gifter_email').notNull(),
		amountCents: integer('amount_cents').notNull(),
		// The recipient's amount when the gift was made, so months stay what was promised.
		monthlyCents: integer('monthly_cents').notNull(),
		monthsCovered: integer('months_covered').notNull(),
		kind: text('kind', { enum: membershipGiftKinds }).notNull().default('membership'),
		// Whole hours; set only when `kind` is 'hours'.
		hours: integer('hours'),
		status: text('status', { enum: membershipGiftStatuses }).notNull().default('pending'),
		checkoutSessionId: text('checkout_session_id').notNull(),
		paymentIntentId: text('payment_intent_id'),
		balanceTransactionId: text('balance_transaction_id'),
		subscriptionId: text('subscription_id'),
		// SHA-256 of the token in the gifter's receipt link.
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

export type MembershipGift = typeof membershipGift.$inferSelect;
export type MembershipGiftReminder = typeof membershipGiftReminder.$inferSelect;
