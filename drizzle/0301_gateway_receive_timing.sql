PRAGMA foreign_keys=OFF;
--> statement-breakpoint
ALTER TABLE `api_requests` ADD `gateway_receive_ms` integer;
--> statement-breakpoint
PRAGMA foreign_keys=ON;
