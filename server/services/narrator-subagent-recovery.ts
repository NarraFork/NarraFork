/**
 * Recovery of unfinished subagent work after a narrator error.
 *
 * Two complementary paths:
 *
 * - **Path A (seamless, reuses the existing "Continue" button)**: when the LAST
 *   top-level assistant turn contains an unfinished `Agent` (foreground subagent)
 *   or `Await({type:"agent"})` tool call, clicking Continue rebuilds the
 *   "parent is calling a subagent and waiting" state. The foreground subagent
 *   STAYS foreground; when it settles, `deliverCompletedResume` writes the
 *   result back into that very tool call and the parent loop resumes.
 *
 * - **Path B (card)**: on a narrator error we insert a UI-only card listing
 *   subagents that failed since the parent's latest turn started that Path A does NOT cover
 *   (background ones + foreground ones from EARLIER turns). The user picks which
 *   to resume; earlier-turn foreground subagents are converted to background
 *   first (their original tool_result slot is no longer replayable).
 *
 * Why the candidate filter is so permissive about tool-call status: the three
 * error paths leave DIFFERENT terminal states behind.
 *   1. Foreground subagent errored, parent collected the result normally
 *      → status "success", output text contains "Subagent error:"
 *      (runForegroundLoop returns an error STRING; agentTool does not set isError)
 *   2. User interrupt (Aborted) → finalizeInterruptedRun → cleanupOrphanedToolCalls
 *      → status "fail" + interruptedByUser
 *   3. Narrator errored on its own (provider failure, …) → onErrorCleanup's
 *      non-Aborted branch does NOT call cleanupOrphanedToolCalls, so in-flight
 *      rows stay at "initializing" / "pending" / "running".
 * Scenario 3 is the main target, so filtering on `status === "fail"` alone would
 * match nothing in the most common case.
 */

import { parseReplyContext, type ReplyContext } from "@shared/reply-context";
import { and, asc, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../db";
import {
	backgroundTasks,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
} from "../db/schema";
import { type ReadQueryOptions, readQuery, readQueryFirst } from "../db/worker-read";
import { AsyncMutex, narratorTraitsLock } from "../lib/async-mutex";
import { queueContextCharacterRefresh } from "../lib/context-characters";
import { DbReadError } from "../lib/db-worker/errors";
import { ValidationError } from "../lib/errors";
import { generateId, generateShortId } from "../lib/id";
import { logger } from "../lib/logger";
import {
	isSubagentVariant,
	NARRATOR_RECOVERY_OFFERED_TRAIT_PREFIX,
	parseSubstatus,
	parseTraits,
} from "../lib/narrator-utils";
import type { Locale } from "../lib/prompt-i18n";
import {
	controllerOf,
	executionPrincipalOf,
	RUNTIME_SOURCE_COLUMNS,
	runDeliverToOf,
} from "../lib/runtime-source";
import { broadcastToNarrator } from "../websocket/narrator-ws";
import { getExecutionOwner } from "./agent-runtime/ownership";
import { RuntimeReadConflictError } from "./agent-runtime/read-conflict";
import { runAtomicWrite } from "./agent-runtime/runtime-write";
import { backgroundOccupancyStore } from "./background-occupancy-store";
import { backgroundTaskService } from "./background-task-service";
import { bodyColumns, fillBody } from "./narrator-body-reads";
import { adoptHumanReplyContext } from "./narrator-reply-context";
import { narratorPersistence, narratorService } from "./narrator-service";
import { isNarratorRuntimeBusy, withNarratorStartAdmission } from "./narrator-session-state";
import { narratorStore } from "./narrator-store";
import { parseTurnPauseTiming } from "./narrator-turn-timing";
import {
	AGENT_TASK_OBSERVATION_COLUMNS,
	RESTART_TOOL_COLUMNS,
	RESUME_SUBAGENT_COLUMNS,
} from "./recovery-observation";
import { registerAndPersistSubagentAlias } from "./subagent-alias";
import { SubagentRecoveryObservation } from "./subagent-recovery-observation";

/** Statuses that mean "this tool call never produced a usable result". */
const NON_TERMINAL_TOOL_CALL_STATUSES = new Set(["initializing", "pending", "running"]);

/** Marker embedded in a foreground subagent's returned text when it failed. */
const SUBAGENT_ERROR_MARKER = "Subagent error:";

/** Substatus tags that mark a settled subagent as "did not finish its job". */
const UNFINISHED_SUBSTATUS_TAGS = ["error", "interrupted", "timeout"] as const;

/** Serializes recovery preparation per narrator. */
const recoveryLock = new AsyncMutex();

type RecoveryReadOptions = Pick<ReadQueryOptions, "signal" | "deadlineAt" | "timeoutMs">;

function recoveryReadOptions(options: RecoveryReadOptions = {}): ReadQueryOptions {
	return {
		signal: options.signal,
		deadlineAt: options.deadlineAt,
		timeoutMs: options.timeoutMs,
		executionPolicy: "worker-required",
		maxRows: 100,
	};
}

// === Pure selection logic (unit-testable) ===

export interface RecoveryToolCallInput {
	id: string;
	toolUseId: string;
	toolName: string;
	status: string;
	inputJson?: unknown;
	outputJson?: unknown;
	messageId?: string | null;
}

/** Minimal subagent shape needed by the selectors. */
export interface RecoverySubagentInput {
	id: string;
	status: string;
	substatus?: string | null;
	isBackground?: boolean | null;
}

export type RecoverableToolCallKind = "agent" | "await";

export interface RecoverableToolCall {
	kind: RecoverableToolCallKind;
	toolCallId: string;
	toolUseId: string;
	messageId: string | null;
	/** Subagent id for `agent`, or the Await target id/alias for `await`. */
	targetId: string;
}

/** Extract the plain text from a persisted tool output (`string` or `{_text}`). */
export function toolOutputText(output: unknown): string {
	if (typeof output === "string") return output;
	if (!output || typeof output !== "object" || Array.isArray(output)) return "";
	const text = (output as { _text?: unknown })._text;
	return typeof text === "string" ? text : "";
}

function hasUnfinishedSubstatus(substatus: string | null | undefined): boolean {
	const tags = parseSubstatus(substatus);
	return UNFINISHED_SUBSTATUS_TAGS.some((tag) => tags.includes(tag));
}

function readAwaitInput(inputJson: unknown): { type?: string; id?: string } {
	if (!inputJson || typeof inputJson !== "object" || Array.isArray(inputJson)) return {};
	const raw = inputJson as { type?: unknown; id?: unknown };
	return {
		type: typeof raw.type === "string" ? raw.type : undefined,
		id: typeof raw.id === "string" ? raw.id : undefined,
	};
}

/**
 * Decide which tool calls of the latest assistant turn represent unfinished
 * subagent work that Path A should re-drive.
 *
 * `subagentByOrigin` maps an Agent tool_use id → the subagent it spawned.
 */
export function selectRecoverableToolCalls(
	toolCalls: RecoveryToolCallInput[],
	subagentByOrigin: Map<string, RecoverySubagentInput>,
): RecoverableToolCall[] {
	const selected: RecoverableToolCall[] = [];

	for (const tc of toolCalls) {
		const nonTerminal = NON_TERMINAL_TOOL_CALL_STATUSES.has(tc.status);

		if (tc.toolName === "Agent") {
			const subagent = subagentByOrigin.get(tc.toolUseId);
			// Only a settled FOREGROUND subagent can be re-driven in place: a
			// background one has already been handed off to the card path, and a
			// running one needs no recovery.
			if (!subagent || subagent.isBackground || subagent.status !== "idle") continue;

			const failedResult = tc.status === "fail";
			const errorTextResult =
				tc.status === "success" && toolOutputText(tc.outputJson).includes(SUBAGENT_ERROR_MARKER);
			if (
				!nonTerminal &&
				!failedResult &&
				!errorTextResult &&
				!hasUnfinishedSubstatus(subagent.substatus)
			) {
				continue;
			}

			selected.push({
				kind: "agent",
				toolCallId: tc.id,
				toolUseId: tc.toolUseId,
				messageId: tc.messageId ?? null,
				targetId: subagent.id,
			});
			continue;
		}

		if (tc.toolName === "Await") {
			// A successful Await already carries its result; nothing to redo.
			if (!nonTerminal && tc.status !== "fail") continue;
			const { type, id } = readAwaitInput(tc.inputJson);
			if (!id) continue;
			if (type !== "agent") {
				// Background bash tasks die with the process; re-running the original
				// command is a separate design (idempotency). Deliberately skipped.
				logger.debug("Skipping non-agent Await during subagent recovery", {
					toolUseId: tc.toolUseId,
					awaitType: type ?? "(missing)",
				});
				continue;
			}
			selected.push({
				kind: "await",
				toolCallId: tc.id,
				toolUseId: tc.toolUseId,
				messageId: tc.messageId ?? null,
				targetId: id,
			});
		}
	}

	return selected;
}

export interface RecoveryCardSubagentInput extends RecoverySubagentInput {
	title?: string | null;
	subagentType?: string | null;
	variant?: string | null;
	errorMessage?: string | null;
	createdAt: string;
	/** Metadata timestamp: useful only as a SQL prefilter, never as failure evidence. */
	updatedAt?: string | null;
	backgroundCompletedAt?: string | null;
	backgroundStatus?: string | null;
	turnStartedAt?: string | null;
	/** The parent Agent tool_use id that originally spawned this subagent. */
	originToolUseId?: string | null;
	/**
	 * Traits of the subagent, used to read the "already offered" watermark that
	 * suppresses re-listing a failure the user has already seen on a card.
	 */
	traits?: unknown;
}

export interface RecoveryCardCandidate {
	id: string;
	title: string;
	subagentType: string;
	errorMessage: string | null;
	createdAt: string;
	/** True when this subagent still runs in foreground mode and must be detached first. */
	wasForeground: boolean;
}

/**
 * Trait prefix recording that this subagent's failure has ALREADY been offered on a
 * recovery card, together with the failure timestamp that was offered.
 *
 * Without this watermark the card is rebuilt from scratch on every single narrator
 * error, so one long session with a handful of old failures re-proposes the same
 * dead subagents again and again — the user declines, the next error re-lists them.
 * Storing the offered failure time (rather than a plain boolean) keeps a subagent
 * eligible again if it genuinely fails a SECOND time after being resumed.
 *
 * Unlike every other trait, this is INTERNAL runtime bookkeeping, not something the
 * user or the platform configured, so it is registered in
 * {@link NARRATOR_INTERNAL_TRAIT_PREFIXES} and never reaches an API response.
 */
export const RECOVERY_OFFERED_TRAIT_PREFIX = NARRATOR_RECOVERY_OFFERED_TRAIT_PREFIX;

export function buildRecoveryOfferedTrait(failedAtMs: number): string {
	return `${RECOVERY_OFFERED_TRAIT_PREFIX}${Math.floor(failedAtMs)}`;
}

/** Read the failure timestamp already offered for this subagent, if any. */
export function parseRecoveryOfferedAtMs(traits: unknown): number | null {
	let offered: number | null = null;
	for (const trait of parseTraits(traits)) {
		if (!trait.startsWith(RECOVERY_OFFERED_TRAIT_PREFIX)) continue;
		const value = Number(trait.slice(RECOVERY_OFFERED_TRAIT_PREFIX.length));
		if (!Number.isFinite(value)) continue;
		offered = offered == null ? value : Math.max(offered, value);
	}
	return offered;
}

/** Replace any existing watermark with one recording `failedAtMs`. */
export function withRecoveryOfferedTrait(traits: unknown, failedAtMs: number): string[] {
	const kept = parseTraits(traits).filter(
		(trait) => !trait.startsWith(RECOVERY_OFFERED_TRAIT_PREFIX),
	);
	return [...kept, buildRecoveryOfferedTrait(failedAtMs)];
}

/**
 * Only actual failure evidence counts: the error timing tag, or the terminal
 * timestamp of a failed background run. Creation, metadata updates and run starts
 * cannot prove when an error happened; legacy rows without evidence are omitted.
 */
export function recoveryFailureTimeMs(sa: Partial<RecoveryCardSubagentInput>): number | null {
	const { pauseStartedAtMs } = parseTurnPauseTiming(parseSubstatus(sa.substatus));
	if (pauseStartedAtMs != null) return pauseStartedAtMs;
	if (sa.backgroundStatus !== "failed") return null;
	const completedMs = Date.parse(sa.backgroundCompletedAt ?? "");
	return Number.isFinite(completedMs) ? completedMs : null;
}

/** Shared by card generation and execution: old cards never bypass a newer turn. */
function recoveryFailureTimeInTurn(
	sa: Pick<RecoveryCardSubagentInput, "substatus" | "backgroundStatus" | "backgroundCompletedAt">,
	turnStartedAtMs: number | null | undefined,
): number | null {
	if (turnStartedAtMs == null || !Number.isFinite(turnStartedAtMs)) return null;
	const failedMs = recoveryFailureTimeMs(sa);
	return failedMs != null && failedMs >= turnStartedAtMs ? failedMs : null;
}

/**
 * Pick the subagents that belong on the recovery card.
 *
 * A candidate must be settled with an error, have FAILED recently (not merely
 * been created recently), not already be owned by Path A, and not already have
 * been offered on an earlier card. The failure-time test is what keeps a card
 * about "the error that just happened" from also dragging in every subagent that
 * died hours ago earlier in the same session.
 */
export function selectRecoveryCardCandidates(
	subagents: RecoveryCardSubagentInput[],
	options: {
		/**
		 * Start of the parent turn that just failed. Failures older than this
		 * belong to turns the parent already finished (and was already told about
		 * through the background-completion notice), so they are not part of the
		 * work this card offers to resume.
		 */
		turnStartedAtMs?: number | null;
		/** Agent tool_use ids on the latest assistant turn (owned by Path A). */
		latestTurnToolUseIds?: Set<string>;
	},
): RecoveryCardCandidate[] {
	const { turnStartedAtMs } = options;
	if (turnStartedAtMs == null || !Number.isFinite(turnStartedAtMs)) return [];
	const latest = options.latestTurnToolUseIds ?? new Set<string>();
	const candidates: RecoveryCardCandidate[] = [];

	for (const sa of subagents) {
		if (sa.status !== "idle") continue;
		if (!parseSubstatus(sa.substatus).includes("error")) continue;
		const failedMs = recoveryFailureTimeInTurn(sa, turnStartedAtMs);
		if (failedMs == null) continue;
		// Already proposed once. Only a NEWER failure re-opens the offer.
		const offeredAtMs = parseRecoveryOfferedAtMs(sa.traits);
		if (offeredAtMs != null && failedMs <= offeredAtMs) continue;
		// Path A owns the latest turn; never list the same work twice.
		if (sa.originToolUseId && latest.has(sa.originToolUseId) && !sa.isBackground) continue;

		candidates.push({
			id: sa.id,
			title: sa.title?.trim() || sa.id,
			subagentType: sa.subagentType?.trim() || "general",
			errorMessage: sa.errorMessage ?? null,
			createdAt: sa.createdAt,
			wasForeground: !sa.isBackground,
		});
	}

	return candidates;
}

// === Shared DB helpers ===

/**
 * The fields cleared when re-arming an Agent/Await tool call for subagent recovery.
 *
 * The status MUST be "running", never "pending". In this codebase `pending` means
 * "stopped at the permission gate": `resolvePendingPerm` (narrator-message-helpers)
 * SYNTHESIZES a PendingPermission from any tool call row it finds in that state, so a
 * re-armed row would sprout a phantom Allow/Deny form on the subagent card even though
 * the work is already executing and nothing is waiting on a decision. Approving that
 * phantom would also drive `narrator_tool_calls` through a permission decision this
 * path never requested.
 *
 * "running" is the honest state here: recovery re-drives the work itself (continueNarrator /
 * awaitAgentResultDetailed) without ever passing through executeTool's permission gate.
 *
 * Unlike `TOOL_CALL_RERUN_RESET_FIELDS` in narrator-session, no execution target is
 * cleared: Agent/Await are not execution-routed tools (see EXECUTION_ROUTED_TOOLS), so
 * they never re-freeze a target and cannot reach the frozen-target guard. If this path
 * ever covers a routed tool, reset to "initializing" like the re-run path does.
 */
export const TOOL_CALL_RESET_FIELDS = {
	status: "running" as const,
	outputJson: null,
	outputChars: 0,
	errorMessage: null,
	permissionDenyMessage: null,
	permissionDecidedBy: null,
	permissionDecidedAt: null,
	permissionDecisionReason: null,
	permissionSuggestions: null,
	completedAt: null,
	durationMs: null,
	executionStartedAt: null,
};

async function findLatestTopLevelMessage(
	narratorId: string,
	observation = new SubagentRecoveryObservation(),
) {
	return observation.first((store) =>
		store
			.select({
				messageId: narratorMessageRefs.messageId,
				role: narratorMessages.role,
			})
			.from(narratorMessageRefs)
			.innerJoin(narratorMessages, eq(narratorMessageRefs.messageId, narratorMessages.id))
			.where(
				and(
					eq(narratorMessageRefs.narratorId, narratorId),
					isNull(narratorMessages.parentToolUseId),
					inArray(narratorMessages.role, ["user", "assistant"]),
				),
			)
			.orderBy(desc(narratorMessageRefs.seq))
			.limit(1),
	);
}

/** Map Agent tool_use ids → the subagent narrator they spawned. */
async function loadSubagentsByOriginToolUse(
	toolUseIds: string[],
	observation: SubagentRecoveryObservation,
): Promise<Map<string, RecoverySubagentInput & { title: string | null; variant: string | null }>> {
	const map = new Map<
		string,
		RecoverySubagentInput & { title: string | null; variant: string | null }
	>();
	if (toolUseIds.length === 0) return map;

	const linked = await observation.ids(toolUseIds, (store, ids) =>
		store
			.select({
				narratorId: narratorMessages.narratorId,
				parentToolUseId: narratorMessages.parentToolUseId,
				createdAt: narratorMessages.createdAt,
			})
			.from(narratorMessages)
			.where(inArray(narratorMessages.parentToolUseId, ids))
			.orderBy(asc(narratorMessages.createdAt))
			.limit(1_001),
	);
	linked.sort((left, right) => left.createdAt.localeCompare(right.createdAt));

	const originBySubagent = new Map<string, string>();
	for (const row of linked) {
		if (!row.parentToolUseId) continue;
		if (originBySubagent.has(row.narratorId)) continue;
		originBySubagent.set(row.narratorId, row.parentToolUseId);
	}
	if (originBySubagent.size === 0) return map;

	const rows = await observation.ids([...originBySubagent.keys()], (store, ids) =>
		store.query.narrators.findMany({
			where: inArray(narrators.id, ids),
			columns: {
				id: true,
				status: true,
				substatus: true,
				isBackground: true,
				title: true,
				variant: true,
			},
			limit: 1_001,
		}),
	);
	for (const row of rows) {
		const origin = originBySubagent.get(row.id);
		if (!origin) continue;
		if (!isSubagentVariant(row.variant)) continue;
		map.set(origin, row);
	}
	return map;
}

/**
 * The earliest linked parent tool use of each subagent, for the card path: up to 50
 * subagents at once in one SELECT.
 */
async function resolveOriginToolUseIds(
	subagentIds: string[],
	observation: SubagentRecoveryObservation,
): Promise<Map<string, string>> {
	const origins = new Map<string, string>();
	if (subagentIds.length === 0) return origins;

	const rows = await observation.ids(subagentIds, (store, ids) =>
		store
			.select({
				narratorId: narratorMessages.narratorId,
				parentToolUseId: narratorMessages.parentToolUseId,
			})
			.from(narratorMessages)
			.where(
				and(
					inArray(narratorMessages.narratorId, ids),
					eq(narratorMessages.role, "user"),
					sql`${narratorMessages.parentToolUseId} IS NOT NULL`,
				),
			)
			.orderBy(asc(narratorMessages.createdAt))
			.limit(1_001),
	);

	for (const row of rows) {
		if (!row.parentToolUseId || origins.has(row.narratorId)) continue;
		origins.set(row.narratorId, row.parentToolUseId);
	}
	return origins;
}

// === Path A ===

export interface ResumeIncompleteAgentWorkResult {
	/**
	 * True when candidates were found and the recovery flow has taken ownership.
	 * The caller must NOT call continueNarrator itself — the async stage does it
	 * once every tool result has been written back.
	 */
	recovering: boolean;
	items: Array<{ toolUseId: string; toolName: "Agent" | "Await"; targetId: string }>;
}

export function resumeIncompleteAgentWorkForContinue(input: {
	narratorId: string;
	locale: Locale;
	replyInUserLanguage: boolean;
	userId?: string | null;
	/** Only an explicit human recovery action may replace the recipient's reply policy. */
	humanReplyContext?: ReplyContext;
	signal?: AbortSignal;
	deadlineAt?: number;
	timeoutMs?: number;
}): Promise<ResumeIncompleteAgentWorkResult> {
	const acceptedInput = {
		...input,
		humanReplyContext: parseReplyContext(input.humanReplyContext) ?? undefined,
	};
	return recoveryLock.acquire(input.narratorId, () =>
		withNarratorStartAdmission(input.narratorId, () => prepareAndStartRecovery(acceptedInput)),
	);
}

async function prepareAndStartRecovery(input: {
	narratorId: string;
	locale: Locale;
	replyInUserLanguage: boolean;
	userId?: string | null;
	humanReplyContext?: ReplyContext;
	signal?: AbortSignal;
	deadlineAt?: number;
	timeoutMs?: number;
}): Promise<ResumeIncompleteAgentWorkResult> {
	const { narratorId } = input;
	// This stage only runs on behalf of a Continue click, so a conflict is reported as
	// the Continue it is (a parked run never reaches here: the route hands it the input).
	if (getExecutionOwner(narratorId) || isNarratorRuntimeBusy(narratorId)) {
		throw new ValidationError("Cannot continue while narrator is already running");
	}
	const observation = new SubagentRecoveryObservation(input);
	const latest = await findLatestTopLevelMessage(narratorId, observation);
	if (!latest || latest.role !== "assistant") return { recovering: false, items: [] };

	const toolCalls = await observation.all((store) =>
		store.query.narratorToolCalls.findMany({
			where: and(
				eq(narratorToolCalls.narratorId, narratorId),
				eq(narratorToolCalls.messageId, latest.messageId),
			),
			columns: {
				id: true,
				toolUseId: true,
				toolName: true,
				status: true,
				inputJson: true,
				outputJson: true,
				messageId: true,
			},
			limit: 1_001,
		}),
	);
	if (toolCalls.length === 0) return { recovering: false, items: [] };

	const agentToolUseIds = toolCalls
		.filter((tc) => tc.toolName === "Agent")
		.map((tc) => tc.toolUseId);
	const subagentByOrigin = await loadSubagentsByOriginToolUse(agentToolUseIds, observation);
	const candidates = selectRecoverableToolCalls(toolCalls, subagentByOrigin);
	if (candidates.length === 0) return { recovering: false, items: [] };

	// Indexed once: a linear scan per candidate is O(candidates × toolCalls) over rows
	// that carry recorded tool input.
	const toolCallsById = new Map(toolCalls.map((toolCall) => [toolCall.id, toolCall]));
	runAtomicWrite(db, "subagent-recovery.resetTools", (tx) => {
		observation.assert(tx);
		for (const candidate of candidates) {
			tx.update(narratorToolCalls)
				.set(TOOL_CALL_RESET_FIELDS)
				.where(eq(narratorToolCalls.id, candidate.toolCallId))
				.run();
		}
	});

	// Re-arm each row so buildHistory does not treat the stale result as final.
	// Broadcasting tool_started puts the card back into its running visual state.
	for (const candidate of candidates) {
		const source = toolCallsById.get(candidate.toolCallId);
		queueContextCharacterRefresh(narratorId, source?.messageId);
		broadcastToNarrator(narratorId, {
			type: "tool_started",
			narratorId,
			toolCallId: candidate.toolCallId,
			toolUseId: candidate.toolUseId,
			toolName: candidate.kind === "agent" ? "Agent" : "Await",
			input: source?.inputJson ?? {},
		});
	}

	// Hold the narrator in `working` for the whole async stage so the existing
	// isLoopRunning/status guards reject repeated clicks.
	await narratorService.updateStatus(narratorId, "working", {
		substatus: [],
		setTurnStart: true,
	});

	// The stage runs without an activeNarrators entry (no agent loop yet), so its own
	// controller is the ONLY thing Interrupt can reach. Registering it the same way the
	// planned-update recovery does makes `interruptNarrator` abort the in-flight awaits
	// instead of leaving the user stuck until the Await timeout.
	const { registerPlannedUpdateRecoveryController } = await import("./narrator-session");
	const controller = new AbortController();
	const registration = registerPlannedUpdateRecoveryController(narratorId, controller, undefined, {
		// A foreground Agent candidate is re-driven in place through `continueNarrator`,
		// whose run signal is independent of this narrator by design. Naming the
		// subagents here is therefore the only way an interrupt can reach them — and
		// naming them individually is what keeps the interrupt from touching any other
		// child of the same parent.
		foregroundSubagentIds: candidates
			.filter((candidate) => candidate.kind === "agent")
			.map((candidate) => candidate.targetId),
	});

	try {
		if (input.humanReplyContext) await adoptHumanReplyContext(narratorId, input.humanReplyContext);
	} catch (error) {
		registration.unregister();
		throw error;
	}
	// Adopt once at accepted recovery admission, not after waiting: a newer queued
	// human input must never be overwritten by this recovery's delayed continuation.
	void runRecoveryStage(input, candidates, controller.signal)
		.catch((err) => {
			logger.error("Subagent recovery stage failed", {
				narratorId,
				error: err instanceof Error ? err.message : String(err),
			});
		})
		.finally(async () => {
			registration.unregister();
			// Only after the claim is gone can an orphaned queue be recognized as such.
			await drainQueuedMessagesAfterRecoveryStage(
				narratorId,
				input.locale,
				input.replyInUserLanguage,
			);
		});

	return {
		recovering: true,
		items: candidates.map((candidate) => ({
			toolUseId: candidate.toolUseId,
			toolName: candidate.kind === "agent" ? ("Agent" as const) : ("Await" as const),
			targetId: candidate.targetId,
		})),
	};
}

async function runRecoveryStage(
	input: {
		narratorId: string;
		locale: Locale;
		replyInUserLanguage: boolean;
		userId?: string | null;
	},
	candidates: RecoverableToolCall[],
	signal: AbortSignal,
): Promise<void> {
	const { narratorId, locale } = input;
	try {
		await Promise.all(
			candidates.map((candidate) =>
				driveRecoveryCandidate(input, candidate, signal).catch(() => {}),
			),
		);
	} finally {
		// A tool_use without a tool_result makes the provider reject the whole request
		// (HTTP 400), so a row whose result write failed must not reach continueNarrator.
		await settleUnfinishedCandidates(narratorId, candidates);
		const { continueNarrator } = await import("./narrator-session");
		const continued = await continueNarrator(
			narratorId,
			locale,
			input.replyInUserLanguage,
			input.userId,
		).catch((err) => {
			logger.error("continueNarrator after subagent recovery failed", {
				narratorId,
				error: err instanceof Error ? err.message : String(err),
			});
			return { ok: false };
		});
		if (!continued.ok) {
			await narratorService
				.updateStatus(narratorId, "idle", {
					substatus: ["error"],
					errorMessage: "Subagent recovery finished but the narrator could not be continued.",
				})
				.catch(() => {});
		}
	}
}

/**
 * Consume messages a user queued while a recovery stage held this narrator busy.
 *
 * The stages below run with no `activeNarrators` entry and instead claim the narrator's
 * runtime, which is what lets `pushBufferedMessage` accept input for them (see
 * `canQueueForNarrator`). Normally the queue's owner is the loop that `continueNarrator`
 * starts at the end of the stage — but when that call fails the stage settles the narrator
 * to `idle`/error and releases the claim, leaving the queue with nobody to consume it.
 *
 * Must run AFTER `registration.unregister()`: while the claim is live
 * `resumeBufferedMessagesIfIdle` correctly declines, since a claim means an owner exists.
 *
 * Best-effort — a failure here must not turn a completed recovery into a reported failure,
 * and the resume helper itself declines whenever another owner appeared or the narrator
 * must not be woken.
 */
async function drainQueuedMessagesAfterRecoveryStage(
	narratorId: string,
	locale: Locale,
	replyInUserLanguage: boolean,
): Promise<void> {
	try {
		const { resumeBufferedMessagesIfIdle } = await import("./narrator-session");
		await resumeBufferedMessagesIfIdle(narratorId, locale, replyInUserLanguage);
	} catch (err) {
		logger.warn("Failed to resume queued messages after a subagent recovery stage", {
			narratorId,
			error: err instanceof Error ? err.message : String(err),
		});
	}
}

/**
 * Await `promise`, but give up early once `signal` aborts.
 *
 * The underlying work keeps its own ownership of the tool-call row; this only releases the
 * parent's wait so an interrupt does not have to sit through the full Await timeout. The
 * listener is always removed, so a long-lived signal cannot accumulate handlers.
 */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
	if (!signal.aborted && typeof signal.addEventListener !== "function") return promise;
	if (signal.aborted) return Promise.reject(new Error("Subagent recovery interrupted"));
	return new Promise<T | undefined>((resolve, reject) => {
		const onAbort = () => reject(new Error("Subagent recovery interrupted"));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
	});
}

/**
 * Force a terminal result onto any candidate row that is still non-terminal.
 *
 * `driveRecoveryCandidate` writes a result on every path, but that write can itself fail
 * (SQLite busy, crash between the drive and the write). Since the very next step replays
 * the turn to the provider, a row left at `pending` would produce a tool_use with no
 * matching tool_result and the request would be rejected outright. Converging here keeps
 * the replayed packet structurally valid even when persistence misbehaved.
 */
async function settleUnfinishedCandidates(
	narratorId: string,
	candidates: RecoverableToolCall[],
): Promise<void> {
	if (candidates.length === 0) return;
	let rows: Array<Pick<typeof narratorToolCalls.$inferSelect, keyof typeof RESTART_TOOL_COLUMNS>>;
	try {
		const observation = new SubagentRecoveryObservation();
		rows = await observation.ids(
			candidates.map((candidate) => candidate.toolCallId),
			(store, ids) =>
				store
					.select(RESTART_TOOL_COLUMNS)
					.from(narratorToolCalls)
					.where(inArray(narratorToolCalls.id, ids)),
		);
	} catch (err) {
		logger.error("Could not verify recovered tool results before continuing", {
			narratorId,
			error: err instanceof Error ? err.message : String(err),
		});
		throw err;
	}

	for (const row of rows) {
		if (!NON_TERMINAL_TOOL_CALL_STATUSES.has(row.status)) continue;
		const guard = new SubagentRecoveryObservation();
		guard.observe(
			(store) =>
				store
					.select(RESTART_TOOL_COLUMNS)
					.from(narratorToolCalls)
					.where(eq(narratorToolCalls.id, row.id))
					.limit(1),
			[row],
		);
		const errorMessage = "Recovery failed: the result of this tool call could not be persisted.";
		logger.warn("Forcing a terminal result onto an unsettled recovered tool call", {
			narratorId,
			toolUseId: row.toolUseId,
			status: row.status,
		});
		await narratorPersistence
			.updateToolCallResultIfActive(
				row.toolUseId,
				{ output: errorMessage, status: "fail", errorMessage, completedAt: Date.now() },
				row.messageId ?? undefined,
				row.id,
				undefined,
				(tx) => guard.assert(tx),
			)
			.catch((err) => {
				// Nothing else can be done here; startup recovery fails leftover rows on boot.
				logger.error("Failed to force a terminal recovered tool result", {
					narratorId,
					toolUseId: row.toolUseId,
					error: err instanceof Error ? err.message : String(err),
				});
				throw err;
			});
	}
}

async function driveRecoveryCandidate(
	input: { narratorId: string; locale: Locale; userId?: string | null },
	candidate: RecoverableToolCall,
	signal: AbortSignal,
): Promise<void> {
	const { narratorId, locale } = input;
	let output: unknown;
	let status: "success" | "fail" = "success";
	let errorMessage: string | undefined;

	try {
		if (candidate.kind === "agent") {
			// The delegated session continues its registered run; the run's finalizer
			// delivers the result into this Agent tool call (its registered destination).
			const { continueNarrator } = await import("./narrator-session");
			const resumed = await continueNarrator(
				candidate.targetId,
				locale,
				false,
				input.userId ?? null,
				{ recovered: true },
			);
			if (!resumed.ok || !resumed.terminal) {
				throw new Error("Subagent continuation did not expose a terminal completion");
			}
			// Stop waiting as soon as the user interrupts. The run is cancelled with this
			// caller attempt by its registration; the parent only abandons the wait here.
			const outcome = (await raceAbort(resumed.terminal, signal)) as { started?: boolean };
			if (outcome?.started === false) {
				throw new Error("Subagent continuation did not start");
			}
			// updateToolCallConclusion already wrote the row; do not overwrite it.
			return;
		}

		// Close a legacy Await slot with an observation receipt, never a hidden waiter.
		const result = await registerRecoveryAgentWatch({
			narratorId,
			id: candidate.targetId,
			toolUseId: candidate.toolUseId,
			userId: input.userId,
			signal,
		});
		output = result.metadata ? { _text: result.output, _metadata: result.metadata } : result.output;
		if (result.isError) {
			status = "fail";
			errorMessage = result.output;
		}
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		status = "fail";
		errorMessage = `Recovery failed: ${message}`;
		output = errorMessage;
		logger.warn("Subagent recovery candidate failed", {
			narratorId,
			toolUseId: candidate.toolUseId,
			kind: candidate.kind,
			error: message,
		});
	}

	// A row left non-terminal would be silently dropped by buildHistory, so the
	// result write must happen on every path.
	await narratorService
		.updateToolCallResult(
			candidate.toolUseId,
			{ output, status, errorMessage, completedAt: Date.now() },
			candidate.messageId ?? undefined,
			candidate.toolCallId,
		)
		.catch((err) => {
			logger.error("Failed to persist recovered tool result", {
				narratorId,
				toolUseId: candidate.toolUseId,
				error: err instanceof Error ? err.message : String(err),
			});
		});

	broadcastToNarrator(narratorId, {
		type: "tool_completed",
		narratorId,
		toolCallId: candidate.toolCallId,
		toolUseId: candidate.toolUseId,
		toolName: candidate.kind === "agent" ? "Agent" : "Await",
		status,
		output,
	});
}

// === Path B: recovery card ===

export interface SubagentRecoveryCardEntry extends RecoveryCardCandidate {}

/**
 * Insert the UI-only recovery card listing error subagents that Path A does not
 * cover. Fire-and-forget from `updateStatus`; never throws into the caller.
 */
export async function persistSubagentRecoveryCard(
	narratorId: string,
	options: RecoveryReadOptions = {},
): Promise<boolean> {
	const observation = new SubagentRecoveryObservation(options);
	const narrator = await observation.first((store) =>
		store.query.narrators.findMany({
			where: eq(narrators.id, narratorId),
			columns: { id: true, variant: true, turnStartedAt: true },
			limit: 1,
		}),
	);
	if (!narrator || isSubagentVariant(narrator.variant)) return false;

	const turnStartedAtMs = narrator.turnStartedAt ? Date.parse(narrator.turnStartedAt) : Number.NaN;
	// Without a known parent turn we cannot prove that a failure belongs to it.
	if (!Number.isFinite(turnStartedAtMs)) return false;
	const cutoffMs = turnStartedAtMs;
	// SQL prefilter on updatedAt, not createdAt: selecting by spawn time pulled in every
	// subagent a long session ever started. It stays a PREFILTER only — `updatedAt` is
	// the last write from any source, so it is an upper bound on the failure time and can
	// only ever be too generous, never too strict (any row whose real failure time is
	// within the cutoff necessarily has `updatedAt >= cutoff`). The precise decision is
	// made in-memory by recoveryFailureTimeMs, which prefers the substatus timing tag.
	const rows = await observation.all(
		(store) =>
			store.query.narrators.findMany({
				where: and(
					eq(narrators.parentNarratorId, narratorId),
					eq(narrators.status, "idle"),
					gte(narrators.updatedAt, new Date(cutoffMs).toISOString()),
				),
				columns: {
					id: true,
					status: true,
					substatus: true,
					isBackground: true,
					title: true,
					subagentType: true,
					variant: true,
					errorMessage: true,
					traits: true,
					createdAt: true,
					backgroundCompletedAt: true,
					backgroundStatus: true,
				},
				orderBy: [desc(narrators.updatedAt), desc(narrators.id)],
				limit: 50,
			}),
		50,
	);
	if (rows.length === 0) return false;

	const latest = await findLatestTopLevelMessage(narratorId, observation);
	const latestTurnToolUseIds = new Set<string>();
	if (latest?.role === "assistant") {
		const latestAgentCalls = await observation.all((store) =>
			store.query.narratorToolCalls.findMany({
				where: and(
					eq(narratorToolCalls.narratorId, narratorId),
					eq(narratorToolCalls.messageId, latest.messageId),
					eq(narratorToolCalls.toolName, "Agent"),
				),
				columns: { toolUseId: true },
				limit: 1_001,
			}),
		);
		for (const call of latestAgentCalls) latestTurnToolUseIds.add(call.toolUseId);
	}

	const subagentRows = rows.filter((row) => isSubagentVariant(row.variant));
	const origins = await resolveOriginToolUseIds(
		subagentRows.map((row) => row.id),
		observation,
	);
	const withOrigin: RecoveryCardSubagentInput[] = subagentRows.map((row) => ({
		...row,
		originToolUseId: origins.get(row.id) ?? null,
	}));
	const byId = new Map(withOrigin.map((row) => [row.id, row]));

	const candidates = selectRecoveryCardCandidates(withOrigin, {
		turnStartedAtMs,
		latestTurnToolUseIds,
	});
	if (candidates.length === 0) return false;

	await narratorService.persistDisplayMessage(
		narratorId,
		`[Subagent recovery] ${candidates.length} subagent(s) stopped with an error.`,
		[{ type: "subagent_recovery", status: "pending", subagents: candidates }],
		(tx) => observation.assert(tx),
	);
	// Watermark AFTER the card exists, so a failed insert leaves the offer open.
	// Without this, the next narrator error rebuilds the very same card and the user
	// is asked about the same dead subagents over and over.
	await markRecoveryOffered(
		candidates.map((candidate) => {
			const row = byId.get(candidate.id);
			return { id: candidate.id, failedAtMs: row ? recoveryFailureTimeMs(row) : null };
		}),
		options,
	);
	return true;
}

/**
 * Offering a card is bookkeeping, not a new subagent run. Do not advance updatedAt:
 * it still feeds the SQL prefilter and older clients, even though failure selection
 * now uses durable run timing rather than metadata timestamps.
 */
export function buildRecoveryOfferedUpdate(
	traits: unknown,
	failedAtMs: number,
): { traits: string[] } {
	return { traits: withRecoveryOfferedTrait(traits, failedAtMs) };
}

/**
 * Stamp the "already offered" watermark on the subagents a card just listed.
 *
 * Serialized through {@link narratorTraitsLock}, the same per-narrator lock every other
 * trait writer uses (`updateNarratorTraits` in routes/narrators, narrator-plan-mode,
 * pipeline-state). `traits` is a whole-column JSON array, so an unlocked
 * read-modify-write here would silently drop a concurrent write — e.g. a user editing
 * this subagent's disabled-tools at the same moment.
 *
 * Two-phase on purpose: one batched read decides which rows still need a write, then
 * only those take the lock and re-read. On the common repeat path (rows already
 * watermarked at this failure time) the batch read is the only query, instead of a
 * select + update per candidate. Row count is bounded by the card's 50-candidate cap.
 *
 * Best-effort per row: a failed write only means that subagent may be offered once
 * more, which is far better than skipping the whole batch.
 */
export async function markRecoveryOffered(
	entries: Array<{ id: string; failedAtMs: number | null }>,
	options: RecoveryReadOptions = {},
): Promise<void> {
	const wanted = new Map<string, number>();
	for (const entry of entries) {
		if (entry.failedAtMs == null) continue;
		wanted.set(entry.id, entry.failedAtMs);
	}
	if (wanted.size === 0) return;

	const existing: Array<{ id: string; traits: unknown }> = [];
	const ids = [...wanted.keys()];
	for (let offset = 0; offset < ids.length; offset += 100) {
		existing.push(
			...(await readQuery(
				db
					.select({ id: narrators.id, traits: narrators.traits })
					.from(narrators)
					.where(inArray(narrators.id, ids.slice(offset, offset + 100))),
				recoveryReadOptions(options),
			)),
		);
	}

	for (const row of existing) {
		options.signal?.throwIfAborted();
		const failedAtMs = wanted.get(row.id);
		if (failedAtMs == null) continue;
		// Already watermarked at (or past) this failure — nothing to write.
		const offeredAtMs = parseRecoveryOfferedAtMs(row.traits);
		if (offeredAtMs != null && offeredAtMs >= failedAtMs) continue;
		try {
			await narratorTraitsLock.acquire(row.id, async () => {
				options.signal?.throwIfAborted();
				if (options.deadlineAt !== undefined && options.deadlineAt <= Date.now()) {
					throw new DbReadError("DB_READ_TASK_TIMEOUT", "Recovery watermark deadline exceeded");
				}
				runAtomicWrite(db, "subagent-recovery.markOffered", (tx) => {
					const current = tx
						.select({ traits: narrators.traits })
						.from(narrators)
						.where(eq(narrators.id, row.id))
						.get();
					if (!current) return;
					const offeredAt = parseRecoveryOfferedAtMs(current.traits);
					if (offeredAt !== null && offeredAt >= failedAtMs) return;
					tx.update(narrators)
						.set(buildRecoveryOfferedUpdate(current.traits, failedAtMs))
						.where(eq(narrators.id, row.id))
						.run();
				});
			});
		} catch (err) {
			if (
				options.signal?.aborted ||
				(options.deadlineAt !== undefined && options.deadlineAt <= Date.now())
			)
				throw err;
			logger.warn("Failed to watermark an offered recovery subagent", {
				subagentId: row.id,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}
}

export interface ResumeRecoverySubagentsResult {
	resumed: string[];
	skipped: Array<{ id: string; reason: string }>;
	conflict?: RuntimeReadConflictError;
}

/**
 * Undo the "running background task" claim after a restart failed to take off.
 *
 * Leaving `backgroundStatus: "running"` behind would make the row look like live work:
 * `Await` would wait for a result that can never arrive, and a later recovery pass would
 * see a task that is already running and skip it.
 */
async function clearBackgroundRunningClaim(
	subagentId: string,
	parentNarratorId: string,
	reason: string,
	expectedRunId: string | null,
	options: RecoveryReadOptions,
): Promise<void> {
	await withNarratorStartAdmission(subagentId, async () => {
		if (!expectedRunId || getExecutionOwner(subagentId)) return;
		const observation = new SubagentRecoveryObservation(options);
		const narrator = await observation.first((store) =>
			store.query.narrators.findMany({
				where: eq(narrators.id, subagentId),
				columns: {
					...RUNTIME_SOURCE_COLUMNS,
					id: true,
					logicalRunId: true,
					backgroundStatus: true,
				},
				limit: 1,
			}),
		);
		if (
			!narrator ||
			narrator.logicalRunId !== expectedRunId ||
			controllerOf(narrator)?.narratorId !== parentNarratorId
		)
			throw new RuntimeReadConflictError();
		const task = await readQueryFirst(
			db
				.select({
					...AGENT_TASK_OBSERVATION_COLUMNS,
					alias: backgroundTasks.alias,
					toolCallId: backgroundTasks.toolCallId,
					executionAttempt: backgroundTasks.executionAttempt,
					command: backgroundTasks.command,
					backgroundKind: backgroundTasks.backgroundKind,
				})
				.from(backgroundTasks)
				.where(
					and(
						eq(backgroundTasks.id, subagentId),
						eq(backgroundTasks.type, "agent"),
						eq(backgroundTasks.parentNarratorId, parentNarratorId),
						eq(backgroundTasks.subagentNarratorId, subagentId),
					),
				)
				.limit(1),
			recoveryReadOptions(options),
		);
		if (task && task.logicalRunId !== expectedRunId) throw new RuntimeReadConflictError();
		if (task?.status === "running")
			await backgroundTaskService.markFailed(subagentId, reason, undefined, undefined, {
				expectedRestartTask: task,
			});
		const now = new Date().toISOString();
		runAtomicWrite(db, "subagent-recovery.clearClaim", (tx) => {
			observation.assert(tx);
			tx.update(narrators)
				.set({ backgroundStatus: "failed", backgroundCompletedAt: now, updatedAt: now })
				.where(and(eq(narrators.id, subagentId), eq(narrators.backgroundStatus, "running")))
				.run();
		});
	});
	backgroundOccupancyStore.refreshNarrator(subagentId);
}

/**
 * Restart the selected subagents as BACKGROUND tasks.
 *
 * A foreground subagent is marked background explicitly, the same way a detached
 * run is (`controlRun` "detach" in agent-runtime/run.ts).
 */
export async function resumeRecoverySubagents(
	input: {
		narratorId: string;
		subagentIds: string[];
		locale: Locale;
		userId?: string | null;
	} & RecoveryReadOptions,
): Promise<ResumeRecoverySubagentsResult> {
	return recoveryLock.acquire(input.narratorId, async () => {
		const resumed: string[] = [];
		const skipped: Array<{ id: string; reason: string }> = [];
		const readBudget = {
			signal: input.signal,
			deadlineAt: input.deadlineAt,
			timeoutMs: input.timeoutMs,
		};
		if (!input.subagentIds.length) return { resumed, skipped };
		const reads = new SubagentRecoveryObservation(input);
		const [parent, subagents, tasks] = await Promise.all([
			reads.first((store) =>
				store.query.narrators.findMany({
					where: eq(narrators.id, input.narratorId),
					columns: { id: true, turnStartedAt: true },
					limit: 1,
				}),
			),
			reads.ids(input.subagentIds, (store, batch) =>
				store.query.narrators.findMany({
					where: inArray(narrators.id, batch),
					columns: RESUME_SUBAGENT_COLUMNS,
				}),
			),
			reads.ids(input.subagentIds, (store, batch) =>
				store
					.select({ ...AGENT_TASK_OBSERVATION_COLUMNS, createdAt: backgroundTasks.createdAt })
					.from(backgroundTasks)
					.where(inArray(backgroundTasks.id, batch)),
			),
		]);
		const byId = new Map(subagents.map((row) => [row.id, row]));
		const tasksById = new Map(tasks.map((row) => [row.id, row]));

		const selectedIds = [...new Set(input.subagentIds)];
		for (const [index, subagentId] of selectedIds.entries()) {
			let claimedRunId: string | null = null;
			try {
				const subagent = byId.get(subagentId);
				if (!subagent || controllerOf(subagent)?.narratorId !== input.narratorId) {
					skipped.push({ id: subagentId, reason: "not_controlled" });
					continue;
				}
				if (subagent.status !== "idle") {
					skipped.push({ id: subagentId, reason: `status_${subagent.status}` });
					continue;
				}
				// A persisted card is only a snapshot. Work may already have completed
				// or been resumed manually since it was offered.
				if (!parseSubstatus(subagent.substatus).includes("error")) {
					skipped.push({ id: subagentId, reason: "no_longer_failed" });
					continue;
				}
				const turnStartedAtMs = Date.parse(parent?.turnStartedAt ?? "");
				if (recoveryFailureTimeInTurn(subagent, turnStartedAtMs) == null) {
					skipped.push({ id: subagentId, reason: "failure_outside_latest_turn" });
					continue;
				}
				const { getExecutionOwner } = await import("./agent-runtime/ownership");
				if (getExecutionOwner(subagentId)) {
					skipped.push({ id: subagentId, reason: "already_resuming" });
					continue;
				}
				const deliverTo = runDeliverToOf(subagent);
				if (!deliverTo || deliverTo.narratorId !== input.narratorId) {
					skipped.push({ id: subagentId, reason: "origin_tool_call_missing" });
					continue;
				}
				const title = subagent.title?.trim() || subagentId;
				const subagentType = subagent.subagentType?.trim() || "general";

				// a) stable alias so the model can Await it later. `title` may itself be the
				//    id (untitled subagent); the alias builder recognizes that and falls back
				//    to a short id instead of slugifying the whole nanoid.
				const { alias } = await registerAndPersistSubagentAlias(
					input.narratorId,
					subagentId,
					title,
					readBudget,
				);
				// b) durable background task row (idempotent restart when it exists).
				const task = await backgroundTaskService.createAgentTask({
					id: subagentId,
					subagentNarratorId: subagentId,
					subagentType,
					alias,
					title,
					subagentRecovery: subagent,
					parentRecoveryTurn: parent,
					readOptions: readBudget,
					observedTask: tasksById.get(subagentId) ?? null,
					onRegistered: (logicalRunId) => {
						claimedRunId = logicalRunId;
					},
					binding: {
						deliverTo,
						principal: { userId: input.userId ?? null },
					},
				});
				claimedRunId = task.logicalRunId;
				// c) mark the narrator itself as background, the same way a detached run is.
				await backgroundTaskService.markNarratorRunning(subagentId, input);

				// d) continue the task's run. Its result lands on the task (the historical
				//    Agent tool_result stays untouched), exactly like any detached run.
				const { continueNarrator } = await import("./narrator-session");
				const started = await continueNarrator(
					subagentId,
					input.locale,
					false,
					input.userId ?? null,
					{
						resumeRunId: task.logicalRunId ?? undefined,
						recovered: true,
						recoveryObservation: task.recoveryObservation,
						parentRecoveryTurn: parent,
						cancelSignal: input.signal,
					},
				);
				if (!started.ok) {
					await clearBackgroundRunningClaim(
						subagentId,
						input.narratorId,
						"resume_not_started",
						claimedRunId,
						input,
					);
					skipped.push({ id: subagentId, reason: "resume_not_started" });
					continue;
				}
				void started.terminal?.catch((err: unknown) => {
					logger.warn("Recovered background subagent failed", {
						subagentId,
						error: err instanceof Error ? err.message : String(err),
					});
				});
				resumed.push(alias);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				let conflict = err instanceof RuntimeReadConflictError ? err : undefined;
				if (claimedRunId) {
					try {
						await clearBackgroundRunningClaim(
							subagentId,
							input.narratorId,
							message,
							claimedRunId,
							input,
						);
					} catch (cleanupError) {
						if (!(cleanupError instanceof RuntimeReadConflictError)) throw cleanupError;
						conflict = cleanupError;
					}
				}
				if (conflict) {
					if (!resumed.length) throw conflict;
					const reason = conflict.code;
					skipped.push(...selectedIds.slice(index).map((id) => ({ id, reason })));
					return { resumed, skipped, conflict };
				}
				logger.warn("Failed to resume recovery subagent", { subagentId, error: message });
				skipped.push({ id: subagentId, reason: message });
			}
		}

		return { resumed, skipped };
	});
}

/** Flip the card block to its resolved state and push the update to clients. */
export async function markRecoveryCardResolved(
	input: {
		narratorId: string;
		messageId: string;
		mode: "notify" | "watch";
		resumedAliases: string[];
		/** Failed starts stay actionable; successful starts must not be restarted twice. */
		retrySubagentIds?: string[];
	} & RecoveryReadOptions,
): Promise<void> {
	const retryIds = new Set(input.retrySubagentIds ?? []);
	// Card state: the card's model text is its content text (§5.4).
	const written = narratorStore.patchState(input.messageId, (blocks) => {
		const index = blocks.findIndex(
			(block) => (block as { type?: string } | null)?.type === "subagent_recovery",
		);
		if (index < 0) return null;
		const previous = blocks[index] as Record<string, unknown>;
		const remaining = (Array.isArray(previous.subagents) ? previous.subagents : []).filter(
			(entry) => entry && typeof entry.id === "string" && retryIds.has(entry.id),
		);
		blocks[index] = {
			...previous,
			status: remaining.length > 0 ? "pending" : "resolved",
			mode: input.mode,
			resumedCount:
				(typeof previous.resumedCount === "number" ? previous.resumedCount : 0) +
				input.resumedAliases.length,
			...(remaining.length > 0 ? { subagents: remaining } : {}),
		};
		return blocks;
	});
	if (!written) return;
	db.update(narrators)
		.set({ messageVersion: sql`${narrators.messageVersion} + 1` })
		.where(eq(narrators.id, input.narratorId))
		.run();

	const updated = fillBody(
		await readQueryFirst(
			db.query.narratorMessages.findMany({
				...bodyColumns(),
				where: eq(narratorMessages.id, input.messageId),
				limit: 1,
			}),
			recoveryReadOptions(input),
		),
	);
	if (!updated) return;
	broadcastToNarrator(input.narratorId, {
		type: "message_updated",
		narratorId: input.narratorId,
		message: { ...updated, children: [] },
	});
}

/** Recovery registers an observation under the same live capability ceiling as tools. */
export async function registerRecoveryAgentWatch(input: {
	narratorId: string;
	id: string;
	toolUseId: string;
	signal: AbortSignal;
	userId?: string | null;
	timeout?: number;
	deadlineAt?: number;
	timeoutMs?: number;
}) {
	const [{ watchTool }, { resolveNarratorRuntimePolicy }, { isRuntimeToolAllowed }] =
		await Promise.all([
			import("../lib/agent/tools/watch"),
			import("./trait-layer-service"),
			import("./agent-runtime/policy"),
		]);
	const owner = await readQueryFirst(
		db.query.narrators.findMany({
			where: eq(narrators.id, input.narratorId),
			columns: { ...RUNTIME_SOURCE_COLUMNS, ownerUserId: true, cwd: true },
			limit: 1,
		}),
		recoveryReadOptions(input),
	);
	if (!owner) throw new ValidationError("Recovery narrator no longer exists");
	const userId = input.userId !== undefined ? input.userId : executionPrincipalOf(owner)?.userId;
	if (userId === undefined)
		throw new Error("Recovery observation requires a registered execution principal");
	const policy = await resolveNarratorRuntimePolicy(input.narratorId, userId);
	const recheckAuthorization = async () => {
		const current = await resolveNarratorRuntimePolicy(input.narratorId, userId);
		if (!isRuntimeToolAllowed(current, "Watch") || !current.capabilities.watchAgent)
			throw new Error("Watch(agent) is unavailable under the current runtime policy");
	};
	await recheckAuthorization();
	return watchTool.execute(
		{
			type: "agent",
			id: input.id,
			...(input.timeout !== undefined ? { timeout: input.timeout } : {}),
		},
		{
			narratorId: input.narratorId,
			currentToolUseId: input.toolUseId,
			cwd: owner.cwd ?? ".",
			locale: "en",
			signal: input.signal,
			userId,
			runtimePolicy: policy,
			recheckAuthorization,
			requestPermission: async () => ({
				behavior: "deny",
				message: "Recovery requires existing authority",
			}),
		},
	);
}

export function buildRecoveryNotifyPrompt(entries: Array<{ alias: string }>): string {
	const lines = entries.map((entry) => `- ${entry.alias}`).join("\n");
	return (
		"[System] The following background agents were restarted after a narrator error:\n" +
		`${lines}\n` +
		"Results notify automatically. Continue unrelated work, or end the turn if the restarted work blocks the next step. Watch can register a non-blocking observation."
	);
}

/**
 * "Resume and watch": register one non-blocking observation per restarted agent.
 * The synthetic Watch calls finish at registration; notifications resume the parent.
 */
export function startRecoveryWatchBatch(
	input: Parameters<typeof startRecoveryWatchBatchUnlocked>[0],
): Promise<{ messageId: string; toolUseIds: string[] }> {
	const acceptedInput = {
		...input,
		humanReplyContext: parseReplyContext(input.humanReplyContext) ?? undefined,
	};
	return withNarratorStartAdmission(input.narratorId, () =>
		startRecoveryWatchBatchUnlocked(acceptedInput),
	);
}

async function startRecoveryWatchBatchUnlocked(
	input: {
		narratorId: string;
		aliases: string[];
		locale: Locale;
		replyInUserLanguage: boolean;
		userId?: string | null;
		humanReplyContext?: ReplyContext;
	} & RecoveryReadOptions,
): Promise<{ messageId: string; toolUseIds: string[] }> {
	if (getExecutionOwner(input.narratorId) || isNarratorRuntimeBusy(input.narratorId)) {
		throw new ValidationError("Cannot recover subagents while the narrator is already running");
	}
	if (input.aliases.length === 0) throw new ValidationError("No subagents were resumed");
	const blocks = input.aliases.map((alias) => ({
		type: "tool_use",
		id: `toolu_recover_${generateShortId()}`,
		name: "Watch",
		input: { type: "agent", id: alias },
	}));

	const message = await narratorService.persistAssistantMessage(input.narratorId, {
		uuid: generateId(),
		session_id: generateId(),
		parent_tool_use_id: null,
		// A leading text block keeps this synthetic turn acceptable to OpenAI-compatible
		// endpoints, which reject an assistant message made purely of tool calls, and it
		// also explains in the transcript why these awaits appeared on their own.
		message: {
			content: [
				{
					type: "text",
					text: `Registering observations for ${input.aliases.length} restarted background agent(s).`,
				},
				...blocks,
			],
		},
	});

	const persisted = fillBody(
		await readQueryFirst(
			db.query.narratorMessages.findMany({
				where: eq(narratorMessages.id, message.id),
				...bodyColumns(),
				with: { toolCalls: true },
				limit: 1,
			}),
			recoveryReadOptions(input),
		),
	);
	const toolCallIdByUseId = new Map<string, string>();
	for (const call of persisted?.toolCalls ?? []) {
		toolCallIdByUseId.set(call.toolUseId, call.id);
	}
	broadcastToNarrator(input.narratorId, {
		type: "message",
		narratorId: input.narratorId,
		message: { ...(persisted ?? message), seq: message.seq, children: [] },
	});
	for (const block of blocks) {
		broadcastToNarrator(input.narratorId, {
			type: "tool_started",
			narratorId: input.narratorId,
			toolCallId: toolCallIdByUseId.get(block.id) ?? null,
			toolUseId: block.id,
			toolName: "Watch",
			input: block.input,
		});
	}

	await narratorService.updateStatus(input.narratorId, "working", {
		substatus: [],
		setTurnStart: true,
	});

	// Protect the bounded registration stage from concurrent starts. This controller
	// never owns the observed agents and is released once registration finishes.
	const { registerPlannedUpdateRecoveryController } = await import("./narrator-session");
	const controller = new AbortController();
	const registration = registerPlannedUpdateRecoveryController(
		input.narratorId,
		controller,
		undefined,
		{ foregroundSubagentIds: [] },
	);

	try {
		if (input.humanReplyContext)
			await adoptHumanReplyContext(input.narratorId, input.humanReplyContext);
	} catch (error) {
		registration.unregister();
		throw error;
	}

	await runRecoveryWatchBatch(
		{
			narratorId: input.narratorId,
			messageId: message.id,
			locale: input.locale,
			replyInUserLanguage: input.replyInUserLanguage,
			userId: input.userId,
			deadlineAt: input.deadlineAt,
			timeoutMs: input.timeoutMs,
			entries: blocks.map((block, index) => ({
				toolUseId: block.id,
				toolCallId: toolCallIdByUseId.get(block.id) ?? null,
				alias: input.aliases[index],
			})),
		},
		controller.signal,
	)
		.catch((err) => {
			logger.error("Recovery Watch registration failed", {
				narratorId: input.narratorId,
				error: err instanceof Error ? err.message : String(err),
			});
		})
		.finally(async () => {
			registration.unregister();
			// Only after the claim is gone can an orphaned queue be recognized as such.
			await drainQueuedMessagesAfterRecoveryStage(
				input.narratorId,
				input.locale,
				input.replyInUserLanguage,
			);
		});

	return { messageId: message.id, toolUseIds: blocks.map((block) => block.id) };
}

async function runRecoveryWatchBatch(
	input: {
		narratorId: string;
		messageId: string;
		locale: Locale;
		replyInUserLanguage: boolean;
		userId?: string | null;
		deadlineAt?: number;
		timeoutMs?: number;
		entries: Array<{ toolUseId: string; toolCallId: string | null; alias: string }>;
	},
	signal: AbortSignal,
): Promise<void> {
	try {
		await Promise.all(
			input.entries.map(async (entry, index) => {
				let output: unknown;
				let status: "success" | "fail" = "success";
				let errorMessage: string | undefined;
				try {
					const result = await registerRecoveryAgentWatch({
						narratorId: input.narratorId,
						id: entry.alias,
						toolUseId: entry.toolUseId,
						userId: input.userId,
						deadlineAt: input.deadlineAt,
						timeoutMs: input.timeoutMs,
						signal,
					});
					output = result.metadata
						? { _text: result.output, _metadata: result.metadata }
						: result.output;
					if (result.isError) {
						status = "fail";
						errorMessage = result.output;
					}
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					status = "fail";
					errorMessage = `Watch registration failed: ${message}`;
					output = errorMessage;
				}
				await narratorService
					.updateToolCallResult(
						entry.toolUseId,
						{
							output,
							status,
							errorMessage,
							completedAt: Date.now(),
							// Only the final write needs to bump the version.
							bumpMessageVersion: index === input.entries.length - 1,
						},
						input.messageId,
						entry.toolCallId ?? undefined,
					)
					.catch((err) => {
						logger.error("Failed to persist recovery await result", {
							narratorId: input.narratorId,
							toolUseId: entry.toolUseId,
							error: err instanceof Error ? err.message : String(err),
						});
					});
				broadcastToNarrator(input.narratorId, {
					type: "tool_completed",
					narratorId: input.narratorId,
					toolCallId: entry.toolCallId,
					toolUseId: entry.toolUseId,
					toolName: "Watch",
					status,
					output,
				});
			}),
		);
	} finally {
		// Registration is finished, not the observed work. Release the parent now;
		// the normal completion/mailbox path will resume it when a result arrives.
		await narratorService.updateStatus(input.narratorId, "idle", { substatus: [] });
	}
}

// Note on process-exit safety: the async recovery stage may leave a re-armed
// tool call at "pending" if the process dies mid-flight. No extra convergence
// pass is needed — `recoverNarratorsOnStartup` already fails every
// initializing/pending/running tool call on boot (narrator-session.ts), which
// puts the row into the `fail` state that Path A's own filter accepts. The user
// can simply click Continue again.
