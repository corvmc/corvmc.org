CREATE TABLE `lock_pool_code` (
	`id` text PRIMARY KEY,
	`code` text NOT NULL,
	`lock_access_id` text,
	`synced_at` integer,
	`claimed_by_reservation_id` text,
	`claimed_at` integer,
	`removed_at` integer,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	CONSTRAINT `fk_lock_pool_code_claimed_by_reservation_id_reservation_id_fk` FOREIGN KEY (`claimed_by_reservation_id`) REFERENCES `reservation`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_lock_pool_live_claim` ON `lock_pool_code` (`claimed_by_reservation_id`) WHERE removed_at IS NULL;