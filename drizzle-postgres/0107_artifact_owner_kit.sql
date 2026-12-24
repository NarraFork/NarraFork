UPDATE artifacts SET owner_user_id = NULL WHERE owner_user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users WHERE users.id = artifacts.owner_user_id);
--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "kit_hash" text;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_artifacts_owner" ON "artifacts" USING btree ("owner_user_id");--> statement-breakpoint
CREATE INDEX "idx_artifacts_kit_hash" ON "artifacts" USING btree ("kit_hash");