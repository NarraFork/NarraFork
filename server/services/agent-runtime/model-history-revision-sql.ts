/** Pure migration input. No runtime DDL and no imports of a live database. */
/**
 * The contract the runtime trusts: v11 is v10 without title bumps. The model never reads a
 * session's title: a sender marker is written on user and sys rows only, naming a user or the
 * title stored inside an agent message, and an assistant row gets none. The history rows no
 * longer carry the title either, so a rename changes nothing a cached history holds. v10 found
 * the holders by joining every message the session ever wrote with its refs, inside the rename's
 * one-row UPDATE on the main thread.
 */
export const MODEL_HISTORY_REVISION_CONTRACT = "model-history-v11";
/**
 * Frozen: v9 whose summary bumps stop at the summary's owner. A holder's history never reads the
 * author's summary; v9 looked the holders up on each compact, inside the summary's one-row
 * UPDATE, which stalled the main thread for as long as reading a long session's rows from disk
 * took. A title change still reached the holders. The published trigger-only migration (0292, PG
 * 0109) was rendered from it.
 */
export const MODEL_HISTORY_REVISION_CONTRACT_V10 = "model-history-v10";
/**
 * Frozen: v8 without the ledger's legacy `output_json`. A tool
 * call's result lives only in its `narrator_tool_outputs` row (no row: no result), so the
 * migration that installs v9 first copies every legacy result readers still saw into a side
 * row, then drops the column. Each trigger compares the side row alone: a side-row write that
 * changes the result bumps the call and its holders, settles the tool block's phase and queues
 * the block sync. The published drop migration (0285, PG 0102) was rendered from it.
 */
export const MODEL_HISTORY_REVISION_CONTRACT_V9 = "model-history-v9";
/**
 * Frozen: v7 reading a tool call's result where it now lives.
 * A result moves to `narrator_tool_outputs` (tool-call-output.ts), and readers see the side
 * row's value, or the ledger's legacy `output_json` where there is no side row. Each trigger
 * compares what a reader sees, as v5 does for the summary: a side-row write that changes the
 * result bumps the call and its holders, settles the tool block's phase and queues the block
 * sync, and a legacy write under a side row (or moving a value between the two) bumps nothing.
 * The published trigger-only migration (0284, PG 0101) was rendered from it.
 */
export const MODEL_HISTORY_REVISION_CONTRACT_V8 = "model-history-v8";
/**
 * Frozen: v6 without the legacy seed. The revision lives only in the narrow `narrator_runtime`
 * row, so the migration that installs v7 first copies every legacy
 * `narrators.model_history_revision` a reader still saw into it, then drops that column. A
 * narrator with no runtime row reads 0, and its first bump creates the row at 1. Which writes
 * bump, and for whom, is v5's. The published counter-retirement migration (0282, PG 0099) was
 * rendered from it.
 */
export const MODEL_HISTORY_REVISION_CONTRACT_V7 = "model-history-v7";
/**
 * Frozen: v5 with the revision written where it now lives. Every bump goes to the narrow
 * `narrator_runtime` row (created on the first bump, seeded from the legacy
 * `narrators.model_history_revision`), so a streamed block or tool result no longer rewrites
 * the wide session row. Readers take the side row's value, else the legacy one, and the seed
 * keeps that sequence monotonic. The published runtime migration (0279, PG 0096) was rendered
 * from it.
 */
export const MODEL_HISTORY_REVISION_CONTRACT_V6 = "model-history-v6";
/**
 * Frozen: v4 with the compact summary read where it now lives.
 * `context_summary` moved to `narrator_context_blobs` (narrator-context-blobs.ts), and readers
 * see the side row's value, or the legacy `narrators.context_summary` where that is NULL. Each
 * trigger compares what a reader sees before and after, so a summary change on either table
 * bumps as a narrator change did, and moving a value between them (backfill, first write)
 * changes nothing a reader sees and bumps nothing. The published summary migration (0278, PG
 * 0095) was rendered from it.
 */
export const MODEL_HISTORY_REVISION_CONTRACT_V5 = "model-history-v5";
/**
 * Frozen: v3 (a state-only write moves `state_revision` and changes an envelope's body columns
 * without a bump, docs/BLOCK_STORAGE-DESIGN.md §5.4) whose holder bumps skip tombstoned sessions
 * (`narrators.deleted_at`), so the purge of a deleted session (narrator-purge.ts) does not
 * rewrite the dying row once per deleted child. The published tombstone migration (0275, PG
 * 0092) was rendered from it.
 */
export const MODEL_HISTORY_REVISION_CONTRACT_V4 = "model-history-v4";
/** Frozen: the published state-write migration (0216, PG 0032) was rendered from it. */
export const MODEL_HISTORY_REVISION_CONTRACT_V3 = "model-history-v3";
/** Frozen: the published block-storage migration (0213, PG 0029) was rendered from it. */
export const MODEL_HISTORY_REVISION_CONTRACT_V2 = "model-history-v2";
/** Frozen: the published v1 migration (0196) and its install proof are rendered from it. */
export const MODEL_HISTORY_REVISION_CONTRACT_V1 = "model-history-v1";

const messageColumns = [
	"id",
	"narrator_id",
	"sdk_message_uuid",
	"parent_tool_use_id",
	"role",
	"content_json",
	"content_text",
	"created_by",
	"origin",
	"origin_label",
];
const toolColumns = [
	"id",
	"message_id",
	"narrator_id",
	"tool_use_id",
	"tool_name",
	"input_json",
	"output_json",
	"status",
	"execution_attempt",
	"created_at",
];
/** v8: the ledger columns that count by themselves; `output_json` counts only under no side row. v9: all of them. */
const toolColumnsV8 = toolColumns.filter((column) => column !== "output_json");
const refColumns = ["id", "narrator_id", "message_id", "seq", "is_compact", "segment_compact_id"];
/** v8: no side row holds this call's result, so its legacy column is what readers see. */
function sideToolOutputMissing(toolCallId: string): string {
	return `NOT EXISTS (SELECT 1 FROM narrator_tool_outputs WHERE tool_call_id = ${toolCallId})`;
}

function sqliteChanged(columns: string[]): string {
	return columns.map((column) => `OLD.${column} IS NOT NEW.${column}`).join(" OR ");
}
function pgChanged(columns: string[]): string {
	return columns.map((column) => `OLD.${column} IS DISTINCT FROM NEW.${column}`).join(" OR ");
}
function holderUpdate(messageIds: string[], narratorIds: string[]): string {
	return `UPDATE narrators SET model_history_revision = model_history_revision + 1
		WHERE id IN (${narratorIds.join(", ")}) OR id IN
		(SELECT narrator_id FROM narrator_message_refs WHERE message_id IN (${messageIds.join(", ")}));`;
}
/** v4: the same bump, skipping tombstoned holders (a session being purged). */
function liveHolderUpdate(messageIds: string[], narratorIds: string[]): string {
	return `UPDATE narrators SET model_history_revision = model_history_revision + 1
		WHERE (id IN (${narratorIds.join(", ")}) OR id IN
		(SELECT narrator_id FROM narrator_message_refs WHERE message_id IN (${messageIds.join(", ")})))
		AND deleted_at IS NULL;`;
}

/**
 * The v1 contract, frozen byte for byte: the published v1 migration was rendered from it,
 * and the migrator proves an installed v1 database against this exact text.
 */
export function renderModelHistoryRevisionSqlV1(dialect: "sqlite" | "postgres"): string {
	if (dialect === "sqlite") {
		const statements: string[] = [];
		const trigger = (name: string, event: string, table: string, body: string, condition = "") => {
			statements.push(
				`CREATE TRIGGER ${name} ${event} ON ${table}${condition ? ` WHEN ${condition}` : ""} BEGIN\n${body}\nEND;`,
			);
		};
		for (const event of ["INSERT", "UPDATE", "DELETE"] as const) {
			const row = event === "DELETE" ? "OLD" : "NEW";
			const both = event === "UPDATE";
			const messageIds = both ? ["OLD.id", "NEW.id"] : [`${row}.id`];
			const owners = both ? ["OLD.narrator_id", "NEW.narrator_id"] : [`${row}.narrator_id`];
			trigger(
				`model_history_v1_message_${event.toLowerCase()}`,
				`${event === "DELETE" ? "BEFORE" : "AFTER"} ${event}`,
				"narrator_messages",
				(event === "DELETE"
					? ""
					: `UPDATE narrator_messages SET body_revision = ${event === "INSERT" ? "NEW.body_revision" : "OLD.body_revision"} + 1 WHERE id = NEW.id;\n`) +
					holderUpdate(messageIds, owners),
				both ? sqliteChanged(messageColumns) : "",
			);
			trigger(
				`model_history_v1_tool_${event.toLowerCase()}`,
				`${event === "DELETE" ? "BEFORE" : "AFTER"} ${event}`,
				"narrator_tool_calls",
				(event === "DELETE"
					? ""
					: `UPDATE narrator_tool_calls SET model_revision = ${event === "INSERT" ? "NEW.model_revision" : "OLD.model_revision"} + 1 WHERE id = NEW.id;\n`) +
					holderUpdate(both ? ["OLD.message_id", "NEW.message_id"] : [`${row}.message_id`], owners),
				both ? sqliteChanged(toolColumns) : "",
			);
			trigger(
				`model_history_v1_ref_${event.toLowerCase()}`,
				`AFTER ${event}`,
				"narrator_message_refs",
				`UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id IN (${owners.join(", ")});`,
				both ? sqliteChanged(refColumns) : "",
			);
		}
		trigger(
			"model_history_v1_sender",
			"AFTER UPDATE",
			"users",
			`UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id IN (
			 SELECT r.narrator_id FROM narrator_message_refs r JOIN narrator_messages m ON m.id = r.message_id
			 WHERE m.created_by IN (OLD.id, NEW.id));`,
			sqliteChanged(["username"]),
		);
		trigger(
			"model_history_v1_narrator",
			"AFTER UPDATE",
			"narrators",
			`UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id = NEW.id OR id IN (
			 SELECT r.narrator_id FROM narrator_message_refs r JOIN narrator_messages m ON m.id = r.message_id
			 WHERE m.narrator_id = NEW.id);`,
			sqliteChanged(["title", "context_summary"]),
		);
		statements.push(
			`INSERT INTO model_history_revision_contracts (id, installed_version) VALUES ('model-history', '${MODEL_HISTORY_REVISION_CONTRACT_V1}');`,
		);
		return statements.join("\n--> statement-breakpoint\n");
	}
	const statements: string[] = [];
	const functionAndTrigger = (name: string, table: string, body: string, event: string) => {
		statements.push(
			`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $model_history$\nBEGIN\n${body}\nEND;\n$model_history$;`,
		);
		statements.push(
			`CREATE TRIGGER ${name} ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION ${name}();`,
		);
	};
	functionAndTrigger(
		"model_history_v1_message",
		"narrator_messages",
		`
		IF TG_OP = 'DELETE' THEN
			${holderUpdate(["OLD.id"], ["OLD.narrator_id"])} RETURN OLD;
		ELSIF TG_OP = 'INSERT' THEN
			NEW.body_revision := NEW.body_revision + 1;
			${holderUpdate(["NEW.id"], ["NEW.narrator_id"])} RETURN NEW;
		ELSIF ${pgChanged(messageColumns)} THEN
			NEW.body_revision := OLD.body_revision + 1;
			${holderUpdate(["OLD.id", "NEW.id"], ["OLD.narrator_id", "NEW.narrator_id"])}
		END IF;
		RETURN NEW;`,
		"BEFORE INSERT OR UPDATE OR DELETE",
	);
	functionAndTrigger(
		"model_history_v1_tool",
		"narrator_tool_calls",
		`
		IF TG_OP = 'DELETE' THEN
			${holderUpdate(["OLD.message_id"], ["OLD.narrator_id"])} RETURN OLD;
		ELSIF TG_OP = 'INSERT' THEN
			NEW.model_revision := NEW.model_revision + 1;
			${holderUpdate(["NEW.message_id"], ["NEW.narrator_id"])} RETURN NEW;
		ELSIF ${pgChanged(toolColumns)} THEN
			NEW.model_revision := OLD.model_revision + 1;
			${holderUpdate(["OLD.message_id", "NEW.message_id"], ["OLD.narrator_id", "NEW.narrator_id"])}
		END IF;
		RETURN NEW;`,
		"BEFORE INSERT OR UPDATE OR DELETE",
	);
	functionAndTrigger(
		"model_history_v1_ref",
		"narrator_message_refs",
		`
		IF TG_OP = 'DELETE' THEN
			UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id = OLD.narrator_id; RETURN OLD;
		ELSIF TG_OP = 'INSERT' THEN
			UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id = NEW.narrator_id;
		ELSIF ${pgChanged(refColumns)} THEN
			UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id IN (OLD.narrator_id, NEW.narrator_id);
		END IF;
		RETURN NEW;`,
		"AFTER INSERT OR UPDATE OR DELETE",
	);
	functionAndTrigger(
		"model_history_v1_sender",
		"users",
		`
		IF ${pgChanged(["username"])} THEN
			UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id IN (
			 SELECT r.narrator_id FROM narrator_message_refs r JOIN narrator_messages m ON m.id = r.message_id
			 WHERE m.created_by IN (OLD.id, NEW.id));
		END IF;
		RETURN NEW;`,
		"AFTER UPDATE",
	);
	// BEFORE UPDATE avoids updating this same narrator row from its AFTER trigger in PG.
	functionAndTrigger(
		"model_history_v1_narrator",
		"narrators",
		`
		IF ${pgChanged(["title", "context_summary"])} THEN
			NEW.model_history_revision := OLD.model_history_revision + 1;
			UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id <> NEW.id AND id IN (
			 SELECT r.narrator_id FROM narrator_message_refs r JOIN narrator_messages m ON m.id = r.message_id
			 WHERE m.narrator_id = NEW.id);
		END IF;
		RETURN NEW;`,
		"BEFORE UPDATE",
	);
	statements.push(
		`INSERT INTO model_history_revision_contracts (id, installed_version) VALUES ('model-history', '${MODEL_HISTORY_REVISION_CONTRACT_V1}');`,
	);
	return statements.join("\n--> statement-breakpoint\n");
}

// === v2: block storage (docs/BLOCK_STORAGE-DESIGN.md §4.5) ===

/** Envelope columns whose change alters the model's view of every format. */
const messageIdentityColumnsV2 = [
	"id",
	"narrator_id",
	"sdk_message_uuid",
	"parent_tool_use_id",
	"role",
	"created_by",
	"origin",
	"origin_label",
	"author_narrator_id",
];
/**
 * Envelope body columns. Counted for every format in v2: readers still read `content_json`
 * during P1. The `body_format = 1` gate moves to the contract that switches readers to blocks (P2).
 */
const messageBodyColumnsV2 = ["content_json", "content_text"];
/** Block columns the model reads; `state` and `revision` are not among them. */
const blockColumnsV2 = [
	"payload",
	"model_text",
	"provider_meta",
	"kind",
	"subtype",
	"ordinal",
	"phase",
	"message_id",
];
/** Stored envelope / ledger columns whose change leaves a block-format envelope to re-sync. */
const syncMessageColumns = ["content_json", "content_text", "role", "origin", "body_format"];
const syncToolColumns = ["input_json", "output_json", "status", "execution_attempt"];
/** v9: the ledger has no result column; its side row queues the sync itself. */
const syncToolColumnsV9 = syncToolColumns.filter((column) => column !== "output_json");
/** v8: every synced ledger column but the result kept its value. */
function syncToolUnchangedV8(old: string, row: string, same: string): string {
	return syncToolColumns
		.filter((column) => column !== "output_json")
		.map((column) => `${old}.${column} ${same} ${row}.${column}`)
		.join(" AND ");
}
const V1_SQLITE_TRIGGERS = [
	...["message", "tool", "ref"].flatMap((kind) =>
		["insert", "update", "delete"].map((event) => `model_history_v1_${kind}_${event}`),
	),
	"model_history_v1_sender",
	"model_history_v1_narrator",
];
const V1_PG_TRIGGERS = [
	["model_history_v1_message", "narrator_messages"],
	["model_history_v1_tool", "narrator_tool_calls"],
	["model_history_v1_ref", "narrator_message_refs"],
	["model_history_v1_sender", "users"],
	["model_history_v1_narrator", "narrators"],
] as const;

/** A block's envelope is native, so the block (not `content_json`) is what the model reads. */
/** v5: the summary on the narrator's side row; NULL (no row, or none there) means the legacy one. */
function sideSummary(narratorId: string): string {
	return `(SELECT context_summary FROM narrator_context_blobs WHERE narrator_id = ${narratorId})`;
}
function legacySummary(narratorId: string): string {
	return `(SELECT context_summary FROM narrators WHERE id = ${narratorId})`;
}
/** v5: what a reader sees for a side-row summary value. */
function visibleSummary(side: string, narratorId: string): string {
	return `COALESCE(${side}, ${legacySummary(narratorId)})`;
}
/**
 * v5: a narrator change's bump, fired from the summary's side row; tombstones skipped. v10: the
 * summary's owner alone, a primary-key write however long its session is.
 */
function summaryHolderUpdate(narratorId: string, version: number): string {
	if (version >= 10)
		return `UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id = ${narratorId} AND deleted_at IS NULL;`;
	return `UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE (id = ${narratorId} OR id IN (
			 SELECT r.narrator_id FROM narrator_message_refs r JOIN narrator_messages m ON m.id = r.message_id
			 WHERE m.narrator_id = ${narratorId} OR m.author_narrator_id = ${narratorId})) AND deleted_at IS NULL;`;
}
const LEGACY_BUMP =
	/^UPDATE narrators SET model_history_revision = model_history_revision \+ 1(\s+)WHERE ([^;]*);$/;
/**
 * v6: the same bump, for the same narrators, written to their `narrator_runtime` row. A missing
 * row starts from the legacy column, so the revision a reader sees only ever grows. v7: the
 * legacy column is gone (its values were copied first), so a missing row starts from 0.
 *
 * PostgreSQL still takes the narrators rows' update lock first, as the v5 UPDATE did, without
 * writing a new row version. So a runtime row is only ever locked under its narrator's lock (no
 * narrators/runtime lock cycle), and a writer that locks the narrator row (the identity claim)
 * waits out every in-flight bump before it reads the revision in a fresh statement.
 */
function runtimeBump(dialect: "sqlite" | "postgres", update: string, version: number): string {
	const match = LEGACY_BUMP.exec(update);
	if (!match) throw new Error("Not a model-history revision bump");
	const lock = dialect === "postgres" ? " FOR NO KEY UPDATE" : "";
	// v7: no legacy seed is left, and a missing row reads 0.
	const seed = version >= 7 ? "1" : "model_history_revision + 1";
	return `INSERT INTO narrator_runtime (narrator_id, model_history_revision)
		SELECT id, ${seed} FROM narrators${match[1]}WHERE ${match[2]}${lock}
		ON CONFLICT (narrator_id) DO UPDATE SET model_history_revision = narrator_runtime.model_history_revision + 1;`;
}
/**
 * v10: the narrator trigger also fires for a legacy summary change, which concerns its owner
 * alone (v11: for nothing else, so it looks no holder up). A condition on the trigger's own row, so SQLite tests it before it opens the join.
 */
function titleHolders(changed: string, version: number): string {
	return version >= 10
		? `(${changed}) AND (m.narrator_id = NEW.id OR m.author_narrator_id = NEW.id)`
		: "m.narrator_id = NEW.id OR m.author_narrator_id = NEW.id";
}
/** v8: a call's result as readers see it, the side row's when there is one. */
function visibleToolOutput(toolCallId: string, legacyOutput: string): string {
	return `COALESCE((SELECT output_json FROM narrator_tool_outputs WHERE tool_call_id = ${toolCallId}), ${legacyOutput})`;
}
/** v8: what a reader sees for a side-row result value (no side value: the legacy one). */
function visibleSideOutput(side: string, toolCallId: string): string {
	return `COALESCE(${side}, ${legacyToolOutput(toolCallId)})`;
}
/** v9: a call's result, which lives only in its side row. */
function sideToolOutput(toolCallId: string): string {
	return `(SELECT output_json FROM narrator_tool_outputs WHERE tool_call_id = ${toolCallId})`;
}
function legacyToolOutput(toolCallId: string): string {
	return `(SELECT output_json FROM narrator_tool_calls WHERE id = ${toolCallId})`;
}
/** The settled phase of a tool block from its call's status and visible result (SQLite). */
function sqliteSettledPhase(status: string, output: string): string {
	return `CASE WHEN ${status} IN ('success', 'fail') AND (CASE WHEN json_valid(${output}) THEN json_extract(${output}, '$._broken') END) = 1 THEN 'failed' WHEN ${status} IN ('success', 'fail') THEN 'done' ELSE 'open' END`;
}
function nativeEnvelope(messageId: string): string {
	return `EXISTS (SELECT 1 FROM narrator_messages WHERE id = ${messageId} AND body_format = 2)`;
}
function envelopeOwner(messageId: string): string {
	return `(SELECT narrator_id FROM narrator_messages WHERE id = ${messageId})`;
}

/**
 * The block-storage contracts. Self-contained: each drops whatever an older contract left
 * (absent on a fresh database) and upserts the contract row, so the same text installs and
 * reinstalls.
 *
 * Block rows bump their envelope only while it is native (`body_format = 2`) and only when
 * the model's view changes: an `open` block (streaming) is invisible, `state` never counts.
 * The envelope's body columns still count for every format (a missed block sync must never
 * leave a cached history stale; a double bump is only a counter), and flipping the format
 * alone (materialize, backfill) changes no projected byte and bumps nothing.
 *
 * v3 differs in one thing: a write that moves `state_revision` is a state-only write
 * (patchState), which keeps the block rows in sync itself and changes only reader-only
 * fields of `content_json`. Its body-column change neither bumps nor queues a sync.
 */
/**
 * The SQLite trigger names of every contract older than `version` (v1 to v`version - 1`), in the
 * order a block-contract install drops them.
 */
export function supersededModelHistorySqliteTriggers(
	version: 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11,
): string[] {
	return [
		...V1_SQLITE_TRIGGERS,
		...(version >= 3 ? MODEL_HISTORY_V2_SQLITE_TRIGGERS : []),
		...(version >= 4 ? MODEL_HISTORY_V3_SQLITE_TRIGGERS : []),
		...(version >= 5 ? MODEL_HISTORY_V4_SQLITE_TRIGGERS : []),
		...(version >= 6 ? MODEL_HISTORY_V5_SQLITE_TRIGGERS : []),
		...(version >= 7 ? MODEL_HISTORY_V6_SQLITE_TRIGGERS : []),
		...(version >= 8 ? MODEL_HISTORY_V7_SQLITE_TRIGGERS : []),
		...(version >= 9 ? MODEL_HISTORY_V8_SQLITE_TRIGGERS : []),
		...(version >= 10 ? MODEL_HISTORY_V9_SQLITE_TRIGGERS : []),
		...(version >= 11 ? MODEL_HISTORY_V10_SQLITE_TRIGGERS : []),
	];
}

function renderBlockContract(
	dialect: "sqlite" | "postgres",
	version: 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11,
): string {
	const installed =
		version === 2
			? MODEL_HISTORY_REVISION_CONTRACT_V2
			: version === 3
				? MODEL_HISTORY_REVISION_CONTRACT_V3
				: version === 4
					? MODEL_HISTORY_REVISION_CONTRACT_V4
					: version === 5
						? MODEL_HISTORY_REVISION_CONTRACT_V5
						: version === 6
							? MODEL_HISTORY_REVISION_CONTRACT_V6
							: version === 7
								? MODEL_HISTORY_REVISION_CONTRACT_V7
								: version === 8
									? MODEL_HISTORY_REVISION_CONTRACT_V8
									: version === 9
										? MODEL_HISTORY_REVISION_CONTRACT_V9
										: version === 10
											? MODEL_HISTORY_REVISION_CONTRACT_V10
											: MODEL_HISTORY_REVISION_CONTRACT;
	const contract = `INSERT INTO model_history_revision_contracts (id, installed_version) VALUES ('model-history', '${installed}') ON CONFLICT (id) DO UPDATE SET installed_version = excluded.installed_version;`;
	const name = (suffix: string) => `model_history_v${version}_${suffix}`;
	// v2 to v10 stay byte for byte as published; v4 on skips tombstoned holders, v6 writes the
	// revision to the narrow runtime row, v7 without the legacy seed, v8 reads a call's result
	// from its side row first, v9 only from there, v10 bumps no holder for a summary, v11 nobody
	// for a title.
	const bump = (update: string) => (version >= 6 ? runtimeBump(dialect, update, version) : update);
	const holders = (messageIds: string[], narratorIds: string[]) =>
		bump((version >= 4 ? liveHolderUpdate : holderUpdate)(messageIds, narratorIds));
	const live = version >= 4 ? " AND deleted_at IS NULL" : "";
	const blockBump = (messageIds: string[]) =>
		`UPDATE narrator_messages SET body_revision = body_revision + 1 WHERE id IN (${messageIds.join(", ")});\n${holders(messageIds, messageIds.map(envelopeOwner))}`;
	if (dialect === "sqlite") {
		const statements = supersededModelHistorySqliteTriggers(version).map(
			(trigger) => `DROP TRIGGER IF EXISTS ${trigger};`,
		);
		const trigger = (name: string, event: string, table: string, body: string, condition = "") => {
			statements.push(
				`CREATE TRIGGER ${name} ${event} ON ${table}${condition ? ` WHEN ${condition}` : ""} BEGIN\n${body}\nEND;`,
			);
		};
		for (const event of ["INSERT", "UPDATE", "DELETE"] as const) {
			const row = event === "DELETE" ? "OLD" : "NEW";
			const both = event === "UPDATE";
			const messageIds = both ? ["OLD.id", "NEW.id"] : [`${row}.id`];
			const owners = both ? ["OLD.narrator_id", "NEW.narrator_id"] : [`${row}.narrator_id`];
			trigger(
				name(`message_${event.toLowerCase()}`),
				`${event === "DELETE" ? "BEFORE" : "AFTER"} ${event}`,
				"narrator_messages",
				(event === "DELETE"
					? ""
					: `UPDATE narrator_messages SET body_revision = ${event === "INSERT" ? "NEW.body_revision" : "OLD.body_revision"} + 1 WHERE id = NEW.id;\n`) +
					holders(messageIds, owners),
				both
					? version === 2
						? sqliteChanged([...messageIdentityColumnsV2, ...messageBodyColumnsV2])
						: `(${sqliteChanged(messageIdentityColumnsV2)}) OR ((${sqliteChanged(messageBodyColumnsV2)}) AND NEW.state_revision = OLD.state_revision)`
					: "",
			);
			trigger(
				name(`tool_${event.toLowerCase()}`),
				`${event === "DELETE" ? "BEFORE" : "AFTER"} ${event}`,
				"narrator_tool_calls",
				(event === "DELETE"
					? ""
					: `UPDATE narrator_tool_calls SET model_revision = ${event === "INSERT" ? "NEW.model_revision" : "OLD.model_revision"} + 1 WHERE id = NEW.id;\n`) +
					holders(both ? ["OLD.message_id", "NEW.message_id"] : [`${row}.message_id`], owners),
				both
					? version >= 9
						? sqliteChanged(toolColumnsV8)
						: version === 8
							? `(${sqliteChanged(toolColumnsV8)}) OR (OLD.output_json IS NOT NEW.output_json AND ${sideToolOutputMissing("NEW.id")})`
							: sqliteChanged(toolColumns)
					: "",
			);
			trigger(
				name(`ref_${event.toLowerCase()}`),
				`AFTER ${event}`,
				"narrator_message_refs",
				bump(
					`UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id IN (${owners.join(", ")})${live};`,
				),
				both ? sqliteChanged(refColumns) : "",
			);
			trigger(
				name(`block_${event.toLowerCase()}`),
				`${event === "DELETE" ? "BEFORE" : "AFTER"} ${event === "UPDATE" ? `UPDATE OF ${blockColumnsV2.join(", ")}` : event}`,
				"narrator_blocks",
				blockBump(both ? ["OLD.message_id", "NEW.message_id"] : [`${row}.message_id`]),
				both
					? `(${sqliteChanged(blockColumnsV2)}) AND NOT (OLD.phase = 'open' AND NEW.phase = 'open') AND (${nativeEnvelope("OLD.message_id")} OR ${nativeEnvelope("NEW.message_id")})`
					: `${row}.phase <> 'open' AND ${nativeEnvelope(`${row}.message_id`)}`,
			);
		}
		// A tool block's phase follows its newest ledger attempt: ledger status is written by
		// many modules (cleanup, recovery, permission), never all through the store.
		const newestAttempt = `NEW.block_id IS NOT NULL AND NEW.is_internal = 0 AND NEW.execution_attempt >= (SELECT max(execution_attempt) FROM narrator_tool_calls WHERE block_id = NEW.block_id)`;
		const settledPhase =
			version >= 9
				? sqliteSettledPhase("NEW.status", sideToolOutput("NEW.id"))
				: version === 8
					? sqliteSettledPhase("NEW.status", visibleToolOutput("NEW.id", "NEW.output_json"))
					: `CASE WHEN NEW.status IN ('success', 'fail') AND (CASE WHEN json_valid(NEW.output_json) THEN json_extract(NEW.output_json, '$._broken') END) = 1 THEN 'failed' WHEN NEW.status IN ('success', 'fail') THEN 'done' ELSE 'open' END`;
		trigger(
			name("tool_phase_insert"),
			"AFTER INSERT",
			"narrator_tool_calls",
			"UPDATE narrator_blocks SET phase = 'open' WHERE id = NEW.block_id AND phase <> 'open';",
			newestAttempt,
		);
		trigger(
			name("tool_phase_update"),
			version >= 9 ? "AFTER UPDATE OF status" : "AFTER UPDATE OF status, output_json",
			"narrator_tool_calls",
			`UPDATE narrator_blocks SET phase = ${settledPhase} WHERE id = NEW.block_id AND phase <> ${settledPhase};`,
			newestAttempt,
		);
		// Block-format envelopes whose stored body or ledger changed are queued for the block
		// sync (narrator-block-sync.ts). Not revision bumps: they only enqueue.
		const enqueue = (messageId: string) =>
			`INSERT OR IGNORE INTO narrator_block_sync_queue (message_id) VALUES (${messageId});`;
		trigger(
			name("sync_message_insert"),
			"AFTER INSERT",
			"narrator_messages",
			enqueue("NEW.id"),
			"NEW.body_format = 2",
		);
		trigger(
			name("sync_message_update"),
			`AFTER UPDATE OF ${syncMessageColumns.join(", ")}`,
			"narrator_messages",
			enqueue("NEW.id"),
			// A state-only write keeps the rows in sync itself (patchState).
			version === 2
				? "NEW.body_format = 2"
				: "NEW.body_format = 2 AND NEW.state_revision = OLD.state_revision",
		);
		trigger(
			name("sync_tool_insert"),
			"AFTER INSERT",
			"narrator_tool_calls",
			enqueue("NEW.message_id"),
			"(SELECT body_format FROM narrator_messages WHERE id = NEW.message_id) = 2",
		);
		trigger(
			name("sync_tool_update"),
			`AFTER UPDATE OF ${(version >= 9 ? syncToolColumnsV9 : syncToolColumns).join(", ")}`,
			"narrator_tool_calls",
			enqueue("NEW.message_id"),
			version === 8
				? // Under a side row the legacy result is invisible: moving it queues nothing.
					`(SELECT body_format FROM narrator_messages WHERE id = NEW.message_id) = 2 AND NOT (${syncToolUnchangedV8("OLD", "NEW", "IS")} AND NOT ${sideToolOutputMissing("NEW.id")})`
				: "(SELECT body_format FROM narrator_messages WHERE id = NEW.message_id) = 2",
		);
		trigger(
			name("sender"),
			"AFTER UPDATE",
			"users",
			bump(`UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id IN (
			 SELECT r.narrator_id FROM narrator_message_refs r JOIN narrator_messages m ON m.id = r.message_id
			 WHERE m.created_by IN (OLD.id, NEW.id));`),
			sqliteChanged(["username"]),
		);
		if (version >= 11) {
			// The legacy summary is all that is left here; the owner alone reads it.
			trigger(
				name("narrator"),
				"AFTER UPDATE OF context_summary",
				"narrators",
				bump(
					"UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id = NEW.id;",
				),
				`(${sqliteChanged(["context_summary"])}) AND ${sideSummary("NEW.id")} IS NULL`,
			);
		} else {
			trigger(
				name("narrator"),
				"AFTER UPDATE",
				"narrators",
				// A sender label names the author, which a copy keeps while its owner is the holder.
				bump(`UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id = NEW.id OR id IN (
			 SELECT r.narrator_id FROM narrator_message_refs r JOIN narrator_messages m ON m.id = r.message_id
			 WHERE ${titleHolders(sqliteChanged(["title"]), version)});`),
				version >= 5
					? `(${sqliteChanged(["title"])}) OR ((${sqliteChanged(["context_summary"])}) AND ${sideSummary("NEW.id")} IS NULL)`
					: sqliteChanged(["title", "context_summary"]),
			);
		}
		if (version >= 5) {
			// The summary on its side row: a change readers see bumps as a narrator change does.
			for (const event of ["INSERT", "UPDATE", "DELETE"] as const) {
				const row = event === "DELETE" ? "OLD" : "NEW";
				trigger(
					name(`summary_${event.toLowerCase()}`),
					`AFTER ${event === "UPDATE" ? "UPDATE OF context_summary" : event}`,
					"narrator_context_blobs",
					bump(summaryHolderUpdate(`${row}.narrator_id`, version)),
					event === "UPDATE"
						? `${visibleSummary("OLD.context_summary", "OLD.narrator_id")} IS NOT ${visibleSummary("NEW.context_summary", "NEW.narrator_id")}`
						: `${visibleSummary(`${row}.context_summary`, `${row}.narrator_id`)} IS NOT ${legacySummary(`${row}.narrator_id`)}`,
				);
			}
		}
		if (version >= 8) {
			// A call's result on its side row: a change readers see is a ledger change. The ledger
			// row is read back (its newest values; nothing on a cascade delete, which the ledger's
			// own delete trigger already bumped).
			for (const event of ["INSERT", "UPDATE", "DELETE"] as const) {
				const row = event === "DELETE" ? "OLD" : "NEW";
				const id = `${row}.tool_call_id`;
				const call = (column: string) =>
					`(SELECT ${column} FROM narrator_tool_calls WHERE id = ${id})`;
				const newest = `SELECT t.block_id FROM narrator_tool_calls t WHERE t.id = ${id} AND t.block_id IS NOT NULL AND t.is_internal = 0 AND t.execution_attempt >= (SELECT max(execution_attempt) FROM narrator_tool_calls WHERE block_id = t.block_id)`;
				const phase = sqliteSettledPhase(
					call("status"),
					version >= 9 ? sideToolOutput(id) : visibleToolOutput(id, call("output_json")),
				);
				trigger(
					name(`tool_output_${event.toLowerCase()}`),
					`AFTER ${event === "UPDATE" ? "UPDATE OF output_json" : event}`,
					"narrator_tool_outputs",
					[
						`UPDATE narrator_tool_calls SET model_revision = model_revision + 1 WHERE id = ${id};`,
						holders([call("message_id")], [call("narrator_id")]),
						`UPDATE narrator_blocks SET phase = ${phase} WHERE id = (${newest}) AND phase <> ${phase};`,
						// No OR IGNORE: an outer upsert's conflict policy overrides a trigger's own.
						`INSERT INTO narrator_block_sync_queue (message_id) SELECT t.message_id FROM narrator_tool_calls t WHERE t.id = ${id} AND (SELECT body_format FROM narrator_messages WHERE id = t.message_id) = 2 AND NOT EXISTS (SELECT 1 FROM narrator_block_sync_queue q WHERE q.message_id = t.message_id);`,
					].join("\n"),
					version >= 9
						? event === "UPDATE"
							? "OLD.output_json IS NOT NEW.output_json"
							: `${row}.output_json IS NOT NULL`
						: event === "UPDATE"
							? `${visibleSideOutput("OLD.output_json", "OLD.tool_call_id")} IS NOT ${visibleSideOutput("NEW.output_json", "NEW.tool_call_id")}`
							: `${visibleSideOutput(`${row}.output_json`, id)} IS NOT ${legacyToolOutput(id)}`,
				);
			}
		}
		statements.push(contract);
		return statements.join("\n--> statement-breakpoint\n");
	}
	const statements = [
		...V1_PG_TRIGGERS,
		...(version >= 3 ? MODEL_HISTORY_V2_PG_TRIGGERS : []),
		...(version >= 4 ? MODEL_HISTORY_V3_PG_TRIGGERS : []),
		...(version >= 5 ? MODEL_HISTORY_V4_PG_TRIGGERS : []),
		...(version >= 6 ? MODEL_HISTORY_V5_PG_TRIGGERS : []),
		...(version >= 7 ? MODEL_HISTORY_V6_PG_TRIGGERS : []),
		...(version >= 8 ? MODEL_HISTORY_V7_PG_TRIGGERS : []),
		...(version >= 9 ? MODEL_HISTORY_V8_PG_TRIGGERS : []),
		...(version >= 10 ? MODEL_HISTORY_V9_PG_TRIGGERS : []),
		...(version >= 11 ? MODEL_HISTORY_V10_PG_TRIGGERS : []),
	].flatMap(([trigger, table]) => [
		`DROP TRIGGER IF EXISTS ${trigger} ON ${table};`,
		`DROP FUNCTION IF EXISTS ${trigger}();`,
	]);
	const functionAndTrigger = (
		name: string,
		table: string,
		body: string,
		event: string,
		declare = "",
	) => {
		statements.push(
			`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $model_history$\n${declare ? `DECLARE\n\t${declare}\n` : ""}BEGIN\n${body}\nEND;\n$model_history$;`,
		);
		statements.push(
			`CREATE TRIGGER ${name} ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION ${name}();`,
		);
	};
	functionAndTrigger(
		name("message"),
		"narrator_messages",
		`
		IF TG_OP = 'DELETE' THEN
			${holders(["OLD.id"], ["OLD.narrator_id"])} RETURN OLD;
		ELSIF TG_OP = 'INSERT' THEN
			NEW.body_revision := NEW.body_revision + 1;
			${holders(["NEW.id"], ["NEW.narrator_id"])} RETURN NEW;
		ELSIF ${
			version === 2
				? pgChanged([...messageIdentityColumnsV2, ...messageBodyColumnsV2])
				: `(${pgChanged(messageIdentityColumnsV2)}) OR ((${pgChanged(messageBodyColumnsV2)}) AND NEW.state_revision IS NOT DISTINCT FROM OLD.state_revision)`
		} THEN
			NEW.body_revision := OLD.body_revision + 1;
			${holders(["OLD.id", "NEW.id"], ["OLD.narrator_id", "NEW.narrator_id"])}
		END IF;
		RETURN NEW;`,
		"BEFORE INSERT OR UPDATE OR DELETE",
	);
	functionAndTrigger(
		name("tool"),
		"narrator_tool_calls",
		`
		IF TG_OP = 'DELETE' THEN
			${holders(["OLD.message_id"], ["OLD.narrator_id"])} RETURN OLD;
		ELSIF TG_OP = 'INSERT' THEN
			NEW.model_revision := NEW.model_revision + 1;
			${holders(["NEW.message_id"], ["NEW.narrator_id"])} RETURN NEW;
		ELSIF ${
			version >= 9
				? pgChanged(toolColumnsV8)
				: version === 8
					? `(${pgChanged(toolColumnsV8)}) OR (OLD.output_json IS DISTINCT FROM NEW.output_json AND ${sideToolOutputMissing("NEW.id")})`
					: pgChanged(toolColumns)
		} THEN
			NEW.model_revision := OLD.model_revision + 1;
			${holders(["OLD.message_id", "NEW.message_id"], ["OLD.narrator_id", "NEW.narrator_id"])}
		END IF;
		RETURN NEW;`,
		"BEFORE INSERT OR UPDATE OR DELETE",
	);
	functionAndTrigger(
		name("ref"),
		"narrator_message_refs",
		`
		IF TG_OP = 'DELETE' THEN
			${bump(`UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id = OLD.narrator_id${live};`)} RETURN OLD;
		ELSIF TG_OP = 'INSERT' THEN
			${bump(`UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id = NEW.narrator_id${live};`)}
		ELSIF ${pgChanged(refColumns)} THEN
			${bump(`UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id IN (OLD.narrator_id, NEW.narrator_id)${live};`)}
		END IF;
		RETURN NEW;`,
		"AFTER INSERT OR UPDATE OR DELETE",
	);
	// AFTER: the bump writes the parent envelope, never this block row.
	functionAndTrigger(
		name("block"),
		"narrator_blocks",
		`
		IF TG_OP = 'DELETE' THEN
			IF OLD.phase <> 'open' AND ${nativeEnvelope("OLD.message_id")} THEN
				${blockBump(["OLD.message_id"])}
			END IF;
			RETURN OLD;
		ELSIF TG_OP = 'INSERT' THEN
			IF NEW.phase <> 'open' AND ${nativeEnvelope("NEW.message_id")} THEN
				${blockBump(["NEW.message_id"])}
			END IF;
		ELSIF (${pgChanged(blockColumnsV2)}) AND NOT (OLD.phase = 'open' AND NEW.phase = 'open') AND (${nativeEnvelope("OLD.message_id")} OR ${nativeEnvelope("NEW.message_id")}) THEN
			${blockBump(["OLD.message_id", "NEW.message_id"])}
		END IF;
		RETURN NEW;`,
		"AFTER INSERT OR UPDATE OR DELETE",
	);
	// A tool block's phase follows its newest ledger attempt (see the SQLite triggers).
	functionAndTrigger(
		name("tool_phase"),
		"narrator_tool_calls",
		`
		IF NEW.block_id IS NULL OR NEW.is_internal OR NEW.execution_attempt <
			(SELECT max(execution_attempt) FROM narrator_tool_calls WHERE block_id = NEW.block_id) THEN
			RETURN NEW;
		END IF;
		IF TG_OP = 'INSERT' OR NEW.status NOT IN ('success', 'fail') THEN
			target_phase := 'open';
		ELSE
			target_phase := 'done';
			BEGIN
				IF (${version >= 9 ? `${sideToolOutput("NEW.id")}::jsonb` : version === 8 ? `${visibleToolOutput("NEW.id", "NEW.output_json")}::jsonb` : "NEW.output_json::jsonb"} ->> '_broken') = 'true' THEN target_phase := 'failed'; END IF;
			EXCEPTION WHEN others THEN
				NULL;
			END;
		END IF;
		UPDATE narrator_blocks SET phase = target_phase WHERE id = NEW.block_id AND phase <> target_phase;
		RETURN NEW;`,
		version >= 9
			? "AFTER INSERT OR UPDATE OF status"
			: "AFTER INSERT OR UPDATE OF status, output_json",
		"target_phase text;",
	);
	// Block-format envelopes whose stored body or ledger changed are queued for the block sync.
	functionAndTrigger(
		name("sync_message"),
		"narrator_messages",
		version === 2
			? `
		IF NEW.body_format = 2 THEN
			INSERT INTO narrator_block_sync_queue (message_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
		END IF;
		RETURN NEW;`
			: // A state-only write keeps the rows in sync itself (patchState).
				`
		IF NEW.body_format = 2 THEN
			IF TG_OP = 'INSERT' THEN
				INSERT INTO narrator_block_sync_queue (message_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
			ELSIF NEW.state_revision IS NOT DISTINCT FROM OLD.state_revision THEN
				INSERT INTO narrator_block_sync_queue (message_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
			END IF;
		END IF;
		RETURN NEW;`,
		`AFTER INSERT OR UPDATE OF ${syncMessageColumns.join(", ")}`,
	);
	functionAndTrigger(
		name("sync_tool"),
		"narrator_tool_calls",
		version === 8
			? // Under a side row the legacy result is invisible: moving it queues nothing.
				`
		IF TG_OP = 'UPDATE' AND ${syncToolUnchangedV8("OLD", "NEW", "IS NOT DISTINCT FROM")} AND NOT ${sideToolOutputMissing("NEW.id")} THEN
			RETURN NEW;
		END IF;
		IF ${nativeEnvelope("NEW.message_id")} THEN
			INSERT INTO narrator_block_sync_queue (message_id) VALUES (NEW.message_id) ON CONFLICT DO NOTHING;
		END IF;
		RETURN NEW;`
			: `
		IF ${nativeEnvelope("NEW.message_id")} THEN
			INSERT INTO narrator_block_sync_queue (message_id) VALUES (NEW.message_id) ON CONFLICT DO NOTHING;
		END IF;
		RETURN NEW;`,
		`AFTER INSERT OR UPDATE OF ${(version >= 9 ? syncToolColumnsV9 : syncToolColumns).join(", ")}`,
	);
	functionAndTrigger(
		name("sender"),
		"users",
		`
		IF ${pgChanged(["username"])} THEN
			${bump(`UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id IN (
			 SELECT r.narrator_id FROM narrator_message_refs r JOIN narrator_messages m ON m.id = r.message_id
			 WHERE m.created_by IN (OLD.id, NEW.id));`)}
		END IF;
		RETURN NEW;`,
		"AFTER UPDATE",
	);
	// BEFORE UPDATE avoids updating this same narrator row from its AFTER trigger in PG.
	functionAndTrigger(
		name("narrator"),
		"narrators",
		`
		IF ${
			version >= 11
				? `(${pgChanged(["context_summary"])}) AND ${sideSummary("NEW.id")} IS NULL`
				: version >= 5
					? `(${pgChanged(["title"])}) OR ((${pgChanged(["context_summary"])}) AND ${sideSummary("NEW.id")} IS NULL)`
					: pgChanged(["title", "context_summary"])
		} THEN
			${
				version >= 11
					? runtimeBump(
							"postgres",
							"UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id = NEW.id;",
							version,
						)
					: version >= 6
						? // The bump goes to the runtime row now, this narrator's included.
							runtimeBump(
								"postgres",
								`UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id = NEW.id OR id IN (
			 SELECT r.narrator_id FROM narrator_message_refs r JOIN narrator_messages m ON m.id = r.message_id
			 WHERE ${titleHolders(pgChanged(["title"]), version)});`,
								version,
							)
						: `NEW.model_history_revision := OLD.model_history_revision + 1;
			UPDATE narrators SET model_history_revision = model_history_revision + 1 WHERE id <> NEW.id AND id IN (
			 SELECT r.narrator_id FROM narrator_message_refs r JOIN narrator_messages m ON m.id = r.message_id
			 WHERE m.narrator_id = NEW.id OR m.author_narrator_id = NEW.id);`
			}
		END IF;
		RETURN NEW;`,
		version >= 11 ? "BEFORE UPDATE OF context_summary" : "BEFORE UPDATE",
	);
	if (version >= 5) {
		functionAndTrigger(
			name("summary"),
			"narrator_context_blobs",
			`
		IF TG_OP = 'DELETE' THEN
			IF ${visibleSummary("OLD.context_summary", "OLD.narrator_id")} IS DISTINCT FROM ${legacySummary("OLD.narrator_id")} THEN
				${bump(summaryHolderUpdate("OLD.narrator_id", version))}
			END IF;
			RETURN OLD;
		ELSIF TG_OP = 'INSERT' THEN
			IF ${visibleSummary("NEW.context_summary", "NEW.narrator_id")} IS DISTINCT FROM ${legacySummary("NEW.narrator_id")} THEN
				${bump(summaryHolderUpdate("NEW.narrator_id", version))}
			END IF;
		ELSIF ${visibleSummary("OLD.context_summary", "OLD.narrator_id")} IS DISTINCT FROM ${visibleSummary("NEW.context_summary", "NEW.narrator_id")} THEN
			${bump(summaryHolderUpdate("NEW.narrator_id", version))}
		END IF;
		RETURN NEW;`,
			"AFTER INSERT OR UPDATE OF context_summary OR DELETE",
		);
	}
	if (version >= 9) {
		// A call's result, on its side row alone: a change is a ledger change (see the SQLite
		// triggers). The ledger row is read back; a cascade delete finds none.
		const id = "COALESCE(NEW.tool_call_id, OLD.tool_call_id)";
		functionAndTrigger(
			name("tool_output"),
			"narrator_tool_outputs",
			`
		IF (CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.output_json END)
			IS NOT DISTINCT FROM
			(CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE NEW.output_json END) THEN
			RETURN NULL;
		END IF;
		SELECT t.message_id, t.narrator_id, t.block_id, t.status,
			t.block_id IS NOT NULL AND NOT t.is_internal AND t.execution_attempt >=
				(SELECT max(execution_attempt) FROM narrator_tool_calls WHERE block_id = t.block_id)
			INTO call_message, call_owner, call_block, call_status, newest
			FROM narrator_tool_calls t WHERE t.id = ${id};
		IF NOT FOUND THEN
			RETURN NULL;
		END IF;
		UPDATE narrator_tool_calls SET model_revision = model_revision + 1 WHERE id = ${id};
		${holders(["call_message"], ["call_owner"])}
		IF newest THEN
			IF call_status NOT IN ('success', 'fail') THEN
				target_phase := 'open';
			ELSE
				target_phase := 'done';
				BEGIN
					IF (${sideToolOutput(id)}::jsonb ->> '_broken') = 'true' THEN target_phase := 'failed'; END IF;
				EXCEPTION WHEN others THEN
					NULL;
				END;
			END IF;
			UPDATE narrator_blocks SET phase = target_phase WHERE id = call_block AND phase <> target_phase;
		END IF;
		IF ${nativeEnvelope("call_message")} THEN
			INSERT INTO narrator_block_sync_queue (message_id) VALUES (call_message) ON CONFLICT DO NOTHING;
		END IF;
		RETURN NULL;`,
			"AFTER INSERT OR UPDATE OF output_json OR DELETE",
			"call_message text; call_owner text; call_block text; call_status text; newest boolean; target_phase text;",
		);
	} else if (version >= 8) {
		// A call's result on its side row: a change readers see is a ledger change (see the
		// SQLite triggers). The ledger row is read back; a cascade delete finds none.
		const id = "COALESCE(NEW.tool_call_id, OLD.tool_call_id)";
		functionAndTrigger(
			name("tool_output"),
			"narrator_tool_outputs",
			`
		SELECT t.output_json, t.message_id, t.narrator_id, t.block_id, t.status,
			t.block_id IS NOT NULL AND NOT t.is_internal AND t.execution_attempt >=
				(SELECT max(execution_attempt) FROM narrator_tool_calls WHERE block_id = t.block_id)
			INTO legacy_output, call_message, call_owner, call_block, call_status, newest
			FROM narrator_tool_calls t WHERE t.id = ${id};
		IF NOT FOUND THEN
			RETURN NULL;
		END IF;
		IF (CASE WHEN TG_OP = 'INSERT' THEN legacy_output ELSE COALESCE(OLD.output_json, legacy_output) END)
			IS NOT DISTINCT FROM
			(CASE WHEN TG_OP = 'DELETE' THEN legacy_output ELSE COALESCE(NEW.output_json, legacy_output) END) THEN
			RETURN NULL;
		END IF;
		UPDATE narrator_tool_calls SET model_revision = model_revision + 1 WHERE id = ${id};
		${holders(["call_message"], ["call_owner"])}
		IF newest THEN
			IF call_status NOT IN ('success', 'fail') THEN
				target_phase := 'open';
			ELSE
				target_phase := 'done';
				BEGIN
					IF (${visibleToolOutput(id, "legacy_output")}::jsonb ->> '_broken') = 'true' THEN target_phase := 'failed'; END IF;
				EXCEPTION WHEN others THEN
					NULL;
				END;
			END IF;
			UPDATE narrator_blocks SET phase = target_phase WHERE id = call_block AND phase <> target_phase;
		END IF;
		IF ${nativeEnvelope("call_message")} THEN
			INSERT INTO narrator_block_sync_queue (message_id) VALUES (call_message) ON CONFLICT DO NOTHING;
		END IF;
		RETURN NULL;`,
			"AFTER INSERT OR UPDATE OF output_json OR DELETE",
			"legacy_output text; call_message text; call_owner text; call_block text; call_status text; newest boolean; target_phase text;",
		);
	}
	statements.push(contract);
	return statements.join("\n--> statement-breakpoint\n");
}

/**
 * The block-storage contracts (v2; v3 for state-only writes; v4 skipping tombstoned holders;
 * v5 reading the summary from its side row; v6 writing the revision to the narrow runtime row;
 * v7 with no legacy seed left; v8 reading a call's result from its side row first; v9 reading it
 * only from there; v10 bumping only the owner for a summary; v11, the current one, bumping nobody
 * for a title).
 * Self-contained: each drops whatever an older contract left (absent on a fresh database) and
 * upserts the contract row, so the same text installs and reinstalls.
 */
export function renderModelHistoryRevisionSql(dialect: "sqlite" | "postgres"): string {
	return renderBlockContract(dialect, 11);
}

/** Frozen: the published trigger-only migration (0292, PG 0109) and its install proof. */
export function renderModelHistoryRevisionSqlV10(dialect: "sqlite" | "postgres"): string {
	return renderBlockContract(dialect, 10);
}

/** Frozen: the published result-column drop (0285, PG 0102) and its install proof. */
export function renderModelHistoryRevisionSqlV9(dialect: "sqlite" | "postgres"): string {
	return renderBlockContract(dialect, 9);
}

/** Frozen: the published trigger-only migration (0284, PG 0101) and its install proof. */
export function renderModelHistoryRevisionSqlV8(dialect: "sqlite" | "postgres"): string {
	return renderBlockContract(dialect, 8);
}

/** Frozen: the published counter-retirement migration (0282, PG 0099) and its install proof. */
export function renderModelHistoryRevisionSqlV7(dialect: "sqlite" | "postgres"): string {
	return renderBlockContract(dialect, 7);
}

/** Frozen: the published runtime migration (0279, PG 0096) and its install proof. */
export function renderModelHistoryRevisionSqlV6(dialect: "sqlite" | "postgres"): string {
	return renderBlockContract(dialect, 6);
}

/** Frozen: the published summary migration (0278, PG 0095) and its install proof. */
export function renderModelHistoryRevisionSqlV5(dialect: "sqlite" | "postgres"): string {
	return renderBlockContract(dialect, 5);
}

/** Frozen: the published tombstone migration (0275, PG 0092) and its install proof. */
export function renderModelHistoryRevisionSqlV4(dialect: "sqlite" | "postgres"): string {
	return renderBlockContract(dialect, 4);
}

/** Frozen: the published v3 migration (0216, PG 0032) and its install proof. */
export function renderModelHistoryRevisionSqlV3(dialect: "sqlite" | "postgres"): string {
	return renderBlockContract(dialect, 3);
}

/** Frozen: the published v2 migration and its install proof are rendered from it. */
export function renderModelHistoryRevisionSqlV2(dialect: "sqlite" | "postgres"): string {
	return renderBlockContract(dialect, 2);
}

/** Trigger names of the v2 contract, by dialect: what a v3 install drops. */
export const MODEL_HISTORY_V2_SQLITE_TRIGGERS = [
	...["message", "tool", "ref", "block"].flatMap((kind) =>
		["insert", "update", "delete"].map((event) => `model_history_v2_${kind}_${event}`),
	),
	"model_history_v2_tool_phase_insert",
	"model_history_v2_tool_phase_update",
	"model_history_v2_sync_message_insert",
	"model_history_v2_sync_message_update",
	"model_history_v2_sync_tool_insert",
	"model_history_v2_sync_tool_update",
	"model_history_v2_sender",
	"model_history_v2_narrator",
] as const;
export const MODEL_HISTORY_V2_PG_TRIGGERS = [
	["model_history_v2_message", "narrator_messages"],
	["model_history_v2_tool", "narrator_tool_calls"],
	["model_history_v2_ref", "narrator_message_refs"],
	["model_history_v2_block", "narrator_blocks"],
	["model_history_v2_tool_phase", "narrator_tool_calls"],
	["model_history_v2_sync_message", "narrator_messages"],
	["model_history_v2_sync_tool", "narrator_tool_calls"],
	["model_history_v2_sender", "users"],
	["model_history_v2_narrator", "narrators"],
] as const;

/** Trigger names of the v3 contract, by dialect: what a v4 install drops. */
export const MODEL_HISTORY_V3_SQLITE_TRIGGERS = MODEL_HISTORY_V2_SQLITE_TRIGGERS.map((name) =>
	name.replace("model_history_v2_", "model_history_v3_"),
);
export const MODEL_HISTORY_V3_PG_TRIGGERS = MODEL_HISTORY_V2_PG_TRIGGERS.map(
	([name, table]) => [name.replace("model_history_v2_", "model_history_v3_"), table] as const,
);

/** Trigger names of the v4 contract, by dialect: what a v5 install drops. */
export const MODEL_HISTORY_V4_SQLITE_TRIGGERS = MODEL_HISTORY_V2_SQLITE_TRIGGERS.map((name) =>
	name.replace("model_history_v2_", "model_history_v4_"),
);
export const MODEL_HISTORY_V4_PG_TRIGGERS = MODEL_HISTORY_V2_PG_TRIGGERS.map(
	([name, table]) => [name.replace("model_history_v2_", "model_history_v4_"), table] as const,
);

/** Trigger names of the v5 contract, by dialect: what a v6 install drops. */
export const MODEL_HISTORY_V5_SQLITE_TRIGGERS = [
	...MODEL_HISTORY_V2_SQLITE_TRIGGERS.map((name) =>
		name.replace("model_history_v2_", "model_history_v5_"),
	),
	"model_history_v5_summary_insert",
	"model_history_v5_summary_update",
	"model_history_v5_summary_delete",
];
export const MODEL_HISTORY_V5_PG_TRIGGERS = [
	...MODEL_HISTORY_V2_PG_TRIGGERS.map(
		([name, table]) => [name.replace("model_history_v2_", "model_history_v5_"), table] as const,
	),
	["model_history_v5_summary", "narrator_context_blobs"] as const,
];

/** Trigger names of the v6 contract, by dialect: what a v7 install drops. */
export const MODEL_HISTORY_V6_SQLITE_TRIGGERS = MODEL_HISTORY_V5_SQLITE_TRIGGERS.map((name) =>
	name.replace("model_history_v5_", "model_history_v6_"),
);
export const MODEL_HISTORY_V6_PG_TRIGGERS = MODEL_HISTORY_V5_PG_TRIGGERS.map(
	([name, table]) => [name.replace("model_history_v5_", "model_history_v6_"), table] as const,
);

/** Trigger names of the v7 contract, by dialect: what a v8 install drops. */
export const MODEL_HISTORY_V7_SQLITE_TRIGGERS = MODEL_HISTORY_V5_SQLITE_TRIGGERS.map((name) =>
	name.replace("model_history_v5_", "model_history_v7_"),
);
export const MODEL_HISTORY_V7_PG_TRIGGERS = MODEL_HISTORY_V5_PG_TRIGGERS.map(
	([name, table]) => [name.replace("model_history_v5_", "model_history_v7_"), table] as const,
);

/** Trigger names of the v8 contract, by dialect: what a v9 install drops. */
export const MODEL_HISTORY_V8_SQLITE_TRIGGERS = [
	...MODEL_HISTORY_V5_SQLITE_TRIGGERS.map((name) =>
		name.replace("model_history_v5_", "model_history_v8_"),
	),
	"model_history_v8_tool_output_insert",
	"model_history_v8_tool_output_update",
	"model_history_v8_tool_output_delete",
];
export const MODEL_HISTORY_V8_PG_TRIGGERS = [
	...MODEL_HISTORY_V5_PG_TRIGGERS.map(
		([name, table]) => [name.replace("model_history_v5_", "model_history_v8_"), table] as const,
	),
	["model_history_v8_tool_output", "narrator_tool_outputs"] as const,
];

/** Trigger names of the v9 contract, by dialect: what a v10 install drops. */
export const MODEL_HISTORY_V9_SQLITE_TRIGGERS = MODEL_HISTORY_V8_SQLITE_TRIGGERS.map((name) =>
	name.replace("model_history_v8_", "model_history_v9_"),
);
export const MODEL_HISTORY_V9_PG_TRIGGERS = MODEL_HISTORY_V8_PG_TRIGGERS.map(
	([name, table]) => [name.replace("model_history_v8_", "model_history_v9_"), table] as const,
);

/** Trigger names of the v10 contract, by dialect: what a v11 install drops. */
export const MODEL_HISTORY_V10_SQLITE_TRIGGERS = MODEL_HISTORY_V9_SQLITE_TRIGGERS.map((name) =>
	name.replace("model_history_v9_", "model_history_v10_"),
);
export const MODEL_HISTORY_V10_PG_TRIGGERS = MODEL_HISTORY_V9_PG_TRIGGERS.map(
	([name, table]) => [name.replace("model_history_v9_", "model_history_v10_"), table] as const,
);

/** Trigger names of the installed (v11) contract, by dialect (runtime signature checks). */
export const MODEL_HISTORY_SQLITE_TRIGGERS = MODEL_HISTORY_V10_SQLITE_TRIGGERS.map((name) =>
	name.replace("model_history_v10_", "model_history_v11_"),
);
export const MODEL_HISTORY_PG_TRIGGERS = MODEL_HISTORY_V10_PG_TRIGGERS.map(
	([name, table]) => [name.replace("model_history_v10_", "model_history_v11_"), table] as const,
);

/**
 * The versioned reinstall of the current contract around a SQLite table rebuild (Drizzle's
 * `CREATE __new_x` / copy / `DROP TABLE x` / `RENAME`), for a database that already has it.
 *
 * Dropping the table drops its own triggers, and SQLite refuses the RENAME (and any later
 * `DROP COLUMN`) while a trigger on another table still names the dropped one. So `before`
 * drops every current-contract trigger ahead of the rebuild, and `after` drops them again (a
 * self-contained suffix never meets an "already exists") and installs the contract exactly as
 * {@link renderModelHistoryRevisionSql} does: the catalog ends byte-identical to a fresh install.
 * PostgreSQL alters tables in place, so it has no counterpart.
 */
export function renderModelHistoryReinstallSql(dialect: "sqlite"): {
	before: string;
	after: string;
} {
	const before = MODEL_HISTORY_SQLITE_TRIGGERS.map(
		(name) => `DROP TRIGGER IF EXISTS ${name};`,
	).join("\n--> statement-breakpoint\n");
	return {
		before,
		after: `${before}\n--> statement-breakpoint\n${renderModelHistoryRevisionSql(dialect)}`,
	};
}

/** Frozen: the v8 reinstall for rebuilds generated before the legacy result column was dropped (v9). */
export function renderModelHistoryReinstallSqlV8(dialect: "sqlite"): {
	before: string;
	after: string;
} {
	const before = MODEL_HISTORY_V8_SQLITE_TRIGGERS.map(
		(name) => `DROP TRIGGER IF EXISTS ${name};`,
	).join("\n--> statement-breakpoint\n");
	return {
		before,
		after: `${before}\n--> statement-breakpoint\n${renderModelHistoryRevisionSqlV8(dialect)}`,
	};
}

/** Frozen: the v7 reinstall for rebuilds generated before tool results moved (v8). */
export function renderModelHistoryReinstallSqlV7(dialect: "sqlite"): {
	before: string;
	after: string;
} {
	const before = MODEL_HISTORY_V7_SQLITE_TRIGGERS.map(
		(name) => `DROP TRIGGER IF EXISTS ${name};`,
	).join("\n--> statement-breakpoint\n");
	return {
		before,
		after: `${before}\n--> statement-breakpoint\n${renderModelHistoryRevisionSqlV7(dialect)}`,
	};
}

/** Frozen: the v6 reinstall for rebuilds generated before the legacy seed was dropped (v7). */
export function renderModelHistoryReinstallSqlV6(dialect: "sqlite"): {
	before: string;
	after: string;
} {
	const before = MODEL_HISTORY_V6_SQLITE_TRIGGERS.map(
		(name) => `DROP TRIGGER IF EXISTS ${name};`,
	).join("\n--> statement-breakpoint\n");
	return {
		before,
		after: `${before}\n--> statement-breakpoint\n${renderModelHistoryRevisionSqlV6(dialect)}`,
	};
}

/** Frozen: the v5 reinstall for rebuilds generated before the revision moved (v6). */
export function renderModelHistoryReinstallSqlV5(dialect: "sqlite"): {
	before: string;
	after: string;
} {
	const before = MODEL_HISTORY_V5_SQLITE_TRIGGERS.map(
		(name) => `DROP TRIGGER IF EXISTS ${name};`,
	).join("\n--> statement-breakpoint\n");
	return {
		before,
		after: `${before}\n--> statement-breakpoint\n${renderModelHistoryRevisionSqlV5(dialect)}`,
	};
}

/** Frozen: the v4 reinstall for rebuilds generated before the summary moved (v5). */
export function renderModelHistoryReinstallSqlV4(dialect: "sqlite"): {
	before: string;
	after: string;
} {
	const before = MODEL_HISTORY_V4_SQLITE_TRIGGERS.map(
		(name) => `DROP TRIGGER IF EXISTS ${name};`,
	).join("\n--> statement-breakpoint\n");
	return {
		before,
		after: `${before}\n--> statement-breakpoint\n${renderModelHistoryRevisionSqlV4(dialect)}`,
	};
}

/** Frozen: the v3 reinstall the published rebuilds (0218 onward) were wrapped in. */
export function renderModelHistoryReinstallSqlV3(dialect: "sqlite"): {
	before: string;
	after: string;
} {
	const before = MODEL_HISTORY_V3_SQLITE_TRIGGERS.map(
		(name) => `DROP TRIGGER IF EXISTS ${name};`,
	).join("\n--> statement-breakpoint\n");
	return {
		before,
		after: `${before}\n--> statement-breakpoint\n${renderModelHistoryRevisionSqlV3(dialect)}`,
	};
}
