ALTER TABLE "artifacts" ALTER COLUMN "owner_user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "narrator_questions" ADD COLUMN "canvas_id" text;--> statement-breakpoint
CREATE INDEX "idx_artifacts_tool_call" ON "artifacts" USING btree ("tool_call_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_narrator_questions_open_canvas_id" ON "narrator_questions" USING btree ("canvas_id") WHERE "status" = 'open';--> statement-breakpoint
CREATE INDEX "idx_narrator_questions_legacy_canvas" ON "narrator_questions" USING btree ("canvas_tool_call_id") WHERE "status" = 'open' AND "canvas_id" IS NULL AND "canvas_tool_call_id" IS NOT NULL;