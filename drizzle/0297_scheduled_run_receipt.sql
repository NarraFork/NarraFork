PRAGMA foreign_keys=OFF;
--> statement-breakpoint
ALTER TABLE `scheduled_task_runs` ADD `result` text;
--> statement-breakpoint
CREATE INDEX `idx_scheduled_task_runs_open` ON `scheduled_task_runs` (`narrator_id`) WHERE "status" = 'running';
--> statement-breakpoint
PRAGMA foreign_keys=ON;
