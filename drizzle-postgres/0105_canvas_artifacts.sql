CREATE TABLE "artifact_chunks" (
	"artifact_id" text NOT NULL,
	"revision" text NOT NULL,
	"kind" text NOT NULL,
	"part" integer NOT NULL,
	"data" text NOT NULL,
	"created_at" text NOT NULL,
	CONSTRAINT "artifact_chunks_artifact_id_revision_kind_part_pk" PRIMARY KEY("artifact_id","revision","kind","part")
);
--> statement-breakpoint
CREATE TABLE "artifact_shares" (
	"id" text PRIMARY KEY NOT NULL,
	"artifact_id" text NOT NULL,
	"recipient_id" text,
	"token_hash" text,
	"created_by" text NOT NULL,
	"revision" text,
	"title" text,
	"description" text,
	"created_at" text NOT NULL,
	CONSTRAINT "ck_artifact_share_audience" CHECK (("recipient_id" is null) <> ("token_hash" is null))
);
--> statement-breakpoint
CREATE TABLE "artifacts" (
	"id" text PRIMARY KEY NOT NULL,
	"resource_key" text NOT NULL,
	"narrator_id" text,
	"root_id" text,
	"owner_user_id" text NOT NULL,
	"creator_id" text NOT NULL,
	"tool_call_id" text,
	"tool_use_id" text,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"usage" text NOT NULL,
	"format" text NOT NULL,
	"revision" text NOT NULL,
	"source_hash" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "narrator_questions" ADD COLUMN "canvas_tool_call_id" text;--> statement-breakpoint
ALTER TABLE "artifact_shares" ADD CONSTRAINT "artifact_shares_artifact_id_artifacts_id_fk" FOREIGN KEY ("artifact_id") REFERENCES "public"."artifacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact_shares" ADD CONSTRAINT "artifact_shares_recipient_id_users_id_fk" FOREIGN KEY ("recipient_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_narrator_id_narrators_id_fk" FOREIGN KEY ("narrator_id") REFERENCES "public"."narrators"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_root_id_narrators_id_fk" FOREIGN KEY ("root_id") REFERENCES "public"."narrators"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_artifact_chunks_created" ON "artifact_chunks" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_artifact_shares_recipient" ON "artifact_shares" USING btree ("recipient_id","artifact_id");--> statement-breakpoint
CREATE INDEX "idx_artifact_shares_revision" ON "artifact_shares" USING btree ("artifact_id","revision");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_artifacts_resource" ON "artifacts" USING btree ("resource_key");--> statement-breakpoint
CREATE INDEX "idx_artifacts_updated" ON "artifacts" USING btree ("updated_at","id");--> statement-breakpoint
CREATE INDEX "idx_artifacts_source" ON "artifacts" USING btree ("narrator_id","updated_at","id");--> statement-breakpoint
CREATE INDEX "idx_artifacts_root" ON "artifacts" USING btree ("root_id");--> statement-breakpoint
CREATE INDEX "idx_artifacts_creator" ON "artifacts" USING btree ("creator_id","updated_at","id");--> statement-breakpoint
CREATE INDEX "idx_artifacts_usage" ON "artifacts" USING btree ("usage","updated_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_narrator_questions_open_canvas" ON "narrator_questions" USING btree ("canvas_tool_call_id") WHERE "status" = 'open';