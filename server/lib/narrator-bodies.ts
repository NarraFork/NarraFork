/**
 * narrator-bodies.ts — where a stored envelope's body is read from
 * (docs/BLOCK_STORAGE-DESIGN.md §10.1, P2).
 *
 * A block-format envelope (`body_format = 2`) keeps its body as block rows, which
 * readers assemble. `content_json` holds the same content while both are written, and is
 * still the body of legacy envelopes; a rows-only envelope (`body_rows_only = 1`, P3b)
 * keeps `[]` there (a compact marker a stub, `rowsOnlyColumn`) and its rows are its only
 * copy. A reader selects `bodySql(alias)` where it used to select `content_json`, and
 * `readBodies` fills in what that left out:
 *
 *   - `bodySql` is NULL for an envelope whose rows hold its body — a rows-only one always,
 *     any other block-format one once its rows are current — and `content_json`
 *     otherwise: a legacy envelope, one whose sync is still queued (a write outside the
 *     store, rows not rebuilt yet), or one without rows (empty or unreadable content);
 *   - `readBodies` assembles the NULL ones from their rows in one query per batch.
 *
 * With the read switch off (`fromBlocks` false) both reduce to plain `content_json`.
 * Takes an explicit connection, so it runs in db-workers too.
 */

import type { Database } from "bun:sqlite";
import { parseStored } from "@shared/narrator-blocks/plan";
import { isHistoryProtectedContent } from "@shared/narrator-blocks/retention";
import { assembleContent } from "@shared/narrator-blocks/storage";
import { assembledBodyLengthSql } from "./narrator-body-length";

const blockStorage = new WeakMap<Database, boolean>();
const bodyRevisionColumns = new WeakMap<Database, boolean>();

/** Whether this connection's envelope schema can fence native body/state revisions. */
export function hasBodyRevisions(db: Database): boolean {
	let supported = bodyRevisionColumns.get(db);
	if (supported === undefined) {
		supported =
			db
				.query<{ supported: number }, []>(
					"SELECT EXISTS(SELECT 1 FROM pragma_table_info('narrator_messages') WHERE name='body_revision' LIMIT 1) AND EXISTS(SELECT 1 FROM pragma_table_info('narrator_messages') WHERE name='state_revision' LIMIT 1) AS supported LIMIT 1",
				)
				.get()?.supported === 1;
		bodyRevisionColumns.set(db, supported);
	}
	return supported;
}

/**
 * Final synchronous fence for a legacy envelope without body revisions. `expected`
 * must be the already-budgeted text read through this body layer. Only the equality
 * verdict crosses the SQLite boundary; no body is fetched, parsed or hashed here.
 */
export function legacyBodyTextMatches(db: Database, messageId: string, expected: string): boolean {
	return (
		db
			.query<{ unchanged: number }, [string, string]>(
				"SELECT 1 AS unchanged FROM narrator_messages WHERE id = ? AND content_json IS ? LIMIT 1",
			)
			.get(messageId, expected)?.unchanged === 1
	);
}

/**
 * Whether the database has block storage at all; a connection to a schema predating it
 * (or a test fixture without it) keeps reading `content_json`.
 */
export function hasBlockStorage(db: Database): boolean {
	let known = blockStorage.get(db);
	if (known === undefined) {
		known = !!db
			.query(
				"SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'narrator_block_sync_queue' LIMIT 1",
			)
			.get();
		blockStorage.set(db, known);
	}
	return known;
}

/**
 * Whether a block-format body keeps its complete `content_json` projection with rows-only
 * writes on: a retention fence, which late/checkpoint writers must check without reading a
 * large body. Compact markers are rows-only too, with a stub of their lifecycle in the
 * column (`rowsOnlyColumn`).
 */
export function keepsProjection(content: unknown[]): boolean {
	return isHistoryProtectedContent(content);
}

/**
 * What `content_json` holds for a rows-only envelope whose body is `content` (P3b): `[]`,
 * except for a history compact marker (its first element is a `compact`), which keeps a
 * stub of exactly what the `compact_pending` generated column reads: the element's `type`,
 * its `status`, and the `status` of its last attempt. That column, its partial index and
 * the readers behind it (startup recovery, fork exclusion) then see the marker's lifecycle
 * as before, while a lifecycle step or a state patch writes a few bytes to the column
 * instead of the whole marker with its summary. The stub is no body: a rows-only envelope
 * is read from its rows.
 */
export function rowsOnlyColumn(content: unknown[]): unknown[] {
	const first = content[0];
	if (!isRecord(first) || first.type !== "compact") return [];
	const stub: Record<string, unknown> = { type: first.type };
	if (first.status !== undefined) stub.status = first.status;
	if (Array.isArray(first.attempts)) {
		const last = first.attempts.at(-1);
		// `$[0].attempts[#-1].status`: null for an empty list or a last attempt without one.
		stub.attempts =
			first.attempts.length === 0
				? []
				: [isRecord(last) && last.status !== undefined ? { status: last.status } : {}];
	}
	return [stub];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Whether the database holds rows-only envelopes (P3b): their `content_json` holds no body,
 * so they are read from their rows whatever the read switch says. Answered by the partial
 * index `idx_messages_rows_only`, which holds exactly these.
 */
export function hasRowsOnlyBodies(db: Database): boolean {
	return (
		hasBlockStorage(db) &&
		!!db.query("SELECT 1 FROM narrator_messages WHERE body_rows_only = 1 LIMIT 1").get()
	);
}

/**
 * Whether the envelope at `alias` reads from its block rows: it is rows-only, or its rows
 * are current (no write outside the store waits on the sync, and it has rows).
 */
export function blocksCurrentSql(alias: string): string {
	return `(${alias}.body_format = 2 AND (${alias}.body_rows_only = 1
		OR (NOT EXISTS (SELECT 1 FROM narrator_block_sync_queue q WHERE q.message_id = ${alias}.id)
			AND EXISTS (SELECT 1 FROM narrator_blocks b WHERE b.message_id = ${alias}.id))))`;
}

/** The column a reader selects in place of `content_json` (see the module comment). */
export function bodySql(alias: string, fromBlocks: boolean): string {
	if (!fromBlocks) return `${alias}.content_json`;
	return `CASE WHEN ${blocksCurrentSql(alias)} THEN NULL ELSE ${alias}.content_json END`;
}

/**
 * The stored size of an envelope's body, for sizing read batches: `body_bytes` for a
 * block-format envelope (the sum of its rows), so `content_json` is not read just to be
 * measured; the length of `content_json` otherwise. `body_bytes` may exceed what the body
 * measures (an input's text is stored again as its model text), which only makes batches
 * smaller; a limit on the body itself uses `storedBodyBytesSql`, which is exact.
 */
export function bodyBytesSql(alias: string, fromBlocks: boolean): string {
	const json = `octet_length(${alias}.content_json)`;
	if (!fromBlocks) return json;
	return `CASE WHEN ${alias}.body_bytes > 0 AND ${blocksCurrentSql(alias)}
		THEN ${alias}.body_bytes ELSE ${json} END`;
}

/**
 * The UTF-8 length of the envelope's body as readers read it: of the array its rows
 * assemble to when they hold it (`assembledBodyLengthSql`, exactly what `content_json`
 * measures), of `content_json` otherwise.
 */
export function bodyLengthSql(alias: string, fromBlocks: boolean): string {
	const json = `octet_length(${alias}.content_json)`;
	if (!fromBlocks) return json;
	return `(CASE WHEN ${blocksCurrentSql(alias)} THEN ${assembledBodyLengthSql(`${alias}.id`, "bytes")} ELSE ${json} END)`;
}

/**
 * An envelope's body as stored text, read as readers read it and only within bounds:
 * `content_json`, or its rows assembled and serialized (the same length, `bodyLengthSql`).
 * The length is checked before the body is read; `exactBytes` also requires that length.
 * Undefined when there is no such envelope or its body is outside the bounds.
 */
export function boundedBodyText(
	db: Database,
	messageId: string,
	fromBlocks: boolean,
	bounds: { maxBytes: number; exactBytes?: number },
): string | undefined {
	const measured = db
		.query<{ inBlocks: number; bytes: number | null }, [string]>(
			`SELECT ${fromBlocks ? blocksCurrentSql("m") : "0"} AS inBlocks,
				${bodyLengthSql("m", fromBlocks)} AS bytes
			 FROM narrator_messages m WHERE m.id = ? LIMIT 1`,
		)
		.get(messageId);
	const within = (bytes: number | null | undefined): bytes is number =>
		typeof bytes === "number" &&
		bytes <= bounds.maxBytes &&
		(bounds.exactBytes === undefined || bytes === bounds.exactBytes);
	if (!measured || !within(measured.bytes)) return undefined;
	if (!measured.inBlocks)
		return (
			db
				.query<{ body: string }, [string, number]>(
					"SELECT content_json AS body FROM narrator_messages WHERE id = ? AND octet_length(content_json) = ? LIMIT 1",
				)
				.get(messageId, measured.bytes)?.body ?? undefined
		);
	const text = JSON.stringify(blockBodies(db, [messageId]).get(messageId) ?? []);
	return Buffer.byteLength(text) === measured.bytes ? text : undefined;
}

const ID_BATCH = 500;

/** Small per-block identity captured alongside the body in the worker snapshot. */
export interface DisplayBlockLayout {
	id: string;
	ordinal: number;
	kind: string;
	subtype: string | null;
	phase: string;
	revision: number;
	wireId: string | null;
	attemptId: string | null;
	length: number;
	hasOriginal: number;
}
/**
 * Each envelope's block rows, assembled into the array they store, by message id.
 * `charge` sees each stored payload and state before it is parsed, for readers that
 * budget what they decode.
 */
export function blockBodies(
	db: Database,
	messageIds: readonly string[],
	charge?: (stored: string) => void,
	onLayout?: (messageId: string, layout: DisplayBlockLayout) => void,
): Map<string, unknown[]> {
	const rows = new Map<string, Array<{ payload: unknown; state: unknown }>>();
	const layoutFields = onLayout
		? `, id, ordinal, kind, subtype, phase, revision, wire_id AS wireId,
			attempt_id AS attemptId, original_payload IS NOT NULL AS hasOriginal`
		: "";
	for (let start = 0; start < messageIds.length; start += ID_BATCH) {
		const ids = messageIds.slice(start, start + ID_BATCH);
		const batch = db
			.query(
				`SELECT message_id AS messageId, payload, state${layoutFields} FROM narrator_blocks
				 WHERE message_id IN (${ids.map(() => "?").join(",")}) ORDER BY message_id, ordinal`,
			)
			.iterate(...ids) as Iterable<
			{ messageId: string; payload: string; state: string | null } & Omit<
				DisplayBlockLayout,
				"length"
			>
		>;
		for (const row of batch) {
			if (charge) {
				charge(row.payload);
				if (row.state !== null) charge(row.state);
			}
			const list = rows.get(row.messageId) ?? [];
			const payload = parseStored(row.payload);
			if (onLayout) {
				const { messageId, payload: _payload, state: _state, ...layout } = row;
				onLayout(messageId, {
					...layout,
					length: isRecord(payload) && Array.isArray(payload.raw) ? payload.raw.length : -1,
				});
			}
			list.push({ payload, state: parseStored(row.state) });
			rows.set(row.messageId, list);
		}
	}
	return new Map([...rows].map(([id, list]) => [id, assembleContent(list)]));
}

/**
 * The parsed body of each row that selected `bodySql`: assembled from block rows where
 * it came back NULL, parsed from `content_json` otherwise.
 */
export function readBodies(
	db: Database,
	rows: ReadonlyArray<{ id: string; body: string | null }>,
): Map<string, unknown> {
	const fromBlocks = rows.filter((row) => row.body === null).map((row) => row.id);
	const assembled = fromBlocks.length ? blockBodies(db, fromBlocks) : new Map();
	return new Map(
		rows.map((row) => [
			row.id,
			row.body === null ? (assembled.get(row.id) ?? []) : parseStored(row.body),
		]),
	);
}
