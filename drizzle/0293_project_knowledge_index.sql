PRAGMA foreign_keys=OFF;
--> statement-breakpoint
CREATE TABLE `project_knowledge_files` (
	`project_id` text NOT NULL,
	`path` text NOT NULL,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`summary` text NOT NULL,
	`body` text NOT NULL,
	`stamp` text NOT NULL,
	PRIMARY KEY(`project_id`, `path`),
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `project_knowledge_links` (
	`project_id` text NOT NULL,
	`from_path` text NOT NULL,
	`kind` text NOT NULL,
	`to_path` text NOT NULL,
	PRIMARY KEY(`project_id`, `from_path`, `kind`, `to_path`),
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_project_knowledge_links_to` ON `project_knowledge_links` (`project_id`,`to_path`);
--> statement-breakpoint
PRAGMA foreign_keys=ON;
