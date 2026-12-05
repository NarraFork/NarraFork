PRAGMA foreign_keys=OFF;
--> statement-breakpoint
CREATE TABLE `agent_message_tasks` (
	`source_inbox_id` text PRIMARY KEY NOT NULL,
	`sender_id` text NOT NULL,
	`recipient_id` text NOT NULL,
	`text` text NOT NULL,
	`created_at` text NOT NULL,
	`receipt_inbox_id` text,
	FOREIGN KEY (`sender_id`) REFERENCES `narrators`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`recipient_id`) REFERENCES `narrators`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_amt_receipt` ON `agent_message_tasks` (`receipt_inbox_id`);
--> statement-breakpoint
CREATE INDEX `idx_amt_sender` ON `agent_message_tasks` (`sender_id`,`created_at`,`source_inbox_id`);
--> statement-breakpoint
CREATE INDEX `idx_amt_recipient` ON `agent_message_tasks` (`recipient_id`,`created_at`,`source_inbox_id`);
--> statement-breakpoint
CREATE INDEX `idx_amt_open_sender` ON `agent_message_tasks` (`sender_id`,`created_at`,`source_inbox_id`) WHERE "receipt_inbox_id" IS NULL;
--> statement-breakpoint
CREATE INDEX `idx_amt_open_recipient` ON `agent_message_tasks` (`recipient_id`,`created_at`,`source_inbox_id`) WHERE "receipt_inbox_id" IS NULL;
--> statement-breakpoint
PRAGMA foreign_keys=ON;
