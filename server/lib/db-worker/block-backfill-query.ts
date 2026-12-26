/**
 * Read side of the block jobs (docs/BLOCK_STORAGE-DESIGN.md §10.3), run in a read-only
 * db-worker so the main thread never decodes old message bodies:
 *
 *   - `blockBackfillSlice` plans the block rows of the next legacy (`body_format = 1`)
 *     envelopes; the main thread only inserts them.
 *   - `blockVerifySlice` checks block-format envelopes' rows against their stored content
 *     and names the ones that differ.
 *   - `blockProjectionSlice` serves the projection jobs (P3b): `clear` names the envelopes
 *     whose rows assemble to their `content_json`, so the main thread can drop it; `restore`
 *     assembles rows-only envelopes' projections for it to write back.
 *
 * The index worker (services/block-index-worker.ts) runs two more on its own connection: the
 * search index text of the next envelopes' blocks, as the sync's plan gives it
 * ({@link readBlockIndexFill}), and of the blocks that changed ({@link readBlockIndexChanges}).
 *
 * Each slice stops at whichever limit comes first: envelope count, source bytes, or time.
 * Like every worker module, this must not import `server/db/index.ts`.
 */

import type { Database } from "bun:sqlite";
import {
	adoptedLedger,
	blockAssets,
	blockIndexText,
	parseStored,
	planEnvelopeBlocks,
	type PlanLedgerRow,
} from "@shared/narrator-blocks/plan";
import { assembleContent, inAssembledOrder } from "@shared/narrator-blocks/storage";
import type { EnvelopeRole } from "@shared/narrator-blocks/types";
import { keepsProjection, rowsOnlyColumn } from "../narrator-bodies";
import { toolOutputSql } from "../tool-output-sql";

export interface BlockSliceLimits {
	afterRowid: number;
	maxEnvelopes: number;
	maxSourceBytes: number;
	budgetMs: number;
}

export interface BlockBackfillSliceParams extends BlockSliceLimits {
	kind: "blockBackfillSlice";
}

export interface BlockVerifySliceParams extends BlockSliceLimits {
	kind: "blockVerifySlice";
}

/** What an index entry should hold: a block row's text, empty when it has none to be found by. */
export interface BlockIndexEntry {
	rowid: number;
	text: string;
}

export interface BlockIndexFillSlice {
	entries: BlockIndexEntry[];
	/**
	 * Envelopes not computed here: queued for their sync, or whose rows do not line up with their
	 * body. The main thread syncs them, which records their blocks as changed.
	 */
	resync: string[];
	lastRowid: number;
	/** No envelopes are left after `lastRowid`. */
	done: boolean;
}

export interface BlockIndexChangesSlice {
	/** `seqs`: the change rows this entry settles. */
	entries: Array<BlockIndexEntry & { seqs: number[] }>;
	/** Where the next slice of this pass starts. Changes that wait on a sync are behind it. */
	lastSeq: number;
	more: boolean;
}

export interface BlockProjectionSliceParams extends BlockSliceLimits {
	kind: "blockProjectionSlice";
	job: "clear" | "restore";
}

/** One planned row, ready to insert. */
export interface BackfillBlockRow {
	kind: string;
	subtype: string | null;
	phase: string;
	wireId: string | null;
	modelText: string | null;
	payload: string;
	state: string | null;
	modelChars: number;
	byteSize: number;
	assets: Array<[assetId: string, role: string]>;
}

export interface BackfillEnvelope {
	id: string;
	rowid: number;
	createdAt: string;
	/** What the plan was read at; the apply skips an envelope that changed since. */
	bodyRevision: number;
	/** A state-only write (§5.4) moves this, not `bodyRevision`. */
	stateRevision: number;
	ledgerFingerprint: string;
	bodyBytes: number;
	/** Null when the stored content could not be read as an array of elements. */
	blocks: BackfillBlockRow[] | null;
}

export interface BlockBackfillSliceResult {
	envelopes: BackfillEnvelope[];
	/** The last rowid the slice looked at; the job resumes after it. */
	lastRowid: number;
	/** No envelopes are left after `lastRowid`. */
	done: boolean;
}

export interface BlockVerifySliceResult {
	/** Block-format envelopes whose rows do not assemble to their stored content. */
	mismatched: string[];
	checked: number;
	lastRowid: number;
	done: boolean;
}

/** An envelope a projection slice read, at the revisions it was read at. */
export interface ProjectionEnvelope {
	id: string;
	bodyRevision: number;
	stateRevision: number;
	/** `restore`: the array its rows assemble to, serialized. */
	json?: string;
	/** `restore`: `rowsSignature` of the rows it was assembled from. */
	rows?: string;
	/** `clear`: what its column keeps once rows-only (`rowsOnlyColumn`); `[]` when absent. */
	column?: string;
}

export interface BlockProjectionSliceResult {
	/** `clear`: envelopes whose rows assemble to their column. `restore`: their projections. */
	envelopes: ProjectionEnvelope[];
	/** `clear`: envelopes whose rows do not assemble to their column. */
	mismatched: string[];
	checked: number;
	lastRowid: number;
	done: boolean;
}

interface EnvelopeSource {
	rowid: number;
	id: string;
	narratorId: string;
	role: EnvelopeRole;
	contentJson: string | null;
	contentText: string | null;
	parentToolUseId: string | null;
	messageUuid: string | null;
	origin: string | null;
	provider: string | null;
	createdAt: string;
	bodyRevision: number;
	stateRevision: number;
}

type Candidate = { rowid: number; bytes: number };

/** Rowids one statement of `projectionCandidates` covers. */
const SEARCH_ROWIDS = 1_000;

/** What a slice may visit: the candidates found, and how far the search for them went. */
interface Found {
	rows: Candidate[];
	/** The last rowid searched; the next slice goes on after it. */
	searchedTo: number;
	/** Nothing is left past `searchedTo`. */
	done: boolean;
}

function indexed(rows: Candidate[], params: BlockSliceLimits): Found {
	return {
		rows,
		searchedTo: rows.at(-1)?.rowid ?? params.afterRowid,
		done: rows.length < params.maxEnvelopes,
	};
}

/**
 * Rowids and sizes of the next legacy envelopes; bodies are read one at a time within the
 * budget. A literal format, so they come from `idx_messages_legacy_body`.
 */
function legacyCandidates(db: Database, params: BlockSliceLimits): Found {
	const rows = db
		.query(
			`SELECT rowid, coalesce(length(CAST(content_json AS BLOB)), 0) AS bytes
			 FROM narrator_messages WHERE rowid > ? AND body_format = 1 ORDER BY rowid LIMIT ?`,
		)
		.all(params.afterRowid, params.maxEnvelopes) as Candidate[];
	return indexed(rows, params);
}

/**
 * The next block-format envelopes that keep a projection: verify and clear compare rows with
 * the column, which a rows-only envelope (P3b) has none of. No index holds them and they are
 * usually rare, so one statement looking for `maxEnvelopes` of them would read the whole table
 * and be killed at the worker's timeout on a large one, every time from the same cursor. The
 * search goes a range of rowids at a time and stops at the slice's budget; the job's cursor
 * keeps what it covered.
 */
function projectionCandidates(db: Database, params: BlockSliceLimits): Found {
	const started = performance.now();
	const end =
		(db.query("SELECT max(rowid) AS n FROM narrator_messages").get() as { n: number | null }).n ??
		0;
	const range = db.query(
		`SELECT rowid, coalesce(length(CAST(content_json AS BLOB)), 0) AS bytes
		 FROM narrator_messages
		 WHERE rowid > ? AND rowid <= ? AND body_format = 2 AND body_rows_only = 0
		 ORDER BY rowid LIMIT ?`,
	);
	const rows: Candidate[] = [];
	let searchedTo = params.afterRowid;
	while (searchedTo < end) {
		const to = Math.min(end, searchedTo + SEARCH_ROWIDS);
		rows.push(...(range.all(searchedTo, to, params.maxEnvelopes - rows.length) as Candidate[]));
		const last = rows.at(-1);
		if (last && rows.length >= params.maxEnvelopes)
			return { rows, searchedTo: last.rowid, done: false };
		searchedTo = to;
		if (performance.now() - started > params.budgetMs) break;
	}
	return { rows, searchedTo, done: searchedTo >= end };
}

/** The next rows-only envelopes (through `idx_messages_rows_only`), sized by their body. */
function rowsOnlyCandidates(db: Database, params: BlockSliceLimits): Found {
	const rows = db
		.query(
			`SELECT rowid, body_bytes AS bytes FROM narrator_messages
			 WHERE body_rows_only = 1 AND rowid > ? ORDER BY rowid LIMIT ?`,
		)
		.all(params.afterRowid, params.maxEnvelopes) as Candidate[];
	return indexed(rows, params);
}

/** Walk candidates within the slice's byte and time budget; at least one is always taken. */
function withinBudget<T>(
	params: BlockSliceLimits,
	found: Found,
	visit: (rowid: number) => T,
): { results: T[]; lastRowid: number; done: boolean } {
	const started = performance.now();
	const results: T[] = [];
	let lastRowid = params.afterRowid;
	let bytes = 0;
	for (const row of found.rows) {
		if (
			results.length > 0 &&
			(bytes + row.bytes > params.maxSourceBytes || performance.now() - started > params.budgetMs)
		)
			return { results, lastRowid, done: false };
		results.push(visit(row.rowid));
		bytes += row.bytes;
		lastRowid = row.rowid;
	}
	return { results, lastRowid: found.searchedTo, done: found.done };
}

function envelopeAt(db: Database, rowid: number): EnvelopeSource {
	return db
		.query(
			`SELECT rowid, id, narrator_id AS narratorId, role, content_json AS contentJson,
				content_text AS contentText, parent_tool_use_id AS parentToolUseId,
				sdk_message_uuid AS messageUuid, origin, provider, created_at AS createdAt,
				body_revision AS bodyRevision, state_revision AS stateRevision
			 FROM narrator_messages WHERE rowid = ?`,
		)
		.get(rowid) as EnvelopeSource;
}

function ledgerOf(db: Database, messageId: string): PlanLedgerRow[] {
	return db
		.query(
			`SELECT tool_use_id AS toolUseId, tool_name AS toolName, input_json AS inputJson,
				${toolOutputSql()} AS outputJson, status
			 FROM narrator_tool_calls WHERE message_id = ? AND is_internal = 0
			 ORDER BY tool_use_id, execution_attempt, created_at, id`,
		)
		.all(messageId) as PlanLedgerRow[];
}

/** Changes whenever a ledger row of the message is added, removed or rewritten. */
export function ledgerFingerprint(db: Database, messageId: string): string {
	const row = db
		.query(
			`SELECT count(*) AS n, coalesce(sum(model_revision), 0) AS revisions
			 FROM narrator_tool_calls WHERE message_id = ?`,
		)
		.get(messageId) as { n: number; revisions: number };
	return `${row.n}:${row.revisions}`;
}

function planBackfill(db: Database, rowid: number): BackfillEnvelope {
	const source = envelopeAt(db, rowid);
	const base = {
		id: source.id,
		rowid: source.rowid,
		createdAt: source.createdAt,
		bodyRevision: source.bodyRevision,
		stateRevision: source.stateRevision,
		ledgerFingerprint: ledgerFingerprint(db, source.id),
	};
	const content = parseStored(source.contentJson);
	if (!Array.isArray(content)) return { ...base, bodyBytes: 0, blocks: null };
	const planned = planEnvelopeBlocks(
		{
			id: source.id,
			narratorId: source.narratorId,
			role: source.role,
			contentJson: content,
			contentText: source.contentText,
			parentToolUseId: source.parentToolUseId,
			messageUuid: source.messageUuid,
			origin: source.origin,
			provider: source.provider,
		},
		adoptedLedger(ledgerOf(db, source.id)),
	);
	return {
		...base,
		bodyBytes: planned.bodyBytes,
		blocks: planned.blocks.map((block) => ({
			kind: block.draft.kind,
			subtype: block.draft.subtype,
			phase: block.draft.phase,
			wireId: block.draft.wireId,
			modelText: block.draft.modelText,
			payload: block.payload,
			state: block.state,
			modelChars: block.modelChars,
			byteSize: block.byteSize,
			assets: blockAssets(block.draft, block.output),
		})),
	};
}

export function runBlockBackfillSlice(
	db: Database,
	params: BlockBackfillSliceParams,
): BlockBackfillSliceResult {
	const { results, lastRowid, done } = withinBudget(params, legacyCandidates(db, params), (rowid) =>
		planBackfill(db, rowid),
	);
	return { envelopes: results, lastRowid, done };
}

/** What an envelope's block rows assemble to. */
function assembledRows(db: Database, messageId: string): unknown[] {
	const rows = db
		.query("SELECT payload, state FROM narrator_blocks WHERE message_id = ? ORDER BY ordinal")
		.all(messageId) as Array<{ payload: string; state: string | null }>;
	return assembleContent(
		rows.map((row) => ({ payload: parseStored(row.payload), state: parseStored(row.state) })),
	);
}

/** Whether rows assemble to exactly the stored array. */
function assemblesTo(db: Database, messageId: string, stored: unknown[]): boolean {
	return JSON.stringify(assembledRows(db, messageId)) === JSON.stringify(inAssembledOrder(stored));
}

/** Whether a block-format envelope's rows assemble to exactly what it stores. */
function rowsMatch(db: Database, rowid: number): { id: string; matches: boolean } {
	const envelope = db
		.query("SELECT id, content_json AS contentJson FROM narrator_messages WHERE rowid = ?")
		.get(rowid) as { id: string; contentJson: string | null };
	const stored = parseStored(envelope.contentJson);
	// Non-array content keeps no rows by design.
	if (!Array.isArray(stored)) return { id: envelope.id, matches: true };
	return { id: envelope.id, matches: assemblesTo(db, envelope.id, stored) };
}

export function runBlockVerifySlice(
	db: Database,
	params: BlockVerifySliceParams,
): BlockVerifySliceResult {
	const { results, lastRowid, done } = withinBudget(
		params,
		projectionCandidates(db, params),
		(rowid) => rowsMatch(db, rowid),
	);
	return {
		mismatched: results.filter((result) => !result.matches).map((result) => result.id),
		checked: results.length,
		lastRowid,
		done,
	};
}

type ProjectionVisit = { envelope?: ProjectionEnvelope; mismatched?: string };

/**
 * Whether an envelope's stored column may give way to its rows (P3b): `drop` for an array
 * that is not a retention fence (`keepsProjection`) and that its rows assemble to exactly,
 * `mismatch` when they do not, `keep` otherwise. Asked by the clear job, and by the sync
 * queue right after it built an envelope's rows from its column.
 */
export function projectionVerdict(
	db: Database,
	messageId: string,
	stored: unknown,
): "drop" | "keep" | "mismatch" {
	if (!Array.isArray(stored) || keepsProjection(stored)) return "keep";
	return assemblesTo(db, messageId, stored) ? "drop" : "mismatch";
}

/**
 * `clear`: an envelope whose projection can go (`projectionVerdict`), not waiting on its
 * sync. A mismatch is named instead.
 */
function clearable(db: Database, rowid: number): ProjectionVisit {
	const row = db
		.query(
			`SELECT m.id, m.content_json AS contentJson, m.body_revision AS bodyRevision,
				m.state_revision AS stateRevision,
				EXISTS (SELECT 1 FROM narrator_block_sync_queue q WHERE q.message_id = m.id) AS queued
			 FROM narrator_messages m WHERE m.rowid = ?`,
		)
		.get(rowid) as {
		id: string;
		contentJson: string | null;
		bodyRevision: number;
		stateRevision: number;
		queued: number;
	};
	// A queued envelope's rows are about to be rebuilt; a later run sees it settled.
	if (row.queued) return {};
	const stored = parseStored(row.contentJson);
	const verdict = projectionVerdict(db, row.id, stored);
	if (verdict === "mismatch") return { mismatched: row.id };
	if (verdict === "keep") return {};
	const { id, bodyRevision, stateRevision } = row;
	const column = JSON.stringify(rowsOnlyColumn(stored as unknown[]));
	return { envelope: { id, bodyRevision, stateRevision, column } };
}

/**
 * What an envelope's rows are, without reading their bodies: each row's id, revision (it
 * moves with the payload) and state size, in order. A state rewrite by the sync moves no
 * revision of the envelope's, so `restore` checks this too before writing what it read.
 */
export function rowsSignature(db: Database, messageId: string): string {
	return (
		(
			db
				.query(
					`SELECT group_concat(sig, ',') AS sig FROM (
					SELECT id || '.' || revision || '.' || coalesce(octet_length(state), -1) AS sig
					FROM narrator_blocks WHERE message_id = ? ORDER BY ordinal)`,
				)
				.get(messageId) as { sig: string | null }
		).sig ?? ""
	);
}

/** `restore`: a rows-only envelope's projection, assembled from its rows. */
function restorable(db: Database, rowid: number): ProjectionVisit {
	const row = db
		.query(
			`SELECT id, body_revision AS bodyRevision, state_revision AS stateRevision
			 FROM narrator_messages WHERE rowid = ?`,
		)
		.get(rowid) as { id: string; bodyRevision: number; stateRevision: number };
	// Reads here are separate snapshots: rows that moved while being assembled are skipped
	// (a later run reads them settled), and revisions read before them make a stale apply fail.
	const rows = rowsSignature(db, row.id);
	const json = JSON.stringify(assembledRows(db, row.id));
	if (rowsSignature(db, row.id) !== rows) return {};
	return { envelope: { ...row, rows, json } };
}

export function runBlockProjectionSlice(
	db: Database,
	params: BlockProjectionSliceParams,
): BlockProjectionSliceResult {
	const { results, lastRowid, done } =
		params.job === "clear"
			? withinBudget(params, projectionCandidates(db, params), (rowid) => clearable(db, rowid))
			: withinBudget(params, rowsOnlyCandidates(db, params), (rowid) => restorable(db, rowid));
	return {
		envelopes: results.flatMap((result) => (result.envelope ? [result.envelope] : [])),
		mismatched: results.flatMap((result) => (result.mismatched ? [result.mismatched] : [])),
		checked: results.length,
		lastRowid,
		done,
	};
}

/**
 * The index text the sync gives an envelope's blocks, for the blocks `wanted` picks: its body
 * assembled from its rows and planned with its ledger exactly as `syncEnvelope` plans it, each
 * planned block matched to the row at its ordinal. Undefined for an envelope queued for its
 * sync, or whose plan does not line up with its rows: the main thread's own sync handles it.
 */
function plannedTexts(
	db: Database,
	messageId: string,
	wanted: (row: { rowid: number; id: string; phase: string }) => boolean,
):
	| {
			rows: Array<{ rowid: number; id: string; revision: number; kind: string; phase: string }>;
			texts: Array<string | null>;
	  }
	| undefined {
	const source = db
		.query(
			`SELECT m.id, m.narrator_id AS narratorId, m.role, m.content_text AS contentText,
				m.parent_tool_use_id AS parentToolUseId, m.sdk_message_uuid AS messageUuid,
				m.origin, m.provider,
				EXISTS (SELECT 1 FROM narrator_block_sync_queue q WHERE q.message_id = m.id) AS queued
			 FROM narrator_messages m WHERE m.id = ?`,
		)
		.get(messageId) as
		| (Omit<
				EnvelopeSource,
				"rowid" | "contentJson" | "createdAt" | "bodyRevision" | "stateRevision"
		  > & { queued: number })
		| null;
	if (!source || source.queued) return undefined;
	// The columns before the payload: no block body is read for an envelope with nothing wanted.
	const rows = db
		.query(
			`SELECT rowid, id, revision, kind, phase FROM narrator_blocks
			 WHERE message_id = ? ORDER BY ordinal`,
		)
		.all(messageId) as Array<{
		rowid: number;
		id: string;
		revision: number;
		kind: string;
		phase: string;
	}>;
	const picked = rows.map(wanted);
	if (!picked.includes(true)) return { rows, texts: rows.map(() => null) };
	const bodies = db
		.query(
			"SELECT rowid, payload, state FROM narrator_blocks WHERE message_id = ? ORDER BY ordinal",
		)
		.all(messageId) as Array<{ rowid: number; payload: string; state: string | null }>;
	if (bodies.length !== rows.length || bodies.some((body, i) => body.rowid !== rows[i].rowid))
		return undefined;
	const content = assembleContent(
		bodies.map((body) => ({ payload: parseStored(body.payload), state: parseStored(body.state) })),
	);
	const { queued: _queued, ...message } = source;
	const planned = planEnvelopeBlocks(
		{ ...message, contentJson: content },
		adoptedLedger(ledgerOf(db, messageId)),
	).blocks;
	if (
		planned.length !== rows.length ||
		planned.some((plan, ordinal) => plan.draft.kind !== rows[ordinal].kind)
	)
		return undefined;
	return {
		rows,
		texts: rows.map((row, ordinal) =>
			!picked[ordinal]
				? null
				: row.phase === "open"
					? ""
					: blockIndexText(planned[ordinal].draft.canonical, planned[ordinal].output),
		),
	};
}

/**
 * The search index text of the next block-format envelopes' blocks, within the envelope, body
 * byte, index text and time budgets (at least one envelope).
 */
export function readBlockIndexFill(
	db: Database,
	params: BlockSliceLimits & { maxIndexChars: number },
): BlockIndexFillSlice {
	const rows = db
		.query(
			`SELECT rowid, body_bytes AS bytes, id FROM narrator_messages
			 WHERE rowid > ? AND body_format = 2 ORDER BY rowid LIMIT ?`,
		)
		.all(params.afterRowid, params.maxEnvelopes) as Array<Candidate & { id: string }>;
	const started = performance.now();
	const slice: BlockIndexFillSlice = {
		entries: [],
		resync: [],
		lastRowid: params.afterRowid,
		done: false,
	};
	let bytes = 0;
	let chars = 0;
	let read = 0;
	for (const row of rows) {
		if (
			read > 0 &&
			(bytes >= params.maxSourceBytes ||
				chars >= params.maxIndexChars ||
				performance.now() - started > params.budgetMs)
		)
			return slice;
		read++;
		const planned = plannedTexts(db, row.id, () => true);
		if (!planned) slice.resync.push(row.id);
		else
			planned.rows.forEach((block, ordinal) => {
				const text = planned.texts[ordinal] ?? "";
				slice.entries.push({ rowid: block.rowid, text });
				chars += text.length;
			});
		bytes += row.bytes;
		slice.lastRowid = row.rowid;
	}
	slice.done = rows.length < params.maxEnvelopes;
	return slice;
}

/**
 * What the index should hold for the next changed blocks (`narrator_block_index_changes`), from
 * the rows as they are now: a deleted block's rowid has no text, one reused has its new block's.
 * A block whose envelope is still queued for its sync is left for a later pass. Stops at
 * `maxIndexChars` or `budgetMs`, after at least one envelope.
 */
export function readBlockIndexChanges(
	db: Database,
	params: { afterSeq: number; maxRows: number; maxIndexChars: number; budgetMs: number },
): BlockIndexChangesSlice {
	const changes = db
		.query(
			`SELECT seq, block_rowid AS rowid FROM narrator_block_index_changes
			 WHERE seq > ? ORDER BY seq LIMIT ?`,
		)
		.all(params.afterSeq, params.maxRows) as Array<{ seq: number; rowid: number }>;
	const seqs = new Map<number, number[]>();
	for (const change of changes) {
		const known = seqs.get(change.rowid);
		if (known) known.push(change.seq);
		else seqs.set(change.rowid, [change.seq]);
	}
	const entries: BlockIndexChangesSlice["entries"] = [];
	const add = (rowid: number, text: string) =>
		entries.push({ rowid, text, seqs: seqs.get(rowid) ?? [] });
	const message = db.query("SELECT message_id AS id FROM narrator_blocks WHERE rowid = ?");
	const byMessage = new Map<string, Set<number>>();
	for (const rowid of seqs.keys()) {
		const owner = message.get(rowid) as { id: string } | null;
		if (!owner) add(rowid, "");
		else {
			const blocks = byMessage.get(owner.id);
			if (blocks) blocks.add(rowid);
			else byMessage.set(owner.id, new Set([rowid]));
		}
	}
	const started = performance.now();
	let chars = 0;
	let read = 0;
	// The first change this slice had no room for: the next slice starts at it.
	let unread = Number.POSITIVE_INFINITY;
	for (const [id, blocks] of byMessage) {
		if (
			read > 0 &&
			(chars >= params.maxIndexChars || performance.now() - started > params.budgetMs)
		) {
			for (const rowid of blocks) unread = Math.min(unread, seqs.get(rowid)?.[0] ?? unread);
			continue;
		}
		read++;
		const planned = plannedTexts(db, id, (row) => blocks.has(row.rowid));
		if (!planned) continue;
		planned.rows.forEach((row, ordinal) => {
			const text = planned.texts[ordinal];
			if (text === null) return;
			add(row.rowid, text);
			chars += text.length;
		});
	}
	const lastSeq = changes.at(-1)?.seq ?? params.afterSeq;
	if (unread !== Number.POSITIVE_INFINITY) return { entries, lastSeq: unread - 1, more: true };
	return { entries, lastSeq, more: changes.length === params.maxRows };
}
