/**
 * narrator-block-sync.ts — keep an envelope's `narrator_blocks` rows equal to its stored
 * content (docs/BLOCK_STORAGE-DESIGN.md §4, P1).
 *
 * In P1 every reader still reads `content_json`; envelopes written with `body_format = 2`
 * additionally carry their blocks (`shared/narrator-blocks/storage.ts` maps one onto the
 * other losslessly). `syncEnvelope` brings the rows in line with the content and ledger
 * inside the caller's transaction:
 *   - rows keep their id across rewrites (`matchBlocks`: by identity, then by payload in
 *     order, then by type in place), so attempt ids, lineage and timestamps survive a
 *     checkpoint or an edit, and a removed block's id never passes to a neighbour;
 *   - a row is written only when what it stores changed, so a streaming checkpoint of one
 *     item writes that one block; one that changed only the envelope's last item also plans
 *     only that block (`syncTail`), and a step's seal turns its open rows in place
 *     (`sealEnvelopeNow`), where the rows are known to be current (P3f);
 *   - each tool block becomes the `block_id` of its ledger attempts, and the assets and
 *     the block search index follow the rows.
 *
 * Store operations sync the envelopes they write. Everything else converges through
 * `narrator_block_sync_queue`: generated triggers enqueue every block-format envelope whose
 * content or tool ledger changes. A store transaction ends by syncing what its own writes
 * queued (`flushQueuedSince`); a sweep drains the rest in short budgeted transactions, after
 * a restart too, so a write never pays for another writer's backlog.
 *
 * A queued envelope whose content is still what its rows were built from (rows-only, or its
 * column hashes as it did then, `blocks_content_hash`) can only have had its ledger move: only
 * the tool blocks whose adopted attempt changed (`ledger_revision`) are re-derived, each from
 * its own elements and attempt. No sync reads a tool output it does not need, and none writes
 * search index text: it queues the block (narrator-block-index.ts), and a background job
 * writes the text off the writer's transaction.
 */

import type { DecodableMessage } from "@shared/narrator-blocks/decode";
import {
	adoptedLedger,
	blockAssets,
	parseStored as parse,
	planBlock,
	planEnvelopeBlocks,
	type PlanLedgerRow,
	type PlannedBlock,
	splitPlannedEnvelope,
} from "@shared/narrator-blocks/plan";
import {
	clearedToolOutputSql,
	isHistoryProtectedContent,
	redactToolPayloadElement,
} from "@shared/narrator-blocks/retention";
import {
	assembleContent,
	type BlockDraft,
	inAssembledOrder,
	isStateOnlyChange,
	type MatchableBlock,
	matchBlocks,
	separateState,
	splitEnvelope,
} from "@shared/narrator-blocks/storage";
import type { EnvelopeRole } from "@shared/narrator-blocks/types";
import * as database from "../db";
import { removeBlockIndexText } from "../db/fts";
import { measureMessageCharacters, queueContextCharacterRefresh } from "../lib/context-characters";
import { runAtDbSite } from "../lib/db-busy";
import { projectionVerdict } from "../lib/db-worker/block-backfill-query";
import { hotSafe } from "../lib/hot-safe";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import { bodySql, keepsProjection, readBodies, rowsOnlyColumn } from "../lib/narrator-bodies";
import { settings } from "../lib/settings";
import { toolOutputSql } from "../lib/tool-output-sql";
import { blockIdForElement, reassignBlockIdForElement } from "./narrator-block-ids";
import {
	queueBlockIndex,
	recoverBlockIndex,
	stopBlockIndex,
	unqueueBlockIndex,
} from "./narrator-block-index";
import { blockReadsEnabled, noteRowsOnlyEnvelopes } from "./narrator-block-scans";
import { activeTurnId, runningTurnEnvelopes } from "./narrator-turns";

/** How incomplete output and reasoning are read: still streaming, sealed, or as they were. */
export type SyncMode = "streaming" | "sealed" | "keep";

/** What a write stamps on the blocks it creates (§3.6). */
export interface BlockStamp {
	/** The provider request that produced the new blocks; a discard drops them by it. */
	attemptId?: string | null;
}

/** The `body_format` a newly written envelope gets. */
export function newEnvelopeFormat(): 1 | 2 {
	if (!settings.narratorBlocks?.write || !hasBlockSchema()) return 1;
	startSweep();
	return 2;
}

// === What the column stores (§10.4, P3b) ===

/**
 * Whether new block-format bodies are kept only in their rows: `narratorBlocks.compactJson`
 * on SQLite, with block writes and reads both on.
 */
export function rowsOnlyWrites(): boolean {
	const blocks = settings.narratorBlocks;
	return (
		database.activeDatabaseBackend === "sqlite" &&
		!!blocks?.compactJson &&
		!!blocks.write &&
		!!blocks.read &&
		hasBlockSchema()
	);
}

/**
 * The `content_json` and `body_rows_only` an envelope of `bodyFormat` is stored with for
 * `content`: `rowsOnlyColumn` (`[]`, a compact marker's lifecycle stub) and 1 when its body
 * is kept only in its rows (`rowsOnlyWrites`, a block-format envelope that is not a
 * retention fence), the body itself and 0 otherwise.
 */
export function storedProjection(
	bodyFormat: number | null | undefined,
	content: unknown,
): { contentJson: unknown; bodyRowsOnly: 0 | 1 } {
	const rowsOnly =
		bodyFormat === 2 && Array.isArray(content) && !keepsProjection(content) && rowsOnlyWrites();
	if (!rowsOnly) return { contentJson: content, bodyRowsOnly: 0 };
	noteRowsOnlyEnvelopes(true);
	return { contentJson: rowsOnlyColumn(content), bodyRowsOnly: 1 };
}

/**
 * Drop a verified envelope's `content_json` projection, leaving it rows-only (P3b): the
 * first parameter is what the column keeps (`rowsOnlyColumn`), the second the envelope.
 * A state-only write (`state_revision`): the model's view and the rows stay as they are, so
 * nothing is bumped or queued (trigger contract v3). The clear job narrows it further to the
 * revisions it read.
 */
export const DROP_PROJECTION_SQL = `UPDATE narrator_messages SET content_json = ?, body_rows_only = 1,
	state_revision = state_revision + 1
	WHERE id = ? AND body_format = 2 AND body_rows_only = 0`;

/** Columns every newly written envelope gets: its format and its run (§3.6). */
export function newEnvelopeColumns(narratorId: string): {
	bodyFormat: 1 | 2;
	turnId: string | null;
} {
	return { bodyFormat: newEnvelopeFormat(), turnId: activeTurnId(narratorId) };
}

let blockSchema: boolean | undefined;

/** Whether this database has block storage (a schema predating it writes legacy rows). */
function hasBlockSchema(): boolean {
	blockSchema ??= !!database.sqlite
		.prepare(
			"SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'narrator_block_sync_queue'",
		)
		.get();
	return blockSchema;
}

/**
 * Most envelopes a transaction syncs from the queue. A store write queues the few it
 * touched; anything beyond this (a bulk copy queued on purpose) is left to the sweep.
 */
const FLUSH_LIMIT = 64;

/**
 * The sync queue's high-water mark. A store transaction takes it before its writes: the
 * envelopes queued after it are the ones its own writes queued (`flushQueuedSince`).
 *
 * Callers open that transaction with `{ behavior: "immediate" }`. The mark is a read, so a
 * deferred transaction is a reader by the time it upgrades to a write lock, and SQLite then
 * skips the busy handler and reports "database is locked" at once. `immediate` waits for the
 * lock under `busy_timeout` instead.
 */
export function syncQueueMark(): number {
	if (!hasBlockSchema()) return 0;
	return (
		database.sqlite
			.prepare("SELECT coalesce(max(rowid), 0) AS mark FROM narrator_block_sync_queue")
			.get() as { mark: number }
	).mark;
}

/**
 * Sync what the caller's transaction queued since `mark`, as the last write of a store
 * transaction. An envelope another writer queued earlier is the sweep's, even when this
 * transaction changed it too (its entry was there already): the sweep drains in short
 * budgeted transactions, so no write pays for anyone else's backlog. Readers read a queued
 * envelope from its column meanwhile, as before.
 */
export function flushQueuedSince(mark: number, limit = FLUSH_LIMIT): number {
	if (!hasBlockSchema()) return 0;
	const ids = (
		database.sqlite
			.prepare(
				"SELECT message_id AS id FROM narrator_block_sync_queue WHERE rowid > ? ORDER BY rowid LIMIT ?",
			)
			.all(mark, limit) as Array<{ id: string }>
	).map((row) => row.id);
	const done = database.sqlite.prepare(
		"DELETE FROM narrator_block_sync_queue WHERE message_id = ?",
	);
	for (const id of ids) {
		syncQueuedEnvelope(id);
		done.run(id);
	}
	return ids.length;
}

/** Sync the oldest queued envelopes, whoever queued them (tests, maintenance). */
export function flushChangedEnvelopes(limit = FLUSH_LIMIT): number {
	return flushQueuedSince(0, limit);
}

/** Sync one envelope if it is queued, and take it off the queue (a reader about to send it). */
export function syncQueuedEnvelopeNow(messageId: string): void {
	if (!hasBlockSchema()) return;
	if (
		!database.sqlite
			.prepare("SELECT 1 FROM narrator_block_sync_queue WHERE message_id = ?")
			.get(messageId)
	)
		return;
	syncQueuedEnvelope(messageId);
	database.sqlite
		.prepare("DELETE FROM narrator_block_sync_queue WHERE message_id = ?")
		.run(messageId);
}

/** The envelopes synced since each open `watchSyncs` began. */
const syncWatches = hotSafe("narrator-block-sync:watches", () => new Set<Set<string>>());

/**
 * Record every envelope synced from now until `stop`. A reader that computed something from
 * an envelope as it was (the reindex job's worker) checks this before writing it: whatever
 * changes an envelope's rows or ledger reaches a sync, since the store syncs what it writes
 * and triggers queue the rest, so an envelope neither synced since nor queued is as read.
 */
export function watchSyncs(): { synced: ReadonlySet<string>; stop(): void } {
	const synced = new Set<string>();
	syncWatches.add(synced);
	return { synced, stop: () => syncWatches.delete(synced) };
}

/**
 * Sync one envelope now and take it off the queue. A writer that just wrote the body
 * passes it as `content`, so the rows are built from what it wrote, not read back.
 */
export function syncEnvelopeNow(
	messageId: string,
	mode: SyncMode = "keep",
	stamp: BlockStamp = {},
	content?: unknown,
	options: { previous?: readonly unknown[] } = {},
): void {
	if (!hasBlockSchema()) return;
	syncEnvelope(messageId, mode, stamp, content, { previous: options.previous });
	database.sqlite
		.prepare("DELETE FROM narrator_block_sync_queue WHERE message_id = ?")
		.run(messageId);
}

/**
 * Whether the envelope's sync is owed already: a write the caller did not make queued it
 * (a ledger change, a raw rewrite). Its rows may then lag what readers read, so a writer
 * that would rely on them standing for the body it read (`syncTail`, `sealEnvelopeNow`,
 * `patchReasoningState`) takes the full path instead.
 */
export function isEnvelopeQueued(messageId: string): boolean {
	if (!hasBlockSchema()) return false;
	return !!database.sqlite
		.prepare("SELECT 1 FROM narrator_block_sync_queue WHERE message_id = ?")
		.get(messageId);
}

/**
 * The writes that take a shortcut when the rows are known to be current (P3f): a streaming
 * checkpoint's tail sync, a seal in place, a reasoning item's state patch. Counted for tests
 * and benchmarks; `enabled` false makes each take its full path (the equivalence tests).
 */
export const blockSyncFastPaths = hotSafe("narrator-block-sync:fast-paths", () => ({
	enabled: true,
	tail: 0,
	seal: 0,
	state: 0,
}));

// === A step's flat text (P3f) ===

/**
 * Envelopes a streaming checkpoint left their flat text to, and when (ms). Only a hint for
 * the sweep's catch-all (`settleIdleStepText`): the marker itself is in the row
 * (`context_chars_json IS NULL`), so a restart finds what a crash left (`recoverBlockStorage`).
 */
const pendingStepText = hotSafe(
	"narrator-block-sync:pending-step-text",
	() => new Map<string, number>(),
);
/** A step no checkpoint has written for this long has its flat text written by the sweep. */
const STEP_TEXT_IDLE_MS = 30_000;

/**
 * Whether a streaming checkpoint of an envelope of this format leaves its flat text
 * (`content_text`) and character segments (`context_chars_json`) to the step's seal instead
 * of rewriting both on every item: block-format envelopes, whose rows the step's readers
 * read (§5.2: search, the flat-text preview and the context meter follow at the seal).
 * Legacy-format envelopes and PostgreSQL keep writing them per checkpoint.
 */
export function defersStepText(bodyFormat: number | null | undefined): boolean {
	return bodyFormat === 2 && database.activeDatabaseBackend === "sqlite" && hasBlockSchema();
}

/**
 * Inside a checkpoint's transaction: mark the envelope's flat text as owed to the seal. The
 * marker is `context_chars_json` NULL (written once per step; readers already read NULL as
 * no segments), so the checkpoint itself rewrites neither column.
 */
export function deferStepText(messageId: string): void {
	database.sqlite
		.prepare(
			"UPDATE narrator_messages SET context_chars_json = NULL WHERE id = ? AND context_chars_json IS NOT NULL",
		)
		.run(messageId);
	pendingStepText.set(messageId, Date.now());
}

/** An assistant body's flat text, as its checkpoints wrote it: its text items, one per line. */
export function assistantFlatText(content: readonly unknown[]): string | null {
	const parts: string[] = [];
	for (const element of content) {
		const entry = elementRecord(element);
		if (entry?.type === "text" && typeof entry.text === "string") parts.push(entry.text);
	}
	return parts.join("\n") || null;
}

/**
 * SQL (over `narrator_messages`): an assistant step whose checkpoints left its flat text
 * owed. Its `content_text` lags the body until the seal, so a reader of the latest step's
 * text reads it from the body (`assistantFlatText`). An envelope converted from history
 * whose character stats were never filled matches too, owing nothing: its body is its
 * text all the same.
 */
export const STEP_TEXT_OWED_SQL = `(narrator_messages.role = 'assistant'
	AND narrator_messages.body_format = 2 AND narrator_messages.context_chars_json IS NULL)`;

/** Whether a step's checkpoints left this envelope's flat text owed to its seal. */
export function owesStepText(messageId: string): boolean {
	if (database.activeDatabaseBackend !== "sqlite" || !hasBlockSchema()) return false;
	return !!database.sqlite
		.prepare(
			`SELECT 1 FROM narrator_messages WHERE id = ? AND context_chars_json IS NULL
				AND role = 'assistant' AND body_format = 2`,
		)
		.get(messageId);
}

/**
 * Write the flat text and character segments a step's checkpoints left owed (a no-op for
 * an envelope that owes none), from the body as readers read it, inside the caller's
 * transaction. Returns the narrator whose context characters then need a refresh, or null
 * when nothing was written.
 */
function settleStepText(messageId: string): string | null {
	pendingStepText.delete(messageId);
	if (database.activeDatabaseBackend !== "sqlite" || !hasBlockSchema()) return null;
	const row = database.sqlite
		.prepare(
			`SELECT narrator_id AS narratorId, role, body_format AS bodyFormat FROM narrator_messages
			 WHERE id = ? AND context_chars_json IS NULL`,
		)
		.get(messageId) as { narratorId: string; role: string; bodyFormat: number } | null;
	if (!row || row.role !== "assistant" || row.bodyFormat !== 2) return null;
	// Retention owns a protected envelope's derived columns.
	if (isEnvelopeHistoryProtected(messageId)) return null;
	const body = envelopeBody(messageId);
	if (!Array.isArray(body)) return null;
	database.sqlite
		.prepare("UPDATE narrator_messages SET content_text = ?, context_chars_json = ? WHERE id = ?")
		.run(
			assistantFlatText(body),
			JSON.stringify(measureMessageCharacters("assistant", body)),
			messageId,
		);
	return row.narratorId;
}

/**
 * The catch-all for a step whose seal never came (a writer that stopped without one): an
 * envelope no checkpoint has written for `STEP_TEXT_IDLE_MS` gets its flat text now. A later
 * checkpoint of the same step marks it again.
 */
function settleIdleStepText(): void {
	if (!pendingStepText.size) return;
	const cutoff = Date.now() - STEP_TEXT_IDLE_MS;
	const idle = [...pendingStepText].filter(([, at]) => at <= cutoff).map(([id]) => id);
	for (const messageId of idle) {
		const narratorId = database.sqlite.transaction(() => settleStepText(messageId)).immediate();
		if (narratorId) queueContextCharacterRefresh(narratorId, messageId);
	}
}

/**
 * Startup: the steps a crash cut off before their seal (its open items, and the last
 * envelope of every run it left running) get the flat text their checkpoints owed. Runs
 * before the open items are marked interrupted and before the runs are closed.
 */
function settleInterruptedStepText(): number {
	const candidates = new Set(
		(
			database.sqlite
				.prepare(
					`SELECT DISTINCT message_id AS id FROM narrator_blocks
					 WHERE phase = 'open' AND kind IN ('output', 'reasoning')`,
				)
				.all() as Array<{ id: string }>
		).map((row) => row.id),
	);
	for (const id of runningTurnEnvelopes()) candidates.add(id);
	let settled = 0;
	database.sqlite
		.transaction(() => {
			for (const id of candidates) if (settleStepText(id)) settled++;
		})
		.immediate();
	return settled;
}

/** Envelope columns the blocks derive from; a seal that changes one re-plans them. */
const DERIVED_FROM = ["role", "origin", "parentToolUseId", "provider", "contentText", "bodyFormat"];

/** Whether a write of these columns leaves every block as it was planned. */
export function keepsBlockPlan(columns: Iterable<string>): boolean {
	for (const column of columns) if (DERIVED_FROM.includes(column)) return false;
	return true;
}

/**
 * Seal a step's envelope (the step ended: `assistant_message`, or a kept partial after a
 * stop) and take it off the queue: its output and reasoning items still streaming become
 * interrupted, as a sealing sync makes them, and the flat text and character segments its
 * checkpoints left to the seal are written (`settleStepText`). Returns the narrator whose
 * context characters then need a refresh, or null.
 *
 * A sealing sync differs from the streaming one its rows were last built by only in that
 * phase (`splitEnvelope`'s `streaming`): every other column, asset and binding plans the
 * same. So where the rows are known to be current (rows-only, not queued, none retired) the
 * seal is one UPDATE of the open rows instead of a re-plan of the whole body
 * (`narrator-block-sync-tail.test.ts` checks both give the same rows). Elsewhere it is the
 * full sealing sync, as it is when the caller changed a column the blocks derive from
 * (`replan`).
 */
export function sealEnvelopeNow(
	messageId: string,
	stamp: BlockStamp = {},
	options: { replan?: boolean } = {},
): string | null {
	if (!hasBlockSchema()) return null;
	// Taken before the flat text is written, which queues the envelope: an assistant's rows
	// never derive from that column (the decoder's flat-text fallback has no position).
	const queued = isEnvelopeQueued(messageId);
	const narratorId = settleStepText(messageId);
	const row = envelopeRow(messageId);
	if (
		blockSyncFastPaths.enabled &&
		!options.replan &&
		row?.bodyFormat === 2 &&
		row.rowsOnly &&
		retiredRows.size === 0 &&
		!queued &&
		!isEnvelopeHistoryProtected(messageId)
	) {
		for (const watch of syncWatches) watch.add(messageId);
		const sealed = database.sqlite
			.prepare(
				`UPDATE narrator_blocks SET phase = 'aborted', revision = revision + 1,
					completed_at = coalesce(completed_at, ?)
				 WHERE message_id = ? AND phase = 'open' AND kind IN ('output', 'reasoning')
				 RETURNING id`,
			)
			.all(new Date().toISOString(), messageId) as Array<{ id: string }>;
		for (const block of sealed) queueBlockIndex(block.id);
		blockSyncFastPaths.seal++;
	} else syncEnvelope(messageId, "sealed", stamp);
	database.sqlite
		.prepare("DELETE FROM narrator_block_sync_queue WHERE message_id = ?")
		.run(messageId);
	return narratorId;
}

/**
 * Rewrite the search index text of every sealed block of one envelope, computed as a sync
 * computes it (the reindex job, §4.6): the block index is contentless, so its text can only
 * be recomputed from the rows and the ledger. The rows themselves change only where they
 * differ from the body, as in any sync.
 */
export function reindexEnvelope(messageId: string): void {
	if (!hasBlockSchema()) return;
	syncEnvelope(messageId, "keep", {}, undefined, { reindex: true });
	database.sqlite
		.prepare("DELETE FROM narrator_block_sync_queue WHERE message_id = ?")
		.run(messageId);
}

/**
 * Rebuild an envelope's rows from what `content_json` stores, for a check that found them
 * differing from it (the dual-write audit and the backfill's verify): the column is the
 * reference they are checked against.
 */
export function resyncFromColumn(messageId: string, stored?: unknown): void {
	if (!hasBlockSchema()) return;
	const row = database.sqlite
		.prepare(
			"SELECT content_json AS contentJson, body_rows_only AS rowsOnly FROM narrator_messages WHERE id = ?",
		)
		.get(messageId) as { contentJson: string | null; rowsOnly: number } | null;
	// A rows-only envelope's column is no reference: its rows are its only copy.
	if (!row || row.rowsOnly) return;
	syncEnvelopeNow(messageId, "keep", {}, stored ?? parse(row.contentJson));
}

const SWEEP_INTERVAL_MS = 5_000;
/** While a backlog remains, the next sweep comes this soon (or later, paced by the last). */
const SWEEP_BACKLOG_DELAY_MS = 100;
/** After a sweep of T ms with a backlog left, the next waits at least this many times T. */
const SWEEP_PACE_FACTOR = 3;
const SWEEP_BATCH = 20;
/** The sweep's name in lock diagnostics (`lib/db-busy.ts:runAtDbSite`). */
const SWEEP_SITE = "narrator-block-sync:sweep";
/** Main-thread time one sweep may spend; each batch is its own short transaction. */
const SWEEP_BUDGET_MS = 25;
/** A single envelope's sync past this is logged (at most once a minute). */
const SLOW_SYNC_MS = 50;
let sweep: ReturnType<typeof setTimeout> | undefined;
const slowSyncLog = hotSafe("narrator-block-sync:slow", () => ({ at: 0, suppressed: 0 }));

/**
 * Drain the queue, oldest first, in small transactions until it is empty or the budget is
 * spent; the budget is checked after every envelope. Returns whether entries remain.
 */
function drainQueue(budgetMs: number): { synced: number; more: boolean } {
	const started = performance.now();
	let synced = 0;
	const done = database.sqlite.prepare(
		"DELETE FROM narrator_block_sync_queue WHERE message_id = ?",
	);
	for (;;) {
		const batch = database.sqlite.transaction(() => {
			const ids = (
				database.sqlite
					.prepare("SELECT message_id AS id FROM narrator_block_sync_queue ORDER BY rowid LIMIT ?")
					.all(SWEEP_BATCH) as Array<{ id: string }>
			).map((row) => row.id);
			let count = 0;
			for (const id of ids) {
				syncQueuedEnvelope(id);
				done.run(id);
				count++;
				if (performance.now() - started >= budgetMs) break;
			}
			return { count, more: ids.length === SWEEP_BATCH || count < ids.length };
		})();
		synced += batch.count;
		if (!batch.more || performance.now() - started >= budgetMs) return { synced, more: batch.more };
	}
}

function startSweep(): void {
	if (sweep) return;
	scheduleSweep(SWEEP_INTERVAL_MS);
}

function scheduleSweep(delayMs: number): void {
	sweep = setTimeout(runSweep, delayMs);
	sweep.unref?.();
}

function runSweep(): void {
	let next = SWEEP_INTERVAL_MS;
	try {
		const started = performance.now();
		// Named for lock diagnostics: release builds cannot name this call site from the stack.
		const { synced, more } = runAtDbSite(SWEEP_SITE, () => drainQueue(SWEEP_BUDGET_MS));
		if (synced) logger.debug("Synced queued block rows", { synced, more });
		settleIdleStepText();
		if (more)
			next = Math.max(
				SWEEP_BACKLOG_DELAY_MS,
				Math.ceil((performance.now() - started) * SWEEP_PACE_FACTOR),
			);
	} catch (error) {
		logger.warn("Block sync sweep failed", { error: String(error) });
		if (/closed/i.test(String(error))) {
			stopBlockSyncSweep();
			return;
		}
	}
	// Stopped while it ran.
	if (sweep === undefined) return;
	scheduleSweep(next);
}

export function stopBlockSyncSweep(): void {
	if (sweep) clearTimeout(sweep);
	sweep = undefined;
	stopBlockIndex();
}

/**
 * Startup: nothing streams yet, so items an earlier process left `open` were interrupted
 * (§5.3), and the steps it cut off get the flat text their checkpoints left to a seal that
 * never came (P3f); then drain what it left queued, and keep draining from here on.
 */
export function recoverBlockStorage(): number {
	if (!hasBlockSchema()) return 0;
	const settled = settleInterruptedStepText();
	if (settled) logger.info("Wrote the flat text of interrupted steps", { settled });
	const interrupted = database.sqlite
		.prepare(
			`UPDATE narrator_blocks SET phase = 'aborted', revision = revision + 1,
				completed_at = coalesce(completed_at, ?)
			 WHERE phase = 'open' AND kind IN ('output', 'reasoning')`,
		)
		.run(new Date().toISOString()).changes;
	drainQueue(SWEEP_BUDGET_MS);
	auditRecentEnvelopes();
	startSweep();
	recoverBlockIndex();
	return interrupted;
}

const AUDIT_ENVELOPES = 50;

/**
 * Dual-write check (P1 exit criterion): the newest block-format envelopes that keep a
 * projection (not rows-only) must assemble from their rows to exactly what they store. A
 * mismatch is logged and re-synced.
 * Returns the ids that differed.
 */
export function auditRecentEnvelopes(limit = AUDIT_ENVELOPES): string[] {
	if (!hasBlockSchema()) return [];
	const rows = database.sqlite
		.prepare(
			`SELECT id, content_json AS contentJson FROM narrator_messages
			 WHERE body_format = 2 AND body_rows_only = 0 ORDER BY rowid DESC LIMIT ?`,
		)
		.all(limit) as Array<{ id: string; contentJson: string | null }>;
	const differing = rows.flatMap((row) => {
		const stored = parse(row.contentJson);
		if (!Array.isArray(stored)) return [];
		const blocks = database.sqlite
			.prepare("SELECT payload, state FROM narrator_blocks WHERE message_id = ? ORDER BY ordinal")
			.all(row.id) as Array<{ payload: string; state: string | null }>;
		const assembled = assembleContent(
			blocks.map((block) => ({ payload: parse(block.payload), state: parse(block.state) })),
		);
		return JSON.stringify(assembled) === JSON.stringify(inAssembledOrder(stored))
			? []
			: [{ id: row.id, stored }];
	});
	if (differing.length) {
		const messageIds = differing.map((envelope) => envelope.id);
		logger.warn("Block rows differed from their envelope; re-synced", { messageIds });
		database.sqlite.transaction(() => {
			for (const { id, stored } of differing) resyncFromColumn(id, stored);
		})();
		return messageIds;
	}
	return [];
}

// === Sync ===

interface EnvelopeRow {
	id: string;
	narratorId: string;
	role: EnvelopeRole;
	contentText: string | null;
	parentToolUseId: string | null;
	messageUuid: string | null;
	origin: string | null;
	provider: string | null;
	bodyFormat: number;
	/** 1: the rows are the body (`body_rows_only`). */
	rowsOnly: number;
}

interface BlockRow {
	id: string;
	ordinal: number;
	kind: string;
	subtype: string | null;
	phase: string;
	wireId: string | null;
	modelText: string | null;
	payload: string;
	state: string | null;
	revision: number;
	modelChars: number;
	ledgerRevision: string | null;
}

/**
 * Rows a writer removed together with the elements they held (a delete by block id,
 * §5.5). While `withRetiredBlocks` runs, syncs and copies treat them as gone already, so
 * no remaining block can continue one even where the content left behind is ambiguous
 * (two identical id-less texts).
 */
let retiredRows: ReadonlySet<string> = new Set();

/** Run a synchronous write (a transaction) with these block rows retired. */
export function withRetiredBlocks<T>(rowIds: Iterable<string>, write: () => T): T {
	const outer = retiredRows;
	retiredRows = new Set([...outer, ...rowIds]);
	try {
		return write();
	} finally {
		retiredRows = outer;
	}
}

/**
 * Rows in ordinal order as `matchBlocks` takes them: each keyed by what the codec makes of
 * the content they assemble. Rows the codec would group differently match nothing.
 */
function keyed(
	message: Omit<DecodableMessage, "contentJson">,
	rows: ReadonlyArray<{ id: string; payload: string; state: string | null }>,
): MatchableBlock[] {
	const keys = splitEnvelope({
		...message,
		contentJson: assembleContent(
			rows.map((row) => ({ payload: parse(row.payload), state: parse(row.state) })),
		),
	}).blocks.map((draft) => draft.key);
	return rows.map((row, index) => ({
		key: keys.length === rows.length ? keys[index] : `unmatched:${row.id}`,
		payload: row.payload,
	}));
}

/** The element identity a codec key names exactly (`type:identity`); none for positional keys. */
function elementIdentity(key: string): string | undefined {
	const colon = key.indexOf(":");
	return colon > 0 && !/~\d+$/.test(key) ? key.slice(colon + 1) : undefined;
}

/**
 * A new row's id. A streaming element's row takes the block id handed out when the item
 * opened (`narrator-block-ids.ts`, §5.2), or hands one out now for its later deltas;
 * every other row gets a fresh id.
 */
function newRowId(narratorId: string, key: string, mode: SyncMode): string {
	const identity = mode === "streaming" ? elementIdentity(key) : undefined;
	if (!identity) return generateId();
	const { blockId } = blockIdForElement(narratorId, identity);
	if (!database.sqlite.prepare("SELECT 1 FROM narrator_blocks WHERE id = ?").get(blockId))
		return blockId;
	// The id names a row already (a copy of the envelope kept the element): use a new one.
	const fresh = generateId();
	reassignBlockIdForElement(narratorId, identity, fresh);
	return fresh;
}

/** A ledger attempt as the sync reads it: everything planning reads, and its identity. */
interface LedgerRow extends PlanLedgerRow {
	id: string;
	modelRevision: number;
}

/**
 * The output column as planning reads it: whether it marks a broken call (the only thing a
 * block's columns take from a result), never the result itself, which can be megabytes.
 * `instr` rules out nearly every output before any JSON is parsed.
 */
/** The call's effective result (side table, else the legacy column) in `FROM narrator_tool_calls`. */
const LEDGER_OUTPUT_SQL = toolOutputSql();

const BROKEN_OUTPUT_SQL = `CASE WHEN instr(${LEDGER_OUTPUT_SQL}, '"_broken"') > 0 AND json_valid(${LEDGER_OUTPUT_SQL})
	AND json_type(${LEDGER_OUTPUT_SQL}, '$._broken') = 'true' THEN '{"_broken":true}' END`;

export const CLEARED_TOOL_OUTPUT_SQL = clearedToolOutputSql();

const LEDGER_COLUMNS = `id, tool_use_id AS toolUseId, tool_name AS toolName,
	CASE WHEN ${CLEARED_TOOL_OUTPUT_SQL} THEN NULL ELSE input_json END AS inputJson,
	CASE WHEN ${CLEARED_TOOL_OUTPUT_SQL} THEN ${LEDGER_OUTPUT_SQL} ELSE ${BROKEN_OUTPUT_SQL} END AS outputJson,
	status, model_revision AS modelRevision`;

/** Retention writes keep this tiny marker in the column, even for rows-only bodies. */
export function isEnvelopeHistoryProtected(messageId: string): boolean {
	if (database.activeDatabaseBackend !== "sqlite") return false;
	return !!database.sqlite
		.prepare(
			`SELECT 1 FROM narrator_messages WHERE id = ? AND (
		instr(substr(content_json, 1, 256), '"historyClearVersion":1') > 0 OR
		instr(substr(content_json, 1, 256), '"historyToolsSuppressed":true') > 0)`,
		)
		.get(messageId);
}

export function isEnvelopeHistoryCleared(messageId: string): boolean {
	if (database.activeDatabaseBackend !== "sqlite") return false;
	return !!database.sqlite
		.prepare(
			`SELECT 1 FROM narrator_messages WHERE id = ?
		AND instr(substr(content_json, 1, 256), '"historyClearVersion":1') > 0`,
		)
		.get(messageId);
}

/** Non-internal ledger rows of a message, in the order `adoptedLedger` expects. */
function ledgerRows(messageId: string): LedgerRow[] {
	return database.sqlite
		.prepare(
			`SELECT ${LEDGER_COLUMNS}
			 FROM narrator_tool_calls WHERE message_id = ? AND is_internal = 0
			 ORDER BY tool_use_id, execution_attempt, created_at, id`,
		)
		.all(messageId) as LedgerRow[];
}

/** `ledgerRows` of only these calls, in the same order. */
function ledgerRowsOf(messageId: string, toolUseIds: readonly string[]): LedgerRow[] {
	return database.sqlite
		.prepare(
			`SELECT ${LEDGER_COLUMNS}
			 FROM narrator_tool_calls WHERE message_id = ? AND is_internal = 0
				AND tool_use_id IN (${toolUseIds.map(() => "?").join(", ")})
			 ORDER BY tool_use_id, execution_attempt, created_at, id`,
		)
		.all(messageId, ...toolUseIds) as LedgerRow[];
}

/** A tool block's `ledger_revision`: its adopted attempt and that attempt's model revision. */
function ledgerRevisionOf(attempt: LedgerRow | { id: string; modelRevision: number } | undefined) {
	return attempt ? `${attempt.id}:${attempt.modelRevision}` : null;
}

/** An attempt's stored result, for the assets a tool block references. */
function ledgerOutput(attemptId: string): unknown {
	const row = database.sqlite
		.prepare(`SELECT ${LEDGER_OUTPUT_SQL} AS output FROM narrator_tool_calls WHERE id = ?`)
		.get(attemptId) as { output: string | null } | null;
	return row ? parse(row.output) : undefined;
}

/** The hash `blocks_content_hash` keeps of a column's text. */
export function contentHash(text: string): string {
	return Bun.hash(text).toString(36);
}

const ENVELOPE_COLUMNS = `id, narrator_id AS narratorId, role, content_text AS contentText,
	parent_tool_use_id AS parentToolUseId, sdk_message_uuid AS messageUuid, origin, provider,
	body_format AS bodyFormat, body_rows_only AS rowsOnly`;

function envelopeRow(messageId: string): EnvelopeRow | null {
	return database.sqlite
		.prepare(`SELECT ${ENVELOPE_COLUMNS} FROM narrator_messages WHERE id = ?`)
		.get(messageId) as EnvelopeRow | null;
}

/**
 * The envelope's body as readers read it (`narrator-bodies.ts`): assembled from its rows
 * when they are current, `content_json` otherwise.
 */
function envelopeBody(messageId: string): unknown {
	const row = database.sqlite
		.prepare(
			`SELECT id, ${bodySql("m", blockReadsEnabled())} AS body FROM narrator_messages m WHERE id = ?`,
		)
		.get(messageId) as { id: string; body: string | null } | null;
	return row ? readBodies(database.sqlite, [row]).get(messageId) : undefined;
}

/** A block about to be written: its plan, its place, and the row it continues (if any). */
interface BlockPlan extends PlannedBlock {
	ordinal: number;
	current: BlockRow | undefined;
	phase: string;
	id: string;
}

/**
 * Write one planned block: insert it, update the row it continues where anything it stores
 * changed, and derive what follows from it and its adopted attempt (assets, ledger binding,
 * search index). The full sync and the tail sync both write every block through this, so a
 * block is stored the same way whichever planned it.
 */
function blockWriter(messageId: string, stamp: BlockStamp, reindex: boolean) {
	const now = new Date().toISOString();
	const insert = database.sqlite.prepare(
		`INSERT INTO narrator_blocks (id, message_id, ordinal, kind, subtype, phase, revision, wire_id,
			attempt_id, model_chars, byte_size, created_at, completed_at, model_text, payload, state,
			ledger_revision)
		 VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	);
	const update = database.sqlite.prepare(
		`UPDATE narrator_blocks SET ordinal = ?, kind = ?, subtype = ?, phase = ?, revision = ?,
			wire_id = ?, model_chars = ?, byte_size = ?,
			completed_at = CASE WHEN ? = 'open' THEN NULL ELSE coalesce(completed_at, ?) END,
			model_text = ?, payload = ?, state = ?, ledger_revision = ?
		 WHERE id = ?`,
	);
	const setLedgerRevision = database.sqlite.prepare(
		"UPDATE narrator_blocks SET ledger_revision = ? WHERE id = ?",
	);
	const clearAssets = database.sqlite.prepare(
		"DELETE FROM narrator_block_assets WHERE block_id = ?",
	);
	const addAsset = database.sqlite.prepare(
		"INSERT OR IGNORE INTO narrator_block_assets (block_id, asset_id, role) VALUES (?, ?, ?)",
	);
	const bindLedger = database.sqlite.prepare(
		`UPDATE narrator_tool_calls SET block_id = ?
		 WHERE message_id = ? AND tool_use_id = ? AND is_internal = 0 AND block_id IS NOT ?`,
	);
	return (plan: BlockPlan, attempt: LedgerRow | undefined): void => {
		const { draft, payload, state, byteSize, current } = plan;
		const chars = plan.modelChars;
		// A tool block's ledger columns follow its adopted attempt; nothing else reads it.
		const ledgerRevision = ledgerRevisionOf(attempt);
		const ledgerMoved = draft.kind === "tool" && current?.ledgerRevision !== ledgerRevision;
		const bodyChanged =
			!current || current.payload !== payload || current.modelText !== draft.modelText;
		const changed =
			bodyChanged ||
			current.state !== state ||
			current.kind !== draft.kind ||
			current.subtype !== draft.subtype ||
			current.phase !== plan.phase ||
			current.wireId !== draft.wireId ||
			current.ordinal !== plan.ordinal ||
			current.modelChars !== chars;
		if (!current) {
			insert.run(
				plan.id,
				messageId,
				plan.ordinal,
				draft.kind,
				draft.subtype,
				plan.phase,
				draft.wireId,
				stamp.attemptId ?? null,
				chars,
				byteSize,
				now,
				plan.phase === "open" ? null : now,
				draft.modelText,
				payload,
				state,
				ledgerRevision,
			);
		} else if (changed) {
			const revision =
				current.revision +
				(bodyChanged || (current.phase === "open" && plan.phase !== "open") ? 1 : 0);
			update.run(
				plan.ordinal,
				draft.kind,
				draft.subtype,
				plan.phase,
				revision,
				draft.wireId,
				chars,
				byteSize,
				plan.phase,
				now,
				draft.modelText,
				payload,
				state,
				ledgerRevision,
				plan.id,
			);
		} else if (ledgerMoved) setLedgerRevision.run(ledgerRevision, plan.id);
		// What follows from the block and its attempt: only for a block that changed, or whose
		// attempt moved. Only then is the attempt's result read.
		const derive = !current || changed || ledgerMoved || reindex;
		if (derive) {
			clearAssets.run(plan.id);
			const output =
				attempt && !(draft.canonical?.kind === "tool" && draft.canonical.payload.payloadCleared)
					? ledgerOutput(attempt.id)
					: undefined;
			for (const [assetId, role] of blockAssets(draft, output))
				addAsset.run(plan.id, assetId, role);
		}
		if (draft.kind === "tool" && draft.wireId)
			bindLedger.run(plan.id, messageId, draft.wireId, plan.id);
		// Searchable once it stops streaming (§4.6): a step's open items are not indexed yet.
		if (plan.phase === "open") dropBlockIndex(plan.id);
		else if (derive) queueBlockIndex(plan.id);
	};
}

/** An envelope's columns as the codec reads them. */
function decodableOf(row: EnvelopeRow): Omit<DecodableMessage, "contentJson"> {
	return {
		id: row.id,
		narratorId: row.narratorId,
		role: row.role,
		contentText: row.contentText,
		parentToolUseId: row.parentToolUseId,
		messageUuid: row.messageUuid,
		origin: row.origin,
		provider: row.provider,
	};
}

/** What a sync records once its rows are written: the body's size and the column's hash. */
function recordEnvelope(messageId: string, bodyBytes: number | null, hash: string | null): void {
	if (bodyBytes === null)
		database.sqlite
			.prepare(
				`UPDATE narrator_messages SET body_bytes = (SELECT coalesce(sum(byte_size), 0)
					FROM narrator_blocks WHERE message_id = ?1)
				 WHERE id = ?1 AND body_bytes <> (SELECT coalesce(sum(byte_size), 0)
					FROM narrator_blocks WHERE message_id = ?1)`,
			)
			.run(messageId);
	else
		database.sqlite
			.prepare("UPDATE narrator_messages SET body_bytes = ? WHERE id = ? AND body_bytes <> ?")
			.run(bodyBytes, messageId, bodyBytes);
	database.sqlite
		.prepare(
			"UPDATE narrator_messages SET blocks_content_hash = ? WHERE id = ? AND blocks_content_hash IS NOT ?",
		)
		.run(hash, messageId, hash);
}

/**
 * Bring one envelope's block rows in line with its content, inside the caller's
 * transaction: `given` when the writer passes the body it wrote; otherwise the body as
 * readers read it, which is `content_json` while a write outside the store is queued and
 * the rows themselves once they are current (a ledger change re-derives a tool block's
 * phase from them). A no-op for legacy-format envelopes and for content that is not an
 * array.
 *
 * Records the hash of the column text the rows now stand for (`blocks_content_hash`):
 * `options.contentHash` when the caller hashed the column, the hash of `given` as the store
 * serializes it otherwise; none when the content was read from the rows.
 *
 * `options.previous` is the body the rows held before a streaming write that changed only
 * its last item (see `syncTail`): then only that item's block is planned and written.
 */
export function syncEnvelope(
	messageId: string,
	mode: SyncMode = "keep",
	stamp: BlockStamp = {},
	given?: unknown,
	options: {
		reindex?: boolean;
		contentHash?: string | null;
		previous?: readonly unknown[];
	} = {},
): void {
	const started = performance.now();
	for (const watch of syncWatches) watch.add(messageId);
	const row = envelopeRow(messageId);
	if (!row || row.bodyFormat !== 2) return;
	// Stale streaming/checkpoint callbacks may still carry a pre-retention body.
	if (
		given !== undefined &&
		isEnvelopeHistoryProtected(messageId) &&
		!isHistoryProtectedContent(given)
	)
		return;
	const content = given === undefined ? envelopeBody(messageId) : given;
	if (!Array.isArray(content)) return;
	if (
		blockSyncFastPaths.enabled &&
		mode === "streaming" &&
		given !== undefined &&
		options.previous &&
		!options.reindex &&
		options.contentHash === undefined
	) {
		const blocks = syncTail(row, content, options.previous, stamp);
		if (blocks !== undefined) {
			blockSyncFastPaths.tail++;
			noteSlowSync(messageId, "tail", performance.now() - started, blocks);
			return;
		}
	}
	const hash =
		options.contentHash !== undefined
			? options.contentHash
			: given !== undefined && !row.rowsOnly
				? contentHash(JSON.stringify(given))
				: null;

	const message = decodableOf(row);
	const adopted = isHistoryProtectedContent(content) ? [] : adoptedLedger(ledgerRows(messageId));
	const attempts = new Map(adopted.map((attempt) => [attempt.toolUseId, attempt]));
	const planned = planEnvelopeBlocks({ ...message, contentJson: content }, adopted, {
		streaming: mode === "streaming",
	});

	const existing = database.sqlite
		.prepare(
			`SELECT id, ordinal, kind, subtype, phase, wire_id AS wireId, model_text AS modelText,
				payload, state, revision, model_chars AS modelChars, ledger_revision AS ledgerRevision
			 FROM narrator_blocks WHERE message_id = ? ORDER BY ordinal`,
		)
		.all(messageId) as BlockRow[];
	const live = existing.filter((block) => !retiredRows.has(block.id));
	const continued = matchBlocks(
		keyed(message, live),
		planned.blocks.map((block) => ({ key: block.draft.key, payload: block.payload })),
	);

	const kept = new Set<string>();
	const plans: BlockPlan[] = planned.blocks.map((block, ordinal) => {
		const { draft } = block;
		const at = continued[ordinal];
		const current = at === undefined ? undefined : live[at];
		if (current) kept.add(current.id);
		let phase: string = draft.phase;
		// Only a sealing write turns an item still streaming into an interrupted one.
		if (
			mode === "keep" &&
			current?.phase === "open" &&
			phase === "aborted" &&
			(draft.kind === "output" || draft.kind === "reasoning")
		)
			phase = "open";
		return {
			...block,
			ordinal,
			current,
			phase,
			id: current?.id ?? newRowId(row.narratorId, draft.key, mode),
		};
	});

	const removed = existing.filter((block) => !kept.has(block.id));
	const deleteBlock = database.sqlite.prepare("DELETE FROM narrator_blocks WHERE id = ?");
	for (const block of removed) {
		dropBlockIndex(block.id);
		deleteBlock.run(block.id);
	}
	// Ordinals are unique per envelope: park every moving row before placing any.
	const park = database.sqlite.prepare("UPDATE narrator_blocks SET ordinal = ? WHERE id = ?");
	for (const plan of plans)
		if (plan.current && plan.current.ordinal !== plan.ordinal) park.run(-1 - plan.ordinal, plan.id);

	const write = blockWriter(messageId, stamp, !!options.reindex);
	for (const plan of plans)
		write(
			plan,
			plan.draft.kind === "tool" && plan.draft.wireId ? attempts.get(plan.draft.wireId) : undefined,
		);
	recordEnvelope(messageId, planned.bodyBytes, hash);
	noteSlowSync(messageId, "envelope", performance.now() - started, plans.length);
}

/** Split options of a streaming sync. */
const STREAMING = { streaming: true } as const;

function elementRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/**
 * A streaming checkpoint's sync when only the envelope's last block can have changed: the
 * writer appended an item at the end, or rewrote one inside the last block (a text or
 * reasoning item's next revision), and hands over the body the rows held before (`previous`).
 * Every block before the last is then the same elements under the same codec key, so the
 * full sync would find each of their rows unchanged (`matchBlocks` continues them in place)
 * and write only the last block: an insert when the write opened a block, an update of the
 * last row otherwise. This plans and writes that one block, and reads the ledger of only the
 * calls it holds, instead of planning, serializing and re-matching the whole body.
 *
 * Taken only where the rows are known to stand for `previous`: a rows-only envelope (its rows
 * are its body, which the writer read) whose sync was not owed before this write (nothing
 * else changed its rows or ledger meanwhile), with no row retired. Every check below that
 * fails returns undefined, and the caller runs the full sync, which writes the same rows
 * (`narrator-block-sync-tail.test.ts` replays checkpoints through both). Returns how many
 * blocks the envelope has.
 */
function syncTail(
	row: EnvelopeRow,
	content: unknown[],
	previous: readonly unknown[],
	stamp: BlockStamp,
): number | undefined {
	if (row.role !== "assistant" || !row.rowsOnly || retiredRows.size > 0) return undefined;
	if (isHistoryProtectedContent(content) || isHistoryProtectedContent(previous as unknown[]))
		return undefined;
	const message = decodableOf(row);
	// Keys and element groups do not depend on the ledger: it only sets a call's phase and
	// result, and redacts a cleared call's elements without changing their type or id.
	const before = splitEnvelope(
		{ ...message, contentJson: previous as unknown[] },
		STREAMING,
	).blocks;
	const after = splitEnvelope({ ...message, contentJson: content }, STREAMING).blocks;
	const tail = after.length - 1;
	const appended = after.length === before.length + 1;
	if (tail < 0 || (!appended && after.length !== before.length)) return undefined;
	let start = 0;
	for (let index = 0; index < tail; index++) {
		const was = before[index];
		const now = after[index];
		const size = now.payload.raw.length;
		if (was.key !== now.key || was.kind !== now.kind || was.payload.raw.length !== size)
			return undefined;
		for (const end = start + size; start < end; start++)
			if (content[start] !== previous[start]) return undefined;
	}
	const key = after[tail].key;
	if (appended) {
		// A new block that continues no earlier row, and the earlier blocks hold all there was.
		if (start !== previous.length || before.some((block) => block.key === key)) return undefined;
	} else if (before[tail].key !== key || before[tail].kind !== after[tail].kind) return undefined;

	// The rows stand for `previous` block by block, in place. An earlier output or reasoning
	// block must also be in the phase a streaming sync gives it (a sealed one is aborted).
	const rows = database.sqlite
		.prepare(
			`SELECT id, ordinal, kind, phase, wire_id AS wireId
			 FROM narrator_blocks WHERE message_id = ? ORDER BY ordinal`,
		)
		.all(row.id) as Array<Pick<BlockRow, "id" | "ordinal" | "kind" | "phase" | "wireId">>;
	if (rows.length !== before.length) return undefined;
	for (const [index, stored] of rows.entries()) {
		const draft = before[index];
		if (stored.ordinal !== index || stored.kind !== draft.kind || stored.wireId !== draft.wireId)
			return undefined;
		if (
			index < tail &&
			(stored.kind === "output" || stored.kind === "reasoning") &&
			stored.phase !== after[index].phase
		)
			return undefined;
	}

	// The calls the last block's elements name; no other attempt can change it.
	const ids = new Set<string>();
	for (let index = start; index < content.length; index++) {
		const element = elementRecord(content[index]);
		if (!element) continue;
		for (const field of ["id", "toolUseId", "tool_use_id"])
			if (typeof element[field] === "string") ids.add(element[field] as string);
	}
	const adopted = ids.size ? adoptedLedger(ledgerRowsOf(row.id, [...ids])) : [];
	const { drafts, outputs } = adopted.length
		? splitPlannedEnvelope({ ...message, contentJson: content }, adopted, STREAMING)
		: { drafts: after, outputs: new Map<string, unknown>() };
	if (drafts.length !== after.length || drafts[tail].key !== key) return undefined;
	const draft = drafts[tail];
	const planned = planBlock(draft, outputs);
	const current = appended
		? undefined
		: (database.sqlite
				.prepare(
					`SELECT id, ordinal, kind, subtype, phase, wire_id AS wireId, model_text AS modelText,
						payload, state, revision, model_chars AS modelChars, ledger_revision AS ledgerRevision
					 FROM narrator_blocks WHERE id = ?`,
				)
				.get(rows[tail].id) as BlockRow);
	const attempt =
		draft.kind === "tool" && draft.wireId
			? adopted.find((call) => call.toolUseId === draft.wireId)
			: undefined;
	const write = blockWriter(row.id, stamp, false);
	write(
		{
			...planned,
			ordinal: tail,
			current,
			phase: draft.phase,
			id: current?.id ?? newRowId(row.narratorId, key, "streaming"),
		},
		attempt,
	);
	recordEnvelope(row.id, null, null);
	return after.length;
}

/** At most one line a minute, for a single envelope's sync past `SLOW_SYNC_MS`. */
function noteSlowSync(messageId: string, kind: string, elapsedMs: number, blocks: number): void {
	if (elapsedMs < SLOW_SYNC_MS) return;
	const now = Date.now();
	if (now - slowSyncLog.at < 60_000) {
		slowSyncLog.suppressed++;
		return;
	}
	logger.warn("Slow block sync", {
		messageId,
		kind,
		elapsedMs: Math.round(elapsedMs),
		blocks,
		suppressed: slowSyncLog.suppressed,
	});
	slowSyncLog.at = now;
	slowSyncLog.suppressed = 0;
}

/**
 * Sync a queued envelope, deciding how much its sync must read. Its content is unchanged
 * since its rows were built when its rows are its body (rows-only), or when its column still
 * hashes to what they were built from (`blocks_content_hash`): then only its ledger can have
 * moved (`syncLedger`). Anything else is a full sync, from the column it was hashed from.
 * Either way, an envelope that kept its column then drops it (`dropSyncedProjection`).
 */
function syncQueuedEnvelope(messageId: string): void {
	const row = database.sqlite
		.prepare(
			`SELECT ${ENVELOPE_COLUMNS}, blocks_content_hash AS syncedHash,
				CASE WHEN body_rows_only = 0 THEN content_json END AS contentJson
			 FROM narrator_messages WHERE id = ?`,
		)
		.get(messageId) as
		(EnvelopeRow & { syncedHash: string | null; contentJson: string | null }) | null;
	if (!row || row.bodyFormat !== 2) {
		syncEnvelope(messageId);
		return;
	}
	if (row.rowsOnly || row.contentJson === null) {
		if (!syncLedger(row)) syncEnvelope(messageId);
		return;
	}
	const hash = contentHash(row.contentJson);
	if (hash !== row.syncedHash || !syncLedger(row))
		syncEnvelope(messageId, "keep", {}, parse(row.contentJson), { contentHash: hash });
	dropSyncedProjection(messageId, row.contentJson);
}

/**
 * Column bytes (`content_json` length) one synchronous turn verifies inline before dropping
 * projections (`dropSyncedProjection`): the check reads every block back and serializes both
 * copies on the main thread. Past it, the clear job verifies in the db-worker instead.
 */
const INLINE_VERIFY_BYTES = 256 * 1024;
let inlineVerifyLeft = INLINE_VERIFY_BYTES;
let inlineVerifyRefill: ReturnType<typeof setTimeout> | undefined;

function takeInlineVerify(bytes: number): boolean {
	if (bytes > inlineVerifyLeft) return false;
	inlineVerifyLeft -= bytes;
	inlineVerifyRefill ??= setTimeout(() => {
		inlineVerifyLeft = INLINE_VERIFY_BYTES;
		inlineVerifyRefill = undefined;
	}, 0);
	return true;
}

let deferProjectionClear: ((messageId: string) => void) | undefined;

/**
 * Where a synced envelope goes whose projection is past the inline budget: the projection
 * jobs register the clear job (`narrator-block-backfill`), which verifies it in the
 * db-worker and drops it only as it read it.
 */
export function onDeferredProjectionClear(handler: (messageId: string) => void): void {
	deferProjectionClear = handler;
}

/**
 * After a queued envelope's rows were built from its column (a bulk copy, a revert's
 * prepared rewrite, a snapshot import), leave it rows-only like any envelope the store
 * writes (P3b): its next small change then writes only the rows it touches instead of the
 * whole projection again. Only as the clear job would: rows-only writes in effect, not a
 * retention fence, and its rows assembling to the column exactly (`projectionVerdict`). In
 * the sync's own transaction, so neither revision can move in between, and the caller
 * takes it off the queue next. A projection past the turn's inline budget
 * (`INLINE_VERIFY_BYTES`) is handed to the clear job instead; anything else keeps its
 * projection, for the clear job.
 */
function dropSyncedProjection(messageId: string, json: string): void {
	if (!rowsOnlyWrites()) return;
	if (!takeInlineVerify(json.length)) {
		deferProjectionClear?.(messageId);
		return;
	}
	const stored = parse(json);
	if (!Array.isArray(stored)) return;
	if (projectionVerdict(database.sqlite, messageId, stored) !== "drop") return;
	const dropped = database.sqlite
		.prepare(DROP_PROJECTION_SQL)
		.run(JSON.stringify(rowsOnlyColumn(stored)), messageId).changes;
	if (dropped) noteRowsOnlyEnvelopes(true);
}

/**
 * The ledger columns of a queued envelope whose content its rows still match: each tool block
 * whose adopted attempt moved (`ledger_revision`) is re-derived from its own elements and
 * attempt, exactly as `syncEnvelope` derives it (a tool block's columns read nothing else),
 * without reading the envelope's other blocks or any other attempt's result. False when a
 * block does not decode on its own as a tool block of the same call: the caller then syncs
 * the whole envelope, which rewrites whatever this wrote.
 */
function syncLedger(row: EnvelopeRow): boolean {
	const started = performance.now();
	for (const watch of syncWatches) watch.add(row.id);
	const blocks = database.sqlite
		.prepare(
			`SELECT id, phase, subtype, wire_id AS wireId, model_chars AS modelChars, revision,
				ledger_revision AS ledgerRevision
			 FROM narrator_blocks WHERE message_id = ? AND kind = 'tool' ORDER BY ordinal`,
		)
		.all(row.id) as Array<{
		id: string;
		phase: string;
		subtype: string | null;
		wireId: string | null;
		modelChars: number;
		revision: number;
		ledgerRevision: string | null;
	}>;
	if (!blocks.length) return true;
	// The attempt identities first: no input or result is read for a block that did not move.
	const attempts = new Map(
		adoptedLedger(
			database.sqlite
				.prepare(
					`SELECT id, tool_use_id AS toolUseId, model_revision AS modelRevision
					 FROM narrator_tool_calls WHERE message_id = ? AND is_internal = 0
					 ORDER BY tool_use_id, execution_attempt, created_at, id`,
				)
				.all(row.id) as Array<{ id: string; toolUseId: string; modelRevision: number }>,
		).map((attempt) => [attempt.toolUseId, attempt]),
	);
	const moved = blocks.filter(
		(block) =>
			block.ledgerRevision !==
			ledgerRevisionOf(block.wireId ? attempts.get(block.wireId) : undefined),
	);
	if (!moved.length) return true;
	const message = {
		id: row.id,
		narratorId: row.narratorId,
		role: row.role,
		contentText: row.contentText,
		parentToolUseId: row.parentToolUseId,
		messageUuid: row.messageUuid,
		origin: row.origin,
		provider: row.provider,
	};
	const bodyOf = database.sqlite.prepare("SELECT payload, state FROM narrator_blocks WHERE id = ?");
	const attemptOf = database.sqlite.prepare(
		`SELECT ${LEDGER_COLUMNS} FROM narrator_tool_calls WHERE id = ?`,
	);
	const update = database.sqlite.prepare(
		`UPDATE narrator_blocks SET subtype = ?, phase = ?, revision = ?, model_chars = ?,
			completed_at = CASE WHEN ? = 'open' THEN NULL ELSE coalesce(completed_at, ?) END,
			ledger_revision = ?
		 WHERE id = ?`,
	);
	const clearAssets = database.sqlite.prepare(
		"DELETE FROM narrator_block_assets WHERE block_id = ?",
	);
	const addAsset = database.sqlite.prepare(
		"INSERT OR IGNORE INTO narrator_block_assets (block_id, asset_id, role) VALUES (?, ?, ?)",
	);
	const bindLedger = database.sqlite.prepare(
		`UPDATE narrator_tool_calls SET block_id = ?
		 WHERE message_id = ? AND tool_use_id = ? AND is_internal = 0 AND block_id IS NOT ?`,
	);
	const now = new Date().toISOString();
	for (const block of moved) {
		const known = block.wireId ? attempts.get(block.wireId) : undefined;
		const attempt = known ? (attemptOf.get(known.id) as LedgerRow | null) : null;
		const body = bodyOf.get(block.id) as { payload: string; state: string | null };
		const [plan, ...rest] = planEnvelopeBlocks(
			{
				...message,
				contentJson: assembleContent([{ payload: parse(body.payload), state: parse(body.state) }]),
			},
			attempt ? [attempt] : [],
		).blocks;
		if (
			!plan ||
			rest.length ||
			plan.draft.kind !== "tool" ||
			plan.draft.wireId !== block.wireId ||
			plan.payload !== body.payload ||
			plan.state !== body.state
		)
			return false;
		const phase = plan.draft.phase;
		const revision = block.revision + (block.phase === "open" && phase !== "open" ? 1 : 0);
		update.run(
			plan.draft.subtype,
			phase,
			revision,
			plan.modelChars,
			phase,
			now,
			ledgerRevisionOf(attempt ?? undefined),
			block.id,
		);
		clearAssets.run(block.id);
		const output = attempt ? ledgerOutput(attempt.id) : undefined;
		for (const [assetId, role] of blockAssets(plan.draft, output))
			addAsset.run(block.id, assetId, role);
		if (block.wireId) bindLedger.run(block.id, row.id, block.wireId, block.id);
		if (phase === "open") dropBlockIndex(block.id);
		else queueBlockIndex(block.id);
	}
	noteSlowSync(row.id, "ledger", performance.now() - started, moved.length);
	return true;
}

// === State-only writes (§5.4) ===

const utf8 = (text: string | null) => (text ? Buffer.byteLength(text) : 0);

/** The columns the decoder derives from a block's elements, which the model reads. */
function sameDerivedColumns(before: BlockDraft[], after: BlockDraft[]): boolean {
	return (
		before.length === after.length &&
		before.every((draft, index) => {
			const next = after[index];
			return (
				draft.key === next.key &&
				draft.kind === next.kind &&
				draft.subtype === next.subtype &&
				draft.phase === next.phase &&
				draft.wireId === next.wireId &&
				draft.modelText === next.modelText
			);
		})
	);
}

/**
 * Write the new `state` of the rows a state-only write changed, in place. Rows that do not
 * line up with the content (a sync still owed) are rebuilt from it instead.
 */
function writeBlockStates(messageId: string, drafts: BlockDraft[], wasRowsOnly: boolean): void {
	// A sync still owed rebuilds the rows from content_json, state included — unless the
	// envelope was rows-only: the rows are what the state was patched on, so they take it now.
	if (
		!wasRowsOnly &&
		database.sqlite
			.prepare("SELECT 1 FROM narrator_block_sync_queue WHERE message_id = ?")
			.get(messageId)
	)
		return;
	const rows = database.sqlite
		.prepare("SELECT id, kind, state FROM narrator_blocks WHERE message_id = ? ORDER BY ordinal")
		.all(messageId) as Array<{ id: string; kind: string; state: string | null }>;
	const payloadOf = database.sqlite.prepare("SELECT payload FROM narrator_blocks WHERE id = ?");
	const changes: Array<{ id: string; state: string | null; delta: number }> = [];
	const aligned =
		rows.length === drafts.length &&
		rows.every((row, index) => {
			const draft = drafts[index];
			if (row.kind !== draft.kind) return false;
			const state = draft.state === null ? null : JSON.stringify(draft.state);
			if (row.state === state) return true;
			// Only the rows whose state moves are read in full.
			const { payload } = payloadOf.get(row.id) as { payload: string };
			if (payload !== JSON.stringify(draft.payload)) return false;
			changes.push({ id: row.id, state, delta: utf8(state) - utf8(row.state) });
			return true;
		});
	if (!aligned) {
		syncEnvelopeNow(messageId);
		return;
	}
	const writeState = database.sqlite.prepare(
		"UPDATE narrator_blocks SET state = ?, byte_size = byte_size + ? WHERE id = ?",
	);
	for (const change of changes) writeState.run(change.state, change.delta, change.id);
	const delta = changes.reduce((sum, change) => sum + change.delta, 0);
	if (delta)
		database.sqlite
			.prepare("UPDATE narrator_messages SET body_bytes = body_bytes + ? WHERE id = ?")
			.run(delta, messageId);
}

/**
 * `patchEnvelopeState` for one reasoning item named by its element id, written on its block
 * alone: the row holding the item is found by the id in its payload, the item's reader-only
 * fields are patched in that row's `state`, and the envelope's `state_revision` and
 * `body_bytes` move with it. Nothing else of the body is read, cloned or serialized.
 *
 * `mutate` gets the item as readers read it (a copy) and patches it in place, returning
 * whether it changed anything. Taken only on a rows-only envelope whose rows are current
 * (not queued, none retired, not retention-protected), and only for a change of the
 * item's reader-only fields, while rows-only writes are on: anything else returns
 * undefined, and the caller writes through `patchEnvelopeState`, which then does what it
 * always did. Otherwise returns whether it wrote.
 */
export function patchReasoningState(
	messageId: string,
	elementId: string,
	mutate: (element: Record<string, unknown>) => boolean,
): boolean | undefined {
	// With rows-only writes off, `patchEnvelopeState` gives a rows-only envelope its
	// projection back: that write is the whole-body one.
	if (!blockSyncFastPaths.enabled || !rowsOnlyWrites()) return undefined;
	return database.sqlite.transaction((): boolean | undefined => {
		const row = envelopeRow(messageId);
		if (!row || row.bodyFormat !== 2 || !row.rowsOnly || retiredRows.size > 0) return undefined;
		if (isEnvelopeQueued(messageId) || isEnvelopeHistoryProtected(messageId)) return undefined;
		// A stored element's id as `JSON.stringify` writes it; a string value holding the same
		// characters is escaped and cannot match.
		const candidates = database.sqlite
			.prepare(
				`SELECT id, payload, state FROM narrator_blocks
				 WHERE message_id = ? AND instr(payload, ?) > 0 ORDER BY ordinal`,
			)
			.all(messageId, `"id":${JSON.stringify(elementId)}`) as Array<{
			id: string;
			payload: string;
			state: string | null;
		}>;
		for (const block of candidates) {
			const raw = elementRecord(parse(block.payload))?.raw;
			if (!Array.isArray(raw)) return undefined;
			const index = raw.findIndex((element) => {
				const entry = elementRecord(element);
				return entry?.type === "reasoning" && entry.id === elementId;
			});
			if (index < 0) continue;
			const stored = elementRecord(parse(block.state))?.raw;
			const states: unknown[] = Array.isArray(stored) ? [...stored] : raw.map(() => null);
			if (states.length !== raw.length) return undefined;
			const fields = elementRecord(states[index]) ?? null;
			const element = { ...elementRecord(raw[index]), ...fields };
			if (!mutate(element)) return false;
			const [rest, next] = separateState(element);
			// Only reader-only fields may move; anything else is a body change.
			if (JSON.stringify(rest) !== JSON.stringify(raw[index])) return undefined;
			if (JSON.stringify(next) === JSON.stringify(fields)) return false;
			states[index] = next;
			const state = states.some(Boolean) ? JSON.stringify({ raw: states }) : null;
			const delta = utf8(state) - utf8(block.state);
			database.sqlite
				.prepare("UPDATE narrator_blocks SET state = ?, byte_size = byte_size + ? WHERE id = ?")
				.run(state, delta, block.id);
			database.sqlite
				.prepare(
					`UPDATE narrator_messages SET state_revision = state_revision + 1,
						body_bytes = body_bytes + ? WHERE id = ?`,
				)
				.run(delta, messageId);
			for (const watch of syncWatches) watch.add(messageId);
			blockSyncFastPaths.state++;
			return true;
		}
		return undefined;
	})();
}

/**
 * A state-only write (§5.4): reader-only fields of an envelope's elements, the ones
 * `splitEnvelope` keeps in a block's `state` (a translation, a card's status). One
 * transaction: `content_json`, the complete compatibility projection, with
 * `state_revision` moved, which contract v3 neither counts nor queues; and the `state` of
 * the block rows it changes, written in place. No revision bump, no COW (a shared envelope
 * is patched for every holder), no search index.
 *
 * `mutate` gets a copy of the stored content and returns the new content, or null to
 * leave it. A change that is not state-only is written as the body change it is: a field
 * outside the state, or a state field the decoder derives a model-visible column from (a
 * compact's status sets its phase). Returns whether anything was written.
 */
export function patchEnvelopeState(
	messageId: string,
	mutate: (content: unknown[]) => unknown[] | null,
): boolean {
	return database.sqlite.transaction(() => {
		if (isEnvelopeHistoryProtected(messageId)) return false;
		const row = envelopeRow(messageId);
		if (!row) return false;
		const content = envelopeBody(messageId);
		if (!Array.isArray(content)) return false;
		let next = mutate(structuredClone(content));
		if (!next) return false;
		const calls = database.sqlite
			.query<
				{
					toolUseId: string;
					cleared: number;
				},
				[string]
			>(
				`SELECT tool_use_id AS toolUseId, (${CLEARED_TOOL_OUTPUT_SQL}) AS cleared
			FROM narrator_tool_calls WHERE message_id = ? AND is_internal = 0
			ORDER BY tool_use_id, execution_attempt, created_at, id LIMIT 1025`,
			)
			.all(messageId);
		if (calls.length > 1024) return false;
		const cleared = new Set(
			adoptedLedger(calls)
				.filter((call) => call.cleared)
				.map((call) => call.toolUseId),
		);
		if (cleared.size) next = next.map((element) => redactToolPayloadElement(element, cleared));
		const json = JSON.stringify(next);
		if (json === JSON.stringify(content)) return false;
		const message = {
			id: row.id,
			narratorId: row.narratorId,
			role: row.role,
			contentText: row.contentText,
			parentToolUseId: row.parentToolUseId,
			messageUuid: row.messageUuid,
			origin: row.origin,
			provider: row.provider,
		};
		const after = splitEnvelope({ ...message, contentJson: next }).blocks;
		const stateOnly =
			isStateOnlyChange(content, next) &&
			sameDerivedColumns(splitEnvelope({ ...message, contentJson: content }).blocks, after);
		// The column takes what the envelope stores: `[]` when its body is kept in its rows.
		const stored = storedProjection(row.bodyFormat, next);
		const marked = hasBlockSchema();
		const wasRowsOnly =
			marked &&
			!!(
				database.sqlite
					.prepare("SELECT body_rows_only AS r FROM narrator_messages WHERE id = ?")
					.get(messageId) as { r: number } | null
			)?.r;
		const set = `content_json = ?${marked ? ", body_rows_only = ?" : ""}`;
		const values = [
			JSON.stringify(stored.contentJson),
			...(marked ? [stored.bodyRowsOnly] : []),
			messageId,
		];
		if (!stateOnly) {
			database.sqlite.prepare(`UPDATE narrator_messages SET ${set} WHERE id = ?`).run(...values);
			if (row.bodyFormat === 2) syncEnvelopeNow(messageId, "keep", {}, next);
			return true;
		}
		database.sqlite
			.prepare(
				`UPDATE narrator_messages SET ${set}, state_revision = state_revision + 1 WHERE id = ?`,
			)
			.run(...values);
		if (row.bodyFormat === 2 && marked) writeBlockStates(messageId, after, wasRowsOnly);
		return true;
	})();
}

/**
 * An envelope's stored content block by block, each marked by whether `attemptId`
 * created it (§5.3). Null when the envelope keeps no block rows (a legacy-format
 * envelope, or a database without block storage): the caller falls back to positions.
 * The caller syncs the envelope first, in the same transaction.
 */
export function contentByAttempt(
	messageId: string,
	attemptId: string,
): Array<{ fromAttempt: boolean; toolUseId: string | null; elements: unknown[] }> | null {
	if (!hasBlockSchema()) return null;
	const rows = database.sqlite
		.prepare(
			`SELECT b.attempt_id AS attemptId, b.kind, b.wire_id AS wireId, b.payload, b.state
			 FROM narrator_blocks b JOIN narrator_messages m ON m.id = b.message_id
			 WHERE b.message_id = ? AND m.body_format = 2 ORDER BY b.ordinal`,
		)
		.all(messageId) as Array<{
		attemptId: string | null;
		kind: string;
		wireId: string | null;
		payload: string;
		state: string | null;
	}>;
	if (!rows.length) return null;
	return rows.map((row) => ({
		fromAttempt: row.attemptId === attemptId,
		toolUseId: row.kind === "tool" ? row.wireId : null,
		elements: assembleContent([{ payload: parse(row.payload), state: parse(row.state) }]),
	}));
}

/**
 * Build a copied envelope's blocks now, from the body the copy was written with, and
 * point them at the blocks they copy (§6.3).
 */
export function syncCopiedEnvelope(
	fromMessageId: string,
	toMessageId: string,
	content?: unknown,
): void {
	if (!hasBlockSchema()) return;
	syncEnvelopeNow(toMessageId, "keep", {}, content);
	inheritBlockLineage(fromMessageId, toMessageId);
}

/**
 * Point a copy's blocks at the blocks they were copied from (§6.3): each block of the copy
 * that continues one of the original (`matchBlocks`) keeps its lineage root, attempt,
 * creation time and pre-edit body.
 */
export function inheritBlockLineage(fromMessageId: string, toMessageId: string): void {
	const source = lineageRows(fromMessageId).filter((row) => !retiredRows.has(row.id));
	if (!source.length) return;
	const copy = lineageRows(toMessageId);
	const envelope = envelopeOf(toMessageId);
	if (!envelope) return;
	const continued = matchBlocks(keyed(envelope, source), keyed(envelope, copy));
	const inherit = database.sqlite.prepare(
		`UPDATE narrator_blocks SET origin_block_id = ?, attempt_id = ?, created_at = ?,
			original_payload = coalesce(original_payload, ?)
		 WHERE id = ? AND (origin_block_id IS NOT ? OR attempt_id IS NOT ? OR created_at IS NOT ?
			OR (original_payload IS NULL AND ? IS NOT NULL))`,
	);
	for (const [index, row] of copy.entries()) {
		const at = continued[index];
		if (at === undefined) continue;
		const from = source[at];
		const origin = from.originBlockId ?? from.id;
		inherit.run(
			origin,
			from.attemptId,
			from.createdAt,
			from.originalPayload,
			row.id,
			origin,
			from.attemptId,
			from.createdAt,
			from.originalPayload,
		);
	}
}

function envelopeOf(messageId: string): Omit<DecodableMessage, "contentJson"> | null {
	return database.sqlite
		.prepare(
			`SELECT id, narrator_id AS narratorId, role, content_text AS contentText,
				parent_tool_use_id AS parentToolUseId, origin FROM narrator_messages WHERE id = ?`,
		)
		.get(messageId) as Omit<DecodableMessage, "contentJson"> | null;
}

/** An envelope's block rows with what a copy inherits from each, in ordinal order. */
function lineageRows(messageId: string): Array<{
	id: string;
	payload: string;
	state: string | null;
	originBlockId: string | null;
	attemptId: string | null;
	createdAt: string;
	originalPayload: string | null;
}> {
	return database.sqlite
		.prepare(
			`SELECT id, payload, state, origin_block_id AS originBlockId, attempt_id AS attemptId,
				created_at AS createdAt, original_payload AS originalPayload
			 FROM narrator_blocks WHERE message_id = ? ORDER BY ordinal`,
		)
		.all(messageId) as ReturnType<typeof lineageRows>;
}

// === Block search index (§4.6) ===

/** A block that is streaming again has no search text, and owes none. */
function dropBlockIndex(blockId: string): void {
	removeBlockIndexText(database.sqlite, blockId);
	unqueueBlockIndex(blockId);
}
