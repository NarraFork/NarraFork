ALTER TABLE "narrator_questions" ADD COLUMN "assigned_user_id" text;--> statement-breakpoint
ALTER TABLE "narrator_questions" ADD COLUMN "assignment_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "narrator_questions" ADD COLUMN "submission_id" text;