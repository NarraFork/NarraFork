PRAGMA foreign_keys=OFF;
--> statement-breakpoint
CREATE TABLE `narrator_context_blobs` (
	`narrator_id` text PRIMARY KEY NOT NULL,
	`system_prompt` text,
	`context_usage_snapshot_json` text,
	`context_char_cache_json` text,
	FOREIGN KEY (`narrator_id`) REFERENCES `narrators`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
PRAGMA foreign_keys=ON;
