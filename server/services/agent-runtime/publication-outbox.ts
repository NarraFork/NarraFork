import { readQueryTemplate } from "@server/db/worker-read";
import { and, asc, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import {
	backgroundTasks,
	narratorBufferedMessages as mailbox,
	narrators,
	narratorToolCalls,
	narratorToolContinuations,
	runtimeAwaitedTerminalConsumptions as consumptions,
	runtimePublicationOutbox as outbox,
} from "../../db/schema";
import { ValidationError } from "../../lib/errors";
import { hotSafe } from "../../lib/hot-safe";
import { generateId } from "../../lib/id";
import { MAILBOX_LIMITS as L } from "./limits";
import {
	allocateArrivalSequence,
	boundedError,
	boundedJson,
	initializeLegacyMailbox,
	mailboxHasCapacity,
} from "./mailbox";
import { AWAITED_TERMINAL_CONSUMED_REASON, RETIRED_AGENT_NOTICE_REASON } from "./mailbox-shared";
import type { NoticeKind, RuntimeDb, RuntimeStoreDb, RuntimeTx } from "./mailbox-types";
import { publicationDedupeKey } from "./publication-key";
import { agentSourceResultRef, type AwaitedTerminalConsumeOptions } from "./publication-result";
import type { RuntimeReadOptions } from "./read-options";
import { runAtomicWrite } from "./runtime-write";

export type PublicationEvent = "started" | "completed" | "failed" | "timed_out" | "cancelled";
/**
 * Whether a run may still publish its terminal result.
 * - `reserved`: its terminal slot is still open, so the same run may continue.
 * - `settled`: a terminal was already committed, delivered or consumed; never run it again.
 * - `none`: no reservation and no terminal evidence (no recipient, or slots already released).
 * Only this module answers it; callers must not infer it from narrator rows or result reads.
 */
export type RunPublicationState = "reserved" | "settled" | "none";
/** The settled event kind lets a recovery pass finish through the normal dedupe path. */
export interface RunPublicationStatus {
	state: RunPublicationState;
	eventKind?: Exclude<PublicationEvent, "started">;
}
export const LEGACY_UNKNOWN_BASH_FAILURE_SUMMARY =
	"Execution outcome unknown after restart; the command was not rerun.";
export interface PublicationRun {
	producerKind: NoticeKind;
	taskId: string;
	logicalRunId: string;
	recipientId: string;
}
const publicationFailureMessages = {
	identity_mismatch: "Publication identity mismatch",
	terminal_conflict: "Publication terminal conflict",
	recipient_mismatch: "Publication reservation recipient mismatch",
	run_mismatch: "Publication reservation run mismatch",
	missing_reservation: "Publication requires a startup reservation",
} as const;

/** Bounded identity/status evidence only; never attach an intent or producer result. */
export class PublicationStateError extends ValidationError {
	constructor(
		readonly reason: keyof typeof publicationFailureMessages,
		phase: "start" | "finish" | "commit",
		run: PublicationRun & { eventKind?: PublicationEvent },
		evidence: {
			producerKind?: string;
			taskId?: string;
			logicalRunId?: string | null;
			recipientId?: string;
			eventKind?: string;
			state?: string;
		} = {},
	) {
		const identity = {
			phase,
			eventKind: run.eventKind,
			producerKind: run.producerKind,
			taskId: run.taskId.slice(0, 256),
			logicalRunId: run.logicalRunId.slice(0, 256),
			recipientId: run.recipientId.slice(0, 256),
			evidence: Object.fromEntries(
				Object.entries(evidence).map(([key, value]) => [
					key,
					typeof value === "string" ? value.slice(0, 256) : value,
				]),
			),
		};
		super(
			`${publicationFailureMessages[reason]}: ${JSON.stringify(identity)}`,
			`PUBLICATION_${reason.toUpperCase()}`,
		);
	}
}

export function assertPublicationTaskIdentity(
	run: PublicationRun,
	task:
		| {
				id: string;
				type: string;
				logicalRunId: string | null;
				parentNarratorId: string;
				status: string;
		  }
		| undefined
		| null,
): void {
	if (
		!task ||
		task.id !== run.taskId ||
		task.type !== run.producerKind ||
		task.logicalRunId !== run.logicalRunId ||
		task.parentNarratorId !== run.recipientId
	)
		throw new PublicationStateError("identity_mismatch", "finish", run, {
			producerKind: task?.type,
			taskId: task?.id,
			logicalRunId: task?.logicalRunId,
			recipientId: task?.parentNarratorId,
			state: task?.status ?? "missing",
		});
}

export type LegacyPublicationSource = Omit<PublicationRun, "logicalRunId">;
export interface LegacyRuntimeAdmission extends LegacyPublicationSource {
	/** Obtained from the real runtime registry, not supplied by a tool/request argument. */
	startedAtMs: number;
}
export type LegacyPublicationProof =
	| { kind: "runtime" }
	| { kind: "checkpoint"; checkpointId: string; updateEpoch: string }
	| { kind: "persisted_task" };
export interface LegacyCompletionAdmission extends LegacyPublicationSource {
	/** Original hotSafe entry object, captured at protocol activation; never a request argument. */
	token: object;
	eventKind: Exclude<PublicationEvent, "started">;
}
export type LegacyCompletionRegistration =
	| { status: "registered"; run: PublicationRun; eventKind: Exclude<PublicationEvent, "started"> }
	| { status: "unmigratable"; reason: string };
export interface PublicationOutboxOptions {
	readLegacyCompletionAdmission?: (
		source: LegacyPublicationSource,
	) => LegacyCompletionAdmission | undefined;
	/** Narrow read-only repository. Undefined means runtime evidence cannot be established. */
	readLegacyRuntimeAdmission?: (
		source: LegacyPublicationSource,
	) => LegacyRuntimeAdmission | undefined;
}
interface LegacyBoundary {
	capturedAtMs: number;
	backgroundRowId: number;
	narratorRowId: number;
	checkpointRowId: number;
	completionTokens: WeakMap<object, Readonly<LegacyCompletionAdmission>>;
}

/**
 * THE INSERTION ORDINAL — "was this row written before the legacy boundary closed?"
 * ---------------------------------------------------------------------------------
 * Legacy admission needs an insertion-ordered clock per table: at protocol activation
 * the boundary captures the top ordinal of `background_tasks`, `narrators` and
 * `narrator_tool_continuations`, and a later claim comparing its row's ordinal
 * against that top learns whether the row predates activation. Timestamps cannot
 * answer this (two rows share a millisecond; a same-ms insert AFTER capture would
 * compare `<=` a captured max), and an opaque `id` cursor cannot answer it either
 * (nanoid order is not insertion order).
 *
 * PHASE 1 (this file, SQLite): the ordinal is the implicit `rowid` — insertion-ordered
 * by construction, zero schema cost. The five read sites below stay in THIS file so
 * the dialect ledger (sqlite-dialect-inventory.guard.test.ts) keeps one entry.
 *
 * PHASE 2 (PostgreSQL — PG has NO rowid): the ordinal becomes an explicit identity
 * column per table, sequence-allocated at INSERT (never MAX+1, which is a lost-update
 * race without a unique constraint and cannot backfill migrated rows). Exact schema
 * proposal for the schema owner — do NOT apply from here:
 *
 *   -- postgres-schema.ts (drizzle pg-core), on each of the three tables:
 *   --   insertSeq: bigint("insert_seq", { mode: "number" }).notNull()
 *   --       .generatedByDefaultAsIdentity(),
 *   ALTER TABLE background_tasks              ADD COLUMN insert_seq BIGINT GENERATED BY DEFAULT AS IDENTITY;
 *   ALTER TABLE narrators                     ADD COLUMN insert_seq BIGINT GENERATED BY DEFAULT AS IDENTITY;
 *   ALTER TABLE narrator_tool_continuations   ADD COLUMN insert_seq BIGINT GENERATED BY DEFAULT AS IDENTITY;
 *
 *   BY DEFAULT (not ALWAYS) is load-bearing: a SQLite→PG migration backfills each
 *   row's ordinal FROM ITS SQLITE ROWID (`INSERT … (insert_seq, …) VALUES (rowid, …)`
 *   — IDENTITY BY DEFAULT accepts explicit values), preserving the exact ordering
 *   clock the boundary captured pre-migration. Explicit inserts do NOT advance the
 *   identity sequence, so the backfill must end with:
 *
 *   SELECT setval(pg_get_serial_sequence('background_tasks', 'insert_seq'),
 *                 (SELECT max(insert_seq) FROM background_tasks));  -- per table
 *
 *   after which post-migration inserts allocate strictly above the backfilled top.
 *   New PG-native deployments need no backfill: inserts auto-allocate, and there is
 *   no pre-protocol legacy data to admit anyway. No UNIQUE constraint is proposed:
 *   identity allocation is unique by construction, and the ordinal is only ever
 *   COMPARED (`row.ordinal > boundary.top`), never claimed. Verified against a real
 *   PostgreSQL 17 in tests/server/services/agent-runtime/pg-runtime-queue.test.ts.
 *
 * When the columns land, the swap is THIS FILE ONLY: read `insert_seq` instead of
 * `rowid` at the five sites below (the PG adapter does so from its sibling module).
 *
 * THE PENDING-PAGE CURSOR (`listPending`) is a separate concern: it paginates by the
 * opaque text `id`. Byte order is the only collation SQLite (BINARY) and PostgreSQL
 * agree on, so the PG adapter must pin `COLLATE "C"` on the ORDER BY and the keyset
 * comparison together — the read-cursor contract (`services/read/read-cursor.ts`).
 * Verified in the same PG suite, on the glibc `postgres:17` image where the default
 * `en_US.utf8` collation genuinely diverges from byte order (Alpine's musl build
 * degenerates to byte order and cannot demonstrate the divergence).
 */
function legacyTableOrdinal(
	table: "background_tasks" | "narrators" | "narrator_tool_continuations",
) {
	return sql<number>`${sql.raw(table)}.rowid`;
}

/** One read snapshot, three ordinal B-tree lookups; no payload reads or task-history scan. */
function captureLegacyBoundaryMaxima(
	database: RuntimeDb,
): [number | null, number | null, number | null] | undefined {
	return database.get<[number | null, number | null, number | null]>(sql`SELECT
		(SELECT max(rowid) FROM background_tasks),
		(SELECT max(rowid) FROM narrators),
		(SELECT max(rowid) FROM narrator_tool_continuations)`);
}

// Reconstructing the store (including --hot) must not move the legacy/new-task boundary.
const legacyBoundaries = hotSafe<WeakMap<object, LegacyBoundary>>(
	"narrafork.runtimePublication.legacyBoundaries",
	() => new WeakMap(),
);
function legacyBoundary(db: RuntimeDb): LegacyBoundary {
	const prior = legacyBoundaries.get(db.$client);
	if (prior) return prior;
	const capturedAtMs = Date.now();
	const maxima = captureLegacyBoundaryMaxima(db);
	const boundary = {
		capturedAtMs,
		backgroundRowId: maxima?.[0] ?? 0,
		narratorRowId: maxima?.[1] ?? 0,
		checkpointRowId: maxima?.[2] ?? 0,
		completionTokens: new WeakMap<object, Readonly<LegacyCompletionAdmission>>(),
	};
	legacyBoundaries.set(db.$client, boundary);
	return boundary;
}
export interface PublicationIntent extends PublicationRun {
	eventKind: PublicationEvent;
	/** Pointer into the producer's durable result storage, not the result JSON. */
	resultRef: string;
	summary: string;
	/**
	 * Deliver without wake authority: the recipient reads the notice on its next run, but
	 * the notice never starts one. Restart recovery uses it for commands the server bounce
	 * settled as failed, which are environment events, not results the model is waiting on.
	 */
	passive?: boolean;
}
export { publicationDedupeKey } from "./publication-key";
/** Inverse of the event slot in publicationDedupeKey, for delivered mailbox receipts. */
export function publicationEventFromDedupeKey(
	dedupeKey: string | null,
): Exclude<PublicationEvent, "started"> | undefined {
	if (!dedupeKey) return undefined;
	try {
		const eventKind = (JSON.parse(dedupeKey) as unknown[])[4];
		return eventKind === "completed" ||
			eventKind === "failed" ||
			eventKind === "timed_out" ||
			eventKind === "cancelled"
			? eventKind
			: undefined;
	} catch {
		return undefined;
	}
}
function runWhere(run: PublicationRun) {
	return and(
		eq(outbox.producerKind, run.producerKind),
		eq(outbox.taskId, run.taskId),
		eq(outbox.logicalRunId, run.logicalRunId),
		eq(outbox.recipientId, run.recipientId),
	);
}
/**
 * The outbox rows a dedupe-key lookup would find, addressed through `idx_runtime_outbox_event`.
 * Every write keeps `dedupe_key` equal to publicationDedupeKey(row's own five columns) — the
 * inserts derive it and commitIntent rewrites event_kind and dedupe_key together — so this
 * matches exactly the same rows. `dedupe_key` has no index and the table is never pruned:
 * an `eq(dedupeKey, …)` lookup inside a run start/end write transaction is a full scan.
 */
export function publicationOutboxEventWhere(
	run: PublicationRun,
	eventKinds: ReadonlyArray<PublicationEvent | "terminal">,
) {
	return and(
		runWhere(run),
		eventKinds.length === 1
			? eq(outbox.eventKind, eventKinds[0])
			: inArray(outbox.eventKind, [...eventKinds]),
	);
}
function assertRun(run: PublicationRun) {
	if (run.producerKind !== "agent" && run.producerKind !== "bash")
		throw new Error("Invalid publication producer identity");
	for (const pointer of [run.taskId, run.logicalRunId, run.recipientId])
		if (typeof pointer !== "string" || !pointer || Buffer.byteLength(pointer) > 256)
			throw new Error("Invalid publication pointer");
}
/** No timers or task re-execution. The publisher schedules bounded retries after this returns. */
export function createPublicationOutbox(db: RuntimeDb, options: PublicationOutboxOptions = {}) {
	const boundary = legacyBoundary(db);
	const readLegacyRuntimeAdmission = options.readLegacyRuntimeAdmission;
	function beforeBoundary(value: string | number | null | undefined): boolean {
		const millis = typeof value === "number" ? value : value ? Date.parse(value) : Number.NaN;
		return Number.isFinite(millis) && millis >= 0 && millis <= boundary.capturedAtMs;
	}
	function readLegacySource(
		source: LegacyPublicationSource,
		tx: RuntimeTx,
		idleRecovery: LegacyPublicationProof["kind"] | false = false,
	) {
		assertRun({ ...source, logicalRunId: "legacy-validation" });
		const task = tx
			.select({
				id: backgroundTasks.id,
				rowId: legacyTableOrdinal("background_tasks"),
				type: backgroundTasks.type,
				status: backgroundTasks.status,
				recipientId: backgroundTasks.parentNarratorId,
				subagentId: backgroundTasks.subagentNarratorId,
				logicalRunId: backgroundTasks.logicalRunId,
				toolCallId: backgroundTasks.toolCallId,
				executionAttempt: backgroundTasks.executionAttempt,
				startedAt: backgroundTasks.startedAt,
				createdAt: backgroundTasks.createdAt,
			})
			.from(backgroundTasks)
			.where(eq(backgroundTasks.id, source.taskId))
			.get();
		if (
			task &&
			(task.rowId > boundary.backgroundRowId ||
				!beforeBoundary(task.createdAt) ||
				(task.logicalRunId == null && !beforeBoundary(task.startedAt)))
		)
			throw new Error("Source was not running before legacy publication admission closed");
		if (
			task &&
			(task.type !== source.producerKind ||
				task.recipientId !== source.recipientId ||
				task.status !== "running")
		)
			throw new Error("Legacy task kind, recipient or running state does not match");
		if (source.producerKind === "bash" && !task)
			throw new Error("Legacy bash source does not exist");
		const narrator =
			source.producerKind === "agent"
				? tx
						.select({
							id: narrators.id,
							rowId: legacyTableOrdinal("narrators"),
							type: narrators.type,
							recipientId: narrators.parentNarratorId,
							status: narrators.status,
							logicalRunId: narrators.logicalRunId,
							toolCallId: narrators.originToolCallId,
							createdAt: narrators.createdAt,
							startedAt: narrators.turnStartedAt,
						})
						.from(narrators)
						.where(eq(narrators.id, source.taskId))
						.get()
				: undefined;
		if (source.producerKind === "agent") {
			if (
				!narrator ||
				narrator.type !== "subagent" ||
				narrator.recipientId !== source.recipientId ||
				![
					"working",
					"waiting",
					...(idleRecovery && (idleRecovery !== "persisted_task" || task?.status === "running")
						? ["idle"]
						: []),
				].includes(narrator.status)
			)
				throw new Error("Legacy agent source kind, recipient or running state does not match");
			if (
				narrator.rowId > boundary.narratorRowId ||
				!beforeBoundary(narrator.createdAt) ||
				(narrator.logicalRunId == null && narrator.startedAt && !beforeBoundary(narrator.startedAt))
			)
				throw new Error("Source was not running before legacy publication admission closed");
			if (task?.subagentId && task.subagentId !== narrator.id)
				throw new Error("Legacy task points to another agent");
			if (task && task.logicalRunId !== narrator.logicalRunId)
				throw new Error("Legacy source logical run records disagree");
		}
		const logicalRunId = narrator?.logicalRunId ?? task?.logicalRunId ?? null;
		if (logicalRunId && !logicalRunId.startsWith("legacy:"))
			throw new Error("Source already belongs to a new-protocol run");
		return {
			task,
			narrator,
			logicalRunId,
			toolCallId: task?.toolCallId ?? narrator?.toolCallId ?? null,
			executionAttempt: task?.executionAttempt ?? null,
		};
	}
	function verifyLegacyReceipt(
		source: LegacyPublicationSource,
		record: ReturnType<typeof readLegacySource>,
		tx: RuntimeTx,
	) {
		if (
			!record.toolCallId ||
			(source.producerKind === "bash" && (!record.executionAttempt || record.executionAttempt < 1))
		)
			throw new Error("Legacy source has no verifiable execution receipt");
		const receipt = tx
			.select({
				narratorId: narratorToolCalls.narratorId,
				attempt: narratorToolCalls.executionAttempt,
				identityVersion: narratorToolCalls.executionIdentityVersion,
				originToolCallId: narratorToolCalls.executionOriginToolCallId,
				isHistoryCheckpoint: narratorToolCalls.isFileHistoryCheckpoint,
				startedAt: narratorToolCalls.executionStartedAt,
			})
			.from(narratorToolCalls)
			.where(eq(narratorToolCalls.id, record.toolCallId))
			.get();
		// Older agent projections did not keep the initiating binding. Their immutable origin PK
		// may supply it, but only from the real original receipt predating that child's creation.
		// A later execution of that same tool row cannot be mistaken for the old child's attempt.
		const originalAgentReceipt =
			source.producerKind === "agent" && record.narrator?.toolCallId === record.toolCallId;
		const expectedAttempt =
			record.executionAttempt ?? (originalAgentReceipt ? receipt?.attempt : undefined);
		const sourceCreatedAt = record.narrator?.createdAt ?? record.task?.createdAt;
		if (
			!receipt ||
			receipt.narratorId !== source.recipientId ||
			!expectedAttempt ||
			expectedAttempt < 1 ||
			receipt.attempt !== expectedAttempt ||
			receipt.identityVersion < 1 ||
			(receipt.originToolCallId != null && receipt.originToolCallId !== record.toolCallId) ||
			receipt.isHistoryCheckpoint ||
			!beforeBoundary(receipt.startedAt) ||
			!sourceCreatedAt ||
			Date.parse(receipt.startedAt as string) > Date.parse(sourceCreatedAt)
		)
			throw new Error("Legacy source execution receipt does not match");
	}
	function verifyLegacyProof(
		source: LegacyPublicationSource,
		record: ReturnType<typeof readLegacySource>,
		proof: LegacyPublicationProof,
		tx: RuntimeTx,
	) {
		if (proof.kind === "runtime") {
			// This lookup is supplied once by the producer's real old-runtime repository, not by callers.
			const accepted = readLegacyRuntimeAdmission?.(source);
			if (
				!accepted ||
				accepted.producerKind !== source.producerKind ||
				accepted.taskId !== source.taskId ||
				accepted.recipientId !== source.recipientId ||
				!beforeBoundary(accepted.startedAtMs)
			)
				throw new Error("Source has no verified pre-existing runtime admission");
			return;
		}
		if (proof.kind === "persisted_task") {
			verifyLegacyReceipt(source, record, tx);
			return;
		}
		if (proof.kind !== "checkpoint" || !proof.checkpointId || !proof.updateEpoch)
			throw new Error("Invalid legacy publication proof");
		const checkpoint = tx
			.select({
				rowId: legacyTableOrdinal("narrator_tool_continuations"),
				narratorId: narratorToolContinuations.narratorId,
				toolCallId: narratorToolContinuations.toolCallId,
				epoch: narratorToolContinuations.updateEpoch,
				state: narratorToolContinuations.state,
				kind: narratorToolContinuations.kind,
				createdAt: narratorToolContinuations.createdAt,
			})
			.from(narratorToolContinuations)
			.where(eq(narratorToolContinuations.id, proof.checkpointId))
			.get();
		if (
			!checkpoint ||
			checkpoint.rowId > boundary.checkpointRowId ||
			!beforeBoundary(checkpoint.createdAt) ||
			checkpoint.narratorId !== source.recipientId ||
			checkpoint.toolCallId !== record.toolCallId ||
			checkpoint.epoch !== proof.updateEpoch ||
			!["paused", "waiting", "resuming"].includes(checkpoint.state) ||
			(source.producerKind === "agent"
				? !["foreground_agent", "background_agent"].includes(checkpoint.kind)
				: checkpoint.kind !== "deferred_tool")
		)
			throw new Error("Legacy update checkpoint does not authorize this source");
	}
	function persistLegacySlots(
		source: LegacyPublicationSource,
		record: ReturnType<typeof readLegacySource>,
		events: readonly ("started" | "terminal" | "failed")[],
		unknownFailure: boolean,
		tx: RuntimeTx,
	): PublicationRun {
		if (record.logicalRunId) return { ...source, logicalRunId: record.logicalRunId };
		const existing = tx
			.select({ id: outbox.id })
			.from(outbox)
			.where(
				and(
					eq(outbox.producerKind, source.producerKind),
					eq(outbox.taskId, source.taskId),
					eq(outbox.recipientId, source.recipientId),
				),
			)
			.limit(1)
			.get();
		if (existing)
			throw new Error("Unregistered legacy source already has publication protocol state");
		const run = {
			...source,
			logicalRunId: `legacy:${unknownFailure ? "unknown:" : ""}${generateId()}`,
		};
		const time = new Date().toISOString();
		if (
			record.task &&
			!tx
				.update(backgroundTasks)
				.set({ logicalRunId: run.logicalRunId })
				.where(
					and(
						eq(backgroundTasks.id, record.task.id),
						isNull(backgroundTasks.logicalRunId),
						eq(backgroundTasks.status, "running"),
						eq(backgroundTasks.type, source.producerKind),
						eq(backgroundTasks.parentNarratorId, source.recipientId),
					),
				)
				.returning({ id: backgroundTasks.id })
				.get()
		)
			throw new Error("Legacy task changed before registration committed");
		if (
			record.narrator &&
			!tx
				.update(narrators)
				.set({ logicalRunId: run.logicalRunId })
				.where(
					and(
						eq(narrators.id, record.narrator.id),
						isNull(narrators.logicalRunId),
						eq(narrators.status, record.narrator.status),
						eq(narrators.parentNarratorId, source.recipientId),
					),
				)
				.returning({ id: narrators.id })
				.get()
		)
			throw new Error("Legacy narrator changed before registration committed");
		// Only grandfathered, independently verified already-running sources reach this insertion.
		// Existing obligations may exceed the new quotas; ordinary admission sees them and stays full.
		for (const eventKind of events)
			tx.insert(outbox)
				.values({
					id: generateId(),
					...run,
					eventKind,
					deliveryId: generateId(),
					dedupeKey: publicationDedupeKey(run, eventKind),
					createdAt: time,
					updatedAt: time,
				})
				.run();
		return run;
	}
	function registerLegacyRunningRunSlots(
		source: LegacyPublicationSource,
		proof: LegacyPublicationProof,
		slotOptions: { started?: boolean } = {},
		tx?: RuntimeTx,
	): PublicationRun {
		if (!tx)
			return runAtomicWrite(db, "outbox.registerLegacyRunningRunSlots", (inner) =>
				registerLegacyRunningRunSlots(source, proof, slotOptions, inner),
			);
		if (
			!["runtime", "checkpoint", "persisted_task"].includes(proof.kind) ||
			(proof.kind === "checkpoint" && (!proof.checkpointId || !proof.updateEpoch))
		)
			throw new Error("Invalid legacy publication proof");
		const record = readLegacySource(source, tx, proof.kind);
		if (record.logicalRunId?.startsWith("legacy:unknown:"))
			throw new Error("Unknown legacy source can only publish failure");
		// A prior atomic registration is durable evidence. Recovered callers do not need the
		// original process's runtime object again, and must not allocate another set of slots.
		if (record.logicalRunId) return { ...source, logicalRunId: record.logicalRunId };
		verifyLegacyProof(source, record, proof, tx);
		return persistLegacySlots(
			source,
			record,
			slotOptions.started ? ["started", "terminal"] : ["terminal"],
			false,
			tx,
		);
	}
	/** Crash recovery for genuinely unbound old Bash: never creates a success-capable terminal slot. */
	function registerLegacyUnknownBashFailure(
		source: LegacyPublicationSource,
		tx?: RuntimeTx,
	): PublicationRun {
		if (!tx)
			return runAtomicWrite(db, "outbox.registerLegacyUnknownBashFailure", (inner) =>
				registerLegacyUnknownBashFailure(source, inner),
			);
		if (source.producerKind !== "bash")
			throw new Error("Unknown legacy failure is only available for Bash");
		const record = readLegacySource(source, tx);
		if (record.toolCallId || record.executionAttempt)
			throw new Error("Bound legacy sources require verified admission evidence");
		if (record.logicalRunId && !record.logicalRunId.startsWith("legacy:unknown:"))
			throw new Error("Legacy source already has a verified run");
		return persistLegacySlots(source, record, ["failed"], true, tx);
	}
	/** Terminal migration is driven exclusively by captured old queue entries, never task polling. */
	function registerLegacyCompletedRunSlots(
		source: LegacyPublicationSource,
		tx?: RuntimeTx,
	): LegacyCompletionRegistration {
		if (!tx)
			return runAtomicWrite(db, "outbox.registerLegacyCompletedRunSlots", (inner) =>
				registerLegacyCompletedRunSlots(source, inner),
			);
		assertRun({ ...source, logicalRunId: "legacy-completion-validation" });
		const rejected = (reason: string): LegacyCompletionRegistration => ({
			status: "unmigratable",
			reason,
		});
		const admission = options.readLegacyCompletionAdmission?.(source);
		if (
			!admission?.token ||
			typeof admission.token !== "object" ||
			admission.producerKind !== source.producerKind ||
			admission.taskId !== source.taskId ||
			admission.recipientId !== source.recipientId ||
			!["completed", "failed", "timed_out", "cancelled"].includes(admission.eventKind)
		)
			return rejected("No captured legacy completion entry authorizes this source");
		const frozen = boundary.completionTokens.get(admission.token);
		if (
			frozen &&
			(frozen.producerKind !== admission.producerKind ||
				frozen.taskId !== admission.taskId ||
				frozen.recipientId !== admission.recipientId ||
				frozen.eventKind !== admission.eventKind)
		)
			return rejected("Captured legacy completion identity or outcome changed");
		if (!frozen) boundary.completionTokens.set(admission.token, Object.freeze({ ...admission }));
		const task = tx
			.select({
				rowId: legacyTableOrdinal("background_tasks"),
				type: backgroundTasks.type,
				recipientId: backgroundTasks.parentNarratorId,
				status: backgroundTasks.status,
				logicalRunId: backgroundTasks.logicalRunId,
				createdAt: backgroundTasks.createdAt,
				startedAt: backgroundTasks.startedAt,
				completedAt: backgroundTasks.completedAt,
				subagentId: backgroundTasks.subagentNarratorId,
			})
			.from(backgroundTasks)
			.where(eq(backgroundTasks.id, source.taskId))
			.get();
		const narrator =
			source.producerKind === "agent"
				? tx
						.select({
							rowId: legacyTableOrdinal("narrators"),
							type: narrators.type,
							recipientId: narrators.parentNarratorId,
							status: narrators.status,
							backgroundStatus: narrators.backgroundStatus,
							logicalRunId: narrators.logicalRunId,
							createdAt: narrators.createdAt,
							startedAt: narrators.turnStartedAt,
							completedAt: narrators.backgroundCompletedAt,
						})
						.from(narrators)
						.where(eq(narrators.id, source.taskId))
						.get()
				: undefined;
		if (
			!tx
				.select({ id: narrators.id })
				.from(narrators)
				.where(eq(narrators.id, source.recipientId))
				.get()
		)
			return rejected("Legacy completion recipient was deleted");
		const event = (status: string | null) => (status === "timeout" ? "timed_out" : status);
		if (
			task &&
			(task.rowId > boundary.backgroundRowId ||
				!beforeBoundary(task.createdAt) ||
				!beforeBoundary(task.startedAt) ||
				!beforeBoundary(task.completedAt))
		)
			return rejected("Legacy task was not terminal at protocol activation");
		if (
			task &&
			(task.type !== source.producerKind ||
				task.recipientId !== source.recipientId ||
				event(task.status) !== admission.eventKind)
		)
			return rejected("Legacy task outcome or recipient no longer matches its queued notice");
		if (source.producerKind === "bash" && !task)
			return rejected("Legacy Bash completion source was deleted");
		if (source.producerKind === "agent") {
			if (
				!narrator ||
				narrator.type !== "subagent" ||
				narrator.recipientId !== source.recipientId ||
				narrator.status !== "idle"
			)
				return rejected("Legacy agent completion no longer belongs to an idle source");
			if (
				narrator.rowId > boundary.narratorRowId ||
				!beforeBoundary(narrator.createdAt) ||
				(narrator.startedAt && !beforeBoundary(narrator.startedAt)) ||
				!beforeBoundary(narrator.completedAt)
			)
				return rejected("Legacy agent was not terminal at protocol activation");
			if (!task && event(narrator.backgroundStatus) !== admission.eventKind)
				return rejected("Legacy agent outcome no longer matches its queued notice");
			if (
				task &&
				(task.subagentId !== source.taskId || task.logicalRunId !== narrator.logicalRunId)
			)
				return rejected("Legacy agent and task identities disagree");
		}
		const existingRun = narrator?.logicalRunId ?? task?.logicalRunId;
		const prefix = `legacy:completed:${admission.eventKind}:`;
		if (existingRun && !existingRun.startsWith(prefix))
			return rejected("Legacy notification cannot bind the source's current logical run");
		if (existingRun)
			return {
				status: "registered",
				run: { ...source, logicalRunId: existingRun },
				eventKind: admission.eventKind,
			};
		const run = { ...source, logicalRunId: `${prefix}${generateId()}` };
		if (
			task &&
			!tx
				.update(backgroundTasks)
				.set({ logicalRunId: run.logicalRunId })
				.where(
					and(
						eq(backgroundTasks.id, source.taskId),
						isNull(backgroundTasks.logicalRunId),
						eq(backgroundTasks.status, task.status),
						eq(backgroundTasks.parentNarratorId, source.recipientId),
					),
				)
				.returning({ id: backgroundTasks.id })
				.get()
		)
			throw new Error("Legacy terminal source changed during registration");
		if (
			narrator &&
			!tx
				.update(narrators)
				.set({ logicalRunId: run.logicalRunId })
				.where(
					and(
						eq(narrators.id, source.taskId),
						isNull(narrators.logicalRunId),
						eq(narrators.status, "idle"),
						eq(narrators.parentNarratorId, source.recipientId),
					),
				)
				.returning({ id: narrators.id })
				.get()
		)
			throw new Error("Legacy terminal narrator changed during registration");
		const time = new Date().toISOString();
		tx.insert(outbox)
			.values({
				id: generateId(),
				...run,
				eventKind: admission.eventKind,
				deliveryId: generateId(),
				dedupeKey: publicationDedupeKey(run, admission.eventKind),
				createdAt: time,
				updatedAt: time,
			})
			.run();
		return { status: "registered", run, eventKind: admission.eventKind };
	}
	function hasReservedTerminalSlot(run: PublicationRun, tx: RuntimeStoreDb = db): boolean {
		return !!tx
			.select({ id: outbox.id })
			.from(outbox)
			.where(and(runWhere(run), eq(outbox.eventKind, "terminal"), eq(outbox.state, "reserved")))
			.limit(1)
			.get();
	}
	/**
	 * Whether this run can still publish `eventKind`: either its generic terminal slot, or a
	 * reserved slot for exactly that outcome. An unbound legacy Bash failure is registered as a
	 * `failed` slot, so a terminal-only check would refuse a publication it does allow.
	 */
	function hasReservedSlotFor(
		run: PublicationRun,
		eventKind: Exclude<PublicationEvent, "started">,
		tx: RuntimeStoreDb = db,
	): boolean {
		return !!tx
			.select({ id: outbox.id })
			.from(outbox)
			.where(
				and(
					runWhere(run),
					inArray(outbox.eventKind, ["terminal", eventKind]),
					eq(outbox.state, "reserved"),
				),
			)
			.limit(1)
			.get();
	}
	function readRunPublicationState(
		run: PublicationRun,
		tx: RuntimeStoreDb = db,
	): RunPublicationStatus {
		assertRun(run);
		if (hasReservedTerminalSlot(run, tx)) return { state: "reserved" };
		const committed = tx
			.select({ eventKind: outbox.eventKind })
			.from(outbox)
			.where(
				and(
					runWhere(run),
					ne(outbox.eventKind, "started"),
					ne(outbox.eventKind, "terminal"),
					ne(outbox.state, "reserved"),
				),
			)
			.limit(1)
			.get();
		if (committed)
			return {
				state: "settled",
				eventKind: committed.eventKind as Exclude<PublicationEvent, "started">,
			};
		const keys = (["completed", "failed", "timed_out", "cancelled"] as const).map((event) =>
			publicationDedupeKey(run, event),
		);
		const delivered = tx
			.select({ dedupeKey: mailbox.dedupeKey })
			.from(mailbox)
			.where(and(eq(mailbox.narratorId, run.recipientId), inArray(mailbox.dedupeKey, keys)))
			.limit(1)
			.get();
		if (delivered) {
			const eventKind = publicationEventFromDedupeKey(delivered.dedupeKey);
			return { state: "settled", ...(eventKind ? { eventKind } : {}) };
		}
		if (isAwaitedTerminal(run, tx)) return { state: "settled" };
		return { state: "none" };
	}
	function isAwaitedTerminal(run: PublicationRun, tx: RuntimeStoreDb = db): boolean {
		return !!tx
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
			.limit(1)
			.get();
	}
	/** SQLite's immediate atomic write excludes concurrent transfer/materialization. Claimed
	 * notices are revoked too; a stale materializer must fail before creating a history ref.
	 */
	function consumeAwaitedTerminal(
		run: PublicationRun,
		tx?: RuntimeTx,
		options: AwaitedTerminalConsumeOptions = {},
	): void {
		if (!tx) {
			runAtomicWrite(db, "outbox.consumeAwaitedTerminal", (inner) =>
				consumeAwaitedTerminal(run, inner, options),
			);
			return;
		}
		assertRun(run);
		if (
			!tx
				.select({ id: narrators.id })
				.from(narrators)
				.where(eq(narrators.id, run.recipientId))
				.get()
		)
			return;
		const sourceResultRef = agentSourceResultRef(options.sourceResultRef);
		if (options.sourceResultRef !== undefined && !sourceResultRef)
			throw new Error("Invalid awaited result source reference");
		const time = new Date().toISOString();
		tx.insert(consumptions)
			.values({ ...run, consumedAt: time, sourceResultRef: sourceResultRef ?? null })
			.onConflictDoUpdate({
				target: [
					consumptions.producerKind,
					consumptions.taskId,
					consumptions.logicalRunId,
					consumptions.recipientId,
				],
				set: {
					sourceResultRef: sql`COALESCE(${consumptions.sourceResultRef}, ${sourceResultRef ?? null})`,
				},
			})
			.run();
		tx.delete(outbox)
			.where(
				and(
					runWhere(run),
					inArray(outbox.eventKind, ["terminal", "completed", "failed", "timed_out", "cancelled"]),
				),
			)
			.run();
		const keys = (["completed", "failed", "timed_out", "cancelled"] as const).map((event) =>
			publicationDedupeKey(run, event),
		);
		tx.update(mailbox)
			.set({
				state: "cancelled",
				text: "",
				metadataJson: null,
				payloadRefJson: null,
				imagesJson: null,
				mediaJson: null,
				textFilePathsJson: null,
				fileReferencesJson: null,
				creatorJson: null,
				commandText: null,
				bashCommand: null,
				byteSize: 0,
				projectedByteSize: 0,
				claimToken: null,
				claimEpoch: null,
				claimedAt: null,
				lastError: AWAITED_TERMINAL_CONSUMED_REASON,
				updatedAt: time,
			})
			.where(
				and(
					eq(mailbox.narratorId, run.recipientId),
					eq(mailbox.kind, "task_notice"),
					eq(mailbox.noticeKind, run.producerKind),
					inArray(mailbox.dedupeKey, keys),
					inArray(mailbox.state, ["queued", "claimed", "failed"]),
					isNull(mailbox.recipientRefId),
					isNull(mailbox.currentMessageId),
				),
			)
			.run();
	}
	function reserveRunSlots(
		run: PublicationRun,
		options: { started?: boolean } = {},
		tx?: RuntimeTx,
	): { status: "reserved"; logicalRunId: string } | { status: "full" } {
		if (!tx)
			return runAtomicWrite(db, "outbox.reserveRunSlots", (inner) =>
				reserveRunSlots(run, options, inner),
			);
		assertRun(run);
		if (run.logicalRunId.startsWith("legacy:unknown:"))
			throw new Error("Unknown legacy source can only use its failure slot");
		if (run.logicalRunId.startsWith("legacy:completed:"))
			throw new Error("Legacy completion can only use its captured event slot");
		const events = isAwaitedTerminal(run, tx)
			? options.started
				? (["started"] as const)
				: []
			: options.started
				? (["started", "terminal"] as const)
				: (["terminal"] as const);
		const existing = tx
			.select({ event: outbox.eventKind })
			.from(outbox)
			.where(runWhere(run))
			.limit(3)
			.all();
		const terminalKeys = (["completed", "failed", "timed_out", "cancelled"] as const).map((event) =>
			publicationDedupeKey(run, event),
		);
		const deliveredTerminal = tx
			.select({ id: mailbox.id })
			.from(mailbox)
			.where(and(eq(mailbox.narratorId, run.recipientId), inArray(mailbox.dedupeKey, terminalKeys)))
			.limit(1)
			.get();
		// Recovery must not allocate another terminal slot after its dedupe authority moved to mailbox.
		if (
			deliveredTerminal ||
			existing.some((row) => row.event !== "started" && row.event !== "terminal")
		)
			return { status: "reserved" as const, logicalRunId: run.logicalRunId };
		const needed = events.filter(
			(event) =>
				!existing.some((row) => row.event === event) &&
				!tx
					?.select({ id: mailbox.id })
					.from(mailbox)
					.where(
						and(
							eq(mailbox.narratorId, run.recipientId),
							eq(mailbox.dedupeKey, publicationDedupeKey(run, event)),
						),
					)
					.get(),
		);
		// Covering-index subqueries are hard-bounded; never COUNT the delivery tombstone history.
		const recipientCount =
			tx.get<[number]>(
				sql`SELECT count(*) AS n FROM (SELECT id FROM runtime_publication_outbox WHERE recipient_id = ${run.recipientId} LIMIT ${L.publicationRecipientSlots})`,
			)?.[0] ?? 0;
		const globalCount =
			tx.get<[number]>(
				sql`SELECT count(*) AS n FROM (SELECT id FROM runtime_publication_outbox LIMIT ${L.publicationGlobalSlots})`,
			)?.[0] ?? 0;
		if (
			recipientCount + needed.length > L.publicationRecipientSlots ||
			globalCount + needed.length > L.publicationGlobalSlots
		)
			return { status: "full" as const };
		const time = new Date().toISOString();
		for (const eventKind of needed)
			tx.insert(outbox)
				.values({
					id: generateId(),
					...run,
					eventKind,
					dedupeKey: publicationDedupeKey(run, eventKind),
					deliveryId: generateId(),
					createdAt: time,
					updatedAt: time,
				})
				.run();
		return { status: "reserved" as const, logicalRunId: run.logicalRunId };
	}
	function commitIntent(
		intent: PublicationIntent,
		tx?: RuntimeTx,
	): { status: "duplicate" | "committed"; deliveryId: string | null; arrivalSeq: number | null } {
		if (!tx)
			return runAtomicWrite(db, "outbox.commitIntent", (inner) => commitIntent(intent, inner));
		assertRun(intent);
		if (
			intent.logicalRunId.startsWith("legacy:completed:") &&
			!intent.logicalRunId.startsWith(`legacy:completed:${intent.eventKind}:`)
		)
			throw new Error("Legacy completion can only publish its captured outcome");
		if (intent.logicalRunId.startsWith("legacy:unknown:") && intent.eventKind !== "failed")
			throw new Error("Unknown legacy source can only publish failed outcome");
		if (!["started", "completed", "failed", "timed_out", "cancelled"].includes(intent.eventKind))
			throw new Error("Invalid publication event identity");
		if (intent.eventKind !== "started" && isAwaitedTerminal(intent, tx))
			return { status: "duplicate", deliveryId: null, arrivalSeq: null };
		const dedupeKey = publicationDedupeKey(intent, intent.eventKind);
		const delivered = tx
			.select({ deliveryId: mailbox.deliveryId, arrivalSeq: mailbox.arrivalSeq })
			.from(mailbox)
			.where(and(eq(mailbox.narratorId, intent.recipientId), eq(mailbox.dedupeKey, dedupeKey)))
			.get();
		if (delivered) return { status: "duplicate" as const, ...delivered };
		const existing = tx
			.select()
			.from(outbox)
			.where(and(runWhere(intent), eq(outbox.eventKind, intent.eventKind)))
			.get();
		if (existing && existing.state !== "reserved")
			return {
				status: "duplicate" as const,
				deliveryId: existing.deliveryId,
				arrivalSeq: existing.arrivalSeq,
			};
		// Existing event receipts win over regenerated summaries or result projections on retries.
		if (intent.logicalRunId.startsWith("legacy:unknown:"))
			intent = { ...intent, summary: LEGACY_UNKNOWN_BASH_FAILURE_SUMMARY };
		boundedJson(intent, L.publicationBytes);
		if (!intent.resultRef || Buffer.byteLength(intent.resultRef) > 512)
			throw new Error("Result reference required");
		const slot =
			existing ??
			tx
				.select()
				.from(outbox)
				.where(
					and(runWhere(intent), eq(outbox.eventKind, "terminal"), eq(outbox.state, "reserved")),
				)
				.get();
		const recipientExists = tx
			.select({ id: narrators.id })
			.from(narrators)
			.where(eq(narrators.id, intent.recipientId))
			.get();
		// Recipient deletion cascades its Await authority. A delayed publisher whose
		// consumed slot is gone must still be harmless after that lifetime boundary.
		if (!slot && !recipientExists && intent.eventKind !== "started")
			return { status: "duplicate", deliveryId: null, arrivalSeq: null };
		if (!slot || (intent.eventKind === "started" && slot.eventKind !== "started"))
			throw new Error("Publication requires a startup reservation");
		// A reserved slot can be marked undeliverable without revoking the running producer's
		// right to commit its terminal result. lastError on a reservation is only set by failRecipient.
		const recipientFailure =
			slot.lastError ?? (recipientExists ? null : "Recipient permanently deleted");
		if (!recipientFailure && !initializeLegacyMailbox(tx, intent.recipientId))
			throw new Error("Legacy mailbox initialization requires another page");
		const arrivalSeq = recipientFailure ? null : allocateArrivalSequence(tx, intent.recipientId);
		tx.update(outbox)
			.set({
				eventKind: intent.eventKind,
				state: recipientFailure ? "failed" : "pending",
				lastError: recipientFailure,
				arrivalSeq,
				resultRef: intent.resultRef,
				summary: intent.summary,
				dedupeKey,
				passive: intent.passive === true,
				updatedAt: new Date().toISOString(),
			})
			.where(and(eq(outbox.id, slot.id), eq(outbox.state, "reserved")))
			.run();
		// An early terminal failure may never have emitted started; its unused capacity must not leak.
		// Already-committed started events remain pending and retain their earlier arrival order.
		if (intent.eventKind !== "started")
			tx.delete(outbox)
				.where(and(runWhere(intent), eq(outbox.eventKind, "started"), eq(outbox.state, "reserved")))
				.run();
		return { status: "committed" as const, deliveryId: slot.deliveryId, arrivalSeq };
	}
	function transferNext(
		recipientId: string,
		producerKind: NoticeKind,
		tx?: RuntimeTx,
	): { status: "empty" | "full" | "transferred" | "recipient_failed"; deliveryId?: string } {
		if (!tx)
			return runAtomicWrite(db, "outbox.transferNext", (inner) =>
				transferNext(recipientId, producerKind, inner),
			);
		const row = tx
			.select()
			.from(outbox)
			.where(
				and(
					eq(outbox.recipientId, recipientId),
					eq(outbox.producerKind, producerKind),
					eq(outbox.state, "pending"),
				),
			)
			.orderBy(asc(outbox.arrivalSeq))
			.limit(1)
			.get();
		if (!row) return { status: "empty" };
		// Move a retired Agent event to a negative mailbox receipt: no model/UI body,
		// no wake, and no permanent reservation against Bash/transfer capacity.
		const retired = producerKind === "agent";
		const recipient = tx
			.select({ id: narrators.id })
			.from(narrators)
			.where(eq(narrators.id, recipientId))
			.get();
		if (!recipient) {
			tx.update(outbox)
				.set({
					state: "failed",
					lastError: "Recipient permanently deleted",
					updatedAt: new Date().toISOString(),
				})
				.where(eq(outbox.id, row.id))
				.run();
			return { status: "recipient_failed", deliveryId: row.deliveryId };
		}
		const duplicate = tx
			.select({ id: mailbox.id })
			.from(mailbox)
			.where(and(eq(mailbox.narratorId, recipientId), eq(mailbox.dedupeKey, row.dedupeKey)))
			.get();
		if (!duplicate) {
			if (!retired && !mailboxHasCapacity(tx, recipientId, "task_notice", producerKind))
				return { status: "full" };
			if (row.arrivalSeq == null) throw new Error("Pending event has no arrival sequence");
			const metadataJson = retired
				? null
				: boundedJson(
						{
							producerKind,
							taskId: row.taskId,
							logicalRunId: row.logicalRunId,
							eventKind: row.eventKind,
							resultRef: row.resultRef,
							...(row.passive ? { passive: true } : {}),
						},
						L.publicationBytes,
					);
			tx.insert(mailbox)
				.values({
					id: generateId(),
					narratorId: recipientId,
					kind: "task_notice",
					noticeKind: producerKind,
					text: retired ? "" : (row.summary ?? ""),
					...(retired
						? { state: "cancelled" as const, lastError: RETIRED_AGENT_NOTICE_REASON }
						: {}),
					metadataJson,
					sourceKey: row.dedupeKey,
					dedupeKey: row.dedupeKey,
					deliveryId: row.deliveryId,
					recipientMessageId: generateId(),
					arrivalSeq: row.arrivalSeq,
					seq: row.arrivalSeq,
					byteSize: retired ? 0 : Buffer.byteLength(row.summary ?? ""),
					projectedByteSize: retired
						? 0
						: Buffer.byteLength(row.summary ?? "") + Buffer.byteLength(metadataJson ?? ""),
					bufferedAt: row.createdAt,
					updatedAt: new Date().toISOString(),
				})
				.run();
		}
		// Dedupe authority moves to mailbox, including cancelled/deleted negative receipts.
		tx.delete(outbox).where(eq(outbox.id, row.id)).run();
		return { status: "transferred", ...(retired ? {} : { deliveryId: row.deliveryId }) };
	}
	/** Invoke in the same start-admission transaction as reserveRunSlots. */
	function persistLogicalRun(
		narratorId: string,
		options: { resumeRunId?: string } = {},
		tx?: RuntimeTx,
	): string {
		if (!tx)
			return runAtomicWrite(db, "outbox.persistLogicalRun", (inner) =>
				persistLogicalRun(narratorId, options, inner),
			);
		const row = tx
			.select({ logicalRunId: narrators.logicalRunId })
			.from(narrators)
			.where(eq(narrators.id, narratorId))
			.get();
		if (!row) throw new Error("Runtime narrator does not exist");
		if (options.resumeRunId) {
			if (row.logicalRunId !== options.resumeRunId) throw new Error("Stale logical run recovery");
			return options.resumeRunId;
		}
		const logicalRunId = generateId();
		tx.update(narrators).set({ logicalRunId }).where(eq(narrators.id, narratorId)).run();
		return logicalRunId;
	}
	/** Caller has finalized a run that will emit no further events (e.g. foreground without detach). */
	function releaseUnusedRunSlots(run: PublicationRun, tx?: RuntimeTx): number {
		if (!tx)
			return runAtomicWrite(db, "outbox.releaseUnusedRunSlots", (inner) =>
				releaseUnusedRunSlots(run, inner),
			);
		assertRun(run);
		return tx
			.delete(outbox)
			.where(and(runWhere(run), eq(outbox.state, "reserved")))
			.returning({ id: outbox.id })
			.all().length;
	}
	/** The delivery timer runs this after every wake and publication; compiled once. */
	const readPendingPage = readQueryTemplate(
		(value) =>
			db
				.select({
					id: outbox.id,
					recipientId: outbox.recipientId,
					producerKind: outbox.producerKind,
					logicalRunId: outbox.logicalRunId,
					arrivalSeq: outbox.arrivalSeq,
				})
				.from(outbox)
				.where(and(eq(outbox.state, "pending"), gt(outbox.id, value<string>("afterId"))))
				.orderBy(asc(outbox.id))
				.limit(value<number>("limit")),
		db,
	);
	return {
		reserveRunSlots,
		consumeAwaitedTerminal,
		isAwaitedTerminal,
		hasReservedTerminalSlot,
		hasReservedSlotFor,
		readRunPublicationState,
		commitIntent,
		transferNext,
		persistLogicalRun,
		releaseUnusedRunSlots,
		registerLegacyRunningRunSlots,
		registerLegacyUnknownBashFailure,
		registerLegacyCompletedRunSlots,
		async listPending(options: { afterId?: string; limit?: number } & RuntimeReadOptions = {}) {
			const { afterId, limit, ...readOptions } = options;
			return readPendingPage(
				{
					// Every id sorts after the empty string, so the first page needs no query of its own.
					afterId: afterId ?? "",
					limit: Math.min(Math.max(limit ?? L.pageSize, 1), L.pageSize) + 1,
				},
				{ ...readOptions, executionPolicy: "worker-required", maxRows: L.pageSize + 1 },
			);
		},
		/** Fail actual events, but preserve running tasks' reserved capacity until their result commits. */
		failRecipient(recipientId: string, reason: string) {
			return runAtomicWrite(db, "outbox.failRecipient", (tx) => {
				const rows = tx
					.select({ id: outbox.id, state: outbox.state })
					.from(outbox)
					.where(
						and(
							eq(outbox.recipientId, recipientId),
							or(
								eq(outbox.state, "pending"),
								and(eq(outbox.state, "reserved"), isNull(outbox.lastError)),
							),
						),
					)
					.limit(L.pageSize)
					.all();
				for (const row of rows)
					tx.update(outbox)
						.set({
							state: row.state === "reserved" ? "reserved" : "failed",
							lastError: boundedError(reason) || "Recipient permanently unavailable",
							updatedAt: new Date().toISOString(),
						})
						.where(eq(outbox.id, row.id))
						.run();
				return rows.length;
			});
		},
		/** Reclaim failed notices only after their source is no longer replayable; never evict a live slot. */
		collectFailed(ids: string[], canForget: (id: string, tx: RuntimeTx) => boolean) {
			return runAtomicWrite(db, "outbox.collectFailed", (tx) => {
				let deleted = 0;
				for (const id of ids.slice(0, L.pageSize))
					if (canForget(id, tx) === true)
						deleted += tx
							.delete(outbox)
							.where(and(eq(outbox.id, id), eq(outbox.state, "failed")))
							.returning({ id: outbox.id })
							.all().length;
				return deleted;
			});
		},
	};
}
