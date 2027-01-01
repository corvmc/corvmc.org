ALTER TABLE `production_expense` ADD `paid_by` text DEFAULT 'cmc' NOT NULL;--> statement-breakpoint
ALTER TABLE `production_expense` ADD `paid_by_user_id` text;--> statement-breakpoint
ALTER TABLE `production_expense` ADD `reimbursed_at` integer;--> statement-breakpoint
ALTER TABLE `acquisition` ADD `paid_as_gift` integer DEFAULT false NOT NULL;