PRAGMA foreign_keys=OFF;
--> statement-breakpoint
ALTER TABLE `narrator_questions` ADD `assigned_user_id` text;
--> statement-breakpoint
ALTER TABLE `narrator_questions` ADD `assignment_version` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE `narrator_questions` ADD `submission_id` text;
--> statement-breakpoint
PRAGMA foreign_keys=ON;
