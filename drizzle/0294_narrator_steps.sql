PRAGMA foreign_keys=OFF;
--> statement-breakpoint
CREATE TABLE `narrator_steps` (
	`narrator_id` text PRIMARY KEY NOT NULL,
	`steps_json` text NOT NULL,
	`goals_json` text DEFAULT '[]' NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`narrator_id`) REFERENCES `narrators`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
PRAGMA foreign_keys=ON;
