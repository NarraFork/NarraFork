CREATE TABLE "narrator_worktree_retirements" (
	"operation_id" text PRIMARY KEY NOT NULL,
	"device_id" text NOT NULL,
	"worktree_path" text NOT NULL,
	"repository_key" text NOT NULL,
	"scope_project_id" text,
	"phase" text NOT NULL,
	"evidence" text NOT NULL,
	"recovery_json" text NOT NULL,
	"created_at" text NOT NULL,
	CONSTRAINT "ck_worktree_retirement_phase" CHECK ("phase" in ('prepared', 'dispatching', 'git_removed')),
	CONSTRAINT "ck_worktree_retirement_bytes" CHECK (octet_length("recovery_json") + octet_length("evidence") <= 262144)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "uq_worktree_retirement_path" ON "narrator_worktree_retirements" USING btree ("device_id","worktree_path");--> statement-breakpoint
CREATE INDEX "idx_worktree_retirement_project" ON "narrator_worktree_retirements" USING btree ("scope_project_id");--> statement-breakpoint
CREATE INDEX "idx_worktree_retirement_repository" ON "narrator_worktree_retirements" USING btree ("device_id","repository_key");