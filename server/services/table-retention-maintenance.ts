/**
 * Background retention for append-only tables (audit §9 B3, the retention half of B1, and the
 * B6 orphan sweeps). Default windows and limits live in `table-retention-policy.ts`; the admin's
 * current windows (`settings.tableRetention`) are read at the start of every tick, so a change
 * applies from the next tick without a restart.
 *
 * Shape, following `notification-center-maintenance.ts`:
 *   - one interval timer, started after database startup (SQLite only: every rule here reads and
 *     writes through the SQLite handle, which does not exist on the PostgreSQL backend);
 *   - each tick runs a few shards per rule, rotating which rule goes first, and stops starting
 *     shards once its time budget is spent;
 *   - a shard is at most a handful of indexed, LIMITed lookups and ONE `DELETE` of at most
 *     `TABLE_RETENTION_SHARD_ROWS` rows. A single statement is its own short transaction; the
 *     tick yields to the event loop between shards. No COUNT, no unbounded `.all()`, no scan
 *     whose cost grows with the table.
 *   - every DELETE repeats its eligibility conditions, so a row that changed between the
 *     candidate read and the delete is left alone.
 *
 * Cursors are process memory only (pinned across hot reloads). A restart starts the scans over,
 * which only costs a few cheap seeks.
 */

import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { db } from "../db";
import {
	aclEvents,
	backgroundTasks,
	fileChangeExecutionSegments,
	fileChangeOperations,
	integrationAuditEvents,
	narrators,
	oauthAccessTokens,
	oauthAuthorizationCodes,
	oauthSecurityEvents,
	runtimePublicationOutbox,
	scheduledTaskRuns,
	scheduledTasks,
} from "../db/schema";
import { hotSafe, hotTimer, hotTimerClear } from "../lib/hot-safe";
import { logger } from "../lib/logger";
import { settings } from "../lib/settings";
import {
	effectiveTableRetention,
	scheduledTaskRunCutoff,
	TABLE_RETENTION_INTERVAL_MS,
	TABLE_RETENTION_KEY_PROBES,
	TABLE_RETENTION_SHARD_ROWS,
	TABLE_RETENTION_SHARDS_PER_RULE_PER_TICK,
	TABLE_RETENTION_TICK_BUDGET_MS,
	type TableRetentionCutoffs,
	tableRetentionCutoffs,
} from "./table-retention-policy";

export type TableRetentionRuleName =
	| "aclEvents"
	| "integrationAudit"
	| "oauthSecurityEvents"
	| "oauthTokens"
	| "oauthCodes"
	| "scheduledTaskRuns"
	| "orphanOutbox"
	| "orphanSegments";

export interface TableRetentionShardResult {
	deleted: number;
	/** True when another shard of this rule may find more work in the same pass. */
	more: boolean;
}

interface OrphanScanState {
	/** Last parent key probed; "" starts the scan over. */
	keyCursor: string;
	/** Parent keys found missing from `narrators`, waiting to be swept. */
	pending: string[];
	/** The parent key being swept, and how many of its rows were examined and kept. */
	current: string | null;
	kept: number;
}

const TIMER_KEY = "narrafork.table-retention.timer";
const state = hotSafe("narrafork.table-retention.state", () => ({
	running: false,
	stopped: true,
	generation: 0,
	ruleOffset: 0,
	drain: [] as Array<() => void>,
	scheduledTaskCursor: "",
	outbox: { keyCursor: "", pending: [], current: null, kept: 0 } as OrphanScanState,
	segments: { keyCursor: "", pending: [], current: null, kept: 0 } as OrphanScanState,
}));

const done: TableRetentionShardResult = { deleted: 0, more: false };

// --- age-only audit tables -------------------------------------------------------------------

/** `acl_events` older than the window, oldest first, via `idx_acl_event_created`. */
function aclEventsShard(c: TableRetentionCutoffs, limit: number): TableRetentionShardResult {
	const deleted = db
		.delete(aclEvents)
		.where(
			inArray(
				aclEvents.id,
				db
					.select({ id: aclEvents.id })
					.from(aclEvents)
					.where(lt(aclEvents.createdAt, c.aclEvents))
					.orderBy(asc(aclEvents.createdAt), asc(aclEvents.id))
					.limit(limit),
			),
		)
		.returning({ id: aclEvents.id })
		.all().length;
	return { deleted, more: deleted === limit };
}

/** `integration_audit_events` older than the window, via `idx_integration_audit_created`. */
function integrationAuditShard(c: TableRetentionCutoffs, limit: number): TableRetentionShardResult {
	const deleted = db
		.delete(integrationAuditEvents)
		.where(
			inArray(
				integrationAuditEvents.id,
				db
					.select({ id: integrationAuditEvents.id })
					.from(integrationAuditEvents)
					.where(lt(integrationAuditEvents.createdAt, c.integrationAudit))
					.orderBy(asc(integrationAuditEvents.createdAt), asc(integrationAuditEvents.id))
					.limit(limit),
			),
		)
		.returning({ id: integrationAuditEvents.id })
		.all().length;
	return { deleted, more: deleted === limit };
}

/** `oauth_security_events` older than the window, via `idx_oauth_security_events_created`. */
function oauthSecurityEventsShard(
	c: TableRetentionCutoffs,
	limit: number,
): TableRetentionShardResult {
	const deleted = db
		.delete(oauthSecurityEvents)
		.where(
			inArray(
				oauthSecurityEvents.id,
				db
					.select({ id: oauthSecurityEvents.id })
					.from(oauthSecurityEvents)
					.where(lt(oauthSecurityEvents.createdAt, c.oauthSecurityEvents))
					.orderBy(asc(oauthSecurityEvents.createdAt))
					.limit(limit),
			),
		)
		.returning({ id: oauthSecurityEvents.id })
		.all().length;
	return { deleted, more: deleted === limit };
}

// --- OAuth credentials -----------------------------------------------------------------------

/**
 * A token row is dead once nothing in `oauth-provider.ts` can accept it: the access token has
 * expired, its refresh token has expired, and its refresh family's absolute expiry has passed
 * (every rotation inherits that expiry, so a whole family becomes eligible together and the family
 * root is never removed while a live member still points at it). Rows whose refresh expiry is
 * NULL (pre-family rows) can never be refreshed and only wait for their access expiry.
 *
 * Two statements, each an index seek on `idx_oauth_access_tokens_refresh_expires`: the expired
 * range, then the NULL rows. Neither scans the table.
 */
function oauthTokensShard(c: TableRetentionCutoffs, limit: number): TableRetentionShardResult {
	const token = oauthAccessTokens;
	const accessAndFamilyDead = and(
		lt(token.expiresAt, c.oauthTokens),
		or(isNull(token.refreshFamilyExpiresAt), lt(token.refreshFamilyExpiresAt, c.oauthTokens)),
	);
	const refreshDeadBranches = [
		lt(token.refreshExpiresAt, c.oauthTokens),
		isNull(token.refreshExpiresAt),
	];
	let deleted = 0;
	for (const refreshDead of refreshDeadBranches) {
		const dead = and(refreshDead, accessAndFamilyDead);
		deleted += db
			.delete(token)
			.where(
				and(
					inArray(
						token.id,
						db
							.select({ id: token.id })
							.from(token)
							.where(dead)
							.limit(limit - deleted),
					),
					dead,
				),
			)
			.returning({ id: token.id })
			.all().length;
		if (deleted >= limit) break;
	}
	return { deleted, more: deleted >= limit };
}

/** Expired codes are rejected on exchange whether or not they were used; `idx_..._expires`. */
function oauthCodesShard(c: TableRetentionCutoffs, limit: number): TableRetentionShardResult {
	const deleted = db
		.delete(oauthAuthorizationCodes)
		.where(
			inArray(
				oauthAuthorizationCodes.id,
				db
					.select({ id: oauthAuthorizationCodes.id })
					.from(oauthAuthorizationCodes)
					.where(lt(oauthAuthorizationCodes.expiresAt, c.oauthCodes))
					.limit(limit),
			),
		)
		.returning({ id: oauthAuthorizationCodes.id })
		.all().length;
	return { deleted, more: deleted === limit };
}

// --- scheduled task run history --------------------------------------------------------------

/**
 * One task per shard, in task-id order. The keep boundary is one `OFFSET keepLatest - 1` probe on
 * `idx_scheduled_task_runs_task (task_id, created_at)`; rows strictly older than both it and the
 * age cutoff are deleted oldest first. Timestamp ties with the boundary are kept.
 */
function scheduledTaskRunsShard(
	c: TableRetentionCutoffs,
	limit: number,
): TableRetentionShardResult {
	const task = db
		.select({ id: scheduledTasks.id })
		.from(scheduledTasks)
		.where(gt(scheduledTasks.id, state.scheduledTaskCursor))
		.orderBy(asc(scheduledTasks.id))
		.limit(1)
		.get();
	if (!task) {
		state.scheduledTaskCursor = "";
		return done;
	}
	const boundary = db
		.select({ createdAt: scheduledTaskRuns.createdAt })
		.from(scheduledTaskRuns)
		.where(eq(scheduledTaskRuns.taskId, task.id))
		.orderBy(desc(scheduledTaskRuns.createdAt))
		.limit(1)
		.offset(c.scheduledTaskRunsKeepLatest - 1)
		.get();
	const cutoff = scheduledTaskRunCutoff(c.scheduledTaskRuns, boundary?.createdAt);
	if (!cutoff) {
		state.scheduledTaskCursor = task.id;
		return { deleted: 0, more: true };
	}
	const expired = and(
		eq(scheduledTaskRuns.taskId, task.id),
		lt(scheduledTaskRuns.createdAt, cutoff),
	);
	const deleted = db
		.delete(scheduledTaskRuns)
		.where(
			and(
				inArray(
					scheduledTaskRuns.id,
					db
						.select({ id: scheduledTaskRuns.id })
						.from(scheduledTaskRuns)
						.where(expired)
						.orderBy(asc(scheduledTaskRuns.createdAt))
						.limit(limit),
				),
				expired,
			),
		)
		.returning({ id: scheduledTaskRuns.id })
		.all().length;
	// Stay on this task while it still has a full shard to delete.
	if (deleted < limit) state.scheduledTaskCursor = task.id;
	return { deleted, more: true };
}

// --- orphan sweeps keyed by a narrator id ----------------------------------------------------

interface OrphanSweep {
	scan: OrphanScanState;
	/** Smallest parent key greater than `after`, from an index on the key column. */
	nextKey(after: string): string | undefined;
	/** Up to `limit` row ids of `key`, skipping the `offset` rows already examined and kept. */
	window(key: string, limit: number, offset: number): string[];
	/** Delete the eligible rows among `ids`; returns how many went. */
	remove(key: string, ids: string[], c: TableRetentionCutoffs): number;
}

function narratorGone(key: string) {
	return notExists(
		db
			.select({ one: sql`1` })
			.from(narrators)
			.where(eq(narrators.id, key)),
	);
}

/**
 * Two kinds of shard. A probe shard walks up to `TABLE_RETENTION_KEY_PROBES` distinct parent keys
 * (one index seek each) and queues the ones with no narrator row. A sweep shard examines one window
 * of one queued key's rows and deletes the eligible ones; rows kept are skipped by offset next time
 * (the key's narrator is gone, so no new rows arrive behind the offset).
 */
function orphanShard(
	sweep: OrphanSweep,
	c: TableRetentionCutoffs,
	limit: number,
): TableRetentionShardResult {
	const scan = sweep.scan;
	if (!scan.current) {
		const next = scan.pending.shift();
		if (next !== undefined) {
			scan.current = next;
			scan.kept = 0;
		}
	}
	if (!scan.current) {
		const keys: string[] = [];
		let after = scan.keyCursor;
		for (let i = 0; i < TABLE_RETENTION_KEY_PROBES; i++) {
			const key = sweep.nextKey(after);
			if (key === undefined) break;
			keys.push(key);
			after = key;
		}
		if (!keys.length) {
			scan.keyCursor = "";
			return done;
		}
		scan.keyCursor = after;
		const live = new Set(
			db
				.select({ id: narrators.id })
				.from(narrators)
				.where(inArray(narrators.id, keys))
				.all()
				.map((row) => row.id),
		);
		scan.pending = keys.filter((key) => !live.has(key));
		return { deleted: 0, more: true };
	}
	const key = scan.current;
	const ids = sweep.window(key, limit, scan.kept);
	const deleted = ids.length ? sweep.remove(key, ids, c) : 0;
	scan.kept += ids.length - deleted;
	if (ids.length < limit) scan.current = null;
	return { deleted, more: true };
}

/**
 * `runtime_publication_outbox` rows whose recipient narrator was deleted. The outbox is a bounded
 * queue (`limits.ts` publication slots), but such rows are never transferred or collected: they
 * pin slots forever, and reserved/pending ones keep the unattended-mode probe busy. A committed
 * terminal event (pending/failed, not `started`) has nowhere to go: a producer that commits it
 * again gets `duplicate` from `commitIntent` once both slot and recipient are gone. A reserved slot
 * or a `started` row goes only once the producer is gone too (agent: its narrator; bash: its
 * background task), because `commitIntent` refuses a `started` event that has no reservation.
 */
const outboxSweep: OrphanSweep = {
	scan: state.outbox,
	nextKey(after) {
		return db
			.select({ key: runtimePublicationOutbox.recipientId })
			.from(runtimePublicationOutbox)
			.where(gt(runtimePublicationOutbox.recipientId, after))
			.orderBy(asc(runtimePublicationOutbox.recipientId))
			.limit(1)
			.get()?.key;
	},
	window(key, limit, offset) {
		return db
			.select({ id: runtimePublicationOutbox.id })
			.from(runtimePublicationOutbox)
			.where(eq(runtimePublicationOutbox.recipientId, key))
			.limit(limit)
			.offset(offset)
			.all()
			.map((row) => row.id);
	},
	remove(key, ids, c) {
		const outbox = runtimePublicationOutbox;
		return db
			.delete(outbox)
			.where(
				and(
					inArray(outbox.id, ids),
					eq(outbox.recipientId, key),
					narratorGone(key),
					lt(outbox.updatedAt, c.orphans),
					or(
						and(ne(outbox.state, "reserved"), ne(outbox.eventKind, "started")),
						and(
							eq(outbox.producerKind, "agent"),
							notExists(
								db
									.select({ one: sql`1` })
									.from(narrators)
									.where(eq(narrators.id, outbox.taskId)),
							),
						),
						and(
							eq(outbox.producerKind, "bash"),
							notExists(
								db
									.select({ one: sql`1` })
									.from(backgroundTasks)
									.where(eq(backgroundTasks.id, outbox.taskId)),
							),
						),
					),
				),
			)
			.returning({ id: outbox.id })
			.all().length;
	},
};

const childSegment = alias(fileChangeExecutionSegments, "retention_child_segment");

/**
 * `file_change_execution_segments` of deleted narrators. One segment is written per tool attempt,
 * so these accumulate at the rate of tool calls. A segment is still load-bearing, and kept, when
 * a file-change operation is attributed to it (revert walks segment → operations) or when another
 * segment names it as parent (a surviving subagent's run boundary, whose next attempt checks that
 * its parent exists). Leaves go first; their parents become leaves for a later pass.
 */
const segmentSweep: OrphanSweep = {
	scan: state.segments,
	nextKey(after) {
		return db
			.select({ key: fileChangeExecutionSegments.narratorId })
			.from(fileChangeExecutionSegments)
			.where(gt(fileChangeExecutionSegments.narratorId, after))
			.orderBy(asc(fileChangeExecutionSegments.narratorId))
			.limit(1)
			.get()?.key;
	},
	window(key, limit, offset) {
		return db
			.select({ id: fileChangeExecutionSegments.id })
			.from(fileChangeExecutionSegments)
			.where(eq(fileChangeExecutionSegments.narratorId, key))
			.limit(limit)
			.offset(offset)
			.all()
			.map((row) => row.id);
	},
	remove(key, ids, c) {
		const segment = fileChangeExecutionSegments;
		return db
			.delete(segment)
			.where(
				and(
					inArray(segment.id, ids),
					eq(segment.narratorId, key),
					narratorGone(key),
					lt(segment.createdAt, c.orphans),
					notExists(
						db
							.select({ one: sql`1` })
							.from(fileChangeOperations)
							.where(eq(fileChangeOperations.executionSegmentId, segment.id)),
					),
					notExists(
						db
							.select({ one: sql`1` })
							.from(childSegment)
							.where(eq(childSegment.parentSegmentId, segment.id)),
					),
				),
			)
			.returning({ id: segment.id })
			.all().length;
	},
};

/** Exposed for targeted tests: each runs exactly one shard against the live handle. */
export const tableRetentionShards: Record<
	TableRetentionRuleName,
	(c: TableRetentionCutoffs, limit: number) => TableRetentionShardResult
> = {
	aclEvents: aclEventsShard,
	integrationAudit: integrationAuditShard,
	oauthSecurityEvents: oauthSecurityEventsShard,
	oauthTokens: oauthTokensShard,
	oauthCodes: oauthCodesShard,
	scheduledTaskRuns: scheduledTaskRunsShard,
	orphanOutbox: (c, limit) => orphanShard(outboxSweep, c, limit),
	orphanSegments: (c, limit) => orphanShard(segmentSweep, c, limit),
};
const RULE_NAMES = Object.keys(tableRetentionShards) as TableRetentionRuleName[];

/** Forget every scan cursor (tests; a restart has the same effect). */
export function resetTableRetentionCursors(): void {
	state.scheduledTaskCursor = "";
	for (const scan of [state.outbox, state.segments]) {
		scan.keyCursor = "";
		scan.pending = [];
		scan.current = null;
		scan.kept = 0;
	}
}

export interface TableRetentionTickResult {
	deleted: Partial<Record<TableRetentionRuleName, number>>;
	skipped: boolean;
}

/** One maintenance pass. Disabled until start, and never overlaps itself. */
export async function runTableRetentionTick(now = Date.now()): Promise<TableRetentionTickResult> {
	const result: TableRetentionTickResult = { deleted: {}, skipped: false };
	if (state.stopped || state.running) return { ...result, skipped: true };
	state.running = true;
	const generation = state.generation;
	const started = performance.now();
	const offset = state.ruleOffset++ % RULE_NAMES.length;
	const halted = () =>
		state.stopped ||
		generation !== state.generation ||
		performance.now() - started > TABLE_RETENTION_TICK_BUDGET_MS;
	try {
		// One in-memory read per tick. A missing or out-of-bounds field keeps as much as it can,
		// and anything thrown here still clears `running` below, so a bad value never stalls the job.
		const cutoffs = tableRetentionCutoffs(now, effectiveTableRetention(settings.tableRetention));
		for (let r = 0; r < RULE_NAMES.length && !halted(); r++) {
			const name = RULE_NAMES[(offset + r) % RULE_NAMES.length] as TableRetentionRuleName;
			for (let i = 0; i < TABLE_RETENTION_SHARDS_PER_RULE_PER_TICK && !halted(); i++) {
				let shard: TableRetentionShardResult;
				try {
					shard = tableRetentionShards[name](cutoffs, TABLE_RETENTION_SHARD_ROWS);
				} catch (error) {
					// SQLITE_BUSY and friends: leave this rule for the next tick.
					logger.warn("table-retention: shard failed", { rule: name, error: String(error) });
					break;
				}
				if (shard.deleted) result.deleted[name] = (result.deleted[name] ?? 0) + shard.deleted;
				// Yield between shards even when SQLite answered synchronously.
				await new Promise<void>((resolve) => setTimeout(resolve, 0));
				if (!shard.more) break;
			}
		}
	} finally {
		state.running = false;
		for (const resolve of state.drain.splice(0)) resolve();
	}
	const elapsedMs = performance.now() - started;
	if (Object.keys(result.deleted).length) {
		logger.info("table-retention: removed expired rows", { ...result.deleted, elapsedMs });
	}
	return result;
}

export function startTableRetentionMaintenance(): void {
	state.stopped = false;
	state.generation++;
	const timer = hotTimer(TIMER_KEY, () =>
		setInterval(() => {
			void runTableRetentionTick();
		}, TABLE_RETENTION_INTERVAL_MS),
	);
	timer.unref();
}

export async function stopTableRetentionMaintenance(): Promise<void> {
	state.stopped = true;
	state.generation++;
	hotTimerClear(TIMER_KEY);
	if (state.running) await new Promise<void>((resolve) => state.drain.push(resolve));
}
