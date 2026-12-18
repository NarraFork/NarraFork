/**
 * agent-runtime/postgres-runtime-publication.ts — the PostgreSQL publication
 * COMPOSITE operations (phase-4 production wiring).
 *
 * WHAT THIS MODULE IS
 * -------------------
 * The genuinely-async sibling of `publication.ts`'s SQLite composite transactions.
 * The SQLite publication service composes its atomic writes inside one synchronous
 * `runAtomicWrite` per operation; on PostgreSQL each of those same operations is a
 * NAMED composite here, executed as ONE `withPgRetry` whole-section transaction:
 *
 *   - `startRun`           — logical run + registration (+ slots, `source_after` result
 *                            boundary, task row) for a run with a destination.
 *   - `startBashRun`       — new Bash run identity + slot reservation.
 *   - `persistResult`      — the per-run result snapshot message + ref (agent kind).
 *   - `commit`             — a single publication intent.
 *   - `commitAgentTerminal` / `commitBashTerminal`
 *                          — result snapshot + terminal intent, atomically.
 *   - `migrateLegacyTaskNotice`
 *                          — legacy completion registration + result snapshot +
 *                            terminal intent (or the unmigratable diagnostic).
 *   - `hasPendingSource`   — the two bounded pending-probes, as reads.
 *
 * THE PRIMITIVES COME FROM THE QUEUE ADAPTER
 * ------------------------------------------
 * The transaction-local section functions (`persistLogicalRun`, `reserveRunSlots`,
 * `commitIntent`, the three legacy registrations) live in
 * `postgres-runtime-queue.ts` — the verified, frozen authority for outbox/legacy
 * semantics. This module consumes them through the store's `publicationTx`
 * namespace (same functions, caller-owned transaction) and never re-implements
 * their guards. A store that predates the namespace fails the feature check with
 * a precise error — there is no re-implementation fallback.
 *
 * REPLAY AND IDEMPOTENCY
 * ----------------------
 *   - `withPgRetry` wraps BEGIN..COMMIT of every composite; 40001/40P01/55P03
 *     replay the WHOLE composite, never a statement.
 *   - The deterministic result-snapshot message id (`publication-result:<run>`)
 *     makes caller-driven retries safe: a composite that already committed is
 *     detected by the in-section pre-check (after the narrator row lock, so a
 *     concurrent winner's commit is visible), the message work is skipped, and
 *     `commitIntent`'s own duplicate verdict supplies the result.
 *   - `LegacySourceChangedError` (the legacy-registration optimistic-guard loss)
 *     is recognized BY NAME and replays the whole composite, bounded — the same
 *     retry shape the queue's `runLegacySection` gives the standalone operations.
 *   - Side effects (wake, scheduling) belong to the CALLER after resolve; the
 *     composites themselves perform none.
 */
import {
	and,
	asc,
	desc,
	eq,
	gt,
	inArray,
	isNull,
	like,
	ne,
	notExists,
	notInArray,
	or,
	sql,
} from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import { withPgRetry } from "../../db/pg-retry";
import {
	backgroundTasks,
	runtimeAwaitedTerminalConsumptions as consumptions,
	deviceTransferTasks,
	narratorBufferedMessages as mailbox,
	narratorMessages as messages,
	narrators,
	narratorToolCalls,
	narratorToolContinuations,
	runtimePublicationOutbox as outbox,
	narratorMessageRefs as refs,
} from "../../db/postgres-schema";
import type { backgroundTasks as sqliteBackgroundTasks } from "../../db/schema";
import { ValidationError } from "../../lib/errors";
import { generateId } from "../../lib/id";
import { logger } from "../../lib/logger";
import { parseSubstatus, parseTraits } from "../../lib/narrator-utils";
import { readRuntimeRegistrationColumn } from "../../lib/validators/runtime-registration";
import type { RefMessageInput } from "../narrator-refs/port";
import {
	lockPgNarratorRefs,
	markPgNarratorSeqFloorHealed,
	type PgPersistedMessageRef,
	persistPgMessageWithRef,
} from "../narrator-refs/postgres-store";
import { assertRecoveryFields, assertRecoveryRunAdmission } from "../recovery-observation";
import { TERMINAL_WATCH_COMMAND_PREFIX, WATCH_COMMAND_PREFIX } from "../terminal-watch-constants";
import { writeToolOutput } from "../tool-call-output";
import { MAILBOX_LIMITS as L } from "./limits";
import {
	assertAgentStartFailureIdentity,
	type PublicationTerminalCommit,
	registerRunForStorage,
	type StartedRun,
	type StartRunInput,
} from "./publication";
import {
	assertPublicationTaskIdentity,
	type LegacyCompletionAdmission,
	type LegacyCompletionRegistration,
	type LegacyPublicationProof,
	type LegacyPublicationSource,
	type LegacyRuntimeAdmission,
	type PublicationEvent,
	type PublicationIntent,
	type PublicationRun,
	PublicationStateError,
	publicationDedupeKey,
	publicationEventFromDedupeKey,
	type RunPublicationStatus,
} from "./publication-outbox";
import {
	AGENT_RESULT_JSON_MAX_BYTES,
	AGENT_RESULT_OUTPUT_CHARS,
	type AgentTerminalResult,
	type AgentTerminalResultReadOptions,
	type AwaitedTerminalConsumeOptions,
	agentSourceResultRef,
	decodeAgentTerminalSnapshot,
	decodeRunAssistantProjection,
	parseRunSourceBoundary,
} from "./publication-result";
import { assertRuntimeSourceUnchanged } from "./read-conflict";
import type { PgRuntimeTx, RuntimeQueuePort } from "./runtime-queue-port";
import { translateWriteError } from "./runtime-write";

/** Max output bytes stored in background_tasks.output (must match background-task-service). */
const MAX_OUTPUT_BYTES = 512 * 1024;

/**
 * Truncate a string so its UTF-8 byte length does not exceed maxBytes.
 * Uses TextEncoder for accurate measurement; incomplete sequences are dropped.
 */
function truncateToBytes(str: string, maxBytes: number): string {
	const encoder = new TextEncoder();
	const encoded = encoder.encode(str);
	if (encoded.byteLength <= maxBytes) return str;
	const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
	return decoder.decode(encoded.slice(0, maxBytes));
}

/** Local alias for the background_tasks select type (avoids circular import). */
type BackgroundTaskRecord = typeof backgroundTasks.$inferSelect;

/** The commit verdict, shared with the outbox's commitIntent. */
export type PgPublicationCommitResult = {
	status: "duplicate" | "committed";
	deliveryId: string | null;
	arrivalSeq: number | null;
	/** False when onlyIfActive suppressed a terminal/missing parent conclusion write. */
	toolConclusionApplied?: boolean;
};

/**
 * The producer registrations the facade collects at module scope and this engine
 * reads LIVE at call time (a reader registered after engine construction must not
 * be lost — producers register from module scope before any composite runs).
 */
export interface PgPublicationRegistrations {
	wake?: (recipientId: string) => void | Promise<void>;
	legacyReaders: Map<
		string,
		(source: LegacyPublicationSource) => LegacyRuntimeAdmission | undefined
	>;
	completionReader?: (source: LegacyPublicationSource) => LegacyCompletionAdmission | undefined;
}

/**
 * The transaction-local primitives the queue store exposes for composite
 * composition (`publicationTx` on the store), surfaced by {@link requirePublicationTx}.
 */
export interface PgPublicationTxPrimitives {
	/** The store's own handle — composites open their sections on it. */
	readonly handle: BunSQLDatabase;
	readonly persistLogicalRun: (
		tx: PgRuntimeTx,
		narratorId: string,
		options?: { resumeRunId?: string },
	) => Promise<string>;
	readonly reserveRunSlots: (
		tx: PgRuntimeTx,
		run: PublicationRun,
		options?: { started?: boolean },
	) => Promise<{ status: "reserved"; logicalRunId: string } | { status: "full" }>;
	readonly commitIntent: (
		tx: PgRuntimeTx,
		intent: PublicationIntent,
	) => Promise<PgPublicationCommitResult>;
	readonly registerLegacyRunningRunSlots: (
		tx: PgRuntimeTx,
		source: LegacyPublicationSource,
		proof: LegacyPublicationProof,
		slotOptions?: { started?: boolean },
		readers?: {
			readLegacyRuntimeAdmission?: (
				source: LegacyPublicationSource,
			) => LegacyRuntimeAdmission | undefined;
		},
	) => Promise<PublicationRun>;
	readonly registerLegacyUnknownBashFailure: (
		tx: PgRuntimeTx,
		source: LegacyPublicationSource,
	) => Promise<PublicationRun>;
	readonly registerLegacyCompletedRunSlots: (
		tx: PgRuntimeTx,
		source: LegacyPublicationSource,
		admission: Readonly<LegacyCompletionAdmission> | undefined,
	) => Promise<LegacyCompletionRegistration>;
	/** Transaction-local consumption; caller prelocks narrator rows before source persistence. */
	readonly consumeAwaitedTerminal: (
		tx: PgRuntimeTx,
		run: PublicationRun,
		options?: AwaitedTerminalConsumeOptions,
	) => Promise<void>;
	/** Post-commit evidence freeze for a completed registration; never inside a section. */
	readonly freezeLegacyCompletionEvidence: (admission: Readonly<LegacyCompletionAdmission>) => void;
}

/** The queue's optimistic-legacy-registration loss, recognized by name (no import). */
function isLegacySourceChangedError(error: unknown): boolean {
	return error instanceof Error && error.name === "LegacySourceChangedError";
}

/**
 * The publicationTx feature check: a bound queue predating the composite wiring
 * fails closed here — precisely, and never by re-implementing the primitives.
 */
export function requirePublicationTx(queue: RuntimeQueuePort): PgPublicationTxPrimitives {
	const primitives = (queue as { publicationTx?: PgPublicationTxPrimitives }).publicationTx;
	if (!primitives)
		throw new Error(
			"PostgreSQL runtime queue does not expose the publicationTx primitives: the bound " +
				"queue build predates the publication composite wiring. There is no " +
				"re-implementation fallback — upgrade the queue adapter.",
		);
	return primitives;
}

/** Mirror of narrator-refs/seq-store.ts `NARRATOR_REF_SEQ_EMPTY_TOP` (-1), kept local so this PG module never imports the SQLite seq store. */
const PG_REF_SEQ_EMPTY_TOP = -1;

/** Read-only watermark, never an allocation authority — the PG mirror of readTopRefSeq. */
async function readTopRefSeqPg(tx: PgRuntimeTx, narratorId: string): Promise<number | null> {
	const rows = await tx
		.select({ seq: refs.seq })
		.from(refs)
		.where(eq(refs.narratorId, narratorId))
		.orderBy(desc(refs.seq))
		.limit(1);
	return rows[0]?.seq ?? null;
}

/** Serialize composite migrations sharing one captured completion token. */
const completionMigrationLocks = new WeakMap<object, Promise<void>>();

export interface PgTerminalCommitInput {
	readonly run: PublicationRun;
	readonly eventKind: Exclude<PublicationEvent, "started">;
	/** The producer's result text; the agent kind snapshots it into a message/ref. */
	readonly text: string;
	readonly summary: string;
	readonly delivery?: "background" | "foreground";
	readonly startupFailure?: PublicationTerminalCommit["startupFailure"];
	readonly toolConclusion?: PublicationTerminalCommit["toolConclusion"];
}

export interface PgLegacyTaskNoticeInput {
	readonly recipientId: string;
	readonly source: LegacyPublicationSource;
	/** The captured admission from the facade registry; undefined when none exists. */
	readonly admission: Readonly<LegacyCompletionAdmission> | undefined;
	/** The entry-derived result text (result ?? resultPreview ?? outputPreview). */
	readonly resultText: string;
	/** The facade-built `[System] Background …` summary line. */
	readonly summary: string;
}

/**
 * Restart an existing agent background task: the CAS update, logical run link
 * and the task-row projection fields are committed in ONE section.
 */
export interface PgRestartAgentTaskInput {
	readonly taskId: string;
	readonly logicalRunId: string;
	readonly subagentNarratorId: string;
	readonly subagentType: string;
	readonly toolUseId?: string;
	readonly alias?: string;
	readonly title?: string;
	/** The expected current status (CAS guard: WHERE status = expectedStatus). */
	readonly expectedStatus: string;
	readonly now: string;
}

/** Bounded identity read before archive-only legacy compensation; never includes result bodies. */
export interface ArchivedOrphanBackgroundClaim {
	readonly id: string;
	readonly parentNarratorId: string | null;
	readonly type: string;
	readonly status: string;
	readonly backgroundStatus: string | null;
	readonly backgroundCompletedAt: string | null;
	readonly logicalRunId: string | null;
	readonly registrationText: string | null;
	readonly substatus: string | null;
	readonly updatedAt: string;
}

/**
 * Update a narrator's background status + publication terminal commit, atomically.
 * Used by `finalizeBackgroundCompletion` and `finalizeTakenOverBackgroundSubagentUnlocked`.
 */
export interface PgUpdateNarratorBackgroundInput {
	readonly narratorId: string;
	readonly parentNarratorId: string;
	readonly backgroundStatus: "completed" | "failed";
	readonly backgroundResult: string;
	readonly backgroundCompletedAt: string;
	readonly updatedAt: string;
	readonly isBackground?: boolean;
	/** When true, skip publication commit (caller will handle it). */
	readonly deferPublication?: boolean;
}

/**
 * Terminal transition for a background task: the CAS update + publication
 * commit in ONE section, eliminating the two-phase read-update gap.
 */
export interface PgStartTransferTaskInput {
	readonly taskRow: Omit<typeof sqliteBackgroundTasks.$inferInsert, "logicalRunId"> & {
		type: "transfer";
		transferTaskId: string;
	};
	/** The claiming runner's real generation, not a publication retry count. */
	readonly runGeneration?: number;
}

export interface PgTerminalTransitionInput {
	readonly taskId: string;
	readonly expectedRun?: PublicationRun;
	readonly setFields: Record<string, unknown>;
	readonly fullOutput: string;
	readonly summary: string;
	readonly eventKind: Exclude<PublicationEvent, "started">;
	readonly deferPublication?: boolean;
	/** Publish without wake authority (see `PublicationIntent.passive`). */
	readonly passive?: boolean;
	/** Observation-only CAS: release its own reservation without publishing or consuming the target. */
	readonly silentObservation?: boolean;
	/** Transfer callbacks must not settle a newer generation after resume. */
	readonly expectedTransfer?: { id: string; generation: number };
}

/**
 * Cleanup result: the minimal fields needed for caller-side runtime cleanup and
 * broadcast. Full task rows are never returned from the composite to avoid
 * unbounded memory; the caller-side SQLite `cleanupRuntime` needs only the id.
 */
export interface PgCleanupTaskResult {
	readonly id: string;
	readonly parentNarratorId: string;
	readonly type: string;
}

/**
 * Cleanup input: all filter parameters are caller-owned.
 */
export interface PgCleanupInput {
	readonly cutoff: string;
	readonly limit: number;
	readonly excludedStatuses: readonly string[];
	readonly excludedNarratorStatuses: readonly string[];
	readonly subagentPath: string;
}

/**
 * Input for the cancelTask composite: the caller captures in-memory state
 * (output buffer, timestamps) BEFORE entering the composite, so the composite
 * is a pure DB operation with no in-memory reads.
 */
export interface PgCancelTaskInput {
	readonly taskId: string;
	readonly expectedRun?: PublicationRun;
	readonly capturedOutput: string | null;
	readonly capturedOutputBytes: number;
	readonly capturedTruncated: boolean;
	readonly now: string;
}

/**
 * Result of the cancelTask composite. Null when the CAS rejects
 * (task is not cancellable or does not exist).
 */
export interface PgCancelTaskResult {
	readonly id: string;
	readonly type: string;
	readonly status: string;
	readonly parentNarratorId: string;
	readonly toolUseId: string | null;
	readonly alias: string | null;
	readonly title: string | null;
	readonly logicalRunId: string | null;
	readonly output: string | null;
}

/**
 * Input for the markTakenOver composite: CAS status → "cancelled" for takeover
 * (no publication events — takeover is not a user-requested cancellation).
 */
export interface PgTakeoverInput {
	readonly taskId: string;
	readonly now: string;
}

/**
 * Cancel the narrator projection paired with an agent background task. The PG
 * composite also moves the narrator to idle/interrupted so the background-task
 * service never falls through to the SQLite-only narrator persistence facade.
 */
export interface PgCancelAgentNarratorInput {
	readonly narratorId: string;
	readonly now: string;
	readonly expectedLogicalRunId?: string | null;
}

/**
 * Input for the finalizeTakeover composite: CAS status from "cancelled" →
 * terminal (completed/failed) with output, plus optional publication intent.
 */
export interface PgFinalizeTakeoverInput {
	readonly taskId: string;
	readonly hasError: boolean;
	readonly output: string;
	readonly now: string;
}

/** A single row returned by readRunningStaleTasks (bounded page). */
export interface PgStaleTaskRow {
	readonly id: string;
	readonly type: string;
	readonly backgroundKind?: string;
	readonly parentNarratorId: string;
	readonly subagentNarratorId: string | null;
	readonly logicalRunId: string | null;
	readonly toolCallId: string | null;
	readonly executionAttempt: number | null;
	readonly command?: string | null;
}

export interface PgRecoverStaleTaskInput {
	readonly taskId: string;
	readonly text: string;
	readonly eventKind: "failed" | "cancelled" | "completed";
	readonly now: string;
	/**
	 * The row as the restart scan saw it. When present, the terminal CAS also
	 * requires every identity column to be unchanged, so a row that was re-run,
	 * re-owned or re-bound after the scan is left alone instead of receiving a
	 * synthetic restart terminal (the SQLite path's `assertRestartTask`).
	 */
	readonly expected?: PgStaleTaskRow;
	/** A changed or newly created session is not the projection that was scanned. */
	readonly expectedAgent?: {
		readonly id: string;
		readonly status: string;
		readonly logicalRunId: string | null;
		readonly substatus: string | null;
		readonly backgroundStatus: string | null;
		readonly backgroundCompletedAt: string | null;
		readonly lastMessageAt: string | null;
	} | null;
}

const ALL_OUTBOX_EVENTS = [
	"started",
	"completed",
	"failed",
	"timed_out",
	"cancelled",
	"terminal",
] as const;
/**
 * Outbox rows of one run and event, through `idx_runtime_outbox_event` — the same rows a
 * `dedupe_key` lookup finds (every write keeps dedupe_key = publicationDedupeKey of the row's
 * five columns), but `dedupe_key` has no index and the outbox is never pruned.
 */
function outboxEventWhere(
	run: PublicationRun,
	eventKinds: ReadonlyArray<PublicationEvent | "terminal">,
) {
	return and(
		eq(outbox.producerKind, run.producerKind),
		eq(outbox.taskId, run.taskId),
		eq(outbox.logicalRunId, run.logicalRunId),
		eq(outbox.recipientId, run.recipientId),
		eventKinds.length === 1
			? eq(outbox.eventKind, eventKinds[0])
			: inArray(outbox.eventKind, [...eventKinds]),
	);
}

/**
 * A run can publish a terminal only while its reserved slot still exists. A resumed run that
 * ended without delivering releases that reservation, so nothing can commit its terminal
 * afterwards: the caller must settle the row alone instead of throwing inside the transaction,
 * which would roll the settlement back and pin the row at `running`.
 */
async function hasReservedSlotFor(
	tx: PgRuntimeTx,
	run: PublicationRun,
	eventKind: string,
): Promise<boolean> {
	const [slot] = await tx
		.select({ id: outbox.id })
		.from(outbox)
		.where(
			and(
				eq(outbox.producerKind, run.producerKind),
				eq(outbox.taskId, run.taskId),
				eq(outbox.logicalRunId, run.logicalRunId),
				eq(outbox.recipientId, run.recipientId),
				// A generic terminal slot, or one minted for exactly this outcome (an unbound legacy
				// Bash failure is registered as `failed`).
				inArray(outbox.eventKind, ["terminal", eventKind]),
				eq(outbox.state, "reserved"),
			),
		)
		.limit(1);
	return !!slot;
}

/** Identity columns the restart CAS compares against the scanned row. */
function staleTaskIdentityMatches(expected: PgStaleTaskRow) {
	const same = <T>(column: Parameters<typeof eq>[0], value: T | null | undefined) =>
		value === null || value === undefined ? isNull(column) : eq(column, value);
	return and(
		eq(backgroundTasks.type, expected.type as BackgroundTaskRecord["type"]),
		eq(backgroundTasks.parentNarratorId, expected.parentNarratorId),
		same(backgroundTasks.subagentNarratorId, expected.subagentNarratorId),
		same(backgroundTasks.logicalRunId, expected.logicalRunId),
		same(backgroundTasks.toolCallId, expected.toolCallId),
		same(backgroundTasks.executionAttempt, expected.executionAttempt),
		expected.backgroundKind === undefined
			? undefined
			: eq(
					backgroundTasks.backgroundKind,
					expected.backgroundKind as BackgroundTaskRecord["backgroundKind"],
				),
		expected.command === undefined ? undefined : same(backgroundTasks.command, expected.command),
	);
}

export interface PgPauseStaleTransferInput {
	readonly taskId: string;
	readonly now: string;
	readonly notice: string;
}

/**
 * Build the PostgreSQL publication composites over the bound queue store.
 *
 * `db` is the queue store's own handle (the composite's `withPgRetry` sections
 * open on it — a parameter, so the transaction-atomicity gate recognizes the
 * PostgreSQL receiver) and MUST be `requirePublicationTx(queue).handle`; the
 * identity check fails closed on a mismatched pair. `summarize`/`snapshotBytes`
 * are the facade's text bounders, injected so this module never imports the
 * SQLite publication module.
 */
export function createPostgresRuntimePublication(
	db: BunSQLDatabase,
	queue: RuntimeQueuePort,
	registrations: PgPublicationRegistrations,
	options: { summarize: (text: string) => string; snapshotBytes: number },
) {
	const primitives = requirePublicationTx(queue);
	if (primitives.handle !== db)
		throw new Error("Publication composite handle must be the queue store's own handle");
	const summarize = options.summarize;
	const snapshotBytes = options.snapshotBytes;

	/**
	 * The boundary every composite crosses: whole-section retry, THEN conflict
	 * translation (same order as the queue's own runSection). The bounded
	 * LegacySourceChangedError replay mirrors `runLegacySection`: the guard losing
	 * an optimistic race is not a SQLSTATE, so the retry lives here, at the whole
	 * composite, and only composites that register legacy sources enable it.
	 */
	async function runComposite<T>(
		label: string,
		section: (tx: PgRuntimeTx) => Promise<T>,
		compositeOptions: { legacyReplay?: boolean } = {},
	): Promise<T> {
		for (let attempt = 0; ; attempt++) {
			try {
				return await withPgRetry(() => db.transaction((tx) => section(tx)), { label });
			} catch (error) {
				if (compositeOptions.legacyReplay && attempt < 2 && isLegacySourceChangedError(error))
					continue;
				throw translateWriteError(error, label);
			}
		}
	}

	const capacityError = () =>
		new ValidationError(
			"Task publication capacity is full; finish existing tasks before starting more.",
		);

	/**
	 * The per-run result snapshot (SQLite `persistResult`), PG form. Bash keeps its
	 * pointer-only shape (its durable task row holds the output); agent snapshots the
	 * bounded preview into a `disp` message + ref through the refs domain's named
	 * helper, in the caller's transaction.
	 *
	 * Idempotent under caller-driven replay: the snapshot's message id is
	 * deterministic per run, so the post-lock pre-check skips the insert when a
	 * previous composite already committed it, exactly mirroring the SQLite
	 * `onConflictDoNothing` + conditional-ref shape.
	 *
	 * `needsSeqFloorMark` is true only when THIS section raised the narrator seq
	 * floor via `persistPgMessageWithRef`. Early-returns (bash pointer, replay of an
	 * already-committed snapshot) must not mark the process as healed — that would
	 * skip repair on a lagging `next_seq` and hand out colliding seqs later.
	 */
	async function persistResultSection(
		tx: PgRuntimeTx,
		run: PublicationRun,
		text: string,
		eventKind?: Exclude<PublicationEvent, "started">,
	): Promise<{ resultRef: string; needsSeqFloorMark: boolean }> {
		// Bash has one durable task per actual attempt; its output is already normalized
		// to the existing 512 KiB budget. Never copy raw stdout into a message row.
		if (run.producerKind === "bash") {
			return {
				resultRef: `background_task:${run.taskId}:${run.logicalRunId}`,
				needsSeqFloorMark: false,
			};
		}
		const messageId = `publication-result:${run.logicalRunId}`;
		const narratorId = run.producerKind === "agent" ? run.taskId : run.recipientId;
		// Lock before the existence pre-check: a concurrent same-run composite commits
		// while we hold the lock, and the re-read then sees its committed snapshot.
		await lockPgNarratorRefs(tx, [narratorId]);
		const existing = await tx
			.select({ id: messages.id })
			.from(messages)
			.where(eq(messages.id, messageId))
			.limit(1);
		if (existing[0]) {
			return { resultRef: `message-original:${messageId}`, needsSeqFloorMark: false };
		}
		const source = await tx
			.select({ resultRef: outbox.resultRef })
			.from(outbox)
			.where(outboxEventWhere(run, ["terminal"]))
			.limit(1);
		const consumed = await tx
			.select({ sourceResultRef: consumptions.sourceResultRef })
			.from(consumptions)
			.where(
				and(
					eq(consumptions.producerKind, run.producerKind),
					eq(consumptions.taskId, run.taskId),
					eq(consumptions.logicalRunId, run.logicalRunId),
					eq(consumptions.recipientId, run.recipientId),
				),
			)
			.limit(1);
		const capturedSourceRef = agentSourceResultRef(consumed[0]?.sourceResultRef);
		const boundary = parseRunSourceBoundary(source[0]?.resultRef);
		const assistant =
			!capturedSourceRef && boundary !== null
				? (
						await tx
							.select({ id: messages.id, role: messages.role, narratorId: messages.narratorId })
							.from(refs)
							.innerJoin(messages, eq(messages.id, refs.messageId))
							.where(and(eq(refs.narratorId, run.taskId), gt(refs.seq, boundary)))
							.orderBy(desc(refs.seq))
							.limit(L.pageSize)
					).find((row) => row.role === "assistant" && row.narratorId === run.taskId)
				: undefined;
		// Capture only the already-supported idle display projection. The complete result
		// remains in its existing source; later semantic edits must not change this receipt.
		const originalBytes = Buffer.byteLength(text);
		const preview = text.slice(0, 12_001);
		const storedText = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
			Buffer.from(preview).subarray(0, snapshotBytes),
			{
				stream: true,
			},
		);
		const truncated = originalBytes > Buffer.byteLength(storedText);
		const message: RefMessageInput = {
			id: messageId,
			narratorId,
			role: "disp",
			origin: "system",
			contentText: storedText,
			contentJson: [
				{
					type: "text",
					text: storedText,
					publicationResult: {
						...(eventKind ? { eventKind } : {}),
						logicalRunId: run.logicalRunId,
						truncated,
						originalBytes,
						sourceResultRef:
							capturedSourceRef ??
							(assistant
								? `message:${assistant.id}`
								: `background_task:${run.taskId}:${run.logicalRunId}`),
					},
				},
			],
			createdAt: new Date().toISOString(),
		};
		const persisted: PgPersistedMessageRef = await persistPgMessageWithRef(tx, message);
		if (!persisted.messageId) throw new Error("Result snapshot persisted without a message id");
		return {
			resultRef: `message-original:${messageId}`,
			needsSeqFloorMark: persisted.needsSeqFloorMark === true,
		};
	}

	async function readAssistantSource(
		run: PublicationRun,
		messageId: string,
	): Promise<AgentTerminalResult | null> {
		const projection = await db
			.select({
				plain: sql<
					string | null
				>`CASE WHEN ${messages.originalContentJson} IS NULL THEN substring(${messages.contentText} from 1 for ${AGENT_RESULT_OUTPUT_CHARS + 1}) ELSE NULL END`,
				json: sql<
					string | null
				>`CASE WHEN octet_length(COALESCE(${messages.originalContentJson}, ${messages.contentJson})) <= ${AGENT_RESULT_JSON_MAX_BYTES} THEN COALESCE(${messages.originalContentJson}, ${messages.contentJson}) ELSE NULL END`,
			})
			.from(messages)
			.where(
				and(
					eq(messages.id, messageId),
					eq(messages.narratorId, run.taskId),
					eq(messages.role, "assistant"),
				),
			)
			.limit(1);
		const result = projection[0]
			? decodeRunAssistantProjection(projection[0].plain, projection[0].json)
			: null;
		const sourceResultRef = agentSourceResultRef(`message:${messageId}`);
		return result ? { ...result, ...(sourceResultRef ? { sourceResultRef } : {}) } : null;
	}
	function runIdentity(run: PublicationRun) {
		return and(
			eq(outbox.producerKind, run.producerKind),
			eq(outbox.taskId, run.taskId),
			eq(outbox.logicalRunId, run.logicalRunId),
			eq(outbox.recipientId, run.recipientId),
		);
	}
	function reservedTerminalSlot(run: PublicationRun) {
		return and(runIdentity(run), eq(outbox.eventKind, "terminal"), eq(outbox.state, "reserved"));
	}
	/** Same three-state authority as the SQLite outbox; recovery never infers it from result reads. */
	async function readRunPublicationState(
		run: PublicationRun,
		reader: Pick<PgRuntimeTx, "select"> = db,
	): Promise<RunPublicationStatus> {
		const reserved = await reader
			.select({ id: outbox.id })
			.from(outbox)
			.where(reservedTerminalSlot(run))
			.limit(1);
		if (reserved[0]) return { state: "reserved" };
		const committed = await reader
			.select({ eventKind: outbox.eventKind })
			.from(outbox)
			.where(
				and(
					runIdentity(run),
					ne(outbox.eventKind, "started"),
					ne(outbox.eventKind, "terminal"),
					ne(outbox.state, "reserved"),
				),
			)
			.limit(1);
		if (committed[0])
			return {
				state: "settled",
				eventKind: committed[0].eventKind as Exclude<PublicationEvent, "started">,
			};
		const keys = (["completed", "failed", "timed_out", "cancelled"] as const).map((event) =>
			publicationDedupeKey(run, event),
		);
		const delivered = await reader
			.select({ dedupeKey: mailbox.dedupeKey })
			.from(mailbox)
			.where(and(eq(mailbox.narratorId, run.recipientId), inArray(mailbox.dedupeKey, keys)))
			.limit(1);
		if (delivered[0]) {
			const eventKind = publicationEventFromDedupeKey(delivered[0].dedupeKey);
			return { state: "settled", ...(eventKind ? { eventKind } : {}) };
		}
		const consumed = await reader
			.select({ taskId: consumptions.taskId })
			.from(consumptions)
			.where(
				and(
					eq(consumptions.producerKind, run.producerKind),
					eq(consumptions.taskId, run.taskId),
					eq(consumptions.logicalRunId, run.logicalRunId),
					eq(consumptions.recipientId, run.recipientId),
				),
			)
			.limit(1);
		return consumed[0] ? { state: "settled" } : { state: "none" };
	}
	async function readAgentTerminalResult(
		run: PublicationRun,
		readOptions: AgentTerminalResultReadOptions = {},
	): Promise<AgentTerminalResult | null> {
		if (run.producerKind !== "agent") return null;
		const keys = (["completed", "failed", "timed_out", "cancelled"] as const).map((event) =>
			publicationDedupeKey(run, event),
		);
		const intents = await db
			.select({ eventKind: outbox.eventKind, state: outbox.state, resultRef: outbox.resultRef })
			.from(outbox)
			.where(
				and(
					eq(outbox.producerKind, "agent"),
					eq(outbox.taskId, run.taskId),
					eq(outbox.logicalRunId, run.logicalRunId),
					eq(outbox.recipientId, run.recipientId),
					ne(outbox.eventKind, "started"),
				),
			)
			.limit(1);
		const intent = intents[0];
		const deliveries = await db
			.select({ id: mailbox.id })
			.from(mailbox)
			.where(
				and(
					eq(mailbox.narratorId, run.recipientId),
					eq(mailbox.kind, "task_notice"),
					eq(mailbox.noticeKind, "agent"),
					inArray(mailbox.dedupeKey, keys),
				),
			)
			.limit(1);
		const consumed = await db
			.select({ taskId: consumptions.taskId, sourceResultRef: consumptions.sourceResultRef })
			.from(consumptions)
			.where(
				and(
					eq(consumptions.producerKind, "agent"),
					eq(consumptions.taskId, run.taskId),
					eq(consumptions.logicalRunId, run.logicalRunId),
					eq(consumptions.recipientId, run.recipientId),
				),
			)
			.limit(1);
		const terminalIntent =
			!!intent && intent.state !== "reserved" && intent.eventKind !== "terminal";
		if (terminalIntent || deliveries[0] || consumed[0]) {
			const receipt = await db
				.select({
					json: sql<
						string | null
					>`CASE WHEN octet_length(COALESCE(${messages.originalContentJson}, ${messages.contentJson})) <= ${AGENT_RESULT_JSON_MAX_BYTES} THEN COALESCE(${messages.originalContentJson}, ${messages.contentJson}) ELSE NULL END`,
				})
				.from(messages)
				.where(
					and(
						eq(messages.id, `publication-result:${run.logicalRunId}`),
						eq(messages.narratorId, run.taskId),
						eq(messages.role, "disp"),
					),
				)
				.limit(1);
			const result = decodeAgentTerminalSnapshot(
				receipt[0]?.json ?? null,
				run.logicalRunId,
				readOptions.includeEventKind,
			);
			if (result)
				return readOptions.includeEventKind && terminalIntent
					? {
							...result,
							eventKind: intent.eventKind as NonNullable<AgentTerminalResult["eventKind"]>,
						}
					: result;
			const exactSource = agentSourceResultRef(consumed[0]?.sourceResultRef);
			return exactSource ? readAssistantSource(run, exactSource.slice(8)) : null;
		}
		if (
			readOptions.settledRunId !== run.logicalRunId ||
			intent?.state !== "reserved" ||
			intent.eventKind !== "terminal" ||
			!intent.resultRef?.startsWith("source_after:")
		)
			return null;
		const boundary = parseRunSourceBoundary(intent.resultRef);
		if (boundary === null) return null;
		const settledActor = async () => {
			const rows = await db
				.select({
					logicalRunId: narrators.logicalRunId,
					status: narrators.status,
					parentNarratorId: narrators.parentNarratorId,
				})
				.from(narrators)
				.where(eq(narrators.id, run.taskId))
				.limit(1);
			const actor = rows[0];
			return (
				actor?.logicalRunId === run.logicalRunId &&
				actor.status === "idle" &&
				actor.parentNarratorId === run.recipientId
			);
		};
		if (!(await settledActor())) return null;
		const candidates = await db
			.select({ id: messages.id, role: messages.role, narratorId: messages.narratorId })
			.from(refs)
			.innerJoin(messages, eq(messages.id, refs.messageId))
			.where(and(eq(refs.narratorId, run.taskId), gt(refs.seq, boundary)))
			.orderBy(desc(refs.seq))
			.limit(L.pageSize);
		const assistant = candidates.find(
			(row) => row.role === "assistant" && row.narratorId === run.taskId,
		);
		if (!assistant) return null;
		const result = await readAssistantSource(run, assistant.id);
		return (await settledActor()) ? result : null;
	}

	return {
		readAgentTerminalResult,
		readRunPublicationState,
		/**
		 * Run registration: logical run and relationship facts, plus (for a run with a
		 * destination) slot reservation, the `source_after` result boundary and the
		 * task-row projection, in ONE section, exactly like the SQLite producer. The
		 * (tool_call_id, execution_attempt) unique index guards against a second
		 * process for the same actual attempt.
		 */
		async startRun(input: StartRunInput): Promise<StartedRun> {
			if (input.taskRow && !input.binding.deliverTo)
				throw new ValidationError("Background task registration requires a delivery destination");
			return runComposite("publication.startRun", async (tx) => {
				if (input.expectedTask || input.subagentRecovery || input.parentRecoveryTurn) {
					await tx
						.select({ id: narrators.id })
						.from(narrators)
						.where(eq(narrators.id, input.narratorId))
						.for("update");
				}
				if (input.expectedTask) {
					const [current] = await tx
						.select({
							id: backgroundTasks.id,
							type: backgroundTasks.type,
							status: backgroundTasks.status,
							parentNarratorId: backgroundTasks.parentNarratorId,
							subagentNarratorId: backgroundTasks.subagentNarratorId,
							logicalRunId: backgroundTasks.logicalRunId,
						})
						.from(backgroundTasks)
						.where(eq(backgroundTasks.id, input.expectedTask.id))
						.for("update");
					assertRecoveryFields(input.expectedTask.row, current);
				}
				if (input.subagentRecovery) {
					const [current] = await tx
						.select({
							id: narrators.id,
							status: narrators.status,
							substatus: narrators.substatus,
							logicalRunId: narrators.logicalRunId,
							runtimeRegistrationJson: narrators.runtimeRegistrationJson,
							policySourceNarratorId: narrators.policySourceNarratorId,
							createdAt: narrators.createdAt,
							backgroundStatus: narrators.backgroundStatus,
							backgroundCompletedAt: narrators.backgroundCompletedAt,
							isBackground: narrators.isBackground,
							title: narrators.title,
							subagentType: narrators.subagentType,
							traits: narrators.traits,
						})
						.from(narrators)
						.where(eq(narrators.id, input.narratorId))
						.for("update");
					assertRecoveryFields(input.subagentRecovery, current);
				}
				if (input.parentRecoveryTurn) {
					const [current] = await tx
						.select({ id: narrators.id, turnStartedAt: narrators.turnStartedAt })
						.from(narrators)
						.where(eq(narrators.id, input.parentRecoveryTurn.id))
						.for("update");
					assertRecoveryFields(input.parentRecoveryTurn, current);
				}
				if (input.recoveryObservation) {
					const [current] = await tx
						.select({
							id: narrators.id,
							logicalRunId: narrators.logicalRunId,
							runtimeRegistrationJson: narrators.runtimeRegistrationJson,
							status: narrators.status,
							substatus: narrators.substatus,
						})
						.from(narrators)
						.where(eq(narrators.id, input.narratorId))
						.for("update");
					assertRecoveryRunAdmission(input.recoveryObservation, current);
				}
				if (input.expectedSource) {
					const [source] = await tx
						.select({
							runtimeRegistrationJson: narrators.runtimeRegistrationJson,
							ownerUserId: narrators.ownerUserId,
							policySourceNarratorId: narrators.policySourceNarratorId,
						})
						.from(narrators)
						.where(eq(narrators.id, input.narratorId))
						.for("update");
					assertRuntimeSourceUnchanged(input.expectedSource, source);
				}
				const recipientId = input.binding.deliverTo?.narratorId;
				let resumeRunId = input.resumeRunId;
				if ((input.taskRow || input.adoptRegisteredRun) && recipientId) {
					// Actor first: serialize with explicit run starts before adopting its identity.
					// Do not use getAgentRun here: a missing id is a new start, not legacy admission.
					await tx.execute(sql`SET LOCAL lock_timeout = '2000ms'`);
					const actor = await tx
						.select({
							logicalRunId: narrators.logicalRunId,
							runtimeRegistrationJson: narrators.runtimeRegistrationJson,
						})
						.from(narrators)
						.where(eq(narrators.id, input.narratorId))
						.for("update");
					const currentRunId = actor[0]?.logicalRunId;
					const registered = readRuntimeRegistrationColumn(actor[0]?.runtimeRegistrationJson)?.run;
					const current = registered?.deliverTo;
					const expected = input.binding.deliverTo;
					if (
						currentRunId &&
						registered?.logicalRunId === currentRunId &&
						current &&
						(current.narratorId !== expected?.narratorId ||
							current.toolUseId !== expected?.toolUseId ||
							current.toolCallId !== expected?.toolCallId ||
							current.attempt !== expected?.attempt) &&
						(resumeRunId === currentRunId ||
							(
								await readRunPublicationState(
									{
										producerKind: "agent",
										taskId: input.narratorId,
										logicalRunId: currentRunId,
										recipientId: current.narratorId,
									},
									tx,
								)
							).state !== "settled")
					)
						throw new ValidationError("Stale task publication destination");
					if (currentRunId && resumeRunId === undefined) {
						// Same recipient-first protocol as consume/reserve/commit before examining
						// the reservation: Await cannot revoke it between adoption and reserve.
						await tx
							.select({ id: narrators.id })
							.from(narrators)
							.where(eq(narrators.id, recipientId))
							.for("update");
						const reservation = await tx
							.select({ id: outbox.id })
							.from(outbox)
							.where(
								reservedTerminalSlot({
									producerKind: "agent",
									taskId: input.narratorId,
									logicalRunId: currentRunId,
									recipientId,
								}),
							)
							.limit(1);
						const consumed = await tx
							.select({ taskId: consumptions.taskId })
							.from(consumptions)
							.where(
								and(
									eq(consumptions.producerKind, "agent"),
									eq(consumptions.taskId, input.narratorId),
									eq(consumptions.logicalRunId, currentRunId),
									eq(consumptions.recipientId, recipientId),
								),
							)
							.limit(1);
						if (reservation[0] && !consumed[0]) resumeRunId = currentRunId;
					}
				}
				const logicalRunId = await primitives.persistLogicalRun(tx, input.narratorId, {
					...(resumeRunId === undefined ? {} : { resumeRunId }),
				});
				const publication: PublicationRun | undefined = recipientId
					? { producerKind: "agent", taskId: input.narratorId, logicalRunId, recipientId }
					: undefined;
				if (publication) {
					const [liveTask] = await tx
						.select({
							id: backgroundTasks.id,
							type: backgroundTasks.type,
							parentNarratorId: backgroundTasks.parentNarratorId,
							subagentNarratorId: backgroundTasks.subagentNarratorId,
							status: backgroundTasks.status,
						})
						.from(backgroundTasks)
						.where(
							and(eq(backgroundTasks.id, input.narratorId), eq(backgroundTasks.status, "running")),
						)
						.limit(1);
					for (const task of [input.taskRow, liveTask]) {
						if (
							task &&
							(task.id !== publication.taskId ||
								task.type !== publication.producerKind ||
								task.parentNarratorId !== publication.recipientId ||
								(task.subagentNarratorId != null && task.subagentNarratorId !== input.narratorId))
						)
							throw new PublicationStateError("identity_mismatch", "start", publication, {
								producerKind: task.type,
								taskId: task.id,
								recipientId: task.parentNarratorId,
								state: task.status,
							});
					}
					const reservation = await primitives.reserveRunSlots(tx, publication, {
						started: input.started,
					});
					if (reservation.status === "full") throw capacityError();
				}
				const topSeq = (await readTopRefSeqPg(tx, input.narratorId)) ?? PG_REF_SEQ_EMPTY_TOP;
				// The run's relationships commit with its id (same rule as SQLite).
				const [source] = await tx
					.select({
						runtimeRegistrationJson: narrators.runtimeRegistrationJson,
						traits: narrators.traits,
					})
					.from(narrators)
					.where(eq(narrators.id, input.narratorId))
					.limit(1);
				const registration = registerRunForStorage(
					source?.runtimeRegistrationJson,
					logicalRunId,
					input.binding,
					topSeq + 1,
				);
				await tx
					.update(narrators)
					.set({
						runtimeRegistrationJson: registration,
						...(input.taskRow
							? {
									isBackground: true,
									backgroundStatus: "running" as const,
									backgroundResult: null,
									backgroundCompletedAt: null,
									traits: [...new Set([...parseTraits(source?.traits), "background"])],
									updatedAt: new Date().toISOString(),
								}
							: {}),
					})
					.where(eq(narrators.id, input.narratorId));
				if (publication && !resumeRunId) {
					// A stable ref boundary, not millisecond timestamps: two runs may start in
					// the same ms. An empty narrator's watermark is the EMPTY_TOP sentinel
					// (= base 0 minus one), NOT 0 — the first ref of an empty narrator claims
					// seq 0, and `source_after:0` would exclude it from the run's result.
					await tx
						.update(outbox)
						.set({
							resultRef: `source_after:${topSeq}`,
						})
						.where(and(outboxEventWhere(publication, ["terminal"]), eq(outbox.state, "reserved")));
				}
				if (publication && input.taskRow) {
					if (input.expectedTask?.row) {
						await tx
							.update(backgroundTasks)
							.set({ ...input.taskRow, logicalRunId })
							.where(eq(backgroundTasks.id, input.taskRow.id));
					} else {
						const inserted = await tx
							.insert(backgroundTasks)
							.values({ ...input.taskRow, logicalRunId })
							.onConflictDoNothing({
								target: [backgroundTasks.toolCallId, backgroundTasks.executionAttempt],
							})
							.returning({ id: backgroundTasks.id });
						if (!inserted[0])
							throw new ValidationError(
								"Background agent task already exists for this execution attempt",
							);
					}
				}
				// Never bind an independent run to a historical task projection.
				if (publication)
					await tx
						.update(backgroundTasks)
						.set({ logicalRunId })
						.where(
							and(eq(backgroundTasks.id, input.narratorId), eq(backgroundTasks.status, "running")),
						);
				return {
					binding: registration.run,
					...(publication ? { publication } : {}),
					...(input.subagentRecovery
						? {
								recoveryObservation: {
									id: input.narratorId,
									logicalRunId,
									runtimeRegistrationJson: registration,
									status: input.subagentRecovery.status,
									substatus: input.subagentRecovery.substatus,
								},
							}
						: {}),
				};
			});
		},

		/**
		 * Read the registered agent run; an unregistered pre-protocol source takes the
		 * legacy running admission as its OWN section (the same split the SQLite
		 * `getAgentRun` has when called without a transaction).
		 */
		async getAgentRun(narratorId: string, recipientId: string): Promise<PublicationRun> {
			const rows = await db
				.select({ logicalRunId: narrators.logicalRunId })
				.from(narrators)
				.where(eq(narrators.id, narratorId))
				.limit(1);
			const row = rows[0];
			if (!row) throw new ValidationError("Agent has no registered publication source");
			if (row.logicalRunId)
				return {
					producerKind: "agent",
					taskId: narratorId,
					recipientId,
					logicalRunId: row.logicalRunId,
				};
			return runComposite(
				"publication.getAgentRun.legacyRegister",
				(tx) =>
					primitives.registerLegacyRunningRunSlots(
						tx,
						{ producerKind: "agent", taskId: narratorId, recipientId },
						{ kind: "runtime" },
						{},
						{
							readLegacyRuntimeAdmission: (source) =>
								registrations.legacyReaders.get(source.producerKind)?.(source),
						},
					),
				{ legacyReplay: true },
			);
		},

		/**
		 * Bash start admission: new run identity + slot reservation in ONE section.
		 * When the caller supplies the durable task row, it is inserted in the SAME
		 * section with the composite-assigned `logicalRunId` — the same atomicity the
		 * SQLite producer has (reserve + task row in one transaction). The
		 * (tool_call_id, execution_attempt) unique index is the fail-closed authority
		 * against a second process for the same actual attempt.
		 */
		async startBashRun(input: {
			taskId: string;
			recipientId: string;
			started?: boolean;
			/** The durable task row sans logical_run_id; inserted in the same section. */
			taskRow?: Omit<typeof backgroundTasks.$inferInsert, "logicalRunId">;
		}): Promise<PublicationRun> {
			return runComposite("publication.startBashRun", async (tx) => {
				const run: PublicationRun = {
					producerKind: "bash",
					taskId: input.taskId,
					recipientId: input.recipientId,
					logicalRunId: generateId(),
				};
				const reservation = await primitives.reserveRunSlots(tx, run, {
					started: input.started,
				});
				if (reservation.status === "full") throw capacityError();
				if (input.taskRow) {
					const inserted = await tx
						.insert(backgroundTasks)
						.values({ ...input.taskRow, logicalRunId: run.logicalRunId })
						.onConflictDoNothing({
							target: [backgroundTasks.toolCallId, backgroundTasks.executionAttempt],
						})
						.returning({ id: backgroundTasks.id });
					// Returning an existing task would still let the caller spawn a second
					// process. The unique actual-attempt constraint must instead fail closed.
					if (!inserted[0])
						throw new ValidationError(
							"Background Bash task already exists for this execution attempt",
						);
				}
				return run;
			});
		},

		/** Claim/resume the existing transfer projection and reserve its result atomically. */
		async startTransferTask(
			input: PgStartTransferTaskInput,
		): Promise<BackgroundTaskRecord | undefined> {
			return runComposite("publication.startTransferTask", async (tx) => {
				const [owner] = await tx
					.select({
						id: deviceTransferTasks.id,
						parentNarratorId: deviceTransferTasks.parentNarratorId,
						status: deviceTransferTasks.status,
						generation: deviceTransferTasks.runGeneration,
					})
					.from(deviceTransferTasks)
					.where(eq(deviceTransferTasks.id, input.taskRow.transferTaskId))
					.limit(1)
					.for("update");
				if (!owner || owner.parentNarratorId !== input.taskRow.parentNarratorId) return undefined;
				const [existing] = await tx
					.select()
					.from(backgroundTasks)
					.where(
						and(
							eq(backgroundTasks.transferTaskId, owner.id),
							eq(backgroundTasks.parentNarratorId, owner.parentNarratorId),
						),
					)
					.limit(1)
					.for("update");
				if (
					owner.status !== "running" ||
					(input.runGeneration !== undefined && input.runGeneration !== owner.generation)
				)
					return existing;
				const generationRunId = `transfer:${owner.id}:${owner.generation}`;
				const alias = existing?.alias ?? input.taskRow.alias ?? null;
				if (existing?.status === "running" && existing.logicalRunId) {
					if (alias !== existing.alias) {
						const [updated] = await tx
							.update(backgroundTasks)
							.set({ alias })
							.where(eq(backgroundTasks.id, existing.id))
							.returning();
						return updated;
					}
					return existing;
				}
				// A repeated claim for an already settled generation cannot resurrect it.
				if (existing && existing.status !== "paused" && existing.logicalRunId === generationRunId)
					return existing;
				const run: PublicationRun = {
					producerKind: "bash",
					taskId: existing?.id ?? input.taskRow.id,
					recipientId: owner.parentNarratorId,
					logicalRunId:
						existing?.status === "paused" && existing.logicalRunId
							? existing.logicalRunId
							: generationRunId,
				};
				const reservation = await primitives.reserveRunSlots(tx, run);
				if (reservation.status === "full") throw capacityError();
				if (existing) {
					const [updated] = await tx
						.update(backgroundTasks)
						.set({
							status: "running",
							logicalRunId: run.logicalRunId,
							alias,
							output: null,
							outputBytes: 0,
							outputTruncated: false,
							exitCode: null,
							completedAt: null,
							notified: false,
							updatedAt: input.taskRow.updatedAt,
						})
						.where(eq(backgroundTasks.id, existing.id))
						.returning();
					return updated;
				}
				const [created] = await tx
					.insert(backgroundTasks)
					.values({ ...input.taskRow, logicalRunId: run.logicalRunId })
					.returning();
				return created;
			});
		},

		/** The result snapshot as its own section (the composite terminals embed it). */
		async persistResult(run: PublicationRun, text: string): Promise<string> {
			if (run.producerKind === "bash") return `background_task:${run.taskId}:${run.logicalRunId}`;
			const narratorId = run.producerKind === "agent" ? run.taskId : run.recipientId;
			const section = await runComposite("publication.persistResult", (tx) =>
				persistResultSection(tx, run, text),
			);
			// Commit-then-mark only when this composite actually raised the floor.
			if (section.needsSeqFloorMark) markPgNarratorSeqFloorHealed(narratorId);
			return section.resultRef;
		},

		/** A single intent commit (started events and caller-supplied resultRefs). */
		async commit(intent: PublicationIntent): Promise<PgPublicationCommitResult> {
			return runComposite("publication.commit", (tx) =>
				primitives.commitIntent(tx, { ...intent, summary: summarize(intent.summary) }),
			);
		},

		/** Agent terminal: result snapshot + terminal intent, atomically. */
		async commitAgentTerminal(input: PgTerminalCommitInput): Promise<PgPublicationCommitResult> {
			if (input.run.producerKind !== "agent")
				throw new Error("Agent terminal commit requires an agent run");
			let conclusionApplied: boolean | undefined;
			const composite = await runComposite("publication.commitAgentTerminal", async (tx) => {
				// Narrators precede outbox/mailbox locks, in the same order as refs append.
				await lockPgNarratorRefs(tx, [input.run.taskId, input.run.recipientId]);
				if (input.startupFailure) {
					const guard = input.startupFailure;
					const [actor] = await tx
						.select({
							logicalRunId: narrators.logicalRunId,
							parentNarratorId: narrators.parentNarratorId,
							runtimeRegistrationJson: narrators.runtimeRegistrationJson,
							backgroundStatus: narrators.backgroundStatus,
							substatus: narrators.substatus,
							status: narrators.status,
						})
						.from(narrators)
						.where(eq(narrators.id, input.run.taskId))
						.limit(1);
					const [task] = await tx
						.select({
							type: backgroundTasks.type,
							status: backgroundTasks.status,
							parentNarratorId: backgroundTasks.parentNarratorId,
							subagentNarratorId: backgroundTasks.subagentNarratorId,
							logicalRunId: backgroundTasks.logicalRunId,
							toolUseId: backgroundTasks.toolUseId,
							toolCallId: backgroundTasks.toolCallId,
							executionAttempt: backgroundTasks.executionAttempt,
						})
						.from(backgroundTasks)
						.where(eq(backgroundTasks.id, input.run.taskId))
						.for("update")
						.limit(1);
					const source = guard.deliverTo.toolCallId
						? (
								await tx
									.select({
										id: narratorToolCalls.id,
										narratorId: narratorToolCalls.narratorId,
										toolUseId: narratorToolCalls.toolUseId,
										executionAttempt: narratorToolCalls.executionAttempt,
									})
									.from(narratorToolCalls)
									.where(eq(narratorToolCalls.id, guard.deliverTo.toolCallId))
									.for("update")
									.limit(1)
							)[0]
						: undefined;
					assertAgentStartFailureIdentity(input.run, guard, actor, task, source);
					const now = new Date().toISOString();
					const status =
						input.eventKind === "cancelled" ? ("cancelled" as const) : ("failed" as const);
					if (guard.retainHeldResult) {
						await tx
							.update(narrators)
							.set({
								status: actor?.status === "archived" ? "archived" : "idle",
								substatus: JSON.stringify([
									...new Set([
										...parseSubstatus(actor?.substatus),
										status === "cancelled" ? "interrupted" : "error",
										`terminal_run:${input.run.logicalRunId}`,
									]),
								]),
								backgroundStatus: status,
								backgroundResult: input.text,
								backgroundCompletedAt: now,
								updatedAt: now,
							})
							.where(
								and(
									eq(narrators.id, input.run.taskId),
									eq(narrators.logicalRunId, input.run.logicalRunId),
								),
							);
						guard.assertOwner();
						if (input.delivery !== "foreground")
							return {
								commit: { status: "committed" as const, deliveryId: null, arrivalSeq: null },
								needsSeqFloorMark: false,
							};
					}
					await tx
						.update(backgroundTasks)
						.set({
							status,
							output: input.text,
							outputBytes: Buffer.byteLength(input.text),
							completedAt: now,
							updatedAt: now,
						})
						.where(
							and(
								eq(backgroundTasks.id, input.run.taskId),
								eq(backgroundTasks.logicalRunId, input.run.logicalRunId),
								eq(backgroundTasks.status, "running"),
							),
						);
					if (!guard.retainHeldResult)
						await tx
							.update(narrators)
							.set({
								status: actor?.status === "archived" ? "archived" : "idle",
								substatus: JSON.stringify([status === "cancelled" ? "interrupted" : "error"]),
								backgroundStatus: status,
								backgroundResult: input.text,
								backgroundCompletedAt: now,
								updatedAt: now,
							})
							.where(
								and(
									eq(narrators.id, input.run.taskId),
									eq(narrators.logicalRunId, input.run.logicalRunId),
								),
							);
				}
				if (input.toolConclusion) {
					const conclusion = input.toolConclusion;
					const updated = await tx
						.update(narratorToolCalls)
						.set({
							legacyOutputJson: null,
							outputCleared: false,
							outputChars: conclusion.output.length,
							status: conclusion.status,
							resultMessageId: conclusion.resultMessageId,
							errorMessage: conclusion.status === "fail" ? input.text : null,
							completedAt: new Date().toISOString(),
						})
						.where(
							and(
								eq(narratorToolCalls.id, conclusion.toolCallId),
								eq(narratorToolCalls.narratorId, input.run.recipientId),
								eq(narratorToolCalls.messageId, conclusion.messageId),
								eq(narratorToolCalls.toolUseId, conclusion.toolUseId),
								conclusion.attempt === undefined
									? undefined
									: eq(narratorToolCalls.executionAttempt, conclusion.attempt),
								conclusion.onlyIfActive ? ne(narratorToolCalls.status, "success") : undefined,
								conclusion.onlyIfActive ? ne(narratorToolCalls.status, "fail") : undefined,
							),
						)
						.returning({ id: narratorToolCalls.id });
					for (const row of updated) await writeToolOutput(tx, row.id, conclusion.output);
					conclusionApplied = updated.length === 1;
					if (updated.length !== 1 && !conclusion.onlyIfActive)
						throw new Error("Detached terminal tool conclusion is stale");
				}
				const existing =
					input.delivery === "foreground"
						? await tx
								.select({ id: messages.id })
								.from(messages)
								.where(eq(messages.id, `publication-result:${input.run.logicalRunId}`))
								.limit(1)
						: [];
				const section = await persistResultSection(tx, input.run, input.text, input.eventKind);
				if (input.delivery === "foreground") {
					await primitives.consumeAwaitedTerminal(tx, input.run);
					input.startupFailure?.assertOwner();
					return {
						commit: {
							status: existing[0] ? ("duplicate" as const) : ("committed" as const),
							deliveryId: null,
							arrivalSeq: null,
						},
						needsSeqFloorMark: section.needsSeqFloorMark,
					};
				}
				const commit = await primitives.commitIntent(tx, {
					...input.run,
					eventKind: input.eventKind,
					resultRef: section.resultRef,
					summary: summarize(input.summary),
				});
				input.startupFailure?.assertOwner();
				return { commit, needsSeqFloorMark: section.needsSeqFloorMark };
			});
			if (composite.needsSeqFloorMark) markPgNarratorSeqFloorHealed(input.run.taskId);
			return {
				...composite.commit,
				...(input.toolConclusion ? { toolConclusionApplied: conclusionApplied === true } : {}),
			};
		},

		/** Bash terminal: the pointer resultRef + terminal intent, atomically. */
		async commitBashTerminal(input: PgTerminalCommitInput): Promise<PgPublicationCommitResult> {
			if (input.run.producerKind !== "bash")
				throw new Error("Bash terminal commit requires a bash run");
			return runComposite("publication.commitBashTerminal", async (tx) => {
				const section = await persistResultSection(tx, input.run, input.text, input.eventKind);
				return primitives.commitIntent(tx, {
					...input.run,
					eventKind: input.eventKind,
					resultRef: section.resultRef,
					summary: summarize(input.summary),
				});
			});
		},

		/**
		 * Legacy completion migration: registration, result snapshot and the terminal
		 * intent commit in ONE section; the unmigratable path writes its diagnostic
		 * message in the same section. The captured-token freeze happens after the
		 * composite commits (evidence freeze is a post-commit effect), and concurrent
		 * migrations sharing one token serialize on the module-level per-token lock.
		 */
		async migrateLegacyTaskNotice(
			input: PgLegacyTaskNoticeInput,
		): Promise<"migrated" | "diagnostic" | "retired"> {
			if (input.source.producerKind === "agent") return "retired";
			const token = input.admission?.token;
			let release = () => {};
			let tail: Promise<void> | undefined;
			if (token) {
				const previous = completionMigrationLocks.get(token) ?? Promise.resolve();
				tail = new Promise<void>((resolve) => {
					release = resolve;
				});
				completionMigrationLocks.set(token, tail);
				await previous;
			}
			try {
				const status = await runComposite(
					"publication.migrateLegacyTaskNotice",
					async (tx) => {
						const registration = await primitives.registerLegacyCompletedRunSlots(
							tx,
							input.source,
							input.admission,
						);
						if (registration.status === "unmigratable") {
							const recipient = await tx
								.select({ id: narrators.id })
								.from(narrators)
								.where(eq(narrators.id, input.recipientId))
								.limit(1);
							if (!recipient[0]) {
								logger.warn("Legacy publication recipient permanently deleted", {
									recipientId: input.recipientId,
									taskId: input.source.taskId,
									reason: registration.reason,
								});
								return {
									kind: "diagnostic" as const,
									narratorId: input.recipientId,
									needsSeqFloorMark: false,
								};
							}
							const messageId = `legacy-publication-diagnostic:${input.recipientId}:${input.source.producerKind}:${input.source.taskId}`;
							const existing = await tx
								.select({ id: messages.id })
								.from(messages)
								.where(eq(messages.id, messageId))
								.limit(1);
							let needsSeqFloorMark = false;
							if (!existing[0]) {
								const text = summarize(
									`Legacy task notification could not be migrated (${input.source.taskId}): ${registration.reason}. No task was rerun.`,
								);
								const message: RefMessageInput = {
									id: messageId,
									narratorId: input.recipientId,
									role: "disp",
									origin: "system",
									contentText: text,
									contentJson: [{ type: "text", text }],
									createdAt: new Date().toISOString(),
								};
								const persisted = await persistPgMessageWithRef(tx, message);
								needsSeqFloorMark = persisted.needsSeqFloorMark === true;
							}
							return {
								kind: "diagnostic" as const,
								narratorId: input.recipientId,
								needsSeqFloorMark,
							};
						}
						const section = await persistResultSection(tx, registration.run, input.resultText);
						await primitives.commitIntent(tx, {
							...registration.run,
							eventKind: registration.eventKind,
							resultRef: section.resultRef,
							summary: summarize(input.summary),
						});
						return {
							kind: "migrated" as const,
							narratorId:
								registration.run.producerKind === "agent"
									? registration.run.taskId
									: input.recipientId,
							needsSeqFloorMark: section.needsSeqFloorMark,
						};
					},
					{ legacyReplay: true },
				);
				// Post-commit evidence freeze, mirroring the queue's standalone operation:
				// never inside the replayable section, only after it committed.
				// Floor heal is also post-commit, and only when the section raised it.
				if (status.needsSeqFloorMark) markPgNarratorSeqFloorHealed(status.narratorId);
				if (input.admission) primitives.freezeLegacyCompletionEvidence(input.admission);
				return status.kind;
			} finally {
				release();
				if (token && completionMigrationLocks.get(token) === tail)
					completionMigrationLocks.delete(token);
			}
		},

		/** The two bounded pending probes (outbox intents, then mailbox deliveries). */
		async hasPendingSource(run: PublicationRun): Promise<boolean> {
			const keys = (
				["started", "completed", "failed", "timed_out", "cancelled", "terminal"] as const
			).map((event) => publicationDedupeKey(run, event));
			const intent = await db
				.select({ id: outbox.id })
				.from(outbox)
				.where(outboxEventWhere(run, ALL_OUTBOX_EVENTS))
				.limit(1);
			if (intent[0]) return true;
			const delivered = await db
				.select({ id: mailbox.id })
				.from(mailbox)
				.where(
					and(
						eq(mailbox.narratorId, run.recipientId),
						inArray(mailbox.dedupeKey, keys),
						ne(mailbox.state, "cancelled"),
						or(ne(mailbox.state, "materialized"), isNull(mailbox.adoptedAt)),
					),
				)
				.limit(1);
			return !!delivered[0];
		},

		/**
		 * Restart an existing agent background task: CAS status → "running" +
		 * logical run link + task-row fields in ONE section.
		 *
		 * Returns the updated row (with the CAS guard — `undefined` if the row
		 * no longer exists or its status changed concurrently).
		 */
		async restartAgentTask(input: PgRestartAgentTaskInput): Promise<{ id: string } | undefined> {
			return runComposite("publication.restartAgentTask", async (tx) => {
				const [updated] = await tx
					.update(backgroundTasks)
					.set({
						status: "running",
						logicalRunId: input.logicalRunId,
						command: null,
						exitCode: null,
						subagentNarratorId: input.subagentNarratorId,
						subagentType: input.subagentType,
						toolUseId: input.toolUseId ?? null,
						alias: input.alias ?? null,
						title: input.title ?? null,
						output: null,
						outputBytes: 0,
						outputTruncated: false,
						notified: false,
						startedAt: input.now,
						completedAt: null,
						updatedAt: input.now,
					})
					.where(
						and(
							eq(backgroundTasks.id, input.taskId),
							eq(backgroundTasks.status, input.expectedStatus),
						),
					)
					.returning({ id: backgroundTasks.id });
				return updated;
			});
		},

		/**
		 * Update a narrator's background completion fields + the terminal
		 * publication commit in ONE section (when `deferPublication` is false).
		 *
		 * The narrator update is unconditional (the row must exist); the
		 * publication commit uses `commitAgentTerminal` for the result snapshot
		 * + terminal intent atomically.
		 */
		async updateNarratorBackground(input: PgUpdateNarratorBackgroundInput): Promise<void> {
			const raisedFloorNarratorIds = new Set<string>();
			await runComposite("publication.updateNarratorBackground", async (tx) => {
				const [updated] = await tx
					.update(narrators)
					.set({
						...(input.isBackground !== undefined ? { isBackground: input.isBackground } : {}),
						backgroundStatus: input.backgroundStatus,
						backgroundResult: input.backgroundResult,
						backgroundCompletedAt: input.backgroundCompletedAt,
						updatedAt: input.updatedAt,
					})
					.where(eq(narrators.id, input.narratorId))
					.returning({ logicalRunId: narrators.logicalRunId });
				if (!updated) throw new ValidationError("Background narrator does not exist");
				if (!input.deferPublication) {
					const source: LegacyPublicationSource = {
						producerKind: "agent",
						taskId: input.narratorId,
						recipientId: input.parentNarratorId,
					};
					const run: PublicationRun = updated.logicalRunId
						? { ...source, logicalRunId: updated.logicalRunId }
						: await primitives.registerLegacyRunningRunSlots(
								tx,
								source,
								{ kind: "runtime" },
								{},
								{
									readLegacyRuntimeAdmission: (admittedSource) =>
										registrations.legacyReaders.get(admittedSource.producerKind)?.(admittedSource),
								},
							);
					const eventKind = input.backgroundStatus === "completed" ? "completed" : "failed";
					const section = await persistResultSection(tx, run, input.backgroundResult);
					if (section.needsSeqFloorMark) {
						raisedFloorNarratorIds.add(run.taskId);
					}
					await primitives.commitIntent(tx, {
						...run,
						eventKind,
						resultRef: section.resultRef,
						summary: `[System] Background agent (ID: ${input.narratorId}) ${input.backgroundStatus}.`,
					});
				}
			});
			for (const id of raisedFloorNarratorIds) markPgNarratorSeqFloorHealed(id);
		},

		/**
		 * Terminal transition for a background task: the CAS update, publication
		 * result snapshot and the terminal intent commit in ONE section.
		 *
		 * Returns the updated task row (with type/status/parentNarratorId/title/
		 * alias/output for the caller's side effects) or `undefined` when the CAS
		 * guard rejects (task no longer running).
		 */
		async commitTerminalTransition(input: PgTerminalTransitionInput): Promise<
			| {
					id: string;
					type: string;
					status: string;
					parentNarratorId: string;
					title: string | null;
					alias: string | null;
					output: string | null;
					toolUseId: string | null;
					logicalRunId: string | null;
			  }
			| undefined
		> {
			const raisedFloorNarratorIds = new Set<string>();
			const result = await runComposite("publication.commitTerminalTransition", async (tx) => {
				if (input.expectedTransfer) {
					const [owner] = await tx
						.select({ generation: deviceTransferTasks.runGeneration })
						.from(deviceTransferTasks)
						.where(eq(deviceTransferTasks.id, input.expectedTransfer.id))
						.limit(1)
						.for("update");
					if (owner?.generation !== input.expectedTransfer.generation) return undefined;
				}
				if (input.expectedRun) {
					const [current] = await tx
						.select({
							id: backgroundTasks.id,
							type: backgroundTasks.type,
							status: backgroundTasks.status,
							logicalRunId: backgroundTasks.logicalRunId,
							parentNarratorId: backgroundTasks.parentNarratorId,
						})
						.from(backgroundTasks)
						.where(eq(backgroundTasks.id, input.taskId))
						.limit(1)
						.for("update");
					assertPublicationTaskIdentity(input.expectedRun, current);
				}
				const [task] = await tx
					.update(backgroundTasks)
					.set(input.setFields)
					.where(
						and(
							eq(backgroundTasks.id, input.taskId),
							input.expectedTransfer
								? and(
										eq(backgroundTasks.type, "transfer"),
										eq(backgroundTasks.transferTaskId, input.expectedTransfer.id),
										inArray(backgroundTasks.status, ["running", "paused"]),
									)
								: eq(backgroundTasks.status, "running"),
							input.silentObservation
								? and(
										eq(backgroundTasks.type, "bash"),
										or(
											like(backgroundTasks.command, `${WATCH_COMMAND_PREFIX}%`),
											like(backgroundTasks.command, `${TERMINAL_WATCH_COMMAND_PREFIX}%`),
										),
									)
								: undefined,
						),
					)
					.returning({
						id: backgroundTasks.id,
						type: backgroundTasks.type,
						status: backgroundTasks.status,
						parentNarratorId: backgroundTasks.parentNarratorId,
						title: backgroundTasks.title,
						alias: backgroundTasks.alias,
						output: backgroundTasks.output,
						toolUseId: backgroundTasks.toolUseId,
						logicalRunId: backgroundTasks.logicalRunId,
					});
				if (!task) return undefined;
				if (input.silentObservation) {
					if (task.logicalRunId) {
						await tx
							.delete(outbox)
							.where(
								and(
									eq(outbox.producerKind, "bash"),
									eq(outbox.taskId, task.id),
									eq(outbox.logicalRunId, task.logicalRunId),
									eq(outbox.recipientId, task.parentNarratorId),
									eq(outbox.state, "reserved"),
								),
							);
					}
					return task;
				}
				if (input.deferPublication) return task;
				if (task.type === "transfer" && !task.logicalRunId) {
					const run: PublicationRun = {
						producerKind: "bash",
						taskId: task.id,
						recipientId: task.parentNarratorId,
						logicalRunId: generateId(),
					};
					const reservation = await primitives.reserveRunSlots(tx, run);
					if (reservation.status === "full") throw capacityError();
					await tx
						.update(backgroundTasks)
						.set({ logicalRunId: run.logicalRunId })
						.where(eq(backgroundTasks.id, task.id));
					task.logicalRunId = run.logicalRunId;
				}
				if (!task.logicalRunId) {
					logger.warn("Terminal transition skipped: task has no logicalRunId", {
						taskId: input.taskId,
						type: task.type,
					});
					return task;
				}
				const run: PublicationRun = {
					producerKind: task.type === "transfer" ? "bash" : (task.type as "agent" | "bash"),
					taskId: input.taskId,
					logicalRunId: task.logicalRunId,
					recipientId: task.parentNarratorId,
				};
				const section = await persistResultSection(tx, run, input.fullOutput);
				if (section.needsSeqFloorMark) {
					raisedFloorNarratorIds.add(run.producerKind === "agent" ? run.taskId : run.recipientId);
				}
				await primitives.commitIntent(tx, {
					...run,
					eventKind: input.eventKind,
					resultRef: section.resultRef,
					summary: summarize(input.summary),
					...(input.passive ? { passive: true } : {}),
				});
				return task;
			});
			for (const id of raisedFloorNarratorIds) markPgNarratorSeqFloorHealed(id);
			return result;
		},

		/**
		 * Stale-restart recovery: task CAS, legacy run registration when needed,
		 * terminal publication, and the paired narrator projection all commit in one
		 * retryable PostgreSQL section. This is the PG counterpart of the SQLite
		 * `runAtomicWrite` recovery block.
		 */
		async recoverStaleTask(input: PgRecoverStaleTaskInput) {
			const raisedFloorNarratorIds = new Set<string>();
			const result = await runComposite("publication.recoverStaleTask", async (tx) => {
				const [task] = await tx
					.update(backgroundTasks)
					.set({
						status: input.eventKind,
						// A legacy Agent projection records status only; the body stays in its session.
						output: sql`CASE WHEN ${backgroundTasks.type} = 'agent' THEN NULL ELSE ${input.text}::text END`,
						outputBytes: sql`CASE WHEN ${backgroundTasks.type} = 'agent' THEN 0 ELSE ${Buffer.byteLength(input.text)}::integer END`,
						outputTruncated: false,
						completedAt: input.now,
						updatedAt: input.now,
					})
					.where(
						and(
							eq(backgroundTasks.id, input.taskId),
							eq(backgroundTasks.status, "running"),
							input.expected ? staleTaskIdentityMatches(input.expected) : undefined,
						),
					)
					.returning({
						id: backgroundTasks.id,
						type: backgroundTasks.type,
						parentNarratorId: backgroundTasks.parentNarratorId,
						subagentNarratorId: backgroundTasks.subagentNarratorId,
						logicalRunId: backgroundTasks.logicalRunId,
						toolCallId: backgroundTasks.toolCallId,
						executionAttempt: backgroundTasks.executionAttempt,
						command: backgroundTasks.command,
					});
				if (!task) return undefined;
				if (task.type === "agent") {
					const narratorStatus = input.eventKind;
					if (input.expectedAgent !== undefined) {
						const [current] = await tx
							.select({
								id: narrators.id,
								status: narrators.status,
								logicalRunId: narrators.logicalRunId,
								substatus: narrators.substatus,
								backgroundStatus: narrators.backgroundStatus,
								backgroundCompletedAt: narrators.backgroundCompletedAt,
								lastMessageAt: narrators.lastMessageAt,
							})
							.from(narrators)
							.where(eq(narrators.id, task.subagentNarratorId ?? task.id))
							.for("update");
						assertRecoveryFields(input.expectedAgent, current);
						if (current?.logicalRunId)
							assertRecoveryFields({ logicalRunId: task.logicalRunId }, current);
					}
					await tx
						.update(narrators)
						.set({
							// Preserve the historical classification of finished background runs.
							...(narratorStatus === "cancelled" ? { isBackground: false } : {}),
							backgroundStatus: narratorStatus,
							backgroundResult: null,
							backgroundCompletedAt: input.now,
							updatedAt: input.now,
						})
						.where(
							and(
								eq(narrators.id, task.subagentNarratorId ?? task.id),
								or(
									isNull(narrators.logicalRunId),
									task.logicalRunId ? eq(narrators.logicalRunId, task.logicalRunId) : undefined,
								),
							),
						);
					if (task.logicalRunId)
						await tx
							.delete(outbox)
							.where(
								and(
									eq(outbox.producerKind, "agent"),
									eq(outbox.taskId, task.id),
									eq(outbox.logicalRunId, task.logicalRunId),
									eq(outbox.recipientId, task.parentNarratorId),
									eq(outbox.state, "reserved"),
								),
							);
					return task;
				}
				if (task.type === "transfer") return task;
				if (
					task.type === "bash" &&
					!task.logicalRunId &&
					(task.command?.startsWith(WATCH_COMMAND_PREFIX) ||
						task.command?.startsWith(TERMINAL_WATCH_COMMAND_PREFIX))
				) {
					const run: PublicationRun = {
						producerKind: "bash",
						taskId: task.id,
						recipientId: task.parentNarratorId,
						logicalRunId: generateId(),
					};
					const reservation = await primitives.reserveRunSlots(tx, run);
					if (reservation.status === "full") throw capacityError();
					await tx
						.update(backgroundTasks)
						.set({ logicalRunId: run.logicalRunId })
						.where(eq(backgroundTasks.id, task.id));
					task.logicalRunId = run.logicalRunId;
				}
				const source = {
					producerKind: task.type as "agent" | "bash",
					taskId: task.id,
					recipientId: task.parentNarratorId,
				};
				const run = task.logicalRunId
					? ({
							producerKind: source.producerKind,
							taskId: task.id,
							recipientId: task.parentNarratorId,
							logicalRunId: task.logicalRunId,
						} satisfies PublicationRun)
					: task.type === "bash" && !task.toolCallId && !task.executionAttempt
						? await primitives.registerLegacyUnknownBashFailure(tx, source)
						: await primitives.registerLegacyRunningRunSlots(
								tx,
								source,
								{ kind: "persisted_task" },
								{},
							);
				if (!(await hasReservedSlotFor(tx, run, input.eventKind))) return task;
				const section = await persistResultSection(tx, run, input.text);
				if (section.needsSeqFloorMark) {
					raisedFloorNarratorIds.add(run.producerKind === "agent" ? run.taskId : run.recipientId);
				}
				await primitives.commitIntent(tx, {
					...run,
					eventKind: input.eventKind,
					resultRef: section.resultRef,
					summary: summarize(input.text),
					// A command the restart settled is an environment event: the parent reads it
					// on its next run, but it never starts one.
					...(task.type === "bash" ? { passive: true } : {}),
				});
				if (
					task.type === "bash" &&
					!run.logicalRunId.startsWith("legacy:unknown:") &&
					!task.command?.startsWith(WATCH_COMMAND_PREFIX) &&
					!task.command?.startsWith(TERMINAL_WATCH_COMMAND_PREFIX)
				)
					await primitives.consumeAwaitedTerminal(tx, run);
				return task;
			});
			for (const id of raisedFloorNarratorIds) markPgNarratorSeqFloorHealed(id);
			return result;
		},

		/** Pause a stale transfer projection without touching the SQLite handle. */
		async pauseStaleTransfer(input: PgPauseStaleTransferInput) {
			return runComposite("publication.pauseStaleTransfer", async (tx) => {
				const [task] = await tx
					.update(backgroundTasks)
					.set({ status: "paused", output: input.notice, updatedAt: input.now })
					.where(and(eq(backgroundTasks.id, input.taskId), eq(backgroundTasks.status, "running")))
					.returning({
						id: backgroundTasks.id,
						parentNarratorId: backgroundTasks.parentNarratorId,
					});
				return task;
			});
		},

		/** Native async, one-row metadata read; result bodies never cross this boundary. */
		async readArchivedOrphanBackgroundClaim(
			narratorId: string,
		): Promise<ArchivedOrphanBackgroundClaim | null> {
			const [claim] = await db
				.select({
					id: narrators.id,
					parentNarratorId: narrators.parentNarratorId,
					type: narrators.type,
					status: narrators.status,
					backgroundStatus: narrators.backgroundStatus,
					backgroundCompletedAt: narrators.backgroundCompletedAt,
					logicalRunId: narrators.logicalRunId,
					registrationText: sql<string | null>`cast(${narrators.runtimeRegistrationJson} as text)`,
					substatus: narrators.substatus,
					updatedAt: narrators.updatedAt,
				})
				.from(narrators)
				.where(eq(narrators.id, narratorId))
				.limit(1);
			return claim ?? null;
		},

		async settleArchivedOrphanBackgroundClaim(
			claim: ArchivedOrphanBackgroundClaim,
			now: string,
		): Promise<boolean> {
			if (
				claim.type !== "subagent" ||
				claim.status !== "archived" ||
				claim.backgroundStatus !== "running" ||
				claim.logicalRunId !== null ||
				readRuntimeRegistrationColumn(
					claim.registrationText === null ? null : JSON.parse(claim.registrationText),
				)?.run ||
				parseSubstatus(claim.substatus).some((tag) => tag.startsWith("terminal_run:"))
			)
				return false;
			return runComposite("publication.settleArchivedOrphanBackgroundClaim", async (tx) => {
				await lockPgNarratorRefs(tx, [claim.id]);
				// Same mounted-owner rule as tool-continuation-service. Completed results
				// still awaiting their owner are checkpoints, not abandoned work.
				const unmounted = and(
					ne(narratorToolContinuations.state, "cancelled"),
					sql`coalesce(cast(${narratorToolContinuations.payloadJson} as jsonb)->>'recoveryPhase', '') <> 'owner_continuation_started'`,
				);
				const [settled] = await tx
					.update(narrators)
					.set({
						backgroundStatus: "cancelled",
						backgroundCompletedAt: claim.backgroundCompletedAt ?? now,
						updatedAt: now,
					})
					.where(
						and(
							eq(narrators.id, claim.id),
							eq(narrators.type, "subagent"),
							eq(narrators.status, "archived"),
							eq(narrators.backgroundStatus, "running"),
							isNull(narrators.logicalRunId),
							eq(narrators.updatedAt, claim.updatedAt),
							claim.parentNarratorId === null
								? isNull(narrators.parentNarratorId)
								: eq(narrators.parentNarratorId, claim.parentNarratorId),
							claim.backgroundCompletedAt === null
								? isNull(narrators.backgroundCompletedAt)
								: eq(narrators.backgroundCompletedAt, claim.backgroundCompletedAt),
							claim.substatus === null
								? isNull(narrators.substatus)
								: eq(narrators.substatus, claim.substatus),
							claim.registrationText === null
								? isNull(narrators.runtimeRegistrationJson)
								: sql`cast(${narrators.runtimeRegistrationJson} as text) = ${claim.registrationText}`,
							notExists(
								tx
									.select({ one: sql`1` })
									.from(backgroundTasks)
									.where(eq(backgroundTasks.id, claim.id))
									.limit(1),
							),
							notExists(
								tx
									.select({ one: sql`1` })
									.from(backgroundTasks)
									.where(
										and(
											eq(backgroundTasks.type, "agent"),
											eq(backgroundTasks.subagentNarratorId, claim.id),
										),
									)
									.limit(1),
							),
							notExists(
								tx
									.select({ one: sql`1` })
									.from(narratorToolContinuations)
									.where(and(eq(narratorToolContinuations.narratorId, claim.id), unmounted))
									.limit(1),
							),
							claim.parentNarratorId === null
								? undefined
								: notExists(
										tx
											.select({ one: sql`1` })
											.from(narratorToolContinuations)
											.where(
												and(
													eq(narratorToolContinuations.narratorId, claim.parentNarratorId),
													inArray(narratorToolContinuations.kind, [
														"foreground_agent",
														"background_agent",
													]),
													unmounted,
													sql`cast(${narratorToolContinuations.payloadJson} as jsonb)->>'subagentId' = ${claim.id}`,
												),
											)
											.limit(1),
									),
						),
					)
					.returning({ id: narrators.id });
				return settled !== undefined;
			});
		},

		async readBackgroundTask(taskId: string): Promise<BackgroundTaskRecord | null> {
			return runComposite("publication.readBackgroundTask", async (tx) => {
				const rows = await tx
					.select()
					.from(backgroundTasks)
					.where(eq(backgroundTasks.id, taskId))
					.limit(1);
				return (rows[0] as unknown as BackgroundTaskRecord) ?? null;
			});
		},

		/**
		 * Cleanup completed/failed/cancelled background tasks: the bounded
		 * candidate select, the publication pending-source filter, and the
		 * DELETE in ONE section.
		 *
		 * Returns only the minimal fields the caller needs for runtime cleanup
		 * and broadcast (id + parentNarratorId + type). The not-exists guard
		 * re-applies the selection criteria in the WHERE to close the race
		 * window between the select and the delete.
		 */
		async cleanupTasks(input: PgCleanupInput): Promise<PgCleanupTaskResult[]> {
			return runComposite("publication.cleanupTasks", async (tx) => {
				const statusCondition = notInArray(backgroundTasks.status, [...input.excludedStatuses]);
				const ageCondition = sql`${backgroundTasks.completedAt} < ${input.cutoff}`;
				const activeNarratorCondition = notExists(
					tx
						.select({ one: sql`1` })
						.from(narrators)
						.where(
							and(
								eq(
									narrators.id,
									sql`coalesce(${backgroundTasks.subagentNarratorId}, ${backgroundTasks.id})`,
								),
								or(
									inArray(narrators.status, [...input.excludedNarratorStatuses]),
									like(narrators.substatus, '%"taken_over"%'),
									like(narrators.substatus, '%"manual_override"%'),
								),
							),
						),
				);

				const candidates = await tx
					.select({
						id: backgroundTasks.id,
						logicalRunId: backgroundTasks.logicalRunId,
						parentNarratorId: backgroundTasks.parentNarratorId,
						type: backgroundTasks.type,
					})
					.from(backgroundTasks)
					.where(and(statusCondition, ageCondition, activeNarratorCondition))
					.limit(input.limit);

				if (candidates.length === 0) return [];

				const deletable: PgCleanupTaskResult[] = [];
				for (const row of candidates) {
					if (!row.logicalRunId) {
						deletable.push(row);
						continue;
					}
					const run: PublicationRun = {
						producerKind: row.type === "transfer" ? "bash" : (row.type as "agent" | "bash"),
						taskId: row.id,
						logicalRunId: row.logicalRunId,
						recipientId: row.parentNarratorId,
					};
					const keys = (
						["started", "completed", "failed", "timed_out", "cancelled", "terminal"] as const
					).map((event) => publicationDedupeKey(run, event));
					const intent = await tx
						.select({ id: outbox.id })
						.from(outbox)
						.where(outboxEventWhere(run, ALL_OUTBOX_EVENTS))
						.limit(1);
					if (intent[0]) continue;
					const delivered = await tx
						.select({ id: mailbox.id })
						.from(mailbox)
						.where(
							and(
								eq(mailbox.narratorId, run.recipientId),
								inArray(mailbox.dedupeKey, keys),
								ne(mailbox.state, "cancelled"),
								or(ne(mailbox.state, "materialized"), isNull(mailbox.adoptedAt)),
							),
						)
						.limit(1);
					if (!delivered[0]) deletable.push(row);
				}

				if (deletable.length === 0) return [];
				const deletableIds = deletable.map((r) => r.id);
				await tx
					.delete(backgroundTasks)
					.where(
						and(
							inArray(backgroundTasks.id, deletableIds),
							statusCondition,
							ageCondition,
							activeNarratorCondition,
						),
					);
				return deletable;
			});
		},

		/**
		 * Read the full detail of a background task row by id.
		 *
		 * Returns null when the row does not exist. This is the PG-safe
		 * alternative to `db.select().from(backgroundTasks).where(eq(id,…)).get()`
		 * (the SQLite synchronous single-row read). Bounded: LIMIT 1.
		 */
		async readTaskDetail(taskId: string): Promise<BackgroundTaskRecord | null> {
			return runComposite("publication.readTaskDetail", async (tx) => {
				const rows = await tx
					.select()
					.from(backgroundTasks)
					.where(eq(backgroundTasks.id, taskId))
					.limit(1);
				return (rows[0] as unknown as BackgroundTaskRecord) ?? null;
			});
		},

		/**
		 * Cancel task composite: check cancellability, CAS to terminal status,
		 * and commit the publication terminal intent — all in ONE section.
		 *
		 * Returns null when the CAS rejects (task not cancellable or not found).
		 * The caller owns in-memory side effects (abort controller, event bus).
		 */
		async cancelTask(input: PgCancelTaskInput): Promise<PgCancelTaskResult | null> {
			const raisedFloorNarratorIds = new Set<string>();
			const result = await runComposite("publication.cancelTask", async (tx) => {
				const taskQuery = tx
					.select({
						backgroundKind: backgroundTasks.backgroundKind,
						id: backgroundTasks.id,
						type: backgroundTasks.type,
						status: backgroundTasks.status,
						parentNarratorId: backgroundTasks.parentNarratorId,
						toolUseId: backgroundTasks.toolUseId,
						alias: backgroundTasks.alias,
						title: backgroundTasks.title,
						logicalRunId: backgroundTasks.logicalRunId,
					})
					.from(backgroundTasks)
					.where(eq(backgroundTasks.id, input.taskId))
					.limit(1);
				const [existing] = await (input.expectedRun ? taskQuery.for("update") : taskQuery);
				if (input.expectedRun) assertPublicationTaskIdentity(input.expectedRun, existing);
				if (!existing || (existing.status !== "running" && existing.status !== "paused")) {
					return null;
				}

				const setFields: Record<string, unknown> = {
					status: "cancelled",
					completedAt: input.now,
					updatedAt: input.now,
				};
				if (input.capturedOutput !== null) {
					setFields.output = input.capturedTruncated
						? input.capturedOutput.slice(0, input.capturedOutputBytes)
						: input.capturedOutput;
					setFields.outputBytes = input.capturedOutputBytes;
					setFields.outputTruncated = input.capturedTruncated;
				}

				const [updated] = await tx
					.update(backgroundTasks)
					.set(setFields)
					.where(
						and(
							eq(backgroundTasks.id, input.taskId),
							or(eq(backgroundTasks.status, "running"), eq(backgroundTasks.status, "paused")),
						),
					)
					.returning({
						id: backgroundTasks.id,
						type: backgroundTasks.type,
						status: backgroundTasks.status,
						parentNarratorId: backgroundTasks.parentNarratorId,
						toolUseId: backgroundTasks.toolUseId,
						alias: backgroundTasks.alias,
						title: backgroundTasks.title,
						logicalRunId: backgroundTasks.logicalRunId,
						output: backgroundTasks.output,
					});
				if (!updated) return null;
				// Nothing can commit this run's terminal any more (its reservation was released by
				// the run that ended without delivering). Settle the row instead of throwing, which
				// would roll the cancellation back and leave the row `running` forever.
				if (
					updated.logicalRunId &&
					!(await hasReservedSlotFor(
						tx,
						{
							producerKind:
								updated.type === "transfer" ? "bash" : (updated.type as "agent" | "bash"),
							taskId: updated.id,
							logicalRunId: updated.logicalRunId,
							recipientId: updated.parentNarratorId,
						},
						"cancelled",
					))
				)
					return updated;

				// Transfer terminal notices reuse the existing bash publication channel.
				if (updated.type === "transfer" && !updated.logicalRunId) {
					const run: PublicationRun = {
						producerKind: "bash",
						taskId: updated.id,
						recipientId: updated.parentNarratorId,
						logicalRunId: generateId(),
					};
					const reservation = await primitives.reserveRunSlots(tx, run);
					if (reservation.status === "full") throw capacityError();
					await tx
						.update(backgroundTasks)
						.set({ logicalRunId: run.logicalRunId })
						.where(eq(backgroundTasks.id, updated.id));
					updated.logicalRunId = run.logicalRunId;
				}
				// Commit the publication terminal intent in the same section.
				if (updated.logicalRunId) {
					const run: PublicationRun = {
						producerKind: updated.type === "transfer" ? "bash" : (updated.type as "agent" | "bash"),
						taskId: input.taskId,
						logicalRunId: updated.logicalRunId,
						recipientId: updated.parentNarratorId,
					};
					const section = await persistResultSection(
						tx,
						run,
						input.capturedOutput ?? "(cancelled)",
					);
					if (section.needsSeqFloorMark) {
						raisedFloorNarratorIds.add(run.producerKind === "agent" ? run.taskId : run.recipientId);
					}
					if (existing.type === "bash" && existing.backgroundKind === "service") {
						// Match foreground delivery: retain the durable result while consuming
						// terminal publication and revoking any undelivered mailbox notice.
						await primitives.consumeAwaitedTerminal(tx, run);
						return updated;
					}
					await primitives.commitIntent(tx, {
						...run,
						eventKind: "cancelled",
						resultRef: section.resultRef,
						summary: summarize(
							`[System] Background ${existing.type} cancelled. Use TeamStatus({ action: "get_task", target_id: "${existing.alias ?? existing.id}" }) to read the stored result.`,
						),
					});
				}
				return updated;
			});
			for (const id of raisedFloorNarratorIds) markPgNarratorSeqFloorHealed(id);
			return result;
		},

		/**
		 * Cancel the paired background narrator projection and move it to idle.
		 * This is deliberately separate from cancelTask: task publication and
		 * narrator status have different callers, but both must be PG-native.
		 */
		async cancelAgentNarrator(input: PgCancelAgentNarratorInput): Promise<void> {
			await runComposite("publication.cancelAgentNarrator", async (tx) => {
				if (input.expectedLogicalRunId !== undefined) {
					const [current] = await tx
						.select({ logicalRunId: narrators.logicalRunId })
						.from(narrators)
						.where(eq(narrators.id, input.narratorId))
						.for("update");
					assertRecoveryFields({ logicalRunId: input.expectedLogicalRunId }, current);
				}
				await tx
					.update(narrators)
					.set({
						status: "idle",
						substatus: JSON.stringify(["interrupted"]),
						backgroundStatus: "cancelled",
						backgroundCompletedAt: input.now,
						updatedAt: input.now,
						errorMessage: null,
						errorRetryable: null,
					})
					.where(eq(narrators.id, input.narratorId));
			});
		},

		/**
		 * Named bounded read: running tasks for a parent narrator.
		 * Paginated via id cursor; caller handles in-memory abort/event emission.
		 */
		async readRunningStaleTasks(afterId?: string): Promise<PgStaleTaskRow[]> {
			return runComposite("publication.readRunningStaleTasks", (tx) =>
				tx
					.select({
						id: backgroundTasks.id,
						type: backgroundTasks.type,
						backgroundKind: backgroundTasks.backgroundKind,
						parentNarratorId: backgroundTasks.parentNarratorId,
						subagentNarratorId: backgroundTasks.subagentNarratorId,
						logicalRunId: backgroundTasks.logicalRunId,
						toolCallId: backgroundTasks.toolCallId,
						executionAttempt: backgroundTasks.executionAttempt,
						command: backgroundTasks.command,
					})
					.from(backgroundTasks)
					.where(
						and(
							eq(backgroundTasks.status, "running"),
							afterId ? gt(backgroundTasks.id, afterId) : undefined,
						),
					)
					.orderBy(asc(backgroundTasks.id))
					.limit(101),
			);
		},

		/**
		 * Mark a task as taken over: CAS "running" → "cancelled" (no publication
		 * events — takeover is silent). Returns the parentNarratorId for the caller's
		 * list-delta upsert, or null if the CAS rejects.
		 */
		async markTakenOver(input: PgTakeoverInput): Promise<{ parentNarratorId: string } | null> {
			return runComposite("publication.markTakenOver", async (tx) => {
				const [updated] = await tx
					.update(backgroundTasks)
					.set({ status: "cancelled", completedAt: input.now, updatedAt: input.now })
					.where(and(eq(backgroundTasks.id, input.taskId), eq(backgroundTasks.status, "running")))
					.returning({ parentNarratorId: backgroundTasks.parentNarratorId });
				return updated ?? null;
			});
		},

		/**
		 * Finalize a taken-over task: CAS "cancelled" → terminal (completed/failed)
		 * with output. Returns the parentNarratorId for list-delta upsert, or null
		 * if the CAS rejects (task was not cancelled-by-takeover).
		 */
		async finalizeTakeover(
			input: PgFinalizeTakeoverInput,
		): Promise<{ parentNarratorId: string; id: string } | null> {
			const raisedFloorNarratorIds = new Set<string>();
			const result = await runComposite("publication.finalizeTakeover", async (tx) => {
				const outputBytes = Buffer.byteLength(input.output, "utf-8");
				const truncated = outputBytes > MAX_OUTPUT_BYTES;
				const storedOutput = truncated
					? truncateToBytes(input.output, MAX_OUTPUT_BYTES)
					: input.output;
				const terminalStatus = input.hasError ? "failed" : "completed";
				const [updated] = await tx
					.update(backgroundTasks)
					.set({
						status: terminalStatus,
						output: storedOutput,
						outputBytes,
						outputTruncated: truncated,
						completedAt: input.now,
						updatedAt: input.now,
					})
					.where(and(eq(backgroundTasks.id, input.taskId), eq(backgroundTasks.status, "cancelled")))
					.returning({
						id: backgroundTasks.id,
						parentNarratorId: backgroundTasks.parentNarratorId,
						logicalRunId: backgroundTasks.logicalRunId,
						type: backgroundTasks.type,
						title: backgroundTasks.title,
						alias: backgroundTasks.alias,
					});
				if (!updated) return null;
				const source: LegacyPublicationSource = {
					producerKind: updated.type as "agent" | "bash",
					taskId: updated.id,
					recipientId: updated.parentNarratorId,
				};
				const run: PublicationRun = updated.logicalRunId
					? { ...source, logicalRunId: updated.logicalRunId }
					: await primitives.registerLegacyRunningRunSlots(
							tx,
							source,
							{ kind: "runtime" },
							{},
							{
								readLegacyRuntimeAdmission: (admittedSource) =>
									registrations.legacyReaders.get(admittedSource.producerKind)?.(admittedSource),
							},
						);
				const section = await persistResultSection(tx, run, input.output);
				if (section.needsSeqFloorMark) {
					raisedFloorNarratorIds.add(run.producerKind === "agent" ? run.taskId : run.recipientId);
				}
				await primitives.commitIntent(tx, {
					...run,
					eventKind: input.hasError ? "failed" : "completed",
					resultRef: section.resultRef,
					summary: summarize(
						`[System] Background agent "${updated.title ?? updated.alias ?? updated.id}" (ID: ${updated.alias ?? updated.id}) ${terminalStatus}.`,
					),
				});
				return { id: updated.id, parentNarratorId: updated.parentNarratorId };
			});
			for (const id of raisedFloorNarratorIds) markPgNarratorSeqFloorHealed(id);
			return result;
		},
	};
}

export type PostgresRuntimePublication = ReturnType<typeof createPostgresRuntimePublication>;
