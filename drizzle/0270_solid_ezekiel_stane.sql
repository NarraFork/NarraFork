PRAGMA foreign_keys=OFF;
--> statement-breakpoint
ALTER TABLE `scheduled_tasks` ADD `device_id` text;
--> statement-breakpoint
PRAGMA foreign_keys=ON;
