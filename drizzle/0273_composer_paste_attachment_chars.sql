PRAGMA foreign_keys=OFF;
--> statement-breakpoint
ALTER TABLE `user_preferences` ADD `composer_paste_attachment_chars` integer DEFAULT 5000 NOT NULL;
--> statement-breakpoint
PRAGMA foreign_keys=ON;
