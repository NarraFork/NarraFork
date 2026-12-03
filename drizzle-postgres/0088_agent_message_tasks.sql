CREATE TABLE "agent_message_tasks" (
	"source_inbox_id" text PRIMARY KEY NOT NULL,
	"sender_id" text NOT NULL,
	"recipient_id" text NOT NULL,
	"text" text NOT NULL,
	"created_at" text NOT NULL,
	"receipt_inbox_id" text
);
--> statement-breakpoint
ALTER TABLE "agent_message_tasks" ADD CONSTRAINT "agent_message_tasks_sender_id_narrators_id_fk" FOREIGN KEY ("sender_id") REFERENCES "public"."narrators"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_message_tasks" ADD CONSTRAINT "agent_message_tasks_recipient_id_narrators_id_fk" FOREIGN KEY ("recipient_id") REFERENCES "public"."narrators"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_amt_receipt" ON "agent_message_tasks" USING btree ("receipt_inbox_id");--> statement-breakpoint
CREATE INDEX "idx_amt_sender" ON "agent_message_tasks" USING btree ("sender_id","created_at","source_inbox_id");--> statement-breakpoint
CREATE INDEX "idx_amt_recipient" ON "agent_message_tasks" USING btree ("recipient_id","created_at","source_inbox_id");--> statement-breakpoint
CREATE INDEX "idx_amt_open_sender" ON "agent_message_tasks" USING btree ("sender_id","created_at","source_inbox_id") WHERE "receipt_inbox_id" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_amt_open_recipient" ON "agent_message_tasks" USING btree ("recipient_id","created_at","source_inbox_id") WHERE "receipt_inbox_id" IS NULL;