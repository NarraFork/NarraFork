import type { HistoryDetailPage } from "@shared/history-display";
import type { SQL as Postgres } from "bun";
import { type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { activeDatabaseBackend, db, postgresRuntime } from "../db";
import { readDbAll } from "../db/worker-read";
import { AppError, NotFoundError, ValidationError } from "../lib/errors";
import { logger } from "../lib/logger";
import { blocksCurrentSql, bodySql } from "../lib/narrator-bodies";
import { narratorSurfaceReadOptions } from "./narrator-surface-reads";

const TEXT_CHARS = 32_768;
const TOOL_ROWS = 50;
const TIMEOUT_MS = 10_000;
// Explicit single-message reads can cross the timeline budget. Keep a separate
// ceiling on JSON inspected inside the DB; only one text slice enters JS.
const SINGLE_TEXT_JSON_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_BYTES = 128 * 1024 * 1024;

type Source = { backend: "sqlite" } | { backend: "postgres"; client: Postgres };
type Tool = HistoryDetailPage["tools"][number];
interface Reference {
	refId: string;
	textBytes: number | null;
	bodyRevision: number;
	stateRevision: number;
	text: string | null;
}

function unavailable() {
	return new AppError("History detail reader unavailable", 503, "HISTORY_DETAIL_UNAVAILABLE");
}

function tooLarge() {
	return new AppError("History detail exceeds its byte budget", 413, "HISTORY_DETAIL_TOO_LARGE");
}

function currentSource(): Source {
	if (activeDatabaseBackend === "sqlite") return { backend: "sqlite" };
	if (!postgresRuntime || postgresRuntime.closed) throw unavailable();
	return { backend: "postgres", client: postgresRuntime.client.sql };
}

function validId(value: string | null): value is string {
	return (
		typeof value === "string" && value.length > 0 && value.length <= 128 && !value.includes("\0")
	);
}

function integer(value: string | undefined, max = 2_147_483_647): number {
	if (!value || !/^(0|[1-9]\d{0,9})$/.test(value) || Number(value) > max)
		throw new ValidationError("Invalid history detail revision or offset");
	return Number(value);
}

/**
 * No raw body crosses the database boundary. Only when the flat text is absent,
 * accept a bounded, unambiguous single text element. Never treat arbitrary JSON,
 * provider metadata, file snapshots, reasoning or a model projection as text.
 */
function singleTextElement(backend: Source["backend"]): SQL {
	const column = sql.raw(bodySql("m", false));
	if (backend === "postgres") {
		// The PostgreSQL body is the column. Validate before casting even legacy rows.
		return sql`CASE WHEN octet_length(${column}) <= ${SINGLE_TEXT_JSON_BYTES} THEN
			CASE WHEN pg_input_is_valid(${column}, 'jsonb') THEN
				CASE WHEN ${column}::jsonb -> 1 IS NULL
					AND ${column}::jsonb -> 0 ->> 'type' = 'text'
					AND jsonb_typeof(${column}::jsonb -> 0 -> 'text') = 'string'
				THEN ${column}::jsonb -> 0 ->> 'text' END
			END END`;
	}
	const element = (value: SQL, path: "$" | "$.raw") => sql`CASE
		WHEN octet_length(${value}) <= ${SINGLE_TEXT_JSON_BYTES} THEN CASE WHEN json_valid(${value}) THEN
			CASE WHEN json_array_length(${value}, ${path}) = 1
				AND json_extract(${value}, ${`${path}[0].type`}) = 'text'
				AND json_type(${value}, ${`${path}[0].text`}) = 'text'
			THEN json_extract(${value}, ${`${path}[0].text`}) END
		END END`;
	// Check for a second block before selecting any payload, not as a predicate
	// on every block of a potentially enormous envelope.
	return sql`CASE WHEN ${sql.raw(blocksCurrentSql("m"))} THEN CASE WHEN NOT EXISTS (
		SELECT 1 FROM narrator_blocks b WHERE b.message_id = m.id LIMIT 1 OFFSET 1
	) THEN (
		SELECT CASE WHEN b.kind IN ('input', 'output') THEN ${element(sql`b.payload`, "$.raw")} END
		FROM narrator_blocks b WHERE b.message_id = m.id LIMIT 1
	) END ELSE ${element(column, "$")} END`;
}

/** SQLite reads are worker-required. PostgreSQL only returns the same bounded scalars. */
async function select<T>(
	source: Source,
	statement: SQL,
	maxRows: number,
	budget: { signal: AbortSignal; deadlineAt: number },
): Promise<T[]> {
	const options = narratorSurfaceReadOptions(budget);
	if (source.backend === "sqlite")
		return readDbAll<T>(db, statement, {
			...options,
			maxRows,
			diagnosticSource: "narrator.history-detail",
		});
	const query = new PgDialect().sqlToQuery(statement);
	return source.client.begin(async (tx) => {
		budget.signal.throwIfAborted();
		await tx.unsafe("SET TRANSACTION READ ONLY");
		await tx.unsafe("SELECT set_config('statement_timeout', $1, true)", [`${options.timeoutMs}ms`]);
		budget.signal.throwIfAborted();
		const pending = tx.unsafe(query.sql, query.params);
		const cancel = () => pending.cancel();
		budget.signal.addEventListener("abort", cancel, { once: true });
		try {
			return (await pending) as T[];
		} finally {
			budget.signal.removeEventListener("abort", cancel);
		}
	});
}

/** Caller owns the initial narrator read ACL. References belong to the holder, not the author. */
export async function readHistoryDetail(
	narratorId: string,
	messageId: string,
	query: Record<string, string | undefined>,
	signal: AbortSignal,
	authorizeCurrent: () => Promise<unknown>,
	source: Source = currentSource(),
): Promise<HistoryDetailPage> {
	const { afterToolId } = query;
	if (
		!validId(narratorId) ||
		!validId(messageId) ||
		(afterToolId !== undefined && !validId(afterToolId))
	)
		throw new ValidationError("Invalid history detail reference");
	const bodyRevision = integer(query.bodyRevision);
	const stateRevision = integer(query.stateRevision);
	const offset = integer(query.offset ?? "0", MAX_TEXT_BYTES);
	const started = Date.now();
	const budget = {
		signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
		deadlineAt: started + TIMEOUT_MS,
	};
	const visible = sql`FROM narrator_message_refs r JOIN narrator_messages m ON m.id = r.message_id
		WHERE r.narrator_id = ${narratorId} AND r.message_id = ${messageId}
		AND r.segment_compact_id IS NULL`;
	const current = sql`m.body_revision = ${bodyRevision} AND m.state_revision = ${stateRevision}`;
	const text = sql`CASE WHEN ${current} THEN CASE
		WHEN coalesce(octet_length(m.content_text), 0) = 0
			THEN substr(${singleTextElement(source.backend)}, ${offset + 1}, ${TEXT_CHARS + 1})
		WHEN octet_length(m.content_text) <= ${MAX_TEXT_BYTES}
			THEN substr(m.content_text, ${offset + 1}, ${TEXT_CHARS + 1})
		END END`;
	async function reference(previous?: string): Promise<Reference> {
		const [row] = await select<Reference>(
			source,
			sql`SELECT
			CASE WHEN octet_length(r.id) <= 512 THEN r.id END AS "refId",
			m.body_revision AS "bodyRevision", m.state_revision AS "stateRevision",
			${previous ? sql`NULL` : sql`octet_length(m.content_text)`} AS "textBytes",
			${previous ? sql`NULL` : text} AS text
			${visible} LIMIT 1`,
			1,
			budget,
		);
		if (!row) throw new NotFoundError("Message", messageId);
		if (!validId(row.refId)) throw tooLarge();
		if (
			row.bodyRevision !== bodyRevision ||
			row.stateRevision !== stateRevision ||
			(previous && row.refId !== previous)
		)
			throw new AppError(
				"History detail changed; reload the message",
				409,
				"HISTORY_DETAIL_CHANGED",
			);
		return row;
	}
	try {
		const initial = await reference();
		if ((initial.textBytes ?? 0) > MAX_TEXT_BYTES) throw tooLarge();
		// idx_toolcalls_context_id starts with (message_id, id). Keep the seek and
		// order on the actual PK, not an alias, provider id, or projected substring.
		const rows = await select<Tool>(
			source,
			sql`SELECT
			CASE WHEN octet_length(t.id) <= 512 THEN t.id END AS id,
			CASE WHEN octet_length(t.tool_use_id) <= 512 THEN t.tool_use_id END AS "toolUseId",
			CASE WHEN octet_length(t.tool_name) <= 256 THEN t.tool_name END AS "toolName",
			CASE WHEN octet_length(t.status) <= 64 THEN t.status END AS status
			FROM narrator_tool_calls t
			${source.backend === "sqlite" ? sql`INDEXED BY idx_toolcalls_context_id` : sql.empty()}
			WHERE t.message_id = ${messageId}
			${afterToolId ? sql`AND t.id > ${afterToolId}` : sql.empty()}
			AND NOT t.is_file_history_checkpoint AND NOT t.is_internal
			AND EXISTS (SELECT 1 ${visible} AND r.id = ${initial.refId} AND ${current} LIMIT 1)
			ORDER BY t.id LIMIT ${TOOL_ROWS + 1}`,
			TOOL_ROWS + 1,
			budget,
		);
		budget.signal.throwIfAborted();
		await authorizeCurrent();
		await reference(initial.refId);
		budget.signal.throwIfAborted();
		const tools = rows.slice(0, TOOL_ROWS);
		for (const tool of tools) {
			if (
				!validId(tool.id) ||
				[tool.toolUseId, tool.toolName, tool.status].some(
					(value) => typeof value !== "string" || !value,
				)
			)
				throw tooLarge();
		}
		// Both SQL engines count Unicode code points, not UTF-16 code units.
		const range = initial.text ?? "";
		if (typeof range !== "string") throw unavailable();
		let end = range.length;
		if (end > TEXT_CHARS) {
			end = 0;
			for (let i = 0; i < TEXT_CHARS && end < range.length; i++)
				end += (range.codePointAt(end) ?? 0) > 0xffff ? 2 : 1;
		}
		return {
			text: range.slice(0, end) || null,
			nextOffset: end < range.length ? offset + TEXT_CHARS : null,
			tools,
			nextToolId: rows.length > TOOL_ROWS ? tools[tools.length - 1].id : null,
		};
	} catch (error) {
		if (error instanceof AppError) throw error;
		if (signal.aborted) throw signal.reason;
		if (
			budget.signal.aborted ||
			Date.now() >= budget.deadlineAt ||
			(error instanceof Error &&
				"code" in error &&
				["DB_READ_TASK_TIMEOUT", "57014"].includes(String(error.code)))
		)
			throw new AppError("History detail timed out", 504, "HISTORY_DETAIL_TIMEOUT");
		throw unavailable();
	} finally {
		const elapsedMs = Date.now() - started;
		if (elapsedMs > 1000) logger.warn("Slow history detail read", { elapsedMs });
	}
}
