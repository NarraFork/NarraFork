PRAGMA foreign_keys=OFF;
--> statement-breakpoint
CREATE TABLE `narrator_tool_outputs` (
	`tool_call_id` text PRIMARY KEY NOT NULL,
	`output_json` text,
	FOREIGN KEY (`tool_call_id`) REFERENCES `narrator_tool_calls`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
PRAGMA foreign_keys=ON;
