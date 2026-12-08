CREATE TABLE `membership_gift` (
	`id` text PRIMARY KEY,
	`recipient_user_id` text NOT NULL,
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
	`paid_at` integer,
	`refunded_at` integer,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	CONSTRAINT `fk_membership_gift_recipient_user_id_user_id_fk` FOREIGN KEY (`recipient_user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_membership_gift_link_id_membership_gift_link_id_fk` FOREIGN KEY (`link_id`) REFERENCES `membership_gift_link`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE TABLE `membership_gift_link` (
	`id` text PRIMARY KEY,
	`user_id` text NOT NULL UNIQUE,
	`token` text NOT NULL UNIQUE,
	`monthly_cents` integer NOT NULL,
	`revoked_at` integer,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	CONSTRAINT `fk_membership_gift_link_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_membership_gift_checkout_session` ON `membership_gift` (`checkout_session_id`);--> statement-breakpoint
CREATE INDEX `idx_membership_gift_recipient` ON `membership_gift` (`recipient_user_id`);