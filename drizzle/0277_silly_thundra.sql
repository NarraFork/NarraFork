PRAGMA foreign_keys=OFF;
--> statement-breakpoint
ALTER TABLE `runtime_publication_outbox` ADD `passive` integer DEFAULT false NOT NULL;
--> statement-breakpoint
PRAGMA foreign_keys=ON;
