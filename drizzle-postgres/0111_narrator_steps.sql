CREATE TABLE "narrator_steps" (
	"narrator_id" text PRIMARY KEY NOT NULL,
	"steps_json" text NOT NULL,
	"goals_json" text DEFAULT '[]' NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "narrator_steps" ADD CONSTRAINT "narrator_steps_narrator_id_narrators_id_fk" FOREIGN KEY ("narrator_id") REFERENCES "public"."narrators"("id") ON DELETE cascade ON UPDATE no action;