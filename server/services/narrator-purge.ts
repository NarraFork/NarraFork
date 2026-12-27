/**
 * narrator-purge.ts — removes a deleted session's rows after the delete has returned.
 *
 * Deleting a session (`narratorService.remove`) only tombstones it: one short transaction sets
 * `narrators.deleted_at`, stops what runs for it and detaches it from parents and forks. From
 * then on every read path treats the row as missing (`isTombstonedNarrator`, the list and
 * search predicates, `getById`). Its history, which can be hundreds of thousands of rows, is
 * removed here, off the request:
 *   - in short transactions of at most a few hundred rows each, sized also by time (a
 *     transaction stops after `APPLY_TARGET_MS` once it has made progress), each followed by a
 *     pause of `APPLY_PACE_FACTOR` times its length, like the block jobs
 *     (narrator-block-index.ts), so foreground writes never wait long on the write lock;
 *   - children in an order that leaves the final `DELETE FROM narrators` nothing large to
 *     cascade: the session's own refs, then each message it owns (moved to a session that
 *     still reads it, or deleted with its tool calls and blocks), then the remaining rows
 *     that name it;
 *   - resumably: every step is idempotent and works on what is left, so a restart simply
 *     starts over on the remaining rows. Startup and a periodic rescan find tombstones the
 *     previous process left (`recoverNarratorPurge`).
 * A session is purged only after its child sessions (subagents tombstoned with it), whose rows
 * reference it. SQLite only, like the rest of the narrator store.
 */

import { existsSync, rmSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { isCanvasToolName } from "@shared/gen-ui-tool-policy";
import { eq, inArray, sql } from "drizzle-orm";
import * as database from "../db";
import {
	apiRequests,
	backgroundTasks,
	benchmarkTaskResults,
	deviceTransferTasks,
	gatewaySessionMappings,
	narratorBlacklistCmds,
	narratorBlacklistDirs,
	narratorContextBlobs,
	narratorMessageRefs,
	narratorMessages,
	narratorPatches,
	narratorRuntime,
	narrators,
	narratorWhitelistCmds,
	narratorWhitelistDirs,
	terminals,
} from "../db/schema";
import { hotSafe } from "../lib/hot-safe";
import { logger } from "../lib/logger";
import { getPacksExtractRoot } from "../lib/pack-archives";
import { contentJsonHasImageBlocks, getUploadsDir } from "../lib/uploads";
import { contentJsonSql, fillBodies } from "./narrator-body-reads";
import { writeEnvelopeBody } from "./narrator-body-writes";
// Evaluate narrator-service before narrator-persistence: persistence reaches narrator-service
// through a cycle, and narrator-service binds persistence methods at load. Without this, a module
// that imports narrator-purge first (data-portability) loads them out of order.
import "./narrator-service";
import { notifyHumanAttentionChanged } from "./human-attention-events";
import { deleteRecipientMessageRefs } from "./narrator-persistence";
import { withdrawCanvasRequestsInTransaction } from "./narrator-question-history";
import { materializeChildrenOf } from "./narrator-refs-backfill";
import { removeUploadDirectoryWithoutMedia } from "./storage-service";

type Tx = Parameters<Parameters<typeof database.db.transaction>[0]>[0];

/** Wait after a delete before the job starts: deletes nearby (a parent and its subagents) batch. */
const START_DELAY_MS = 1_000;
/** Tombstones a crash or a failure left are looked for this often, besides at startup. */
const RESCAN_INTERVAL_MS = 10 * 60_000;
/** A session whose purge failed is tried again after this. */
const RETRY_DELAY_MS = 60_000;
/** Rows one transaction deletes or moves (tool calls, blocks, refs, plain child rows). */
const SHARD_ROWS = 250;
/** Messages one transaction looks at; each is moved or deleted within the row budget. */
const SHARD_MESSAGES = 200;
/** Tombstones picked per scan. */
const PICK_BATCH = 50;
/** A write transaction should stay under this, commit included. */
const APPLY_TARGET_MS = 50;
/** After a write transaction of T ms the next waits this many times T. */
const APPLY_PACE_FACTOR = 3;
const MAX_PACE_MS = 30_000;
/**
 * Lazy forks one purge attempt may materialize before handing back to the retry. Each reader
 * needs its own budget page; the row and time budgets still bound the attempt, and every
 * detached reader clears its link, so a later attempt continues on what is left.
 */
const MATERIALIZE_PAGES = 10_000;
/** The test drain has no retry to hand back to, so its one attempt gets the longest time allowed. */
const DRAIN_MATERIALIZE_TIMEOUT_MS = 30_000;

/**
 * Child tables removed in shards before the narrators row, in order: those the session can fill
 * without bound. `null` keeps the row and clears the reference, as its `ON DELETE SET NULL` would.
 * Every column here is indexed. Smaller tables are left to the final delete's cascades.
 */
const BULK_CHILDREN: readonly { table: string; column: string; action: "delete" | "null" }[] = [
	{ table: "narrator_tool_calls", column: "narrator_id", action: "delete" },
	{ table: "narrator_patches", column: "narrator_id", action: "delete" },
	{ table: "narrator_file_snapshots", column: "narrator_id", action: "delete" },
	{ table: "narrator_turns", column: "narrator_id", action: "delete" },
	{ table: "knowledge_injection_events", column: "narrator_id", action: "delete" },
	{ table: "file_attributions", column: "narrator_id", action: "null" },
	{ table: "file_change_operations", column: "narrator_id", action: "null" },
	{ table: "artifacts", column: "narrator_id", action: "null" },
];

const runner = hotSafe("narrator-purge:runner", () => ({
	/** Tests run the job themselves (`drainNarratorPurge`), when they choose. */
	autoRun: process.env.NODE_ENV !== "test",
	running: false,
	timer: undefined as ReturnType<typeof setTimeout> | undefined,
	rescan: undefined as ReturnType<typeof setInterval> | undefined,
	notBefore: 0,
	/** Sessions whose purge failed, and when they may be tried again. */
	failedUntil: new Map<string, number>(),
	/**
	 * Sessions whose upload directory must stay: one of their image messages moved to another
	 * session, or this process did not see the purge from its start (a restart in the middle).
	 */
	keepUploads: new Set<string>(),
	/** Sessions whose purge this process saw start (tombstoned here, nothing moved yet). */
	fresh: new Set<string>(),
}));

function enabled(): boolean {
	return database.activeDatabaseBackend === "sqlite";
}

/**
 * The delete that tombstoned `narratorId` ran in this process: its purge starts with every
 * message still in place, so whether its uploads are shared is known exactly.
 */
export function noteNarratorTombstoned(narratorId: string): void {
	runner.fresh.add(narratorId);
	scheduleNarratorPurge();
}

/** Start the job after `delayMs`, unless it runs or is due already. */
export function scheduleNarratorPurge(delayMs = START_DELAY_MS): void {
	if (!runner.autoRun || !enabled() || runner.timer) return;
	runner.timer = setTimeout(() => {
		runner.timer = undefined;
		void runNarratorPurge();
	}, delayMs);
	runner.timer.unref?.();
}

/** Startup: purge what an earlier process left tombstoned, and look again periodically. */
export function recoverNarratorPurge(): void {
	if (!runner.autoRun || !enabled()) return;
	if (!runner.rescan) {
		runner.rescan = setInterval(() => scheduleNarratorPurge(0), RESCAN_INTERVAL_MS);
		runner.rescan.unref?.();
	}
	if (pickTombstones(1).length) scheduleNarratorPurge();
}

/** Stop the job (process shutdown, tests); tombstones stay for the next start. */
export function stopNarratorPurge(): void {
	if (runner.timer) clearTimeout(runner.timer);
	runner.timer = undefined;
	if (runner.rescan) clearInterval(runner.rescan);
	runner.rescan = undefined;
}

/**
 * A tombstone is purged only after every session that depends on it is gone: its child
 * sessions, and any other tombstone that lazily inherits its pre-compact refs. A deleted
 * lazy fork can itself be the source of a live fork (A ← B ← C, A and B deleted); B must
 * hand its history to C before A's messages go, or C's inherited history is lost.
 */
const PURGEABLE_TOMBSTONE_SQL = `n.deleted_at IS NOT NULL
	AND NOT EXISTS (SELECT 1 FROM narrators c WHERE c.parent_narrator_id = n.id)
	AND NOT EXISTS (SELECT 1 FROM narrators b
		WHERE b.refs_inherited_from = n.id AND b.deleted_at IS NOT NULL)`;

/**
 * Purgeable tombstones, oldest delete first. The partial index `idx_narrators_deleted` holds
 * only tombstones, so this never reads a live row.
 */
function pickTombstones(limit: number): string[] {
	const now = Date.now();
	const rows = database.sqlite
		.query<{ id: string }, [number]>(
			`SELECT n.id AS id FROM narrators n WHERE ${PURGEABLE_TOMBSTONE_SQL}
			 ORDER BY n.deleted_at, n.id LIMIT ?`,
		)
		.all(PICK_BATCH);
	return rows
		.map((row) => row.id)
		.filter((id) => (runner.failedUntil.get(id) ?? 0) <= now)
		.slice(0, limit);
}

/** Purge tombstones until none is left that can be purged now. Exported for tests. */
export async function runNarratorPurge(): Promise<void> {
	if (runner.running || !enabled()) return;
	runner.running = true;
	let failed = false;
	try {
		for (;;) {
			const [narratorId] = pickTombstones(1);
			if (!narratorId) break;
			try {
				await purgeNarrator(narratorId);
				runner.failedUntil.delete(narratorId);
			} catch (error) {
				if (/closed/i.test(String(error))) return;
				failed = true;
				runner.failedUntil.set(narratorId, Date.now() + RETRY_DELAY_MS);
				logger.warn("Deleted session purge failed; it retries", {
					narratorId,
					error: String(error),
				});
			}
		}
	} finally {
		runner.running = false;
	}
	if (failed) scheduleNarratorPurge(RETRY_DELAY_MS);
}

/** Test helper: purge every tombstone now, unpaced. Returns the sessions removed. */
export async function drainNarratorPurge(): Promise<string[]> {
	const removed: string[] = [];
	for (;;) {
		const [narratorId] = pickTombstones(1);
		if (!narratorId) return removed;
		if (await purgeNarrator(narratorId, { paced: false })) removed.push(narratorId);
	}
}

/** Let the job start itself after deletes, in a test that exercises that. */
export function setNarratorPurgeAutoRunForTests(enabled: boolean): void {
	runner.autoRun = enabled;
	if (!enabled) stopNarratorPurge();
}

/** Purge one tombstone. False when something now depends on it; a later pick retries it. */
async function purgeNarrator(
	narratorId: string,
	options: { paced?: boolean } = {},
): Promise<boolean> {
	const paced = options.paced ?? true;
	// Each step runs its own short synchronous transaction (written inline at the call site, so
	// the atomic section is visibly synchronous); this only paces them.
	const shard = async <T extends { more: boolean }>(step: (started: number) => T) => {
		if (paced) await applyTurn();
		const started = performance.now();
		const result = step(started);
		if (paced) {
			const elapsedMs = performance.now() - started;
			runner.notBefore = performance.now() + Math.min(MAX_PACE_MS, elapsedMs * APPLY_PACE_FACTOR);
		}
		return result;
	};

	// A session deleted since this one was picked may now depend on it (a child, or a tombstone
	// still inheriting its refs): leave it for a later pick, which takes the dependent first.
	const purgeable = database.sqlite
		.query<{ ok: number }, [string]>(
			`SELECT 1 AS ok FROM narrators n WHERE n.id = ? AND ${PURGEABLE_TOMBSTONE_SQL}`,
		)
		.get(narratorId);
	if (!purgeable) return false;
	if (!runner.fresh.has(narratorId)) runner.keepUploads.add(narratorId);

	// Live sessions that still borrow this one's pre-compact refs copy what they keep first:
	// the refs go next, and the self-FK would abort the final delete.
	await materializeChildrenOf(narratorId, {
		maxPages: MATERIALIZE_PAGES,
		timeoutMs: paced ? undefined : DRAIN_MATERIALIZE_TIMEOUT_MS,
	});

	// The tombstone permanently closes display access. Page the indexed success ledger
	// before deleting refs or transferring shared tools; a restart can safely repeat it.
	let cursor = 0;
	for (;;) {
		const page = await shard(() =>
			database.db.transaction((tx) => {
				const calls = database.sqlite
					.query<{ id: string; rowid: number; tool_name: string }, [string, number, number]>(
						`SELECT id,rowid,tool_name FROM narrator_tool_calls INDEXED BY idx_toolcalls_status
				 WHERE narrator_id=? AND status='success' AND rowid>? ORDER BY rowid LIMIT ?`,
					)
					.all(narratorId, cursor, SHARD_ROWS);
				const shows = new Set(
					calls.filter((row) => isCanvasToolName(row.tool_name)).map((row) => row.id),
				);
				return {
					more: calls.length === SHARD_ROWS,
					cursor: calls.at(-1)?.rowid ?? cursor,
					changed: withdrawCanvasRequestsInTransaction(tx, shows),
				};
			}),
		);
		if (page.changed) notifyHumanAttentionChanged();
		if (!page.more) break;
		cursor = page.cursor;
	}

	// The session's own place in histories. A message it owns that other sessions still read is
	// then exactly one with a ref left.
	while ((await shard(() => database.db.transaction((tx) => deleteOwnRefs(tx, narratorId)))).more);
	// Its own requests first, so deleting its messages has none of them to unlink one by one.
	while (
		(
			await shard(() =>
				database.db.transaction(() => deleteRows("api_requests", "narrator_id", narratorId)),
			)
		).more
	);
	while (
		(
			await shard((started) =>
				database.db.transaction((tx) => purgeMessages(tx, narratorId, started)),
			)
		).more
	);
	for (const child of BULK_CHILDREN) {
		while (
			(
				await shard(() =>
					database.db.transaction(() =>
						child.action === "delete"
							? deleteRows(child.table, child.column, narratorId)
							: clearRows(child.table, child.column, narratorId),
					),
				)
			).more
		);
	}

	while ((await shard(() => database.db.transaction(() => detachArtifactRoots(narratorId)))).more);

	const removed = await shard(() =>
		database.db.transaction((tx) => ({ more: false, removed: deleteNarratorRow(tx, narratorId) })),
	);
	if (!removed.removed) throw new Error("Deleted session still has rows that reference it");
	runner.fresh.delete(narratorId);
	const keepUploads = runner.keepUploads.delete(narratorId);
	if (keepUploads || existsSync(resolve(getUploadsDir(), narratorId, "media"))) {
		logger.info("Preserving narrator uploads for shared images or retained media", {
			narratorId,
		});
	} else {
		await removeUploadDirectoryWithoutMedia(narratorId, false);
	}
	deleteNarratorPackExtractions(narratorId);
	logger.info("Deleted session purged", { narratorId });
	return true;
}

async function applyTurn(): Promise<void> {
	const wait = runner.notBefore - performance.now();
	if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
}

function deleteOwnRefs(tx: Tx, narratorId: string): { more: boolean } {
	const ids = tx
		.select({ id: narratorMessageRefs.id })
		.from(narratorMessageRefs)
		.where(eq(narratorMessageRefs.narratorId, narratorId))
		.limit(SHARD_ROWS)
		.all()
		.map((row) => row.id);
	// A fixed id list: the helper loops until its predicate matches nothing.
	if (ids.length) deleteRecipientMessageRefs(tx).where(inArray(narratorMessageRefs.id, ids)).run();
	return { more: ids.length === SHARD_ROWS };
}

/** Delete up to `SHARD_ROWS` rows of `table` whose `column` names the session. */
function deleteRows(table: string, column: string, narratorId: string): { more: boolean } {
	const changes = database.sqlite
		.query(
			`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${column} = ? LIMIT ?)`,
		)
		.run(narratorId, SHARD_ROWS).changes;
	return { more: changes === SHARD_ROWS };
}

/** Clear `column` on up to `SHARD_ROWS` rows of `table` that name the session. */
function clearRows(table: string, column: string, narratorId: string): { more: boolean } {
	const changes = database.sqlite
		.query(
			`UPDATE ${table} SET ${column} = NULL WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${column} = ? LIMIT ?)`,
		)
		.run(narratorId, SHARD_ROWS).changes;
	return { more: changes === SHARD_ROWS };
}

/** The root, not the initial creator or source subagent, owns attached deliveries.
 * Freeze even a NULL owner in the same write that removes the authoritative reference. */
function detachArtifactRoots(narratorId: string): { more: boolean } {
	const { changes } = database.sqlite
		.query(
			`UPDATE artifacts SET root_id = NULL,
				owner_user_id = (SELECT owner_user_id FROM narrators WHERE id = ?1)
			 WHERE rowid IN (SELECT rowid FROM artifacts WHERE root_id = ?1 LIMIT ?2)`,
		)
		.run(narratorId, SHARD_ROWS);
	return { more: changes === SHARD_ROWS };
}

/**
 * Move or delete the next messages the session owns, within the row and time budget (at least
 * one unit of progress per transaction). Every message handled leaves the session's set, so no
 * cursor is needed and a restart resumes on what is left.
 */
function purgeMessages(tx: Tx, narratorId: string, started: number): { more: boolean } {
	const candidates = database.sqlite
		.query<{ id: string; shared: number }, [string, number]>(
			`SELECT m.id AS id,
				EXISTS (SELECT 1 FROM narrator_message_refs r WHERE r.message_id = m.id) AS shared
			 FROM narrator_messages m WHERE m.narrator_id = ? LIMIT ?`,
		)
		.all(narratorId, SHARD_MESSAGES);
	let rows = 0;
	for (const candidate of candidates) {
		if (rows > 0 && (rows >= SHARD_ROWS || performance.now() - started > APPLY_TARGET_MS))
			return { more: true };
		if (candidate.shared) {
			rows += transferSharedMessage(tx, narratorId, candidate.id);
			continue;
		}
		const deleted = deleteOrphanMessage(tx, candidate.id, Math.max(1, SHARD_ROWS - rows));
		rows += deleted.rows;
		if (!deleted.done) return { more: true };
	}
	return { more: candidates.length === SHARD_MESSAGES };
}

/**
 * A message the deleted session owns that another session still reads moves to that reader
 * (preferring a live one, then the earliest ref), with its tool rows. The retained provenance
 * clone keeps its tool rows but not their execution authority: it is never resumable.
 */
function transferSharedMessage(tx: Tx, narratorId: string, messageId: string): number {
	const [row] = fillBodies(
		tx
			.select({
				id: narratorMessages.id,
				contentJson: contentJsonSql(),
				newOwnerId: sql<string | null>`(
					SELECT nmr.narrator_id FROM narrator_message_refs nmr
					JOIN narrators holder ON holder.id = nmr.narrator_id
					WHERE nmr.message_id = narrator_messages.id
					ORDER BY holder.deleted_at IS NOT NULL, nmr.seq ASC
					LIMIT 1
				)`,
			})
			.from(narratorMessages)
			.where(eq(narratorMessages.id, messageId))
			.all(),
	);
	const newOwnerId = row?.newOwnerId;
	if (!row || !newOwnerId) return 0;
	if (contentJsonHasImageBlocks(row.contentJson)) runner.keepUploads.add(narratorId);
	const contentJson = annotateUploadBlocksWithOwner(row.contentJson, narratorId);
	// An envelope whose history was cleared refuses a body rewrite; its owner still moves.
	if (!writeEnvelopeBody(tx, messageId, contentJson, { set: { narratorId: newOwnerId } }))
		tx.update(narratorMessages)
			.set({ narratorId: newOwnerId })
			.where(eq(narratorMessages.id, messageId))
			.run();
	// Raw statement for the row count; it runs inside `tx` (same connection).
	const tools = database.sqlite
		.query(
			`UPDATE narrator_tool_calls SET narrator_id = ?,
				execution_origin_tool_call_id = coalesce(execution_origin_tool_call_id, id)
			WHERE message_id = ? AND narrator_id = ?`,
		)
		.run(newOwnerId, messageId, narratorId);
	return 1 + tools.changes;
}

/**
 * Delete a message nobody else reads: its tool calls and blocks in chunks of at most `budget`
 * rows (`done: false` until they are gone), then what points at it and the message itself.
 * Tool calls go before blocks so no block delete has to unlink them one by one.
 */
function deleteOrphanMessage(
	tx: Tx,
	messageId: string,
	budget: number,
): { rows: number; done: boolean } {
	const tools = database.sqlite
		.query(
			`DELETE FROM narrator_tool_calls WHERE rowid IN (
				SELECT rowid FROM narrator_tool_calls WHERE message_id = ? LIMIT ?)`,
		)
		.run(messageId, budget).changes;
	if (tools >= budget) return { rows: tools, done: false };
	const left = budget - tools;
	const blocks = database.sqlite
		.query(
			`DELETE FROM narrator_blocks WHERE rowid IN (
				SELECT rowid FROM narrator_blocks WHERE message_id = ? LIMIT ?)`,
		)
		.run(messageId, left).changes;
	if (blocks >= left) return { rows: tools + blocks, done: false };
	tx.update(narrators)
		.set({ forkMessageId: null })
		.where(eq(narrators.forkMessageId, messageId))
		.run();
	tx.update(apiRequests).set({ messageId: null }).where(eq(apiRequests.messageId, messageId)).run();
	tx.delete(narratorPatches).where(eq(narratorPatches.messageId, messageId)).run();
	tx.delete(narratorMessages).where(eq(narratorMessages.id, messageId)).run();
	return { rows: tools + blocks + 1, done: true };
}

/**
 * The last transaction: what is left to remove is small (rows the tombstone did not stop, and
 * the cascades of tables bounded per session). Returns false, deleting nothing, when something
 * that would abort the delete is still there.
 */
function deleteNarratorRow(tx: Tx, narratorId: string): boolean {
	const blocking = database.sqlite
		.query<{ found: number }, string[]>(
			`SELECT
				EXISTS (SELECT 1 FROM narrators WHERE parent_narrator_id = ?1 OR refs_inherited_from = ?1)
				OR EXISTS (SELECT 1 FROM narrator_messages WHERE narrator_id = ?1)
				OR EXISTS (SELECT 1 FROM narrator_message_refs WHERE narrator_id = ?1)
				OR EXISTS (SELECT 1 FROM narrator_tool_calls WHERE narrator_id = ?1)
				OR EXISTS (SELECT 1 FROM artifacts WHERE narrator_id = ?1)
				OR EXISTS (SELECT 1 FROM artifacts WHERE root_id = ?1)
				OR NOT EXISTS (SELECT 1 FROM narrators WHERE id = ?1 AND deleted_at IS NOT NULL)
			 AS found`,
		)
		.get(narratorId);
	if (blocking?.found) return false;
	tx.update(benchmarkTaskResults)
		.set({ narratorId: null })
		.where(eq(benchmarkTaskResults.narratorId, narratorId))
		.run();
	// A transfer task keeps its record; its parent reference is NO ACTION.
	tx.update(deviceTransferTasks)
		.set({ parentNarratorId: null })
		.where(eq(deviceTransferTasks.parentNarratorId, narratorId))
		.run();
	// The tombstone stopped these; repeated in case one was written in between.
	tx.delete(terminals).where(eq(terminals.narratorId, narratorId)).run();
	tx.delete(gatewaySessionMappings).where(eq(gatewaySessionMappings.narratorId, narratorId)).run();
	tx.delete(backgroundTasks).where(eq(backgroundTasks.subagentNarratorId, narratorId)).run();
	tx.delete(backgroundTasks).where(eq(backgroundTasks.parentNarratorId, narratorId)).run();
	tx.delete(narratorWhitelistDirs).where(eq(narratorWhitelistDirs.narratorId, narratorId)).run();
	tx.delete(narratorBlacklistDirs).where(eq(narratorBlacklistDirs.narratorId, narratorId)).run();
	tx.delete(narratorWhitelistCmds).where(eq(narratorWhitelistCmds.narratorId, narratorId)).run();
	tx.delete(narratorBlacklistCmds).where(eq(narratorBlacklistCmds.narratorId, narratorId)).run();
	// Cascades too; explicit so the one large row goes in this transaction whatever the pragma.
	tx.delete(narratorContextBlobs).where(eq(narratorContextBlobs.narratorId, narratorId)).run();
	tx.delete(narratorRuntime).where(eq(narratorRuntime.narratorId, narratorId)).run();
	tx.delete(narrators).where(eq(narrators.id, narratorId)).run();
	return true;
}

/** Mark upload blocks with the session that owns their bytes before the message moves. */
export function annotateUploadBlocksWithOwner(contentJson: unknown, narratorId: string): unknown {
	if (!Array.isArray(contentJson)) return contentJson;

	let changed = false;
	const next = contentJson.map((block) => {
		if (!block || typeof block !== "object") return block;
		const candidate = block as {
			type?: unknown;
			imageId?: unknown;
			mediaId?: unknown;
			uploadNarratorId?: unknown;
		};
		const isUpload =
			(candidate.type === "image" && typeof candidate.imageId === "string") ||
			((candidate.type === "audio" || candidate.type === "video") &&
				typeof candidate.mediaId === "string");
		if (!isUpload || typeof candidate.uploadNarratorId === "string") {
			return block;
		}
		changed = true;
		return { ...candidate, uploadNarratorId: narratorId };
	});

	return changed ? next : contentJson;
}

/**
 * Remove a narrator's pack extraction subtree (~/.narrafork/packs/<narratorId>/), which the
 * activation rows (gone with the narrators row) pointed at.
 */
function deleteNarratorPackExtractions(narratorId: string): void {
	try {
		const root = getPacksExtractRoot();
		const dir = resolve(root, narratorId);
		// The id may come from an imported archive: only ever remove a direct child of the root.
		if (dirname(dir) !== root || basename(dir) !== narratorId) {
			logger.warn("Skipped pack extraction removal outside the packs root", { narratorId });
			return;
		}
		if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
	} catch (err) {
		logger.warn("Failed to remove narrator pack extractions", {
			narratorId,
			error: String(err),
		});
	}
}
