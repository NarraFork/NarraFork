import { CANVAS_TOOL_NAMES_SQL } from "../../shared/gen-ui-tool-policy";
// 快照构建与导入校验子进程的协议：flag、环境变量、表清单。
//
// 与 integrity-protocol 同构：父进程按 flag 自 spawn，本进程只读源库、只写目标库，
// 仅依赖纯校验逻辑，不加载业务运行时，不打开主库写连接，也不拿实例锁。

export const DB_SNAPSHOT_WORKER_FLAG = "--narrafork-db-snapshot";
export const DB_SNAPSHOT_SOURCE_ENV = "NARRAFORK_SNAPSHOT_SOURCE";
export const DB_SNAPSHOT_OUTPUT_ENV = "NARRAFORK_SNAPSHOT_OUTPUT";
/** `requests,sessions` 的子集，或导入时的只读产物检查。 */
export const DB_SNAPSHOT_KINDS_ENV = "NARRAFORK_SNAPSHOT_KINDS";
export const VALIDATE_ARTIFACTS = "validate-artifacts";
export class InvalidArtifactArchiveError extends Error {}

/**
 * 导入会读的表（外加 settings 里的 providers）。快照只带它们。
 * 新表不会自动进来：要跨机迁移就必须加进这里，并在 `applyImport` 里 `copyTable`。
 * project_knowledge_* 只是仓库文件的搜索索引，打开浏览页时会按文件重建，不带。
 * narrator_steps 是会话正在做的步骤和目标，只在大纲系统开关打开时使用，暂不带。
 * 工作树登记及 narrator_worktree_retirements 只保护本机检出，不能带到另一台机器或重放。
 */
export const SNAPSHOT_TABLES = {
	requests: ["api_requests"],
	sessions: [
		// 顺序即建表顺序：消息指向会话，块指向消息。
		"narrators",
		// The narrator's system prompt and context-usage snapshot (one row per narrator). An
		// archive from before this table carries them in the legacy `narrators` columns instead.
		"narrator_context_blobs",
		// Explicit NULL roots are durable; peers are restored only after target-side ACL checks.
		"narrator_communication_nodes",
		"narrator_communication_peers",
		// Durable task/receipt history travels with both endpoints, not with the live inbox.
		"agent_message_tasks",
		// Only the current delivery is portable; recipients, link grants and pinned copies stay local.
		"artifacts",
		"artifact_chunks",
		"narrator_messages",
		"narrator_message_refs",
		"narrator_tool_calls",
		// Only eligible open Canvas form definitions, never answers or execution credentials.
		"narrator_questions",
		// `body_rows_only = 1` 时正文只在块行里，content_json 是空数组。
		"narrator_blocks",
		// Prefix epoch / updates / tools manifests and all their content-addressed children.
		"narrator_text_snapshots",
		// Per-user folder placement remembered between archive and unarchive.
		"recent_tab_archive_marks",
		// Personal folder-level Git identity picks. Import validates the referenced user and
		// identity in the target database, and never reassigns a pick across users.
		"folder_git_identity_bindings",
	],
} as const;

/** Apply the same eligibility test on both sides of the transfer. The snapshot
 * builder and importer join q (question), n (session), c (call) and m (message). */
export const PORTABLE_OPEN_FORM_SQL = `
	q.origin COLLATE BINARY = 'input_request' AND q.status COLLATE BINARY = 'open'
	AND q.assigned_user_id COLLATE BINARY = n.owner_user_id
	AND q.answer_message_id IS NULL AND q.submission_id IS NULL AND q.answers_json IS NULL
	AND q.decided_at IS NULL AND q.decided_by IS NULL AND q.resolution_json IS NULL
	AND q.withdraw_reason IS NULL AND q.annotations_json IS NULL
	AND n.type = 'primary' AND n.variant = 'primary' AND n.task_backend = 'spec'
	AND n.deleted_at IS NULL AND n.status <> 'archived' AND n.hidden_from_lists = 0
	AND n.scheduled_task_id IS NULL AND n.policy_source_narrator_id IS NULL
	AND octet_length(n.traits) <= 65536 AND NOT EXISTS (
		SELECT 1 FROM json_each(n.traits) WHERE value IN ('bot', 'team', 'scheduled'))
	AND (n.runtime_registration_json IS NULL OR CASE WHEN octet_length(n.runtime_registration_json) <= 65536
		AND json_valid(n.runtime_registration_json) THEN
		json_type(n.runtime_registration_json, '$.run.scheduledTaskId') IS NULL
		AND json_type(n.runtime_registration_json, '$.controller') IS NULL
		AND json_type(n.runtime_registration_json, '$.run.deliverTo') IS NULL END)
	AND m.role = 'assistant' AND c.tool_name IN ${CANVAS_TOOL_NAMES_SQL} AND c.tool_use_id = q.tool_use_id
	AND c.status = 'success' AND c.execution_identity_version = 1 AND c.execution_attempt >= 1
	AND c.execution_origin_tool_call_id IS NULL AND c.output_cleared = 0
	AND c.is_internal = 0 AND c.is_file_history_checkpoint = 0`;

/** Only the counts and a bounded diagnostic sample go over stdout. The worker writes
 * the full list of approved metadata and chunk rowids to a separate private file. */
export const MAX_ARTIFACT_ISSUES = 10;
export interface ArtifactValidation {
	checked: number;
	invalid: number;
	issues: { id: string | null; reason: string }[];
}
export interface SnapshotBuildResult {
	ok: boolean;
	error?: string;
	/** A structurally unsafe archive cannot be used for a merge, even for other tables. */
	unsafeArchive?: boolean;
	artifacts?: ArtifactValidation;
}
