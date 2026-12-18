INSERT INTO `narrator_runtime` (`narrator_id`, `model_history_revision`, `next_seq`, `message_version`, `message_count`) SELECT `id`, `model_history_revision`, `next_seq`, `message_version`, COALESCE(`message_count`, 0) FROM `narrators` WHERE true ON CONFLICT (`narrator_id`) DO UPDATE SET `next_seq` = COALESCE(`narrator_runtime`.`next_seq`, excluded.`next_seq`), `message_version` = COALESCE(`narrator_runtime`.`message_version`, excluded.`message_version`), `message_count` = COALESCE(`narrator_runtime`.`message_count`, excluded.`message_count`);
--> statement-breakpoint
PRAGMA foreign_keys=OFF;
--> statement-breakpoint
ALTER TABLE `narrators` DROP COLUMN `next_seq`;
--> statement-breakpoint
ALTER TABLE `narrators` DROP COLUMN `message_count`;
--> statement-breakpoint
ALTER TABLE `narrators` DROP COLUMN `message_version`;
--> statement-breakpoint
PRAGMA foreign_keys=ON;
