import type { PendingPermission } from "@frontend/types/narrator";
import type { BackgroundTaskListDelta } from "@shared/background-task-list";
import {
	isSubagentModelInheritance,
	type SubagentModelInheritance,
} from "@shared/model-inheritance";
import { type CatchUpCursor, MAX_CATCH_UP_CHILD_ANCHORS } from "@shared/narrator-catch-up";
import { isNugPaymentContext } from "@shared/nug-payment";
import type { TextDocumentStreamUpdate } from "@shared/pretext-layout/text-document";
import { coerceProgressSnapshot, type ProgressSnapshot } from "@shared/progress-phase";
import {
	type ReasoningTranslationPatch,
	type ReasoningTranslationStatusFrame,
	readReasoningTranslationPatch,
	readReasoningTranslationStatus,
} from "@shared/reasoning-translation";
import { readStreamingEditOrigin, type StreamingEditOrigin } from "@shared/streaming-edit-origin";
import {
	normalizeSubagentNestedSummary,
	type SubagentNestedSummary,
} from "@shared/subagent-nested";
import {
	normalizeSubagentToolInputSummary,
	type SubagentToolInputSummary,
} from "@shared/subagent-tool-summary";
import { readToolProgressPayload, type ToolProgressPayload } from "@shared/tool-progress";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
	BufferMessageSummary,
	SubagentActivityCatchUp,
	SubagentActivitySummary,
	SubagentToolCallHeader,
	SubagentToolCallTiming,
	TreeMessage,
} from "../lib/api";
import type { SubagentFileChanges } from "../lib/api/types";
import {
	type HistoryRecoveryCallback,
	type ListenerHandle,
	type NarratorMessageSnapshot,
	type NarratorSubscriptionKind,
	narratorWSManager,
	type SubscriptionHandle,
} from "../lib/narrator-ws-manager";
import {
	type AsyncQuestionPush,
	readAsyncQuestionPush,
	useAsyncQuestionListChange,
} from "./useAsyncQuestions";

function nonEmptyString(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed || null;
}

/**
 * Read the subagent-activity fields off a raw tool frame.
 *
 * Exported for tests: the summary crosses several renames between the wire and the
 * rendered row, so the chain is asserted end to end from the real frame shape rather
 * than from a hand-built meta object.
 */
export function subagentToolEventMeta(data: Record<string, unknown>): SubagentToolEventMeta {
	const rawTiming =
		data.timing && typeof data.timing === "object"
			? (data.timing as SubagentToolCallTiming)
			: undefined;
	const timing: SubagentToolCallTiming = {
		...(rawTiming ?? {}),
		...(data.startedAt != null ? { startedAt: data.startedAt as string | number } : {}),
		...(data.streamStartedAt != null
			? { streamStartedAt: data.streamStartedAt as string | number }
			: {}),
		...(data.streamCompletedAt != null
			? { streamCompletedAt: data.streamCompletedAt as string | number }
			: {}),
		...(data.permissionStartedAt != null
			? { permissionStartedAt: data.permissionStartedAt as string | number }
			: {}),
		...(data.executionStartedAt != null
			? { executionStartedAt: data.executionStartedAt as string | number }
			: {}),
		...(data.completedAt != null ? { completedAt: data.completedAt as string | number } : {}),
		...(typeof data.durationMs === "number" ? { durationMs: data.durationMs } : {}),
	};
	return {
		toolCallId: typeof data.toolCallId === "string" ? data.toolCallId : null,
		...(typeof data.executionAttempt === "number" &&
		Number.isSafeInteger(data.executionAttempt) &&
		data.executionAttempt >= 0
			? { executionAttempt: data.executionAttempt }
			: {}),
		...(typeof data.blockId === "string" ? { blockId: data.blockId } : {}),
		toolName: typeof data.toolName === "string" ? data.toolName : null,
		createdAt:
			typeof data.createdAt === "string" || typeof data.createdAt === "number"
				? data.createdAt
				: null,
		timing: Object.keys(timing).length > 0 ? timing : null,
		subagentNarratorId:
			typeof data.subagentNarratorId === "string" ? data.subagentNarratorId : null,
		model: nonEmptyString(data.model),
		// Re-normalized rather than trusted: the same cap and key whitelist the server
		// applied, so a hand-crafted frame cannot widen the payload the row renders.
		...(data.inputSummary !== undefined
			? { inputSummary: normalizeSubagentToolInputSummary(data.inputSummary) }
			: {}),
	};
}

function normalizeSubagentActivityHeader(value: unknown): SubagentToolCallHeader | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	if (typeof record.toolUseId !== "string" || typeof record.toolName !== "string") return null;
	const eventMeta = subagentToolEventMeta(record);
	return {
		toolCallId: typeof record.toolCallId === "string" ? record.toolCallId : null,
		...(eventMeta.executionAttempt != null ? { executionAttempt: eventMeta.executionAttempt } : {}),
		toolUseId: record.toolUseId,
		toolName: record.toolName,
		status: typeof record.status === "string" ? record.status : "initializing",
		createdAt:
			typeof record.createdAt === "string" || typeof record.createdAt === "number"
				? record.createdAt
				: null,
		timing: eventMeta.timing ?? null,
		// Reconnect catch-up ships the SAME server-side projection the REST fetch does
		// (`loadLatestSubagentToolCalls`). Dropping it here re-blanked every row the
		// moment a reconnect snapshot replaced the fetched activity.
		...(eventMeta.inputSummary != null || record.inputSummary === null
			? { inputSummary: eventMeta.inputSummary }
			: {}),
	};
}

// Keep in sync with MAX_AGGREGATED_FILES in server/services/subagent-file-changes.ts.
// Activity snapshots forward the complete aggregate, not the five-row card preview.
const SUBAGENT_FILE_CHANGES_MAX = 2000;

function isFileChangeCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNullableString(value: unknown): value is string | null {
	return value === null || typeof value === "string";
}

function normalizeSubagentFileChanges(value: unknown): SubagentFileChanges | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	if (
		!Array.isArray(record.files) ||
		record.files.length > SUBAGENT_FILE_CHANGES_MAX ||
		!isFileChangeCount(record.totalFiles) ||
		!isFileChangeCount(record.totalUnmeasured) ||
		!isFileChangeCount(record.bashTouchedCount) ||
		typeof record.countsTruncated !== "boolean"
	) {
		return undefined;
	}
	const files: SubagentFileChanges["files"] = [];
	for (const rawFile of record.files) {
		if (!rawFile || typeof rawFile !== "object" || Array.isArray(rawFile)) return undefined;
		const file = rawFile as Record<string, unknown>;
		// Reject the whole aggregate rather than drop bad rows: a fabricated empty
		// snapshot would erase the valid file changes already held by the card.
		if (
			typeof file.filePath !== "string" ||
			!file.filePath.trim() ||
			(file.linesAdded !== null && !isFileChangeCount(file.linesAdded)) ||
			(file.linesRemoved !== null && !isFileChangeCount(file.linesRemoved)) ||
			!isFileChangeCount(file.editCount) ||
			(file.unmeasuredCount !== undefined && !isFileChangeCount(file.unmeasuredCount)) ||
			(file.outsideParentWorkspace !== undefined &&
				file.outsideParentWorkspace !== null &&
				typeof file.outsideParentWorkspace !== "boolean")
		) {
			return undefined;
		}
		const normalized: SubagentFileChanges["files"][number] = {
			filePath: file.filePath,
			linesAdded: file.linesAdded,
			linesRemoved: file.linesRemoved,
			editCount: file.editCount,
			...(file.unmeasuredCount !== undefined ? { unmeasuredCount: file.unmeasuredCount } : {}),
			...(file.outsideParentWorkspace !== undefined
				? { outsideParentWorkspace: file.outsideParentWorkspace }
				: {}),
		};
		for (const key of ["subagentNarratorId", "deviceId", "workspacePath"] as const) {
			if (file[key] === undefined) continue;
			if (!isNullableString(file[key])) return undefined;
			normalized[key] = file[key];
		}
		files.push(normalized);
	}
	const normalized: SubagentFileChanges = {
		files,
		totalFiles: record.totalFiles,
		totalUnmeasured: record.totalUnmeasured,
		bashTouchedCount: record.bashTouchedCount,
		countsTruncated: record.countsTruncated,
	};
	if (record.attributionScope !== undefined) {
		if (
			record.attributionScope !== "exact_attempt" &&
			record.attributionScope !== "mixed" &&
			record.attributionScope !== "legacy_unscoped"
		) {
			return undefined;
		}
		normalized.attributionScope = record.attributionScope;
	}
	if (record.scope !== undefined) {
		if (!record.scope || typeof record.scope !== "object" || Array.isArray(record.scope)) {
			return undefined;
		}
		const scope = record.scope as Record<string, unknown>;
		if (!isNullableString(scope.sourceToolUseId)) return undefined;
		normalized.scope = { sourceToolUseId: scope.sourceToolUseId };
		for (const key of ["startedAt", "completedAt"] as const) {
			if (scope[key] === undefined) continue;
			if (!isNullableString(scope[key])) return undefined;
			normalized.scope[key] = scope[key];
		}
	}
	return normalized;
}

function normalizeSubagentActivitySummary(value: unknown): SubagentActivitySummary | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	const latestToolCalls = Array.isArray(record.latestToolCalls)
		? record.latestToolCalls
				.map(normalizeSubagentActivityHeader)
				.filter((header): header is SubagentToolCallHeader => header !== null)
				.slice(-3)
		: [];
	const reasoningEffort = nonEmptyString(record.reasoningEffort);
	const fileChanges = normalizeSubagentFileChanges(record.fileChanges);
	const nested = normalizeSubagentNestedSummary(record.nested);
	return {
		subagentNarratorId:
			typeof record.subagentNarratorId === "string" ? record.subagentNarratorId : null,
		model: nonEmptyString(record.model),
		...(reasoningEffort ? { reasoningEffort } : {}),
		...(fileChanges ? { fileChanges } : {}),
		...(nested && nested.total > 0 ? { nested } : {}),
		latestToolCalls,
	};
}

export function normalizeSubagentActivityCatchUp(value: unknown): SubagentActivityCatchUp[] {
	if (!Array.isArray(value)) return [];
	const entries: Array<[string, unknown]> = value.flatMap((item) => {
		if (!item || typeof item !== "object" || Array.isArray(item)) return [];
		const record = item as Record<string, unknown>;
		return typeof record.parentToolUseId === "string"
			? [[record.parentToolUseId, record.activity] as [string, unknown]]
			: [];
	});
	return entries.flatMap(([parentToolUseId, rawActivity]) => {
		const activity = normalizeSubagentActivitySummary(rawActivity);
		return activity ? [{ parentToolUseId, activity }] : [];
	});
}

function validMessageVersion(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** A decoded v2 batch contains nested rows too. Only a real top-level id can be its tail. */
function validCatchUpCursor(value: unknown, rows: TreeMessage[]): value is CatchUpCursor {
	if (!value || typeof value !== "object") return false;
	const { parentLastMessageId, childAnchors } = value as CatchUpCursor;
	if (parentLastMessageId !== undefined && !nonEmptyString(parentLastMessageId)) return false;
	if (
		childAnchors !== undefined &&
		(!Array.isArray(childAnchors) ||
			childAnchors.length > MAX_CATCH_UP_CHILD_ANCHORS ||
			childAnchors.some(
				(anchor) =>
					!nonEmptyString(anchor?.parentToolUseId) ||
					(anchor.narratorId !== undefined && !nonEmptyString(anchor.narratorId)) ||
					(anchor.lastMessageId !== undefined && !nonEmptyString(anchor.lastMessageId)),
			))
	)
		return false;
	if (!rows.length) return !!parentLastMessageId || !!childAnchors?.length;
	let tail: string | undefined;
	for (const row of rows) {
		if (!nonEmptyString(row?.id) || !Array.isArray(row.blocks)) return false;
		if (row.parentMessageId) continue;
		// Forked rows may retain the original narratorId. The subscription and
		// reference seq, not equality with that storage owner, establish placement.
		if (row.parentToolUseId || !Number.isSafeInteger(row.seq)) return false;
		tail = row.id;
	}
	return !!tail && tail === parentLastMessageId;
}

function eventDiagnosticMessage(data: Record<string, unknown>, fallback = "Unknown error"): string {
	for (const key of ["reason", "message", "error", "code"]) {
		const value = data[key];
		if (typeof value === "string" && value.trim()) return value;
	}
	return fallback;
}

/** Identity aliases attached to a COW compact replacement event. */
export interface MessageReplacementAliases {
	oldMessageId?: string;
	replacedMessageId?: string;
	messageId?: string;
	newMessageId?: string;
	replacementMessageId?: string;
}

export function coerceMessageReplacementAliases(
	data: Record<string, unknown>,
): MessageReplacementAliases | undefined {
	const aliases: MessageReplacementAliases = {};
	for (const key of [
		"oldMessageId",
		"replacedMessageId",
		"messageId",
		"newMessageId",
		"replacementMessageId",
	] as const) {
		if (typeof data[key] === "string" && data[key]) aliases[key] = data[key] as string;
	}
	return Object.keys(aliases).length > 0 ? aliases : undefined;
}

export interface CompactProgressEvent extends ProgressSnapshot {
	messageId: string;
	isSegment: boolean;
	mode: "blocking" | "background";
	model?: string;
	reasoningEffort?: string;
	startedAt?: string;
	output?: string;
	thinking?: string;
	/** 1-based ordinal of the retry now in flight (0 = not retrying). */
	retryCount: number;
	/** Error that triggered the current retry, when retryCount > 0. */
	retryError?: string;
	/**
	 * Provenance of the summary model's context window. `fallback` means packing
	 * used the tier default because nothing user/catalog/provider configured one.
	 */
	contextWindowSource?: string;
}

export function coerceCompactProgressEvent(
	data: Record<string, unknown>,
): CompactProgressEvent | null {
	if (typeof data.messageId !== "string" || !data.messageId) return null;
	if (typeof data.outputChars !== "number" || !Number.isFinite(data.outputChars)) return null;
	const retryCount =
		typeof data.retryCount === "number" && Number.isFinite(data.retryCount)
			? Math.max(0, Math.floor(data.retryCount))
			: 0;
	return {
		messageId: data.messageId,
		// Payloads from an older server carry no phase/thinkingChars, which
		// normalizes to the previous output-only behaviour.
		...coerceProgressSnapshot(data),
		isSegment: data.isSegment === true,
		mode: data.mode === "background" ? "background" : "blocking",
		...(typeof data.model === "string" ? { model: data.model } : {}),
		...(typeof data.reasoningEffort === "string" ? { reasoningEffort: data.reasoningEffort } : {}),
		...(typeof data.startedAt === "string" ? { startedAt: data.startedAt } : {}),
		...(typeof data.output === "string" ? { output: data.output } : {}),
		...(typeof data.thinking === "string" ? { thinking: data.thinking } : {}),
		// Older servers never broadcast retry state, which normalizes to "not
		// retrying" — exactly their pre-existing behaviour.
		retryCount,
		...(typeof data.contextWindowSource === "string" && data.contextWindowSource
			? { contextWindowSource: data.contextWindowSource }
			: {}),
		...(retryCount > 0 && typeof data.retryError === "string" && data.retryError
			? { retryError: data.retryError }
			: {}),
	};
}

/** Live progress for a running reflection gate (danger / plan / task / question). */
export interface ReflectionProgressEvent extends ProgressSnapshot, PermissionRoutingFields {
	requestId: string;
	toolUseId: string;
	kind: string;
}

export function coerceReflectionProgressEvent(
	data: Record<string, unknown>,
): ReflectionProgressEvent | null {
	if (typeof data.requestId !== "string" || !data.requestId) return null;
	if (typeof data.toolUseId !== "string" || !data.toolUseId) return null;
	if (typeof data.kind !== "string" || !data.kind) return null;
	return {
		requestId: data.requestId,
		toolUseId: data.toolUseId,
		kind: data.kind,
		...coerceProgressSnapshot(data),
		...coercePermissionRoutingFields(data),
	};
}

export interface SubagentToolEventMeta {
	toolCallId?: string | null;
	executionAttempt?: number;
	/** The tool block the event is about, in the block-keyed protocol (§8.2). */
	blockId?: string | null;
	toolName?: string | null;
	createdAt?: string | number | null;
	timing?: SubagentToolCallTiming | null;
	subagentNarratorId?: string | null;
	model?: string | null;
	/**
	 * Short whitelisted input keys for the activity row's label, sent on the parent
	 * copy of a child tool event (which withholds the raw `input`). Absent when the
	 * input carried none of the keys — never `{}`, so a later event that omits it
	 * cannot blank a label already shown.
	 */
	inputSummary?: SubagentToolInputSummary | null;
}

export interface PermissionRoutingFields {
	parentToolUseId?: string;
	subagentNarratorId?: string;
	ownerNarratorId?: string;
}

export function coercePermissionRoutingFields(
	data: Record<string, unknown>,
): PermissionRoutingFields {
	return {
		parentToolUseId: typeof data.parentToolUseId === "string" ? data.parentToolUseId : undefined,
		subagentNarratorId:
			typeof data.subagentNarratorId === "string" ? data.subagentNarratorId : undefined,
		ownerNarratorId: typeof data.ownerNarratorId === "string" ? data.ownerNarratorId : undefined,
	};
}

export interface NarratorWarningInfo {
	message: string;
	warningCode?: "native_media_fallback";
	retryCount?: number;
	maxRetries?: number;
	delayMs?: number;
	diagnostics?: Record<string, unknown>;
}

export interface NarratorStatusPatch {
	status: string;
	statusEpoch?: string;
	statusRevision?: number;
	substatus?: string[];
	turnStartedAt?: string | null;
	updatedAt?: string;
	messageCount?: number;
	errorMessage?: string | null;
	errorRetryable?: boolean | null;
	archivedWithNarratorId?: string | null;
	backgroundWorkActive?: boolean;
}

/** Whitelist status fields without turning omitted legacy fields into clears. */
export function coerceNarratorStatusPatch(
	data: Record<string, unknown>,
): NarratorStatusPatch | null {
	if (!Object.hasOwn(data, "status") || typeof data.status !== "string") return null;
	const patch: NarratorStatusPatch = { status: data.status };
	if (Object.hasOwn(data, "statusEpoch") && typeof data.statusEpoch === "string") {
		patch.statusEpoch = data.statusEpoch;
	}
	if (
		Object.hasOwn(data, "statusRevision") &&
		typeof data.statusRevision === "number" &&
		Number.isSafeInteger(data.statusRevision) &&
		data.statusRevision >= 0
	) {
		patch.statusRevision = data.statusRevision;
	}
	if (
		Object.hasOwn(data, "substatus") &&
		Array.isArray(data.substatus) &&
		data.substatus.every((item) => typeof item === "string")
	) {
		patch.substatus = data.substatus;
	}
	if (Object.hasOwn(data, "updatedAt") && typeof data.updatedAt === "string") {
		patch.updatedAt = data.updatedAt;
	}
	if (
		Object.hasOwn(data, "messageCount") &&
		typeof data.messageCount === "number" &&
		Number.isSafeInteger(data.messageCount) &&
		data.messageCount >= 0
	) {
		patch.messageCount = data.messageCount;
	}
	for (const field of ["turnStartedAt", "errorMessage", "archivedWithNarratorId"] as const) {
		if (Object.hasOwn(data, field) && isNullableString(data[field])) patch[field] = data[field];
	}
	if (
		Object.hasOwn(data, "errorRetryable") &&
		(typeof data.errorRetryable === "boolean" || data.errorRetryable === null)
	) {
		patch.errorRetryable = data.errorRetryable;
	}
	if (
		Object.hasOwn(data, "backgroundWorkActive") &&
		typeof data.backgroundWorkActive === "boolean"
	) {
		patch.backgroundWorkActive = data.backgroundWorkActive;
	}
	return patch;
}

export interface NarratorWSCallbacks {
	onMessage?: (data: { message?: TreeMessage; [key: string]: unknown }) => void;
	onUserMessage?: (data: { message?: TreeMessage; [key: string]: unknown }) => void;
	onStreamEvent?: (data: { event?: Record<string, unknown>; [key: string]: unknown }) => void;
	onPermissionRequest?: (request: PendingPermission) => void;
	onPermissionResolved?: (
		requestId: string,
		toolUseId?: string,
		updatedInput?: Record<string, unknown>,
		decision?: "allow" | "deny",
		feedbackText?: string,
		subagentNarratorId?: string,
	) => void;
	onDangerReflectionStarted?: (
		data: PermissionRoutingFields & {
			requestId: string;
			toolUseId: string;
			toolName: string;
			danger?: unknown;
		},
	) => void;
	onDangerReflectionResolved?: (
		data: PermissionRoutingFields & {
			requestId: string;
			toolUseId: string;
			decision: "allow" | "deny" | "aborted" | "failed";
			reason?: string;
		},
	) => void;
	onDangerReflectionStopped?: (
		data: PermissionRoutingFields & {
			requestId: string;
			toolUseId: string;
			toolName: string;
			danger?: unknown;
			inputJson?: Record<string, unknown>;
			reason?: string;
		},
	) => void;
	onPlanReflectionStarted?: (
		data: PermissionRoutingFields & {
			requestId: string;
			toolUseId: string;
			toolName: string;
			inputJson?: Record<string, unknown>;
			reason?: string;
		},
	) => void;
	onPlanReflectionResolved?: (
		data: PermissionRoutingFields & {
			requestId: string;
			toolUseId: string;
			decision: "allow" | "deny" | "aborted" | "failed";
			reason?: string;
		},
	) => void;
	onPlanReflectionStopped?: (
		data: PermissionRoutingFields & {
			requestId: string;
			toolUseId: string;
			toolName: string;
			inputJson?: Record<string, unknown>;
			reason?: string;
		},
	) => void;
	onTaskReflectionStarted?: (
		data: PermissionRoutingFields & {
			requestId: string;
			toolUseId: string;
			toolName: string;
			inputJson?: Record<string, unknown>;
			mutations?: unknown;
			reason?: string;
		},
	) => void;
	onTaskReflectionResolved?: (
		data: PermissionRoutingFields & {
			requestId: string;
			toolUseId: string;
			decision: "allow" | "deny" | "aborted" | "failed";
			reason?: string;
			nextSteps?: string;
		},
	) => void;
	onTaskReflectionStopped?: (
		data: PermissionRoutingFields & {
			requestId: string;
			toolUseId: string;
			toolName: string;
			inputJson?: Record<string, unknown>;
			mutations?: unknown;
			reason?: string;
		},
	) => void;
	onQuestionReflectionStarted?: (
		data: PermissionRoutingFields & {
			requestId: string;
			toolUseId: string;
			toolName: string;
			inputJson?: Record<string, unknown>;
			reason?: string;
		},
	) => void;
	onQuestionReflectionResolved?: (
		data: PermissionRoutingFields & {
			requestId: string;
			toolUseId: string;
			decision: "allow" | "deny" | "aborted";
			reason?: string;
		},
	) => void;
	onQuestionReflectionDisarmed?: (
		data: PermissionRoutingFields & { requestId: string; toolUseId: string },
	) => void;
	/**
	 * An asynchronous AskUserQuestion changed state. Carries the FULL row rather than a
	 * delta, so a consumer that missed an event still converges on the correct state.
	 */
	onAsyncQuestionChanged?: (data: {
		change:
			| "opened"
			| "answered"
			| "dismissed"
			| "withdrawn"
			| "awaited"
			| "await_ended"
			| "resolved"
			| "supplemented";
		question: AsyncQuestionPush;
	}) => void;
	/**
	 * Live progress of a running reflection gate. Fires on a throttled cadence, so
	 * consumers must treat it as render-only state — routing it through a document
	 * rebuild would re-layout the list several times per second.
	 */
	onReflectionProgress?: (data: ReflectionProgressEvent) => void;
	onStatusChange?: (
		status: string,
		turnStartedAt?: string,
		substatus?: string[],
		patch?: NarratorStatusPatch,
	) => void;
	onSubstatusChange?: (substatus: string[]) => void;
	onToolStarted?: (
		toolUseId: string,
		toolName: string,
		streamStartedAt?: number,
		streamCompletedAt?: number,
		input?: Record<string, unknown>,
		parentToolUseId?: string,
		meta?: SubagentToolEventMeta,
		streamingEditOrigin?: StreamingEditOrigin,
		inputDocument?: TextDocumentStreamUpdate,
	) => void;
	onToolUseChunk?: (
		toolUseId: string,
		toolName: string,
		inputCharsTotal: number,
		parentToolUseId?: string,
		extractedFilePath?: string,
		contentCharsReceived?: number,
		extractedFields?: Record<string, string>,
		metadata?: Record<string, unknown>,
		streamingField?: {
			name: string;
			delta: string;
			startsField?: boolean;
			offset?: number;
			complete?: boolean;
		},
		meta?: SubagentToolEventMeta,
		inputDocument?: TextDocumentStreamUpdate,
	) => void;
	onToolCompleted?: (
		toolUseId: string,
		status: string,
		output?: unknown,
		durationMs?: number,
		updatedInput?: Record<string, unknown>,
		metadata?: Record<string, unknown>,
		parentToolUseId?: string,
		meta?: SubagentToolEventMeta,
	) => void;
	/**
	 * The tool passed its permission gate and began executing.
	 *
	 * The signal that lets a live card stop guessing: `onToolStarted` only means the
	 * input finished parsing, so anything painted from it alone claims work has begun
	 * while the narrator may still be waiting on a human approval.
	 */
	onToolExecuting?: (
		toolUseId: string,
		executionStartedAt: number,
		parentToolUseId?: string,
	) => void;
	onToolLongRunning?: (toolUseId: string, elapsed: number, parentToolUseId?: string) => void;
	onTimeoutUpdated?: (toolUseId: string, timeoutMs: number) => void;
	onToolOutput?: (toolUseId: string, output: string, parentToolUseId?: string) => void;
	/**
	 * A determinate "N of M done" measurement from a running tool (TransferFile),
	 * rendered as an actual progress bar rather than parsed out of its text output.
	 */
	onToolStructuredProgress?: (
		toolUseId: string,
		progress: ToolProgressPayload,
		parentToolUseId?: string,
	) => void;
	/**
	 * A running Await-agent call learned which child narrator it is waiting on.
	 * Lets the card offer "open session" before the wait returns (the id is not in
	 * the persisted row until then). `subagentTitle` is the session's display
	 * name when the server had the narrator row in hand.
	 */
	onAwaitAgentResolved?: (
		toolUseId: string,
		subagentNarratorId: string,
		parentToolUseId?: string,
		subagentTitle?: string,
	) => void;
	/** Accepted Send receipts; their reserved message IDs may still be queued. */
	onSendDeliveryResolved?: (
		toolUseId: string,
		targets: import("@shared/communication-tool").SendDeliveryReceipt[],
		parentToolUseId?: string,
		toolCallBinding?: { toolCallId: string; attempt: number },
		targetCount?: number,
	) => void;
	onTitleUpdated?: (title: string) => void;
	onBufferSet?: (messages: BufferMessageSummary[]) => void;
	onBufferConsumed?: (messageId: string, remaining: BufferMessageSummary[]) => void;
	onQueuedNewNarratorCreated?: (messageId: string, newNarratorId: string) => void;
	onBufferCleared?: (reason: "cancelled" | "sent" | "narrator_error") => void;
	onBufferPreserved?: (messages: BufferMessageSummary[]) => void;
	onPermissionModeChanged?: (permissionMode: string) => void;
	onPlanModeChanged?: (planMode: boolean, traits?: string[]) => void;
	onCustomTraitsChanged?: (traits?: string[]) => void;
	onDraftChanged?: (draft: {
		hasDraft: boolean;
		text: string;
		fileReferences?: import("@shared/file-reference").FileReference[];
		hasComposerDocument?: boolean;
		revision: number;
		updatedAt: string | null;
		updatedBy: string | null;
		sourceId: string | null;
		continues?: boolean;
	}) => void;
	onRelaxedPlanChanged?: (relaxedPlan: boolean) => void;
	onReflectionOverridesChanged?: (overrides: {
		planReflectionAutoApproveOverride?: "inherit" | "on" | "off";
		dangerReflectionOverride?: "inherit" | "on" | "off" | "light" | "standard" | "strict";
		questionReflectionOverride?: "inherit" | "on" | "off";
		compactUsePrimaryModelOverride?: "inherit" | "on" | "off";
	}) => void;
	onCompacting?: (mode?: "blocking" | "background") => void;
	onCompactProgress?: (progress: CompactProgressEvent) => void;
	onCompactDone?: (
		contextPercentAfter?: number,
		isSegment?: boolean,
		mode?: "blocking" | "background",
		replacement?: MessageReplacementAliases,
	) => void;
	/**
	 * Fired on a `compact_failed` event, BEFORE the folded `onCompactDone` call
	 * (which still runs so consumers that only track lifecycle keep working).
	 * `error` is the failure detail when the server provided one.
	 */
	onCompactFailed?: (
		error: string | undefined,
		mode: "blocking" | "background",
		messageId: string | undefined,
	) => void;
	onSegmentCompactHide?: (hiddenMessageIds: string[]) => void;
	onContextUsage?: (
		percentage: number,
		promptTokens?: number,
		contextWindow?: number,
		isEstimated?: boolean,
		compactStart?: number,
		snapshot?: import("@shared/context-usage").ContextUsageSnapshot,
	) => void;
	onGitStatus?: (data: { linesAdded?: number; linesRemoved?: number }) => void;
	/**
	 * Individual worktree paths changed, so a file tree can patch the affected
	 * directories instead of refetching.
	 *
	 * Paths are worktree-RELATIVE. Only delivered while the server's native watcher is
	 * running (it is opt-in); the default polling fallback observes no paths, so a
	 * consumer must treat this as an accelerator over its own on-demand fetching.
	 *
	 * `truncated` means the batch hit the watcher's cap and `changes` is a sample
	 * rather than the whole set — invalidate broadly instead of applying it literally.
	 */
	onWorkspacePathsChanged?: (data: {
		changes: { path: string; kind: "added" | "updated" | "deleted" }[];
		truncated: boolean;
	}) => void;
	onMetering?: (unit: string, unitPlural: string, usage: number) => void;
	onQuotaBalance?: (quotaBalance: string | null, detailedQuotaBalance?: string | null) => void;
	onPaymentRequired?: (info: {
		paymentContext?: string;
		providerId?: string;
		providerPrefix?: string;
		balance?: number;
		required?: number;
		resumeAction: "retry" | "continue";
	}) => void;
	/**
	 * The narrator is parked on a self-recovering block: a NUG model to recover
	 * (credential pool exhausted), or a Kimi / OpenCode Go quota window to reset.
	 */
	onModelUnavailableWaiting?: (info: {
		message: string;
		model: string;
		providerId?: string;
		providerPrefix?: string;
		nugModelId?: string;
		waitKind?: "credentials" | "quota" | "capacity" | "rate_limit";
		/** Which plan a `quota` wait belongs to; `kimi` when omitted. */
		quotaProvider?: "kimi" | "opencode";
		quotaBucket?: string;
		/** Epoch ms the timed refusal can be retried. */
		resumeAt?: number;
	}) => void;
	/**
	 * A parked narrator's block cleared; it is resuming. `waitKind` matches the wait
	 * it was parked on, so the notice can be worded consistently.
	 */
	onModelUnavailableRecovered?: (info: {
		model: string;
		nugModelId?: string;
		waitKind?: "credentials" | "quota" | "capacity" | "rate_limit";
		/** Which plan a `quota` wait belongs to; `kimi` when omitted. */
		quotaProvider?: "kimi" | "opencode";
	}) => void;
	onQueueStatus?: (position?: number, queueDepth?: number, queueMessage?: string) => void;
	onWebSearch?: (
		id: string,
		status: "in_progress" | "searching" | "completed",
		query?: string,
		queries?: string[],
		outputIndex?: number,
		parentToolUseId?: string,
	) => void;
	onImageGeneration?: (
		id: string,
		status: string,
		revisedPrompt?: string,
		outputIndex?: number,
		partialImageIndex?: number,
		partialSavedPath?: string,
		savedPath?: string,
		width?: number,
		height?: number,
		parentToolUseId?: string,
		error?: string,
		errorCode?: string,
	) => void;
	onNarratorError?: (
		error: string,
		errorCode?: string,
		diagnostics?: Record<string, unknown>,
	) => void;
	onNarratorWarning?: (info: NarratorWarningInfo) => void;
	/** Leaked XML tool-call diagnostic. Not persisted. */
	onLeakedToolCall?: (info: {
		phase: "stream_captured" | "recovered" | "unrecovered";
		apiRequestId: string;
		/** Recorder attempt id; the leak path pins it so the evidence outlives the window. */
		recordingRequestId?: string;
		toolUseIds?: string[];
		toolNames?: string[];
		snippet?: string;
	}) => void;
	onModelChanged?: (model: string) => void;
	/** Follow/fallback decision of a `__parent__` subagent, from its runtime resolution. */
	onModelInheritanceChanged?: (inheritance: SubagentModelInheritance) => void;
	/** false: fully applied, true: staged reconciliation, "reload": unusable. Observers return nothing. */
	onCatchUp?: (
		orphanChildren: TreeMessage[],
		topLevel: TreeMessage[],
		subagentActivities: SubagentActivityCatchUp[],
	) => boolean | "reload" | undefined;
	/** Opt into window recovery: begin buffering, then verify via REST once subscribed. */
	onHistoryRecovery?: HistoryRecoveryCallback;
	onFullReload?: () => void;
	onSyncOk?: () => void;
	/**
	 * The server refused this subscription: the narrator is not shared with this
	 * user, or does not exist (deliberately the same answer). Without handling it the
	 * UI would wait for events that will never arrive.
	 */
	onSubscribeDenied?: () => void;
	/** Sharing settings changed; anything showing access state should re-read it. */
	onAccessChanged?: (reason: string) => void;
	onBackgroundTaskStarted?: (
		taskNarratorId: string,
		toolUseId: string,
		subagentType: string,
	) => void;
	onSubagentStarted?: (
		toolUseId: string,
		model?: string,
		subagentNarratorId?: string,
		reasoningEffort?: string,
		modelInheritance?: SubagentModelInheritance,
	) => void;
	onSubagentStatusChanged?: (
		subagentNarratorId: string,
		status: string,
		substatus?: string[],
	) => void;
	/**
	 * The helpers a first-level subagent launched changed (ACL root's page only). Replaces
	 * the card's nested rows; `toolUseId` names the card, best-effort.
	 */
	onSubagentNestedChanged?: (info: {
		subagentNarratorId: string;
		toolUseId?: string;
		nested: SubagentNestedSummary;
	}) => void;
	onSubagentWarning?: (subagentNarratorId: string, info: NarratorWarningInfo) => void;
	onSubagentModelUnavailableWaiting?: (
		subagentNarratorId: string,
		info: {
			message: string;
			model: string;
			nugModelId?: string;
			waitKind?: "credentials" | "quota" | "capacity" | "rate_limit";
			quotaProvider?: "kimi" | "opencode";
			quotaBucket?: string;
			resumeAt?: number;
		},
	) => void;
	onSubagentModelUnavailableRecovered?: (
		subagentNarratorId: string,
		info: {
			model: string;
			nugModelId?: string;
			waitKind?: "credentials" | "quota" | "capacity" | "rate_limit";
			quotaProvider?: "kimi" | "opencode";
		},
	) => void;
	onBackgroundTaskCompleted?: (
		taskNarratorId: string,
		toolUseId: string,
		resultPreview: string,
	) => void;
	onBackgroundTaskFailed?: (taskNarratorId: string, toolUseId: string, error: string) => void;
	onBackgroundTaskCancelled?: (taskNarratorId: string, toolUseId: string) => void;
	onBackgroundTaskStatusChanged?: (taskId: string, status: string, narratorId: string) => void;
	onBackgroundTaskOutput?: (taskId: string, narratorId: string) => void;
	/**
	 * Incremental background-task list update. This is what replaced the list's
	 * polling, so a surface that shows tasks must handle it (or refetch) rather
	 * than relying on a timer.
	 */
	onBackgroundTaskListDelta?: (delta: BackgroundTaskListDelta, narratorId: string) => void;
	onMessagesDeleted?: (
		deletedMessageIds: string[],
		replacement?: MessageReplacementAliases,
	) => void;
	onMessageUpdated?: (message: TreeMessage, replacement?: MessageReplacementAliases) => void;
	onReasoningTranslationPatch?: (patch: ReasoningTranslationPatch) => void;
	onReasoningTranslationStatus?: (frame: ReasoningTranslationStatusFrame) => void;
	onPresenceUpdate?: (
		viewers: Array<{
			userId: string;
			username: string;
			avatarColor: string | null;
			avatarImageId: string | null;
		}>,
	) => void;
	onStreamingIdentity?: (identity: {
		model: string;
		provider: string;
		parentToolUseId?: string;
	}) => void;
	onStreamingSnapshot?: (snapshot: {
		model?: string;
		provider?: string;
		streamingBlocks: Array<
			| { type: "reasoning"; id?: string; outputIndex?: number; text: string }
			| {
					type: "web_search";
					id: string;
					status: string;
					query?: string;
					queries?: string[];
					outputIndex?: number;
			  }
			| {
					type: "image_generation";
					id: string;
					status: string;
					error?: string;
					errorCode?: string;
					revisedPrompt?: string;
					result?: string;
					partialImageIndex?: number;
					partialSavedPath?: string;
					savedPath?: string;
					width?: number;
					height?: number;
					outputIndex?: number;
			  }
			| { type: "text"; text: string; outputIndex?: number }
		>;
		toolChunks: Array<{
			toolUseId: string;
			executionAttempt?: number;
			toolName: string;
			inputCharsTotal: number;
			parentToolUseId?: string;
			extractedFilePath?: string;
			inputDocument?: TextDocumentStreamUpdate;
			contentCharsReceived?: number;
			extractedFields?: Record<string, string>;
			metadata?: Record<string, unknown>;
			streamingEditOrigin?: StreamingEditOrigin;
			/** The INPUT finished parsing — NOT "executing" (see `executing`). */
			started?: boolean;
			/** Permission granted and execution under way. */
			executing?: boolean;
			input?: unknown;
			streamStartedAt?: number;
			streamingOutput?: string;
			/** Latest determinate progress, so a reconnect paints the bar immediately. */
			structuredProgress?: ToolProgressPayload;
			toolCallId?: string | null;
			createdAt?: string | number | null;
			timing?: SubagentToolCallTiming | null;
			subagentNarratorId?: string | null;
			model?: string | null;
			/** Row label for a subagent chunk, which carries no `input`. */
			inputSummary?: SubagentToolInputSummary | null;
		}>;
	}) => void;
	onBrowserSessionCount?: (count: number) => void;
	/** Open draw.io canvases for this narrator (toolbar badge). */
	onDrawioSessionCount?: (count: number) => void;
	onBrowserSessionVisualChange?: (sessionId: string) => void;
	/** A reasoning-only dead turn was discarded — drop any live streaming blocks. */
	onStreamingReset?: (parentToolUseId?: string) => void;
	/**
	 * Live tool cards whose attempt was abandoned and replayed. They never
	 * persisted, so nothing else will retire them — drop them or they stay
	 * "running" forever with a live elapsed timer.
	 */
	onToolUseDiscarded?: (
		toolUseIds: string[],
		parentToolUseId?: string,
		subagentNarratorId?: string,
	) => void;
}

export function useNarratorWS(
	narratorId: string | undefined,
	callbacks: NarratorWSCallbacks,
	initialMessageSnapshot?: NarratorMessageSnapshot,
	options?: {
		kind?: NarratorSubscriptionKind;
		excludeTypes?: readonly string[];
		/** Retire old listeners when a session/provider changes within the same narrator. */
		callbackScope?: string;
	},
) {
	const callbackScope = options?.callbackScope;
	const subscriptionKind = options?.kind ?? "messages";
	const windowHistory = subscriptionKind === "messages" && !!callbacks.onHistoryRecovery;
	const snapshot =
		subscriptionKind === "messages" && !windowHistory ? initialMessageSnapshot : undefined;
	const callbacksOwnerRef = useRef({
		narratorId,
		callbackScope,
		subscriptionKind,
		windowHistory,
		callbacks,
		snapshot,
		awaitingReload: false,
	});
	if (
		callbacksOwnerRef.current.narratorId !== narratorId ||
		callbacksOwnerRef.current.callbackScope !== callbackScope ||
		callbacksOwnerRef.current.subscriptionKind !== subscriptionKind ||
		callbacksOwnerRef.current.windowHistory !== windowHistory
	) {
		// Retire both callbacks and the snapshot together, before passive effect cleanup.
		callbacksOwnerRef.current = {
			narratorId,
			callbackScope,
			subscriptionKind,
			windowHistory,
			callbacks,
			snapshot,
			awaitingReload: false,
		};
	} else {
		callbacksOwnerRef.current.callbacks = callbacks;
		if (snapshot !== undefined) callbacksOwnerRef.current.snapshot = snapshot;
	}
	const callbackOwner = callbacksOwnerRef.current;
	useEffect(() => {
		if (callbacksOwnerRef.current !== callbackOwner || callbackOwner.awaitingReload) return;
		if (narratorId && snapshot?.cursor !== undefined) {
			// Tail content commonly arrives after the subscription effect. Seed the
			// manager for reconnect/sync frames without restarting the subscription.
			narratorWSManager.seedCatchUpCursor(narratorId, snapshot.cursor);
		}
	}, [callbackOwner, snapshot, narratorId]);

	const [connected, setConnected] = useState(narratorWSManager.connected);
	const [disconnected, setDisconnected] = useState(narratorWSManager.disconnected);

	useEffect(() => {
		if (!narratorId || callbacksOwnerRef.current !== callbackOwner) return;

		const subscribedId = narratorId;
		const initialSnapshot = callbackOwner.snapshot;
		// Streaming, translation and activity-only handles must not acknowledge
		// rows the document did not receive. A legacy REST snapshot may arrive late.
		const ownsHistory = () => callbackOwner.snapshot !== undefined;
		let acceptedVersion = initialSnapshot?.messageVersion ?? 0;
		const requestFullReload = () => {
			if (callbackOwner.awaitingReload) return;
			if (ownsHistory()) {
				// The exact document drops this subscription while loading the REST page.
				// Until then neither the next batch nor a render of a partially applied
				// prefix may re-seed the rejected coordinate. Do not loop via checkSync.
				callbackOwner.awaitingReload = true;
				narratorWSManager.clearCatchUpState(subscribedId);
			}
			callbackOwner.callbacks.onFullReload?.();
		};
		const subHandle: SubscriptionHandle = narratorWSManager.subscribe([subscribedId], {
			catchUpCursor: initialSnapshot?.cursor,
			initialMessageSnapshot: initialSnapshot,
			ownsMessageSnapshot: ownsHistory,
			onHistoryRecovery: windowHistory
				? (phase) => {
						if (callbacksOwnerRef.current === callbackOwner)
							callbackOwner.callbacks.onHistoryRecovery?.(phase);
					}
				: undefined,
			kind: subscriptionKind,
		});

		// Join presence
		narratorWSManager.joinPresence(subscribedId, subHandle._id);

		// Register message listener
		const listenerHandle: ListenerHandle = narratorWSManager.addListener(
			{
				narratorIds: [subscribedId],
				subscriptionId: subHandle._id,
				...(options?.excludeTypes ? { excludeTypes: options.excludeTypes } : {}),
			},
			(data) => {
				// A narrator/session/provider can change before the previous effect cleanup.
				// Drop that old listener immediately instead of letting it read the new callbacks.
				if (callbacksOwnerRef.current !== callbackOwner) return;
				// Guard: discard messages targeting a different narrator
				if (data.narratorId && data.narratorId !== subscribedId) return;
				switch (data.type) {
					case "reasoning_translation_status": {
						const frame = readReasoningTranslationStatus(data);
						if (frame) callbackOwner.callbacks.onReasoningTranslationStatus?.(frame);
						break;
					}
					case "reasoning_translation_patch": {
						const patch = readReasoningTranslationPatch(data);
						if (patch) callbackOwner.callbacks.onReasoningTranslationPatch?.(patch);
						break;
					}
					case "message":
					case "user_message": {
						const frame = data as { message?: TreeMessage; [key: string]: unknown };
						if (data.type === "message") callbackOwner.callbacks.onMessage?.(frame);
						else callbackOwner.callbacks.onUserMessage?.(frame);
						if (ownsHistory() && !callbackOwner.awaitingReload && frame.message?.id) {
							narratorWSManager.noteMessage(subscribedId, frame.message);
						}
						break;
					}
					case "streaming_identity":
						if (typeof data.model === "string" && typeof data.provider === "string") {
							callbackOwner.callbacks.onStreamingIdentity?.({
								model: data.model,
								provider: data.provider,
								parentToolUseId: nonEmptyString(data.parentToolUseId) ?? undefined,
							});
						}
						break;
					case "stream_event":
						callbackOwner.callbacks.onStreamEvent?.(data);
						break;
					case "permission_request":
						if (data.request) {
							callbackOwner.callbacks.onPermissionRequest?.(data.request as PendingPermission);
						}
						break;
					case "permission_resolved":
						callbackOwner.callbacks.onPermissionResolved?.(
							data.requestId as string,
							data.toolUseId as string | undefined,
							data.updatedInput as Record<string, unknown> | undefined,
							data.decision as "allow" | "deny" | undefined,
							data.feedbackText as string | undefined,
							data.subagentNarratorId as string | undefined,
						);
						break;
					case "danger_reflection_started":
						callbackOwner.callbacks.onDangerReflectionStarted?.({
							...coercePermissionRoutingFields(data),
							requestId: data.requestId as string,
							toolUseId: data.toolUseId as string,
							toolName: data.toolName as string,
							danger: data.danger,
						});
						break;
					case "danger_reflection_resolved":
						callbackOwner.callbacks.onDangerReflectionResolved?.({
							...coercePermissionRoutingFields(data),
							requestId: data.requestId as string,
							toolUseId: data.toolUseId as string,
							decision:
								data.decision === "deny" && data.failed === true
									? "failed"
									: (data.decision as "allow" | "deny" | "aborted"),
							reason: data.reason as string | undefined,
						});
						break;
					case "danger_reflection_stopped":
						callbackOwner.callbacks.onDangerReflectionStopped?.({
							...coercePermissionRoutingFields(data),
							requestId: data.requestId as string,
							toolUseId: data.toolUseId as string,
							toolName: data.toolName as string,
							danger: data.danger,
							inputJson: data.inputJson as Record<string, unknown> | undefined,
							reason: data.reason as string | undefined,
						});
						break;
					case "plan_reflection_started":
						callbackOwner.callbacks.onPlanReflectionStarted?.({
							...coercePermissionRoutingFields(data),
							requestId: data.requestId as string,
							toolUseId: data.toolUseId as string,
							toolName: data.toolName as string,
							inputJson: data.inputJson as Record<string, unknown> | undefined,
							reason: data.reason as string | undefined,
						});
						break;
					case "plan_reflection_resolved":
						callbackOwner.callbacks.onPlanReflectionResolved?.({
							...coercePermissionRoutingFields(data),
							requestId: data.requestId as string,
							toolUseId: data.toolUseId as string,
							decision: data.decision as "allow" | "deny" | "aborted" | "failed",
							reason: data.reason as string | undefined,
						});
						break;
					case "plan_reflection_stopped":
						callbackOwner.callbacks.onPlanReflectionStopped?.({
							...coercePermissionRoutingFields(data),
							requestId: data.requestId as string,
							toolUseId: data.toolUseId as string,
							toolName: data.toolName as string,
							inputJson: data.inputJson as Record<string, unknown> | undefined,
							reason: data.reason as string | undefined,
						});
						break;
					case "task_reflection_started":
						callbackOwner.callbacks.onTaskReflectionStarted?.({
							...coercePermissionRoutingFields(data),
							requestId: data.requestId as string,
							toolUseId: data.toolUseId as string,
							toolName: data.toolName as string,
							inputJson: data.inputJson as Record<string, unknown> | undefined,
							mutations: data.mutations,
							reason: data.reason as string | undefined,
						});
						break;
					case "task_reflection_resolved":
						callbackOwner.callbacks.onTaskReflectionResolved?.({
							...coercePermissionRoutingFields(data),
							requestId: data.requestId as string,
							toolUseId: data.toolUseId as string,
							decision: data.decision as "allow" | "deny" | "aborted" | "failed",
							reason: data.reason as string | undefined,
							nextSteps: data.nextSteps as string | undefined,
						});
						break;
					case "task_reflection_stopped":
						callbackOwner.callbacks.onTaskReflectionStopped?.({
							...coercePermissionRoutingFields(data),
							requestId: data.requestId as string,
							toolUseId: data.toolUseId as string,
							toolName: data.toolName as string,
							inputJson: data.inputJson as Record<string, unknown> | undefined,
							mutations: data.mutations,
							reason: data.reason as string | undefined,
						});
						break;
					case "question_reflection_started":
						callbackOwner.callbacks.onQuestionReflectionStarted?.({
							...coercePermissionRoutingFields(data),
							requestId: data.requestId as string,
							toolUseId: data.toolUseId as string,
							toolName: data.toolName as string,
							inputJson: data.inputJson as Record<string, unknown> | undefined,
							reason: data.reason as string | undefined,
						});
						break;
					case "question_reflection_resolved":
						callbackOwner.callbacks.onQuestionReflectionResolved?.({
							...coercePermissionRoutingFields(data),
							requestId: data.requestId as string,
							toolUseId: data.toolUseId as string,
							decision: data.decision as "allow" | "deny" | "aborted",
							reason: data.reason as string | undefined,
						});
						break;
					case "question_reflection_disarmed":
						callbackOwner.callbacks.onQuestionReflectionDisarmed?.({
							...coercePermissionRoutingFields(data),
							requestId: data.requestId as string,
							toolUseId: data.toolUseId as string,
						});
						break;
					case "async_question_changed": {
						const question = readAsyncQuestionPush(data);
						if (question?.id) {
							callbackOwner.callbacks.onAsyncQuestionChanged?.({
								change: data.change as
									| "opened"
									| "answered"
									| "dismissed"
									| "withdrawn"
									| "awaited"
									| "await_ended"
									| "resolved"
									| "supplemented",
								question,
							});
						}
						break;
					}
					case "reflection_progress": {
						const progress = coerceReflectionProgressEvent(data);
						if (progress) callbackOwner.callbacks.onReflectionProgress?.(progress);
						break;
					}
					case "status_change":
					case "substatus_change": {
						const patch = coerceNarratorStatusPatch(data);
						if (patch) {
							callbackOwner.callbacks.onStatusChange?.(
								patch.status,
								patch.turnStartedAt ?? undefined,
								patch.substatus,
								patch,
							);
						} else if (data.type === "substatus_change") {
							// Older producers send only the label array. Versioned frames
							// carry the complete committed patch and use the status path.
							callbackOwner.callbacks.onSubstatusChange?.(data.substatus as string[]);
						}
						break;
					}
					case "tool_started":
						callbackOwner.callbacks.onToolStarted?.(
							data.toolUseId as string,
							data.toolName as string,
							data.streamStartedAt as number | undefined,
							data.streamCompletedAt as number | undefined,
							data.input as Record<string, unknown> | undefined,
							data.parentToolUseId as string | undefined,
							subagentToolEventMeta(data),
							readStreamingEditOrigin(data.streamingEditOrigin),
							data.inputDocument as TextDocumentStreamUpdate | undefined,
						);
						break;
					case "tool_use_chunk":
						callbackOwner.callbacks.onToolUseChunk?.(
							data.toolUseId as string,
							data.toolName as string,
							data.inputCharsTotal as number,
							data.parentToolUseId as string | undefined,
							data.extractedFilePath as string | undefined,
							data.contentCharsReceived as number | undefined,
							data.extractedFields as Record<string, string> | undefined,
							data.metadata as Record<string, unknown> | undefined,
							data.streamingField as
								| {
										name: string;
										delta: string;
										startsField?: boolean;
										offset?: number;
										complete?: boolean;
								  }
								| undefined,
							subagentToolEventMeta(data),
							data.inputDocument as TextDocumentStreamUpdate | undefined,
						);
						break;
					case "tool_completed":
						callbackOwner.callbacks.onToolCompleted?.(
							data.toolUseId as string,
							data.status as string,
							data.output,
							data.durationMs as number | undefined,
							data.updatedInput as Record<string, unknown> | undefined,
							data.metadata as Record<string, unknown> | undefined,
							data.parentToolUseId as string | undefined,
							subagentToolEventMeta(data),
						);
						break;
					case "tool_executing":
						callbackOwner.callbacks.onToolExecuting?.(
							data.toolUseId as string,
							data.executionStartedAt as number,
							data.parentToolUseId as string | undefined,
						);
						break;
					case "tool_long_running":
						callbackOwner.callbacks.onToolLongRunning?.(
							data.toolUseId as string,
							data.elapsed as number,
							data.parentToolUseId as string | undefined,
						);
						break;
					case "timeout_updated":
						callbackOwner.callbacks.onTimeoutUpdated?.(
							data.toolUseId as string,
							data.timeoutMs as number,
						);
						break;
					case "tool_output": {
						// A retired child-progress frame is not output from the launch tool.
						if (data.subagentOutputCount !== undefined) break;
						callbackOwner.callbacks.onToolOutput?.(
							data.toolUseId as string,
							data.output as string,
							data.parentToolUseId as string | undefined,
						);
						break;
					}
					case "tool_structured_progress": {
						// Validated rather than cast: a malformed frame must degrade to a
						// barless card, not to a bar reading `NaN%`.
						const progress = readToolProgressPayload(data.progress);
						if (progress) {
							callbackOwner.callbacks.onToolStructuredProgress?.(
								data.toolUseId as string,
								progress,
								data.parentToolUseId as string | undefined,
							);
						}
						break;
					}
					case "await_agent_resolved":
						callbackOwner.callbacks.onAwaitAgentResolved?.(
							data.toolUseId as string,
							data.subagentNarratorId as string,
							data.parentToolUseId as string | undefined,
							data.subagentTitle as string | undefined,
						);
						break;
					case "send_delivery_resolved":
						callbackOwner.callbacks.onSendDeliveryResolved?.(
							data.toolUseId as string,
							data.targets as import("@shared/communication-tool").SendDeliveryReceipt[],
							data.parentToolUseId as string | undefined,
							data.toolCallBinding as { toolCallId: string; attempt: number } | undefined,
							data.targetCount as number | undefined,
						);
						break;
					case "title_updated":
						callbackOwner.callbacks.onTitleUpdated?.(data.title as string);
						break;
					case "buffer_set":
						callbackOwner.callbacks.onBufferSet?.(data.messages as BufferMessageSummary[]);
						break;
					case "buffer_consumed":
						callbackOwner.callbacks.onBufferConsumed?.(
							data.messageId as string,
							data.remaining as BufferMessageSummary[],
						);
						break;
					case "queued_new_narrator_created":
						callbackOwner.callbacks.onQueuedNewNarratorCreated?.(
							data.messageId as string,
							data.newNarratorId as string,
						);
						break;
					case "buffer_cleared":
						callbackOwner.callbacks.onBufferCleared?.(
							data.reason as "cancelled" | "sent" | "narrator_error",
						);
						break;
					case "buffer_preserved":
						callbackOwner.callbacks.onBufferPreserved?.(data.messages as BufferMessageSummary[]);
						break;
					case "permission_mode_changed":
						callbackOwner.callbacks.onPermissionModeChanged?.(data.permissionMode as string);
						break;
					case "plan_mode_changed":
						callbackOwner.callbacks.onPlanModeChanged?.(
							data.planMode as boolean,
							Array.isArray(data.traits) ? (data.traits as string[]) : undefined,
						);
						break;
					case "custom_traits_changed":
						callbackOwner.callbacks.onCustomTraitsChanged?.(
							Array.isArray(data.traits) ? (data.traits as string[]) : undefined,
						);
						break;
					case "draft_changed":
						callbackOwner.callbacks.onDraftChanged?.({
							hasDraft: !!data.hasDraft,
							...(data.hasComposerDocument ? { hasComposerDocument: true } : {}),
							text: typeof data.text === "string" ? data.text : "",
							fileReferences: Array.isArray(data.fileReferences)
								? (data.fileReferences as import("@shared/file-reference").FileReference[])
								: [],
							revision: typeof data.revision === "number" ? data.revision : 0,
							updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : null,
							updatedBy: typeof data.updatedBy === "string" ? data.updatedBy : null,
							sourceId: typeof data.sourceId === "string" ? data.sourceId : null,
							...(data.continues === true ? { continues: true } : {}),
						});
						break;
					case "relaxed_plan_changed":
						callbackOwner.callbacks.onRelaxedPlanChanged?.(data.relaxedPlan as boolean);
						break;
					case "reflection_overrides_changed":
						callbackOwner.callbacks.onReflectionOverridesChanged?.({
							planReflectionAutoApproveOverride: data.planReflectionAutoApproveOverride as
								| "inherit"
								| "on"
								| "off"
								| undefined,
							dangerReflectionOverride: data.dangerReflectionOverride as
								| "inherit"
								| "on"
								| "off"
								| "light"
								| "standard"
								| "strict"
								| undefined,
							questionReflectionOverride: data.questionReflectionOverride as
								| "inherit"
								| "on"
								| "off"
								| undefined,
							compactUsePrimaryModelOverride: data.compactUsePrimaryModelOverride as
								| "inherit"
								| "on"
								| "off"
								| undefined,
						});
						break;
					case "compacting":
						callbackOwner.callbacks.onCompacting?.(
							data.mode === "background" ? "background" : "blocking",
						);
						break;
					case "compact_progress": {
						const progress = coerceCompactProgressEvent(data);
						if (progress) callbackOwner.callbacks.onCompactProgress?.(progress);
						break;
					}
					case "compact_done":
						callbackOwner.callbacks.onCompactDone?.(
							data.contextPercentAfter as number | undefined,
							data.isSegment as boolean | undefined,
							data.mode === "background" ? "background" : "blocking",
							coerceMessageReplacementAliases(data),
						);
						break;
					case "compact_failed":
						callbackOwner.callbacks.onCompactFailed?.(
							typeof data.error === "string" && data.error ? data.error : undefined,
							data.mode === "background" ? "background" : "blocking",
							typeof data.messageId === "string" && data.messageId ? data.messageId : undefined,
						);
						callbackOwner.callbacks.onCompactDone?.(
							data.contextPercentAfter as number | undefined,
							data.isSegment as boolean | undefined,
							data.mode === "background" ? "background" : "blocking",
							coerceMessageReplacementAliases(data),
						);
						break;
					case "segment_compact_hide":
						if (data.hiddenMessageIds) {
							callbackOwner.callbacks.onSegmentCompactHide?.(data.hiddenMessageIds as string[]);
						}
						break;
					case "context_usage":
						if (!data.isSubagent) {
							callbackOwner.callbacks.onContextUsage?.(
								data.percentage as number,
								data.promptTokens as number | undefined,
								data.contextWindow as number | undefined,
								data.isEstimated as boolean | undefined,
								data.compactStart as number | undefined,
								data.snapshot as import("@shared/context-usage").ContextUsageSnapshot | undefined,
							);
						}
						break;
					case "git_status":
						callbackOwner.callbacks.onGitStatus?.({
							linesAdded: isFileChangeCount(data.linesAdded) ? data.linesAdded : undefined,
							linesRemoved: isFileChangeCount(data.linesRemoved) ? data.linesRemoved : undefined,
						});
						break;
					case "workspace_paths_changed": {
						// An empty `changes` with `truncated` set is meaningful (everything is
						// suspect), so the array's emptiness is not a reason to skip the callback.
						const rawChanges = Array.isArray(data.changes) ? data.changes : [];
						const changes = rawChanges.flatMap((entry) => {
							const item = entry as { path?: unknown; kind?: unknown };
							if (typeof item.path !== "string" || !item.path) return [];
							const kind = item.kind === "added" || item.kind === "deleted" ? item.kind : "updated";
							return [{ path: item.path, kind } as const];
						});
						callbackOwner.callbacks.onWorkspacePathsChanged?.({
							changes,
							truncated: data.truncated === true,
						});
						break;
					}
					case "metering":
						if (!data.isSubagent) {
							callbackOwner.callbacks.onMetering?.(
								data.unit as string,
								data.unitPlural as string,
								data.usage as number,
							);
						}
						break;
					case "quota_balance": {
						// A subagent's balance is not this conversation's balance; applying it
						// would overwrite THIS panel's display and its provider cache.
						if (data.isSubagent) break;
						const quotaBalance = data.quotaBalance;
						const detailedQuotaBalance = data.detailedQuotaBalance;
						const detailedText = detailedQuotaBalance == null ? null : String(detailedQuotaBalance);
						callbackOwner.callbacks.onQuotaBalance?.(
							quotaBalance == null ? null : String(quotaBalance),
							detailedText?.trim() ? detailedText : null,
						);
						break;
					}
					case "payment_required":
						// Same isolation: a child running out of balance must not make the
						// parent page open its own recharge dialog.
						if (data.isSubagent) break;
						callbackOwner.callbacks.onPaymentRequired?.({
							...(isNugPaymentContext(data.paymentContext)
								? { paymentContext: data.paymentContext }
								: {}),
							providerId: data.providerId as string | undefined,
							providerPrefix: data.providerPrefix as string | undefined,
							balance: data.balance as number | undefined,
							required: data.required as number | undefined,
							resumeAction: (data.resumeAction as "retry" | "continue") ?? "retry",
						});
						break;
					case "model_unavailable_waiting":
						callbackOwner.callbacks.onModelUnavailableWaiting?.({
							message: data.message as string,
							model: data.model as string,
							providerId: data.providerId as string | undefined,
							providerPrefix: data.providerPrefix as string | undefined,
							nugModelId: data.nugModelId as string | undefined,
							waitKind: data.waitKind as
								| "credentials"
								| "quota"
								| "capacity"
								| "rate_limit"
								| undefined,
							quotaProvider: data.quotaProvider as "kimi" | "opencode" | undefined,
							resumeAt: data.resumeAt as number | undefined,
							quotaBucket: data.quotaBucket as string | undefined,
						});
						break;
					case "model_unavailable_recovered":
						callbackOwner.callbacks.onModelUnavailableRecovered?.({
							model: data.model as string,
							nugModelId: data.nugModelId as string | undefined,
							waitKind: data.waitKind as
								| "credentials"
								| "quota"
								| "capacity"
								| "rate_limit"
								| undefined,
							quotaProvider: data.quotaProvider as "kimi" | "opencode" | undefined,
						});
						break;
					case "queue_status":
						callbackOwner.callbacks.onQueueStatus?.(
							data.position as number | undefined,
							data.queueDepth as number | undefined,
							data.queueMessage as string | undefined,
						);
						break;
					case "web_search":
						callbackOwner.callbacks.onWebSearch?.(
							data.id as string,
							data.status as "in_progress" | "searching" | "completed",
							data.query as string | undefined,
							data.queries as string[] | undefined,
							data.outputIndex as number | undefined,
							data.parentToolUseId as string | undefined,
						);
						break;
					case "image_generation":
						callbackOwner.callbacks.onImageGeneration?.(
							data.id as string,
							data.status as string,
							data.revisedPrompt as string | undefined,
							data.outputIndex as number | undefined,
							data.partialImageIndex as number | undefined,
							data.partialSavedPath as string | undefined,
							data.savedPath as string | undefined,
							data.width as number | undefined,
							data.height as number | undefined,
							data.parentToolUseId as string | undefined,
							data.error as string | undefined,
							data.errorCode as string | undefined,
						);
						break;
					case "narrator_error":
						callbackOwner.callbacks.onNarratorError?.(
							eventDiagnosticMessage(data),
							data.errorCode as string | undefined,
							data.diagnostics &&
								typeof data.diagnostics === "object" &&
								!Array.isArray(data.diagnostics)
								? (data.diagnostics as Record<string, unknown>)
								: undefined,
						);
						break;
					case "warning":
						callbackOwner.callbacks.onNarratorWarning?.({
							message: data.message as string,
							warningCode:
								data.warningCode === "native_media_fallback" ? data.warningCode : undefined,
							retryCount: data.retryCount as number | undefined,
							maxRetries: data.maxRetries as number | undefined,
							delayMs: data.delayMs as number | undefined,
							diagnostics:
								data.diagnostics &&
								typeof data.diagnostics === "object" &&
								!Array.isArray(data.diagnostics)
									? (data.diagnostics as Record<string, unknown>)
									: undefined,
						});
						break;
					case "leaked_tool_call_notice":
						callbackOwner.callbacks.onLeakedToolCall?.({
							phase: data.phase as "stream_captured" | "recovered" | "unrecovered",
							apiRequestId: data.apiRequestId as string,
							recordingRequestId:
								typeof data.recordingRequestId === "string" ? data.recordingRequestId : undefined,
							toolUseIds: data.toolUseIds as string[] | undefined,
							toolNames: data.toolNames as string[] | undefined,
							snippet: data.snippet as string | undefined,
						});
						break;
					case "model_changed":
						if (data.model) {
							callbackOwner.callbacks.onModelChanged?.(data.model as string);
						}
						break;
					case "model_settings_changed":
						// Only the inheritance decision is cached; the concrete model stays out
						// of narrator.model for the reason below.
						if (isSubagentModelInheritance(data.modelInheritance)) {
							callbackOwner.callbacks.onModelInheritanceChanged?.(data.modelInheritance);
						}
						break;
					case "model_switched":
					case "model_settings_applied":
						// Runtime/applied model events describe the concrete model being used for the
						// current request. Do not write them into the narrator query cache, because
						// narrator.model may intentionally remain __default__ or an aggregation ref.
						break;
					case "catch_up": {
						if (windowHistory || callbackOwner.awaitingReload) break;
						const topLevel = Array.isArray(data.topLevel) ? data.topLevel : [];
						const orphanChildren = Array.isArray(data.orphanChildren) ? data.orphanChildren : [];
						const subagentActivities = normalizeSubagentActivityCatchUp(data.subagentActivities);
						if (!ownsHistory()) {
							callbackOwner.callbacks.onCatchUp?.(orphanChildren, topLevel, subagentActivities);
							break;
						}
						const { cursor, messageVersion } = data;
						if (
							!validMessageVersion(messageVersion) ||
							!validCatchUpCursor(cursor, topLevel) ||
							!Array.isArray(data.topLevel) ||
							!Array.isArray(data.orphanChildren) ||
							!Array.isArray(data.subagentActivities) ||
							subagentActivities.length !== data.subagentActivities.length ||
							(!topLevel.length && !orphanChildren.length && !subagentActivities.length)
						) {
							requestFullReload();
							break;
						}
						if (messageVersion < acceptedVersion) break;
						let result: ReturnType<NonNullable<NarratorWSCallbacks["onCatchUp"]>>;
						try {
							result = callbackOwner.callbacks.onCatchUp?.(
								orphanChildren,
								topLevel,
								subagentActivities,
							);
						} catch (error) {
							console.warn("Failed to apply narrator catch-up; requesting reload", error);
						}
						if (result === "reload" || result === undefined) {
							requestFullReload();
							break;
						}
						acceptedVersion = messageVersion;
						const coordinate = {
							cursor,
							messageVersion,
							realtimeEpoch: narratorWSManager.getRealtimeEpoch(subscribedId),
						};
						if (result || narratorWSManager.isMessageReconcilePending(subscribedId)) {
							// Structural catch-up coordinates form one transaction with the chunk
							// manifest. Keep every sync token staged until that authoritative manifest
							// succeeds, otherwise a retry could skip the very messages being reconciled.
							narratorWSManager.stageCatchUpState(subscribedId, coordinate);
						} else {
							// Publish cursor + version as one coordinate; separate updates could
							// expose a version from one snapshot with a cursor from another.
							narratorWSManager.updateCatchUpCoordinate(subscribedId, coordinate);
						}
						break;
					}
					case "full_reload":
						// The manager routes window recovery through the current subscription barrier.
						if (!windowHistory) requestFullReload();
						break;
					case "subscribe_denied":
						// Stop waiting: no snapshot or catch-up is coming for this narrator.
						narratorWSManager.clearCatchUpState(subscribedId);
						callbackOwner.callbacks.onSubscribeDenied?.();
						break;
					case "narrator_access_changed":
						callbackOwner.callbacks.onAccessChanged?.(
							typeof data.reason === "string" ? data.reason : "unknown",
						);
						break;
					case "sync_ok":
						if (windowHistory || callbackOwner.awaitingReload) break;
						if (ownsHistory()) {
							if (!validMessageVersion(data.version)) {
								requestFullReload();
								break;
							}
							if (data.version < acceptedVersion) break;
							acceptedVersion = data.version;
							narratorWSManager.updateMessageVersion(subscribedId, data.version, {
								requestId:
									typeof data.subscriptionRequestId === "string"
										? data.subscriptionRequestId
										: undefined,
							});
						}
						callbackOwner.callbacks.onSyncOk?.();
						break;
					case "messages_deleted":
						if (data.deletedMessageIds) {
							callbackOwner.callbacks.onMessagesDeleted?.(
								data.deletedMessageIds as string[],
								coerceMessageReplacementAliases(data),
							);
						}
						break;
					case "message_updated":
						if (data.message) {
							callbackOwner.callbacks.onMessageUpdated?.(
								data.message as TreeMessage,
								coerceMessageReplacementAliases(data),
							);
						}
						break;
					case "background_task_started":
						callbackOwner.callbacks.onBackgroundTaskStarted?.(
							data.taskNarratorId as string,
							data.toolUseId as string,
							data.subagentType as string,
						);
						break;
					case "subagent_started":
						callbackOwner.callbacks.onSubagentStarted?.(
							data.toolUseId as string,
							data.model as string | undefined,
							data.subagentNarratorId as string | undefined,
							data.reasoningEffort as string | undefined,
							isSubagentModelInheritance(data.modelInheritance) ? data.modelInheritance : undefined,
						);
						break;
					case "subagent_status_changed":
						callbackOwner.callbacks.onSubagentStatusChanged?.(
							data.subagentNarratorId as string,
							data.status as string,
							data.substatus as string[] | undefined,
						);
						break;
					case "subagent_nested_changed": {
						const nested = normalizeSubagentNestedSummary(data.nested);
						if (nested && typeof data.subagentNarratorId === "string")
							callbackOwner.callbacks.onSubagentNestedChanged?.({
								subagentNarratorId: data.subagentNarratorId,
								toolUseId: nonEmptyString(data.toolUseId) ?? undefined,
								nested,
							});
						break;
					}
					case "subagent_warning":
						callbackOwner.callbacks.onSubagentWarning?.(data.subagentNarratorId as string, {
							message: data.message as string,
							warningCode:
								data.warningCode === "native_media_fallback" ? data.warningCode : undefined,
							retryCount: data.retryCount as number | undefined,
							maxRetries: data.maxRetries as number | undefined,
							delayMs: data.delayMs as number | undefined,
						});
						break;
					case "subagent_model_unavailable_waiting":
						callbackOwner.callbacks.onSubagentModelUnavailableWaiting?.(
							data.subagentNarratorId as string,
							{
								message: data.message as string,
								model: data.model as string,
								nugModelId: data.nugModelId as string | undefined,
								waitKind: data.waitKind as
									| "credentials"
									| "quota"
									| "capacity"
									| "rate_limit"
									| undefined,
								quotaProvider: data.quotaProvider as "kimi" | "opencode" | undefined,
								quotaBucket: data.quotaBucket as string | undefined,
								resumeAt: data.resumeAt as number | undefined,
							},
						);
						break;
					case "subagent_model_unavailable_recovered":
						callbackOwner.callbacks.onSubagentModelUnavailableRecovered?.(
							data.subagentNarratorId as string,
							{
								model: data.model as string,
								nugModelId: data.nugModelId as string | undefined,
								waitKind: data.waitKind as
									| "credentials"
									| "quota"
									| "capacity"
									| "rate_limit"
									| undefined,
								quotaProvider: data.quotaProvider as "kimi" | "opencode" | undefined,
							},
						);
						break;
					case "background_task_completed":
						callbackOwner.callbacks.onBackgroundTaskCompleted?.(
							data.taskNarratorId as string,
							data.toolUseId as string,
							data.resultPreview as string,
						);
						break;
					case "background_task_failed":
						callbackOwner.callbacks.onBackgroundTaskFailed?.(
							data.taskNarratorId as string,
							data.toolUseId as string,
							eventDiagnosticMessage(data),
						);
						break;
					case "background_task_cancelled":
						callbackOwner.callbacks.onBackgroundTaskCancelled?.(
							data.taskNarratorId as string,
							data.toolUseId as string,
						);
						break;
					case "background_task_status_changed":
						callbackOwner.callbacks.onBackgroundTaskStatusChanged?.(
							data.taskId as string,
							data.status as string,
							data.narratorId as string,
						);
						break;
					case "background_task_output":
						callbackOwner.callbacks.onBackgroundTaskOutput?.(
							data.taskId as string,
							data.narratorId as string,
						);
						break;
					case "background_task_list_delta":
						callbackOwner.callbacks.onBackgroundTaskListDelta?.(
							{
								listEpoch: data.listEpoch as string,
								version: data.version as number,
								activeCount: data.activeCount as number,
								activeWorkCount: data.activeWorkCount as number | undefined,
								activeServiceCount: data.activeServiceCount as number | undefined,
								upsert: data.upsert as BackgroundTaskListDelta["upsert"],
								removeIds: data.removeIds as string[] | undefined,
								invalidate: data.invalidate as boolean | undefined,
							},
							data.narratorId as string,
						);
						break;
					case "presence_update":
						callbackOwner.callbacks.onPresenceUpdate?.(
							(data.viewers ?? []) as Array<{
								userId: string;
								username: string;
								avatarColor: string | null;
								avatarImageId: string | null;
							}>,
						);
						break;
					case "streaming_snapshot":
						// An oversized snapshot can acknowledge a subscription but cannot
						// clear or replace any of the live accumulators.
						if (data.incomplete === true) break;
						callbackOwner.callbacks.onStreamingSnapshot?.({
							model: nonEmptyString(data.model) ?? undefined,
							provider: nonEmptyString(data.provider) ?? undefined,
							streamingBlocks: (data.streamingBlocks ?? []) as Array<
								| {
										type: "reasoning";
										id?: string;
										revision?: number;
										textOffset?: number;
										outputIndex?: number;
										text: string;
								  }
								| {
										type: "web_search";
										id: string;
										status: string;
										query?: string;
										queries?: string[];
										outputIndex?: number;
								  }
								| {
										type: "image_generation";
										id: string;
										status: string;
										error?: string;
										errorCode?: string;
										revisedPrompt?: string;
										result?: string;
										partialImageIndex?: number;
										partialSavedPath?: string;
										savedPath?: string;
										width?: number;
										height?: number;
										outputIndex?: number;
								  }
								| {
										type: "text";
										id?: string;
										revision?: number;
										textOffset?: number;
										text: string;
										outputIndex?: number;
								  }
							>,
							toolChunks: (data.toolChunks ?? []) as Array<{
								toolUseId: string;
								toolName: string;
								inputCharsTotal: number;
								parentToolUseId?: string;
								extractedFilePath?: string;
								inputDocument?: TextDocumentStreamUpdate;
								contentCharsReceived?: number;
								extractedFields?: Record<string, string>;
								metadata?: Record<string, unknown>;
								streamingEditOrigin?: StreamingEditOrigin;
								/** The INPUT finished parsing — NOT "executing" (see `executing`). */
								started?: boolean;
								/** Permission granted and execution under way. */
								executing?: boolean;
								input?: unknown;
								streamStartedAt?: number;
								streamCompletedAt?: number;
								streamingOutput?: string;
								structuredProgress?: ToolProgressPayload;
								toolCallId?: string | null;
								createdAt?: string | number | null;
								timing?: SubagentToolCallTiming | null;
								subagentNarratorId?: string | null;
								model?: string | null;
							}>,
						});
						break;
					case "browser_session_count":
						callbackOwner.callbacks.onBrowserSessionCount?.(
							(data.activeBrowserSessions as number) ?? 0,
						);
						break;
					case "drawio_session_count":
						callbackOwner.callbacks.onDrawioSessionCount?.((data.count as number) ?? 0);
						break;
					case "browser_session_visual_change":
						callbackOwner.callbacks.onBrowserSessionVisualChange?.(data.sessionId as string);
						break;
					case "streaming_reset":
						callbackOwner.callbacks.onStreamingReset?.(data.parentToolUseId as string | undefined);
						break;
					case "tool_use_discarded":
						callbackOwner.callbacks.onToolUseDiscarded?.(
							(data.toolUseIds ?? []) as string[],
							data.parentToolUseId as string | undefined,
							nonEmptyString(data.subagentNarratorId) ?? undefined,
						);
						break;
				}
			},
		);

		// Connection state tracking
		const unsubConnection = narratorWSManager.onConnectionChange((conn) => {
			setConnected(conn);
			setDisconnected(narratorWSManager.disconnected);
		});

		return () => {
			unsubConnection();
			narratorWSManager.removeListener(listenerHandle);
			narratorWSManager.leavePresence(subscribedId, subHandle._id);
			narratorWSManager.unsubscribe(subHandle);
		};
	}, [narratorId, options?.excludeTypes, subscriptionKind, callbackOwner, windowHistory]);

	const sendPermissionDecision = useCallback(
		(
			requestId: string,
			decision: "allow" | "deny",
			message?: string,
			answers?: Record<string, string>,
			feedbackText?: string,
			compactAfter?: boolean,
			updatedPlan?: string,
		): boolean => {
			return narratorWSManager.send({
				type: "permission_decision",
				requestId,
				decision,
				message,
				answers,
				feedbackText,
				compactAfter,
				updatedPlan,
			});
		},
		[],
	);

	const sendBufferMessage = useCallback((targetNarratorId: string, text: string): boolean => {
		return narratorWSManager.send({
			type: "buffer_message",
			narratorId: targetNarratorId,
			text,
		});
	}, []);

	const cancelBuffer = useCallback((targetNarratorId: string): boolean => {
		return narratorWSManager.send({
			type: "cancel_buffer",
			narratorId: targetNarratorId,
		});
	}, []);

	// Bound to the panels' reconnect buttons: the user asked, so try even when the
	// browser claims to be offline.
	const reconnect = useCallback(() => {
		narratorWSManager.reconnect({ manual: true });
	}, []);

	return useMemo(
		() => ({
			connected,
			disconnected,
			sendPermissionDecision,
			sendBufferMessage,
			cancelBuffer,
			reconnect,
		}),
		[connected, disconnected, sendPermissionDecision, sendBufferMessage, cancelBuffer, reconnect],
	);
}

/**
 * Subscribe to status/title changes for a list of narrator IDs (used on session list pages).
 * Calls `onUpdate` with the specific narrator ID and event data for targeted cache updates.
 */
export interface NarratorListWSEvent {
	type:
		| "status"
		| "title"
		| "permissionMode"
		| "presence"
		| "terminalCount"
		| "backgroundTaskCount"
		| "draft"
		/**
		 * An agent started or stopped BLOCKING on an async question (`Await`).
		 *
		 * Carried on the list stream, not just the panel's, because the notification that
		 * matters here fires while the user is looking at something else — the whole
		 * reason they need telling. It is deliberately not folded into `status`: the
		 * narrator's status does not change (see `awaitAsyncQuestion`), and writing
		 * `waiting` here would make every consumer of that field believe a pending
		 * permission exists.
		 */
		| "awaitedQuestion";
	status?: string;
	substatus?: string[];
	/** Authoritative state reconciliation, not a new completion notification intent. */
	stateOnly?: boolean;
	/** A late completion intent; never apply it to cached state or the favicon. */
	notificationOnly?: boolean;
	/** Execution generation for the current/last turn — used to dedup notifications per turn. */
	turnStartedAt?: string;
	/**
	 * `status` only, done-transition (idle + unread): non-service background work
	 * is still running. The narrator still renders unread and the favicon still
	 * alerts, but the sound/PWA notification is suppressed — the wake-up turn
	 * after the last background task completes notifies normally.
	 */
	backgroundWorkActive?: boolean;
	title?: string;
	permissionMode?: string;
	viewers?: Array<{
		userId: string;
		username: string;
		avatarColor: string | null;
		avatarImageId: string | null;
	}>;
	activeTerminalCount?: number;
	activeBackgroundTaskCount?: number;
	activeBackgroundWorkCount?: number;
	activeBackgroundServiceCount?: number;
	hasDraft?: boolean;
	/** `awaitedQuestion` only: true when an agent just started blocking on a question. */
	awaited?: boolean;
	/** `awaitedQuestion` only: dedup key, so a resubscribe replay does not re-alert. */
	questionId?: string;
}

export function useNarratorsListWS(
	narratorIds: string[],
	onUpdate: (narratorId: string, event: NarratorListWSEvent) => void,
	onGlobalEvent?: (event: { type: string; [key: string]: unknown }) => void,
) {
	const applyQuestionChange = useAsyncQuestionListChange();
	const onUpdateRef = useRef(onUpdate);
	onUpdateRef.current = onUpdate;
	const onGlobalEventRef = useRef(onGlobalEvent);
	onGlobalEventRef.current = onGlobalEvent;
	const [connected, setConnected] = useState(narratorWSManager.connected);
	const [disconnected, setDisconnected] = useState(narratorWSManager.disconnected);

	const idsKey = useMemo(() => narratorIds.join(","), [narratorIds]);

	// Subscription handle ref — persists across ID changes
	const subHandleRef = useRef<SubscriptionHandle | null>(null);
	const listenerHandleRef = useRef<ListenerHandle | null>(null);
	const globalListenerHandleRef = useRef<ListenerHandle | null>(null);

	// biome-ignore lint/correctness/useExhaustiveDependencies: idsKey is a stable memoized serialization of narratorIds
	useEffect(() => {
		if (!narratorIds.length) {
			// No narrators to watch — release any stale subscription/listener from a previous run.
			if (listenerHandleRef.current) {
				narratorWSManager.removeListener(listenerHandleRef.current);
				listenerHandleRef.current = null;
			}
			if (subHandleRef.current) {
				narratorWSManager.unsubscribe(subHandleRef.current);
				subHandleRef.current = null;
			}
			return;
		}

		// First mount or IDs changed — manage subscription
		if (!subHandleRef.current) {
			subHandleRef.current = narratorWSManager.subscribe(narratorIds, { kind: "list" });
		} else {
			narratorWSManager.updateSubscription(subHandleRef.current, narratorIds);
		}

		// Re-register listener with the current narrator IDs for precise filtering
		if (listenerHandleRef.current) {
			narratorWSManager.removeListener(listenerHandleRef.current);
		}
		listenerHandleRef.current = narratorWSManager.addListener(
			{
				narratorIds,
				types: [
					"status_change",
					"substatus_change",
					"title_updated",
					"permission_mode_changed",
					"presence_update",
					"async_question_changed",
				],
			},
			(data) => {
				const nId = data.narratorId as string | undefined;
				if (
					data.type === "status_change" ||
					(data.type === "substatus_change" && typeof data.status === "string")
				) {
					if (nId)
						onUpdateRef.current(nId, {
							type: "status",
							status: data.status as string,
							substatus: data.substatus as string[] | undefined,
							...(data.type === "substatus_change" ? { stateOnly: true } : {}),
							turnStartedAt:
								typeof data.turnStartedAt === "string" ? data.turnStartedAt : undefined,
							...(data.backgroundWorkActive === true ? { backgroundWorkActive: true } : {}),
						});
				} else if (data.type === "substatus_change") {
					if (nId)
						onUpdateRef.current(nId, {
							type: "status",
							substatus: data.substatus as string[],
						});
				} else if (data.type === "title_updated") {
					if (nId) onUpdateRef.current(nId, { type: "title", title: data.title as string });
				} else if (data.type === "permission_mode_changed") {
					if (nId)
						onUpdateRef.current(nId, {
							type: "permissionMode",
							permissionMode: data.permissionMode as string,
						});
				} else if (data.type === "presence_update") {
					if (nId)
						onUpdateRef.current(nId, {
							type: "presence",
							viewers: data.viewers as NarratorListWSEvent["viewers"],
						});
				} else if (data.type === "async_question_changed") {
					const event = applyQuestionChange(data);
					if (nId && event) onUpdateRef.current(nId, event);
				}
			},
		);

		// We don't return cleanup here — that's handled by the mount-only effect below
	}, [idsKey, applyQuestionChange]);

	// Mount-only: global event listener + connection tracking, cleanup on unmount
	useEffect(() => {
		// Separate listener for global events (not narrator-scoped).
		globalListenerHandleRef.current = narratorWSManager.addListener(
			{ typePrefixes: ["user:", "merge:"] },
			(data) => {
				onGlobalEventRef.current?.(data as { type: string; [key: string]: unknown });
			},
		);

		const unsubConnection = narratorWSManager.onConnectionChange((conn) => {
			setConnected(conn);
			setDisconnected(narratorWSManager.disconnected);
		});

		return () => {
			unsubConnection();
			if (listenerHandleRef.current) {
				narratorWSManager.removeListener(listenerHandleRef.current);
				listenerHandleRef.current = null;
			}
			if (globalListenerHandleRef.current) {
				narratorWSManager.removeListener(globalListenerHandleRef.current);
				globalListenerHandleRef.current = null;
			}
			if (subHandleRef.current) {
				narratorWSManager.unsubscribe(subHandleRef.current);
				subHandleRef.current = null;
			}
		};
	}, []);

	// Bound to the panels' reconnect buttons: the user asked, so try even when the
	// browser claims to be offline.
	const reconnect = useCallback(() => {
		narratorWSManager.reconnect({ manual: true });
	}, []);

	return useMemo(
		() => ({ connected, disconnected, reconnect }),
		[connected, disconnected, reconnect],
	);
}
