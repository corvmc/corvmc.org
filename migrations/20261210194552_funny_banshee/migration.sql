CREATE TABLE `membership_gift_reminder` (
	`id` text PRIMARY KEY,
	`gift_id` text NOT NULL,
	`kind` text NOT NULL,
	`sent_at` integer DEFAULT (unixepoch()) NOT NULL,
	CONSTRAINT `fk_membership_gift_reminder_gift_id_membership_gift_id_fk` FOREIGN KEY (`gift_id`) REFERENCES `membership_gift`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE `membership_gift` ADD `resend_token_hash` text;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_membership_gift` (
	`id` text PRIMARY KEY,
	`recipient_user_id` text,
	`recipient_email` text NOT NULL,
	`link_id` text,
	`gifter_name` text NOT NULL,
	`gifter_email` text NOT NULL,
	`amount_cents` integer NOT NULL,
	`monthly_cents` integer NOT NULL,
	`months_covered` integer NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`checkout_session_id` text NOT NULL,
	`payment_intent_id` text,
	`balance_transaction_id` text,
	`subscription_id` text,
	`resend_token_hash` text,
	`paid_at` integer,
	`refunded_at` integer,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	CONSTRAINT `fk_membership_gift_recipient_user_id_user_id_fk` FOREIGN KEY (`recipient_user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_membership_gift_link_id_membership_gift_link_id_fk` FOREIGN KEY (`link_id`) REFERENCES `membership_gift_link`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
INSERT INTO `__new_membership_gift`(`id`, `recipient_user_id`, `recipient_email`, `link_id`, `gifter_name`, `gifter_email`, `amount_cents`, `monthly_cents`, `months_covered`, `status`, `checkout_session_id`, `payment_intent_id`, `balance_transaction_id`, `subscription_id`, `paid_at`, `refunded_at`, `created_at`) SELECT `id`, `recipient_user_id`, `recipient_email`, `link_id`, `gifter_name`, `gifter_email`, `amount_cents`, `monthly_cents`, `months_covered`, `status`, `checkout_session_id`, `payment_intent_id`, `balance_transaction_id`, `subscription_id`, `paid_at`, `refunded_at`, `created_at` FROM `membership_gift`;--> statement-breakpoint
DROP TABLE `membership_gift`;--> statement-breakpoint
ALTER TABLE `__new_membership_gift` RENAME TO `membership_gift`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_membership_gift_checkout_session` ON `membership_gift` (`checkout_session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_membership_gift_resend_token` ON `membership_gift` (`resend_token_hash`);--> statement-breakpoint
CREATE INDEX `idx_membership_gift_recipient` ON `membership_gift` (`recipient_user_id`);--> statement-breakpoint
CREATE INDEX `idx_membership_gift_email` ON `membership_gift` (`recipient_email`);--> statement-breakpoint
CREATE INDEX `idx_membership_gift_held` ON `membership_gift` (`status`,`paid_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_membership_gift_reminder` ON `membership_gift_reminder` (`gift_id`,`kind`);