PRAGMA foreign_keys=OFF;
--> statement-breakpoint
ALTER TABLE `scheduled_tasks` ADD `runs_left` integer;
--> statement-breakpoint
ALTER TABLE `scheduled_tasks` ADD `ends_on` text;
--> statement-breakpoint
PRAGMA foreign_keys=ON;
