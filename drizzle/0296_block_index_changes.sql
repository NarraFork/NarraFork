PRAGMA foreign_keys=OFF;
--> statement-breakpoint
CREATE TABLE `narrator_block_index_changes` (
	`seq` integer PRIMARY KEY NOT NULL,
	`block_rowid` integer NOT NULL,
	`hidden` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
PRAGMA foreign_keys=ON;
