import type { Database } from "bun:sqlite";
import { CANVAS_TOOL_NAMES_SQL, isCanvasToolName } from "../../../shared/gen-ui-tool-policy";
import {
	isNativeModelContextBlock,
	modelTextFromContentBlocks,
} from "../../../shared/native-injection";
import { isBashToolName } from "../agent/tool-name";
import { boundedBodyText, hasBlockStorage, hasBodyRevisions } from "../narrator-bodies";
import {
	RECALL_LIMITS,
	type RecallConversationOptions,
	type RecallMessageInput,
	type RecallMessagePage,
	type RecallOverviewAnchor,
	type RecallOverviewInput,
	type RecallOverviewParticipant,
	type RecallOverviewResult,
	type RecallOverviewSubagent,
	type RecallOverviewToolStat,
	type RecallPagination,
	type RecallSender,
	type RecallToolCallListInput,
	type RecallToolCallListItem,
	type RecallToolCallListResult,
} from "../recall-contract";
import { toolOutputBytesSql, toolOutputSql } from "../tool-output-sql";
import { DbReadError } from "./errors";
import {
	DIALOGUE_TOOLS,
	dialoguePage,
	dialogueQuestionSql,
	dialogueRefScope,
} from "./recall-dialogue-query";
import {
	forkAncestryQuery,
	guardRecallEffectiveRefsQuery,
	recallEffectiveRefsQueries,
	unwrapRecallEffectiveRefsRows,
} from "./recall-effective-refs";
import {
	buildSenderIdsSql,
	buildSenderKindsSql,
	projectRecallSender,
	segmentCompactSql,
	senderKindCaseSql,
} from "./recall-sender";

export { readRecallToolCallPage } from "./recall-tool-page";

/** Input values list_tool_calls' query matches, as SQLite extracts and PG's projection clips them. */
const RECALL_QUERY_INPUT_KEYS = [
	"command",
	"pattern",
	"query",
	"file_path",
	"path",
	"url",
	"question_header",
	"title",
	"description",
] as const;

function escapeLike(value: string): string {
	return value.replace(/[\\%_]/g, "\\$&");
}

const TOOL_SUMMARY_KEYS = [
	"file_path",
	"filePath",
	"path",
	"pattern",
	"command",
	"query",
	"url",
	"mode",
	"title",
	"description",
	"prompt",
	"message",
	"action",
] as const;

function sqliteToolSummarySelects(alias = ""): string {
	const col = alias ? `${alias}.input_json` : "input_json";
	const fields = TOOL_SUMMARY_KEYS.map(
		(key) =>
			`substr(CASE WHEN json_valid(${col}) THEN json_extract(${col}, '$.${key}') END, 1, 512) AS "${key}"`,
	);
	fields.push(
		`substr(CASE WHEN json_valid(${col}) THEN json_extract(${col}, '$.questions[0].header') END, 1, 512) AS question_header`,
	);
	return fields.join(",");
}

export interface RecallToolCallRow {
	tool_use_id: string;
	tool_name: string;
	status: string;
	input_json: string | null;
	output_json: string | null;
	duration_ms: number | null;
	error_message: string | null;
	created_at: string;
	narrator_id: string;
	narrator_title: string | null;
}
export interface RecallConversationSnapshot {
	narrator: { id: string; title: string | null; model: string | null } | null;
	messageMissing: boolean;
	scanTruncated?: boolean;
	rows: {
		inherited?: boolean;
		hasComposerDocument?: boolean;
		triggerMessageId?: string;
		questionMessageId?: string;
		bodyRevision?: number;
		id: string;
		role: string;
		origin: string | null;
		sender?: RecallSender;
		truncated: boolean;
		content_text: string | null;
		created_at: string;
		seq: number;
	}[];
	pagination: RecallPagination;
	tools: {
		tool_use_id: string;
		tool_name: string;
		status: string;
		message_id: string;
		summary: string;
		permissionDecidedBy?: string | null;
		questionStatus?: string | null;
		questionDecidedBy?: string | null;
		answerMessageId?: string | null;
	}[];
}
export interface RecallToolCallDetailInput {
	toolCallId: string;
	narratorId: string | null;
}
export interface RecallConversationInput extends RecallConversationOptions {
	dialogue?: boolean;
	narratorId: string;
	messageId: string | null;
	limit: number;
}
export const RECALL_DETAIL_BYTES = 40 * 1024 * 1024;
export const RECALL_CONVERSATION_INPUT_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 128 * 1024;
function check(signal?: AbortSignal, deadlineAt = Number.POSITIVE_INFINITY) {
	if (signal?.aborted) throw new DbReadError("DB_READ_ABORTED", "Recall read cancelled");
	if (Date.now() >= deadlineAt)
		throw new DbReadError("DB_READ_TASK_TIMEOUT", "Recall read deadline expired");
}
function budget(bytes: number, maximum: number) {
	if (!Number.isSafeInteger(bytes) || bytes > maximum)
		throw new DbReadError("DB_READ_BUDGET", "Recall source exceeds its byte budget");
}
function textColumn(
	database: Database,
	id: string,
	column: "input_json" | "output_json",
	remainingBytes: number,
	signal?: AbortSignal,
	deadlineAt?: number,
): string | null {
	check(signal, deadlineAt);
	const value = column === "output_json" ? toolOutputSql() : column;
	const sizes = database.prepare(
		`SELECT octet_length(${value}) AS bytes FROM narrator_tool_calls WHERE id = ? LIMIT 1`,
	);
	let size: number | null;
	try {
		size = (sizes.get(id) as { bytes: number | null } | null)?.bytes ?? null;
	} finally {
		sizes.finalize();
	}
	if (size === null) return null;
	budget(size, remainingBytes);
	const chunks = database.prepare(
		`SELECT substr(CAST(${value} AS BLOB), ?, ?) AS chunk FROM narrator_tool_calls WHERE id = ? LIMIT 1`,
	);
	const decoder = new TextDecoder();
	const parts: string[] = [];
	try {
		for (let offset = 1; offset <= size; offset += CHUNK_BYTES) {
			check(signal, deadlineAt);
			const row = chunks.get(offset, CHUNK_BYTES, id) as { chunk: Uint8Array };
			parts.push(decoder.decode(row.chunk, { stream: true }));
		}
		parts.push(decoder.decode());
		return parts.join("");
	} finally {
		chunks.finalize();
	}
}
export function readRecallToolCallDetail(
	database: Database,
	input: RecallToolCallDetailInput,
	signal?: AbortSignal,
	deadlineAt = Date.now() + 30_000,
): RecallToolCallRow | null {
	check(signal, deadlineAt);
	return database.transaction(() => {
		const sizes = database.prepare(
			`SELECT tc.id, coalesce(octet_length(tc.tool_use_id),0) + coalesce(octet_length(tc.tool_name),0) + coalesce(octet_length(tc.status),0) + coalesce(octet_length(tc.error_message),0) + coalesce(octet_length(tc.created_at),0) + coalesce(octet_length(tc.narrator_id),0) + coalesce(octet_length(n.title),0) + coalesce(octet_length(tc.input_json),0) + coalesce(${toolOutputBytesSql("tc")},0) + 1024 AS bytes FROM narrator_tool_calls tc JOIN narrators n ON n.id = tc.narrator_id WHERE tc.tool_use_id = ? ${input.narratorId === null ? "" : "AND tc.narrator_id = ?"} LIMIT 1`,
		);
		let source: { id: string; bytes: number } | null;
		try {
			source = sizes.get(
				...(input.narratorId === null ? [input.toolCallId] : [input.toolCallId, input.narratorId]),
			) as typeof source;
		} finally {
			sizes.finalize();
		}
		if (!source) return null;
		budget(source.bytes, RECALL_DETAIL_BYTES);
		const query = database.prepare(
			`SELECT tc.id, tc.tool_use_id, tc.tool_name, tc.status, tc.duration_ms, tc.error_message, tc.created_at, tc.narrator_id, n.title AS narrator_title FROM narrator_tool_calls tc JOIN narrators n ON n.id = tc.narrator_id WHERE tc.id = ? LIMIT 1`,
		);
		let row: (Omit<RecallToolCallRow, "input_json" | "output_json"> & { id: string }) | null;
		try {
			row = query.get(source.id) as typeof row;
		} finally {
			query.finalize();
		}
		if (!row) return null;
		const metadataBytes = Buffer.byteLength(JSON.stringify(row)) + 1024;
		budget(metadataBytes, RECALL_DETAIL_BYTES);
		const input_json = textColumn(
			database,
			row.id,
			"input_json",
			RECALL_DETAIL_BYTES - metadataBytes,
			signal,
			deadlineAt,
		);
		const output_json = textColumn(
			database,
			row.id,
			"output_json",
			RECALL_DETAIL_BYTES - metadataBytes - Buffer.byteLength(input_json ?? ""),
			signal,
			deadlineAt,
		);
		const { id: _id, ...metadata } = row;
		return { ...metadata, input_json, output_json };
	})();
}
export interface RecallQuery {
	sql: string;
	params: (string | number | null)[];
}
type QueryRows = Record<string, unknown>[];

/** One query plan, driven synchronously in SQLite's Worker and asynchronously on PG. */
export function* recallConversationQueries(
	input: RecallConversationInput,
	postgres = false,
): Generator<RecallQuery, RecallConversationSnapshot, QueryRows> {
	const query = (sql: string, params: RecallQuery["params"] = []): RecallQuery => {
		let i = 0;
		return { sql: postgres ? sql.replace(/\?/g, () => `$${++i}`) : sql, params };
	};
	const narratorSource = (yield query(
		`SELECT id, CASE WHEN octet_length(title) <= 262144 THEN title END AS title, CASE WHEN octet_length(model) <= 262144 THEN model END AS model, coalesce(octet_length(title),0) + coalesce(octet_length(model),0) AS source_bytes, fork_message_id FROM narrators WHERE id = ? LIMIT 1`,
		[input.narratorId],
	))[0];
	if (narratorSource) budget(Number(narratorSource.source_bytes), 256 * 1024);
	const narrator = narratorSource
		? { id: narratorSource.id, title: narratorSource.title, model: narratorSource.model }
		: null;
	const result: RecallConversationSnapshot = {
		narrator: (narrator as unknown as RecallConversationSnapshot["narrator"]) ?? null,
		messageMissing: false,
		rows: [],
		tools: [],
		pagination: { hasOlder: false, hasNewer: false, olderCursor: null, newerCursor: null },
	};
	if (!narrator) return result;
	budget(Buffer.byteLength(JSON.stringify(narrator)), 256 * 1024);
	const refs = yield* recallEffectiveRefsQueries(input.narratorId, postgres);
	let lineageIds = refs.lineageIds.length ? [...refs.lineageIds] : [input.narratorId];
	if (refs.ownOnly && narratorSource.fork_message_id) {
		const forkRows = yield forkAncestryQuery(input.narratorId, postgres);
		const extra = forkRows
			.map((row) => String(row.id ?? ""))
			.filter((id) => id.length > 0 && !lineageIds.includes(id));
		if (extra.length) lineageIds = [...lineageIds, ...extra];
	}
	const lineagePlaceholders = lineageIds.map(() => "?").join(",");
	const params: RecallQuery["params"] = refs.ownOnly ? [input.narratorId] : [];
	const where = refs.ownOnly
		? ["r.narrator_id = ?", "(SELECT valid FROM recall_lineage_guard)"]
		: ["1 = 1"];
	const refSource = refs.ownOnly ? "narrator_message_refs" : "effective_recall_refs";
	if (input.roles) {
		where.push(`m.role IN (${input.roles.map(() => "?").join(",")})`);
		params.push(...input.roles);
	}
	if (input.origins) {
		const known = input.origins.filter((origin) => origin !== "unknown");
		const terms = known.length ? [`m.origin IN (${known.map(() => "?").join(",")})`] : [];
		params.push(...known);
		if (input.origins.includes("unknown")) terms.push("m.origin IS NULL");
		where.push(`(${terms.join(" OR ")})`);
	}
	if (input.senderKinds) {
		const senderKindsSql = buildSenderKindsSql(input.senderKinds);
		if (senderKindsSql) where.push(senderKindsSql);
	}
	if (input.senderIds) {
		const senderIds = buildSenderIdsSql(input.senderIds);
		if (senderIds) {
			where.push(senderIds.sql);
			params.push(...senderIds.params);
		}
	}
	if (input.toolNames?.length || input.onlyWithTools) {
		const toolClause = input.toolNames?.length
			? ` AND tc.tool_name IN (${input.toolNames.map(() => "?").join(",")})`
			: "";
		where.push(
			`EXISTS (SELECT 1 FROM narrator_tool_calls tc WHERE tc.message_id = m.id AND tc.narrator_id IN (${lineagePlaceholders})${toolClause})`,
		);
		params.push(...lineageIds);
		if (input.toolNames?.length) params.push(...input.toolNames);
	}
	if (input.createdFrom) {
		where.push("m.created_at >= ?");
		params.push(input.createdFrom);
	}
	if (input.createdTo) {
		where.push("m.created_at <= ?");
		params.push(input.createdTo);
	}
	const senderJoins = [
		"LEFT JOIN users su ON su.id = m.created_by",
		"LEFT JOIN narrators san ON san.id = COALESCE(m.author_narrator_id, m.narrator_id)",
	];
	const senderColumns = [
		"m.created_by AS sender_created_by",
		"su.username AS sender_creator_name",
		"m.author_narrator_id AS sender_author_narrator_id",
		"m.narrator_id AS sender_owner_narrator_id",
		"san.title AS sender_author_title",
		`${segmentCompactSql("m")} AS sender_segment_compact`,
	];
	const scope = `FROM ${refSource} r JOIN narrator_messages m ON m.id = r.message_id WHERE ${where.join(" AND ")}`;
	const selectScope = `FROM ${refSource} r JOIN narrator_messages m ON m.id = r.message_id ${senderJoins.join(" ")} WHERE ${where.join(" AND ")}`;
	const columns = `m.id, m.role, m.origin, ${postgres ? "substr(m.content_text, 1, 501)" : "substr(CAST(m.content_text AS BLOB), 1, 2004)"} AS content_prefix, ${postgres ? "length(m.content_text) > 500" : "length(CAST(m.content_text AS BLOB)) > 2004"} AS truncated, m.created_at, r.seq, ${senderColumns.join(", ")}`;
	function* effectiveQuery(
		selectSql: string,
		tailParams: RecallQuery["params"] = [],
		orderBy?: string,
	): Generator<RecallQuery, QueryRows, QueryRows> {
		const guarded = guardRecallEffectiveRefsQuery(refs, selectSql, tailParams, orderBy);
		return unwrapRecallEffectiveRefsRows(yield query(guarded.sql, guarded.params));
	}
	const select = (
		extra: string,
		order: string,
		count: number,
		values: RecallQuery["params"] = [],
	) =>
		effectiveQuery(
			`SELECT ${columns} ${selectScope} ${extra} ORDER BY r.seq ${order}, r.message_id ${order} LIMIT ?`,
			[...params, ...values, count],
			`seq ${order}, id ${order}`,
		);
	const cursorOf = (row: Record<string, unknown>) => ({
		seq: Number(row.seq),
		messageId: String(row.id),
	});
	const tuple = (row: Record<string, unknown>): RecallQuery["params"] => [
		Number(row.seq),
		String(row.id),
	];
	const direction = input.direction ?? (input.messageId ? "around" : "older");
	let rows: QueryRows;
	let anchor: QueryRows[number] | undefined;
	if (direction === "around") {
		anchor = (yield* effectiveQuery(
			`SELECT seq, message_id AS id FROM ${refSource} WHERE ${refs.ownOnly ? "narrator_id = ? AND (SELECT valid FROM recall_lineage_guard) AND " : ""}message_id = ? LIMIT 1`,
			refs.ownOnly ? [input.narratorId, input.messageId] : [input.messageId],
		))[0];
		if (!anchor) return { ...result, messageMissing: true };
	}
	if (input.dialogue) {
		const ownOnly = Boolean(refs.ownOnly);
		const page = yield* dialoguePage(
			input,
			postgres,
			ownOnly,
			lineageIds,
			where.join(" AND "),
			params,
			effectiveQuery,
			anchor && cursorOf(anchor),
		);
		result.pagination = page.pagination;
		if (page.scanTruncated) result.scanTruncated = true;
		if (!page.ids.length) return result;
		// Only hydrate the selected page. Re-check scope, the captured lineage and the
		// visibility of each link in the same statement that returns its target id.
		rows = yield* effectiveQuery(
			`SELECT ${columns}, m.body_revision,
				(m.composer_document IS NOT NULL) AS has_composer_document,
				(SELECT t.trigger_message_id FROM narrator_turns t
				WHERE t.id = m.turn_id AND t.narrator_id IN (${lineagePlaceholders})
				AND EXISTS (SELECT 1 FROM ${dialogueRefScope(ownOnly)} AND r.message_id = t.trigger_message_id)) AS trigger_message_id,
				CASE WHEN m.role = 'user' THEN ${dialogueQuestionSql(ownOnly, lineagePlaceholders)} END AS question_message_id
			${selectScope} AND r.message_id IN (${page.ids.map(() => "?").join(",")})`,
			[...lineageIds, ...lineageIds, ...params, ...page.ids],
			"seq ASC, id ASC",
		);
		if (rows.length !== page.ids.length || rows.some((row, i) => row.id !== page.ids[i]))
			throw new DbReadError("DB_READ_PROTOCOL", "Dialogue changed during read; retry Recall");
	} else if (anchor) {
		const before = yield* select(
			"AND (r.seq, r.message_id) < (?, ?)",
			"DESC",
			Math.floor(input.limit / 2),
			tuple(anchor),
		);
		const after = yield* select(
			"AND (r.seq, r.message_id) >= (?, ?)",
			"ASC",
			input.limit - before.length,
			tuple(anchor),
		);
		if (before.length + after.length < input.limit) {
			const tail = before.length ? before[before.length - 1] : anchor;
			before.push(
				...(yield* select(
					"AND (r.seq, r.message_id) < (?, ?)",
					"DESC",
					input.limit - before.length - after.length,
					tuple(tail),
				)),
			);
		}
		rows = [...before.reverse(), ...after];
	} else {
		const newer = direction === "newer";
		const cursor = input.cursor;
		rows = yield* select(
			cursor === undefined
				? ""
				: typeof cursor === "number"
					? `AND r.seq ${newer ? ">" : "<"} ?`
					: `AND (r.seq, r.message_id) ${newer ? ">" : "<"} (?, ?)`,
			newer ? "ASC" : "DESC",
			input.limit,
			cursor === undefined
				? []
				: typeof cursor === "number"
					? [cursor]
					: [cursor.seq, cursor.messageId],
		);
		if (!newer) rows.reverse();
	}
	result.rows = rows.map(
		({
			content_prefix,
			sender_created_by,
			sender_creator_name,
			sender_author_narrator_id,
			sender_owner_narrator_id,
			sender_author_title,
			sender_segment_compact,
			body_revision,
			has_composer_document,
			trigger_message_id,
			question_message_id,
			...row
		}) => {
			const chars = Array.from(
				typeof content_prefix === "string"
					? content_prefix
					: content_prefix instanceof Uint8Array
						? new TextDecoder().decode(content_prefix)
						: "",
			);
			const sender = projectRecallSender({
				role: String(row.role),
				origin: (row.origin as string | null | undefined) ?? null,
				createdBy: (sender_created_by as string | null | undefined) ?? null,
				creatorName: (sender_creator_name as string | null | undefined) ?? null,
				authorNarratorId: (sender_author_narrator_id as string | null | undefined) ?? null,
				ownerNarratorId: (sender_owner_narrator_id as string | null | undefined) ?? null,
				authorTitle:
					(sender_author_title as string | null | undefined) ??
					(narrator.title as string | null | undefined) ??
					null,
				isSegmentCompact: Boolean(sender_segment_compact),
			});
			return {
				...row,
				...(input.dialogue
					? {
							inherited: sender_owner_narrator_id !== input.narratorId,
							hasComposerDocument: Boolean(has_composer_document),
							bodyRevision: Number(body_revision),
							...(trigger_message_id ? { triggerMessageId: String(trigger_message_id) } : {}),
							...(question_message_id ? { questionMessageId: String(question_message_id) } : {}),
						}
					: {}),
				content_text: content_prefix == null ? null : chars.slice(0, 500).join(""),
				origin: row.origin ?? null,
				sender,
				seq: Number(row.seq),
				truncated: Boolean(row.truncated) || chars.length > 500,
			};
		},
	) as RecallConversationSnapshot["rows"];
	if (!rows.length) return result;
	if (input.dialogue) {
		if (!input.includeToolCalls) return result;
		const ids = result.rows.map((row) => row.id);
		const refScope = dialogueRefScope(Boolean(refs.ownOnly));
		// No outputs, question bodies, answers, plans or UI source in a dialogue preview.
		// PG's existing projection worker extracts the same keys from bounded TEXT input.
		const smallInput = `(tc.tool_name = 'AskUserQuestion' OR tc.tool_name IN ${CANVAS_TOOL_NAMES_SQL}) AND octet_length(tc.input_json) <= 16384`;
		const summary = postgres
			? `CASE WHEN ${smallInput} THEN tc.input_json END AS recall_summary_input, FALSE AS recall_summary_oversized`
			: `CASE WHEN ${smallInput} THEN CASE WHEN json_valid(tc.input_json) THEN substr(json_extract(tc.input_json, '$.questions[0].header'), 1, 100) END END AS question_header,
			   CASE WHEN ${smallInput} THEN CASE WHEN json_valid(tc.input_json) THEN substr(json_extract(tc.input_json, '$.action'), 1, 48) END END AS action`;
		// Drive the join from page ids so SQLite probes the message index, not every
		// tool ever run by the narrator. The guard orders the final bounded result.
		const tools = yield* effectiveQuery(
			`WITH page(message_id) AS (VALUES ${ids.map(() => "(?)").join(",")})
			SELECT tc.tool_use_id, tc.tool_name, tc.status, tc.message_id, tc.created_at, tc.id,
				tc.permission_decided_by, q.status AS question_status, q.decided_by AS question_decided_by,
				q.answer_message_id, ${summary}
			FROM page CROSS JOIN narrator_tool_calls tc
			LEFT JOIN narrator_questions q ON q.tool_call_id = tc.id AND q.narrator_id = tc.narrator_id
				AND ((q.answer_message_id IS NULL AND q.narrator_id = ? AND q.status IN ('open','withdrawn')) OR EXISTS (
					SELECT 1 FROM ${refScope} AND r.message_id = q.answer_message_id))
			WHERE tc.message_id = page.message_id AND tc.narrator_id IN (${lineagePlaceholders})
				AND tc.tool_name IN (${DIALOGUE_TOOLS})
				AND EXISTS (SELECT 1 FROM ${refScope} AND r.message_id = tc.message_id)
			LIMIT 128`,
			[...ids, input.narratorId, ...lineageIds],
			"created_at, id",
		);
		if (tools.length === 128)
			throw new DbReadError(
				"DB_READ_BUDGET",
				"Too many dialogue interactions; request a smaller page",
			);
		result.tools = tools.map((tool) => {
			const name = String(tool.tool_name);
			return {
				tool_use_id: String(tool.tool_use_id),
				tool_name: name,
				status: String(tool.status),
				message_id: String(tool.message_id),
				summary:
					isCanvasToolName(name) && tool.action
						? `Canvas ${String(tool.action).slice(0, 48)}`
						: getToolCallSummary(name, { questions: [{ header: tool.question_header }] }).slice(
								0,
								80,
							),
				permissionDecidedBy: tool.permission_decided_by as string | null,
				questionStatus: tool.question_status as string | null,
				questionDecidedBy: tool.question_decided_by as string | null,
				answerMessageId: tool.answer_message_id as string | null,
			};
		});
		budget(Buffer.byteLength(JSON.stringify(result)), 4 * 1024 * 1024);
		return result;
	}
	const first = rows[0],
		last = rows[rows.length - 1];
	result.pagination = {
		hasOlder:
			(yield* effectiveQuery(`SELECT 1 ${scope} AND (r.seq, r.message_id) < (?, ?) LIMIT 1`, [
				...params,
				...tuple(first),
			])).length > 0,
		hasNewer:
			(yield* effectiveQuery(`SELECT 1 ${scope} AND (r.seq, r.message_id) > (?, ?) LIMIT 1`, [
				...params,
				...tuple(last),
			])).length > 0,
		olderCursor: cursorOf(first),
		newerCursor: cursorOf(last),
	};
	const shouldIncludeTools = Boolean(
		input.includeToolCalls || input.toolNames?.length || input.onlyWithTools,
	);
	if (!shouldIncludeTools) return result;
	const ids = result.rows.map((row) => row.id);
	const toolNameFilter = input.toolNames?.length
		? ` AND tool_name IN (${input.toolNames.map(() => "?").join(",")})`
		: "";
	const toolScope = `FROM narrator_tool_calls WHERE narrator_id IN (${lineagePlaceholders}) AND message_id IN (${ids.map(() => "?").join(",")}) AND NOT is_internal${toolNameFilter}`;
	const toolScopeParams: RecallQuery["params"] = [
		...lineageIds,
		...ids,
		...(input.toolNames ?? []),
	];
	const admission = (yield query(
		`SELECT count(*) AS count, coalesce(sum(bytes),0) AS bytes, coalesce(max(metadata_bytes),0) AS max_metadata_bytes FROM (SELECT coalesce(octet_length(input_json${postgres ? "::text" : ""}),0) + octet_length(tool_use_id) + octet_length(tool_name) + octet_length(status) AS bytes, octet_length(tool_use_id) + octet_length(tool_name) + octet_length(status) AS metadata_bytes ${toolScope} LIMIT 10001) AS tool_sizes`,
		toolScopeParams,
	))[0];
	if (Number(admission.count) > 10000)
		throw new DbReadError("DB_READ_BUDGET", "Recall tool count exceeds its source budget");
	budget(Number(admission.bytes), RECALL_CONVERSATION_INPUT_BYTES);
	budget(Number(admission.max_metadata_bytes), 4096);
	const fieldsSql = sqliteToolSummarySelects();
	let time = "",
		id = "",
		resultBytes = Buffer.byteLength(JSON.stringify(result));
	const toolMetadataColumns = [
		"id",
		"created_at",
		"tool_use_id",
		"tool_name",
		"status",
		"message_id",
	];
	const pgBatchAllowed = `sum(bytes) OVER () <= ${RECALL_CONVERSATION_INPUT_BYTES} AND max(metadata_bytes) OVER () <= 4096`;
	while (true) {
		const tools = yield query(
			postgres
				? `WITH tool_batch AS (SELECT id, created_at, tool_use_id, tool_name, status, message_id, input_json::text AS raw, coalesce(octet_length(input_json::text),0) AS bytes, ${toolMetadataColumns.map((column) => `coalesce(octet_length(${column}),0)`).join(" + ")} AS metadata_bytes ${toolScope} AND (created_at, id) > (?, ?) ORDER BY created_at, id LIMIT 128) SELECT ${toolMetadataColumns.map((column) => `CASE WHEN ${pgBatchAllowed} THEN ${column} END AS ${column}`).join(",")}, CASE WHEN ${pgBatchAllowed} THEN raw END AS recall_summary_input, NOT (${pgBatchAllowed}) AS recall_summary_oversized FROM tool_batch ORDER BY created_at, id`
				: `SELECT id, created_at, tool_use_id, tool_name, status, message_id, ${fieldsSql} ${toolScope} AND (created_at, id) > (?, ?) ORDER BY created_at, id LIMIT 128`,
			[...toolScopeParams, time, id],
		);
		for (const tool of tools) {
			const item = {
				tool_use_id: String(tool.tool_use_id),
				tool_name: String(tool.tool_name),
				status: String(tool.status),
				message_id: String(tool.message_id),
				summary: getToolCallSummary(String(tool.tool_name), {
					...tool,
					questions: [{ header: tool.question_header }],
				}).slice(0, 80),
			};
			resultBytes += Buffer.byteLength(JSON.stringify(item)) + 1;
			budget(resultBytes, 4 * 1024 * 1024);
			result.tools.push(item);
		}
		if (tools.length < 128) break;
		time = String(tools[tools.length - 1].created_at);
		id = String(tools[tools.length - 1].id);
	}
	return result;
}

export function readRecallConversation(
	database: Database,
	input: RecallConversationInput,
	signal?: AbortSignal,
	deadlineAt = Date.now() + 30000,
): RecallConversationSnapshot {
	return database.transaction(() => {
		const plan = recallConversationQueries(input, false);
		let step = plan.next();
		while (!step.done) {
			check(signal, deadlineAt);
			const statement = database.prepare(step.value.sql);
			let rows: QueryRows;
			try {
				rows = statement.all(...step.value.params) as QueryRows;
			} finally {
				statement.finalize();
			}
			step = plan.next(rows);
		}
		check(signal, deadlineAt);
		return step.value;
	})();
}

export function readRecallMessage(
	database: Database,
	input: RecallMessageInput,
	signal?: AbortSignal,
	deadlineAt = Date.now() + 30000,
): RecallMessagePage | null {
	check(signal, deadlineAt);
	return database.transaction(() => {
		const plan = recallEffectiveRefsQueries(input.narratorId);
		let step = plan.next();
		while (!step.done) {
			check(signal, deadlineAt);
			const statement = database.prepare(step.value.sql);
			try {
				step = plan.next(statement.all(...step.value.params) as QueryRows);
			} finally {
				statement.finalize();
			}
		}
		const refs = step.value;
		let lineageIds = refs.lineageIds.length ? [...refs.lineageIds] : [input.narratorId];
		if (refs.ownOnly) {
			const fq = forkAncestryQuery(input.narratorId, false);
			const fRows = database.query(fq.sql).all(...fq.params) as Record<string, unknown>[];
			const extra = fRows
				.map((row) => String(row.id ?? ""))
				.filter((id) => id.length > 0 && !lineageIds.includes(id));
			if (extra.length) lineageIds = [...lineageIds, ...extra];
		}
		const senderJoins = [
			"LEFT JOIN users su ON su.id = m.created_by",
			"LEFT JOIN narrators san ON san.id = COALESCE(m.author_narrator_id, m.narrator_id)",
		];
		const senderCols = [
			"m.created_by AS senderCreatedBy",
			"su.username AS senderCreatorName",
			"m.author_narrator_id AS senderAuthorNarratorId",
			"m.narrator_id AS senderOwnerNarratorId",
			"san.title AS senderAuthorTitle",
			`${segmentCompactSql("m")} AS senderSegmentCompact`,
		];
		const rawRow = database
			.query(
				`${refs.cte} SELECT m.id AS messageId, n.id AS narratorId, n.title AS narratorTitle, m.role, m.origin, m.created_at AS createdAt, r.seq, ${hasBodyRevisions(database) ? "m.body_revision" : "0"} AS bodyRevision, ${senderCols.join(", ")} FROM effective_recall_refs r JOIN narrator_messages m ON m.id = r.message_id JOIN narrators n ON n.id = ? ${senderJoins.join(" ")} WHERE r.message_id = ? LIMIT 1`,
			)
			.get(...refs.params, input.narratorId, input.messageId) as Record<string, unknown> | null;
		if (!rawRow) return null;
		const raw = boundedBodyText(database, input.messageId, hasBlockStorage(database), {
			maxBytes: RECALL_DETAIL_BYTES,
		});
		if (raw === undefined)
			throw new DbReadError(
				"DB_READ_BUDGET",
				"Recall body unavailable or exceeds its source budget",
			);
		check(signal, deadlineAt);
		let blocks: unknown;
		try {
			blocks = JSON.parse(raw);
		} catch {
			throw new DbReadError("DB_READ_PROTOCOL", "Recall body is not valid stored JSON");
		}
		if (!Array.isArray(blocks))
			throw new DbReadError("DB_READ_PROTOCOL", "Recall body is not a content-block array");
		const omittedBlocks: string[] = [];
		for (const value of blocks) {
			const block = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
			if (
				!(block.type === "text" && typeof block.text === "string") &&
				!isNativeModelContextBlock(block)
			)
				omittedBlocks.push(String(block.type ?? "unknown"));
		}
		const text = Array.from(modelTextFromContentBlocks(blocks));
		const end = Math.min(text.length, input.offset + input.maxChars);
		const rawTools = database
			.query(
				`SELECT tool_use_id AS toolUseId, tool_name AS toolName, status, ${sqliteToolSummarySelects()} FROM narrator_tool_calls WHERE narrator_id IN (${lineageIds.map(() => "?").join(",")}) AND message_id = ? AND NOT is_internal ORDER BY created_at, id LIMIT 10001`,
			)
			.all(...lineageIds, input.messageId) as Record<string, unknown>[];
		if (rawTools.length > 10000)
			throw new DbReadError("DB_READ_BUDGET", "Recall message tool count exceeds budget");
		const tools: NonNullable<RecallMessagePage["toolCalls"]> = rawTools.map((tool) => ({
			toolUseId: String(tool.toolUseId),
			toolName: String(tool.toolName),
			status: String(tool.status),
			summary: getToolCallSummary(String(tool.toolName), {
				...tool,
				questions: [{ header: tool.question_header }],
			}).slice(0, 80),
		}));
		const sender = projectRecallSender({
			role: String(rawRow.role),
			origin: (rawRow.origin as string | null | undefined) ?? null,
			createdBy: (rawRow.senderCreatedBy as string | null | undefined) ?? null,
			creatorName: (rawRow.senderCreatorName as string | null | undefined) ?? null,
			authorNarratorId: (rawRow.senderAuthorNarratorId as string | null | undefined) ?? null,
			ownerNarratorId: (rawRow.senderOwnerNarratorId as string | null | undefined) ?? null,
			authorTitle:
				(rawRow.senderAuthorTitle as string | null | undefined) ??
				(rawRow.narratorTitle as string | null | undefined) ??
				null,
			isSegmentCompact: Boolean(rawRow.senderSegmentCompact),
		});
		const result: RecallMessagePage = {
			messageId: String(rawRow.messageId),
			narratorId: String(rawRow.narratorId),
			narratorTitle: (rawRow.narratorTitle as string | null) ?? null,
			role: String(rawRow.role),
			origin: (rawRow.origin as string | null) ?? null,
			sender,
			createdAt: String(rawRow.createdAt),
			seq: Number(rawRow.seq),
			bodyRevision: Number(rawRow.bodyRevision),
			text: text.slice(input.offset, end).join(""),
			offset: input.offset,
			totalChars: text.length,
			hasMore: end < text.length,
			nextOffset: end < text.length ? end : null,
			omittedBlocks,
			toolCalls: tools,
		};
		budget(Buffer.byteLength(JSON.stringify(result)), 512 * 1024);
		check(signal, deadlineAt);
		return result;
	})();
}

/** Generator query plan for list_tool_calls (SQLite Worker + PG async). */
export function* recallToolCallListQueries(
	input: RecallToolCallListInput,
	postgres = false,
): Generator<RecallQuery, RecallToolCallListResult, QueryRows> {
	const query = (sql: string, params: RecallQuery["params"] = []): RecallQuery => {
		let i = 0;
		return { sql: postgres ? sql.replace(/\?/g, () => `$${++i}`) : sql, params };
	};
	const narratorSource = (yield query(
		"SELECT id, CASE WHEN octet_length(title) <= 262144 THEN title END AS title, CASE WHEN octet_length(model) <= 262144 THEN model END AS model, coalesce(octet_length(title),0) + coalesce(octet_length(model),0) AS source_bytes FROM narrators WHERE id = ? LIMIT 1",
		[input.narratorId],
	))[0];
	if (narratorSource) budget(Number(narratorSource.source_bytes), 256 * 1024);
	const narrator = narratorSource
		? {
				id: String(narratorSource.id),
				title: (narratorSource.title as string | null) ?? null,
				model: (narratorSource.model as string | null) ?? null,
			}
		: null;
	if (!narrator) return { narrator: null, items: [], hasMore: false, nextCursor: null };
	const refs = yield* recallEffectiveRefsQueries(input.narratorId, postgres);
	let lineageIds = refs.lineageIds.length ? [...refs.lineageIds] : [input.narratorId];
	if (refs.ownOnly) {
		const forkRows = yield forkAncestryQuery(input.narratorId, postgres);
		const extra = forkRows
			.map((row) => String(row.id ?? ""))
			.filter((id) => id.length > 0 && !lineageIds.includes(id));
		if (extra.length) lineageIds = [...lineageIds, ...extra];
	}
	const refSource = refs.ownOnly ? "narrator_message_refs" : "effective_recall_refs";
	const where: string[] = [
		`tc.narrator_id IN (${lineageIds.map(() => "?").join(",")})`,
		...(refs.ownOnly ? ["r.narrator_id = ?", "(SELECT valid FROM recall_lineage_guard)"] : []),
	];
	const params: RecallQuery["params"] = [
		...lineageIds,
		...(refs.ownOnly ? [input.narratorId] : []),
	];
	if (input.toolNames?.length) {
		where.push(`tc.tool_name IN (${input.toolNames.map(() => "?").join(",")})`);
		params.push(...input.toolNames);
	}
	if (input.toolStatuses?.length) {
		where.push(`tc.status IN (${input.toolStatuses.map(() => "?").join(",")})`);
		params.push(...input.toolStatuses);
	}
	if (input.path) {
		const like = `%${escapeLike(input.path.toLowerCase())}%`;
		where.push(
			"(lower(coalesce(tc.resolved_file_path, '')) LIKE ? ESCAPE '\\' OR lower(coalesce(tc.canonical_file_path, '')) LIKE ? ESCAPE '\\')",
		);
		params.push(like, like);
	}
	let directMatch: string | null = null;
	const directParams: RecallQuery["params"] = [];
	if (input.query) {
		const like = `%${escapeLike(input.query.toLowerCase())}%`;
		const qTerms = [
			"lower(tc.tool_name) LIKE ? ESCAPE '\\'",
			"lower(coalesce(tc.error_message, '')) LIKE ? ESCAPE '\\'",
		];
		qTerms.push("lower(coalesce(tc.resolved_file_path, '')) LIKE ? ESCAPE '\\'");
		params.push(like, like, like);
		if (!postgres) {
			qTerms.push(
				"lower(coalesce(substr(CASE WHEN json_valid(tc.input_json) THEN json_extract(tc.input_json, '$.command') END, 1, 512), '')) LIKE ? ESCAPE '\\'",
				"lower(coalesce(substr(CASE WHEN json_valid(tc.input_json) THEN json_extract(tc.input_json, '$.pattern') END, 1, 512), '')) LIKE ? ESCAPE '\\'",
				"lower(coalesce(substr(CASE WHEN json_valid(tc.input_json) THEN json_extract(tc.input_json, '$.query') END, 1, 512), '')) LIKE ? ESCAPE '\\'",
				"lower(coalesce(substr(CASE WHEN json_valid(tc.input_json) THEN json_extract(tc.input_json, '$.file_path') END, 1, 512), '')) LIKE ? ESCAPE '\\'",
				"lower(coalesce(substr(CASE WHEN json_valid(tc.input_json) THEN json_extract(tc.input_json, '$.path') END, 1, 512), '')) LIKE ? ESCAPE '\\'",
				"lower(coalesce(substr(CASE WHEN json_valid(tc.input_json) THEN json_extract(tc.input_json, '$.url') END, 1, 512), '')) LIKE ? ESCAPE '\\'",
				"lower(coalesce(substr(CASE WHEN json_valid(tc.input_json) THEN json_extract(tc.input_json, '$.questions[0].header') END, 1, 512), '')) LIKE ? ESCAPE '\\'",
				"lower(coalesce(substr(CASE WHEN json_valid(tc.input_json) THEN json_extract(tc.input_json, '$.title') END, 1, 512), '')) LIKE ? ESCAPE '\\'",
				"lower(coalesce(substr(CASE WHEN json_valid(tc.input_json) THEN json_extract(tc.input_json, '$.description') END, 1, 512), '')) LIKE ? ESCAPE '\\'",
			);
			params.push(like, like, like, like, like, like, like, like, like);
			where.push(`(${qTerms.join(" OR ")})`);
		} else {
			// Whole-text LIKE only prefilters: JSON keys match it too, so rows that only match
			// that way are kept when one of the SQLite-searched input values matches.
			directMatch = `(${qTerms.join(" OR ")})`;
			directParams.push(like, like, like);
			where.push(
				`(${directMatch} OR (octet_length(tc.input_json::text) <= 16384 AND lower(coalesce(tc.input_json::text, '')) LIKE ? ESCAPE '\\'))`,
			);
			params.push(like);
		}
	}
	if (input.createdFrom) {
		where.push("tc.created_at >= ?");
		params.push(input.createdFrom);
	}
	if (input.createdTo) {
		where.push("tc.created_at <= ?");
		params.push(input.createdTo);
	}
	if (input.cursor) {
		where.push("(tc.created_at, tc.id) < (?, ?)");
		params.push(input.cursor.createdAt, input.cursor.id);
	}
	const pathCol = "coalesce(tc.resolved_file_path, tc.canonical_file_path) AS file_path";
	const summarySelect = postgres
		? "CASE WHEN coalesce(octet_length(tc.input_json::text), 0) <= 65536 THEN tc.input_json::text END AS recall_summary_input, FALSE AS recall_summary_oversized"
		: sqliteToolSummarySelects("tc");
	const directSelect = directMatch ? `${directMatch} AS recall_direct_match, ` : "";
	const selectSql = `SELECT tc.id, tc.tool_use_id, tc.tool_name, tc.status, tc.message_id, r.seq, tc.created_at, tc.duration_ms, substr(tc.error_message, 1, 240) AS error_message, ${pathCol}, tc.input_chars, tc.output_chars, ${directSelect}${summarySelect} FROM narrator_tool_calls tc JOIN ${refSource} r ON r.message_id = tc.message_id WHERE ${where.join(" AND ")} ORDER BY tc.created_at DESC, tc.id DESC LIMIT ?`;
	const guarded = guardRecallEffectiveRefsQuery(
		refs,
		selectSql,
		[...directParams, ...params, input.limit + 1],
		"created_at DESC, id DESC",
	);
	const rows = unwrapRecallEffectiveRefsRows(yield query(guarded.sql, guarded.params));
	const hasMore = rows.length > input.limit;
	const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
	const needle = input.query?.toLowerCase() ?? "";
	const matchesInput = (row: Record<string, unknown>) =>
		Boolean(row.recall_direct_match) ||
		RECALL_QUERY_INPUT_KEYS.some(
			(key) => typeof row[key] === "string" && (row[key] as string).toLowerCase().includes(needle),
		);
	const kept = directMatch ? pageRows.filter(matchesInput) : pageRows;
	const items: RecallToolCallListItem[] = kept.map((row) => ({
		id: String(row.id),
		toolUseId: String(row.tool_use_id),
		toolName: String(row.tool_name),
		status: String(row.status),
		messageId: String(row.message_id),
		seq: Number(row.seq),
		createdAt: String(row.created_at),
		durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
		summary: getToolCallSummary(String(row.tool_name), {
			...row,
			questions: [{ header: row.question_header }],
		}).slice(0, 120),
		filePath: (row.file_path as string | null) ?? null,
		errorMessage: (row.error_message as string | null) ?? null,
		inputChars: Number(row.input_chars ?? 0),
		outputChars: Number(row.output_chars ?? 0),
	}));
	// The cursor follows the scanned rows, so a PG page can hold fewer items than its limit.
	const last = pageRows[pageRows.length - 1];
	return {
		narrator,
		items,
		hasMore,
		nextCursor:
			hasMore && last ? { createdAt: String(last.created_at), id: String(last.id) } : null,
	};
}

export function readRecallToolCallList(
	database: Database,
	input: RecallToolCallListInput,
	signal?: AbortSignal,
	deadlineAt = Date.now() + 30000,
): RecallToolCallListResult {
	return database.transaction(() => {
		const plan = recallToolCallListQueries(input, false);
		let step = plan.next();
		while (!step.done) {
			check(signal, deadlineAt);
			const statement = database.prepare(step.value.sql);
			let rows: QueryRows;
			try {
				rows = statement.all(...step.value.params) as QueryRows;
			} finally {
				statement.finalize();
			}
			step = plan.next(rows);
		}
		check(signal, deadlineAt);
		return step.value;
	})();
}

/** Generator query plan for conversation overview (SQLite Worker + PG async). */
export function* recallOverviewQueries(
	input: RecallOverviewInput,
	postgres = false,
): Generator<RecallQuery, RecallOverviewResult, QueryRows> {
	const query = (sql: string, params: RecallQuery["params"] = []): RecallQuery => {
		let i = 0;
		return { sql: postgres ? sql.replace(/\?/g, () => `$${++i}`) : sql, params };
	};
	const metaCols =
		"id, title, model, type, status, created_at, parent_narrator_id, fork_message_id";
	const narratorRow = (yield query(`SELECT ${metaCols} FROM narrators WHERE id = ? LIMIT 1`, [
		input.narratorId,
	]))[0];
	if (!narratorRow) {
		return {
			narrator: null,
			messageCount: 0,
			firstMessageAt: null,
			lastMessageAt: null,
			participants: [],
			toolStats: [],
			anchors: [],
			subagents: [],
		};
	}
	const narrator = {
		id: String(narratorRow.id),
		title: (narratorRow.title as string | null) ?? null,
		model: (narratorRow.model as string | null) ?? null,
		type: String(narratorRow.type ?? "primary"),
		status: String(narratorRow.status ?? "active"),
		createdAt: String(narratorRow.created_at ?? ""),
		parentNarratorId: (narratorRow.parent_narrator_id as string | null) ?? null,
		forkedFromMessageId: (narratorRow.fork_message_id as string | null) ?? null,
	};
	const refs = yield* recallEffectiveRefsQueries(input.narratorId, postgres);
	let lineageIds = refs.lineageIds.length ? [...refs.lineageIds] : [input.narratorId];
	if (refs.ownOnly && narrator.forkedFromMessageId) {
		const forkRows = yield forkAncestryQuery(input.narratorId, postgres);
		const extra = forkRows
			.map((row) => String(row.id ?? ""))
			.filter((id) => id.length > 0 && !lineageIds.includes(id));
		if (extra.length) lineageIds = [...lineageIds, ...extra];
	}
	const lineagePlaceholders = lineageIds.map(() => "?").join(",");
	const refSource = refs.ownOnly ? "narrator_message_refs" : "effective_recall_refs";
	const refWhere = refs.ownOnly
		? "r.narrator_id = ? AND (SELECT valid FROM recall_lineage_guard)"
		: "1 = 1";
	const refParams: RecallQuery["params"] = refs.ownOnly ? [input.narratorId] : [];
	function* effectiveQuery(
		selectSql: string,
		tailParams: RecallQuery["params"] = [],
		orderBy?: string,
	): Generator<RecallQuery, QueryRows, QueryRows> {
		const guarded = guardRecallEffectiveRefsQuery(refs, selectSql, tailParams, orderBy);
		return unwrapRecallEffectiveRefsRows(yield query(guarded.sql, guarded.params));
	}
	const statsRow = (yield* effectiveQuery(
		`SELECT count(*) AS message_count, min(m.created_at) AS first_at, max(m.created_at) AS last_at FROM ${refSource} r JOIN narrator_messages m ON m.id = r.message_id WHERE ${refWhere}`,
		refParams,
	))[0];
	const kindExpr = senderKindCaseSql();
	const idExpr = `CASE WHEN ${kindExpr} = 'human' THEN m.created_by WHEN ${kindExpr} = 'agent' THEN coalesce(m.author_narrator_id, m.narrator_id) ELSE NULL END`;
	const nameJoins = [
		"LEFT JOIN users pu ON pu.id = m.created_by",
		"LEFT JOIN narrators pn ON pn.id = coalesce(m.author_narrator_id, m.narrator_id)",
	];
	const nameExpr = `CASE WHEN ${kindExpr} = 'human' THEN pu.username WHEN ${kindExpr} = 'agent' THEN pn.title ELSE NULL END`;
	const participantRows = yield* effectiveQuery(
		`SELECT ${kindExpr} AS kind, ${idExpr} AS sender_id, max(${nameExpr}) AS sender_name, count(*) AS message_count, max(m.created_at) AS last_message_at FROM ${refSource} r JOIN narrator_messages m ON m.id = r.message_id ${nameJoins.join(" ")} WHERE ${refWhere} GROUP BY 1, 2 ORDER BY message_count DESC, kind ASC LIMIT ${RECALL_LIMITS.maxOverviewParticipants}`,
		refParams,
		"message_count DESC, kind ASC",
	);
	const participants: RecallOverviewParticipant[] = participantRows.map((row) => ({
		kind: String(row.kind) as RecallOverviewParticipant["kind"],
		id: (row.sender_id as string | null) ?? null,
		name: (row.sender_name as string | null) ?? null,
		messageCount: Number(row.message_count ?? 0),
		lastMessageAt: (row.last_message_at as string | null) ?? null,
	}));
	const toolStatRows = yield* effectiveQuery(
		`SELECT tc.tool_name, count(*) AS total, sum(CASE WHEN tc.status = 'fail' THEN 1 ELSE 0 END) AS failed FROM narrator_tool_calls tc JOIN ${refSource} r ON r.message_id = tc.message_id WHERE ${refWhere} AND tc.narrator_id IN (${lineagePlaceholders}) GROUP BY tc.tool_name ORDER BY total DESC, tc.tool_name ASC LIMIT ${RECALL_LIMITS.maxOverviewTools}`,
		[...refParams, ...lineageIds],
		"total DESC, tool_name ASC",
	);
	const toolStats: RecallOverviewToolStat[] = toolStatRows.map((row) => ({
		toolName: String(row.tool_name),
		total: Number(row.total ?? 0),
		failed: Number(row.failed ?? 0),
	}));
	const anchors: RecallOverviewAnchor[] = [];
	const compactRows = yield* effectiveQuery(
		`SELECT m.id AS message_id, r.seq, m.created_at, substr(coalesce(m.content_text, ''), 1, 100) AS preview FROM ${refSource} r JOIN narrator_messages m ON m.id = r.message_id WHERE ${refWhere} AND EXISTS (SELECT 1 FROM narrator_message_refs cr WHERE cr.message_id = r.message_id AND cr.narrator_id IN (${lineagePlaceholders}) AND cr.is_compact = 1) ORDER BY r.seq DESC LIMIT 10`,
		[...refParams, ...lineageIds],
		"seq DESC",
	);
	for (const row of compactRows) {
		anchors.push({
			kind: "compact",
			messageId: String(row.message_id),
			seq: Number(row.seq),
			createdAt: String(row.created_at),
			summary: String(row.preview || "History compacted")
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, 100),
		});
	}
	// PG keeps input_json as TEXT that may hold escaped U+0000, so it is never cast to jsonb: a
	// bounded copy goes to the Recall projection Worker, which returns the summary keys instead.
	const pgInputText =
		"CASE WHEN coalesce(octet_length(tc.input_json::text), 0) <= 16384 THEN tc.input_json::text END AS recall_summary_input, FALSE AS recall_summary_oversized";
	const askRows = yield* effectiveQuery(
		`SELECT tc.tool_use_id, tc.message_id, r.seq, tc.created_at, ${postgres ? pgInputText : "substr(CASE WHEN json_valid(tc.input_json) THEN json_extract(tc.input_json, '$.questions[0].header') END, 1, 100) AS question_header"} FROM narrator_tool_calls tc JOIN ${refSource} r ON r.message_id = tc.message_id WHERE ${refWhere} AND tc.narrator_id IN (${lineagePlaceholders}) AND tc.tool_name = 'AskUserQuestion' ORDER BY r.seq DESC, tc.created_at DESC LIMIT 10`,
		[...refParams, ...lineageIds],
		"seq DESC, created_at DESC",
	);
	for (const row of askRows) {
		anchors.push({
			kind: "ask_user_question",
			messageId: String(row.message_id),
			seq: Number(row.seq),
			createdAt: String(row.created_at),
			summary: String(row.question_header || "AskUserQuestion").slice(0, 100),
			toolUseId: String(row.tool_use_id),
		});
	}
	const commitFilter = postgres
		? "octet_length(tc.input_json::text) <= 16384 AND lower(coalesce(tc.input_json::text, '')) LIKE '%git commit%'"
		: "lower(coalesce(substr(CASE WHEN json_valid(tc.input_json) THEN json_extract(tc.input_json, '$.command') END, 1, 256), '')) LIKE '%git commit%'";
	// PG prefilters on the bounded input text and keeps only rows whose own command matches.
	const commitRows = yield* effectiveQuery(
		`SELECT tc.tool_use_id, tc.message_id, r.seq, tc.created_at, ${postgres ? pgInputText : "substr(CASE WHEN json_valid(tc.input_json) THEN json_extract(tc.input_json, '$.command') END, 1, 100) AS cmd"} FROM narrator_tool_calls tc JOIN ${refSource} r ON r.message_id = tc.message_id WHERE ${refWhere} AND tc.narrator_id IN (${lineagePlaceholders}) AND tc.tool_name IN ('Bash', 'Shell') AND tc.status = 'success' AND ${commitFilter} ORDER BY r.seq DESC, tc.created_at DESC LIMIT ${postgres ? 50 : 10}`,
		[...refParams, ...lineageIds],
		"seq DESC, created_at DESC",
	);
	let commitCount = 0;
	for (const row of commitRows) {
		if (postgres) {
			const command = typeof row.command === "string" ? Array.from(row.command) : [];
			if (!command.slice(0, 256).join("").toLowerCase().includes("git commit")) continue;
			row.cmd = command.slice(0, 100).join("");
		}
		if (++commitCount > 10) break;
		anchors.push({
			kind: "commit",
			messageId: String(row.message_id),
			seq: Number(row.seq),
			createdAt: String(row.created_at),
			summary: String(row.cmd || "git commit")
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, 100),
			toolUseId: String(row.tool_use_id),
		});
	}
	anchors.sort((a, b) => b.seq - a.seq || b.createdAt.localeCompare(a.createdAt));
	const subagents: RecallOverviewSubagent[] = [];
	const subRows = yield query(
		`SELECT n.id, n.title, n.subagent_type, n.status, n.created_at, (SELECT max(m.created_at) FROM narrator_message_refs r JOIN narrator_messages m ON m.id = r.message_id WHERE r.narrator_id = n.id) AS last_message_at, (SELECT count(*) FROM narrator_message_refs r WHERE r.narrator_id = n.id) AS message_count FROM narrators n WHERE n.parent_narrator_id = ? AND n.type = 'subagent' ORDER BY n.created_at DESC LIMIT ${RECALL_LIMITS.maxOverviewSubagents}`,
		[input.narratorId],
	);
	for (const row of subRows) {
		subagents.push({
			narratorId: String(row.id),
			title: (row.title as string | null) ?? null,
			subagentType: (row.subagent_type as string | null) ?? null,
			status: String(row.status ?? "active"),
			createdAt: String(row.created_at ?? ""),
			lastMessageAt: (row.last_message_at as string | null) ?? null,
			messageCount: Number(row.message_count ?? 0),
		});
	}
	return {
		narrator,
		messageCount: Number(statsRow?.message_count ?? 0),
		firstMessageAt: (statsRow?.first_at as string | null) ?? null,
		lastMessageAt: (statsRow?.last_at as string | null) ?? null,
		participants,
		toolStats,
		anchors: anchors.slice(0, RECALL_LIMITS.maxOverviewAnchors),
		subagents,
	};
}

export function readRecallOverview(
	database: Database,
	input: RecallOverviewInput,
	signal?: AbortSignal,
	deadlineAt = Date.now() + 30000,
): RecallOverviewResult {
	return database.transaction(() => {
		const plan = recallOverviewQueries(input, false);
		let step = plan.next();
		while (!step.done) {
			check(signal, deadlineAt);
			const statement = database.prepare(step.value.sql);
			let rows: QueryRows;
			try {
				rows = statement.all(...step.value.params) as QueryRows;
			} finally {
				statement.finalize();
			}
			step = plan.next(rows);
		}
		check(signal, deadlineAt);
		return step.value;
	})();
}

function basename(path: string) {
	const parts = path.split("/");
	return parts[parts.length - 1] || path;
}
function extractStr(value: unknown, ...keys: string[]) {
	if (!value || typeof value !== "object") return "";
	for (const key of keys) {
		const field = (value as Record<string, unknown>)[key];
		if (typeof field === "string") return field;
	}
	return "";
}
export function getToolCallSummary(toolName: string, input: unknown): string {
	if (!input || typeof input !== "object") return toolName;
	if (["Read", "Write", "Edit", "Glob"].includes(toolName)) {
		const path = extractStr(input, "file_path", "filePath", "path", "pattern");
		return path ? basename(path) : toolName;
	}
	if (isBashToolName(toolName)) {
		const command = extractStr(input, "command");
		return command ? (command.length > 80 ? `${command.slice(0, 77)}...` : command) : toolName;
	}
	if (toolName === "Grep") {
		const pattern = extractStr(input, "pattern");
		return pattern ? (pattern.length > 60 ? `${pattern.slice(0, 57)}...` : pattern) : toolName;
	}
	if (toolName === "WebSearch") {
		const query = extractStr(input, "query");
		return query ? (query.length > 60 ? `${query.slice(0, 57)}...` : query) : "Web Search";
	}
	if (toolName === "WebFetch") {
		const url = extractStr(input, "url");
		const mode = extractStr(input, "mode");
		if (!url) return mode || "WebFetch";
		const short = url.length > 50 ? `${url.slice(0, 47)}...` : url;
		return mode ? `${mode}: ${short}` : short;
	}
	if (toolName === "Agent" || toolName === "Send")
		return extractStr(input, "title", "description", "prompt", "message").slice(0, 60) || toolName;
	if (toolName === "Terminal") return extractStr(input, "action") || "Terminal";
	if (toolName === "ShareFile") {
		const path = extractStr(input, "path");
		return path ? basename(path) : "Share";
	}
	if (toolName === "AskUserQuestion") {
		const questions = (input as Record<string, unknown>).questions;
		if (Array.isArray(questions) && questions.length)
			return extractStr(questions[0], "header") || "Question";
	}
	if (toolName === "TaskCreate") return "Update todos";
	if (toolName === "EnterPlanMode") return "Enter plan mode";
	if (toolName === "ExitPlanMode") return "Plan ready";
	return toolName;
}
