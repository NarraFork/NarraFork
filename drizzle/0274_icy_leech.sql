PRAGMA foreign_keys=OFF;
--> statement-breakpoint
ALTER TABLE `narrators` ADD `compact_use_primary_model_override` text DEFAULT 'inherit' NOT NULL;
--> statement-breakpoint
PRAGMA foreign_keys=ON;
