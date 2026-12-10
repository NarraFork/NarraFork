CREATE TABLE "team_path_locks" (
	"project_id" text NOT NULL,
	"pattern" text NOT NULL,
	"holder_narrator_id" text NOT NULL,
	"team_id" text NOT NULL,
	"assigned_by" text,
	"assigned_at" text NOT NULL,
	CONSTRAINT "team_path_locks_project_id_pattern_pk" PRIMARY KEY("project_id","pattern"),
	CONSTRAINT "ck_team_path_locks_pattern_length" CHECK (length("pattern") between 1 and 200)
);
--> statement-breakpoint
DROP INDEX "uq_team_work_items_exclusive";--> statement-breakpoint
ALTER TABLE "team_path_locks" ADD CONSTRAINT "team_path_locks_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_path_locks" ADD CONSTRAINT "team_path_locks_holder_narrator_id_narrators_id_fk" FOREIGN KEY ("holder_narrator_id") REFERENCES "public"."narrators"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_path_locks" ADD CONSTRAINT "team_path_locks_team_id_project_teams_narrator_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."project_teams"("narrator_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_team_path_locks_holder" ON "team_path_locks" USING btree ("holder_narrator_id");--> statement-breakpoint
CREATE INDEX "idx_team_path_locks_team" ON "team_path_locks" USING btree ("team_id");--> statement-breakpoint
ALTER TABLE "team_work_items" DROP COLUMN "exclusive_key";