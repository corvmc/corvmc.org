CREATE TABLE `bill` (
	`id` text PRIMARY KEY,
	`paid_to` text NOT NULL,
	`category` text NOT NULL,
	`amount_cents` integer,
	`due_day` integer NOT NULL,
	`first_month` text NOT NULL,
	`ended_at` integer,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `expense` (
	`id` text PRIMARY KEY,
	`paid_to` text NOT NULL,
	`category` text NOT NULL,
	`amount_cents` integer NOT NULL,
	`paid_at` integer NOT NULL,
	`paid_by` text DEFAULT 'cmc' NOT NULL,
	`paid_by_user_id` text,
	`reimbursed_at` integer,
	`bill_id` text,
	`bill_month` text,
	`notes` text,
	`removed_at` integer,
	`recorded_by_user_id` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	CONSTRAINT `fk_expense_paid_by_user_id_user_id_fk` FOREIGN KEY (`paid_by_user_id`) REFERENCES `user`(`id`) ON DELETE SET NULL,
	CONSTRAINT `fk_expense_bill_id_bill_id_fk` FOREIGN KEY (`bill_id`) REFERENCES `bill`(`id`) ON DELETE SET NULL,
	CONSTRAINT `fk_expense_recorded_by_user_id_user_id_fk` FOREIGN KEY (`recorded_by_user_id`) REFERENCES `user`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_expense_bill_month` ON `expense` (`bill_id`,`bill_month`) WHERE removed_at is null;