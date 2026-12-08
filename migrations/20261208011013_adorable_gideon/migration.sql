CREATE TABLE `media_removal` (
	`id` text PRIMARY KEY,
	`media_id` text NOT NULL,
	`attachable_type` text NOT NULL,
	`attachable_id` text NOT NULL,
	`slot` text NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`removed_at` integer DEFAULT (unixepoch()) NOT NULL,
	`removed_by_user_id` text,
	CONSTRAINT `fk_media_removal_media_id_media_id_fk` FOREIGN KEY (`media_id`) REFERENCES `media`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_media_removal_removed_by_user_id_user_id_fk` FOREIGN KEY (`removed_by_user_id`) REFERENCES `user`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE INDEX `idx_media_removal_media` ON `media_removal` (`media_id`);--> statement-breakpoint
CREATE INDEX `idx_media_removal_removed_at` ON `media_removal` (`removed_at`);