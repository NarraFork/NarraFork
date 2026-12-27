/**
 * 导出快照构建和导入产物校验子进程。
 *
 * 只读打开源库：导出复制到新库；导入仅用临时索引逐块检查产物，不写源库。
 * 放在独立进程是因为 `INSERT … SELECT` 与 `VACUUM` 是 O(数据量) 的同步操作，
 * 在主线程跑会卡住 HTTP/WS/Agent（bun:sqlite 是同步 API）。
 *
 * 不复制索引与触发器：导入只依赖主键与列集合；触发器若一并复制，导入时会重复写 FTS，
 * 而主库自己的触发器会负责维护搜索索引。
 */

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import {
	ARTIFACT_CHUNK_BYTES,
	ARTIFACT_FORMATS,
	ARTIFACT_MAX_BYTES,
	ARTIFACT_MAX_PARTS,
} from "@shared/artifacts";
import { KIT_STORAGE_ID, manifest, payload, restoreKit } from "../services/artifacts-payload";
import { prefixSnapshotStorePath } from "./prefix-snapshot-store";
import {
	type ArtifactValidation,
	DB_SNAPSHOT_KINDS_ENV,
	DB_SNAPSHOT_OUTPUT_ENV,
	DB_SNAPSHOT_SOURCE_ENV,
	InvalidArtifactArchiveError,
	MAX_ARTIFACT_ISSUES,
	PORTABLE_OPEN_FORM_SQL,
	SNAPSHOT_TABLES,
	type SnapshotBuildResult,
	VALIDATE_ARTIFACTS,
} from "./snapshot-protocol";

function selectedTables(): { all: string[]; copied: string[] } {
	const raw = process.env[DB_SNAPSHOT_KINDS_ENV]?.trim();
	// 缺省（或空）按“两类都要”处理：父进程总是显式传值，这里只是兜底。
	const kinds = raw ? new Set(raw.split(",").map((part) => part.trim())) : undefined;
	const requests = !kinds || kinds.has("requests");
	const sessions = !kinds || kinds.has("sessions");
	const copied = [
		...(requests ? SNAPSHOT_TABLES.requests : []),
		...(sessions ? SNAPSHOT_TABLES.sessions : []),
	];
	// 未选中的类别也建一张空表：导入侧按“三张核心表必须存在”做结构校验，
	// 空表体积可忽略，却免去导入为「缺表」再分叉一条路径。
	return {
		all: [...SNAPSHOT_TABLES.requests, ...SNAPSHOT_TABLES.sessions],
		copied,
	};
}

/**
 * Record the deleted sessions (`temp.dropped`) in the same read transaction as the table copy, so
 * pruning applies exactly the tombstones that existed when the rows were copied: a session deleted
 * after the copy stays in the archive, as it was copied.
 */
function captureTombstones(out: Database): void {
	out.run("CREATE TEMP TABLE dropped (id TEXT PRIMARY KEY, owner_user_id TEXT)");
	const columns = out.query("PRAGMA src.table_info(narrators)").all() as { name: string }[];
	if (!columns.some((column) => column.name === "deleted_at")) return;
	// Keep the authoritative owner in the same indexed snapshot as the tombstone, including NULL.
	const owner = columns.some((column) => column.name === "owner_user_id")
		? "owner_user_id"
		: "NULL";
	out.run(
		`INSERT INTO temp.dropped SELECT id, ${owner} FROM src.narrators WHERE deleted_at IS NOT NULL`,
	);
}

/** `IN` a set of ids kept in a temp table. */
const inDropped = "IN (SELECT id FROM temp.dropped)";
const inDroppedMessages = "IN (SELECT id FROM temp.dropped_messages)";

/**
 * Leave deleted sessions (tombstones: `narrators.deleted_at`, removed by the purge job in
 * `narrator-purge.ts`) out of the archive, with their messages, refs, tool rows and requests.
 *
 * A deleted session that a kept one still reads stays, as a tombstone: a message it owns that a
 * kept session refers to, its pre-compact refs that a kept session inherits, or a kept child
 * session. The importing side keeps it a tombstone and purges it, which moves what is read to a
 * reader. References to a dropped session or message from kept rows are cleared, as the purge's
 * `ON DELETE SET NULL` would. The snapshot has no constraints, so the order is free; it runs on the
 * copied tables only (`main`), in this subprocess.
 */
function dropDeletedSessions(out: Database): void {
	if (!out.query("SELECT 1 FROM temp.dropped LIMIT 1").get()) {
		out.run("DROP TABLE temp.dropped");
		return;
	}
	// Keeping one tombstone can make another needed (a chain of forks); a few passes settle it.
	for (let pass = 0; pass < 16; pass++) {
		const kept = out.run(
			`DELETE FROM temp.dropped WHERE id IN (
				SELECT m.narrator_id FROM main.narrator_messages m
				JOIN main.narrator_message_refs r ON r.message_id = m.id
				WHERE m.narrator_id ${inDropped} AND r.narrator_id NOT ${inDropped}
				UNION SELECT n.refs_inherited_from FROM main.narrators n
				WHERE n.id NOT ${inDropped} AND n.refs_inherited_from ${inDropped}
				UNION SELECT n.parent_narrator_id FROM main.narrators n
				WHERE n.id NOT ${inDropped} AND n.parent_narrator_id ${inDropped}
			)`,
		).changes;
		if (!kept) break;
	}
	out.run(
		`CREATE TEMP TABLE dropped_messages AS
		 SELECT id FROM main.narrator_messages WHERE narrator_id ${inDropped}`,
	);
	for (const statement of [
		`DELETE FROM main.narrator_message_refs WHERE narrator_id ${inDropped} OR message_id ${inDroppedMessages}`,
		`DELETE FROM main.narrator_blocks WHERE message_id ${inDroppedMessages}`,
		`DELETE FROM main.narrator_tool_calls WHERE narrator_id ${inDropped} OR message_id ${inDroppedMessages}`,
		`DELETE FROM main.narrator_questions WHERE narrator_id ${inDropped}`,
		`UPDATE main.artifacts SET narrator_id = NULL WHERE narrator_id ${inDropped}`,
		`UPDATE main.artifacts SET root_id = NULL,
			owner_user_id = (SELECT owner_user_id FROM temp.dropped WHERE id = artifacts.root_id)
			WHERE root_id ${inDropped}`,
		`DELETE FROM main.narrator_messages WHERE id ${inDroppedMessages}`,
		`DELETE FROM main.agent_message_tasks WHERE sender_id ${inDropped} OR recipient_id ${inDropped}`,
		`DELETE FROM main.narrator_communication_nodes WHERE narrator_id ${inDropped}`,
		`UPDATE main.narrator_communication_nodes SET parent_narrator_id = NULL WHERE parent_narrator_id ${inDropped}`,
		`UPDATE main.narrator_communication_nodes SET original_parent_narrator_id = NULL WHERE original_parent_narrator_id ${inDropped}`,
		`DELETE FROM main.narrator_communication_peers WHERE endpoint_lo ${inDropped} OR endpoint_hi ${inDropped}`,
		`DELETE FROM main.recent_tab_archive_marks WHERE narrator_id ${inDropped}`,
		`DELETE FROM main.api_requests WHERE narrator_id ${inDropped}`,
		`DELETE FROM main.narrator_context_blobs WHERE narrator_id ${inDropped}`,
		`UPDATE main.api_requests SET message_id = NULL WHERE message_id ${inDroppedMessages}`,
		`DELETE FROM main.narrators WHERE id ${inDropped}`,
		`UPDATE main.narrators SET fork_message_id = NULL WHERE fork_message_id ${inDroppedMessages}`,
		...[
			"parent_narrator_id",
			"refs_inherited_from",
			"acl_root_narrator_id",
			"archived_with_narrator_id",
			"policy_source_narrator_id",
			"ask_in_passing_group_id",
		].map((column) => `UPDATE main.narrators SET ${column} = NULL WHERE ${column} ${inDropped}`),
	])
		out.run(statement);
	out.run("DROP TABLE temp.dropped_messages");
	out.run("DROP TABLE temp.dropped");
}

/**
 * Copy each side row (`narrator_context_blobs`) back into the archive's legacy `narrators`
 * columns, so an instance from before the split, which reads only those columns, still imports the
 * system prompt, context caches and compaction summary. Only the snapshot changes, never the live database. A narrator
 * with a side row takes its values as they are, NULL included; one without keeps its legacy
 * values. A current importer prefers the side row and clears the legacy columns later.
 */
function fillLegacyContextBlobColumns(out: Database): void {
	// Like the tombstone capture, tolerate a source without these columns (nothing to fill).
	const columns = (table: string) =>
		new Set(
			(out.query(`PRAGMA main.table_info(${table})`).all() as { name: string }[]).map(
				(column) => column.name,
			),
		);
	const blobColumns = [
		"system_prompt",
		"context_usage_snapshot_json",
		"context_char_cache_json",
	] as const;
	const narratorColumns = columns("narrators");
	const sideColumns = columns("narrator_context_blobs");
	if (
		!narratorColumns.has("id") ||
		!sideColumns.has("narrator_id") ||
		!blobColumns.every((column) => narratorColumns.has(column) && sideColumns.has(column))
	)
		return;
	// The summary moved later and reads as the side value, else the narrator's own (a side row
	// written before the move has no summary of its own).
	const hasSummary = narratorColumns.has("context_summary") && sideColumns.has("context_summary");
	// The snapshot's tables come from `CREATE TABLE … AS SELECT` and have no indexes. A build-only
	// index keeps this one join per narrator a seek instead of a scan; it is dropped again, so the
	// archive's schema is unchanged.
	out.run("CREATE INDEX main.snapshot_build_context_blobs ON narrator_context_blobs (narrator_id)");
	try {
		out.run(
			`UPDATE main.narrators SET
				system_prompt = b.system_prompt,
				context_usage_snapshot_json = b.context_usage_snapshot_json,
				context_char_cache_json = b.context_char_cache_json${
					hasSummary
						? ",\n\t\t\t\tcontext_summary = COALESCE(b.context_summary, narrators.context_summary)"
						: ""
				}
			 FROM main.narrator_context_blobs AS b WHERE b.narrator_id = narrators.id`,
		);
	} finally {
		out.run("DROP INDEX main.snapshot_build_context_blobs");
	}
}

/**
 * A tool call's result lives in `narrator_tool_outputs`, and the ledger has no `output_json`
 * column. The archive carries no side table: it keeps `narrator_tool_calls.output_json`, added
 * back here and filled with each call's result, so the archive format stays the same and an
 * older importer, which reads only that column, still gets every result (the current importer
 * moves it to side rows). The column is added whether or not sessions were selected, since an
 * older importer names it even when the table is empty.
 */
function restoreArchiveToolOutputColumn(out: Database): void {
	const columns = out.query("PRAGMA main.table_info(narrator_tool_calls)").all() as {
		name: string;
	}[];
	if (columns.length > 0 && !columns.some((row) => row.name === "output_json"))
		out.run("ALTER TABLE main.narrator_tool_calls ADD COLUMN output_json TEXT");
}

/**
 * Fills the archive's results from the side table. Runs inside the copy's transaction so the
 * side rows read are the ones of the copied ledger rows. Only the snapshot changes.
 */
function fillArchiveToolOutputs(out: Database): void {
	restoreArchiveToolOutputColumn(out);
	// A source without the side table (a minimal or pre-0283 copy) has no results to fill.
	const hasSide = out
		.query(
			"SELECT 1 FROM src.sqlite_master WHERE type = 'table' AND name = 'narrator_tool_outputs'",
		)
		.get();
	if (!hasSide) return;
	out.run(
		`UPDATE main.narrator_tool_calls SET output_json = s.output_json
		 FROM src.narrator_tool_outputs AS s WHERE s.tool_call_id = narrator_tool_calls.id`,
	);
}

/**
 * The per-narrator counters live only in `narrator_runtime`: the model-history revision
 * (contract v7) and the message counters (`next_seq`, `message_version`, `message_count`). Their
 * `narrators` columns were dropped, and an archive does not carry `narrator_runtime`. The
 * archive keeps them as `narrators` columns, added back here with their old definitions, so the
 * archive format stays the same: an older importer reads them where it always did, and the
 * current one moves them to its own side rows. No side row (or NULL) is 0. The revision is the
 * value a reader saw, so an importer seeds from it and never sees an older revision for the
 * same session.
 */
const ARCHIVE_COUNTER_COLUMNS = {
	model_history_revision: "INTEGER NOT NULL DEFAULT 0",
	next_seq: "INTEGER NOT NULL DEFAULT 0",
	message_version: "INTEGER NOT NULL DEFAULT 0",
	message_count: "INTEGER DEFAULT 0",
} as const;

/**
 * Give the archive's `narrators` table the counter columns back, whether or not sessions were
 * selected: an older importer names them in its preview query even when the table is empty.
 */
function restoreArchiveCounterColumns(out: Database): void {
	const present = new Set(
		(out.query("PRAGMA main.table_info(narrators)").all() as { name: string }[]).map(
			(row) => row.name,
		),
	);
	for (const [column, definition] of Object.entries(ARCHIVE_COUNTER_COLUMNS))
		if (!present.has(column))
			out.run(`ALTER TABLE main.narrators ADD COLUMN ${column} ${definition}`);
}

function fillArchiveCounters(out: Database): void {
	const has = (schema: string, table: string, column: string) =>
		(out.query(`PRAGMA ${schema}.table_info(${table})`).all() as { name: string }[]).some(
			(row) => row.name === column,
		);
	for (const column of Object.keys(ARCHIVE_COUNTER_COLUMNS)) {
		if (!has("src", "narrator_runtime", column) || !has("main", "narrators", column)) continue;
		out.run(
			`UPDATE main.narrators SET ${column} = rt.${column}
			 FROM src.narrator_runtime AS rt
			 WHERE rt.narrator_id = narrators.id AND rt.${column} IS NOT NULL`,
		);
	}
}

/** Keep only open, personally assigned forms. Runs inside the same read snapshot as the
 * tool ledger. The turns table itself is not portable, so exclude scheduled origins here. */
function copyOpenForms(out: Database): void {
	// A source predating assignments cannot establish ownership.
	const columns = out.query("PRAGMA src.table_info(narrator_questions)").all() as {
		name: string;
	}[];
	if (!columns.some(({ name }) => name === "assigned_user_id")) return;
	out.run(`INSERT INTO main.narrator_questions
		(id, narrator_id, tool_call_id, tool_use_id, origin, status, assigned_user_id, assignment_version, questions_json, created_at)
		SELECT q.id, q.narrator_id, q.tool_call_id, q.tool_use_id, q.origin, q.status,
		       q.assigned_user_id, q.assignment_version, q.questions_json, q.created_at
		FROM src.narrator_questions q
		JOIN src.narrators n ON n.id = q.narrator_id
		JOIN src.narrator_tool_calls c ON c.id = q.tool_call_id AND c.narrator_id = n.id
		JOIN src.narrator_messages m ON m.id = c.message_id AND m.narrator_id = n.id
		LEFT JOIN src.narrator_turns t ON t.id = m.turn_id AND t.narrator_id = n.id
		WHERE ${PORTABLE_OPEN_FORM_SQL}
		  ${columns.some(({ name }) => name === "canvas_tool_call_id") ? "AND q.canvas_tool_call_id IS NULL" : ""}
		  AND n.oauth_policy_snapshot_json IS NULL AND NOT EXISTS (
		    SELECT 1 FROM src.integration_resource_bindings b WHERE b.resource_type = 'narrator'
		      AND b.resource_id = n.id AND b.source_type <> 'first_party')
		  AND NOT EXISTS (SELECT 1 FROM src.narrator_question_events e WHERE e.question_id = q.id)
		  AND CASE WHEN json_valid(q.execution_principal_json) THEN
		    json_extract(q.execution_principal_json, '$.version') = 1
		    AND json_extract(q.execution_principal_json, '$.userId') = q.assigned_user_id
		    AND json_type(q.execution_principal_json, '$.scheduledTaskId') IS NULL
		    AND (t.id IS NOT NULL OR (
		      json_extract(q.execution_principal_json, '$.restoredFromArchive') = 1
		      AND json_extract(q.execution_principal_json, '$.crossRecallRestricted') = 1)) END
		  AND (t.usage_json IS NULL OR CASE WHEN json_valid(t.usage_json) THEN
		    json_type(t.usage_json, '$.$scheduledRun') IS NULL END)`);
}

type ArtifactPart = {
	locator: string;
	kind: keyof typeof ARTIFACT_MAX_BYTES;
	part: number;
	data: string;
};

function invalidArtifact(reason: string): never {
	throw new InvalidArtifactArchiveError(`invalid artifact: ${reason}`);
}

function parseArtifactJson(parts: Buffer[], kind: string): unknown {
	const bytes = Buffer.concat(parts);
	const decoder = new TextDecoder("utf-8", { fatal: true });
	try {
		return JSON.parse(decoder.decode(bytes));
	} catch (error) {
		if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
		return invalidArtifact(`incomplete or invalid ${kind} JSON`);
	}
}

/** Validate one published revision. Never retain the binary download or more than one delivery. */
function validateDelivery(format: string, rows: Iterable<ArtifactPart>): string[] {
	const content: Buffer[] = [];
	const sources: Buffer[] = [];
	const locators: string[] = [];
	const lengths = { content: 0, download: 0, sources: 0 };
	let hasDownload = false;
	for (const { locator, kind, part, data } of rows) {
		locators.push(locator);
		if (kind !== "content" && kind !== "download" && kind !== "sources")
			invalidArtifact("unknown chunk kind");
		// Each prior part must be full-sized. Only a zero-byte file may have an empty first part.
		if (
			!Number.isSafeInteger(part) ||
			part < 0 ||
			part >= ARTIFACT_MAX_PARTS ||
			lengths[kind] !== part * ARTIFACT_CHUNK_BYTES ||
			(kind === "download" && hasDownload && part === 0)
		)
			invalidArtifact(`missing or duplicate ${kind} chunk`);
		if (typeof data !== "string" || (!data && (kind !== "download" || part !== 0)))
			invalidArtifact(`empty or oversized ${kind} chunk`);
		const bytes = Buffer.from(data, "base64");
		if (bytes.toString("base64") !== data) invalidArtifact(`invalid ${kind} encoding`);
		lengths[kind] += bytes.length;
		if (lengths[kind] > ARTIFACT_MAX_BYTES[kind]) invalidArtifact(`${kind} exceeds size limit`);
		if (kind === "download") hasDownload = true;
		else (kind === "content" ? content : sources).push(bytes);
	}
	const parsed = payload.safeParse(parseArtifactJson(content, "content"));
	if (!parsed.success) invalidArtifact("invalid content");
	if (parsed.data.kind === "file") {
		if (
			format === "canvas" ||
			!hasDownload ||
			sources.length ||
			parsed.data.bytes !== lengths.download
		)
			invalidArtifact("file metadata and download do not match");
		return locators;
	}
	if (format !== "canvas" || hasDownload) invalidArtifact("inconsistent delivery format");
	if (parsed.data.kind === "app") {
		if (!manifest.safeParse(parseArtifactJson(sources, "sources")).success)
			invalidArtifact("invalid source manifest");
	} else if (sources.length) invalidArtifact("unexpected sources for markup");
	return locators;
}

/** Exported tables have no indexes. Sort only bounded keys, not payloads. The private
 * allowlist is independent of any similarly named table supplied in the ZIP. */
function validateArtifactArchive(src: Database, approved: Database): ArtifactValidation {
	// Dedupe can write session handles. Reject executable archive schema, not just a row.
	if (src.query("SELECT 1 FROM sqlite_master WHERE type = 'trigger' LIMIT 1").get())
		invalidArtifact("unexpected archive trigger");
	const metadataColumns = new Set<string>();
	const required = {
		artifacts: [
			"id",
			"revision",
			"format",
			"resource_key",
			"creator_id",
			"title",
			"description",
			"usage",
			"created_at",
			"updated_at",
			"root_id",
			"narrator_id",
		],
		artifact_chunks: ["artifact_id", "revision", "kind", "part", "data", "created_at"],
	};
	for (const [table, names] of Object.entries(required)) {
		const columns = src
			.query<{ name: string; hidden: number }, []>(`PRAGMA main.table_xinfo(${table})`)
			.all();
		if (table === "artifacts") for (const { name } of columns) metadataColumns.add(name);
		// CTAS emits no FKs. In an edited archive an update cascade could mutate a checked row.
		const keys = src.query<{ on_update: string }, []>(`PRAGMA main.foreign_key_list(${table})`);
		for (const { on_update } of keys.iterate()) {
			if (on_update !== "NO ACTION" && on_update !== "RESTRICT")
				invalidArtifact(`unexpected ${table} update cascade`);
		}
		const info = src
			.query<{ type: string; wr: number }, []>(`PRAGMA main.table_list(${table})`)
			.get();
		if (
			info?.type !== "table" ||
			info.wr !== 0 ||
			columns.some(({ name, hidden }) => hidden || name.toLowerCase() === "rowid") ||
			names.some((name) => !columns.some((column) => column.name === name))
		) {
			// An unusable delivery table does not prevent importing independent session history.
			const checked = src
				.query<{ n: number }, []>("SELECT count(*) AS n FROM main.artifacts")
				.get()!.n;
			return {
				checked,
				invalid: checked,
				issues: [{ id: null, reason: `invalid or missing ${table} table` }],
			};
		}
	}
	src.run("PRAGMA temp_store = FILE");
	const text = (name: string, max: number, min = 1) =>
		`(typeof(${name}) = 'text' AND octet_length(${name}) BETWEEN ${min} AND ${max})`;
	// Do not discard invalid parts of an otherwise valid delivery. NULL sentinels make
	// the whole revision fail validation. Unaddressable/orphan revisions are never copied.
	src.run(`CREATE TEMP TABLE chunk_order AS SELECT artifact_id, revision, rowid AS locator,
		CASE WHEN ${text("kind", 16)} THEN kind END AS kind,
		CASE WHEN typeof(part) = 'integer' AND part BETWEEN 0 AND ${ARTIFACT_MAX_PARTS - 1} THEN part END AS part
		FROM main.artifact_chunks WHERE ${text("artifact_id", 128)} AND ${text("revision", 128)}`);
	src.run("CREATE INDEX temp.chunk_order_key ON chunk_order(artifact_id, revision, kind, part)");
	// SQLite rowids are int64. Read as text so even forged locators survive the JS round trip exactly.
	const parts = src.query<
		ArtifactPart,
		[string, string]
	>(`SELECT CAST(o.locator AS TEXT) AS locator, o.kind, o.part,
		CASE WHEN ${text("c.created_at", 128)} AND ${text("c.data", (ARTIFACT_CHUNK_BYTES * 4) / 3, 0)} THEN c.data END AS data
		FROM temp.chunk_order o JOIN main.artifact_chunks c ON c.rowid = o.locator
		WHERE o.artifact_id = ? AND o.revision = ? ORDER BY o.kind, o.part`);
	const metadata = [
		text("resource_key", 16384),
		text("creator_id", 128),
		text("title", 4096, 0),
		text("description", 65536, 0),
		text("created_at", 128),
		text("updated_at", 128),
		text("usage", 16),
		"usage COLLATE BINARY IN ('temporary','long_term')",
		...["root_id", "narrator_id", "owner_user_id", "tool_call_id", "tool_use_id", "source_hash"]
			.filter((name) => metadataColumns.has(name))
			.map((name) => `(${name} IS NULL OR ${text(name, 1024, 0)})`),
	].join(" AND ");
	const deliveries = src.query<
		{
			locator: string;
			id: string | null;
			revision: string | null;
			format: string | null;
			copies: number;
		},
		[]
	>(`
		WITH bounded AS (SELECT CAST(rowid AS TEXT) AS locator,
			CASE WHEN ${text("id", 128)} THEN id END AS id,
			CASE WHEN ${text("revision", 128)} AND ${metadata} THEN revision END AS revision,
			CASE WHEN ${text("format", 32)} THEN format END AS format FROM main.artifacts)
		SELECT *, count(*) OVER (PARTITION BY id COLLATE BINARY) AS copies FROM bounded`);
	approved.exec(
		"CREATE TABLE deliveries (locator INTEGER PRIMARY KEY); CREATE TABLE chunks (locator INTEGER PRIMARY KEY)",
	);
	const allowDelivery = approved.query("INSERT INTO deliveries VALUES (?)");
	const allowChunk = approved.query("INSERT INTO chunks VALUES (?)");
	const report: ArtifactValidation = { checked: 0, invalid: 0, issues: [] };
	for (const { locator, id, revision, format, copies } of deliveries.iterate()) {
		report.checked++;
		try {
			// Only generated IDs can own deliveries. In particular :kit is reserved for local bundles.
			if (!id || !/^[A-Za-z0-9_-]+$/.test(id) || !revision || !format)
				invalidArtifact("invalid delivery metadata");
			if (copies !== 1) invalidArtifact("duplicate artifact ID");
			if (!ARTIFACT_FORMATS.some((value) => value === format)) invalidArtifact("unknown format");
			const chunks = validateDelivery(format, parts.iterate(id, revision));
			allowDelivery.run(locator);
			for (const chunk of chunks) allowChunk.run(chunk);
		} catch (error) {
			// A SQL, storage, or unexpected validation error must fail the subprocess.
			if (!(error instanceof InvalidArtifactArchiveError)) throw error;
			report.invalid++;
			if (report.issues.length < MAX_ARTIFACT_ISSUES)
				report.issues.push({ id, reason: error.message });
		}
	}
	return report;
}

/** Keep the portable format self-contained and backwards compatible. This runs
 * exclusively in the snapshot subprocess, within the same source read transaction. */
function inlineArtifactKits(out: Database) {
	const read = out.query<{ part: number; data: string }, [string, string, number]>(
		`SELECT part,data FROM src.artifact_chunks WHERE artifact_id=? AND revision=? AND kind='content' ORDER BY part LIMIT ?`,
	);
	const bytesFor = (id: string, revision: string) => {
		const parts: Buffer[] = [];
		let total = 0;
		for (const part of read.iterate(id, revision, ARTIFACT_MAX_PARTS + 1)) {
			if (part.part !== parts.length || part.data.length > (ARTIFACT_CHUNK_BYTES * 4) / 3)
				throw new Error("Invalid private artifact chunk");
			const bytes = Buffer.from(part.data, "base64");
			total += bytes.length;
			if (total > ARTIFACT_MAX_BYTES.content)
				throw new Error("Private artifact exceeds snapshot limit");
			parts.push(bytes);
		}
		return Buffer.concat(parts, total);
	};
	const insert = out.prepare(
		"INSERT INTO main.artifact_chunks (artifact_id,revision,kind,part,data,created_at) VALUES (?,?,'content',?,?,?)",
	);
	for (const row of out
		.query<{ id: string; revision: string; kit_hash: string; updated_at: string }, []>(
			"SELECT id,revision,kit_hash,updated_at FROM src.artifacts WHERE kit_hash IS NOT NULL",
		)
		.iterate()) {
		const raw = JSON.parse(
			new TextDecoder("utf-8", { fatal: true }).decode(bytesFor(row.id, row.revision)),
		);
		const content = payload.parse(restoreKit(raw, bytesFor(KIT_STORAGE_ID, row.kit_hash)));
		const bytes = Buffer.from(JSON.stringify(content));
		if (bytes.length > ARTIFACT_MAX_BYTES.content)
			throw new Error("Private artifact exceeds snapshot limit");
		for (let offset = 0; offset < bytes.length; offset += ARTIFACT_CHUNK_BYTES) {
			insert.run(
				row.id,
				row.revision,
				offset / ARTIFACT_CHUNK_BYTES,
				bytes.subarray(offset, offset + ARTIFACT_CHUNK_BYTES).toString("base64"),
				row.updated_at,
			);
		}
	}
	out.run("UPDATE main.artifacts SET kit_hash=NULL WHERE kit_hash IS NOT NULL");
}

function build(): SnapshotBuildResult {
	const source = process.env[DB_SNAPSHOT_SOURCE_ENV]?.trim();
	const output = process.env[DB_SNAPSHOT_OUTPUT_ENV]?.trim();
	if (!source || !output) return { ok: false, error: "missing snapshot paths" };
	if (process.env[DB_SNAPSHOT_KINDS_ENV] === VALIDATE_ARTIFACTS) {
		try {
			using archive = new Database(source, { readonly: true });
			using approved = new Database(output, { create: true });
			// Disposable allowlist: no journal files left if the verifier is interrupted.
			approved.run("PRAGMA journal_mode = OFF");
			const artifacts = approved.transaction(() => validateArtifactArchive(archive, approved))();
			return { ok: true, artifacts };
		} catch (error) {
			if (error instanceof InvalidArtifactArchiveError)
				return { ok: false, unsafeArchive: true, error: error.message };
			return { ok: false, error: String(error).slice(0, 500) };
		}
	}

	const { all, copied } = selectedTables();
	if (copied.length === 0) return { ok: false, error: "nothing selected" };

	let src: Database | undefined;
	let out: Database | undefined;
	try {
		src = new Database(source, { readonly: true });
		out = new Database(output);
		out.run("PRAGMA journal_mode = WAL");
		out.run("ATTACH DATABASE ? AS src", [source]);
		try {
			// 用 `CREATE TABLE … AS SELECT … WHERE 0` 建表：列名/列序与源库完全一致，
			// 也就不依赖 `sqlite_master` 的 DDL 文本与真实列是否同步。
			// 快照只需要列结构——导入靠主库自己的约束做 `INSERT OR IGNORE`。
			out.transaction(() => {
				for (const table of all) {
					out?.run(`CREATE TABLE main.${table} AS SELECT * FROM src.${table} WHERE 0`);
				}
			})();
			out.transaction(() => {
				captureTombstones(out as Database);
				for (const table of copied) {
					if (table === "narrator_questions") {
						copyOpenForms(out as Database);
						continue;
					}
					if (
						table === "artifact_chunks" &&
						out &&
						(out.query("PRAGMA src.table_info(artifact_chunks)").all() as { name: string }[]).some(
							(column) => column.name === "revision",
						)
					) {
						// Incomplete publications and older revisions pinned by local shares stay local.
						const withKits = out
							.query<{ name: string }, []>("PRAGMA src.table_info(artifacts)")
							.all()
							.some((column) => column.name === "kit_hash");
						// Files on disk (artifacts-files.ts) have no download chunk. The archive is one
						// database file, so leave them out rather than carry a delivery without content.
						out.run(`CREATE TEMP TABLE disk_files AS SELECT a.id FROM src.artifacts a
							WHERE a.format <> 'canvas' AND NOT EXISTS (SELECT 1 FROM src.artifact_chunks c
								WHERE c.artifact_id = a.id AND c.revision = a.revision AND c.kind = 'download')`);
						out.run(`INSERT INTO main.artifact_chunks SELECT c.* FROM src.artifact_chunks c
							JOIN src.artifacts a ON a.id = c.artifact_id AND a.revision = c.revision
							WHERE a.id NOT IN (SELECT id FROM temp.disk_files)
							${withKits ? "AND (a.kit_hash IS NULL OR c.kind <> 'content')" : ""}`);
						if (withKits) inlineArtifactKits(out);
						if (copied.includes("artifacts"))
							out.run("DELETE FROM main.artifacts WHERE id IN (SELECT id FROM temp.disk_files)");
						out.run("DROP TABLE temp.disk_files");
						continue;
					}
					out?.run(`INSERT INTO main.${table} SELECT * FROM src.${table}`);
					if (table === "narrator_tool_calls") fillArchiveToolOutputs(out as Database);
				}
			})();
			out.transaction(() => dropDeletedSessions(out as Database))();
			out.transaction(() => {
				restoreArchiveCounterColumns(out as Database);
				restoreArchiveToolOutputColumn(out as Database);
			})();
			if (copied.includes("narrators") && copied.includes("narrator_context_blobs")) {
				out.transaction(() => fillLegacyContextBlobColumns(out as Database))();
			}
			if (copied.includes("narrators")) {
				out.transaction(() => fillArchiveCounters(out as Database))();
			}
			// Prefix snapshots now live in their own file next to the main database. The archive
			// format is unchanged: they join the main database's (old, draining) rows in the same
			// table. The old table's primary key skips rows present in both during the drain.
			const store = prefixSnapshotStorePath(source);
			if (copied.includes("narrator_text_snapshots") && existsSync(store)) {
				out.run("ATTACH DATABASE ? AS store", [store]);
				try {
					const hasTable = out
						.query(
							"SELECT 1 AS present FROM store.sqlite_master WHERE type = 'table' AND name = 'narrator_text_snapshots'",
						)
						.get();
					if (hasTable)
						out.run(
							`INSERT INTO main.narrator_text_snapshots (sha256, text, byte_size, created_at)
							 SELECT s.sha256, s.text, s.byte_size, s.created_at FROM store.narrator_text_snapshots s
							 WHERE NOT EXISTS (SELECT 1 FROM src.narrator_text_snapshots o WHERE o.sha256 = s.sha256)`,
						);
				} finally {
					out.run("DETACH DATABASE store");
				}
			}
		} finally {
			out.run("DETACH DATABASE src");
		}
		// 让文件的空闲页回收，导出的体积就是数据本身的体积。
		out.run("VACUUM");
		return { ok: true };
	} catch (error) {
		return { ok: false, error: String(error).slice(0, 500) };
	} finally {
		try {
			out?.close();
		} catch {
			// 关闭失败不影响结果判定
		}
		try {
			src?.close();
		} catch {
			// 同上
		}
	}
}

const result = build();
process.stdout.write(JSON.stringify(result));
process.exit(result.ok ? 0 : 1);
