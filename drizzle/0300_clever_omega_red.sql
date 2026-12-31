PRAGMA foreign_keys=OFF;
--> statement-breakpoint
ALTER TABLE `user_preferences` ADD `file_open_config` text DEFAULT '{}' NOT NULL;
--> statement-breakpoint
PRAGMA foreign_keys=ON;
