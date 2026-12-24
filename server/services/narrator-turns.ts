/**
 * narrator-turns.ts — one `narrator_turns` row per run (docs/BLOCK_STORAGE-DESIGN.md §3.6,
 * §4.4).
 *
 * A run is one pass of the orchestrator's loop, from the input that woke the narrator to
 * idle or waiting for the user. Its row is written twice: inserted `running` when the
 * run starts and updated once when it ends. Steps, tool calls and usage accumulate in
 * memory meanwhile, never in the table. Every envelope written while the run is active
 * carries its id as `turn_id` (`newEnvelopeColumns`), so a narrator's history groups by
 * run without a lookup.
 */

import { and, desc, eq, isNull } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
// Read through the namespace: the handle is a live binding, and importers that mock
// `server/db` without it can still load this module.
import * as database from "../db";
import {
	narratorMessageRefs as pgMessageRefs,
	narratorMessages as pgMessages,
	narratorTurns as pgTurns,
} from "../db/postgres-schema";
import { narratorMessages, narratorTurns } from "../db/schema";
import { readQueryFirst, type ReadQueryOptions } from "../db/worker-read";
import { withRunDbRetry } from "../lib/db-resilience";
import { DbReadError } from "../lib/db-worker/errors";
import { hotSafe } from "../lib/hot-safe";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";

export type TurnStatus = "completed" | "interrupted" | "failed";

/** Server-written turn provenance, stored beside the optional usage counters. */
export interface ScheduledTurnOrigin {
	taskId: string;
	logicalRunId: string;
	userId: string | null;
}

export function scheduledTurnOrigin(value: unknown): ScheduledTurnOrigin | undefined {
	if (!value || typeof value !== "object" || !("$scheduledRun" in value)) return;
	const origin = value.$scheduledRun;
	if (!origin || typeof origin !== "object") throw new Error("Invalid scheduled turn origin");
	const { taskId, logicalRunId, userId } = origin as Partial<ScheduledTurnOrigin>;
	if (
		typeof taskId !== "string" ||
		!taskId ||
		taskId.length > 128 ||
		typeof logicalRunId !== "string" ||
		!logicalRunId ||
		logicalRunId.length > 128 ||
		(userId !== null && (typeof userId !== "string" || !userId || userId.length > 64))
	)
		throw new Error("Invalid scheduled turn origin");
	return { taskId, logicalRunId, userId };
}

interface ModelUsage {
	requests: number;
	inputTokens: number;
	outputTokens: number;
	reasoningTokens: number;
	cachedInputTokens: number;
	cacheCreationInputTokens: number;
}

interface ActiveTurn {
	id: string;
	steps: number;
	toolCalls: number;
	usage: Map<string, ModelUsage>;
	scheduledOrigin?: ScheduledTurnOrigin;
	crossRecallRestricted?: true;
}

/** The running turn of each narrator, by narrator id. */
const activeTurns = hotSafe("narrator-turns:active", () => new Map<string, ActiveTurn>());

type TurnOutcome = { status: TurnStatus; stopReason: string };

function rememberTurn(narratorId: string, id: string, scheduledOrigin?: ScheduledTurnOrigin) {
	activeTurns.set(narratorId, { id, steps: 0, toolCalls: 0, usage: new Map(), scheduledOrigin });
	return id;
}

function finalTurnUsage(turn: ActiveTurn) {
	return turn.usage.size || turn.scheduledOrigin || turn.crossRecallRestricted
		? {
				...Object.fromEntries(turn.usage),
				...(turn.scheduledOrigin ? { $scheduledRun: turn.scheduledOrigin } : {}),
				...(turn.crossRecallRestricted ? { $crossRecallRestricted: true } : {}),
			}
		: null;
}

function postgresTurnDb() {
	const runtime = database.postgresRuntime;
	if (!runtime || runtime.closed)
		throw new DbReadError("DB_READ_UNAVAILABLE", "PostgreSQL runtime is not connected");
	return runtime.client.db;
}

let turnSchema: boolean | undefined;

/** Whether this database has the turns table (a schema predating it records none). */
function hasTurnSchema(): boolean {
	turnSchema ??= !!database.sqlite
		.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'narrator_turns'")
		.get();
	return turnSchema;
}

/** The run a narrator is in, if any: envelopes written now belong to it. */
export function activeTurnId(narratorId: string): string | null {
	return activeTurns.get(narratorId)?.id ?? null;
}

/**
 * Open a run. Its trigger is the input that woke the narrator: the newest envelope in
 * its history when that is a user input not yet claimed by an earlier run, which then
 * joins this run. Returns the turn id, or null without the turns table.
 */
export function startTurn(
	narratorId: string,
	scheduledOrigin?: ScheduledTurnOrigin,
): string | null {
	if (!hasTurnSchema()) return null;
	const previous = activeTurns.get(narratorId);
	if (previous) endTurn(narratorId, previous.id, { status: "interrupted", stopReason: "replaced" });
	const id = generateId();
	try {
		database.sqlite.transaction(() => {
			const latest = database.sqlite
				.prepare(
					`SELECT m.id, m.narrator_id AS narratorId, m.role, m.turn_id AS turnId
					 FROM narrator_message_refs r JOIN narrator_messages m ON m.id = r.message_id
					 WHERE r.narrator_id = ? ORDER BY r.seq DESC LIMIT 1`,
				)
				.get(narratorId) as Pick<
				typeof narratorMessages.$inferSelect,
				"id" | "narratorId" | "role" | "turnId"
			> | null;
			const trigger = turnTrigger(narratorId, latest);
			database.sqlite
				.prepare(
					`INSERT INTO narrator_turns (id, narrator_id, status, trigger_message_id, started_at, usage_json)
					 VALUES (?, ?, 'running', ?, ?, ?)`,
				)
				.run(
					id,
					narratorId,
					trigger,
					new Date().toISOString(),
					scheduledOrigin ? JSON.stringify({ $scheduledRun: scheduledOrigin }) : null,
				);
			if (trigger)
				database.sqlite
					.prepare("UPDATE narrator_messages SET turn_id = ? WHERE id = ? AND turn_id IS NULL")
					.run(id, trigger);
		})();
	} catch (error) {
		// Bookkeeping only: a run never fails because its summary row could not be written.
		logger.warn("Failed to record turn start", { narratorId, error: String(error) });
		return null;
	}
	return rememberTurn(narratorId, id, scheduledOrigin);
}

function turnTrigger(
	narratorId: string,
	latest?: { id: string; narratorId: string; role: string; turnId: string | null } | null,
): string | null {
	// A fork can share history refs, but it cannot reassign another narrator's message.
	return latest?.narratorId === narratorId && latest.role === "user" && latest.turnId === null
		? latest.id
		: null;
}

type PgTurnTransaction = Parameters<Parameters<BunSQLDatabase["transaction"]>[0]>[0];

function startPostgresTurn(
	pgDb: BunSQLDatabase,
	narratorId: string,
	id: string,
	scheduledOrigin?: ScheduledTurnOrigin,
): Promise<void> {
	async function startTurnSection(tx: PgTurnTransaction) {
		const [latest] = await tx
			.select({
				id: pgMessages.id,
				narratorId: pgMessages.narratorId,
				role: pgMessages.role,
				turnId: pgMessages.turnId,
			})
			.from(pgMessageRefs)
			.innerJoin(pgMessages, eq(pgMessages.id, pgMessageRefs.messageId))
			.where(eq(pgMessageRefs.narratorId, narratorId))
			.orderBy(desc(pgMessageRefs.seq))
			.limit(1)
			.for("update", { of: pgMessages });
		const trigger = turnTrigger(narratorId, latest);
		await tx.insert(pgTurns).values({
			id,
			narratorId,
			status: "running",
			triggerMessageId: trigger,
			startedAt: new Date().toISOString(),
			usageJson: scheduledOrigin ? { $scheduledRun: scheduledOrigin } : null,
		});
		if (trigger)
			await tx
				.update(pgMessages)
				.set({ turnId: id })
				.where(and(eq(pgMessages.id, trigger), isNull(pgMessages.turnId)));
	}
	return pgDb.transaction((tx) => startTurnSection(tx));
}

/** Persist the runtime turn and claim its input before writing any of its output envelopes. */
export async function startTurnForRuntime(
	narratorId: string,
	scheduledOrigin?: ScheduledTurnOrigin,
): Promise<string | null> {
	if (database.activeDatabaseBackend !== "postgres") return startTurn(narratorId, scheduledOrigin);
	const previous = activeTurns.get(narratorId);
	if (previous)
		await endTurnForRuntime(narratorId, previous.id, {
			status: "interrupted",
			stopReason: "replaced",
		});
	const id = generateId();
	try {
		await startPostgresTurn(postgresTurnDb(), narratorId, id, scheduledOrigin);
	} catch (error) {
		logger.warn("Failed to record turn start", { narratorId, error: String(error) });
		return null;
	}
	return rememberTurn(narratorId, id, scheduledOrigin);
}

/** Record the restriction before a mixed request can emit a replayable tool call. */
export async function restrictCrossRecallForTurn(
	narratorId: string,
	turnId: string | null,
): Promise<void> {
	const turn = activeTurns.get(narratorId);
	if (!turn || turn.id !== turnId) throw new Error("Recall scope has no persisted current turn");
	if (turn.crossRecallRestricted) return;
	const usage = finalTurnUsage({ ...turn, crossRecallRestricted: true });
	const changed =
		database.activeDatabaseBackend === "postgres"
			? (
					await postgresTurnDb()
						.update(pgTurns)
						.set({ usageJson: usage })
						.where(
							and(
								eq(pgTurns.id, turn.id),
								eq(pgTurns.narratorId, narratorId),
								eq(pgTurns.status, "running"),
							),
						)
						.returning({ id: pgTurns.id })
				).length
			: // One autocommit compare-and-set: an attempt that lost the lock changed nothing.
				(
					await withRunDbRetry("restrictCrossRecallForTurn", () =>
						database.db
							.update(narratorTurns)
							.set({ usageJson: usage })
							.where(
								and(
									eq(narratorTurns.id, turn.id),
									eq(narratorTurns.narratorId, narratorId),
									eq(narratorTurns.status, "running"),
								),
							)
							.returning({ id: narratorTurns.id })
							.all(),
					)
				).length;
	if (changed !== 1) throw new Error("Recall scope lost its persisted current turn");
	turn.crossRecallRestricted = true;
}

/** Read the exact persisted message → turn association, rather than inferring it from history. */
export async function readRecallTurnScope(narratorId: string, messageId: string) {
	const options = {
		executionPolicy: "worker-required" as const,
		maxRows: 1,
		timeoutMs: 5000,
		diagnosticSource: "narrator.turn-origin",
	};
	const row =
		database.activeDatabaseBackend === "postgres"
			? await readQueryFirst(
					postgresTurnDb()
						.select({ usage: pgTurns.usageJson })
						.from(pgMessages)
						.innerJoin(pgTurns, eq(pgTurns.id, pgMessages.turnId))
						.where(
							and(
								eq(pgMessages.id, messageId),
								eq(pgMessages.narratorId, narratorId),
								eq(pgTurns.narratorId, narratorId),
							),
						)
						.limit(1),
					options,
				)
			: await readQueryFirst(
					database.db
						.select({ usage: narratorTurns.usageJson })
						.from(narratorMessages)
						.innerJoin(narratorTurns, eq(narratorTurns.id, narratorMessages.turnId))
						.where(
							and(
								eq(narratorMessages.id, messageId),
								eq(narratorMessages.narratorId, narratorId),
								eq(narratorTurns.narratorId, narratorId),
							),
						)
						.limit(1),
					options,
				);
	const usage = row?.usage as Record<string, unknown> | null | undefined;
	return {
		scheduled: scheduledTurnOrigin(usage),
		restricted: usage?.$crossRecallRestricted === true,
	};
}

export async function readScheduledTurnOrigin(narratorId: string, messageId: string) {
	return (await readRecallTurnScope(narratorId, messageId)).scheduled;
}

/** Count one provider request of the narrator's running turn, with its usage. */
export function recordTurnStep(
	narratorId: string,
	model: string | undefined,
	usage:
		| {
				promptTokens?: number;
				inputTokens?: number;
				completionTokens?: number;
				reasoningTokens?: number;
				cachedInputTokens?: number;
				cacheCreationInputTokens?: number;
		  }
		| undefined,
): void {
	const turn = activeTurns.get(narratorId);
	if (!turn) return;
	turn.steps++;
	// This name is reserved for server provenance, not a model's usage entry.
	const key =
		model === "$scheduledRun" || model === "$crossRecallRestricted"
			? "unknown"
			: (model ?? "unknown");
	const total = turn.usage.get(key) ?? {
		requests: 0,
		inputTokens: 0,
		outputTokens: 0,
		reasoningTokens: 0,
		cachedInputTokens: 0,
		cacheCreationInputTokens: 0,
	};
	total.requests++;
	total.inputTokens += usage?.inputTokens ?? usage?.promptTokens ?? 0;
	total.outputTokens += usage?.completionTokens ?? 0;
	total.reasoningTokens += usage?.reasoningTokens ?? 0;
	total.cachedInputTokens += usage?.cachedInputTokens ?? 0;
	total.cacheCreationInputTokens += usage?.cacheCreationInputTokens ?? 0;
	turn.usage.set(key, total);
}

/** Count one tool call of the narrator's running turn. */
export function recordTurnToolCall(narratorId: string): void {
	const turn = activeTurns.get(narratorId);
	if (turn) turn.toolCalls++;
}

function takeTurn(narratorId: string, turnId: string | null): ActiveTurn | undefined {
	const turn = activeTurns.get(narratorId);
	if (!turn || turn.id !== turnId) return;
	activeTurns.delete(narratorId);
	return turn;
}

/** Close a run with its outcome; a no-op unless `turnId` is the narrator's running turn. */
export function endTurn(narratorId: string, turnId: string | null, outcome: TurnOutcome): void {
	const turn = takeTurn(narratorId, turnId);
	if (!turn) return;
	try {
		const usage = finalTurnUsage(turn);
		database.sqlite
			.prepare(
				`UPDATE narrator_turns SET status = ?, stop_reason = ?, ended_at = ?, step_count = ?,
					tool_call_count = ?, usage_json = ?
				 WHERE id = ? AND status = 'running'`,
			)
			.run(
				outcome.status,
				outcome.stopReason,
				new Date().toISOString(),
				turn.steps,
				turn.toolCalls,
				usage ? JSON.stringify(usage) : null,
				turn.id,
			);
	} catch (error) {
		logger.warn("Failed to record turn end", { narratorId, error: String(error) });
	}
}

/** Close a runtime turn on its active backend, retaining provenance beside the usage counters. */
export async function endTurnForRuntime(
	narratorId: string,
	turnId: string | null,
	outcome: TurnOutcome,
): Promise<void> {
	if (database.activeDatabaseBackend !== "postgres") return endTurn(narratorId, turnId, outcome);
	const turn = takeTurn(narratorId, turnId);
	if (!turn) return;
	try {
		await postgresTurnDb()
			.update(pgTurns)
			.set({
				status: outcome.status,
				stopReason: outcome.stopReason,
				endedAt: new Date().toISOString(),
				stepCount: turn.steps,
				toolCallCount: turn.toolCalls,
				usageJson: finalTurnUsage(turn),
			})
			.where(
				and(
					eq(pgTurns.id, turn.id),
					eq(pgTurns.narratorId, narratorId),
					eq(pgTurns.status, "running"),
				),
			);
	} catch (error) {
		logger.warn("Failed to record turn end", { narratorId, error: String(error) });
	}
}

/**
 * Startup, before `recoverInterruptedTurns`: the last assistant envelope of every turn the
 * previous process left `running`, the step it may have cut off before its seal.
 */
export function runningTurnEnvelopes(): string[] {
	if (!hasTurnSchema()) return [];
	const running = database.sqlite
		.prepare("SELECT id, narrator_id AS narratorId FROM narrator_turns WHERE status = 'running'")
		.all() as Array<{ id: string; narratorId: string }>;
	const lastStep = database.sqlite.prepare(
		`SELECT m.id FROM narrator_message_refs r
		 JOIN narrator_messages m ON m.id = r.message_id
		 WHERE r.narrator_id = ? AND m.turn_id = ? AND m.role = 'assistant'
		 ORDER BY r.seq DESC LIMIT 1`,
	);
	return running.flatMap((turn) => {
		const step = lastStep.get(turn.narratorId, turn.id) as { id: string } | null;
		return step ? [step.id] : [];
	});
}

/**
 * Startup: nothing runs yet, so a turn still `running` was cut off by the previous
 * process. It ends `interrupted` at its last envelope (or its start, when it wrote none).
 */
export function recoverInterruptedTurns(): number {
	if (!hasTurnSchema()) return 0;
	const running = database.sqlite
		.prepare("SELECT id, narrator_id AS narratorId FROM narrator_turns WHERE status = 'running'")
		.all() as Array<{ id: string; narratorId: string }>;
	const lastEnvelope = database.sqlite.prepare(
		`SELECT m.created_at AS createdAt FROM narrator_message_refs r
		 JOIN narrator_messages m ON m.id = r.message_id
		 WHERE r.narrator_id = ? AND m.turn_id = ? ORDER BY r.seq DESC LIMIT 1`,
	);
	const close = database.sqlite.prepare(
		`UPDATE narrator_turns SET status = 'interrupted', stop_reason = 'restart',
			ended_at = coalesce(?, started_at)
		 WHERE id = ? AND status = 'running'`,
	);
	database.sqlite.transaction(() => {
		for (const turn of running) {
			const last = lastEnvelope.get(turn.narratorId, turn.id) as { createdAt: string } | null;
			close.run(last?.createdAt ?? null, turn.id);
		}
	})();
	return running.length;
}

/**
 * Whether the narrator's latest run never finished, i.e. whether a continuation still has
 * something to take up. A session whose last run completed has nothing left, no matter what
 * `status`/`substatus` it carries afterwards — resuming it can only produce an empty turn.
 * No recorded run at all stays "unfinished": absence of evidence is not permission to drop a
 * real recovery.
 */
export function lastTurnUnfinished(narratorId: string): boolean {
	if (!hasTurnSchema()) return true;
	const row = database.sqlite
		.prepare(
			"SELECT status FROM narrator_turns WHERE narrator_id = ? ORDER BY started_at DESC, id DESC LIMIT 1",
		)
		.get(narratorId) as { status: string } | null;
	return !row || row.status !== "completed";
}

/** Backend-aware, worker-isolated version of `lastTurnUnfinished` for runtime recovery paths. */
export async function lastTurnUnfinishedForRuntime(
	narratorId: string,
	options: Pick<ReadQueryOptions, "signal" | "deadlineAt" | "timeoutMs"> = {},
): Promise<boolean> {
	const readOptions = {
		...options,
		executionPolicy: "worker-required" as const,
		maxRows: 1,
		diagnosticSource: "narrator.turn-unfinished",
	};
	if (database.activeDatabaseBackend === "postgres") {
		const row = await readQueryFirst(
			postgresTurnDb()
				.select({ status: pgTurns.status })
				.from(pgTurns)
				.where(eq(pgTurns.narratorId, narratorId))
				.orderBy(desc(pgTurns.startedAt), desc(pgTurns.id))
				.limit(1),
			readOptions,
		);
		return !row || row.status !== "completed";
	}
	if (!hasTurnSchema()) return true;
	const row = await readQueryFirst(
		database.db
			.select({ status: narratorTurns.status })
			.from(narratorTurns)
			.where(eq(narratorTurns.narratorId, narratorId))
			.orderBy(desc(narratorTurns.startedAt), desc(narratorTurns.id))
			.limit(1),
		readOptions,
	);
	return !row || row.status !== "completed";
}
