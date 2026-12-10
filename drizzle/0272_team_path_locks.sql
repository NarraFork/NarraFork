PRAGMA foreign_keys=OFF;
--> statement-breakpoint
CREATE TABLE `team_path_locks` (
	`project_id` text NOT NULL,
	`pattern` text NOT NULL,
	`holder_narrator_id` text NOT NULL,
	`team_id` text NOT NULL,
	`assigned_by` text,
	`assigned_at` text NOT NULL,
	PRIMARY KEY(`project_id`, `pattern`),
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`holder_narrator_id`) REFERENCES `narrators`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`team_id`) REFERENCES `project_teams`(`narrator_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "ck_team_path_locks_pattern_length" CHECK(length("team_path_locks"."pattern") between 1 and 200)
);
--> statement-breakpoint
CREATE INDEX `idx_team_path_locks_holder` ON `team_path_locks` (`holder_narrator_id`);
--> statement-breakpoint
CREATE INDEX `idx_team_path_locks_team` ON `team_path_locks` (`team_id`);
--> statement-breakpoint
DROP INDEX `uq_team_work_items_exclusive`;
--> statement-breakpoint
ALTER TABLE `team_work_items` DROP COLUMN `exclusive_key`;
--> statement-breakpoint
PRAGMA foreign_keys=ON;
