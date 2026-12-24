UPDATE artifacts SET owner_user_id = NULL WHERE owner_user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users WHERE users.id = artifacts.owner_user_id);
--> statement-breakpoint
PRAGMA foreign_keys=OFF;
--> statement-breakpoint
CREATE TABLE `__new_artifacts` (
	`id` text PRIMARY KEY NOT NULL,
	`resource_key` text NOT NULL,
	`narrator_id` text,
	`root_id` text,
	`owner_user_id` text,
	`creator_id` text NOT NULL,
	`tool_call_id` text,
	`tool_use_id` text,
	`title` text NOT NULL,
	`description` text NOT NULL,
	`usage` text NOT NULL,
	`format` text NOT NULL,
	`revision` text NOT NULL,
	`source_hash` text,
	`kit_hash` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`narrator_id`) REFERENCES `narrators`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`root_id`) REFERENCES `narrators`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
INSERT INTO `__new_artifacts`("id", "resource_key", "narrator_id", "root_id", "owner_user_id", "creator_id", "tool_call_id", "tool_use_id", "title", "description", "usage", "format", "revision", "source_hash", "created_at", "updated_at") SELECT "id", "resource_key", "narrator_id", "root_id", "owner_user_id", "creator_id", "tool_call_id", "tool_use_id", "title", "description", "usage", "format", "revision", "source_hash", "created_at", "updated_at" FROM `artifacts`;
--> statement-breakpoint
DROP TABLE `artifacts`;
--> statement-breakpoint
ALTER TABLE `__new_artifacts` RENAME TO `artifacts`;
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_artifacts_resource` ON `artifacts` (`resource_key`);
--> statement-breakpoint
CREATE INDEX `idx_artifacts_updated` ON `artifacts` (`updated_at`,`id`);
--> statement-breakpoint
CREATE INDEX `idx_artifacts_source` ON `artifacts` (`narrator_id`,`updated_at`,`id`);
--> statement-breakpoint
CREATE INDEX `idx_artifacts_root` ON `artifacts` (`root_id`);
--> statement-breakpoint
CREATE INDEX `idx_artifacts_owner` ON `artifacts` (`owner_user_id`);
--> statement-breakpoint
CREATE INDEX `idx_artifacts_kit_hash` ON `artifacts` (`kit_hash`);
--> statement-breakpoint
CREATE INDEX `idx_artifacts_tool_call` ON `artifacts` (`tool_call_id`);
--> statement-breakpoint
CREATE INDEX `idx_artifacts_creator` ON `artifacts` (`creator_id`,`updated_at`,`id`);
--> statement-breakpoint
CREATE INDEX `idx_artifacts_usage` ON `artifacts` (`usage`,`updated_at`,`id`);
--> statement-breakpoint
PRAGMA foreign_keys=ON;
