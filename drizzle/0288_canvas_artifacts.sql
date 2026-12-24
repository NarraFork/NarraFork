PRAGMA foreign_keys=OFF;
--> statement-breakpoint
CREATE TABLE `artifact_chunks` (
	`artifact_id` text NOT NULL,
	`revision` text NOT NULL,
	`kind` text NOT NULL,
	`part` integer NOT NULL,
	`data` text NOT NULL,
	`created_at` text NOT NULL,
	PRIMARY KEY(`artifact_id`, `revision`, `kind`, `part`)
);
--> statement-breakpoint
CREATE INDEX `idx_artifact_chunks_created` ON `artifact_chunks` (`created_at`);
--> statement-breakpoint
CREATE TABLE `artifact_shares` (
	`id` text PRIMARY KEY NOT NULL,
	`artifact_id` text NOT NULL,
	`recipient_id` text,
	`token_hash` text,
	`created_by` text NOT NULL,
	`revision` text,
	`title` text,
	`description` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`artifact_id`) REFERENCES `artifacts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`recipient_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "ck_artifact_share_audience" CHECK(("artifact_shares"."recipient_id" is null) <> ("artifact_shares"."token_hash" is null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_artifact_shares_recipient` ON `artifact_shares` (`recipient_id`,`artifact_id`);
--> statement-breakpoint
CREATE INDEX `idx_artifact_shares_revision` ON `artifact_shares` (`artifact_id`,`revision`);
--> statement-breakpoint
CREATE TABLE `artifacts` (
	`id` text PRIMARY KEY NOT NULL,
	`resource_key` text NOT NULL,
	`narrator_id` text,
	`root_id` text,
	`owner_user_id` text NOT NULL,
	`creator_id` text NOT NULL,
	`tool_call_id` text,
	`tool_use_id` text,
	`title` text NOT NULL,
	`description` text NOT NULL,
	`usage` text NOT NULL,
	`format` text NOT NULL,
	`revision` text NOT NULL,
	`source_hash` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`narrator_id`) REFERENCES `narrators`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`root_id`) REFERENCES `narrators`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_artifacts_resource` ON `artifacts` (`resource_key`);
--> statement-breakpoint
CREATE INDEX `idx_artifacts_updated` ON `artifacts` (`updated_at`,`id`);
--> statement-breakpoint
CREATE INDEX `idx_artifacts_source` ON `artifacts` (`narrator_id`,`updated_at`,`id`);
--> statement-breakpoint
CREATE INDEX `idx_artifacts_root` ON `artifacts` (`root_id`);
--> statement-breakpoint
CREATE INDEX `idx_artifacts_creator` ON `artifacts` (`creator_id`,`updated_at`,`id`);
--> statement-breakpoint
CREATE INDEX `idx_artifacts_usage` ON `artifacts` (`usage`,`updated_at`,`id`);
--> statement-breakpoint
ALTER TABLE `narrator_questions` ADD `canvas_tool_call_id` text;
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_narrator_questions_open_canvas` ON `narrator_questions` (`canvas_tool_call_id`) WHERE "narrator_questions"."status" = 'open';
--> statement-breakpoint
PRAGMA foreign_keys=ON;
