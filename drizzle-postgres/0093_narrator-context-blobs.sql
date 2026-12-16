CREATE TABLE "narrator_context_blobs" (
	"narrator_id" text PRIMARY KEY NOT NULL,
	"system_prompt" text,
	"context_usage_snapshot_json" text,
	"context_char_cache_json" text
);
--> statement-breakpoint
ALTER TABLE "narrator_context_blobs" ADD CONSTRAINT "narrator_context_blobs_narrator_id_narrators_id_fk" FOREIGN KEY ("narrator_id") REFERENCES "public"."narrators"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Move the existing values onto the side table and null the legacy narrators columns.
-- Readers prefer the side row and fall back to the legacy columns only when it is missing
-- (server/services/narrator-context-blobs.ts); SQLite does the same copy in a background job.
INSERT INTO "narrator_context_blobs" ("narrator_id", "system_prompt", "context_usage_snapshot_json", "context_char_cache_json")
SELECT "id", "system_prompt", "context_usage_snapshot_json", "context_char_cache_json" FROM "narrators"
WHERE "system_prompt" IS NOT NULL OR "context_usage_snapshot_json" IS NOT NULL OR "context_char_cache_json" IS NOT NULL
ON CONFLICT ("narrator_id") DO NOTHING;
--> statement-breakpoint
UPDATE "narrators" SET "system_prompt" = NULL, "context_usage_snapshot_json" = NULL, "context_char_cache_json" = NULL
WHERE "system_prompt" IS NOT NULL OR "context_usage_snapshot_json" IS NOT NULL OR "context_char_cache_json" IS NOT NULL;
