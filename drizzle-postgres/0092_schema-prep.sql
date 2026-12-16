CREATE TABLE "maintenance_jobs" (
	"job" text PRIMARY KEY NOT NULL,
	"cursor" integer DEFAULT 0 NOT NULL,
	"complete" boolean DEFAULT false NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
DROP INDEX "idx_credential_usage_totals_credential";--> statement-breakpoint
DROP INDEX "idx_fc_segment_narrator";--> statement-breakpoint
DROP INDEX "idx_kc_project";--> statement-breakpoint
DROP INDEX "idx_kd_entry";--> statement-breakpoint
DROP INDEX "idx_ke_collection";--> statement-breakpoint
DROP INDEX "idx_kelink_from";--> statement-breakpoint
DROP INDEX "idx_kie_narrator_cycle";--> statement-breakpoint
DROP INDEX "idx_kpackact_narrator";--> statement-breakpoint
DROP INDEX "idx_kpack_project";--> statement-breakpoint
DROP INDEX "idx_kr_entry";--> statement-breakpoint
DROP INDEX "idx_ks_entry";--> statement-breakpoint
DROP INDEX "idx_ks_status";--> statement-breakpoint
DROP INDEX "idx_ks_submitter";--> statement-breakpoint
DROP INDEX "idx_file_snapshots_narrator";--> statement-breakpoint
DROP INDEX "idx_narrator_grant_narrator";--> statement-breakpoint
DROP INDEX "idx_messages_parent_tool_use";--> statement-breakpoint
DROP INDEX "idx_narrators_oauth_owner";--> statement-breakpoint
DROP INDEX "idx_oauth_access_tokens_client";--> statement-breakpoint
DROP INDEX "idx_oauth_authorization_codes_client";--> statement-breakpoint
DROP INDEX "idx_remote_devices_oauth_owner";--> statement-breakpoint
DROP INDEX "idx_runtime_outbox_recipient";--> statement-breakpoint
DROP INDEX "idx_scheduled_tasks_enabled";--> statement-breakpoint
DROP INDEX "idx_user_plugin_themes_user";--> statement-breakpoint
ALTER TABLE "narrator_tool_calls" ADD COLUMN "output_cleared" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "narrators" ADD COLUMN "deleted_at" text;--> statement-breakpoint
CREATE INDEX "idx_file_attr_user" ON "file_attributions" USING btree ("user_id") WHERE "user_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_fc_operation_owner_user" ON "file_change_operations" USING btree ("owner_user_id");--> statement-breakpoint
CREATE INDEX "idx_fc_operation_project" ON "file_change_operations" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "idx_fc_scope_recovery_user" ON "file_change_scope_recoveries" USING btree ("recovered_by_user_id");--> statement-breakpoint
CREATE INDEX "idx_folder_git_identity_identity" ON "folder_git_identity_bindings" USING btree ("identity_id");--> statement-breakpoint
CREATE INDEX "idx_narrator_git_identity_identity" ON "narrator_git_identity_bindings" USING btree ("identity_id");--> statement-breakpoint
CREATE INDEX "idx_narrators_deleted" ON "narrators" USING btree ("deleted_at","id") WHERE "deleted_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_oauth_access_tokens_refresh_expires" ON "oauth_access_tokens" USING btree ("refresh_expires_at");--> statement-breakpoint
CREATE INDEX "idx_oauth_authorization_codes_expires" ON "oauth_authorization_codes" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "idx_projects_owner_user" ON "projects" USING btree ("owner_user_id");--> statement-breakpoint
CREATE INDEX "idx_recent_tab_archive_mark_narrator" ON "recent_tab_archive_marks" USING btree ("narrator_id");--> statement-breakpoint
CREATE INDEX "idx_revert_file_scope" ON "revert_operation_files" USING btree ("scope_id");--> statement-breakpoint
CREATE INDEX "idx_revert_operation_project" ON "revert_operations" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "idx_snapshot_applications_applied_by" ON "volume_snapshot_applications" USING btree ("applied_by");--> statement-breakpoint
CREATE INDEX "idx_volume_snapshots_created_by" ON "volume_snapshots" USING btree ("created_by");
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v1_message ON narrator_messages;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v1_message();
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v1_tool ON narrator_tool_calls;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v1_tool();
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v1_ref ON narrator_message_refs;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v1_ref();
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v1_sender ON users;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v1_sender();
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v1_narrator ON narrators;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v1_narrator();
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v2_message ON narrator_messages;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v2_message();
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v2_tool ON narrator_tool_calls;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v2_tool();
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v2_ref ON narrator_message_refs;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v2_ref();
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v2_block ON narrator_blocks;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v2_block();
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v2_tool_phase ON narrator_tool_calls;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v2_tool_phase();
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v2_sync_message ON narrator_messages;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v2_sync_message();
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v2_sync_tool ON narrator_tool_calls;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v2_sync_tool();
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v2_sender ON users;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v2_sender();
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v2_narrator ON narrators;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v2_narrator();
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v3_message ON narrator_messages;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v3_message();
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v3_tool ON narrator_tool_calls;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v3_tool();
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v3_ref ON narrator_message_refs;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v3_ref();
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v3_block ON narrator_blocks;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v3_block();
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v3_tool_phase ON narrator_tool_calls;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v3_tool_phase();
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v3_sync_message ON narrator_messages;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v3_sync_message();
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v3_sync_tool ON narrator_tool_calls;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v3_sync_tool();
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v3_sender ON users;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v3_sender();
--> statement-breakpoint
DROP TRIGGER IF EXISTS model_history_v3_narrator ON narrators;
--> statement-breakpoint
DROP FUNCTION IF EXISTS model_history_v3_narrator();
--> statement-breakpoint
CREATE FUNCTION model_history_v4_message() RETURNS trigger LANGUAGE plpgsql AS $model_history$
BEGIN

		IF TG_OP = 'DELETE' THEN
			UPDATE narrators SET model_history_revision = model_history_revision + 1
		WHERE (id IN (OLD.narrator_id) OR id IN
		(SELECT narrator_id FROM narrator_message_refs WHERE message_id IN (OLD.id)))
		AND deleted_at IS NULL; RETURN OLD;
		ELSIF TG_OP = 'INSERT' THEN
			NEW.body_revision := NEW.body_revision + 1;
			UPDATE narrators SET model_history_revision = model_history_revision + 1
		WHERE (id IN (NEW.narrator_id) OR id IN
		(SELECT narrator_id FROM narrator_message_refs WHERE message_id IN (NEW.id)))
		AND deleted_at IS NULL; RETURN NEW;
		ELSIF (OLD.id IS DISTINCT FROM NEW.id OR OLD.narrator_id IS DISTINCT FROM NEW.narrator_id OR OLD.sdk_message_uuid IS DISTINCT FROM NEW.sdk_message_uuid OR OLD.parent_tool_use_id IS DISTINCT FROM NEW.parent_tool_use_id OR OLD.role IS DISTINCT FROM NEW.role OR OLD.created_by IS DISTINCT FROM NEW.created_by OR OLD.origin IS DISTINCT FROM NEW.origin OR OLD.origin_label IS DISTINCT FROM NEW.origin_label OR OLD.author_narrator_id IS DISTINCT FROM NEW.author_narrator_id) OR ((OLD.content_json IS DISTINCT FROM NEW.content_json OR OLD.content_text IS DISTINCT FROM NEW.content_text) AND NEW.state_revision IS NOT DISTINCT FROM OLD.state_revision) THEN
			NEW.body_revision := OLD.body_revision + 1;
			UPDATE narrators SET model_history_revision = model_history_revision + 1
		WHERE (id IN (OLD.narrator_id, NEW.narrator_id) OR id IN
		(SELECT narrator_id FROM narrator_message_refs WHERE message_id IN (OLD.id, NEW.id)))
		AND deleted_at IS NULL;
		END IF;
		RETURN NEW;
END;
$model_history$;
--> statement-breakpoint
CREATE TRIGGER model_history_v4_message BEFORE INSERT OR UPDATE OR DELETE ON narrator_messages FOR EACH ROW EXECUTE FUNCTION model_history_v4_message();
--> statement-breakpoint
CREATE FUNCTION model_history_v4_tool() RETURNS trigger LANGUAGE plpgsql AS $model_history$
BEGIN

		IF TG_OP = 'DELETE' THEN
			UPDATE narrators SET model_history_revision = model_history_revision + 1
		WHERE (id IN (OLD.narrator_id) OR id IN
		(SELECT narrator_id FROM narrator_message_refs WHERE message_id IN (OLD.message_id)))
		AND deleted_at IS NULL; RETURN OLD;
		ELSIF TG_OP = 'INSERT' THEN
			NEW.model_revision := NEW.model_revision + 1;
			UPDATE narrators SET model_history_revision = model_history_revision + 1
		WHERE (id IN (NEW.narrator_id) OR id IN
		(SELECT narrator_id FROM narrator_message_refs WHERE message_id IN (NEW.message_id)))
		AND deleted_at IS NULL; RETURN NEW;
		ELSIF OLD.id IS DISTINCT FROM NEW.id OR OLD.message_id IS DISTINCT FROM NEW.message_id OR OLD.narrator_id IS DISTINCT FROM NEW.narrator_id OR OLD.tool_use_id IS DISTINCT FROM NEW.tool_use_id OR OLD.tool_name IS DISTINCT FROM NEW.tool_name OR OLD.input_json IS DISTINCT FROM NEW.input_json OR OLD.output_json IS DISTINCT FROM NEW.output_json OR OLD.status IS DISTINCT FROM NEW.status OR OLD.execution_attempt IS DISTINCT FROM NEW.execution_attempt OR OLD.created_at IS DISTINCT FROM NEW.created_at THEN
			NEW.model_revision := OLD.model_revision + 1;
			UPDATE narrators SET model_history_revision = model_history_revision + 1
		WHERE (id IN (OLD.narrator_id, NEW.narrator_id) OR id IN
		(SELECT narrator_id FROM narrator_message_refs WHERE message_id IN (OLD.message_id, NEW.message_id)))
		AND deleted_at IS NULL;
		END IF;
		RETURN NEW;
END;
$model_history$;
--> statement-breakpoint
CREATE TRIGGER model_history_v4_tool BEFORE INSERT OR UPDATE OR DELETE ON narrator_tool_calls FOR EACH ROW EXECUTE FUNCTION model_history_v4_tool();
--> statement-breakpoint
CREATE FUNCTION model_history_v4_ref() RETURNS trigger LANGUAGE plpgsql AS $model_history$
BEGIN

		IF TG_OP = 'DELETE' THEN
			UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id = OLD.narrator_id AND deleted_at IS NULL; RETURN OLD;
		ELSIF TG_OP = 'INSERT' THEN
			UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id = NEW.narrator_id AND deleted_at IS NULL;
		ELSIF OLD.id IS DISTINCT FROM NEW.id OR OLD.narrator_id IS DISTINCT FROM NEW.narrator_id OR OLD.message_id IS DISTINCT FROM NEW.message_id OR OLD.seq IS DISTINCT FROM NEW.seq OR OLD.is_compact IS DISTINCT FROM NEW.is_compact OR OLD.segment_compact_id IS DISTINCT FROM NEW.segment_compact_id THEN
			UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id IN (OLD.narrator_id, NEW.narrator_id) AND deleted_at IS NULL;
		END IF;
		RETURN NEW;
END;
$model_history$;
--> statement-breakpoint
CREATE TRIGGER model_history_v4_ref AFTER INSERT OR UPDATE OR DELETE ON narrator_message_refs FOR EACH ROW EXECUTE FUNCTION model_history_v4_ref();
--> statement-breakpoint
CREATE FUNCTION model_history_v4_block() RETURNS trigger LANGUAGE plpgsql AS $model_history$
BEGIN

		IF TG_OP = 'DELETE' THEN
			IF OLD.phase <> 'open' AND EXISTS (SELECT 1 FROM narrator_messages WHERE id = OLD.message_id AND body_format = 2) THEN
				UPDATE narrator_messages SET body_revision = body_revision + 1 WHERE id IN (OLD.message_id);
UPDATE narrators SET model_history_revision = model_history_revision + 1
		WHERE (id IN ((SELECT narrator_id FROM narrator_messages WHERE id = OLD.message_id)) OR id IN
		(SELECT narrator_id FROM narrator_message_refs WHERE message_id IN (OLD.message_id)))
		AND deleted_at IS NULL;
			END IF;
			RETURN OLD;
		ELSIF TG_OP = 'INSERT' THEN
			IF NEW.phase <> 'open' AND EXISTS (SELECT 1 FROM narrator_messages WHERE id = NEW.message_id AND body_format = 2) THEN
				UPDATE narrator_messages SET body_revision = body_revision + 1 WHERE id IN (NEW.message_id);
UPDATE narrators SET model_history_revision = model_history_revision + 1
		WHERE (id IN ((SELECT narrator_id FROM narrator_messages WHERE id = NEW.message_id)) OR id IN
		(SELECT narrator_id FROM narrator_message_refs WHERE message_id IN (NEW.message_id)))
		AND deleted_at IS NULL;
			END IF;
		ELSIF (OLD.payload IS DISTINCT FROM NEW.payload OR OLD.model_text IS DISTINCT FROM NEW.model_text OR OLD.provider_meta IS DISTINCT FROM NEW.provider_meta OR OLD.kind IS DISTINCT FROM NEW.kind OR OLD.subtype IS DISTINCT FROM NEW.subtype OR OLD.ordinal IS DISTINCT FROM NEW.ordinal OR OLD.phase IS DISTINCT FROM NEW.phase OR OLD.message_id IS DISTINCT FROM NEW.message_id) AND NOT (OLD.phase = 'open' AND NEW.phase = 'open') AND (EXISTS (SELECT 1 FROM narrator_messages WHERE id = OLD.message_id AND body_format = 2) OR EXISTS (SELECT 1 FROM narrator_messages WHERE id = NEW.message_id AND body_format = 2)) THEN
			UPDATE narrator_messages SET body_revision = body_revision + 1 WHERE id IN (OLD.message_id, NEW.message_id);
UPDATE narrators SET model_history_revision = model_history_revision + 1
		WHERE (id IN ((SELECT narrator_id FROM narrator_messages WHERE id = OLD.message_id), (SELECT narrator_id FROM narrator_messages WHERE id = NEW.message_id)) OR id IN
		(SELECT narrator_id FROM narrator_message_refs WHERE message_id IN (OLD.message_id, NEW.message_id)))
		AND deleted_at IS NULL;
		END IF;
		RETURN NEW;
END;
$model_history$;
--> statement-breakpoint
CREATE TRIGGER model_history_v4_block AFTER INSERT OR UPDATE OR DELETE ON narrator_blocks FOR EACH ROW EXECUTE FUNCTION model_history_v4_block();
--> statement-breakpoint
CREATE FUNCTION model_history_v4_tool_phase() RETURNS trigger LANGUAGE plpgsql AS $model_history$
DECLARE
	target_phase text;
BEGIN

		IF NEW.block_id IS NULL OR NEW.is_internal OR NEW.execution_attempt <
			(SELECT max(execution_attempt) FROM narrator_tool_calls WHERE block_id = NEW.block_id) THEN
			RETURN NEW;
		END IF;
		IF TG_OP = 'INSERT' OR NEW.status NOT IN ('success', 'fail') THEN
			target_phase := 'open';
		ELSE
			target_phase := 'done';
			BEGIN
				IF (NEW.output_json::jsonb ->> '_broken') = 'true' THEN target_phase := 'failed'; END IF;
			EXCEPTION WHEN others THEN
				NULL;
			END;
		END IF;
		UPDATE narrator_blocks SET phase = target_phase WHERE id = NEW.block_id AND phase <> target_phase;
		RETURN NEW;
END;
$model_history$;
--> statement-breakpoint
CREATE TRIGGER model_history_v4_tool_phase AFTER INSERT OR UPDATE OF status, output_json ON narrator_tool_calls FOR EACH ROW EXECUTE FUNCTION model_history_v4_tool_phase();
--> statement-breakpoint
CREATE FUNCTION model_history_v4_sync_message() RETURNS trigger LANGUAGE plpgsql AS $model_history$
BEGIN

		IF NEW.body_format = 2 THEN
			IF TG_OP = 'INSERT' THEN
				INSERT INTO narrator_block_sync_queue (message_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
			ELSIF NEW.state_revision IS NOT DISTINCT FROM OLD.state_revision THEN
				INSERT INTO narrator_block_sync_queue (message_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
			END IF;
		END IF;
		RETURN NEW;
END;
$model_history$;
--> statement-breakpoint
CREATE TRIGGER model_history_v4_sync_message AFTER INSERT OR UPDATE OF content_json, content_text, role, origin, body_format ON narrator_messages FOR EACH ROW EXECUTE FUNCTION model_history_v4_sync_message();
--> statement-breakpoint
CREATE FUNCTION model_history_v4_sync_tool() RETURNS trigger LANGUAGE plpgsql AS $model_history$
BEGIN

		IF EXISTS (SELECT 1 FROM narrator_messages WHERE id = NEW.message_id AND body_format = 2) THEN
			INSERT INTO narrator_block_sync_queue (message_id) VALUES (NEW.message_id) ON CONFLICT DO NOTHING;
		END IF;
		RETURN NEW;
END;
$model_history$;
--> statement-breakpoint
CREATE TRIGGER model_history_v4_sync_tool AFTER INSERT OR UPDATE OF input_json, output_json, status, execution_attempt ON narrator_tool_calls FOR EACH ROW EXECUTE FUNCTION model_history_v4_sync_tool();
--> statement-breakpoint
CREATE FUNCTION model_history_v4_sender() RETURNS trigger LANGUAGE plpgsql AS $model_history$
BEGIN

		IF OLD.username IS DISTINCT FROM NEW.username THEN
			UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id IN (
			 SELECT r.narrator_id FROM narrator_message_refs r JOIN narrator_messages m ON m.id = r.message_id
			 WHERE m.created_by IN (OLD.id, NEW.id));
		END IF;
		RETURN NEW;
END;
$model_history$;
--> statement-breakpoint
CREATE TRIGGER model_history_v4_sender AFTER UPDATE ON users FOR EACH ROW EXECUTE FUNCTION model_history_v4_sender();
--> statement-breakpoint
CREATE FUNCTION model_history_v4_narrator() RETURNS trigger LANGUAGE plpgsql AS $model_history$
BEGIN

		IF OLD.title IS DISTINCT FROM NEW.title OR OLD.context_summary IS DISTINCT FROM NEW.context_summary THEN
			NEW.model_history_revision := OLD.model_history_revision + 1;
			UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id <> NEW.id AND id IN (
			 SELECT r.narrator_id FROM narrator_message_refs r JOIN narrator_messages m ON m.id = r.message_id
			 WHERE m.narrator_id = NEW.id OR m.author_narrator_id = NEW.id);
		END IF;
		RETURN NEW;
END;
$model_history$;
--> statement-breakpoint
CREATE TRIGGER model_history_v4_narrator BEFORE UPDATE ON narrators FOR EACH ROW EXECUTE FUNCTION model_history_v4_narrator();
--> statement-breakpoint
INSERT INTO model_history_revision_contracts (id, installed_version) VALUES ('model-history', 'model-history-v4') ON CONFLICT (id) DO UPDATE SET installed_version = excluded.installed_version;
