import {
	BACKGROUND_TASK_ACTIVE_LIMIT,
	BACKGROUND_TASK_DELTA_MAX_REMOVE_IDS,
	BACKGROUND_TASK_LIST_MAX_PAGE_SIZE,
	BACKGROUND_TASK_LIST_OUTPUT_PREVIEW_CHARS,
	BACKGROUND_TASK_LIST_PAGE_SIZE,
	type BackgroundTaskActiveCounts,
	type BackgroundTaskKind,
	type BackgroundTaskListDelta,
	type BackgroundTaskListItem,
	type BackgroundTaskListPage,
	type BackgroundTaskType,
	compareBackgroundTaskListItemsDesc,
	isBackgroundTaskActiveStatus,
} from "@shared/background-task-list";
import type { ToolProgressPayload } from "@shared/tool-progress";
import { formatWatchTarget, parseWatchCommand, type WatchTargetType } from "@shared/watch-command";
import {
	and,
	asc,
	type Column,
	desc,
	eq,
	exists,
	getTableColumns,
	gt,
	inArray,
	isNull,
	like,
	lt,
	ne,
	notExists,
	notInArray,
	or,
	type SQLWrapper,
	sql,
} from "drizzle-orm";
import { db } from "../db";
import {
	backgroundTasks,
	deviceTransferTasks,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	narratorTurns,
} from "../db/schema";
import { type ReadQueryOptions, readQuery, readQueryFirst } from "../db/worker-read";
import type { ExecutorSessionBinding } from "../lib/agent/execution/backend";
import { BASH_TOOL_NAME } from "../lib/agent/tool-name";
import type { ToolCallBinding, ToolExecutionTarget } from "../lib/agent/types";
import { narratorTraitsLock } from "../lib/async-mutex";
import { ValidationError } from "../lib/errors";
import { eventBus } from "../lib/event-bus";
import { hotSafe } from "../lib/hot-safe";
import { generateShortId } from "../lib/id";
import { logger } from "../lib/logger";
import { parseSubstatus, parseTraits } from "../lib/narrator-utils";
import { restartHeld, restartResumable } from "../lib/restart-eligibility";
import { addressableTeamMembersWhere, teamMembersWhere } from "../lib/runtime-source";
import { escapeLikeNeedle } from "../lib/sql-like";
import {
	type RunBindingInput,
	type RunDeliverTo,
	readRuntimeRegistrationColumn,
} from "../lib/validators/runtime-registration";
import type { RuntimeTx } from "./agent-runtime/mailbox-types";
import type { PgStaleTaskRow } from "./agent-runtime/postgres-runtime-publication";
import {
	getRuntimePublicationService,
	type PublicationEvent,
	type PublicationRun,
	publicationEvent,
	runtimePublication,
	taskPublicationRun,
} from "./agent-runtime/publication";
import { RuntimeReadConflictError } from "./agent-runtime/read-conflict";
import { resolveRuntimeQueueBackend } from "./agent-runtime/runtime-queue-port";
import { runAtomicWrite } from "./agent-runtime/runtime-write";
import { BackgroundBashLifecycle } from "./background-bash-lifecycle";
import { discardBackgroundBashResult, prepareBackgroundBashResult } from "./background-bash-result";
import { backgroundOccupancyStore } from "./background-occupancy-store";
import { TRANSFER_RESTART_PAUSE_NOTICE } from "./device-transfer-task-store";
import {
	observeAgentTask,
	type ParentRecoveryTurn,
	type RestartNarrator,
	type ResumeSubagent,
} from "./recovery-observation";
import { TERMINAL_WATCH_COMMAND_PREFIX, WATCH_COMMAND_PREFIX } from "./terminal-watch-constants";
import {
	type RestartWatchRow,
	type ResumableWatchTarget,
	restartResumableWatch,
	restartWatchPrincipal,
} from "./watch-restart";

// Only claim what the watch itself did: the restart's own shutdown may have ended
// the target (direct-mode terminals, unprotected bash/agent runs).
export const TERMINAL_WATCH_RESTART_NOTICE =
	"Observation interrupted by server restart. The watch did not stop the target, but the restart may have; check the target's status before observing again.";

type RecoveryReadOptions = Pick<ReadQueryOptions, "signal" | "deadlineAt" | "timeoutMs">;

/** A lifecycle watch row restart recovery leaves running for re-attachment. */
interface DeferredRestartWatch {
	task: RestartTaskObservation;
	row: RestartWatchRow;
	target: ResumableWatchTarget;
}

function taskReadOptions(options: RecoveryReadOptions = {}, maxRows = 10_000): ReadQueryOptions {
	return {
		signal: options.signal,
		deadlineAt: options.deadlineAt,
		timeoutMs: options.timeoutMs,
		executionPolicy: "worker-required",
		maxRows,
	};
}

function recoveryText(value: SQLWrapper) {
	// Preserve stored UTF-8 BOMs through Bun's SQLite text decoding.
	return sql<string | null>`CASE WHEN ${value} IS NULL THEN NULL ELSE 'x' || ${value} END`.mapWith(
		(text: string | null) => (text === null ? null : text.slice(1)),
	);
}

const RESTART_TASK_COLUMNS = {
	id: backgroundTasks.id,
	type: backgroundTasks.type,
	parentNarratorId: backgroundTasks.parentNarratorId,
	subagentNarratorId: backgroundTasks.subagentNarratorId,
	logicalRunId: backgroundTasks.logicalRunId,
	toolCallId: backgroundTasks.toolCallId,
	executionAttempt: backgroundTasks.executionAttempt,
	command: recoveryText(
		sql`substr(${backgroundTasks.command}, 1, ${Math.max(TERMINAL_WATCH_COMMAND_PREFIX.length, WATCH_COMMAND_PREFIX.length)})`,
	),
	backgroundKind: backgroundTasks.backgroundKind,
};
type RestartTaskObservation = Omit<
	Pick<BackgroundTaskRecord, keyof typeof RESTART_TASK_COLUMNS>,
	"type" | "backgroundKind" | "command"
> & {
	type: string;
	backgroundKind?: string;
	command?: string | null;
};

/** The publication event a settled task publishes; `started` is never a settlement. */
function settledPublicationEvent(status: string): Exclude<PublicationEvent, "started"> {
	const eventKind = publicationEvent(status);
	return eventKind === "started" ? "failed" : eventKind;
}

/** The narrator facts restart recovery needs beside one scanned background task row. */
interface StaleNarratorCheckpoint {
	id: string;
	status: string;
	logicalRunId: string | null;
	backgroundCompletedAt: string | null;
	substatus: string | null;
	lastMessageAt: string | null;
}
function observeRestartTask(task: BackgroundTaskRecord): RestartTaskObservation {
	let command = task.command ?? null;
	if (command !== null) {
		let prefix = "";
		let length = 0;
		for (const character of command) {
			if (length++ === Math.max(TERMINAL_WATCH_COMMAND_PREFIX.length, WATCH_COMMAND_PREFIX.length))
				break;
			prefix += character;
		}
		command = prefix;
	}
	return {
		...task,
		command,
	};
}
type RestartTerminal = Pick<
	BackgroundTaskRecord,
	"id" | "type" | "parentNarratorId" | "logicalRunId" | "status" | "output"
>;

function assertRestartTask(tx: RuntimeTx, task: RestartTaskObservation): void {
	const current = tx
		.select({ ...RESTART_TASK_COLUMNS, status: backgroundTasks.status })
		.from(backgroundTasks)
		.where(eq(backgroundTasks.id, task.id))
		.limit(1)
		.get();
	if (
		!current ||
		current.status !== "running" ||
		(Object.keys(RESTART_TASK_COLUMNS) as Array<keyof RestartTaskObservation>).some(
			(key) => current[key] !== task[key],
		)
	)
		throw new RuntimeReadConflictError();
}

// === Types ===

export type BackgroundTaskRecord = typeof backgroundTasks.$inferSelect;

export type BackgroundTaskEffectiveStatus =
	| BackgroundTaskRecord["status"]
	| "continued"
	| "child_running"
	| "taken_over";

export interface BackgroundTaskSummary extends BackgroundTaskRecord {
	effectiveStatus: BackgroundTaskEffectiveStatus;
	currentNarratorStatus: string | null;
	activeChildTaskCount: number;
	canCancelActiveWork: boolean;
}

export interface BackgroundTaskTerminalVersion {
	status: Exclude<BackgroundTaskRecord["status"], "running">;
	completedAt: string;
}

export function getBackgroundTaskTerminalVersion(
	task: BackgroundTaskRecord | null | undefined,
): BackgroundTaskTerminalVersion | null {
	if (!task || task.type !== "agent" || task.status === "running" || !task.completedAt) {
		return null;
	}
	return { status: task.status, completedAt: task.completedAt };
}

export function resolveBackgroundTaskEffectiveStatus(input: {
	taskStatus: BackgroundTaskRecord["status"];
	currentNarratorStatus?: string | null;
	currentNarratorIsBackground?: boolean | null;
	currentNarratorBackgroundStatus?: string | null;
	currentNarratorSubstatus?: unknown;
	currentNarratorErrorMessage?: string | null;
	activeChildTaskCount?: number;
}): BackgroundTaskEffectiveStatus {
	if (parseSubstatus(input.currentNarratorSubstatus).includes("taken_over")) return "taken_over";
	if (input.taskStatus === "running") return "running";
	if (input.currentNarratorStatus === "working" || input.currentNarratorStatus === "waiting") {
		return "continued";
	}
	if ((input.activeChildTaskCount ?? 0) > 0) return "child_running";

	if (input.currentNarratorStatus === "idle") {
		const substatus = parseSubstatus(input.currentNarratorSubstatus);
		if (substatus.includes("timeout")) return "timeout";
		if (substatus.includes("unread") || input.currentNarratorBackgroundStatus === "completed") {
			return "completed";
		}
		if (
			substatus.includes("interrupted") ||
			input.currentNarratorBackgroundStatus === "cancelled"
		) {
			return "cancelled";
		}
		if (
			substatus.includes("error") ||
			input.currentNarratorErrorMessage ||
			input.currentNarratorBackgroundStatus === "failed"
		) {
			// Preserve a timeout when the current run itself ended with the timeout
			// marker. A stale timeout row with an ordinary unread/error narrator is
			// still reconciled from the current narrator state below.
			const errorText = input.currentNarratorErrorMessage?.toLowerCase() ?? "";
			if (
				input.taskStatus === "timeout" &&
				(input.currentNarratorIsBackground !== false ||
					substatus.includes("timeout") ||
					errorText.includes("timed out") ||
					errorText.includes("execution timeout"))
			) {
				return "timeout";
			}
			return "failed";
		}
	}

	return input.taskStatus;
}

export interface WaitResult {
	status: string;
	output: string | null;
	terminalResultReceived?: boolean;
	publicationRun?: PublicationRun;
	sourceResultRef?: string;
}

/** Derive the receipt from the SAME row that supplied the terminal output. */
function terminalWaitReceipt(task: {
	id: string;
	type: string;
	parentNarratorId: string;
	logicalRunId: string | null;
}): Pick<WaitResult, "terminalResultReceived" | "publicationRun"> {
	return {
		terminalResultReceived: true,
		...(task.logicalRunId && task.type !== "transfer"
			? { publicationRun: taskPublicationRun(task) }
			: {}),
	};
}

export interface CompletedNotification {
	id: string;
	type: BackgroundTaskType;
	title: string | null;
	alias: string | null;
	status: string;
	outputPreview: string;
	/** Set when the task is a Watch observation: the watched target's type. */
	watch?: WatchTargetType | null;
	/** Initiating user of the completed execution, never inferred from its parent. */
	userId?: string | null;
}

// === Constants ===

const MAX_OUTPUT_BYTES = 512 * 1024; // 512 KB stored in DB
/** Max in-memory output buffer per task (defensive cap — callers should truncate earlier) */
const MAX_MEMORY_OUTPUT_BYTES = 12 * 1024 * 1024; // 12 MB
const PREVIEW_LENGTH = 200;
/**
 * Max chars of `output` returned by the LIST path. The task drawer only shows a
 * preview (frontend caps at 4 000) and fetches full output via the dedicated
 * /output endpoint, so the list must never materialize the full column (up to
 * MAX_OUTPUT_BYTES per row) — that would violate the main-thread perf rule.
 */
const LIST_OUTPUT_PREVIEW_CHARS = BACKGROUND_TASK_LIST_OUTPUT_PREVIEW_CHARS;
/**
 * Hard cap for a single tail read (live buffer or stored column). Tail reads are
 * polled by the task panel while a command runs, so they must stay small and
 * must never join/materialize the whole buffer on the main thread.
 */
export const OUTPUT_TAIL_MAX_CHARS = 20_000;
/**
 * Cap for the "how many rows did I leave out" count reported by the bounded team
 * view.
 *
 * A precise total would be an unbounded `COUNT(*)` over a table that grows with
 * every task the team has ever spawned — exactly the read the bounded view exists
 * to avoid. The cap keeps the scan bounded and the caller reports `500+` rather
 * than pretending to know more.
 */
const TEAM_OMITTED_COUNT_CAP = 500;
/** Auto-cleanup completed tasks older than 30 minutes */
const CLEANUP_RETENTION_MS = 30 * 60_000;
/** Run cleanup at most once per 5 minutes */
const CLEANUP_INTERVAL_MS = 5 * 60_000;

/**
 * Identifies THIS server process to task-list clients.
 *
 * List versions are per-process counters rather than persisted columns: their
 * only job is to tell a client whether the deltas it received form an unbroken
 * chain since the page it holds. Persisting them would add a SQLite write to
 * every status transition to answer a question that does not survive a restart
 * anyway. After a restart the epoch differs, which the client reads as "drop
 * everything and refetch" — the same conclusion, without the writes.
 *
 * `hotSafe` so a dev-server hot reload cannot mint a new epoch (and thus force
 * every open panel to refetch) while the sockets stay up.
 */
export const BACKGROUND_TASK_LIST_EPOCH = hotSafe("narrafork:bg-task:listEpoch", () =>
	generateShortId(),
);

/**
 * Max parents tracked in the list-version map.
 *
 * Eviction loses a parent's version, so its next broadcast restarts at 1. A
 * client holding a higher version therefore sees the counter go BACKWARDS, which
 * `applyBackgroundTaskDelta` treats as `version-reset` → refetch: one extra HTTP
 * request, never a silently stale list. That client-side branch is what makes
 * eviction safe — if a lower version were dismissed as a duplicate instead, every
 * later frame would be dropped too and the panel would freeze with no signal.
 */
const MAX_TRACKED_LIST_VERSIONS = 500;
const SLOW_READ_MS = 250;
const SLOW_READ_INTERVAL_MS = 60_000;
type ReadPath = "page" | "legacy-snapshot" | "team-bash" | "summaries";
type ReadObservation = Record<string, number | boolean>;

function readClock(): number {
	try {
		return performance.now();
	} catch {
		return 0;
	}
}

function readMetric(
	observation: ReadObservation | undefined,
	field: string,
	value: number | boolean,
) {
	try {
		if (observation)
			observation[field] =
				typeof value === "boolean"
					? value
					: Math.min(1_000_000_000, Math.max(0, Math.round(value) || 0));
	} catch {}
}

async function readStage<T>(
	observation: ReadObservation | undefined,
	field: string,
	work: () => T | PromiseLike<T>,
): Promise<T> {
	const started = readClock();
	try {
		return await work();
	} finally {
		readMetric(observation, field, Number(observation?.[field] ?? 0) + readClock() - started);
	}
}

function readSync<T>(observation: ReadObservation | undefined, field: string, work: () => T): T {
	const started = readClock();
	try {
		return work();
	} finally {
		readMetric(observation, field, Number(observation?.[field] ?? 0) + readClock() - started);
	}
}

/**
 * Truncate a string so that its UTF-8 byte length does not exceed `maxBytes`.
 * Uses TextEncoder to measure actual byte length and binary-searches for the
 * correct character boundary. Falls back to a conservative estimate for speed.
 */
function toWaitStatus(status: string): string {
	return status === "timeout" ? "timed_out" : status;
}

/**
 * Whether a row's own status means there is still work a cancel could stop.
 *
 * `paused` is included: the owning `device_transfer_tasks` row accepts `cancel`
 * from `paused` (it discards the resume checkpoint), so reporting a paused
 * transfer as uncancellable would hide an action the backend supports and leave
 * the user with a stuck card and no way to discard it.
 */
function isCancellableTaskStatus(status: string): boolean {
	return status === "running" || status === "paused";
}

function truncateToBytes(str: string, maxBytes: number): string {
	const encoder = new TextEncoder();
	const encoded = encoder.encode(str);
	if (encoded.byteLength <= maxBytes) return str;
	// Decode the truncated bytes back to a string, which automatically
	// handles multi-byte character boundaries (incomplete sequences are dropped).
	const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
	return decoder.decode(encoded.slice(0, maxBytes));
}

// === List paging ===

/** Opaque page cursor: the `(createdAt, id)` coordinate of the last row served. */
export interface BackgroundTaskListCursor {
	createdAt: string;
	id: string;
}

export function encodeBackgroundTaskListCursor(cursor: BackgroundTaskListCursor): string {
	return Buffer.from(JSON.stringify(cursor), "utf-8").toString("base64url");
}

export function decodeBackgroundTaskListCursor(
	raw: string | undefined | null,
): BackgroundTaskListCursor | undefined {
	if (!raw) return undefined;
	try {
		const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf-8")) as {
			createdAt?: unknown;
			id?: unknown;
		};
		if (
			typeof parsed.createdAt !== "string" ||
			!parsed.createdAt ||
			typeof parsed.id !== "string" ||
			!parsed.id
		) {
			throw new Error("invalid cursor payload");
		}
		return { createdAt: parsed.createdAt, id: parsed.id };
	} catch {
		throw new ValidationError("Invalid background task list cursor");
	}
}

function clampListLimit(limit: number | undefined): number {
	if (limit == null || !Number.isFinite(limit)) return BACKGROUND_TASK_LIST_PAGE_SIZE;
	return Math.min(Math.max(Math.trunc(limit), 1), BACKGROUND_TASK_LIST_MAX_PAGE_SIZE);
}

/**
 * `(createdAt, id) < cursor` in descending order.
 *
 * Written as an explicit tuple comparison rather than `createdAt < x` alone
 * because ISO timestamps collide freely — several tasks created inside the same
 * millisecond are routine, and a timestamp-only cursor would skip every sibling
 * after the first when a page boundary landed in the middle of such a group.
 */
function listCursorCondition(cursor: BackgroundTaskListCursor, createdAt: Column, id: Column) {
	return or(
		lt(createdAt, cursor.createdAt),
		and(eq(createdAt, cursor.createdAt), lt(id, cursor.id)),
	);
}

/**
 * Cut a list preview and report whether it was cut.
 *
 * The SQL side already fetched `LIST_OUTPUT_PREVIEW_CHARS + 1` chars, so the
 * extra char is exactly the signal that more exists — that is why the query asks
 * for one more than it intends to serve.
 */
function toListPreview(output: string | null | undefined): {
	preview: string | null;
	truncated: boolean;
} {
	if (!output) return { preview: null, truncated: false };
	if (output.length <= LIST_OUTPUT_PREVIEW_CHARS) return { preview: output, truncated: false };
	return { preview: `${output.slice(0, LIST_OUTPUT_PREVIEW_CHARS)}…`, truncated: true };
}

// === Service ===

/** SQLite and PostgreSQL disagree on negative substr offsets; use an explicit positive tail. */
function boundedOutputTail(column: Column, limit: number) {
	return sql<
		string | null
	>`substr(${column}, case when length(${column}) > ${limit} then length(${column}) - ${limit} + 1 else 1 end, ${limit})`;
}

class BackgroundTaskService {
	private slowReads = new Map<ReadPath, { at: number; suppressed: number }>();

	resetReadTimingForTests(): void {
		this.slowReads.clear();
	}

	private async observeRead<T>(
		path: ReadPath,
		work: (observation: ReadObservation) => Promise<T>,
	): Promise<T> {
		const observation: ReadObservation = { returnedRows: 0 };
		const started = readClock();
		let failed = false;
		let errorName = "Error";
		try {
			return await work(observation);
		} catch (error) {
			failed = true;
			try {
				errorName =
					error instanceof Error &&
					[
						"Error",
						"TypeError",
						"RangeError",
						"SyntaxError",
						"ReferenceError",
						"URIError",
						"EvalError",
						"AggregateError",
					].includes(error.name)
						? error.name
						: "Error";
			} catch {}
			throw error;
		} finally {
			try {
				const now = readClock();
				if (now - started >= SLOW_READ_MS) {
					const previous = this.slowReads.get(path);
					if (previous && now - previous.at < SLOW_READ_INTERVAL_MS) {
						previous.suppressed = Math.min(1_000_000_000, previous.suppressed + 1);
					} else {
						readMetric(observation, "elapsedMs", now - started);
						this.slowReads.set(path, { at: now, suppressed: 0 });
						logger.warn("Slow background task read", {
							path,
							...observation,
							failed,
							...(failed ? { errorName } : {}),
							suppressed: previous?.suppressed ?? 0,
						});
					}
				}
			} catch {}
		}
	}

	private bashLifecycle = hotSafe(
		"narrafork:bg-task:bash-lifecycle",
		() => new BackgroundBashLifecycle(),
	);
	/** Abort controllers for running tasks (bash process abort, agent loop abort) */
	private abortControllers: Map<string, AbortController>;
	/** Kill handlers for bash processes (sends SIGTERM/SIGKILL) */
	private killHandlers: Map<string, () => void>;
	/** Collectors whose process outlives this server: detached, not killed, on shutdown. */
	private shutdownDetaches = new Map<string, () => void>();
	/** In-memory output chunk buffers for streaming bash output (joined on read) */
	private outputChunks: Map<string, string[]>;
	/** Accumulated byte length per task (for enforcing MAX_MEMORY_OUTPUT_BYTES) */
	private outputByteCounts: Map<string, number>;
	/** Cached parentNarratorId per task (avoids DB lookup in appendOutput) */
	private parentNarratorCache: Map<string, string>;
	/** Last time cleanupCompleted was run */
	private lastCleanupAt: number;
	/** Throttle timers for WS output broadcasts (taskId → timer) */
	private outputBroadcastTimers: Map<string, ReturnType<typeof setTimeout>>;
	/** Terminal Agent task rows currently being continued in the foreground. */
	private activeAgentContinuations: Set<string>;
	/**
	 * Monotonic list version per parent narrator. Insertion-ordered and bounded by
	 * MAX_TRACKED_LIST_VERSIONS; see that constant for why eviction is safe.
	 */
	private listVersions: Map<string, number>;
	/** Cached broadcastToNarrator reference (lazy-loaded once) */
	private _broadcastFn:
		| ((id: string, msg: import("../websocket/narrator-ws-types").NarratorServerMessage) => void)
		| null;
	/** Cached in-process liveness probe (lazy-loaded once; see getLivenessFn). */
	private _livenessFn: ((narratorId: string) => boolean) | null;

	constructor() {
		this.abortControllers = hotSafe(
			"narrafork:bg-task:abortControllers",
			() => new Map<string, AbortController>(),
		);
		this.killHandlers = hotSafe(
			"narrafork:bg-task:killHandlers",
			() => new Map<string, () => void>(),
		);
		this.outputChunks = hotSafe(
			"narrafork:bg-task:outputChunks",
			() => new Map<string, string[]>(),
		);
		this.outputByteCounts = hotSafe(
			"narrafork:bg-task:outputByteCounts",
			() => new Map<string, number>(),
		);
		this.parentNarratorCache = hotSafe(
			"narrafork:bg-task:parentNarratorCache",
			() => new Map<string, string>(),
		);
		this.lastCleanupAt = 0;
		this.outputBroadcastTimers = hotSafe(
			"narrafork:bg-task:outputBroadcastTimers",
			() => new Map<string, ReturnType<typeof setTimeout>>(),
		);
		this.activeAgentContinuations = hotSafe(
			"narrafork:bg-task:activeAgentContinuations",
			() => new Set<string>(),
		);
		this.listVersions = hotSafe("narrafork:bg-task:listVersions", () => new Map<string, number>());
		this._broadcastFn = null;
		this._livenessFn = null;
		backgroundOccupancyStore.subscribe("background-task-list", (_parentIds, metadata) => {
			for (const parentId of metadata.listChangedParentIds) {
				void this.broadcastListDelta(parentId, { invalidate: true }).catch((error) => {
					logger.warn("Failed to broadcast maintained background occupancy", {
						parentNarratorId: parentId,
						error: String(error),
					});
				});
			}
		});
		runtimePublication.setLegacyRuntimeAdmissionReader("bash", (source) => {
			if (!this.abortControllers.has(source.taskId) && !this.killHandlers.has(source.taskId))
				return undefined;
			const task = db
				.select({
					parentNarratorId: backgroundTasks.parentNarratorId,
					startedAt: backgroundTasks.startedAt,
				})
				.from(backgroundTasks)
				.where(eq(backgroundTasks.id, source.taskId))
				.get();
			if (!task || task.parentNarratorId !== source.recipientId) return undefined;
			return { ...source, startedAtMs: Date.parse(task.startedAt) };
		});
	}

	// ── List version / delta broadcast ──────────────────────────────────

	/** Current list version for a parent (0 = nothing broadcast in this process yet). */
	getListVersion(parentNarratorId: string): number {
		return this.listVersions.get(parentNarratorId) ?? 0;
	}

	/** Reset the tracked versions. Test-only — production relies on the epoch. */
	resetListVersionsForTests(): void {
		this.listVersions.clear();
		backgroundOccupancyStore.resetForTests();
	}

	/**
	 * Install a broadcast sink directly. Test-only.
	 *
	 * `getBroadcastFn` lazily imports `narrator-ws` and CACHES the result, so with
	 * `mock.module` the first resolution wins for the whole process — two test files
	 * mocking that module observe each other's sink depending on execution order.
	 * Injecting here removes the ordering dependency. Pass null to restore the
	 * lazy-import behaviour.
	 */
	setBroadcastFnForTests(
		fn:
			| ((id: string, msg: import("../websocket/narrator-ws-types").NarratorServerMessage) => void)
			| null,
	): void {
		this._broadcastFn = fn;
	}

	private bumpListVersion(parentNarratorId: string): number {
		const next = (this.listVersions.get(parentNarratorId) ?? 0) + 1;
		// Re-insert so the map stays insertion-ordered by recency of use, which is
		// what makes the eviction below drop the least recently active parent.
		this.listVersions.delete(parentNarratorId);
		this.listVersions.set(parentNarratorId, next);
		while (this.listVersions.size > MAX_TRACKED_LIST_VERSIONS) {
			const oldest = this.listVersions.keys().next();
			if (oldest.done) break;
			this.listVersions.delete(oldest.value);
		}
		return next;
	}

	/**
	 * Push an incremental list update to the parent's subscribers.
	 *
	 * Every caller goes through here rather than broadcasting directly, so the
	 * version bump and the frame can never disagree: a bumped version whose frame
	 * was dropped would leave every client permanently one behind, and each would
	 * then refetch on every subsequent delta.
	 */
	private broadcastListDelta(
		parentNarratorId: string,
		delta: Omit<BackgroundTaskListDelta, "listEpoch" | "version" | "activeCount">,
	): Promise<void> {
		if (this.bashLifecycle.isStopped) return Promise.resolve();
		return this.bashLifecycle.trackTerminal(
			this.readAndBroadcastListDelta(parentNarratorId, delta),
		);
	}

	private async readAndBroadcastListDelta(
		parentNarratorId: string,
		delta: Omit<BackgroundTaskListDelta, "listEpoch" | "version" | "activeCount">,
	): Promise<void> {
		// Recovery can mutate tasks before the explicit startup rebuild. Its
		// subscriber publishes the baseline afterwards; never bootstrap from a frame.
		if (!backgroundOccupancyStore.isReady) return;
		const fn = await this.getBroadcastFn();
		if (!fn) return;
		let counts: BackgroundTaskActiveCounts;
		try {
			counts = await this.countActiveKindsByParent(parentNarratorId);
		} catch (err) {
			this.bashLifecycle.markFailed();
			logger.warn("Failed to count active background tasks for list delta", {
				parentNarratorId,
				error: err instanceof Error ? err.message : String(err),
			});
			// Unknown is not zero: preserve the last known occupancy and version.
			return;
		}
		fn(parentNarratorId, {
			type: "background_task_list_delta",
			narratorId: parentNarratorId,
			listEpoch: BACKGROUND_TASK_LIST_EPOCH,
			version: this.bumpListVersion(parentNarratorId),
			...counts,
			...delta,
		});
		// Separate tiny frame for count-only consumers (sidebar badges, narrator
		// list): they filter by message type client-side and should not have to
		// parse full delta payloads. Same delivery scope as the delta itself.
		fn(parentNarratorId, {
			type: "background_task_count_changed",
			narratorId: parentNarratorId,
			activeBackgroundTaskCount: counts.activeCount,
			activeBackgroundWorkCount: counts.activeWorkCount,
			activeBackgroundServiceCount: counts.activeServiceCount,
		});
		// The maintenance subscriber invalidates affected old/new ancestors once
		// per published batch; row frames must not walk or refresh them again.
	}

	/**
	 * Broadcast the current state of one row. Reads the row back from the DB so
	 * the frame carries exactly what a fresh page would, including the derived
	 * `effectiveStatus` — a delta that disagreed with the paged endpoint would
	 * make the panel flip between two answers depending on which arrived last.
	 */
	private async broadcastTaskUpsert(parentNarratorId: string, taskId: string): Promise<void> {
		try {
			// Callers may supply either the task id or its subagent narrator id.
			// Prefer a direct task match, and keep both lookups in the requested parent.
			let [unified] = await this.listItemsByIds(parentNarratorId, [taskId]);
			if (!unified) {
				const projection = await readQueryFirst(
					db
						.select({ id: backgroundTasks.id })
						.from(backgroundTasks)
						.where(
							and(
								eq(backgroundTasks.parentNarratorId, parentNarratorId),
								eq(backgroundTasks.type, "agent"),
								eq(backgroundTasks.subagentNarratorId, taskId),
							),
						)
						.limit(1),
					taskReadOptions({}, 1),
				);
				if (projection) {
					[unified] = await this.listItemsByIds(parentNarratorId, [projection.id]);
				}
			}
			const item =
				unified ?? (await this.listLegacyRows(parentNarratorId, { ids: [taskId], limit: 1 }))[0];
			if (!item) {
				await this.broadcastListDelta(parentNarratorId, { removeIds: [taskId] });
				return;
			}
			await this.broadcastListDelta(parentNarratorId, { upsert: item });
		} catch (err) {
			this.bashLifecycle.markFailed();
			logger.warn("Failed to broadcast background task list delta", {
				parentNarratorId,
				taskId,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	/** Fire-and-forget wrapper for the synchronous mark* paths. */
	private queueTaskUpsert(parentNarratorId: string, taskId: string): void {
		if (this.bashLifecycle.isStopped) return;
		backgroundOccupancyStore.refreshTask(taskId);
		if (backgroundOccupancyStore.isReady) {
			this.bashLifecycle.trackTerminal(this.broadcastTaskUpsert(parentNarratorId, taskId));
		}
	}

	/**
	 * Push live byte progress for a transfer's projection row.
	 *
	 * Bypasses `broadcastListDelta` deliberately — see BackgroundTaskProgressFrame.
	 * Two costs are avoided: bumping the ordered version (where a dropped frame
	 * forces a full page refetch) and the `countActiveByParent` query that every
	 * delta performs. At ~2 frames/s per active transfer both would be paid
	 * continuously for a value that is self-correcting.
	 *
	 * Silently does nothing when no projection exists (an admin transfer from the
	 * devices page), which is the same no-op the rest of this path takes.
	 */
	async broadcastTransferProgress(
		transferTaskId: string,
		progress: ToolProgressPayload,
	): Promise<void> {
		const row = await this.getByTransferTaskId(transferTaskId);
		if (!row) return;
		const fn = await this.getBroadcastFn();
		if (!fn) return;
		fn(row.parentNarratorId, {
			type: "background_task_progress",
			narratorId: row.parentNarratorId,
			listEpoch: BACKGROUND_TASK_LIST_EPOCH,
			taskId: row.id,
			progress,
		});
	}

	/**
	 * Push a delta for a row whose STORED state did not change, but whose derived
	 * `effectiveStatus` did.
	 *
	 * `continued` and `child_running` are computed from narrator/runtime state, not
	 * from the task row, so a subagent resumed by hand produces no write here and
	 * therefore no delta. The list is purely delta-driven (there is deliberately no
	 * poll left to paper over a missing frame), so without this the panel keeps
	 * rendering the row's last stored status — a taken-over task reads "cancelled"
	 * for the entire manual continuation.
	 *
	 * Accepts a task id or subagent narrator id; the broadcaster resolves the latter
	 * to its agent projection within this parent before publishing the row.
	 *
	 * Exposed rather than left private because the caller that knows a continuation
	 * started/ended is the subagent runner, and the alternative (having the runner
	 * touch the row just to trigger a broadcast) would overwrite the terminal
	 * version guard `finalizeResumedAgentTask` relies on.
	 */
	notifyDerivedStatusChanged(parentNarratorId: string, taskId: string): void {
		backgroundOccupancyStore.refreshNarrator(taskId);
		this.queueTaskUpsert(parentNarratorId, taskId);
	}

	// ── Create ──────────────────────────────────────────────────────────

	/**
	 * Validate a background bash binding against `narratorToolCalls`. Shared by
	 * the SQLite transaction path and the PG pre-flight path.
	 */
	private validateBashBinding(
		opts: {
			parentNarratorId: string;
			toolUseId?: string;
			executionTarget?: ToolExecutionTarget;
		},
		binding: ToolCallBinding,
	): void {
		const source = db
			.select({
				narratorId: narratorToolCalls.narratorId,
				toolName: narratorToolCalls.toolName,
				toolUseId: narratorToolCalls.toolUseId,
				status: narratorToolCalls.status,
				executionIdentityVersion: narratorToolCalls.executionIdentityVersion,
				executionOriginToolCallId: narratorToolCalls.executionOriginToolCallId,
				isFileHistoryCheckpoint: narratorToolCalls.isFileHistoryCheckpoint,
				executionAttempt: narratorToolCalls.executionAttempt,
				executionStartedAt: narratorToolCalls.executionStartedAt,
				executionDeviceId: narratorToolCalls.executionDeviceId,
				executionCwd: narratorToolCalls.executionCwd,
				executionPathFlavor: narratorToolCalls.executionPathFlavor,
				runtimeGeneration: narratorToolCalls.runtimeGeneration,
			})
			.from(narratorToolCalls)
			.where(eq(narratorToolCalls.id, binding.toolCallId))
			.limit(1)
			.get();
		if (
			!source ||
			source.narratorId !== opts.parentNarratorId ||
			source.toolName !== BASH_TOOL_NAME ||
			source.executionIdentityVersion !== 1 ||
			source.executionOriginToolCallId !== null ||
			source.isFileHistoryCheckpoint ||
			source.status !== "running" ||
			!source.executionStartedAt ||
			source.executionAttempt !== binding.attempt ||
			(opts.toolUseId !== undefined && source.toolUseId !== opts.toolUseId)
		) {
			throw new ValidationError("Background Bash binding is not an actual running attempt");
		}
		const target = opts.executionTarget;
		if (
			target &&
			(source.executionDeviceId !== target.deviceId ||
				source.executionCwd !== target.cwd ||
				source.executionPathFlavor !== (target.pathFlavor ?? null) ||
				source.runtimeGeneration !== (target.runtimeGeneration ?? null) ||
				target.backendKind !== (target.deviceId === "local" ? "local" : "remote"))
		) {
			throw new ValidationError("Background Bash execution target does not match its binding");
		}
	}

	async createBashTask(opts: {
		id: string;
		parentNarratorId: string;
		command: string;
		backgroundKind?: BackgroundTaskKind;
		toolUseId?: string;
		/** Exact, already-claimed execution. Omitted by legacy/direct callers. */
		toolCallBinding?: ToolCallBinding;
		executionTarget?: ToolExecutionTarget;
		alias?: string;
		title?: string;
		/** Watch rows: who registered the observation (see `principalJson`). */
		principal?: { userId: string | null };
	}): Promise<BackgroundTaskRecord> {
		this.bashLifecycle.assertAdmission();
		const binding = opts.toolCallBinding;
		if (
			binding !== undefined &&
			(typeof binding?.toolCallId !== "string" ||
				!binding.toolCallId ||
				!Number.isSafeInteger(binding.attempt) ||
				binding.attempt <= 0)
		) {
			throw new ValidationError("Invalid background Bash execution binding");
		}
		const now = new Date().toISOString();

		// PG path: async facade atomically creates task row + reserves publication slots.
		if (resolveRuntimeQueueBackend() === "postgres") {
			if (binding) this.validateBashBinding(opts, binding);
			const taskRow: Omit<typeof backgroundTasks.$inferInsert, "logicalRunId"> = {
				id: opts.id,
				parentNarratorId: opts.parentNarratorId,
				type: "bash",
				backgroundKind: opts.backgroundKind ?? "task",
				status: "running",
				command: opts.command,
				toolUseId: opts.toolUseId ?? null,
				toolCallId: binding?.toolCallId ?? null,
				executionAttempt: binding?.attempt ?? null,
				alias: opts.alias ?? null,
				title: opts.title ?? null,
				principalJson: opts.principal ?? null,
				output: null,
				outputBytes: 0,
				outputTruncated: false,
				notified: false,
				startedAt: now,
				createdAt: now,
				updatedAt: now,
			};
			const pub = getRuntimePublicationService();
			const run = await pub.startBashRun({
				taskId: opts.id,
				recipientId: opts.parentNarratorId,
				taskRow,
			});
			void run; // logicalRunId now persisted by the PG composite
			this.outputChunks.set(opts.id, []);
			this.parentNarratorCache.set(opts.id, opts.parentNarratorId);
			this.queueTaskUpsert(opts.parentNarratorId, opts.id);
			this.maybeCleanup();
			return taskRow as BackgroundTaskRecord;
		}

		// SQLite path: existing synchronous transaction.
		const publicationRun = runtimePublication.newBashRun(opts.id, opts.parentNarratorId);
		const row: typeof backgroundTasks.$inferInsert = {
			id: opts.id,
			logicalRunId: publicationRun.logicalRunId,
			parentNarratorId: opts.parentNarratorId,
			type: "bash",
			backgroundKind: opts.backgroundKind ?? "task",
			status: "running",
			command: opts.command,
			toolUseId: opts.toolUseId ?? null,
			// No binding means no v2 execution evidence. Never infer an attempt from
			// a provider id: it can be reused across messages and narrators.
			toolCallId: binding?.toolCallId ?? null,
			executionAttempt: binding?.attempt ?? null,
			alias: opts.alias ?? null,
			title: opts.title ?? null,
			principalJson: opts.principal ?? null,
			output: null,
			outputBytes: 0,
			outputTruncated: false,
			notified: false,
			startedAt: now,
			createdAt: now,
			updatedAt: now,
		};
		// A short synchronous transaction keeps validation and insertion together.
		// This records provenance only: it cannot claim/replay a call, prove the
		// process exited, or authorize writes after cancellation/restart.
		runAtomicWrite(db, "background-task.create", (tx) => {
			runtimePublication.reserve(publicationRun, tx);
			if (binding) this.validateBashBinding(opts, binding);
			const inserted = tx
				.insert(backgroundTasks)
				.values(row)
				.onConflictDoNothing({
					target: [backgroundTasks.toolCallId, backgroundTasks.executionAttempt],
				})
				.returning({ id: backgroundTasks.id })
				.get();
			// Returning an existing task would still let the caller spawn a second
			// process. The unique actual-attempt constraint must instead fail closed.
			if (!inserted) {
				throw new ValidationError("Background Bash task already exists for this execution attempt");
			}
		});
		this.outputChunks.set(opts.id, []);
		this.parentNarratorCache.set(opts.id, opts.parentNarratorId);
		// Creation must push a delta: with polling gone, a new task that emits
		// nothing simply never appears in the panel until something else does.
		this.queueTaskUpsert(opts.parentNarratorId, opts.id);
		this.maybeCleanup();
		return row as BackgroundTaskRecord;
	}

	async createAgentTask(input: {
		id: string;
		subagentNarratorId: string;
		subagentType: string;
		alias?: string;
		title?: string;
		subagentRecovery?: ResumeSubagent;
		parentRecoveryTurn?: ParentRecoveryTurn;
		readOptions?: RecoveryReadOptions;
		observedTask?: Pick<
			BackgroundTaskRecord,
			| "id"
			| "type"
			| "status"
			| "parentNarratorId"
			| "subagentNarratorId"
			| "logicalRunId"
			| "createdAt"
		> | null;
		onRegistered?: (logicalRunId: string) => void;
		/**
		 * Relations of the run this task projects (new run, or a re-registration on adopt).
		 * Its destination is the task's parent and card.
		 */
		binding: RunBindingInput & { deliverTo: RunDeliverTo };
	}): Promise<BackgroundTaskRecord & { recoveryObservation?: RestartNarrator }> {
		const opts = {
			...input,
			// A task projection is exactly a destination reached through the task row.
			binding: {
				...input.binding,
				deliverTo: { ...input.binding.deliverTo, viaTask: true as const },
			},
			parentNarratorId: input.binding.deliverTo.narratorId,
			toolUseId: input.binding.deliverTo.toolUseId,
		};
		const now = new Date().toISOString();
		const pub = getRuntimePublicationService();

		// ── Existing task: restart path ──────────────────────────────────
		// Check existence BEFORE any publication call to avoid creating a run
		// for a task that will be restarted (which needs the existing run, not
		// a new one). Use the named readBackgroundTask on PG to avoid the
		// SQLite-only getById.
		const existingRaw =
			input.observedTask !== undefined
				? input.observedTask
				: pub.backend === "postgres"
					? await pub.readBackgroundTask(opts.id)
					: await this.getById(opts.id, input.readOptions);
		// On PG, readBackgroundTask returns a bounded subset; cast to the
		// full record type — the restart branch only reads type/status/
		// parentNarratorId/subagentNarratorId and the "already running"
		// early return just needs the same identity fields.
		const existing = existingRaw as BackgroundTaskRecord | null;
		if (existing) {
			const existingSubagentId = existing.subagentNarratorId ?? existing.id;
			if (
				existing.type !== "agent" ||
				existing.parentNarratorId !== opts.parentNarratorId ||
				existingSubagentId !== opts.subagentNarratorId
			) {
				throw new Error(`Background task id "${opts.id}" belongs to a different task`);
			}

			this.parentNarratorCache.set(opts.id, opts.parentNarratorId);
			if (existing.status === "running" && !input.subagentRecovery) return existing;
		}

		// ── New task: atomic run + task projection ───────────────────────
		// One registration section: an actor with a pre-registered undelivered run
		// adopts it, otherwise a new run starts; the task row commits with it.
		const taskRow: Omit<typeof backgroundTasks.$inferInsert, "logicalRunId"> = {
			id: opts.id,
			parentNarratorId: opts.parentNarratorId,
			type: "agent",
			status: "running",
			subagentNarratorId: opts.subagentNarratorId,
			subagentType: opts.subagentType,
			toolUseId: opts.toolUseId ?? null,
			toolCallId: opts.binding.deliverTo?.toolCallId ?? null,
			executionAttempt: opts.binding.deliverTo?.attempt ?? null,
			alias: opts.alias ?? null,
			title: opts.title ?? null,
			command: null,
			exitCode: null,
			output: null,
			outputBytes: 0,
			outputTruncated: false,
			notified: false,
			startedAt: now,
			completedAt: null,
			createdAt: existing?.createdAt ?? now,
			updatedAt: now,
		};
		const { binding, recoveryObservation } = await pub.startRun({
			narratorId: opts.subagentNarratorId,
			binding: opts.binding,
			taskRow,
			expectedTask: { id: opts.id, row: existing ? observeAgentTask(existing) : null },
			subagentRecovery: input.subagentRecovery,
			parentRecoveryTurn: input.parentRecoveryTurn,
		});
		input.onRegistered?.(binding.logicalRunId);
		if (existing) {
			this.outputChunks.delete(opts.id);
			this.outputByteCounts.delete(opts.id);
			const timer = this.outputBroadcastTimers.get(opts.id);
			if (timer) clearTimeout(timer);
			this.outputBroadcastTimers.delete(opts.id);
		}
		const publicationRun = { logicalRunId: binding.logicalRunId };
		this.parentNarratorCache.set(opts.id, opts.parentNarratorId);
		this.queueTaskUpsert(opts.parentNarratorId, opts.id);
		this.maybeCleanup();
		return {
			...taskRow,
			logicalRunId: publicationRun.logicalRunId,
			...(recoveryObservation ? { recoveryObservation } : {}),
		} as BackgroundTaskRecord & { recoveryObservation?: RestartNarrator };
	}

	/**
	 * Create the `background_tasks` PROJECTION of a device transfer.
	 *
	 * The transfer itself is owned by a `device_transfer_tasks` row, which holds the
	 * resume checkpoint, the run generation and the byte progress. This row exists
	 * only so the transfer appears where a narrator's background work is expected:
	 * `Await`, the task drawer, and completion notifications.
	 *
	 * Idempotent per transfer generation. The runner calls this from `claim`, and a
	 * resumed transfer claims again under a new generation — re-inserting would give
	 * one transfer several drawer rows, all but one of them permanently stale. A
	 * resume instead REVIVES the existing row, which is also what keeps a resumed
	 * transfer at its original place in the list rather than jumping to the top as
	 * though it were new work.
	 */
	async createTransferTask(opts: {
		parentNarratorId: string;
		transferTaskId: string;
		runGeneration?: number;
		title: string;
		toolUseId?: string;
		alias?: string;
	}): Promise<BackgroundTaskRecord> {
		const now = new Date().toISOString();
		const row: Omit<typeof backgroundTasks.$inferInsert, "logicalRunId"> & {
			type: "transfer";
			transferTaskId: string;
		} = {
			id: `bgtx_${generateShortId()}`,
			parentNarratorId: opts.parentNarratorId,
			type: "transfer",
			status: "running",
			transferTaskId: opts.transferTaskId,
			toolUseId: opts.toolUseId ?? null,
			alias: opts.alias ?? null,
			title: opts.title,
			// Progress deliberately never lands in `output` — it is joined from the
			// owning row at read time. `output` carries only the final summary.
			output: null,
			outputBytes: 0,
			outputTruncated: false,
			notified: false,
			startedAt: now,
			createdAt: now,
			updatedAt: now,
		};
		// Revival and admission share one transaction: a failed generation has spent
		// its terminal slot, while a paused one keeps the still-reserved slot.
		const task = await getRuntimePublicationService().startTransferTask({
			taskRow: row,
			runGeneration: opts.runGeneration,
		});
		if (!task) throw new ValidationError("Transfer generation is no longer running");
		this.parentNarratorCache.set(task.id, task.parentNarratorId);
		this.queueTaskUpsert(task.parentNarratorId, task.id);
		this.maybeCleanup();
		return task;
	}

	/** The projection row for a transfer, if one exists. */
	async getByTransferTaskId(
		transferTaskId: string,
		options: RecoveryReadOptions = {},
	): Promise<BackgroundTaskRecord | null> {
		const row = await readQueryFirst(
			db
				.select()
				.from(backgroundTasks)
				.where(eq(backgroundTasks.transferTaskId, transferTaskId))
				.limit(1),
			taskReadOptions(options, 1),
		);
		return row ?? null;
	}

	/**
	 * A transfer stopped but is RESUMABLE.
	 *
	 * Emits no lifecycle event and pushes no notification: `paused` is not an
	 * outcome. Signalling completion here would unblock a waiting `Await` with a
	 * terminal answer for work that is still pending, and mark the row `notified`
	 * so the eventual real completion is never announced.
	 */
	async markTransferPaused(
		transferTaskId: string,
		reason: string | null,
		runGeneration?: number,
	): Promise<void> {
		const existing = await this.getByTransferTaskId(transferTaskId);
		if (!existing || existing.status !== "running") return;
		const now = new Date().toISOString();
		await db
			.update(backgroundTasks)
			.set({
				status: "paused",
				// No completedAt: it has not completed, and stamping one makes the row
				// eligible for age-based reaping while the transfer is still resumable.
				output: reason,
				updatedAt: now,
			})
			.where(
				and(
					eq(backgroundTasks.id, existing.id),
					eq(backgroundTasks.status, "running"),
					runGeneration !== undefined
						? exists(
								db
									.select({ one: sql`1` })
									.from(deviceTransferTasks)
									.where(
										and(
											eq(deviceTransferTasks.id, transferTaskId),
											eq(deviceTransferTasks.runGeneration, runGeneration),
										),
									),
							)
						: undefined,
				),
			);
		this.queueTaskUpsert(existing.parentNarratorId, existing.id);
	}

	/**
	 * A transfer reached a terminal state. Routes to the ordinary bash-style
	 * terminal paths so `Await`, the notification drain and the drawer all behave
	 * exactly as they do for any other background task.
	 */
	async finishTransferTask(
		transferTaskId: string,
		outcome:
			| { status: "completed"; summary: string }
			| { status: "failed"; error: string }
			| { status: "cancelled" },
		runGeneration?: number,
	): Promise<void> {
		const existing = await this.getByTransferTaskId(transferTaskId);
		if (!existing || (existing.status !== "running" && existing.status !== "paused")) return;
		const owner = await readQueryFirst(
			db
				.select({ generation: deviceTransferTasks.runGeneration })
				.from(deviceTransferTasks)
				.where(eq(deviceTransferTasks.id, transferTaskId))
				.limit(1),
			taskReadOptions({}, 1),
		);
		if (!owner) return;
		const generation = runGeneration ?? owner.generation;
		const now = new Date().toISOString();
		const output =
			outcome.status === "completed"
				? outcome.summary
				: outcome.status === "failed"
					? outcome.error
					: "(cancelled)";
		const outputBytes = Buffer.byteLength(output, "utf-8");
		const storedOutput = truncateToBytes(output, MAX_OUTPUT_BYTES);
		const pub = getRuntimePublicationService();
		const task = await pub.commitTerminalTransition({
			taskId: existing.id,
			expectedTransfer: { id: transferTaskId, generation },
			setFields: {
				status: outcome.status,
				output: storedOutput,
				outputBytes,
				outputTruncated: outputBytes > MAX_OUTPUT_BYTES,
				completedAt: now,
				updatedAt: now,
			},
			fullOutput: output,
			eventKind: outcome.status,
			summary: `[System] Background transfer "${existing.title ?? existing.alias ?? existing.id}" (ID: ${existing.alias ?? existing.id}) ${outcome.status}. Use TeamStatus({ action: "get_task", target_id: "${existing.alias ?? existing.id}" }) to read the stored result.`,
		});
		if (!task) return;
		pub.schedule();
		const receipt = {
			taskId: task.id,
			parentNarratorId: task.parentNarratorId,
			taskType: "transfer" as const,
			...terminalWaitReceipt(task),
		};
		if (outcome.status === "completed")
			eventBus.emit({ type: "background_task:completed", ...receipt, output: storedOutput });
		else if (outcome.status === "failed")
			eventBus.emit({
				type: "background_task:failed",
				...receipt,
				status: "failed",
				error: storedOutput,
			});
		else eventBus.emit({ type: "background_task:cancelled", ...receipt, output: storedOutput });
		this.broadcastStatus(
			task.parentNarratorId,
			task.id,
			outcome.status,
			storedOutput,
			task.toolUseId,
		);
		this.cleanupRuntime(task.id);
	}

	// ── Status updates ──────────────────────────────────────────────────

	/** Spill captured Bash output before the row budget or terminal transaction applies. */
	private async prepareTerminalBashOutput(
		taskId: string,
		output?: string | null,
		observed?: RestartTaskObservation,
	) {
		const current = observed
			? { type: observed.type, status: "running" }
			: resolveRuntimeQueueBackend() === "postgres"
				? await getRuntimePublicationService().readBackgroundTask(taskId)
				: await readQueryFirst(
						db
							.select({ type: backgroundTasks.type, status: backgroundTasks.status })
							.from(backgroundTasks)
							.where(eq(backgroundTasks.id, taskId))
							.limit(1),
						taskReadOptions({}, 1),
					);
		if (current?.type !== "bash" || current.status !== "running") return undefined;
		return prepareBackgroundBashResult(taskId, output ?? "");
	}

	/** A failed response need not mean the terminal commit rolled back. */
	private async discardUnpublishedBashOutput(taskId: string, outputPath?: string) {
		if (!outputPath) return;
		try {
			const task = await this.getById(taskId);
			if (task?.output?.includes(outputPath)) return;
			await discardBackgroundBashResult(outputPath);
		} catch {
			// If commit state cannot be established, keep the file for timed cleanup.
		}
	}
	private async transitionTerminalTask(
		taskId: string,
		setFields: Record<string, unknown>,
		fullOutput?: string | null,
		deferPublication = false,
		expectedRun?: PublicationRun,
		expectedRestartTask?: RestartTaskObservation,
	): Promise<BackgroundTaskRecord | undefined> {
		if (!expectedRestartTask && resolveRuntimeQueueBackend() !== "postgres") {
			const current = await readQueryFirst(
				db
					.select({ ...RESTART_TASK_COLUMNS, status: backgroundTasks.status })
					.from(backgroundTasks)
					.where(eq(backgroundTasks.id, taskId))
					.limit(1),
				taskReadOptions({}, 1),
			);
			if (!current || current.status !== "running") return undefined;
			expectedRestartTask = current;
		}
		const prepared = await this.prepareTerminalBashOutput(
			taskId,
			fullOutput ?? (setFields.output as string | null | undefined),
			expectedRestartTask,
		);
		// On spill failure retain the bounded original row so Await remains a fallback.
		const fields = prepared?.outputPath
			? { ...setFields, output: prepared.content, outputTruncated: true }
			: prepared && setFields.output == null
				? { ...setFields, output: prepared.content }
				: setFields;
		try {
			const task = await this.commitPreparedTerminalTask(
				taskId,
				fields,
				fullOutput,
				deferPublication,
				expectedRun,
				expectedRestartTask,
			);
			if (!task) await this.discardUnpublishedBashOutput(taskId, prepared?.outputPath);
			return task;
		} catch (error) {
			await this.discardUnpublishedBashOutput(taskId, prepared?.outputPath);
			throw error;
		}
	}
	private async commitPreparedTerminalTask(
		taskId: string,
		setFields: Record<string, unknown>,
		fullOutput?: string | null,
		deferPublication = false,
		expectedRun?: PublicationRun,
		expectedRestartTask?: RestartTaskObservation,
	): Promise<BackgroundTaskRecord | undefined> {
		if (resolveRuntimeQueueBackend() === "postgres") {
			// B4 fix: use the named PG composite — CAS update + publication commit
			// in one withPgRetry transaction. No two-phase read-update gap.
			const pub = getRuntimePublicationService();
			const eventKind = publicationEvent(
				(setFields.status as string) ?? "completed",
			) as PublicationEvent;
			const text = fullOutput ?? "(no output)";
			const taskType = (setFields.type as string) ?? "task";
			const taskAlias = (setFields.alias as string | null) ?? null;
			const taskTitle = (setFields.title as string | null) ?? null;
			const summary = `[System] Background ${taskType} "${taskTitle ?? taskAlias ?? taskId}" (ID: ${taskAlias ?? taskId}) ${setFields.status}. Use TeamStatus({ action: "get_task", target_id: "${taskAlias ?? taskId}" }) to read the stored result.`;
			const task = await pub.commitTerminalTransition({
				taskId,
				setFields,
				fullOutput: text,
				summary,
				eventKind: eventKind as Exclude<PublicationEvent, "started">,
				deferPublication,
				expectedRun,
			});
			if (task) pub.schedule();
			// The composite returns partial fields; cast to BackgroundTaskRecord
			// (callers access parentNarratorId, type, title, alias, toolUseId, id).
			return task as BackgroundTaskRecord | undefined;
		}
		return this.commitTerminalTask(
			taskId,
			(tx) =>
				tx
					.update(backgroundTasks)
					.set(setFields)
					.where(and(eq(backgroundTasks.id, taskId), eq(backgroundTasks.status, "running")))
					.returning()
					.get(),
			fullOutput,
			deferPublication,
			expectedRun,
			expectedRestartTask,
		);
	}

	/**
	 * The terminal CAS and its durable notification must succeed or roll back together.
	 * SQLite-only: the `write` callback receives a sync transaction handle.
	 */
	private commitTerminalTask(
		taskId: string,
		write: (tx: RuntimeTx) => BackgroundTaskRecord | undefined,
		fullOutput?: string | null,
		deferPublication = false,
		expectedRun?: PublicationRun,
		expectedRestartTask?: RestartTaskObservation,
	) {
		const task = runAtomicWrite(db, "background-task.commitTerminalTask", (tx) => {
			if (expectedRestartTask) assertRestartTask(tx, expectedRestartTask);
			const before = tx
				.select({
					id: backgroundTasks.id,
					type: backgroundTasks.type,
					parentNarratorId: backgroundTasks.parentNarratorId,
					logicalRunId: backgroundTasks.logicalRunId,
				})
				.from(backgroundTasks)
				.where(eq(backgroundTasks.id, taskId))
				.get();
			if (before && before.type !== "transfer" && !before.logicalRunId) {
				runtimePublication.store.registerLegacyRunningRunSlots(
					{
						producerKind: before.type,
						taskId,
						recipientId: before.parentNarratorId,
					},
					{ kind: "runtime" },
					{},
					tx,
				);
			}
			if (
				expectedRun &&
				(!before ||
					before.id !== expectedRun.taskId ||
					before.type !== expectedRun.producerKind ||
					before.logicalRunId !== expectedRun.logicalRunId ||
					before.parentNarratorId !== expectedRun.recipientId)
			)
				return undefined;
			const task = write(tx);
			if (!task || deferPublication) return task;
			// Transfers use the existing bash notice channel, not a new producer kind.
			// Legacy transfer rows lack a reservation; only the winning terminal CAS backfills it.
			if (task.type === "transfer" && !task.logicalRunId) {
				const run = runtimePublication.newBashRun(task.id, task.parentNarratorId);
				runtimePublication.reserve(run, tx);
				tx.update(backgroundTasks)
					.set({ logicalRunId: run.logicalRunId })
					.where(eq(backgroundTasks.id, task.id))
					.run();
				task.logicalRunId = run.logicalRunId;
			}
			const run = taskPublicationRun(task);
			const eventKind = settledPublicationEvent(task.status);
			// A run can only publish the outcome it still holds a slot for. A run that ended without
			// delivering (or a legacy id whose slots were released) has none, so nothing can ever
			// commit this terminal: settle the row alone. Throwing here would roll the settlement
			// back and pin the row at `running` with no way left to clear it.
			if (!runtimePublication.store.hasReservedSlotFor(run, eventKind, tx)) {
				logger.warn("Background task settled without a publication reservation", {
					taskId: task.id,
					logicalRunId: run.logicalRunId,
					status: task.status,
				});
				return task;
			}
			const resultRef = runtimePublication.persistResult(
				run,
				fullOutput ?? task.output ?? "(no output)",
				tx,
			);
			if (
				task.type === "bash" &&
				task.backgroundKind === "service" &&
				task.status === "cancelled"
			) {
				// Explicit service stop settles Await and the list without scheduling a new parent turn.
				runtimePublication.store.consumeAwaitedTerminal(run, tx);
				return task;
			}
			runtimePublication.commit(
				{
					...run,
					eventKind,
					resultRef,
					summary: `[System] Background ${task.type} "${task.title ?? task.alias ?? task.id}" (ID: ${task.alias ?? task.id}) ${task.status}. Use TeamStatus({ action: "get_task", target_id: "${task.alias ?? task.id}" }) to read the stored result.`,
				},
				tx,
			);
			return task;
		});
		if (task) runtimePublication.schedule();
		return task;
	}

	/** Settle only an observation's own projection, without publishing another result. */
	async finishObservationSilently(
		taskId: string,
		output: string,
		status: "completed" | "failed" = "completed",
	): Promise<boolean> {
		const now = new Date().toISOString();
		const outputBytes = Buffer.byteLength(output, "utf-8");
		const task = await getRuntimePublicationService().commitTerminalTransition({
			taskId,
			setFields: {
				status,
				output: truncateToBytes(output, MAX_OUTPUT_BYTES),
				outputBytes,
				outputTruncated: outputBytes > MAX_OUTPUT_BYTES,
				notified: true,
				completedAt: now,
				updatedAt: now,
			},
			fullOutput: output,
			summary: "",
			eventKind: status,
			silentObservation: true,
		});
		if (!task) return false;
		this.broadcastStatus(task.parentNarratorId, taskId, status, task.output, task.toolUseId);
		this.cleanupRuntime(taskId);
		return true;
	}

	async markCompleted(
		taskId: string,
		output: string,
		exitCode?: number,
		expectedAbortController?: AbortController,
		publicationOptions?: { deferPublication?: boolean },
	): Promise<boolean> {
		if (!this.canStartTerminal(taskId, expectedAbortController)) return Promise.resolve(false);
		return this.bashLifecycle.trackTerminal(
			this.commitCompleted(taskId, output, exitCode, expectedAbortController, publicationOptions),
		);
	}

	markFailed(
		taskId: string,
		error: string,
		exitCode?: number,
		expectedAbortController?: AbortController,
		publicationOptions?: {
			deferPublication?: boolean;
			expectedRun?: PublicationRun;
			expectedRestartTask?: RestartTaskObservation;
		},
	): Promise<boolean> {
		if (!this.canStartTerminal(taskId, expectedAbortController)) return Promise.resolve(false);
		return this.bashLifecycle.trackTerminal(
			this.commitFailed(taskId, error, exitCode, expectedAbortController, publicationOptions),
		);
	}

	markTimedOut(
		taskId: string,
		error: string,
		exitCode?: number,
		expectedAbortController?: AbortController,
		publicationOptions?: { deferPublication?: boolean; expectedRun?: PublicationRun },
	): Promise<boolean> {
		if (!this.canStartTerminal(taskId, expectedAbortController)) return Promise.resolve(false);
		return this.bashLifecycle.trackTerminal(
			this.commitTimedOut(taskId, error, exitCode, expectedAbortController, publicationOptions),
		);
	}

	markCancelled(
		taskId: string,
		expectedAbortController?: AbortController,
		publicationOptions?: {
			expectedRun?: PublicationRun;
			expectedRestartTask?: RestartTaskObservation;
		},
	): Promise<boolean> {
		if (!this.canStartTerminal(taskId, expectedAbortController)) return Promise.resolve(false);
		// Capture the current generation even for callers without an explicit controller.
		const owner = expectedAbortController ?? this.abortControllers.get(taskId);
		return this.bashLifecycle.runCancellation(taskId, owner, () =>
			this.commitCancelled(
				taskId,
				owner,
				publicationOptions?.expectedRun,
				publicationOptions?.expectedRestartTask,
			),
		);
	}

	private canStartTerminal(taskId: string, expectedAbortController?: AbortController): boolean {
		return (
			this.ownsAbortController(taskId, expectedAbortController) &&
			this.bashLifecycle.canStartTerminal(taskId)
		);
	}

	private async commitCompleted(
		taskId: string,
		output: string,
		exitCode?: number,
		expectedAbortController?: AbortController,
		publicationOptions?: { deferPublication?: boolean; expectedRun?: PublicationRun },
	): Promise<boolean> {
		if (!this.ownsAbortController(taskId, expectedAbortController)) return false;
		const now = new Date().toISOString();
		const outputBytes = Buffer.byteLength(output, "utf-8");
		const truncated = outputBytes > MAX_OUTPUT_BYTES;
		const storedOutput = truncated ? truncateToBytes(output, MAX_OUTPUT_BYTES) : output;

		const task = await this.transitionTerminalTask(
			taskId,
			{
				status: "completed",
				output: storedOutput,
				outputBytes,
				outputTruncated: truncated,
				exitCode: exitCode ?? null,
				completedAt: now,
				updatedAt: now,
			},
			output,
			publicationOptions?.deferPublication,
			publicationOptions?.expectedRun,
		);

		if (!task) {
			this.cleanupRuntime(taskId, expectedAbortController);
			return false;
		}

		eventBus.emit({
			type: "background_task:completed",
			taskId,
			parentNarratorId: task.parentNarratorId,
			taskType: task.type,
			...terminalWaitReceipt(task),
			output: storedOutput,
		});

		// Push to sync notification queue for bash tasks
		if (task.type === "bash") {
			this.pushBashNotification(task.parentNarratorId, {
				id: task.id,
				type: "bash",
				title: task.title,
				alias: task.alias,
				status: "completed",
				outputPreview: storedOutput
					? storedOutput.length > PREVIEW_LENGTH
						? `${storedOutput.slice(0, PREVIEW_LENGTH)}…`
						: storedOutput
					: "",
			});
		}

		this.broadcastStatus(task.parentNarratorId, taskId, "completed", storedOutput, task.toolUseId);
		this.cleanupRuntime(taskId, expectedAbortController);
		return true;
	}

	private async commitFailed(
		taskId: string,
		error: string,
		exitCode?: number,
		expectedAbortController?: AbortController,
		publicationOptions?: {
			deferPublication?: boolean;
			expectedRun?: PublicationRun;
			expectedRestartTask?: RestartTaskObservation;
		},
	): Promise<boolean> {
		if (!this.ownsAbortController(taskId, expectedAbortController)) return false;
		const now = new Date().toISOString();
		// Truncate error output the same way as markCompleted
		const errorBytes = Buffer.byteLength(error, "utf-8");
		const truncated = errorBytes > MAX_OUTPUT_BYTES;
		const storedError = truncated ? truncateToBytes(error, MAX_OUTPUT_BYTES) : error;

		const task = await this.transitionTerminalTask(
			taskId,
			{
				status: "failed",
				output: storedError,
				outputBytes: errorBytes,
				outputTruncated: truncated,
				exitCode: exitCode ?? null,
				completedAt: now,
				updatedAt: now,
			},
			error,
			publicationOptions?.deferPublication,
			publicationOptions?.expectedRun,
			publicationOptions?.expectedRestartTask,
		);

		if (!task) {
			this.cleanupRuntime(taskId, expectedAbortController);
			return false;
		}

		eventBus.emit({
			type: "background_task:failed",
			taskId,
			parentNarratorId: task.parentNarratorId,
			taskType: task.type,
			...terminalWaitReceipt(task),
			error: storedError,
			status: "failed",
		});

		// Push to sync notification queue for bash tasks
		if (task.type === "bash") {
			this.pushBashNotification(task.parentNarratorId, {
				id: task.id,
				type: "bash",
				title: task.title,
				alias: task.alias,
				status: "failed",
				outputPreview: storedError
					? storedError.length > PREVIEW_LENGTH
						? `${storedError.slice(0, PREVIEW_LENGTH)}…`
						: storedError
					: "",
			});
		}

		this.broadcastStatus(task.parentNarratorId, taskId, "failed", storedError, task.toolUseId);
		this.cleanupRuntime(taskId, expectedAbortController);
		return true;
	}

	private async commitTimedOut(
		taskId: string,
		error: string,
		exitCode?: number,
		expectedAbortController?: AbortController,
		publicationOptions?: { deferPublication?: boolean; expectedRun?: PublicationRun },
	): Promise<boolean> {
		if (!this.ownsAbortController(taskId, expectedAbortController)) return false;
		const now = new Date().toISOString();
		const errorBytes = Buffer.byteLength(error, "utf-8");
		const truncated = errorBytes > MAX_OUTPUT_BYTES;
		const storedError = truncated ? truncateToBytes(error, MAX_OUTPUT_BYTES) : error;

		const task = await this.transitionTerminalTask(
			taskId,
			{
				status: "timeout",
				output: storedError,
				outputBytes: errorBytes,
				outputTruncated: truncated,
				exitCode: exitCode ?? null,
				completedAt: now,
				updatedAt: now,
			},
			error,
			publicationOptions?.deferPublication,
			publicationOptions?.expectedRun,
		);

		if (!task) {
			this.cleanupRuntime(taskId, expectedAbortController);
			return false;
		}

		eventBus.emit({
			type: "background_task:failed",
			taskId,
			parentNarratorId: task.parentNarratorId,
			taskType: task.type,
			...terminalWaitReceipt(task),
			error: storedError,
			status: "timeout",
		});

		if (task.type === "bash") {
			this.pushBashNotification(task.parentNarratorId, {
				id: task.id,
				type: "bash",
				title: task.title,
				alias: task.alias,
				status: "timeout",
				outputPreview: storedError
					? storedError.length > PREVIEW_LENGTH
						? `${storedError.slice(0, PREVIEW_LENGTH)}…`
						: storedError
					: "",
			});
		}

		this.broadcastStatus(task.parentNarratorId, taskId, "timeout", storedError, task.toolUseId);
		this.cleanupRuntime(taskId, expectedAbortController);
		return true;
	}

	private async commitCancelled(
		taskId: string,
		expectedAbortController?: AbortController,
		expectedRun?: PublicationRun,
		expectedRestartTask?: RestartTaskObservation,
	): Promise<boolean> {
		if (!this.ownsAbortController(taskId, expectedAbortController)) return false;
		const now = new Date().toISOString();
		const output = this.getOutputBuffer(taskId);
		const outputBytes = output ? Buffer.byteLength(output, "utf-8") : 0;
		const truncated = outputBytes > MAX_OUTPUT_BYTES;
		const storedOutput = output
			? truncated
				? truncateToBytes(output, MAX_OUTPUT_BYTES)
				: output
			: null;

		if (resolveRuntimeQueueBackend() === "postgres") {
			// PG path: named cancel composite — CAS + publication intent in one section.
			const pub = getRuntimePublicationService();
			const prepared = await this.prepareTerminalBashOutput(taskId, output);
			let task: Awaited<ReturnType<typeof pub.cancelTask>>;
			try {
				task = await pub.cancelTask({
					taskId,
					capturedOutput: prepared?.outputPath ? prepared.content : storedOutput,
					capturedOutputBytes: outputBytes,
					capturedTruncated: !!prepared?.outputPath || truncated,
					now,
					expectedRun,
				});
			} catch (error) {
				await this.discardUnpublishedBashOutput(taskId, prepared?.outputPath);
				throw error;
			}
			if (!task) await this.discardUnpublishedBashOutput(taskId, prepared?.outputPath);
			if (!task) {
				this.cleanupRuntime(taskId, expectedAbortController);
				return false;
			}
			pub.schedule();
			// In-memory side effects after the composite commits.
			eventBus.emit({
				type: "background_task:cancelled",
				taskId,
				parentNarratorId: task.parentNarratorId,
				taskType: task.type as BackgroundTaskType,
				...terminalWaitReceipt(task),
				output: task.output,
			});
			this.broadcastStatus(
				task.parentNarratorId,
				taskId,
				"cancelled",
				storedOutput,
				task.toolUseId,
			);
			this.cleanupRuntime(taskId, expectedAbortController);
			return true;
		}

		const setFields: Record<string, unknown> = {
			status: "cancelled",
			completedAt: now,
			updatedAt: now,
		};
		if (storedOutput !== null) {
			setFields.output = storedOutput;
			setFields.outputBytes = outputBytes;
			setFields.outputTruncated = truncated;
		}
		const task = await this.transitionTerminalTask(
			taskId,
			setFields,
			output,
			false,
			expectedRun,
			expectedRestartTask,
		);

		if (!task) {
			this.cleanupRuntime(taskId, expectedAbortController);
			return false;
		}

		eventBus.emit({
			type: "background_task:cancelled",
			taskId,
			parentNarratorId: task.parentNarratorId,
			taskType: task.type,
			...terminalWaitReceipt(task),
			output: task.output,
		});

		this.broadcastStatus(task.parentNarratorId, taskId, "cancelled", storedOutput, task.toolUseId);
		this.cleanupRuntime(taskId, expectedAbortController);
		return true;
	}

	/**
	 * Persist the terminal result of a foreground continuation that originated
	 * from a terminal background-agent run. The version guard prevents an old
	 * continuation from overwriting a newer background run that reused the same
	 * subagent id.
	 */
	async finalizeResumedAgentTask(opts: {
		taskId: string;
		version: BackgroundTaskTerminalVersion;
		status: "completed" | "failed" | "cancelled" | "timeout";
		output: string;
	}): Promise<boolean> {
		const now = new Date().toISOString();
		const outputBytes = Buffer.byteLength(opts.output, "utf-8");
		const truncated = outputBytes > MAX_OUTPUT_BYTES;
		const storedOutput = truncated ? truncateToBytes(opts.output, MAX_OUTPUT_BYTES) : opts.output;
		const [task] = await db
			.update(backgroundTasks)
			.set({
				status: opts.status,
				output: storedOutput,
				outputBytes,
				outputTruncated: truncated,
				exitCode: null,
				completedAt: now,
				updatedAt: now,
			})
			.where(
				and(
					eq(backgroundTasks.id, opts.taskId),
					eq(backgroundTasks.type, "agent"),
					eq(backgroundTasks.status, opts.version.status),
					eq(backgroundTasks.completedAt, opts.version.completedAt),
				),
			)
			.returning();

		if (!task) return false;
		this.broadcastListStatus(task.parentNarratorId, task.id, opts.status, storedOutput);
		return true;
	}

	/**
	 * Settle one run's task row and narrator background fields with no event, notice, broadcast or
	 * publication. A run whose delivery is disabled must stay invisible to its caller, yet its own
	 * projection cannot stay `running`: nothing repairs that afterwards.
	 *
	 * The CAS keeps another run's row untouched — a row that was reopened for a later run, or one
	 * already settled, is left exactly as it is.
	 */
	async settleProjectionSilently(
		narratorId: string,
		run: PublicationRun,
		status: "completed" | "failed" | "cancelled",
		output: string,
	): Promise<boolean> {
		const now = new Date().toISOString();
		const outputBytes = Buffer.byteLength(output, "utf-8");
		const truncated = outputBytes > MAX_OUTPUT_BYTES;
		const storedOutput = truncated ? truncateToBytes(output, MAX_OUTPUT_BYTES) : output;
		const settled = runAtomicWrite(db, "background-task.settleProjectionSilently", (tx) => {
			const updated = tx
				.update(backgroundTasks)
				.set({
					status,
					output: storedOutput,
					outputBytes,
					outputTruncated: truncated,
					completedAt: now,
					updatedAt: now,
				})
				.where(
					and(
						eq(backgroundTasks.id, narratorId),
						eq(backgroundTasks.status, "running"),
						eq(backgroundTasks.logicalRunId, run.logicalRunId),
					),
				)
				.returning({ id: backgroundTasks.id })
				.get();
			if (!updated) return undefined;
			tx.update(narrators)
				.set({
					backgroundStatus: status,
					backgroundResult: storedOutput,
					backgroundCompletedAt: now,
					updatedAt: now,
				})
				.where(and(eq(narrators.id, narratorId), eq(narrators.logicalRunId, run.logicalRunId)))
				.run();
			return updated;
		});
		if (settled) backgroundOccupancyStore.refreshNarrator(narratorId);
		return !!settled;
	}

	/** Called only inside the exact parent conclusion transaction, before its outbox intent. */
	commitResumedPublicationTask(
		taskId: string,
		logicalRunId: string,
		status: "completed" | "failed" | "cancelled" | "timeout",
		output: string,
		tx: RuntimeTx,
	): void {
		const now = new Date().toISOString();
		const outputBytes = Buffer.byteLength(output);
		const outputTruncated = outputBytes > MAX_OUTPUT_BYTES;
		const storedOutput = outputTruncated ? truncateToBytes(output, MAX_OUTPUT_BYTES) : output;
		tx.update(backgroundTasks)
			.set({
				status,
				output: storedOutput,
				outputBytes,
				outputTruncated,
				completedAt: now,
				updatedAt: now,
			})
			.where(
				and(
					eq(backgroundTasks.id, taskId),
					eq(backgroundTasks.type, "agent"),
					eq(backgroundTasks.logicalRunId, logicalRunId),
				),
			)
			.run();
		tx.update(narrators)
			.set({
				backgroundStatus:
					status === "completed" ? "completed" : status === "cancelled" ? "cancelled" : "failed",
				backgroundResult: storedOutput,
				backgroundCompletedAt: now,
				updatedAt: now,
			})
			.where(
				and(
					eq(narrators.id, taskId),
					eq(narrators.logicalRunId, logicalRunId),
					eq(narrators.isBackground, true),
				),
			)
			.run();
	}

	/** Control-plane completion follows the successful exact-origin commit, never its preparation. */
	async announcePersistedAgentTerminal(taskId: string, logicalRunId?: string): Promise<void> {
		const task = await this.getById(taskId);
		if (
			!task ||
			task.type !== "agent" ||
			task.status === "running" ||
			(logicalRunId && task.logicalRunId !== logicalRunId)
		)
			return;
		if (task.status === "completed")
			eventBus.emit({
				type: "background_task:completed",
				taskId,
				parentNarratorId: task.parentNarratorId,
				taskType: "agent",
				...terminalWaitReceipt(task),
				output: task.output ?? "",
			});
		else if (task.status === "cancelled")
			eventBus.emit({
				type: "background_task:cancelled",
				taskId,
				parentNarratorId: task.parentNarratorId,
				taskType: "agent",
				...terminalWaitReceipt(task),
				output: task.output,
			});
		else
			eventBus.emit({
				type: "background_task:failed",
				taskId,
				parentNarratorId: task.parentNarratorId,
				taskType: "agent",
				...terminalWaitReceipt(task),
				status: task.status === "timeout" ? "timeout" : "failed",
				error: task.output ?? "",
			});
		this.broadcastStatus(task.parentNarratorId, taskId, task.status, task.output, task.toolUseId);
	}

	// ── Query ───────────────────────────────────────────────────────────

	/**
	 * Project a narrator as running background work: the narrator fields (and the
	 * `background` trait) that Await, Stop, TeamStatus and the task drawer read beside
	 * its task row. Under narratorTraitsLock with a fresh read, because `traits` is a
	 * whole-column JSON array: writing an earlier copy would drop any trait written since.
	 */
	async markNarratorRunning(narratorId: string, options: RecoveryReadOptions = {}): Promise<void> {
		await narratorTraitsLock.acquire(narratorId, async () => {
			const selection = { traits: narrators.traits, logicalRunId: narrators.logicalRunId };
			const current = await readQueryFirst(
				db.select(selection).from(narrators).where(eq(narrators.id, narratorId)).limit(1),
				taskReadOptions(options, 1),
			);
			runAtomicWrite(db, "background-task.markNarratorRunning", (tx) => {
				const fresh = tx
					.select(selection)
					.from(narrators)
					.where(eq(narrators.id, narratorId))
					.limit(1)
					.get();
				if (JSON.stringify(fresh) !== JSON.stringify(current)) throw new RuntimeReadConflictError();
				tx.update(narrators)
					.set({
						isBackground: true,
						backgroundStatus: "running",
						backgroundResult: null,
						backgroundCompletedAt: null,
						traits: [...new Set([...parseTraits(current?.traits), "background"])],
						updatedAt: new Date().toISOString(),
					})
					.where(eq(narrators.id, narratorId))
					.run();
			});
		});
		backgroundOccupancyStore.refreshNarrator(narratorId);
	}

	/** The narrator side of an ended task projection (its row was settled separately). */
	async markNarratorTerminal(
		narratorId: string,
		status: "completed" | "failed" | "cancelled",
		result: string,
		where?: { logicalRunId: string },
	): Promise<void> {
		await db
			.update(narrators)
			.set({
				backgroundStatus: status,
				backgroundResult: result,
				backgroundCompletedAt: new Date().toISOString(),
			})
			.where(
				where
					? and(eq(narrators.id, narratorId), eq(narrators.logicalRunId, where.logicalRunId))
					: eq(narrators.id, narratorId),
			);
		backgroundOccupancyStore.refreshNarrator(narratorId);
	}

	async getById(
		taskId: string,
		options: RecoveryReadOptions = {},
	): Promise<BackgroundTaskRecord | null> {
		if (resolveRuntimeQueueBackend() === "postgres") {
			// PG path: route through the named bounded read in the publication facade.
			// Avoids the SQLite-only synchronous `.get()` on the fail-closed PG handle.
			return getRuntimePublicationService().readBackgroundTask(taskId);
		}
		const row = await readQueryFirst(
			db.select().from(backgroundTasks).where(eq(backgroundTasks.id, taskId)).limit(1),
			taskReadOptions(options, 1),
		);
		return row ?? null;
	}

	/** Non-blocking, owner-scoped durable detail; never depends on an alias cache or device liveness. */
	async readTaskSnapshot(
		parentNarratorId: string,
		selector: string,
		options: RecoveryReadOptions = {},
	) {
		const target = selector.trim();
		if (!target || target.length > 512) return null;
		const limit = OUTPUT_TAIL_MAX_CHARS;
		const snapshotOf = (where: ReturnType<typeof and>) =>
			db
				.select({
					id: backgroundTasks.id,
					type: backgroundTasks.type,
					status: backgroundTasks.status,
					alias: sql<string | null>`substr(${backgroundTasks.alias}, 1, 200)`,
					title: sql<string | null>`substr(${backgroundTasks.title}, 1, 200)`,
					transferTaskId: backgroundTasks.transferTaskId,
					exitCode: backgroundTasks.exitCode,
					startedAt: backgroundTasks.startedAt,
					completedAt: backgroundTasks.completedAt,
					output: boundedOutputTail(backgroundTasks.output, limit),
					storedChars: sql<number>`coalesce(length(${backgroundTasks.output}), 0)`,
					outputTruncated: backgroundTasks.outputTruncated,
				})
				.from(backgroundTasks)
				.where(where)
				.orderBy(desc(backgroundTasks.createdAt), desc(backgroundTasks.id))
				.limit(1);
		const readOne = (where: ReturnType<typeof and>) =>
			readQueryFirst(snapshotOf(where), taskReadOptions(options, 1));
		// An exact task id is that row. An alias drops other archived agent tasks
		// when the current addressable owner has one, then keeps creation-time
		// order, so a newer Bash or transfer still wins over that agent.
		let row = await readOne(
			and(eq(backgroundTasks.parentNarratorId, parentNarratorId), eq(backgroundTasks.id, target)),
		);
		if (!row) {
			const owner = await readQueryFirst(
				db
					.select({ id: narrators.id })
					.from(narrators)
					.where(
						and(addressableTeamMembersWhere(parentNarratorId), eq(narrators.aliasSelector, target)),
					)
					.limit(1),
				taskReadOptions(options, 1),
			);
			const ownerId = owner?.id;
			const ownerTask = ownerId
				? await readOne(
						and(
							eq(backgroundTasks.parentNarratorId, parentNarratorId),
							eq(backgroundTasks.type, "agent"),
							or(eq(backgroundTasks.subagentNarratorId, ownerId), eq(backgroundTasks.id, ownerId)),
						),
					)
				: null;
			const aliasMatch = and(
				eq(backgroundTasks.parentNarratorId, parentNarratorId),
				or(eq(backgroundTasks.alias, target), eq(backgroundTasks.transferTaskId, target)),
			);
			row =
				ownerId && ownerTask
					? await readOne(
							and(
								aliasMatch,
								or(
									ne(backgroundTasks.type, "agent"),
									eq(backgroundTasks.subagentNarratorId, ownerId),
									and(isNull(backgroundTasks.subagentNarratorId), eq(backgroundTasks.id, ownerId)),
								),
							),
						)
					: await readOne(aliasMatch);
			if (!row && ownerTask) row = ownerTask;
		}

		if (row && row.type !== "transfer") {
			const buffered =
				row.status === "running" ? this.getOutputTailFromChunks(row.id, limit) : null;
			const { storedChars, ...detail } = row;
			return {
				...detail,
				output: buffered?.tail ?? row.output ?? "",
				outputTruncated:
					row.outputTruncated ||
					Number(storedChars) > limit ||
					(buffered ? buffered.totalChars > limit : false),
				live: !!buffered,
			};
		}

		// The owning row exists before claim creates a background projection. It also
		// survives restarts/offline devices, so queued/paused status and aliases stay readable.
		const transfer = await readQueryFirst(
			db
				.select({
					id: deviceTransferTasks.id,
					status: deviceTransferTasks.status,
					alias: sql<string | null>`substr(${deviceTransferTasks.alias}, 1, 200)`,
					direction: deviceTransferTasks.direction,
					deviceId: deviceTransferTasks.deviceId,
					bytesTransferred: deviceTransferTasks.bytesTransferred,
					totalBytes: deviceTransferTasks.totalBytes,
					filesTransferred: deviceTransferTasks.filesTransferred,
					totalFiles: deviceTransferTasks.totalFiles,
					currentFile: sql<string | null>`substr(${deviceTransferTasks.currentFile}, 1, 300)`,
					error: boundedOutputTail(deviceTransferTasks.error, limit),
					errorChars: sql<number>`coalesce(length(${deviceTransferTasks.error}), 0)`,
					startedAt: deviceTransferTasks.startedAt,
					completedAt: deviceTransferTasks.completedAt,
				})
				.from(deviceTransferTasks)
				.where(
					and(
						eq(deviceTransferTasks.parentNarratorId, parentNarratorId),
						row?.transferTaskId
							? eq(deviceTransferTasks.id, row.transferTaskId)
							: or(eq(deviceTransferTasks.id, target), eq(deviceTransferTasks.alias, target)),
					),
				)
				.orderBy(desc(deviceTransferTasks.createdAt), desc(deviceTransferTasks.id))
				.limit(1),
			taskReadOptions(options, 1),
		);
		const id = row?.id ?? transfer?.id;
		const status = transfer?.status ?? row?.status;
		if (!id || !status) return null;
		const { storedChars, ...detail } = row ?? { storedChars: 0 };
		return {
			...detail,
			id,
			type: "transfer" as const,
			transferTaskId: transfer?.id ?? row?.transferTaskId,
			status,
			alias: transfer?.alias ?? row?.alias ?? null,
			title: row?.title ?? `${transfer?.direction ?? "file"} transfer`,
			output: transfer?.error ?? row?.output ?? "",
			outputTruncated:
				!!row?.outputTruncated ||
				Number(storedChars) > limit ||
				Number(transfer?.errorChars ?? 0) > limit,
			live: false,
			startedAt: transfer?.startedAt ?? row?.startedAt ?? null,
			completedAt: transfer?.completedAt ?? row?.completedAt ?? null,
			...(transfer
				? {
						progress: {
							deviceId: transfer.deviceId,
							bytesTransferred: transfer.bytesTransferred,
							totalBytes: transfer.totalBytes,
							filesTransferred: transfer.filesTransferred,
							totalFiles: transfer.totalFiles,
							currentFile: transfer.currentFile,
						},
					}
				: {}),
		};
	}

	/**
	 * Read the TAIL of a task's output without materializing the whole buffer.
	 *
	 * A still-running bash task has no stored `output` column yet, so its tail is
	 * served from the in-memory chunk buffer — and only the chunks that cover the
	 * requested tail are joined, never the full (up to 12 MB) buffer. Terminal
	 * tasks read a SQL-side `substr` tail so the main thread never handles more
	 * than `maxChars` even for a 512 KB stored output.
	 */
	async readOutputTail(
		taskId: string,
		maxChars: number = OUTPUT_TAIL_MAX_CHARS,
		options: RecoveryReadOptions = {},
	): Promise<{
		status: BackgroundTaskRecord["status"];
		type: BackgroundTaskRecord["type"];
		command: string | null;
		exitCode: number | null;
		tail: string;
		totalChars: number;
		truncated: boolean;
		/** True when the tail came from the live in-memory buffer. */
		live: boolean;
		startedAt: string;
		completedAt: string | null;
	} | null> {
		const limit = Math.max(1, Math.min(maxChars, OUTPUT_TAIL_MAX_CHARS));
		const row = await readQueryFirst(
			db
				.select({
					parentNarratorId: backgroundTasks.parentNarratorId,
					status: backgroundTasks.status,
					type: backgroundTasks.type,
					command: backgroundTasks.command,
					exitCode: backgroundTasks.exitCode,
					startedAt: backgroundTasks.startedAt,
					completedAt: backgroundTasks.completedAt,
					storedChars: sql<number>`coalesce(length(${backgroundTasks.output}), 0)`,
					// A portable SQL-side tail keeps large output off the JS boundary.
					storedTail: boundedOutputTail(backgroundTasks.output, limit),
				})
				.from(backgroundTasks)
				.where(eq(backgroundTasks.id, taskId))
				.limit(1),
			taskReadOptions(options, 1),
		);
		if (!row) return null;

		const buffered = row.status === "running" ? this.getOutputTailFromChunks(taskId, limit) : null;
		const tail = buffered ? buffered.tail : (row.storedTail ?? "");
		const totalChars = buffered ? buffered.totalChars : Number(row.storedChars) || 0;

		return {
			status: row.status,
			type: row.type,
			command: row.command,
			exitCode: row.exitCode,
			tail,
			totalChars,
			truncated: totalChars > tail.length,
			live: !!buffered,
			startedAt: row.startedAt,
			completedAt: row.completedAt,
		};
	}

	/**
	 * Join only the trailing `maxChars` of the in-memory chunk buffer. Returns
	 * null when no live buffer exists for the task (agent task, or a bash task
	 * whose runtime state was already cleaned up).
	 */
	private getOutputTailFromChunks(
		taskId: string,
		maxChars: number,
	): { tail: string; totalChars: number } | null {
		const chunks = this.outputChunks.get(taskId);
		if (!chunks) return null;
		let totalChars = 0;
		for (const chunk of chunks) totalChars += chunk.length;
		if (totalChars === 0) return { tail: "", totalChars: 0 };

		const parts: string[] = [];
		let remaining = maxChars;
		for (let i = chunks.length - 1; i >= 0 && remaining > 0; i--) {
			const chunk = chunks[i] as string;
			if (chunk.length <= remaining) {
				parts.push(chunk);
				remaining -= chunk.length;
			} else {
				parts.push(chunk.slice(chunk.length - remaining));
				remaining = 0;
			}
		}
		parts.reverse();
		return { tail: parts.join(""), totalChars };
	}

	/**
	 * Look up a background task by its alias within a specific parent narrator scope.
	 * Falls back to a global alias search if parentNarratorId is not provided.
	 * Used when the in-memory alias registry has been cleared (e.g. after agent loop ends).
	 */
	async getByAlias(
		alias: string,
		parentNarratorId?: string,
		options: RecoveryReadOptions = {},
	): Promise<BackgroundTaskRecord | null> {
		const conditions = [eq(backgroundTasks.alias, alias)];
		if (parentNarratorId) {
			conditions.push(eq(backgroundTasks.parentNarratorId, parentNarratorId));
		}
		const row = await readQueryFirst(
			db
				.select()
				.from(backgroundTasks)
				.where(and(...conditions))
				.orderBy(desc(backgroundTasks.createdAt))
				.limit(1),
			taskReadOptions(options, 1),
		);
		return row ?? null;
	}

	/**
	 * Record an extended Watch deadline on its running row, so restart recovery
	 * re-attaches the watch until the extended deadline rather than the first one.
	 * The command's `timeout` keeps its meaning, "ms from registration"; the write is
	 * a compare-and-set on the command it read, and never shortens a deadline.
	 */
	async extendWatchDeadline(taskId: string, deadlineAt: number): Promise<void> {
		const row = await this.getById(taskId);
		if (!row || row.status !== "running" || !row.command) return;
		const target = parseWatchCommand(row.command);
		if (!target || target.timeoutMs == null) return;
		const timeoutMs = Math.ceil(deadlineAt - Date.parse(row.createdAt));
		if (!Number.isFinite(timeoutMs) || timeoutMs <= target.timeoutMs) return;
		await db
			.update(backgroundTasks)
			.set({
				command: `${WATCH_COMMAND_PREFIX} ${formatWatchTarget({ ...target, timeoutMs })}`,
				updatedAt: new Date().toISOString(),
			})
			.where(
				and(
					eq(backgroundTasks.id, taskId),
					eq(backgroundTasks.status, "running"),
					eq(backgroundTasks.command, row.command),
				),
			);
	}

	/**
	 * Record the durable executor session a remote background command runs in. Written
	 * before the session is opened, so a restarted server can re-attach to it or stop it.
	 */
	async bindExecutorSession(taskId: string, binding: ExecutorSessionBinding): Promise<void> {
		const bound = await db
			.update(backgroundTasks)
			.set({ executorSessionJson: binding, updatedAt: new Date().toISOString() })
			.where(and(eq(backgroundTasks.id, taskId), eq(backgroundTasks.status, "running")))
			.returning({ id: backgroundTasks.id });
		if (bound.length === 0) throw new Error(`Background task ${taskId} is no longer running`);
	}

	/**
	 * Forget a binding whose session the executor refused (nothing runs there), before
	 * the command runs another way; restart recovery must not look for that session.
	 */
	async unbindExecutorSession(taskId: string): Promise<void> {
		await db
			.update(backgroundTasks)
			.set({ executorSessionJson: null, updatedAt: new Date().toISOString() })
			.where(eq(backgroundTasks.id, taskId));
	}

	/**
	 * Persist an alias to the background_tasks table so it survives
	 * in-memory registry cleanup across agent loop restarts.
	 */
	async updateAlias(taskId: string, alias: string): Promise<void> {
		await db
			.update(backgroundTasks)
			.set({ alias, updatedAt: new Date().toISOString() })
			.where(eq(backgroundTasks.id, taskId));
	}

	/**
	 * List tasks for a parent WITHOUT materializing each row's full `output`.
	 * The `output` column is replaced by a SQL-side `substr` preview so a parent
	 * with large accumulated outputs can't stall the JS main thread. `outputBytes`
	 * still reflects the true stored size; use `getById`/the /output endpoint for
	 * the complete text.
	 */
	async listByParent(
		parentNarratorId: string,
		options: RecoveryReadOptions = {},
	): Promise<BackgroundTaskRecord[]> {
		return this.listByParents([parentNarratorId], options);
	}

	async listByParents(
		parentNarratorIds: string[],
		options: RecoveryReadOptions = {},
	): Promise<BackgroundTaskRecord[]> {
		const parentIds = [...new Set(parentNarratorIds)].filter(Boolean);
		if (parentIds.length === 0) return [];
		const { output: _output, ...columns } = getTableColumns(backgroundTasks);
		return readQuery(
			db
				.select({
					...columns,
					// substr keeps one extra char so the summary can detect truncation
					// even when byte and char counts diverge (multi-byte output).
					output: sql<
						string | null
					>`substr(${backgroundTasks.output}, 1, ${LIST_OUTPUT_PREVIEW_CHARS + 1})`,
				})
				.from(backgroundTasks)
				.where(inArray(backgroundTasks.parentNarratorId, parentIds))
				.orderBy(desc(backgroundTasks.createdAt)),
			taskReadOptions(options),
		);
	}

	/**
	 * Bounded team view over BASH tasks, for the `TeamStatus` tool.
	 *
	 * `listSummariesByParents` is unbounded: it returns every row every parent in
	 * the team has ever spawned. That is survivable for the panel (which pages) but
	 * not for a tool whose output goes into the model's context — a long-lived
	 * narrator accumulates tasks continuously, so the listing grew without limit
	 * and eventually dominated the turn it was supposed to inform.
	 *
	 * Shape of the answer, and why:
	 * - Running rows come first and in full (capped). "What is still running" is the
	 *   question the tool exists to answer, and it cannot be expressed as an
	 *   ordering over `createdAt`.
	 * - Terminal rows are included only as a short recent tail. They are context, not
	 *   the answer, and `cleanupCompleted` already deletes them after 30 minutes —
	 *   so the tail is bounded in age as well as in count.
	 * - `omitted` reports what was left out, capped at TEAM_OMITTED_COUNT_CAP. A
	 *   silent cut would let the model conclude the team is idle when it is not.
	 *
	 * `query` searches alias/title/command across ALL rows (running and terminal),
	 * because an explicit search is a request to look past the default window.
	 *
	 * Only bash rows: agent members are listed from `narrators` (a background agent
	 * row and its narrator row are the same entity, and the narrator row is the one
	 * carrying status/title), so returning agent task rows here would double-list
	 * them. This also means no liveness overlay is needed — `continued` /
	 * `child_running` are derived for agent rows only.
	 *
	 * `output` is never read: the tool prints no output text, and the column holds
	 * up to 512 KB per row.
	 */
	async listTeamBashTasks(
		input: {
			parentNarratorIds: string[];
			/**
			 * Also include tasks started by every member of this root's team. Membership is
			 * resolved by a subquery inside the same statement, so a team with thousands of
			 * members never expands into thousands of bound parameters.
			 */
			teamRootId?: string;
			/** Max rows returned in total (running + terminal tail). */
			limit: number;
			/** Max terminal rows included when no `query` is given. */
			recentTerminalLimit: number;
			/** Free-text needle over alias / title / command. */
			query?: string;
		} & RecoveryReadOptions,
	): Promise<{
		tasks: BackgroundTaskSummary[];
		/** Rows matching the filter that were left out. */
		omitted: number;
		/** `omitted` hit TEAM_OMITTED_COUNT_CAP and is a lower bound. */
		omittedCapped: boolean;
	}> {
		return this.observeRead("team-bash", (observation) =>
			this.readTeamBashTasks(input, observation),
		);
	}

	private async readTeamBashTasks(
		input: Parameters<BackgroundTaskService["listTeamBashTasks"]>[0],
		observation: ReadObservation,
	): Promise<{ tasks: BackgroundTaskSummary[]; omitted: number; omittedCapped: boolean }> {
		const parentIds = [...new Set(input.parentNarratorIds)].filter(Boolean);
		readMetric(observation, "parentCount", parentIds.length);
		const teamRootId = input.teamRootId || undefined;
		if (parentIds.length === 0 && !teamRootId) {
			return { tasks: [], omitted: 0, omittedCapped: false };
		}

		const limit = Math.max(1, Math.trunc(input.limit));
		readMetric(observation, "pageLimit", limit);
		const needle = escapeLikeNeedle(input.query);
		const owners = or(
			parentIds.length > 0 ? inArray(backgroundTasks.parentNarratorId, parentIds) : undefined,
			teamRootId
				? sql`${backgroundTasks.parentNarratorId} IN (SELECT ${narrators.id} FROM ${narrators} WHERE ${teamMembersWhere(teamRootId)})`
				: undefined,
		);
		const scope = [owners, eq(backgroundTasks.type, "bash")];
		if (needle) {
			const like = `%${needle}%`;
			const match = or(
				sql`${backgroundTasks.alias} LIKE ${like} ESCAPE '\\'`,
				sql`${backgroundTasks.title} LIKE ${like} ESCAPE '\\'`,
				sql`${backgroundTasks.command} LIKE ${like} ESCAPE '\\'`,
			);
			if (match) scope.push(match);
		}

		// The preview column is deliberately replaced by NULL rather than omitted:
		// `reconcileSummaries` spreads whole rows, so the field has to exist.
		const { output: _output, ...columns } = getTableColumns(backgroundTasks);
		const selection = { ...columns, output: sql<string | null>`null` };

		// A search is a request to look past the default window, so it gets the whole
		// budget for terminal rows instead of the short tail.
		const terminalLimit = needle ? limit : Math.max(0, Math.trunc(input.recentTerminalLimit));

		const [runningRows, terminalRows] = await readStage(
			observation,
			"parallelTeamReadsAwaitMs",
			() =>
				Promise.all([
					readQuery(
						db
							.select(selection)
							.from(backgroundTasks)
							.where(and(...scope, eq(backgroundTasks.status, "running")))
							.orderBy(desc(backgroundTasks.createdAt), desc(backgroundTasks.id))
							.limit(limit + 1),
						taskReadOptions(input, limit + 1),
					),
					terminalLimit === 0
						? Promise.resolve([])
						: readQuery(
								db
									.select(selection)
									.from(backgroundTasks)
									.where(and(...scope, ne(backgroundTasks.status, "running")))
									.orderBy(desc(backgroundTasks.createdAt), desc(backgroundTasks.id))
									.limit(terminalLimit + 1),
								taskReadOptions(input, terminalLimit + 1),
							),
				]),
		);

		// Running rows keep their priority even when they overflow the budget: a
		// truncated running set is still the most useful answer available.
		const shownRunning = runningRows.slice(0, limit);
		const terminalBudget = Math.max(0, limit - shownRunning.length);
		const shownTerminal = terminalRows.slice(0, Math.min(terminalBudget, terminalLimit));
		const rows = [...shownRunning, ...shownTerminal];

		// `offset` counts rows in the scope, not the specific ones shown, so skipping
		// `rows.length` yields the correct remainder even though the shown set
		// reorders running rows ahead of newer terminal ones.
		readMetric(observation, "runningRows", runningRows.length);
		readMetric(observation, "terminalRows", terminalRows.length);
		readMetric(observation, "returnedRows", rows.length);
		const omitted = await readStage(observation, "teamCountAwaitMs", () =>
			this.countTeamBashTasks(scope, rows.length, input),
		);

		return {
			tasks: await this.reconcileSummaries(rows as BackgroundTaskRecord[], observation),
			omitted: Math.min(omitted, TEAM_OMITTED_COUNT_CAP),
			omittedCapped: omitted > TEAM_OMITTED_COUNT_CAP,
		};
	}

	/**
	 * How many matching rows exist beyond the first `skip`, capped.
	 *
	 * Written as a bounded id scan rather than `COUNT(*)` so a team with thousands
	 * of historical rows cannot turn a tool call into a full-table aggregate — the
	 * caller only needs "and N more", and beyond the cap "500+" is as actionable as
	 * an exact figure.
	 */
	private async countTeamBashTasks(
		scope: ReturnType<typeof and>[],
		skip: number,
		options: RecoveryReadOptions = {},
	): Promise<number> {
		const rows = await readQuery(
			db
				.select({ id: backgroundTasks.id })
				.from(backgroundTasks)
				.where(and(...scope))
				.orderBy(desc(backgroundTasks.createdAt), desc(backgroundTasks.id))
				.limit(TEAM_OMITTED_COUNT_CAP + 1)
				.offset(skip),
			taskReadOptions(options, TEAM_OMITTED_COUNT_CAP + 1),
		);
		return rows.length;
	}

	async listSummariesByParent(
		parentNarratorId: string,
		options: RecoveryReadOptions = {},
	): Promise<BackgroundTaskSummary[]> {
		return this.listSummariesByParents([parentNarratorId], options);
	}

	async listSummariesByParents(
		parentNarratorIds: string[],
		options: RecoveryReadOptions = {},
	): Promise<BackgroundTaskSummary[]> {
		return this.observeRead("summaries", async (observation) => {
			const parentIds = [...new Set(parentNarratorIds)].filter(Boolean);
			readMetric(observation, "parentCount", parentIds.length);
			if (parentIds.length === 0) return [];
			const rows = await readStage(observation, "taskReadAwaitMs", () =>
				this.listByParents(parentIds, options),
			);
			readMetric(observation, "taskRows", rows.length);
			const result = await this.reconcileSummaries(rows, observation, options);
			readMetric(observation, "returnedRows", result.length);
			return result;
		});
	}

	/** Read the maintained active closure; never discover historical descendants here. */
	private async descendantOccupancy(
		rootIds: string[],
		observation?: ReadObservation,
	): Promise<{
		childCounts: Map<string, number>;
		occupied: Set<string>;
	}> {
		await readStage(observation, "parallelOccupancyFlushAwaitMs", () =>
			backgroundOccupancyStore.flush(),
		);
		return readSync(observation, "occupancySnapshotSyncMs", () =>
			backgroundOccupancyStore.snapshot(rootIds),
		);
	}

	/**
	 * Reconcile persisted task rows against current narrator state.
	 *
	 * Split out of `listSummariesByParents` so the paged endpoint, the delta
	 * broadcaster and `TeamStatus` all derive `effectiveStatus` the same way. When
	 * these diverged, a delta could report `completed` for a row the paged endpoint
	 * called `continued`, and which one the panel showed depended on arrival order.
	 */
	private async reconcileSummaries(
		tasks: BackgroundTaskRecord[],
		observation?: ReadObservation,
		options: RecoveryReadOptions = {},
	): Promise<BackgroundTaskSummary[]> {
		const agentIds = [
			...new Set(
				tasks
					.filter((task) => task.type === "agent")
					.map((task) => task.subagentNarratorId ?? task.id),
			),
		];
		if (agentIds.length === 0) {
			return readSync(observation, "reconcileMapSyncMs", () =>
				tasks.map((task) => ({
					...task,
					effectiveStatus: task.status,
					currentNarratorStatus: null,
					activeChildTaskCount: 0,
					canCancelActiveWork: isCancellableTaskStatus(task.status),
				})),
			);
		}

		const narratorQuery = db
			.select({
				id: narrators.id,
				status: narrators.status,
				isBackground: narrators.isBackground,
				backgroundStatus: narrators.backgroundStatus,
				substatus: narrators.substatus,
				errorMessage: narrators.errorMessage,
			})
			.from(narrators)
			.where(inArray(narrators.id, agentIds));
		const [narratorRows, { childCounts }] = await Promise.all([
			readStage(observation, "parallelNarratorReadAwaitMs", () =>
				readQuery(narratorQuery, taskReadOptions(options)),
			),
			this.descendantOccupancy(agentIds, observation),
		]);
		const mappingStarted = readClock();
		const narratorState = new Map(narratorRows.map((row) => [row.id, row]));

		const result = tasks.map((task) => {
			const subagentNarratorId =
				task.type === "agent" ? (task.subagentNarratorId ?? task.id) : null;
			const currentNarrator = subagentNarratorId
				? (narratorState.get(subagentNarratorId) ?? null)
				: null;
			const currentNarratorStatus = currentNarrator?.status ?? null;
			const activeChildTaskCount = subagentNarratorId
				? (childCounts.get(subagentNarratorId) ?? 0)
				: 0;
			const effectiveStatus = resolveBackgroundTaskEffectiveStatus({
				taskStatus: task.status,
				currentNarratorStatus,
				currentNarratorIsBackground: currentNarrator?.isBackground,
				currentNarratorBackgroundStatus: currentNarrator?.backgroundStatus,
				currentNarratorSubstatus: currentNarrator?.substatus,
				currentNarratorErrorMessage: currentNarrator?.errorMessage,
				activeChildTaskCount,
			});
			return {
				...task,
				// A stale terminal row can carry the previous run's error text. Do not
				// show that text alongside a reconciled current-run status.
				output: effectiveStatus === task.status ? task.output : null,
				effectiveStatus,
				currentNarratorStatus,
				activeChildTaskCount,
				canCancelActiveWork:
					isCancellableTaskStatus(task.status) ||
					effectiveStatus === "continued" ||
					activeChildTaskCount > 0,
			};
		});
		readMetric(
			observation,
			"reconcileMapSyncMs",
			Number(observation?.reconcileMapSyncMs ?? 0) + readClock() - mappingStarted,
		);
		return result;
	}

	// ── Paged list surface ──────────────────────────────────────────────

	/**
	 * In-process liveness that the DB cannot see: a subagent whose agent loop is
	 * running right now reads as terminal in `background_tasks` (and `narrators`
	 * status can lag behind reality), so a purely persisted reconcile reports it as
	 * finished.
	 *
	 * This lives in the service rather than in the route because `activeCount`,
	 * `activeTasks`, the paged rows and the delta upserts must all agree. While the
	 * route applied it alone, a row could render as `continued` while the badge next
	 * to it said 0, and a delta could hand the client a `completed` row for a
	 * subagent the page had just called active.
	 *
	 * Lazily imported and cached like `getBroadcastFn`: narrator-session imports
	 * this service, so a static import would close a cycle.
	 */
	private async getLivenessFn(): Promise<((narratorId: string) => boolean) | null> {
		if (this._livenessFn) return this._livenessFn;
		try {
			const { isNarratorActive, isLoopRunning } = await import("./narrator-session");
			this._livenessFn = (narratorId: string) =>
				isNarratorActive(narratorId) || isLoopRunning(narratorId);
			return this._livenessFn;
		} catch {
			return null;
		}
	}

	/** Overlay in-process liveness onto reconciled rows. */
	private async applyLiveness(items: BackgroundTaskListItem[]): Promise<BackgroundTaskListItem[]> {
		if (items.length === 0) return items;
		const withProgress = await this.applyTransferProgress(items);
		const isLive = await this.getLivenessFn();
		if (!isLive) return withProgress;
		return withProgress.map((item) => {
			if (item.type !== "agent") return item;
			if (!isLive(item.subagentNarratorId ?? item.id)) return item;
			return {
				...item,
				effectiveStatus:
					item.effectiveStatus === "taken_over"
						? "taken_over"
						: item.status === "running"
							? "running"
							: "continued",
				currentNarratorStatus: "working",
				canCancelActiveWork: true,
			};
		});
	}

	/**
	 * Attach live byte progress to `transfer` rows by JOINING the owning
	 * `device_transfer_tasks` rows.
	 *
	 * Read-time rather than stored: progress changes every 500ms, and persisting it
	 * on the projection too would create two rows that must agree on a fast-moving
	 * value. Placed inside `applyLiveness` because that is the one funnel every list
	 * path already passes through (paged rows, the active set, and delta upserts) —
	 * attaching it anywhere else would give some surfaces a bar and others none.
	 *
	 * Bounded: only the transfer rows already in `items` are looked up, and only
	 * their small numeric columns. Terminal rows are skipped — a finished transfer's
	 * bar would sit at 100% saying nothing its summary does not.
	 */
	private async applyTransferProgress(
		items: BackgroundTaskListItem[],
	): Promise<BackgroundTaskListItem[]> {
		const transferRows = items.filter(
			(item) => item.type === "transfer" && isBackgroundTaskActiveStatus(item.effectiveStatus),
		);
		if (transferRows.length === 0) return items;
		const projectionIds = transferRows.map((item) => item.id);
		const owners = await readQuery(
			db
				.select({
					projectionId: backgroundTasks.id,
					direction: deviceTransferTasks.direction,
					bytesTransferred: deviceTransferTasks.bytesTransferred,
					totalBytes: deviceTransferTasks.totalBytes,
					filesTransferred: deviceTransferTasks.filesTransferred,
					totalFiles: deviceTransferTasks.totalFiles,
					currentFile: deviceTransferTasks.currentFile,
					startedAt: deviceTransferTasks.startedAt,
					updatedAt: deviceTransferTasks.updatedAt,
				})
				.from(backgroundTasks)
				.innerJoin(deviceTransferTasks, eq(backgroundTasks.transferTaskId, deviceTransferTasks.id))
				.where(inArray(backgroundTasks.id, projectionIds)),
			taskReadOptions(),
		);
		if (owners.length === 0) return items;
		const byProjection = new Map(owners.map((row) => [row.projectionId, row]));
		return items.map((item) => {
			const owner = byProjection.get(item.id);
			if (!owner) return item;
			const progress: ToolProgressPayload = {
				completed: owner.bytesTransferred,
				// Omitted rather than zeroed when unknown: a `total: 0` lets the client
				// compute 0% and paint a bar frozen at zero, which reads as a stalled
				// transfer instead of an unmeasurable one.
				...(owner.totalBytes != null && owner.totalBytes > 0 ? { total: owner.totalBytes } : {}),
				...(owner.totalFiles != null && owner.totalFiles > 1
					? { itemsDone: owner.filesTransferred, itemsTotal: owner.totalFiles }
					: {}),
				...(owner.currentFile ? { currentItem: owner.currentFile } : {}),
				// Elapsed spans the CURRENT run only (startedAt is re-stamped on resume),
				// so a transfer paused overnight does not report an overnight-long elapsed
				// and therefore a near-zero rate.
				...(owner.startedAt
					? {
							elapsedMs: Math.max(
								0,
								new Date(owner.updatedAt).getTime() - new Date(owner.startedAt).getTime(),
							),
						}
					: {}),
				phase: owner.direction,
			};
			return { ...item, progress };
		});
	}

	private toListItem(summary: BackgroundTaskSummary): BackgroundTaskListItem {
		const preview = toListPreview(summary.output);
		return {
			id: summary.id,
			type: summary.type,
			backgroundKind: summary.type === "bash" ? (summary.backgroundKind ?? "task") : "task",
			status: summary.status,
			effectiveStatus: summary.effectiveStatus,
			currentNarratorStatus: summary.currentNarratorStatus,
			activeChildTaskCount: summary.activeChildTaskCount,
			canCancelActiveWork: summary.canCancelActiveWork,
			command: summary.command,
			exitCode: summary.exitCode,
			toolUseId: summary.toolUseId,
			subagentNarratorId: summary.subagentNarratorId,
			subagentType: summary.subagentType,
			alias: summary.alias,
			title: summary.title,
			output: preview.preview,
			outputBytes: summary.outputBytes,
			outputTruncated: summary.outputTruncated,
			outputPreviewTruncated: preview.truncated,
			startedAt: summary.startedAt,
			completedAt: summary.completedAt,
			createdAt: summary.createdAt,
			legacy: false,
		};
	}

	/**
	 * Fetch specific rows as list items (used by the delta broadcaster).
	 * Bounded by the caller; never called with an unbounded id set.
	 */
	private async listItemsByIds(
		parentNarratorId: string,
		taskIds: string[],
	): Promise<BackgroundTaskListItem[]> {
		const ids = [...new Set(taskIds)].filter(Boolean);
		if (ids.length === 0) return [];
		const { output: _output, ...columns } = getTableColumns(backgroundTasks);
		const rows = await readQuery(
			db
				.select({
					...columns,
					output: sql<
						string | null
					>`substr(${backgroundTasks.output}, 1, ${LIST_OUTPUT_PREVIEW_CHARS + 1})`,
				})
				.from(backgroundTasks)
				.where(
					and(
						eq(backgroundTasks.parentNarratorId, parentNarratorId),
						inArray(backgroundTasks.id, ids),
					),
				),
			taskReadOptions(),
		);
		const summaries = await this.reconcileSummaries(rows);
		return this.applyLiveness(summaries.map((summary) => this.toListItem(summary)));
	}

	/**
	 * Narrator fallback: legacy background tasks, foreground children, and resumed
	 * children whose background projection has already been reaped.
	 *
	 * `backgroundResult` is read through `substr` for the same reason `output` is —
	 * this path used to return the whole column, and a single parent's history came
	 * to ~600 KB of long-finished results that the panel re-fetched every few
	 * seconds.
	 *
	 * Rows that ALSO have a unified task row are excluded. This is not only about
	 * old data: every background subagent alive today writes both
	 * (`narrators.is_background = 1` in subagent-runner/agent-runtime/run, then
	 * `createAgentTask` with the same id), so without this the current path yields
	 * each running subagent twice — double-counting `activeCount`, halving the
	 * effective page size, and letting the legacy projection (no alias, no
	 * toolUseId, no child count, no cancel affordance) win the client-side dedupe
	 * whenever the narrator row happens to sort first.
	 */
	private async listLegacyRows(
		parentNarratorId: string,
		opts: {
			cursor?: BackgroundTaskListCursor;
			limit: number;
			activeOnly?: boolean;
			ids?: string[];
			/** Skip the preview column entirely; for count-only callers. */
			omitOutput?: boolean;
		},
		observation?: ReadObservation,
	): Promise<BackgroundTaskListItem[]> {
		if (opts.activeOnly) await backgroundOccupancyStore.flush();
		const activeIds = opts.activeOnly
			? backgroundOccupancyStore.getActiveLegacyIds(parentNarratorId, opts.limit)
			: null;
		if (activeIds?.length === 0) return [];
		const conditions = [
			eq(narrators.parentNarratorId, parentNarratorId),
			// Execution mode is temporary, not membership: user continuations clear
			// isBackground, and foreground agents never set it in the first place.
			or(eq(narrators.isBackground, true), like(narrators.variant, "subagent:%")),
			notExists(
				db
					.select({ one: sql`1` })
					.from(backgroundTasks)
					.where(
						or(
							eq(backgroundTasks.id, narrators.id),
							and(
								eq(backgroundTasks.type, "agent"),
								eq(backgroundTasks.subagentNarratorId, narrators.id),
							),
						),
					),
			),
		];
		if (opts.ids) conditions.push(inArray(narrators.id, opts.ids));
		if (activeIds) conditions.push(inArray(narrators.id, activeIds));
		const cursorCondition = opts.cursor
			? listCursorCondition(opts.cursor, narrators.createdAt, narrators.id)
			: undefined;
		const query = db
			.select({
				id: narrators.id,
				subagentType: narrators.subagentType,
				substatus: narrators.substatus,
				errorMessage: narrators.errorMessage,
				isBackground: narrators.isBackground,
				backgroundStatus: narrators.backgroundStatus,
				backgroundResult: opts.omitOutput
					? sql<string | null>`null`
					: sql<
							string | null
						>`substr(${narrators.backgroundResult}, 1, ${LIST_OUTPUT_PREVIEW_CHARS + 1})`,
				backgroundResultChars: sql<number>`coalesce(length(${narrators.backgroundResult}), 0)`,
				backgroundCompletedAt: narrators.backgroundCompletedAt,
				status: narrators.status,
				createdAt: narrators.createdAt,
				title: narrators.title,
			})
			.from(narrators)
			.where(cursorCondition ? and(...conditions, cursorCondition) : and(...conditions))
			.orderBy(desc(narrators.createdAt), desc(narrators.id))
			.limit(opts.limit);

		const rows = await readStage(observation, "parallelLegacyDbAwaitMs", () =>
			readQuery(query, taskReadOptions({}, opts.limit)),
		);
		const { childCounts } = await this.descendantOccupancy(
			rows.map((row) => row.id),
			observation,
		);
		return this.applyLiveness(
			rows.map((row) => {
				const activeChildTaskCount = childCounts.get(row.id) ?? 0;
				const backgroundStatus =
					row.status === "archived" && row.backgroundStatus === "running"
						? "cancelled"
						: row.backgroundStatus;
				const status =
					backgroundStatus ??
					(row.status === "working" || row.status === "waiting" ? "running" : "completed");
				const effectiveStatus = resolveBackgroundTaskEffectiveStatus({
					taskStatus: status as BackgroundTaskRecord["status"],
					currentNarratorStatus: row.status,
					currentNarratorIsBackground: row.isBackground,
					currentNarratorBackgroundStatus: backgroundStatus,
					currentNarratorSubstatus: row.substatus,
					currentNarratorErrorMessage: row.errorMessage,
					activeChildTaskCount,
				});
				const chars = Number(row.backgroundResultChars) || 0;
				const preview = toListPreview(row.backgroundResult);
				return {
					id: row.id,
					type: "agent" as const,
					backgroundKind: "task" as const,
					status,
					effectiveStatus,
					currentNarratorStatus: row.status,
					activeChildTaskCount,
					canCancelActiveWork:
						isCancellableTaskStatus(status) ||
						effectiveStatus === "continued" ||
						activeChildTaskCount > 0,
					command: null,
					exitCode: null,
					toolUseId: null,
					subagentNarratorId: row.id,
					subagentType: row.subagentType,
					alias: null,
					title: row.title,
					output: preview.preview,
					outputBytes: chars,
					// The legacy path stores whatever the subagent returned, uncapped — so
					// nothing was lost at write time, only at preview time.
					outputTruncated: false,
					outputPreviewTruncated: preview.truncated,
					startedAt: row.createdAt,
					completedAt: row.backgroundCompletedAt,
					createdAt: row.createdAt,
					legacy: true,
				};
			}),
		);
	}

	private async listUnifiedItems(
		parentNarratorId: string,
		opts: {
			cursor?: BackgroundTaskListCursor;
			limit: number;
			activeOnly?: boolean;
			serviceOnly?: boolean;
			omitOutput?: boolean;
		},
		observation?: ReadObservation,
	): Promise<BackgroundTaskListItem[]> {
		const conditions = [eq(backgroundTasks.parentNarratorId, parentNarratorId)];
		if (opts.activeOnly) {
			await backgroundOccupancyStore.flush();
			const activeIds = backgroundOccupancyStore.getActiveTaskIds(parentNarratorId, {
				serviceOnly: opts.serviceOnly,
				limit: opts.limit,
			});
			if (activeIds.length === 0) return [];
			conditions.push(inArray(backgroundTasks.id, activeIds));
		}
		if (opts.serviceOnly) {
			conditions.push(
				eq(backgroundTasks.type, "bash"),
				eq(backgroundTasks.backgroundKind, "service"),
			);
		}
		const cursorCondition = opts.cursor
			? listCursorCondition(opts.cursor, backgroundTasks.createdAt, backgroundTasks.id)
			: undefined;
		const { output: _output, ...columns } = getTableColumns(backgroundTasks);
		const query = db
			.select({
				...columns,
				output: opts.omitOutput
					? sql<string | null>`null`
					: sql<
							string | null
						>`substr(${backgroundTasks.output}, 1, ${LIST_OUTPUT_PREVIEW_CHARS + 1})`,
			})
			.from(backgroundTasks)
			.where(cursorCondition ? and(...conditions, cursorCondition) : and(...conditions))
			.orderBy(desc(backgroundTasks.createdAt), desc(backgroundTasks.id))
			.limit(opts.limit);

		const rows = await readStage(observation, "parallelUnifiedDbAwaitMs", () =>
			readQuery(query, taskReadOptions({}, opts.limit)),
		);
		const summaries = await this.reconcileSummaries(rows, observation);
		return this.applyLiveness(summaries.map((summary) => this.toListItem(summary)));
	}

	/**
	 * Count tasks still doing work.
	 *
	 * Deliberately NOT `count(*) where status='running'`: a terminal row whose
	 * subagent was resumed in the foreground reads as `continued`, and a finished
	 * row whose subagent still has children running reads as `child_running`. Both
	 * are exactly what the panel badge exists to surface, and both are invisible to
	 * the raw status column. The candidate set is bounded by the active limit, so
	 * this never degrades into a full-table reconcile.
	 *
	 * `omitOutput` because this runs on EVERY delta broadcast: reading the preview
	 * column here would materialize up to 200 × 4 KB of strings on the main thread
	 * per frame only to return their count.
	 */
	async countActiveByParent(parentNarratorId: string): Promise<number> {
		return (await this.countActiveKindsByParent(parentNarratorId)).activeCount;
	}

	async countActiveKindsByParent(parentNarratorId: string): Promise<BackgroundTaskActiveCounts> {
		return (
			(await this.countActiveKindsByParentBatch([parentNarratorId])).get(parentNarratorId) ?? {
				activeCount: 0,
				activeWorkCount: 0,
				activeServiceCount: 0,
			}
		);
	}

	/**
	 * Batch variant of `countActiveByParent` for list surfaces (RecentTabs
	 * snapshot, GET /api/narrators) that render one badge per narrator.
	 *
	 * Counts come from the same maintained graph as single-parent and list reads.
	 * Only the returned work/service counts are capped; terminal history is never
	 * queried or ranked to answer a badge request.
	 */
	async countActiveByParentBatch(parentNarratorIds: string[]): Promise<Map<string, number>> {
		const counts = await this.countActiveKindsByParentBatch(parentNarratorIds);
		return new Map(
			[...counts]
				.filter(([, value]) => value.activeCount > 0)
				.map(([id, value]) => [id, value.activeCount]),
		);
	}

	/** Batch badges are a materialized read, independent of terminal task history. */
	async countActiveKindsByParentBatch(
		parentNarratorIds: string[],
	): Promise<Map<string, BackgroundTaskActiveCounts>> {
		const ids = [...new Set(parentNarratorIds.filter((id) => typeof id === "string" && id))];
		if (ids.length === 0) return new Map();
		await backgroundOccupancyStore.flush();
		return backgroundOccupancyStore.snapshot(ids).counts;
	}

	/** Load bounded, already-maintained active IDs; never rank historical agent rows. */
	private async listActiveItems(
		parentNarratorId: string,
		opts?: { omitOutput?: boolean },
		observation?: ReadObservation,
	): Promise<{ items: BackgroundTaskListItem[]; truncated: boolean }> {
		const limit = BACKGROUND_TASK_ACTIVE_LIMIT + 1;
		await backgroundOccupancyStore.flush();
		const activeIds = backgroundOccupancyStore.getActiveTaskIds(parentNarratorId, {
			serviceOnly: false,
			limit,
		});
		const { output: _output, ...columns } = getTableColumns(backgroundTasks);
		const [candidateRows, legacyActive, serviceActive] = await Promise.all([
			activeIds.length === 0
				? Promise.resolve([])
				: readQuery(
						db
							.select({
								...columns,
								output: opts?.omitOutput
									? sql<string | null>`null`
									: sql<
											string | null
										>`substr(${backgroundTasks.output}, 1, ${LIST_OUTPUT_PREVIEW_CHARS + 1})`,
							})
							.from(backgroundTasks)
							.where(
								and(
									eq(backgroundTasks.parentNarratorId, parentNarratorId),
									inArray(backgroundTasks.id, activeIds),
								),
							)
							.orderBy(desc(backgroundTasks.createdAt), desc(backgroundTasks.id))
							.limit(limit),
						taskReadOptions({}, limit),
					),
			this.listLegacyRows(parentNarratorId, {
				limit,
				activeOnly: true,
				omitOutput: opts?.omitOutput,
			}),
			this.listUnifiedItems(parentNarratorId, {
				limit,
				activeOnly: true,
				serviceOnly: true,
				omitOutput: opts?.omitOutput,
			}),
		]);
		const summaries = await this.reconcileSummaries(candidateRows, observation);
		const unifiedActive = await this.applyLiveness(
			summaries.map((summary) => this.toListItem(summary)),
		);
		const items = unifiedActive
			.filter((item) => isBackgroundTaskActiveStatus(item.effectiveStatus))
			.concat(legacyActive.filter((item) => isBackgroundTaskActiveStatus(item.effectiveStatus)))
			.sort(compareBackgroundTaskListItemsDesc);
		return {
			items: [
				...items.slice(0, BACKGROUND_TASK_ACTIVE_LIMIT),
				...serviceActive.slice(0, BACKGROUND_TASK_ACTIVE_LIMIT),
			].sort(compareBackgroundTaskListItemsDesc),
			truncated:
				items.length > BACKGROUND_TASK_ACTIVE_LIMIT ||
				serviceActive.length > BACKGROUND_TASK_ACTIVE_LIMIT,
		};
	}

	/**
	 * One cursor page of a parent's task list, newest first.
	 *
	 * Unified and legacy rows are two descending streams merged under one
	 * comparator, so a single `(createdAt, id)` cursor addresses both — a
	 * per-source cursor pair would have to be threaded through the client for no
	 * added precision.
	 *
	 * The version is read AFTER the rows so a delta that lands mid-query cannot be
	 * reported as already included: a client that refetches once too often is
	 * correct, one that skips a delta is not.
	 */
	async listPageByParent(
		parentNarratorId: string,
		opts?: { cursor?: string; limit?: number },
	): Promise<BackgroundTaskListPage> {
		return this.observeRead("page", (observation) =>
			this.readPageByParent(parentNarratorId, opts, observation),
		);
	}

	private async readPageByParent(
		parentNarratorId: string,
		opts: { cursor?: string; limit?: number } | undefined,
		observation: ReadObservation,
	): Promise<BackgroundTaskListPage> {
		readMetric(observation, "parentCount", 1);
		const limit = clampListLimit(opts?.limit);
		readMetric(observation, "pageLimit", limit);
		const cursor = decodeBackgroundTaskListCursor(opts?.cursor);
		const isFirstPage = !cursor;
		readMetric(observation, "isFirstPage", isFirstPage);

		// limit + 1 on each stream: the merge may take all of its rows from one
		// side, so both must be able to supply a full page plus the lookahead that
		// decides `nextCursor`.
		const [unified, legacy, active] = await Promise.all([
			readStage(observation, "parallelUnifiedPipelineAwaitMs", () =>
				this.listUnifiedItems(parentNarratorId, { cursor, limit: limit + 1 }, observation),
			),
			readStage(observation, "parallelLegacyPipelineAwaitMs", () =>
				this.listLegacyRows(parentNarratorId, { cursor, limit: limit + 1 }, observation),
			),
			isFirstPage
				? readStage(observation, "parallelActivePipelineAwaitMs", () =>
						this.listActiveItems(parentNarratorId, undefined, observation),
					)
				: Promise.resolve({ items: [] as BackgroundTaskListItem[], truncated: false }),
		]);

		readMetric(observation, "unifiedRows", unified.length);
		readMetric(observation, "legacyRows", legacy.length);
		readMetric(observation, "activeRows", active.items.length);
		const merged = readSync(observation, "mergeSortSyncMs", () =>
			[...unified, ...legacy].sort(compareBackgroundTaskListItemsDesc),
		);
		const hasMore = merged.length > limit;
		readMetric(observation, "hasMore", hasMore);
		const tasks = hasMore ? merged.slice(0, limit) : merged;
		const last = tasks.at(-1);

		// The first page already has the bounded active snapshot. A second async
		// count read could combine newer counts with older rows and a stale version.
		const serviceCount = active.items.filter(
			(item) => item.type === "bash" && item.backgroundKind === "service",
		).length;
		const counts = isFirstPage
			? {
					activeCount: active.items.length,
					activeWorkCount: active.items.length - serviceCount,
					activeServiceCount: serviceCount,
				}
			: await readStage(observation, "countActiveKindsAwaitMs", () =>
					this.countActiveKindsByParent(parentNarratorId),
				);
		readMetric(observation, "returnedRows", tasks.length);
		return {
			listEpoch: BACKGROUND_TASK_LIST_EPOCH,
			version: this.getListVersion(parentNarratorId),
			...counts,
			...(isFirstPage ? { activeTasks: active.items, activeTruncated: active.truncated } : {}),
			tasks,
			nextCursor:
				hasMore && last
					? encodeBackgroundTaskListCursor({ createdAt: last.createdAt, id: last.id })
					: null,
		};
	}

	/**
	 * Bounded snapshot for pre-paging clients still open after a server upgrade.
	 *
	 * They request the list without limit/cursor and unconditionally map both
	 * `tasks` and `legacySubagentTasks`. Legacy rows are already normalized into
	 * `tasks`, so an empty compatibility array prevents a successful HTTP response
	 * from throwing in their queryFn. They also cannot read `activeTasks` or page
	 * older history: include the capped active set alongside the first page, not
	 * the entire history. Keep the cursor from that original page unchanged.
	 */
	async listLegacySnapshotByParent(
		parentNarratorId: string,
	): Promise<BackgroundTaskListPage & { legacySubagentTasks: never[] }> {
		return this.observeRead("legacy-snapshot", async (observation) => {
			const page = await this.readPageByParent(parentNarratorId, undefined, observation);
			return readSync(observation, "snapshotMergeSortSyncMs", () => {
				const byId = new Map(page.tasks.map((task) => [task.id, task]));
				// The active read is fresher and wins if a row appears in both sets.
				for (const task of page.activeTasks ?? []) byId.set(task.id, task);
				readMetric(observation, "returnedRows", byId.size);
				return {
					...page,
					tasks: [...byId.values()].sort(compareBackgroundTaskListItemsDesc),
					legacySubagentTasks: [],
				};
			});
		});
	}

	/**
	 * Resolve an `Await({type:"agent"})` target (task id, alias, or subagent id) to
	 * the subagent narrator id.
	 *
	 * Exists so a tool card does not have to fetch the whole task list to learn one
	 * id — that lookup was the second polling source on this surface.
	 */
	async resolveSubagentNarratorId(
		parentNarratorId: string,
		target: string,
		options: RecoveryReadOptions = {},
	): Promise<string | null> {
		if (!target) return null;
		const row = await readQueryFirst(
			db
				.select({ id: backgroundTasks.id, subagentNarratorId: backgroundTasks.subagentNarratorId })
				.from(backgroundTasks)
				.where(
					and(
						eq(backgroundTasks.parentNarratorId, parentNarratorId),
						eq(backgroundTasks.type, "agent"),
						or(
							eq(backgroundTasks.id, target),
							eq(backgroundTasks.alias, target),
							eq(backgroundTasks.subagentNarratorId, target),
						),
					),
				)
				.orderBy(desc(backgroundTasks.createdAt))
				.limit(1),
			taskReadOptions(options, 1),
		);
		if (row) return row.subagentNarratorId ?? row.id;

		// Legacy path: the subagent narrator itself carries the background marker.
		const legacy = await readQueryFirst(
			db
				.select({ id: narrators.id })
				.from(narrators)
				.where(
					and(
						eq(narrators.parentNarratorId, parentNarratorId),
						eq(narrators.isBackground, true),
						eq(narrators.id, target),
					),
				)
				.limit(1),
			taskReadOptions(options, 1),
		);
		return legacy?.id ?? null;
	}

	// ── Operations ──────────────────────────────────────────────────────

	/** Own setup until its collector is registered, including async task creation/start. */
	runBashStartup<T>(start: () => Promise<T>): Promise<T> {
		this.bashLifecycle.assertAdmission();
		return this.bashLifecycle.trackTerminal(start());
	}

	trackBashCollector<T>(
		taskId: string,
		controller: AbortController,
		work: Promise<T>,
		processStarted = true,
	): Promise<T> {
		this.bashLifecycle.trackCollector(taskId, work, processStarted);
		const cleanupPreserved = () => {
			if (this.bashLifecycle.getSnapshot().preserving) this.cleanupRuntime(taskId, controller);
		};
		void work.then(cleanupPreserved, (error) => {
			cleanupPreserved();
			logger.warn("Background Bash collector failed", {
				taskId,
				error: String(error).slice(0, 1_000),
			});
		});
		const state = this.bashLifecycle.getSnapshot();
		if (state.stopped && !state.preserving) this.stopBashProcess(taskId, controller);
		return work;
	}

	markBashCollectorStarted(taskId: string): void {
		this.bashLifecycle.markCollectorStarted(taskId);
		if (!this.bashLifecycle.canStartTerminal(taskId)) {
			const timer = this.outputBroadcastTimers.get(taskId);
			if (timer) clearTimeout(timer);
			this.outputBroadcastTimers.delete(taskId);
		}
	}

	/** Freeze before request draining; killing must not wait on collector/DB settlement. */
	stopBashCollectors(options: { preserveProcesses?: boolean } = {}): void {
		this.bashLifecycle.stop(options);
		for (const timer of this.outputBroadcastTimers.values()) clearTimeout(timer);
		this.outputBroadcastTimers.clear();
		if (options.preserveProcesses) return;
		for (const taskId of this.bashLifecycle.getTaskIds()) {
			this.stopBashProcess(taskId, this.abortControllers.get(taskId));
		}
	}

	private stopBashProcess(taskId: string, controller?: AbortController): void {
		const detach = this.shutdownDetaches.get(taskId);
		if (detach) {
			// The executor keeps running it; the next server process re-attaches.
			this.bashLifecycle.preserveTask(taskId);
			try {
				detach();
			} catch (error) {
				logger.warn("Detach error during Bash shutdown", { taskId, error: String(error) });
			}
			return;
		}
		controller?.abort();
		try {
			this.killHandlers.get(taskId)?.();
		} catch (error) {
			logger.warn("Kill handler error during Bash shutdown", { taskId, error: String(error) });
		}
	}

	drainBashCollectors(options: { deadlineAt?: number } = {}): Promise<void> {
		return this.bashLifecycle.drain(options);
	}

	getBashShutdownSnapshot() {
		return this.bashLifecycle.getSnapshot();
	}

	/** Synchronous signal for process-exit handlers racing with cancellation publication. */
	isCancellationRequested(taskId: string): boolean {
		return this.abortControllers.get(taskId)?.signal.aborted ?? false;
	}

	async cancel(
		taskId: string,
		options?: RecoveryReadOptions & { assertAuthorized?: () => void },
	): Promise<boolean> {
		const ctrl = this.abortControllers.get(taskId);
		const task = await this.getById(taskId, options);
		if (!task || task.status !== "running") return false;
		if (ctrl !== this.abortControllers.get(taskId)) throw new RuntimeReadConflictError();
		return this.cancelObservedTask(task, ctrl, options?.assertAuthorized);
	}

	private async cancelObservedTask(
		task: BackgroundTaskRecord,
		ctrl?: AbortController,
		assertAuthorized?: () => void,
	): Promise<boolean> {
		const taskId = task.id;
		// getById yields: recheck trusted authority after it and before ANY cancellation
		// side effect. Authorization failures must propagate, never be swallowed as kill errors.
		assertAuthorized?.();
		if (ctrl !== this.abortControllers.get(taskId)) throw new RuntimeReadConflictError();
		const expectedRestartTask = observeRestartTask(task);
		if (resolveRuntimeQueueBackend() !== "postgres")
			runAtomicWrite(db, "background-task.cancelObservation", (tx) =>
				assertRestartTask(tx, expectedRestartTask),
			);
		const observation =
			task.type === "bash" &&
			(task.command?.startsWith(WATCH_COMMAND_PREFIX) ||
				task.command?.startsWith(TERMINAL_WATCH_COMMAND_PREFIX));
		const observationKillHandler = observation ? this.killHandlers.get(taskId) : undefined;
		// An observation has no process to stop. Persist its cancellation before dropping
		// its delivery owner; a failed write must leave the original watch retryable.
		if (observation && !(await this.markCancelled(taskId, ctrl, { expectedRestartTask })))
			return false;
		if (ctrl) {
			try {
				ctrl.abort();
			} catch {
				// already aborted
			}
		}

		const killHandler = observation ? observationKillHandler : this.killHandlers.get(taskId);
		if (killHandler) {
			try {
				killHandler();
			} catch (err) {
				logger.warn("Kill handler error during cancel", {
					taskId,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}

		if (observation) return true;
		const cancelled = await this.markCancelled(taskId, ctrl, { expectedRestartTask });
		if (!cancelled) return false;
		if (task.type === "agent") {
			await this.markAgentNarratorCancelled(task);
		}
		return true;
	}

	async cancelRunningByParent(
		parentNarratorId: string,
		options: RecoveryReadOptions = {},
	): Promise<number> {
		if (resolveRuntimeQueueBackend() === "postgres") {
			// PG path: named bounded read of running tasks, then cancel each through
			// the cancelTask composite (which handles CAS + publication atomically).
			const pub = getRuntimePublicationService();
			let cancelled = 0;
			let afterId: string | undefined;
			for (;;) {
				const page = await pub.readRunningStaleTasks(afterId);
				if (page.length === 0) break;
				const running = page.filter(
					(t) => t.parentNarratorId === parentNarratorId && t.type !== "transfer",
				);
				afterId = page.at(-1)?.id;
				for (const task of running) {
					const now = new Date().toISOString();
					const result = await pub.cancelTask({
						taskId: task.id,
						capturedOutput: null,
						capturedOutputBytes: 0,
						capturedTruncated: false,
						now,
					});
					if (result) {
						cancelled++;
						if (result.type === "agent") {
							await pub.cancelAgentNarrator({
								narratorId: task.subagentNarratorId ?? task.id,
								now,
							});
						}
						const ctrl = this.abortControllers.get(task.id);
						if (ctrl) {
							try {
								ctrl.abort();
							} catch {
								/* already aborted */
							}
						}
						const killHandler = this.killHandlers.get(task.id);
						if (killHandler) {
							try {
								killHandler();
							} catch (err) {
								logger.warn("Kill handler error during cancel", {
									taskId: task.id,
									error: err instanceof Error ? err.message : String(err),
								});
							}
						}
						eventBus.emit({
							type: "background_task:cancelled",
							taskId: task.id,
							parentNarratorId: result.parentNarratorId,
							taskType: result.type as BackgroundTaskType,
							...terminalWaitReceipt(result),
							output: result.output,
						});
						this.cleanupRuntime(task.id);
					}
				}
				if (running.length < 100) break;
			}
			return cancelled;
		}
		let cancelled = 0;
		for (;;) {
			const controllers = new Map(this.abortControllers);
			const running = await readQuery(
				db
					.select({
						...RESTART_TASK_COLUMNS,
						status: backgroundTasks.status,
						toolUseId: backgroundTasks.toolUseId,
					})
					.from(backgroundTasks)
					.where(
						and(
							eq(backgroundTasks.parentNarratorId, parentNarratorId),
							eq(backgroundTasks.status, "running"),
						),
					)
					.limit(100),
				taskReadOptions(options, 100),
			);
			if (running.length === 0) break;
			let pageProgress = 0;
			for (const task of running) {
				try {
					if (
						await this.cancelObservedTask(task as BackgroundTaskRecord, controllers.get(task.id))
					) {
						cancelled++;
						pageProgress++;
					}
				} catch (err) {
					logger.warn("Failed to cancel child background task", {
						parentNarratorId,
						taskId: task.id,
						error: err instanceof Error ? err.message : String(err),
					});
				}
			}
			if (pageProgress === 0) break;
		}
		return cancelled;
	}

	registerAbortController(taskId: string, ctrl: AbortController): void {
		this.abortControllers.set(taskId, ctrl);
	}

	/**
	 * Silently end a background task row because the user took it over.
	 * Unlike markCancelled, this emits NO cancellation events/broadcasts — the
	 * subagent is now driven directly by the user (its narrator carries the
	 * taken_over state). Sets the row to "cancelled" so the await/background
	 * paths fall through to narrator-state handling and report it as taken over.
	 */
	async markTakenOver(taskId: string, expectedAbortController?: AbortController): Promise<void> {
		if (!this.ownsAbortController(taskId, expectedAbortController)) return;
		const now = new Date().toISOString();
		// Named bounded composite on both backends: PG uses withPgRetry, SQLite
		// uses runAtomicWrite. Takeover intentionally emits no cancellation event.
		const pub = getRuntimePublicationService();
		const updated = await pub.markTakenOver({ taskId, now });
		this.cleanupRuntime(taskId, expectedAbortController);
		// The LIST still changed: the row left `running`.
		if (updated) this.queueTaskUpsert(updated.parentNarratorId, taskId);
	}

	unregisterAbortController(taskId: string, ctrl?: AbortController): void {
		if (ctrl && this.abortControllers.get(taskId) !== ctrl) return;
		this.abortControllers.delete(taskId);
	}

	/**
	 * Restore a taken-over background task row to its terminal result after the
	 * user stops takeover. The row was set to "cancelled" by markTakenOver during
	 * takeover; this rewrites it to completed/failed with the real output so the
	 * parent's Await path returns the actual result instead of a stale cancel.
	 * Emits NO events/broadcasts — the completion notification is pushed by
	 * finalizeTakenOverBackgroundSubagent.
	 */
	async finalizeTakenOver(taskId: string, hasError: boolean, output: string): Promise<void> {
		const now = new Date().toISOString();
		// Named bounded composite on both backends: CAS cancelled → terminal,
		// durable result publication, and retry/transaction semantics stay aligned.
		const pub = getRuntimePublicationService();
		const updated = await pub.finalizeTakeover({ taskId, hasError, output, now });
		this.cleanupRuntime(taskId);
		if (updated) this.queueTaskUpsert(updated.parentNarratorId, taskId);
	}

	/**
	 * Register how to stop observing a collector whose process outlives this server (an
	 * executor session). Shutdown then detaches it instead of killing it, and leaves its
	 * row running for the next server process.
	 */
	registerShutdownDetach(taskId: string, detach: () => void): void {
		this.shutdownDetaches.set(taskId, detach);
	}

	registerKillHandler(taskId: string, handler: () => void): void {
		this.killHandlers.set(taskId, handler);
		const state = this.bashLifecycle.getSnapshot();
		if (state.stopped && !state.preserving && this.bashLifecycle.getTaskIds().has(taskId)) {
			this.stopBashProcess(taskId, this.abortControllers.get(taskId));
		}
	}

	// ── Bash output management ──────────────────────────────────────────

	appendOutput(taskId: string, chunk: string): void {
		if (!this.bashLifecycle.canStartTerminal(taskId)) return;
		// Defensive cap: stop accumulating if we've exceeded the in-memory limit
		const currentBytes = this.outputByteCounts.get(taskId) ?? 0;
		const chunkBytes = Buffer.byteLength(chunk, "utf-8");
		if (currentBytes >= MAX_MEMORY_OUTPUT_BYTES) return;
		this.outputByteCounts.set(taskId, currentBytes + chunkBytes);

		const chunks = this.outputChunks.get(taskId);
		if (chunks) {
			chunks.push(chunk);
		} else {
			this.outputChunks.set(taskId, [chunk]);
		}

		// Use cached parentNarratorId — no DB lookup needed
		const parentNarratorId = this.parentNarratorCache.get(taskId);
		if (parentNarratorId) {
			eventBus.emit({
				type: "background_task:output",
				taskId,
				parentNarratorId,
				chunk,
			});

			// Throttled WS broadcast — at most once per 2 seconds per task
			if (!this.outputBroadcastTimers.has(taskId)) {
				this.outputBroadcastTimers.set(
					taskId,
					setTimeout(() => {
						this.outputBroadcastTimers.delete(taskId);
						if (this.bashLifecycle.isStopped || !this.bashLifecycle.canStartTerminal(taskId))
							return;
						const totalBytes = (this.outputChunks.get(taskId) ?? []).reduce(
							(sum, c) => sum + Buffer.byteLength(c, "utf-8"),
							0,
						);
						this.getBroadcastFn().then((fn) => {
							if (
								fn &&
								!this.bashLifecycle.isStopped &&
								this.bashLifecycle.canStartTerminal(taskId)
							) {
								fn(parentNarratorId, {
									type: "background_task_output",
									narratorId: parentNarratorId,
									taskId,
									outputBytes: totalBytes,
								});
							}
						});
					}, 2000),
				);
			}
		}
	}

	getOutputBuffer(taskId: string): string | null {
		const chunks = this.outputChunks.get(taskId);
		if (!chunks || chunks.length === 0) return null;
		return chunks.join("");
	}

	// ── Event-driven waiting ────────────────────────────────────────────

	async waitForCompletion(
		taskId: string,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<WaitResult> {
		const deadline = Date.now() + timeoutMs;
		// Terminal intent commits before idle, but a waiter must observe the complete
		// finalizer (including visible status), not its intermediate task-row commit.
		const afterFinalizer = async (result: WaitResult): Promise<WaitResult> => {
			if (result.publicationRun?.producerKind !== "agent" || !result.terminalResultReceived)
				return result;
			const { getRunControl } = await import("./agent-runtime/ownership");
			const run = getRunControl(taskId);
			if (run?.logicalRunId !== result.publicationRun.logicalRunId) return result;
			// Keep the caller's original cancellation and budget during this last,
			// bounded wait too; a blocked status write must not strand Await.
			return new Promise<WaitResult>((resolve) => {
				const cleanup = () => {
					clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
				};
				const onAbort = () => {
					cleanup();
					resolve({ status: "aborted", output: this.getOutputBuffer(taskId) });
				};
				const timer = setTimeout(
					() => {
						cleanup();
						resolve({ status: "timeout", output: this.getOutputBuffer(taskId) });
					},
					Math.max(0, deadline - Date.now()),
				);
				signal?.addEventListener("abort", onAbort, { once: true });
				void run.terminal.then(() => {
					cleanup();
					resolve(result);
				});
				if (signal?.aborted) onAbort();
			});
		};
		// Check if already done
		const task = await this.getById(taskId);
		if (task && task.status !== "running") {
			return afterFinalizer({
				status: toWaitStatus(task.status),
				output: task.output,
				...terminalWaitReceipt(task),
			});
		}

		const result = await new Promise<WaitResult>((resolve) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;

			const cleanup = () => {
				if (settled) return;
				settled = true;
				if (timer) clearTimeout(timer);
				eventBus.off("background_task:completed", onCompleted);
				eventBus.off("background_task:failed", onFailed);
				eventBus.off("background_task:cancelled", onCancelled);
				signal?.removeEventListener("abort", onAbort);
			};

			const onCompleted = (event: {
				taskId: string;
				output: string | null;
				publicationRun?: PublicationRun;
			}) => {
				if (settled || event.taskId !== taskId) return;
				cleanup();
				resolve({
					status: "completed",
					output: event.output,
					terminalResultReceived: true,
					publicationRun: event.publicationRun,
				});
			};
			const onFailed = (event: {
				taskId: string;
				error: string | null;
				status?: "failed" | "timeout";
				publicationRun?: PublicationRun;
			}) => {
				if (settled || event.taskId !== taskId) return;
				cleanup();
				resolve({
					status: toWaitStatus(event.status ?? "failed"),
					output: event.error,
					terminalResultReceived: true,
					publicationRun: event.publicationRun,
				});
			};
			const onCancelled = (event: {
				taskId: string;
				output?: string | null;
				publicationRun?: PublicationRun;
			}) => {
				if (settled || event.taskId !== taskId) return;
				const output = event.output === undefined ? this.getOutputBuffer(taskId) : event.output;
				cleanup();
				resolve({
					status: "cancelled",
					output,
					terminalResultReceived: event.output !== undefined,
					publicationRun: event.publicationRun,
				});
			};

			const onAbort = () => {
				cleanup();
				resolve({ status: "aborted", output: this.getOutputBuffer(taskId) });
			};

			eventBus.on("background_task:completed", onCompleted);
			eventBus.on("background_task:failed", onFailed);
			eventBus.on("background_task:cancelled", onCancelled);

			if (signal) {
				if (signal.aborted) {
					cleanup();
					resolve({ status: "aborted", output: this.getOutputBuffer(taskId) });
					return;
				}
				signal.addEventListener("abort", onAbort, { once: true });
			}

			timer = setTimeout(() => {
				cleanup();
				resolve({ status: "timeout", output: this.getOutputBuffer(taskId) });
			}, timeoutMs);

			// Terminal events are not replayed to late listeners. Re-read after subscribing
			// to close the gap between the initial check and listener registration.
			void this.getById(taskId)
				.then((fresh) => {
					if (settled || !fresh || fresh.status === "running") return;
					cleanup();
					resolve({
						status: toWaitStatus(fresh.status),
						output: fresh.output,
						...terminalWaitReceipt(fresh),
					});
				})
				.catch(() => {
					// Live lifecycle listeners remain authoritative if the recheck fails.
				});
		});
		return afterFinalizer(result);
	}

	async waitForText(
		taskId: string,
		text: string,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<WaitResult> {
		// Check persisted state first. Completed tasks have already had their
		// in-memory output buffer cleaned up, so relying on the buffer would wait
		// until timeout and return empty output.
		const task = await this.getById(taskId);
		if (task && task.status !== "running") {
			return {
				status: task.output?.includes(text) ? "found" : toWaitStatus(task.status),
				output: task.output,
				...terminalWaitReceipt(task),
			};
		}

		// Check if already in buffer
		const buf = this.getOutputBuffer(taskId);
		if (buf?.includes(text)) {
			return { status: "found", output: buf };
		}

		return new Promise<WaitResult>((resolve) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;

			const cleanup = () => {
				if (settled) return;
				settled = true;
				if (timer) clearTimeout(timer);
				eventBus.off("background_task:output", onOutput);
				eventBus.off("background_task:completed", onCompleted);
				eventBus.off("background_task:failed", onFailed);
				eventBus.off("background_task:cancelled", onCancelled);
				signal?.removeEventListener("abort", onAbort);
			};

			const onOutput = (event: { taskId: string }) => {
				if (settled || event.taskId !== taskId) return;
				const currentBuf = this.getOutputBuffer(taskId) ?? "";
				if (currentBuf.includes(text)) {
					cleanup();
					resolve({ status: "found", output: currentBuf });
				}
			};

			const onCompleted = (event: {
				taskId: string;
				output: string | null;
				publicationRun?: PublicationRun;
			}) => {
				if (settled || event.taskId !== taskId) return;
				const output = event.output ?? "";
				cleanup();
				resolve({
					status: output.includes(text) ? "found" : "completed",
					output,
					terminalResultReceived: true,
					publicationRun: event.publicationRun,
				});
			};

			const onFailed = (event: {
				taskId: string;
				error: string | null;
				status?: "failed" | "timeout";
				publicationRun?: PublicationRun;
			}) => {
				if (settled || event.taskId !== taskId) return;
				const output = event.error ?? "";
				cleanup();
				resolve({
					status: output.includes(text) ? "found" : toWaitStatus(event.status ?? "failed"),
					output,
					terminalResultReceived: true,
					publicationRun: event.publicationRun,
				});
			};

			const onCancelled = (event: {
				taskId: string;
				output?: string | null;
				publicationRun?: PublicationRun;
			}) => {
				if (settled || event.taskId !== taskId) return;
				const finalBuf = event.output === undefined ? this.getOutputBuffer(taskId) : event.output;
				cleanup();
				resolve({
					status: finalBuf?.includes(text) ? "found" : "cancelled",
					output: finalBuf,
					terminalResultReceived: event.output !== undefined,
					publicationRun: event.publicationRun,
				});
			};

			const onAbort = () => {
				cleanup();
				resolve({ status: "aborted", output: this.getOutputBuffer(taskId) });
			};

			eventBus.on("background_task:output", onOutput);
			eventBus.on("background_task:completed", onCompleted);
			eventBus.on("background_task:failed", onFailed);
			eventBus.on("background_task:cancelled", onCancelled);

			if (signal) {
				if (signal.aborted) {
					cleanup();
					resolve({ status: "aborted", output: this.getOutputBuffer(taskId) });
					return;
				}
				signal.addEventListener("abort", onAbort, { once: true });
			}

			timer = setTimeout(() => {
				cleanup();
				resolve({ status: "timeout", output: this.getOutputBuffer(taskId) });
			}, timeoutMs);

			// Output/terminal events are not replayed to late listeners. Re-read both the
			// persisted row and the live tail after subscribing to close that gap.
			void this.getById(taskId)
				.then((fresh) => {
					if (settled || !fresh) return;
					if (fresh.status !== "running") {
						const output = fresh.output ?? "";
						cleanup();
						resolve({
							status: output.includes(text) ? "found" : toWaitStatus(fresh.status),
							output: fresh.output,
							...terminalWaitReceipt(fresh),
						});
						return;
					}
					const currentBuf = this.getOutputBuffer(taskId) ?? "";
					if (currentBuf.includes(text)) {
						cleanup();
						resolve({ status: "found", output: currentBuf });
					}
				})
				.catch(() => {
					// Live output/lifecycle listeners remain authoritative if the recheck fails.
				});
		});
	}

	// ── Notification drain ──────────────────────────────────────────────

	async drainCompletedNotifications(
		parentNarratorId: string,
		options: RecoveryReadOptions = {},
	): Promise<CompletedNotification[]> {
		// Only a short preview is needed here — never read the full output column.
		const selection = {
			id: backgroundTasks.id,
			logicalRunId: backgroundTasks.logicalRunId,
			type: backgroundTasks.type,
			title: recoveryText(backgroundTasks.title),
			alias: recoveryText(backgroundTasks.alias),
			status: backgroundTasks.status,
			outputPreview: recoveryText(sql`substr(${backgroundTasks.output}, 1, ${PREVIEW_LENGTH + 1})`),
		};
		const rows = await readQuery(
			db
				.select(selection)
				.from(backgroundTasks)
				.where(
					and(
						eq(backgroundTasks.parentNarratorId, parentNarratorId),
						eq(backgroundTasks.notified, false),
						// "Not running" is NOT the same as "finished": a paused transfer is
						// stopped but resumable. Notifying on it would tell the model a
						// transfer completed when in fact it is waiting to be resumed — and
						// because the row is then marked `notified`, the REAL completion would
						// never be announced.
						notInArray(backgroundTasks.status, ["running", "paused"]),
					),
				)
				.limit(1_000),
			taskReadOptions(options, 1_000),
		);

		if (rows.length === 0) return [];

		// Batch-mark all as notified in a single UPDATE
		const now = new Date().toISOString();
		const ids = rows.map((r) => r.id);
		runAtomicWrite(db, "background-task.drainNotifications", (tx) => {
			const current = tx
				.select(selection)
				.from(backgroundTasks)
				.where(
					and(
						inArray(backgroundTasks.id, ids),
						eq(backgroundTasks.parentNarratorId, parentNarratorId),
						eq(backgroundTasks.notified, false),
					),
				)
				.limit(1_000)
				.all();
			const byId = new Map(current.map((row) => [row.id, row]));
			if (rows.some((row) => JSON.stringify(byId.get(row.id)) !== JSON.stringify(row)))
				throw new RuntimeReadConflictError();
			tx.update(backgroundTasks)
				.set({ notified: true, updatedAt: now })
				.where(inArray(backgroundTasks.id, ids))
				.run();
		});

		return rows.map((row) => ({
			id: row.id,
			type: row.type,
			title: row.title,
			alias: row.alias,
			status: row.status,
			outputPreview: row.outputPreview
				? row.outputPreview.length > PREVIEW_LENGTH
					? `${row.outputPreview.slice(0, PREVIEW_LENGTH)}…`
					: row.outputPreview
				: "",
		}));
	}

	// ── Synchronous bash notification drain ─────────────────────────────

	/**
	 * Enqueue a finished bash task.
	 *
	 * Writes to the shared `parent-injection-queue` rather than a queue of its own: the
	 * turn boundary needs ONE order across bash completions, agent completions and
	 * `Send` reports, otherwise the drain has to invent a sequence (which is how a
	 * subagent's completion came to be shown before the message that preceded it).
	 */
	private pushBashNotification(
		parentNarratorId: string,
		notification: CompletedNotification,
	): void {
		// Result + intent already committed in commitTerminalTask. This is only a wake hint.
		void parentNarratorId;
		void notification;
		runtimePublication.schedule();
	}

	// ── Recovery / continuation guards ──────────────────────────────────

	beginAgentContinuation(taskId: string): void {
		this.activeAgentContinuations.add(taskId);
	}

	endAgentContinuation(taskId: string): void {
		this.activeAgentContinuations.delete(taskId);
	}

	/**
	 * Cancel background task rows whose in-memory executor was lost in an unclean
	 * restart.
	 *
	 * ## Why BOTH types, and why bash used to leak
	 *
	 * A `running` row only means something while the process/executor that owns it is
	 * alive in THIS process: the row is the durable half, the executor is the half that
	 * actually reports the terminal state. An unclean exit destroys the second half and
	 * leaves the first, so every surviving `running` row is a lie that nothing else will
	 * ever correct.
	 *
	 * This used to filter `type = "agent"`, which left `type = "bash"` rows pinned at
	 * `running` forever: the child process is gone, so no `markCompleted` will ever fire;
	 * `Await` waits out its full timeout on an event that cannot arrive; and
	 * `cleanupCompleted`'s `ne(status, "running")` refuses to reap them, so they
	 * accumulate for the lifetime of the database. (`killAll` only runs on the graceful
	 * shutdown path, which is exactly the path that does NOT leave stale rows.)
	 *
	 * Bash rows are unconditionally stale, never protected: `narrator_tool_continuations`
	 * has no `background_bash` kind, so a background command has no resume path — nothing
	 * can re-adopt a dead child process. Only agent rows can appear in
	 * `protectedTaskIds` (from `background_agent` continuations), because a subagent CAN
	 * be resumed from persisted state.
	 *
	 * ## Why this cancels rather than delivering a completion
	 *
	 * A restart is an environment event, not a result the model asked for, so this
	 * deliberately does NOT push an injection — it mirrors `markCancelled`, which also
	 * only emits and broadcasts. The row reaching a terminal state is what unblocks
	 * `Await` (via the `cancelled` event) and what makes the row reapable; the parent's
	 * timeline is not owed a bubble for a server bounce.
	 */
	async recoverStaleTasksAfterRestart(
		protectedTaskIds: ReadonlySet<string> = new Set(),
		afterId?: string,
		options: RecoveryReadOptions = {},
	): Promise<number> {
		const deferred: DeferredRestartWatch[] = [];
		const recovered = await this.recoverStaleTaskPages(
			protectedTaskIds,
			afterId,
			options,
			deferred,
		);
		// Targets are settled or re-attached by now, so a resumed watch observes their
		// post-restart state rather than racing the scan that produces it.
		return recovered + (await this.resumeDeferredWatches(deferred));
	}

	/**
	 * Re-attach each deferred watch to its target; a watch that cannot be
	 * re-attached ends with the restart notice, exactly as it would have without this.
	 */
	private async resumeDeferredWatches(deferred: readonly DeferredRestartWatch[]): Promise<number> {
		// Once every terminal watch has had its chance, terminal output held for text
		// watches that nobody resumed can flow again.
		const closeRestoredAnchors = async () => {
			const { closeRestoredWatchAnchors } = await import("./terminal-watch-service");
			closeRestoredWatchAnchors();
		};
		if (deferred.length === 0) {
			await closeRestoredAnchors();
			return 0;
		}
		const { resumeWatchAfterRestart } = await import("./watch-service");
		const resumeOne = async ({ task, row, target }: DeferredRestartWatch): Promise<boolean> => {
			try {
				if (await resumeWatchAfterRestart(row, target)) return true;
			} catch (error) {
				logger.warn("Watch could not be re-attached after restart", {
					taskId: task.id,
					error: String(error),
				});
			}
			try {
				await this.markFailed(task.id, TERMINAL_WATCH_RESTART_NOTICE, undefined, undefined, {
					expectedRestartTask: task,
				});
			} catch (error) {
				// Left running: the next restart's recovery ends it.
				logger.warn("Restart watch interruption could not be saved", {
					taskId: task.id,
					error: String(error),
				});
			}
			return false;
		};
		let resumed = 0;
		for (const watch of deferred)
			if (watch.target.type !== "terminal" && (await resumeOne(watch))) resumed++;
		if (resumed) logger.info("Re-attached lifecycle watches after restart", { resumed });
		// Terminal watches wait for the terminal reattach that startup runs concurrently; keep
		// that wait off narrator recovery so it never delays startup readiness.
		const terminalWatches = deferred.filter((watch) => watch.target.type === "terminal");
		if (terminalWatches.length)
			void (async () => {
				let reattached = 0;
				for (const watch of terminalWatches) if (await resumeOne(watch)) reattached++;
				if (reattached)
					logger.info("Re-attached terminal watches after restart", { resumed: reattached });
			})().finally(closeRestoredAnchors);
		else await closeRestoredAnchors();
		return deferred.length;
	}

	/**
	 * A `running` agent row whose run already ended normally is not "interrupted by a restart":
	 * the turn finished in this database and only the projection was never settled (a recovered
	 * run that ended with delivery disabled). Settle such a row with the outcome the run actually
	 * produced — its own last answer — instead of replacing that answer with a restart notice.
	 *
	 * This serves historical rows and crash-after-end cases only: the run finalizer settles every
	 * projection it ends itself, so a healthy server never reaches this branch.
	 */
	private async classifyStaleAgentRepairs(
		staleTasks: readonly {
			id: string;
			type: string;
			subagentNarratorId?: string | null;
			logicalRunId?: string | null;
		}[],
		checkpoints: ReadonlyMap<string, StaleNarratorCheckpoint>,
		options: RecoveryReadOptions,
	): Promise<Map<string, { status: "completed"; text: string }>> {
		const repairs = new Map<string, { status: "completed"; text: string }>();
		const candidates = staleTasks
			.filter((task) => task.type === "agent")
			.map((task) => ({
				task,
				narratorId: task.subagentNarratorId ?? task.id,
			}))
			.filter(({ task, narratorId }) => {
				const checkpoint = checkpoints.get(narratorId);
				if (!checkpoint || checkpoint.logicalRunId !== task.logicalRunId) return false;
				// A finished turn leaves the session idle; an interrupted projection does not.
				return checkpoint.status === "idle";
			});
		if (!candidates.length) return repairs;
		for (const { task, narratorId } of candidates) {
			const checkpoint = checkpoints.get(narratorId);
			// The session's NEWEST turn, by start order: a later follow-up that never closed its turn
			// outranks the previous answer, so it can never be reported as that answer.
			const turn = await this.readLatestTurn(narratorId, options);
			if (
				!checkpoint ||
				!turn ||
				turn.status !== "completed" ||
				turn.stopReason !== "end_turn" ||
				// The same finished turn must be the one that left this session idle.
				!turn.endedAt ||
				!checkpoint.lastMessageAt ||
				Math.abs(Date.parse(checkpoint.lastMessageAt) - Date.parse(turn.endedAt)) > 5_000
			)
				continue;
			repairs.set(task.id, {
				status: "completed",
				text:
					(await this.readRunLastAnswer(
						narratorId,
						await this.readRunHistoryStartSeq(narratorId, options),
						options,
					)) ?? "Run ended before restart; its background projection was settled afterwards.",
			});
		}
		return repairs;
	}

	/**
	 * One narrator's newest turn, by start order and never by end time: an open turn has no end,
	 * so ordering by end would let an older, finished turn answer for a run that was cut off.
	 */
	private async readLatestTurn(
		narratorId: string,
		options: RecoveryReadOptions,
	): Promise<{ status: string; stopReason: string | null; endedAt: string | null } | undefined> {
		return readQueryFirst(
			db
				.select({
					status: narratorTurns.status,
					stopReason: narratorTurns.stopReason,
					endedAt: narratorTurns.endedAt,
				})
				.from(narratorTurns)
				.where(eq(narratorTurns.narratorId, narratorId))
				.orderBy(desc(narratorTurns.startedAt))
				.limit(1),
			taskReadOptions(options, 1),
		);
	}

	/** Where this session's current run starts in its own history, for scoping its last answer. */
	private async readRunHistoryStartSeq(
		narratorId: string,
		options: RecoveryReadOptions,
	): Promise<number> {
		const row = await readQueryFirst(
			db
				.select({ runtimeRegistrationJson: narrators.runtimeRegistrationJson })
				.from(narrators)
				.where(eq(narrators.id, narratorId))
				.limit(1),
			{ ...options, executionPolicy: "worker-required", maxRows: 1 },
		);
		const stored = row?.runtimeRegistrationJson as unknown;
		if (stored === null || stored === undefined) return 0;
		try {
			// Worker reads return the raw column text; in-process reads return the parsed object.
			const parsed = typeof stored === "string" ? JSON.parse(stored) : stored;
			return readRuntimeRegistrationColumn(parsed)?.run?.historyStartSeq ?? 0;
		} catch {
			return 0;
		}
	}

	/** The answer this run produced last: an assistant message this run's own history contains. */
	private async readRunLastAnswer(
		narratorId: string,
		afterSeq: number,
		options: RecoveryReadOptions,
	): Promise<string | null> {
		const row = await readQueryFirst(
			db
				.select({ text: narratorMessages.contentText })
				.from(narratorMessageRefs)
				.innerJoin(narratorMessages, eq(narratorMessages.id, narratorMessageRefs.messageId))
				.where(
					and(
						eq(narratorMessageRefs.narratorId, narratorId),
						gt(narratorMessageRefs.seq, afterSeq),
						eq(narratorMessages.narratorId, narratorId),
						eq(narratorMessages.role, "assistant"),
					),
				)
				.orderBy(desc(narratorMessageRefs.seq))
				.limit(1),
			{ ...options, executionPolicy: "worker-required", maxRows: 1 },
		);
		const text = row?.text?.trim();
		return text ? text : null;
	}

	private async recoverStaleTaskPages(
		protectedTaskIds: ReadonlySet<string>,
		afterId: string | undefined,
		options: RecoveryReadOptions,
		deferred: DeferredRestartWatch[],
	): Promise<number> {
		const page =
			resolveRuntimeQueueBackend() === "postgres"
				? await getRuntimePublicationService().readRunningStaleTasks(afterId)
				: await readQuery(
						db
							.select(RESTART_TASK_COLUMNS)
							.from(backgroundTasks)
							.where(
								and(
									eq(backgroundTasks.status, "running"),
									afterId ? gt(backgroundTasks.id, afterId) : undefined,
								),
							)
							.orderBy(asc(backgroundTasks.id))
							.limit(101),
						taskReadOptions(options, 101),
					);
		const scanned = page.slice(0, 100);
		const nextPage = async () => {
			if (page.length <= 100) return 0;
			await new Promise<void>((resolve) => setImmediate(resolve));
			return this.recoverStaleTaskPages(protectedTaskIds, scanned.at(-1)?.id, options, deferred);
		};
		// A failed source transaction may have left a same-run terminal checkpoint.
		// Finish it through the one run finalizer before the generic stale-task path
		// can replace the answer with a synthetic restart cancellation.
		const restoredTerminals = new Set<string>();
		const agentIds = [
			...new Set(
				scanned
					.filter((task) => task.type === "agent")
					.map((task) => task.subagentNarratorId ?? task.id),
			),
		];
		const checkpointColumns = {
			id: narrators.id,
			status: narrators.status,
			logicalRunId: narrators.logicalRunId,
			backgroundCompletedAt: narrators.backgroundCompletedAt,
			substatus: narrators.substatus,
			lastMessageAt: narrators.lastMessageAt,
		};
		const checkpoints = new Map(
			(agentIds.length
				? await readQuery(
						db
							.select(checkpointColumns)
							.from(narrators)
							.where(inArray(narrators.id, agentIds))
							.limit(100),
						taskReadOptions(options, 100),
					)
				: []
			).map((row) => [row.id, row]),
		);
		// Protection promises that a live continuation will settle the row. That promise only
		// holds while its run can still be resumed (or a person still holds it): a run whose turn
		// already ended in this database will never be mounted again, so keeping its row protected
		// would pin it at `running` forever — the one state no later restart repairs.
		const resumableNarratorIds = new Set(
			[...checkpoints.values()]
				.filter((row) => restartResumable(row) || restartHeld(row))
				.map((row) => row.id),
		);
		for (const task of scanned) {
			if (task.type !== "agent" || !task.logicalRunId || protectedTaskIds.has(task.id)) continue;
			const checkpoint = checkpoints.get(task.subagentNarratorId ?? task.id);
			if (
				checkpoint?.logicalRunId !== task.logicalRunId ||
				!checkpoint.backgroundCompletedAt ||
				!parseSubstatus(checkpoint.substatus).includes(`terminal_run:${task.logicalRunId}`)
			)
				continue;
			const { startNarratorRun } = await import("./agent-runtime/run");
			const handle = await startNarratorRun({
				narratorId: checkpoint.id,
				locale: "en",
				text: "",
				recovered: true,
				resumeRunId: task.logicalRunId,
			});
			if (handle.started) await handle.completion;
			// A live owner or failed commit retains its reservation/checkpoint; never
			// fall through and publish a different terminal for the same run.
			restoredTerminals.add(task.id);
		}
		// Durable services survive a planned restart: re-attach to the ones still running,
		// and settle the ones that ended while no server was watching from their own exit
		// file instead of the generic "outcome unknown".
		const settledServices = new Set<string>();
		// A remote command in a durable executor session is still the executor's: re-attach
		// to it (whatever its kind) instead of reporting its outcome unknown. A held narrator's
		// protection does not apply: re-attaching observes a started command, it never runs it.
		for (const task of scanned) {
			if (task.type !== "bash") continue;
			const row = await this.getById(task.id);
			if (row?.status !== "running" || !row.executorSessionJson) continue;
			await this.recoverExecutorSessionTask(task, row.executorSessionJson);
			settledServices.add(task.id);
		}
		for (const task of scanned) {
			if (task.type !== "bash" || task.backgroundKind !== "service") continue;
			if (settledServices.has(task.id)) continue;
			if (await this.recoverDurableService(task.id, task.parentNarratorId, task))
				settledServices.add(task.id);
		}
		// Lifecycle watches (no pattern) whose deadline has not passed keep running: they
		// are re-attached after every page is recovered (see `resumeDeferredWatches`).
		const deferredWatchIds = new Set<string>();
		for (const task of scanned) {
			if (
				task.type !== "bash" ||
				!task.logicalRunId ||
				!task.command?.startsWith(WATCH_COMMAND_PREFIX)
			)
				continue;
			const row = await this.getById(task.id);
			if (!row || row.status !== "running") continue;
			const target = parseWatchCommand(row.command);
			if (!restartResumableWatch(target, row.createdAt)) continue;
			deferred.push({
				task,
				row: {
					id: row.id,
					parentNarratorId: row.parentNarratorId,
					alias: row.alias,
					createdAt: row.createdAt,
					principal: restartWatchPrincipal(row.principalJson),
				},
				target,
			});
			deferredWatchIds.add(task.id);
		}
		const staleTasks = scanned
			.filter(
				(task) =>
					!restoredTerminals.has(task.id) &&
					!settledServices.has(task.id) &&
					!deferredWatchIds.has(task.id),
			)
			// Only an agent row can be protected — see the note above on why a bash row
			// has no resume path to protect. A protected row whose run can no longer be
			// resumed is stale like any other (see `resumableNarratorIds`).
			.filter(
				(task) =>
					task.type === "bash" ||
					!protectedTaskIds.has(task.id) ||
					!resumableNarratorIds.has(task.subagentNarratorId ?? task.id),
			);
		if (staleTasks.length === 0) return settledServices.size + (await nextPage());

		const now = new Date().toISOString();
		// A transfer is the one kind that SURVIVES a restart. Its owning
		// `device_transfer_tasks` row keeps a resume checkpoint and is itself recovered
		// as `paused` (see DeviceTransferTaskStore.recoverInterrupted), so cancelling
		// the projection would make the drawer say "cancelled" about a transfer the user
		// can still resume — the two halves would disagree about the same transfer, and
		// the drawer is the half the user reads.
		const committedTerminals = new Map<string, RestartTerminal>();
		const transferIds = staleTasks.filter((t) => t.type === "transfer").map((t) => t.id);
		const endedIds = staleTasks.filter((t) => t.type !== "transfer").map((t) => t.id);

		if (transferIds.length > 0) {
			if (resolveRuntimeQueueBackend() === "postgres") {
				const pub = getRuntimePublicationService();
				for (const taskId of transferIds)
					await pub.pauseStaleTransfer({
						taskId,
						now,
						notice: TRANSFER_RESTART_PAUSE_NOTICE,
					});
			} else {
				runAtomicWrite(db, "background-task.pauseStaleTransfers", (tx) => {
					for (const task of staleTasks) if (task.type === "transfer") assertRestartTask(tx, task);
					tx.update(backgroundTasks)
						.set({
							status: "paused",
							// No completedAt: the task has not completed, and stamping one would
							// make `cleanupCompleted`'s age filter eligible to reap a live transfer.
							updatedAt: now,
							output: TRANSFER_RESTART_PAUSE_NOTICE,
						})
						.where(
							and(inArray(backgroundTasks.id, transferIds), eq(backgroundTasks.status, "running")),
						)
						.run();
				});
			}
		}
		if (endedIds.length > 0) {
			const repairs = await this.classifyStaleAgentRepairs(staleTasks, checkpoints, options);
			for (const task of staleTasks) {
				if (task.type === "transfer") continue;
				const isObservation =
					task.type === "bash" &&
					typeof task.command === "string" &&
					(task.command.startsWith(TERMINAL_WATCH_COMMAND_PREFIX) ||
						task.command.startsWith(WATCH_COMMAND_PREFIX));
				const repair = repairs.get(task.id);
				const text =
					repair?.text ??
					(isObservation
						? TERMINAL_WATCH_RESTART_NOTICE
						: task.type === "bash"
							? "Execution outcome unknown after restart; the command was not rerun."
							: "Background task was interrupted by a server restart.");
				const status = repair?.status ?? (task.type === "bash" ? "failed" : "cancelled");
				const eventKind = status as "failed" | "cancelled" | "completed";

				// PG path: one named terminal-transition composite owns the CAS and intent.
				// Never touch the SQLite Drizzle handle on this branch: a successful task update
				// followed by a failed publication would otherwise leave a non-atomic terminal.
				if (resolveRuntimeQueueBackend() === "postgres") {
					const pub = getRuntimePublicationService();
					// `expected` is this page's scanned row: a row that was re-run,
					// re-owned or re-bound since the scan is skipped, as on SQLite.
					await pub.recoverStaleTask({
						taskId: task.id,
						text,
						eventKind,
						now,
						expected: task as PgStaleTaskRow,
						...(repair ? { narratorBackgroundStatus: repair.status } : {}),
					});
					continue;
				}

				// SQLite path: existing synchronous transaction.
				const producerKind = task.type as "agent" | "bash";
				const terminal = runAtomicWrite(
					db,
					"background-task.recoverStaleTask",
					(tx): RestartTerminal => {
						assertRestartTask(tx, task);
						if (task.type === "agent") {
							const narratorId = task.subagentNarratorId ?? task.id;
							const observed = checkpoints.get(narratorId);
							const current = tx
								.select(checkpointColumns)
								.from(narrators)
								.where(eq(narrators.id, narratorId))
								.limit(1)
								.get();
							if (
								(observed?.logicalRunId && observed.logicalRunId !== task.logicalRunId) ||
								JSON.stringify(current) !== JSON.stringify(observed)
							)
								throw new RuntimeReadConflictError();
							tx.update(narrators)
								.set({
									// A settled projection is no longer background work. A run whose turn
									// actually finished keeps the flag the delivered path leaves behind.
									...(status === "cancelled" ? { isBackground: false } : {}),
									backgroundStatus: status,
									backgroundResult: text,
									backgroundCompletedAt: now,
									updatedAt: now,
								})
								.where(eq(narrators.id, narratorId))
								.run();
						}
						const source = {
							producerKind,
							taskId: task.id,
							recipientId: task.parentNarratorId,
						};
						const run = task.logicalRunId
							? taskPublicationRun(task)
							: isObservation
								? runtimePublication.newBashRun(task.id, task.parentNarratorId)
								: task.type === "bash" && !task.toolCallId && !task.executionAttempt
									? runtimePublication.store.registerLegacyUnknownBashFailure(source, tx)
									: runtimePublication.store.registerLegacyRunningRunSlots(
											source,
											{ kind: "persisted_task" },
											{},
											tx,
										);
						if (isObservation && !task.logicalRunId) runtimePublication.reserve(run, tx);
						tx.update(backgroundTasks)
							.set({
								logicalRunId: run.logicalRunId,
								status,
								output: text,
								outputBytes: Buffer.byteLength(text),
								completedAt: now,
								updatedAt: now,
							})
							.where(and(eq(backgroundTasks.id, task.id), eq(backgroundTasks.status, "running")))
							.run();
						// A run whose reservation is gone can never publish a terminal: settle the
						// row alone instead of throwing, which would roll this repair back.
						// Publish only what this run still holds a slot for: an already-assigned id whose
						// reservation was released can never commit, so it settles alone.
						if (runtimePublication.store.hasReservedSlotFor(run, eventKind, tx))
							runtimePublication.commit(
								{
									...run,
									eventKind,
									resultRef: runtimePublication.persistResult(run, text, tx),
									summary: text,
								},
								tx,
							);
						else
							logger.warn("Stale background task settled without a publication reservation", {
								taskId: task.id,
								logicalRunId: run.logicalRunId,
								status,
							});
						if (
							task.type === "bash" &&
							!isObservation &&
							!run.logicalRunId.startsWith("legacy:unknown:")
						)
							runtimePublication.store.consumeAwaitedTerminal(run, tx);
						return {
							id: task.id,
							type: task.type as BackgroundTaskType,
							parentNarratorId: task.parentNarratorId,
							logicalRunId: run.logicalRunId,
							status,
							output: text,
						};
					},
				);
				committedTerminals.set(task.id, terminal);
			}
			if (resolveRuntimeQueueBackend() === "postgres") getRuntimePublicationService().schedule();
			else runtimePublication.schedule();
		}

		// Only agent tasks carry a subagent narrator whose background fields describe the
		// run; a bash task has no narrator row of its own to reset.
		const narratorIds = [
			...new Set(
				staleTasks
					.filter((task) => task.type === "agent")
					.map((task) => task.subagentNarratorId ?? task.id),
			),
		];

		backgroundOccupancyStore.refreshNarrators(narratorIds);
		for (const task of staleTasks) {
			backgroundOccupancyStore.refreshTask(task.id);
			this.cleanupRuntime(task.id);
			// A paused transfer emits NOTHING here. The `cancelled` event is what
			// unblocks a waiting `Await`, and answering "cancelled" for a transfer that
			// is merely paused would tell the model the transfer is over. An Await that
			// waits out its timeout is recoverable; a wrong terminal answer is not.
			if (task.type === "transfer") continue;
			const recovered =
				resolveRuntimeQueueBackend() === "postgres"
					? await this.getById(task.id)
					: committedTerminals.get(task.id);
			if (!recovered || recovered.status === "running") continue;
			const receipt = terminalWaitReceipt(recovered);
			if (recovered.status === "completed") {
				eventBus.emit({
					type: "background_task:completed",
					taskId: recovered.id,
					parentNarratorId: recovered.parentNarratorId,
					taskType: recovered.type,
					output: recovered.output,
					...receipt,
				});
			} else if (recovered.status === "failed" || recovered.status === "timeout") {
				eventBus.emit({
					type: "background_task:failed",
					taskId: recovered.id,
					parentNarratorId: recovered.parentNarratorId,
					taskType: recovered.type,
					status: recovered.status,
					error: recovered.output,
					...receipt,
				});
			} else {
				eventBus.emit({
					type: "background_task:cancelled",
					taskId: recovered.id,
					parentNarratorId: recovered.parentNarratorId,
					taskType: recovered.type,
					output: recovered.output,
					...receipt,
				});
			}
		}
		// One invalidate per parent rather than per-row upserts: recovery rewrites a
		// whole cohort at once, and the clients that care were disconnected across
		// the restart anyway (their epoch already differs).
		for (const parentNarratorId of new Set(staleTasks.map((task) => task.parentNarratorId))) {
			void this.broadcastListDelta(parentNarratorId, { invalidate: true }).catch(() => {});
		}
		let bashCount = 0;
		for (const task of staleTasks) if (task.type === "bash") bashCount++;
		logger.info("Recovered stale background tasks after restart", {
			count: staleTasks.length,
			bash: bashCount,
			agent: staleTasks.length - bashCount - transferIds.length,
			// Reported separately because these were PAUSED, not cancelled — the log is
			// how an operator tells "work was destroyed" from "work is resumable".
			transferPaused: transferIds.length,
		});
		return staleTasks.length + settledServices.size + (await nextPage());
	}

	/**
	 * Recover one `running` service row a previous server process left behind.
	 *
	 * Returns true when the row was handled here (re-attached, or settled from the service's
	 * own exit record); false leaves it to the generic stale-task path — the service predates
	 * durable services or its manifest was never written, so nothing proves its outcome.
	 */
	private async recoverDurableService(
		taskId: string,
		parentNarratorId: string,
		observed: RestartTaskObservation,
	): Promise<boolean> {
		const durable = await import("../lib/agent/execution/durable-service");
		if (!durable.isDurableServiceSupported()) return false;
		let adopted: Awaited<ReturnType<typeof durable.adoptDurableService>>;
		try {
			adopted = await durable.adoptDurableService(taskId);
		} catch (error) {
			logger.warn("Background service adoption failed", { taskId, error: String(error) });
			return false;
		}
		if (adopted) {
			try {
				if (resolveRuntimeQueueBackend() !== "postgres")
					runAtomicWrite(db, "background-task.adoptService", (tx) =>
						assertRestartTask(tx, observed),
					);
			} catch (error) {
				adopted.handle.detach();
				throw error;
			}
			const { handle, manifest } = adopted;
			const ctrl = new AbortController();
			this.outputChunks.set(taskId, []);
			this.outputByteCounts.set(taskId, 0);
			this.parentNarratorCache.set(taskId, parentNarratorId);
			this.registerAbortController(taskId, ctrl);
			const remaining =
				manifest.timeoutMs === undefined
					? undefined
					: manifest.startedAt + manifest.timeoutMs - Date.now();
			const { monitorBackgroundBash } = await import("../lib/agent/tools/bash");
			const lifecycle = Promise.resolve().then(() =>
				monitorBackgroundBash({
					taskId,
					handle,
					bgAbort: ctrl,
					backgroundKind: "service",
					timeoutMs: remaining,
				}),
			);
			this.trackBashCollector(taskId, ctrl, lifecycle, false);
			this.queueTaskUpsert(parentNarratorId, taskId);
			logger.info("Re-attached background service after restart", {
				taskId,
				pid: manifest.pid,
			});
			return true;
		}

		const outcome = await durable.readOrphanedServiceOutcome(taskId);
		if (!outcome.hasManifest || outcome.exitCode === null) {
			// No proof of how it ended (legacy pipe-backed service, or killed before the
			// wrapper could record a status). The generic path reports "outcome unknown".
			await durable.removeServiceArtifacts(taskId);
			return false;
		}
		this.parentNarratorCache.set(taskId, parentNarratorId);
		const text =
			`${outcome.logTail}\n[exit code: ${outcome.exitCode}]\n` +
			`Background service exited while NarraFork was restarting (exit code: ${outcome.exitCode}).`;
		const settled = await this.markFailed(taskId, text, outcome.exitCode, undefined, {
			expectedRestartTask: observed,
			...(observed.logicalRunId ? { expectedRun: taskPublicationRun(observed) } : {}),
		});
		if (!settled) throw new RuntimeReadConflictError();
		await durable.removeServiceArtifacts(taskId);
		return true;
	}

	/**
	 * Re-attach to a remote background command a previous server process left running in a
	 * durable executor session. The device may be offline: the handle waits for it, and the
	 * executor enforces the command's deadline meanwhile. A session the executor no longer
	 * has ends the task as failed with that reason, not as a silent success.
	 */
	private async recoverExecutorSessionTask(
		observed: RestartTaskObservation,
		binding: ExecutorSessionBinding,
	): Promise<void> {
		const taskId = observed.id;
		if (resolveRuntimeQueueBackend() !== "postgres")
			runAtomicWrite(db, "background-task.adoptExecutorSession", (tx) =>
				assertRestartTask(tx, observed),
			);
		const { RemoteSessionExecHandle } = await import("./remote-session-exec");
		const handle = new RemoteSessionExecHandle(binding, {});
		const ctrl = new AbortController();
		this.outputChunks.set(taskId, []);
		this.outputByteCounts.set(taskId, 0);
		this.parentNarratorCache.set(taskId, observed.parentNarratorId);
		this.registerAbortController(taskId, ctrl);
		const remaining =
			binding.timeoutMs === undefined
				? undefined
				: Date.parse(binding.startedAt) + binding.timeoutMs - Date.now();
		const { monitorBackgroundBash } = await import("../lib/agent/tools/bash");
		const lifecycle = Promise.resolve().then(() =>
			monitorBackgroundBash({
				taskId,
				handle,
				bgAbort: ctrl,
				backgroundKind: observed.backgroundKind === "service" ? "service" : "task",
				timeoutMs: remaining,
			}),
		);
		this.trackBashCollector(taskId, ctrl, lifecycle, false);
		this.queueTaskUpsert(observed.parentNarratorId, taskId);
		logger.info("Re-attached remote background command after restart", {
			taskId,
			deviceId: binding.deviceId,
			sessionId: binding.sessionId,
		});
	}

	/**
	 * Remove leftover service directories that no running service row references (the row
	 * was deleted, or a crash happened between settle and cleanup). Bounded and best effort.
	 */
	async sweepOrphanedServiceArtifacts(): Promise<void> {
		const durable = await import("../lib/agent/execution/durable-service");
		if (!durable.isDurableServiceSupported()) return;
		if (resolveRuntimeQueueBackend() === "postgres") return;
		const running = await readQuery(
			db
				.select({ id: backgroundTasks.id })
				.from(backgroundTasks)
				.where(
					and(
						eq(backgroundTasks.status, "running"),
						eq(backgroundTasks.type, "bash"),
						eq(backgroundTasks.backgroundKind, "service"),
					),
				)
				.limit(1_000),
			taskReadOptions({}, 1_000),
		);
		await durable.sweepServiceArtifacts(new Set(running.map((row) => row.id)));
	}

	/**
	 * @deprecated Use {@link recoverStaleTasksAfterRestart}, which also reaps stale
	 * `bash` rows. Kept as a thin alias so an out-of-tree caller does not silently lose
	 * the agent cleanup it already depends on.
	 */
	async recoverStaleAgentTasksAfterRestart(
		protectedTaskIds: ReadonlySet<string> = new Set(),
	): Promise<number> {
		return this.recoverStaleTasksAfterRestart(protectedTaskIds);
	}

	// ── Cleanup ─────────────────────────────────────────────────────────

	/**
	 * Delete completed/failed/cancelled tasks older than the given retention period.
	 * Uses a single SQL query with WHERE conditions — no N+1.
	 *
	 * B6 fix: on the PostgreSQL backend, the entire select + publication filter +
	 * delete runs inside a named composite (one withPgRetry transaction). On SQLite,
	 * the original sync path is preserved.
	 */
	async cleanupCompleted(
		olderThanMs: number = CLEANUP_RETENTION_MS,
		options: RecoveryReadOptions = {},
	): Promise<number> {
		const cutoff = new Date(Date.now() - olderThanMs).toISOString();

		if (resolveRuntimeQueueBackend() === "postgres") {
			// B6 fix: use the named PG composite. The activeAgentContinuations
			// filter is applied post-composite (it's in-memory state, not a DB
			// predicate).
			const pub = getRuntimePublicationService();
			const results = await pub.cleanupTasks({
				cutoff,
				limit: 100,
				excludedStatuses: ["running", "paused"],
				excludedNarratorStatuses: ["working", "waiting"],
				subagentPath: "subagentNarratorId",
			});
			const filtered = results.filter((r) => !this.activeAgentContinuations.has(r.id));
			if (filtered.length === 0) return 0;
			for (const row of filtered) this.cleanupRuntime(row.id);
			this.broadcastCleanupDelta(filtered);
			logger.debug("Cleaned up completed background tasks (PG)", {
				deleted: filtered.length,
			});
			return filtered.length;
		}

		// A bounded source-retention pass. Pending outbox/mailbox pointers keep their result alive.
		const rows = await readQuery(
			db
				.select({
					id: backgroundTasks.id,
					logicalRunId: backgroundTasks.logicalRunId,
					status: backgroundTasks.status,
					completedAt: backgroundTasks.completedAt,
					parentNarratorId: backgroundTasks.parentNarratorId,
					type: backgroundTasks.type,
					subagentNarratorId: backgroundTasks.subagentNarratorId,
				})
				.from(backgroundTasks)
				.where(
					and(
						// `paused` is excluded alongside `running`: a paused transfer is
						// resumable work, not a finished row. Reaping it would delete the
						// drawer entry for a transfer the user can still continue — and since
						// the owning device_transfer_tasks row survives, the transfer would
						// resume with no task card anywhere.
						notInArray(backgroundTasks.status, ["running", "paused"]),
						lt(backgroundTasks.completedAt, cutoff),
						// A takeover temporarily cancels the projection, not the work. Keep
						// it while the child is held/running so its finalizer retains a row.
						notExists(
							db
								.select({ one: sql`1` })
								.from(narrators)
								.where(
									and(
										eq(
											narrators.id,
											sql`coalesce(${backgroundTasks.subagentNarratorId}, ${backgroundTasks.id})`,
										),
										or(
											inArray(narrators.status, ["working", "waiting"]),
											like(narrators.substatus, '%"taken_over"%'),
											like(narrators.substatus, '%"manual_override"%'),
										),
									),
								),
						),
					),
				)
				.limit(100),
			taskReadOptions(options, 100),
		);
		if (rows.length === 0) return 0;
		const deletable = runAtomicWrite(db, "background-task.cleanupCompleted", (tx) => {
			const eligible = rows.filter(
				(row) =>
					!this.activeAgentContinuations.has(row.id) &&
					(!row.logicalRunId ||
						!runtimePublication.hasPendingSourceInTransaction(taskPublicationRun(row), tx)),
			);
			if (eligible.length === 0) return [];
			const removed = tx
				.delete(backgroundTasks)
				.where(
					and(
						or(
							...eligible.map((row) =>
								and(
									eq(backgroundTasks.id, row.id),
									eq(backgroundTasks.parentNarratorId, row.parentNarratorId),
									eq(backgroundTasks.type, row.type),
									row.subagentNarratorId === null
										? isNull(backgroundTasks.subagentNarratorId)
										: eq(backgroundTasks.subagentNarratorId, row.subagentNarratorId),
									eq(backgroundTasks.status, row.status),
									row.completedAt === null
										? isNull(backgroundTasks.completedAt)
										: eq(backgroundTasks.completedAt, row.completedAt),
									row.logicalRunId === null
										? isNull(backgroundTasks.logicalRunId)
										: eq(backgroundTasks.logicalRunId, row.logicalRunId),
								),
							),
						),
						notInArray(backgroundTasks.status, ["running", "paused"]),
						lt(backgroundTasks.completedAt, cutoff),
						// A takeover temporarily cancels the projection, not the work. Keep
						// it while the child is held/running so its finalizer retains a row.
						notExists(
							db
								.select({ one: sql`1` })
								.from(narrators)
								.where(
									and(
										eq(
											narrators.id,
											sql`coalesce(${backgroundTasks.subagentNarratorId}, ${backgroundTasks.id})`,
										),
										or(
											inArray(narrators.status, ["working", "waiting"]),
											like(narrators.substatus, '%"taken_over"%'),
											like(narrators.substatus, '%"manual_override"%'),
										),
									),
								),
						),
					),
				)
				.returning({ id: backgroundTasks.id })
				.all();
			if (removed.length !== eligible.length) throw new RuntimeReadConflictError();
			return eligible;
		});
		if (deletable.length === 0) return 0;

		for (const row of deletable) {
			backgroundOccupancyStore.refreshTask(row.id);
			if (row.type === "agent")
				backgroundOccupancyStore.refreshNarrator(row.subagentNarratorId ?? row.id);
			this.cleanupRuntime(row.id);
		}

		// Tell each affected parent's subscribers which rows disappeared. A reap the
		// client never hears about leaves rows in the panel that no longer exist and
		// whose cancel/output actions now 404.
		const byParent = new Map<string, string[]>();
		for (const row of deletable) {
			const ids = byParent.get(row.parentNarratorId);
			if (ids) ids.push(row.id);
			else byParent.set(row.parentNarratorId, [row.id]);
		}
		const fallbackParents = new Set(
			deletable.filter((row) => row.type === "agent").map((row) => row.parentNarratorId),
		);
		for (const [parentNarratorId, ids] of byParent) {
			void this.broadcastListDelta(
				parentNarratorId,
				// Reaped agents still have a narrator fallback; do not tell the client
				// to remove an item that the next page query will return again.
				fallbackParents.has(parentNarratorId) || ids.length > BACKGROUND_TASK_DELTA_MAX_REMOVE_IDS
					? { invalidate: true }
					: { removeIds: ids },
			).catch(() => {});
		}

		logger.debug("Cleaned up completed background tasks", { deleted: deletable.length });
		return deletable.length;
	}

	/** Broadcast cleanup deltas to affected parent narrators (shared by PG and SQLite paths). */
	private broadcastCleanupDelta(
		rows: ReadonlyArray<{
			id: string;
			parentNarratorId: string;
			type: string;
			subagentNarratorId?: string | null;
		}>,
	): void {
		const byParent = new Map<string, string[]>();
		for (const row of rows) {
			backgroundOccupancyStore.refreshTask(row.id);
			if (row.type === "agent")
				backgroundOccupancyStore.refreshNarrator(row.subagentNarratorId ?? row.id);
			const ids = byParent.get(row.parentNarratorId);
			if (ids) ids.push(row.id);
			else byParent.set(row.parentNarratorId, [row.id]);
		}
		const fallbackParents = new Set(
			rows.filter((row) => row.type === "agent").map((row) => row.parentNarratorId),
		);
		for (const [parentNarratorId, ids] of byParent) {
			void this.broadcastListDelta(
				parentNarratorId,
				fallbackParents.has(parentNarratorId) || ids.length > BACKGROUND_TASK_DELTA_MAX_REMOVE_IDS
					? { invalidate: true }
					: { removeIds: ids },
			).catch(() => {});
		}
	}

	/** Trigger cleanup if enough time has passed since the last run. */
	private maybeCleanup(): void {
		const now = Date.now();
		if (now - this.lastCleanupAt < CLEANUP_INTERVAL_MS) return;
		this.lastCleanupAt = now;
		this.cleanupCompleted().catch((err) => {
			logger.warn("Background task cleanup failed", {
				error: err instanceof Error ? err.message : String(err),
			});
		});
	}

	async killAll(options: RecoveryReadOptions & { preserveAgents?: boolean } = {}): Promise<void> {
		const controllers = new Map(this.abortControllers);
		const running = await readQuery(
			db
				.select({
					...RESTART_TASK_COLUMNS,
					status: backgroundTasks.status,
					toolUseId: backgroundTasks.toolUseId,
				})
				.from(backgroundTasks)
				.where(
					and(
						eq(backgroundTasks.status, "running"),
						options.preserveAgents ? ne(backgroundTasks.type, "agent") : undefined,
					),
				)
				.limit(10_001),
			taskReadOptions(options, 10_000),
		);

		for (const task of running) {
			// A terminal watch has no process to kill. Leave its row running so restart
			// recovery tells the session the watch ended, instead of cancelling it silently.
			if (
				task.type === "bash" &&
				(task.command?.startsWith(TERMINAL_WATCH_COMMAND_PREFIX) ||
					task.command?.startsWith(WATCH_COMMAND_PREFIX))
			) {
				runAtomicWrite(db, "background-task.stopWatch", (tx) => assertRestartTask(tx, task));
				if (controllers.get(task.id) !== this.abortControllers.get(task.id))
					throw new RuntimeReadConflictError();
				this.cleanupRuntime(task.id);
				continue;
			}
			await this.cancelObservedTask(task as BackgroundTaskRecord, controllers.get(task.id));
		}

		logger.info("Background tasks stopped", {
			count: running.length,
			preserveAgents: options.preserveAgents ?? false,
		});
	}

	// ── Private helpers ─────────────────────────────────────────────────

	private async markAgentNarratorCancelled(task: BackgroundTaskRecord): Promise<void> {
		const subagentNarratorId = task.subagentNarratorId ?? task.id;
		const now = new Date().toISOString();
		const pub = getRuntimePublicationService();
		await pub.cancelAgentNarrator({
			narratorId: subagentNarratorId,
			now,
			expectedLogicalRunId: task.logicalRunId,
		});
		if (pub.backend === "sqlite") {
			const { narratorService } = await import("./narrator-service");
			await narratorService.updateStatus(subagentNarratorId, "idle", {
				expectedLogicalRunId: task.logicalRunId,
				substatus: ["interrupted"],
				skipErrorMessage: true,
			});
		}

		eventBus.emit({
			type: "narrator:background_task_cancelled",
			narratorId: task.parentNarratorId,
			parentNarratorId: task.parentNarratorId,
			taskNarratorId: subagentNarratorId,
			toolUseId: task.toolUseId ?? "",
		});
	}

	private ownsAbortController(taskId: string, expectedAbortController?: AbortController): boolean {
		return (
			!expectedAbortController || this.abortControllers.get(taskId) === expectedAbortController
		);
	}

	private cleanupRuntime(taskId: string, expectedAbortController?: AbortController): void {
		if (!this.ownsAbortController(taskId, expectedAbortController)) return;
		this.abortControllers.delete(taskId);
		this.killHandlers.delete(taskId);
		this.shutdownDetaches.delete(taskId);
		this.outputChunks.delete(taskId);
		this.outputByteCounts.delete(taskId);
		this.parentNarratorCache.delete(taskId);
		const timer = this.outputBroadcastTimers.get(taskId);
		if (timer) {
			clearTimeout(timer);
			this.outputBroadcastTimers.delete(taskId);
		}
	}

	/** Lazy-load and cache broadcastToNarrator to avoid circular dependency. */
	private async getBroadcastFn(): Promise<
		| ((id: string, msg: import("../websocket/narrator-ws-types").NarratorServerMessage) => void)
		| null
	> {
		if (this._broadcastFn) return this._broadcastFn;
		try {
			const { broadcastToNarrator } = await import("../websocket/narrator-ws");
			this._broadcastFn = broadcastToNarrator;
			return broadcastToNarrator;
		} catch {
			return null;
		}
	}

	/** Notify only the task-list surface without replaying the parent tool result. */
	private broadcastListStatus(
		parentNarratorId: string,
		taskId: string,
		status: string,
		output: string | null,
	): void {
		this.queueTaskUpsert(parentNarratorId, taskId);
		this.getBroadcastFn()
			.then((fn) => {
				if (!fn) return;
				fn(parentNarratorId, {
					type: "background_task_status_changed",
					narratorId: parentNarratorId,
					taskId,
					status,
					output: output
						? output.length > PREVIEW_LENGTH
							? `${output.slice(0, PREVIEW_LENGTH)}…`
							: output
						: null,
				});
			})
			.catch((err) => {
				logger.warn("Failed to broadcast resumed background task status", {
					taskId,
					status,
					error: err instanceof Error ? err.message : String(err),
				});
			});
	}

	private broadcastStatus(
		parentNarratorId: string,
		taskId: string,
		status: string,
		output: string | null,
		toolUseId: string | null,
	): void {
		const effectiveToolUseId = toolUseId ?? "";
		// The list delta is what keeps the task panel current now that it no longer
		// polls; the frames below drive the message-stream tool card, which is a
		// separate consumer with a separate shape.
		this.queueTaskUpsert(parentNarratorId, taskId);
		this.getBroadcastFn()
			.then((fn) => {
				if (!fn) return;
				if (status === "completed") {
					fn(parentNarratorId, {
						type: "background_task_completed",
						narratorId: parentNarratorId,
						taskNarratorId: taskId,
						toolUseId: effectiveToolUseId,
						resultPreview: output
							? output.length > PREVIEW_LENGTH
								? `${output.slice(0, PREVIEW_LENGTH)}…`
								: output
							: "",
					});
				} else if (status === "failed" || status === "timeout") {
					fn(parentNarratorId, {
						type: "background_task_failed",
						narratorId: parentNarratorId,
						taskNarratorId: taskId,
						toolUseId: effectiveToolUseId,
						error: output ?? (status === "timeout" ? "Task timed out" : "Unknown error"),
					});
				} else if (status === "cancelled") {
					fn(parentNarratorId, {
						type: "background_task_cancelled",
						narratorId: parentNarratorId,
						taskNarratorId: taskId,
						toolUseId: effectiveToolUseId,
					});
				}
				// Also send the unified status_changed message for the frontend drawer
				fn(parentNarratorId, {
					type: "background_task_status_changed",
					narratorId: parentNarratorId,
					taskId,
					status,
					output: output
						? output.length > PREVIEW_LENGTH
							? `${output.slice(0, PREVIEW_LENGTH)}…`
							: output
						: null,
				});
			})
			.catch((err) => {
				logger.warn("Failed to broadcast background task status", {
					taskId,
					status,
					error: err instanceof Error ? err.message : String(err),
				});
			});
	}
}

export const backgroundTaskService = new BackgroundTaskService();
