import { SQL } from "bun";
import { toolOutputBytesSql, toolOutputSql } from "../tool-output-sql";
import {
	DisplayJsonAllocationBudget,
	storedDisplayAllocationBudget,
} from "./display-page-json-budget";
import {
	projectDisplayToolCall,
	projectNarratorDisplayMessage,
	redactClearedDisplayTools,
} from "./display-page-projection";
import {
	DISPLAY_PAGE_LIMITS,
	type DisplayPageMessagesParams,
	type DisplayPageMessagesResult,
	DisplayPageReadError,
	type NarratorDisplayMessage,
	type NarratorDisplayToolCall,
	validateDisplayPageRequest,
} from "./display-page-protocol";
import {
	decodeDisplayRow,
	DISPLAY_MESSAGE_COLUMNS,
	DISPLAY_TOOL_COLUMNS,
	type DisplayColumn,
} from "./display-page-query";
import { boundedToolColumnSql } from "./display-page-tool-io";
import {
	SCRIPT_CALL_IO,
	type ScriptCallHead,
	scriptCallHeadsSql,
	ScriptCalls,
} from "./display-script-calls";
import { displayOutputLimit, DisplayWindow } from "./display-window";

const CREATOR_COLUMNS = ["id", "username", "avatar_color", "avatar_image_id"];

function selection(
	alias: string,
	descriptors: readonly DisplayColumn[],
	boundedHistory = false,
	ioLimits?: typeof SCRIPT_CALL_IO,
): string {
	// Explicit ::text defeats driver auto-JSON decoding BEFORE our admission preflight.
	return descriptors
		.map(({ column, field, json }) => {
			if (boundedHistory && (column === "input_json" || column === "output_json"))
				return boundedToolColumnSql(alias, column, "postgres", ioLimits).selection;
			if (field === "hasComposerDocument")
				return `(${alias}."${column}" IS NOT NULL) AS "${field}"`;
			if (field === "outputJson") return `(${toolOutputSql(alias)})::text AS "${field}"`;
			return `${alias}."${column}"${json ? "::text" : ""} AS "${field}"`;
		})
		.join(", ");
}
function storedBytes(
	alias: string,
	columns: readonly string[],
	boundedHistory = false,
	ioLimits?: typeof SCRIPT_CALL_IO,
): string {
	return columns
		.map((column) => {
			if (boundedHistory && (column === "input_json" || column === "output_json"))
				return boundedToolColumnSql(alias, column, "postgres", ioLimits).storedBytes;
			if (column === "composer_document") return "1";
			if (column === "output_json")
				return `coalesce(${toolOutputBytesSql(alias, (c) => `octet_length(${c}::text)`)},0)`;
			return `coalesce(octet_length(${alias}."${column}"::text),0)`;
		})
		.join(" + ");
}
function budgetError(reason: string): never {
	throw new DisplayPageReadError(
		"DISPLAY_PAGE_BUDGET_EXCEEDED",
		`Display page exceeded ${reason}; request a smaller history window`,
	);
}

async function closeReadClient(client: SQL | undefined): Promise<void> {
	try {
		await client?.close({ timeout: 0 });
	} catch {
		throw new DisplayPageReadError(
			"DISPLAY_PAGE_READER_UNAVAILABLE",
			"PostgreSQL read-only display worker could not close its connection",
		);
	}
}

/** Independent one-connection readonly worker task. No ORM, migrations, db/index or model runtime. */
export async function runPostgresDisplayPageQuery(
	url: string,
	input: DisplayPageMessagesParams,
	signal: AbortSignal,
): Promise<DisplayPageMessagesResult> {
	validateDisplayPageRequest(input);
	const boundedHistory = input.boundedHistory === true;
	const deadlineAt = Math.min(input.deadlineAt, Date.now() + DISPLAY_PAGE_LIMITS.timeoutMs);
	const check = () => {
		if (signal.aborted)
			throw new DisplayPageReadError("DISPLAY_PAGE_CANCELLED", "Display page read was cancelled");
		if (Date.now() >= deadlineAt)
			throw new DisplayPageReadError(
				"DISPLAY_PAGE_DEADLINE",
				"Display page read exceeded its deadline",
			);
	};
	check();
	if (!input.messageIds.length) return { messages: [], rawBytes: 0, outputBytes: 2 };
	let client: SQL | undefined;
	let backendPid: number | undefined;
	let cancellation: Promise<void> | undefined;
	const cancelRemote = (): Promise<void> => {
		if (!backendPid) return Promise.resolve();
		if (cancellation) return cancellation;
		const pid = backendPid;
		cancellation = (async () => {
			let control: SQL | undefined;
			try {
				// Bun's local Query.cancel() alone need not stop an executing remote
				// pg_sleep/scan. A bounded independent control connection cancels only
				// THIS task's backend PID, never an HTTP-provided process selector.
				control = new SQL(url, { max: 1, connectTimeout: 1, idleTimeout: 1 });
				await control.begin(async (tx) => {
					await tx.unsafe("SET TRANSACTION READ ONLY");
					await tx.unsafe("SET LOCAL statement_timeout='500ms'");
					await tx.unsafe("SELECT pg_cancel_backend($1)", [pid]);
				});
			} catch {
				throw new DisplayPageReadError(
					"DISPLAY_PAGE_READER_UNAVAILABLE",
					"PostgreSQL read-only display cancellation failed",
				);
			} finally {
				await closeReadClient(control);
			}
		})();
		return cancellation;
	};
	try {
		if (typeof url !== "string" || url.length > 8192) throw new Error();
		const parsed = new URL(url);
		if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") throw new Error();
		client = new SQL(url, { max: 1, connectTimeout: 2, idleTimeout: 1 });
		return await client.begin(async (tx) => {
			let ids = input.messageIds;
			const query = async <T extends Record<string, unknown>>(
				sql: string,
				values: unknown[] = ids,
			): Promise<T[]> => {
				check();
				const pending = tx.unsafe(sql, values);
				const abort = () => {
					void cancelRemote().catch(() => {});
					try {
						pending.cancel();
					} catch {
						/* The deadline/connection close is the backstop. */
					}
				};
				signal.addEventListener("abort", abort, { once: true });
				try {
					const rows = await pending;
					check();
					return rows as T[];
				} finally {
					signal.removeEventListener("abort", abort);
				}
			};
			await query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY", []);
			await query("SELECT set_config('statement_timeout', $1, true)", [
				`${Math.max(1, deadlineAt - Date.now())}ms`,
			]);
			await query("SET LOCAL lock_timeout = '250ms'", []);
			await query("SET LOCAL application_name = 'narrafork-display-page-reader'", []);
			const pidRows = await query<{ pid: number }>("SELECT pg_backend_pid() AS pid", []);
			backendPid = pidRows[0].pid;
			const placeholders = () => ids.map((_, index) => `$${index + 1}`).join(", ");
			const messageWhere = () => `m.id IN (${placeholders()})`;
			// Calls made by scripts are read apart from the message's own (display-script-calls.ts).
			const toolsWhere = () => `tc.message_id IN (${placeholders()}) AND NOT tc.is_internal`;
			const latestWhere = () => `${toolsWhere()} AND NOT EXISTS (
				SELECT 1 FROM narrator_tool_calls newer
				WHERE newer.message_id = tc.message_id AND newer.tool_use_id = tc.tool_use_id AND (
					coalesce(newer.execution_attempt,0) > coalesce(tc.execution_attempt,0) OR (
						coalesce(newer.execution_attempt,0) = coalesce(tc.execution_attempt,0) AND (
							newer.created_at > tc.created_at OR (newer.created_at = tc.created_at AND newer.id > tc.id)
						)
					)
				)
			)`;
			const messageMetadata = await query<{ messageId: string; bytes: number }>(
				`SELECT m.id AS "messageId", (${storedBytes(
					"m",
					DISPLAY_MESSAGE_COLUMNS.map(({ column }) => column),
				)} + ${storedBytes("u", CREATOR_COLUMNS)}) AS bytes
				FROM narrator_messages m LEFT JOIN users u ON u.id = m.created_by
				WHERE ${messageWhere()} LIMIT ${DISPLAY_PAGE_LIMITS.maxInputIds + 1}`,
			);
			if (messageMetadata.length !== input.messageIds.length)
				throw new DisplayPageReadError(
					"DISPLAY_PAGE_REFERENCES_CHANGED",
					"Display message references changed; reload the history window",
				);
			const window = new DisplayWindow(input, input.maxRawBytes ?? DISPLAY_PAGE_LIMITS.maxRawBytes);
			for (const row of messageMetadata) window.add(row.messageId, row.bytes);
			const toolCandidates = await query(
				`SELECT tc.id FROM narrator_tool_calls tc WHERE ${toolsWhere()} LIMIT ${DISPLAY_PAGE_LIMITS.maxRows + 1}`,
			);
			if (toolCandidates.length + messageMetadata.length > DISPLAY_PAGE_LIMITS.maxRows)
				budgetError("the tool row budget");
			const toolMetadata = await query<{ messageId: string; bytes: number }>(
				`SELECT tc.message_id AS "messageId", (${storedBytes(
					"tc",
					DISPLAY_TOOL_COLUMNS.map(({ column }) => column),
					boundedHistory,
				)}) AS bytes FROM narrator_tool_calls tc WHERE ${latestWhere()} LIMIT ${DISPLAY_PAGE_LIMITS.maxRows + 1}`,
			);
			for (const row of toolMetadata) window.add(row.messageId, row.bytes, true);
			const scriptCalls = new ScriptCalls();
			for (const row of await query<ScriptCallHead>(
				scriptCallHeadsSql(
					placeholders(),
					storedBytes(
						"tc",
						DISPLAY_TOOL_COLUMNS.map(({ column }) => column),
						true,
						SCRIPT_CALL_IO,
					),
					DISPLAY_PAGE_LIMITS.maxRows,
				),
			))
				scriptCalls.add(row, window);
			const admitted = window.select();
			ids = admitted.ids;
			const { rawBytes, toolCount } = admitted;
			check();
			const allocation = storedDisplayAllocationBudget(
				rawBytes,
				ids.length,
				toolCount,
				DISPLAY_MESSAGE_COLUMNS.length,
				DISPLAY_TOOL_COLUMNS.length + (boundedHistory ? 2 : 0), // _inputJsonBytes and _outputJsonBytes
				deadlineAt,
				DISPLAY_PAGE_LIMITS.maxPreparedBytes,
			);
			// Only AFTER all raw bytes have been admitted on the SAME snapshot do the
			// server/driver transfer JSON::text (max16MiB total) into this worker.
			const rows = await query<
				Record<string, unknown>
			>(`SELECT ${selection("m", DISPLAY_MESSAGE_COLUMNS)},
				u.id AS "_creatorId", u.username AS "_creatorUsername", u.avatar_color AS "_creatorAvatarColor", u.avatar_image_id AS "_creatorAvatarImageId"
				FROM narrator_messages m LEFT JOIN users u ON u.id = m.created_by WHERE ${messageWhere()} LIMIT ${DISPLAY_PAGE_LIMITS.maxInputIds}`);
			const byId = new Map<string, NarratorDisplayMessage>();
			for (const row of rows) {
				check();
				const decoded = decodeDisplayRow(row, DISPLAY_MESSAGE_COLUMNS, allocation);
				const message: NarratorDisplayMessage = {
					...decoded,
					id: decoded.id as string,
					narratorId: decoded.narratorId as string,
					parentToolUseId: decoded.parentToolUseId as string | null,
					role: decoded.role as string,
					contentJson: decoded.contentJson,
					createdAt: decoded.createdAt as string,
					toolCalls: [],
					creator:
						row._creatorId === null
							? null
							: {
									id: row._creatorId as string,
									username: row._creatorUsername as string,
									avatarColor: row._creatorAvatarColor as string | null,
									avatarImageId: row._creatorAvatarImageId as string | null,
								},
				};
				byId.set(message.id, projectNarratorDisplayMessage(message, input.ioBudget));
			}
			const tools = await query<Record<string, unknown>>(
				`SELECT ${selection("tc", DISPLAY_TOOL_COLUMNS, boundedHistory)} FROM narrator_tool_calls tc WHERE ${latestWhere()} ORDER BY tc.created_at, tc.id LIMIT ${DISPLAY_PAGE_LIMITS.maxRows}`,
			);
			const addToolCall = (row: Record<string, unknown>, bounded: boolean) => {
				check();
				const tc = decodeDisplayRow(
					row,
					DISPLAY_TOOL_COLUMNS,
					allocation,
					bounded ? input.ioBudget : undefined,
				) as NarratorDisplayToolCall;
				byId.get(tc.messageId)?.toolCalls.push(projectDisplayToolCall(tc, input.ioBudget, bounded));
			};
			for (const row of tools) addToolCall(row, boundedHistory);
			const scriptCallIds = scriptCalls.idsIn(byId);
			if (scriptCallIds.length)
				for (const row of await query<Record<string, unknown>>(
					`SELECT ${selection("tc", DISPLAY_TOOL_COLUMNS, true, SCRIPT_CALL_IO)} FROM narrator_tool_calls tc
					WHERE tc.id IN (${scriptCallIds.map((_, index) => `$${index + 1}`).join(", ")})
					ORDER BY tc.created_at, tc.id`,
					scriptCallIds,
				))
					addToolCall(row, true);
			scriptCalls.mark(byId.values());
			const messages: NarratorDisplayMessage[] = [];
			let outputBytes = 2;
			const outputAllocation = new DisplayJsonAllocationBudget(
				DISPLAY_PAGE_LIMITS.maxOutputPreparedBytes,
				deadlineAt,
				256,
			);
			for (const id of ids) {
				check();
				const message = byId.get(id);
				if (!message)
					throw new DisplayPageReadError(
						"DISPLAY_PAGE_REFERENCES_CHANGED",
						"Display message disappeared during read",
					);
				window.checkBody(message.contentJson);
				if (boundedHistory) redactClearedDisplayTools(message);
				const serialized = JSON.stringify(message);
				const bytes = Buffer.byteLength(serialized);
				outputBytes += bytes + (messages.length ? 1 : 0);
				if (outputBytes > displayOutputLimit(input, DISPLAY_PAGE_LIMITS.maxOutputBytes))
					budgetError("the projected UTF-8 byte budget");
				outputAllocation.reserveJson(serialized, bytes);
				messages.push(message);
			}
			return { messages, rawBytes, outputBytes };
		});
	} catch (error) {
		check();
		if (error instanceof DisplayPageReadError) throw error;
		// Native driver errors can contain URLs, passwords, query values or SQL snippets.
		// Fail closed for missing revision/DTO columns; do not bootstrap/patch an old DB.
		throw new DisplayPageReadError(
			"DISPLAY_PAGE_READER_UNAVAILABLE",
			"PostgreSQL read-only display worker failed; verify schema and connection availability",
		);
	} finally {
		// Do not acknowledge a reusable slot before server-side cancellation AND
		// native connection close have completed, even if local Query.cancel rejected.
		try {
			await cancellation;
		} finally {
			await closeReadClient(client);
		}
	}
}
