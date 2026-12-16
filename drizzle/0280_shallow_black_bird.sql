PRAGMA foreign_keys=OFF;
--> statement-breakpoint
ALTER TABLE `narrator_runtime` ADD `next_seq` integer;
--> statement-breakpoint
ALTER TABLE `narrator_runtime` ADD `message_version` integer;
--> statement-breakpoint
ALTER TABLE `narrator_runtime` ADD `message_count` integer;
--> statement-breakpoint
PRAGMA foreign_keys=ON;
