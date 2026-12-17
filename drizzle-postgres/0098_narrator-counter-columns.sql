INSERT INTO "narrator_runtime" ("narrator_id", "model_history_revision", "next_seq", "message_version", "message_count") SELECT "id", "model_history_revision", "next_seq", "message_version", COALESCE("message_count", 0) FROM "narrators" ON CONFLICT ("narrator_id") DO UPDATE SET "next_seq" = COALESCE("narrator_runtime"."next_seq", EXCLUDED."next_seq"), "message_version" = COALESCE("narrator_runtime"."message_version", EXCLUDED."message_version"), "message_count" = COALESCE("narrator_runtime"."message_count", EXCLUDED."message_count");
--> statement-breakpoint
ALTER TABLE "narrators" DROP COLUMN "next_seq";--> statement-breakpoint
ALTER TABLE "narrators" DROP COLUMN "message_count";--> statement-breakpoint
ALTER TABLE "narrators" DROP COLUMN "message_version";