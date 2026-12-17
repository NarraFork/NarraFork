CREATE TABLE "narrator_tool_outputs" (
	"tool_call_id" text PRIMARY KEY NOT NULL,
	"output_json" text
);
--> statement-breakpoint
ALTER TABLE "narrator_tool_outputs" ADD CONSTRAINT "narrator_tool_outputs_tool_call_id_narrator_tool_calls_id_fk" FOREIGN KEY ("tool_call_id") REFERENCES "public"."narrator_tool_calls"("id") ON DELETE cascade ON UPDATE no action;