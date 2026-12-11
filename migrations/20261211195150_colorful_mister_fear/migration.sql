ALTER TABLE `credit_transaction` ADD `origin` text;--> statement-breakpoint
ALTER TABLE `credit_transaction` ADD `expires_at` integer;--> statement-breakpoint
ALTER TABLE `credit_transaction` ADD `applies_at` integer;--> statement-breakpoint
CREATE INDEX `credit_transaction_expires_idx` ON `credit_transaction` (`expires_at`);