import {
	type CompactMessageDetail,
	normalizeCompactAttempts,
	parseCompactMessageBlock,
} from "@shared/compact-message";
import { isFileHistoryEnabledForDevice } from "@shared/file-change-protocol";
import { type FileReferenceDisplay, fileReferenceDisplay } from "@shared/file-reference";
import { CANVAS_TOOL_NAMES, isCanvasToolName } from "@shared/gen-ui-tool-policy";
import {
	ACTIVITY_VISIBLE_SUFFIX,
	type HistoryFallback,
	OLDER_HISTORY_MAX_REFS,
	type OlderHistoryTarget,
} from "@shared/history-display";
import { FOLLOW_PARENT_MODEL, type SubagentModelInheritance } from "@shared/model-inheritance";
import { formatModelSelection } from "@shared/model-selection";
import type { CatchUpChildAnchor, CatchUpCursor } from "@shared/narrator-catch-up";
import { MAX_CATCH_UP_CHILD_ANCHORS } from "@shared/narrator-catch-up";
import {
	contextBlockViews,
	injectionBlockViews,
	modelTextFromContentBlocks,
} from "@shared/native-injection";
import { projectToolIO, TOOL_IO_BUDGETS } from "@shared/pretext-layout/tool-io-projection";
import {
	isDanglingReasoningOnlyAssistantMessage,
	isMetadataOnlyEmptyReasoningAssistantMessage,
} from "@shared/reasoning-content";
import { isClearedToolOutput } from "@shared/storage-retention";
import type { SubagentNestedSummary } from "@shared/subagent-nested";
import type { SubagentToolInputSummary } from "@shared/subagent-tool-summary";
import {
	and,
	type AnyColumn,
	asc,
	desc,
	eq,
	exists,
	getTableColumns,
	gt,
	gte,
	inArray,
	isNotNull,
	isNull,
	lt,
	ne,
	notInArray,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import * as modelHistoryDatabase from "../db";
import { db } from "../db";
import {
	apiRequests,
	knowledgeInjectionEvents,
	narratorMessageRefs,
	narratorMessages,
	narratorPatches,
	narratorQuestions,
	narrators,
	narratorToolCalls,
	narratorToolContinuations,
} from "../db/schema";
import { readQuery } from "../db/worker-read";
import { forgetCachedPrefixAnchor } from "../lib/agent/cached-prefix-fork";
import { OUTLINE_EDIT_TOOL } from "../lib/agent/tools/outline-names";
import {
	measureMessageCharacters,
	measureSummaryCharacters,
	queueContextCharacterRefresh,
} from "../lib/context-characters";
import {
	COMPACT_SUMMARY_BUDGET_EXCEEDED,
	type CompactSummaryReadResult,
	storedCompactDetail,
	storedSegmentCompactDetail,
} from "../lib/db-worker/compact-summary-query";
import { DISPLAY_PAGE_LIMITS } from "../lib/db-worker/display-page-protocol";
import { MAX_HISTORY_TOOLS, smallerHistoryWindow } from "../lib/db-worker/display-window";
import { runReadTask, WorkersUnavailableError } from "../lib/db-worker/pool";
import {
	projectActivityRow,
	SUBAGENT_ACTIVITY_LIMIT,
	SUBAGENT_ACTIVITY_SUMMARY_SQL,
	type SubagentActivityRows,
} from "../lib/db-worker/subagent-activity-query";
import {
	selectVisibleToolDetail,
	TOOL_DETAIL_CANDIDATE_LIMIT,
	TOOL_DETAIL_PAYLOAD_BYTE_LIMIT,
	type ToolDetailReference,
} from "../lib/db-worker/tool-detail-selection";
import { AppError, NotFoundError, ValidationError } from "../lib/errors";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import { isSubagentVariant } from "../lib/narrator-utils";
import {
	isTopLevelMessage,
	type OwnTurnPlacement,
	ownTurnPlacementOf,
	ownTurnSql,
	RUNTIME_SOURCE_COLUMNS,
} from "../lib/runtime-source";
import { resolveDefaultReasoningEffort, resolveProvider } from "../lib/settings";
import { configuredModelSelection } from "../lib/settings/provider";
import { toolCallWithExecutionTargets } from "../lib/tool-execution-target-projection";
import { MAX_BATCH_DELETE_BLOCKS } from "../lib/validators/narrators";
import { broadcastToNarrator } from "../websocket/narrator-ws";
import type { ModelSourceRow } from "./agent-runtime/model-history-query";
import {
	type LoadModelHistoryOptions,
	loadModelHistorySource,
} from "./agent-runtime/model-history-source";
import {
	attachAwaitAgentNarratorIds,
	AWAIT_AGENT_RESOLVED_FIELD,
	type AwaitAgentResolution,
	resolveAwaitAgentIdsForToolCalls,
} from "./await-agent-resolution";
import { liveCompactProgress } from "./compact-live-state";
import { resolveNarratorMessageOnlyRevert } from "./file-history-policy";
import { notifyHumanAttentionChanged } from "./human-attention-events";
import { blockReadsEnabled } from "./narrator-block-scans";
import {
	assistantFlatText,
	CLEARED_TOOL_OUTPUT_SQL,
	newEnvelopeColumns,
	STEP_TEXT_OWED_SQL,
	withRetiredBlocks,
} from "./narrator-block-sync";
import {
	materializeTargets,
	MAX_BLOCK_DELETE_ELEMENTS,
	resolveBlockTargets,
	targetElements,
} from "./narrator-block-targets";
import {
	bodyColumns,
	contentJsonSql,
	envelopeStoredBytesSql,
	fillBodies,
	fillBody,
	hasStoredElementSql,
	storedBodyBytesSql,
} from "./narrator-body-reads";
import { insertEnvelope, readEnvelope, writeEnvelopeBody } from "./narrator-body-writes";
import { writeNarratorContextBlobsSync } from "./narrator-context-blobs";
import {
	createPostgresNarratorDisplayPagePort,
	readDisplayFixtureMessages,
	readNarratorDisplayMessages,
} from "./narrator-display-page-reader";
import {
	cowEnvelopeTx,
	deleteErrorCardSync,
	deleteRecipientMessageRefs,
	updateRecipientMessageRef,
} from "./narrator-persistence";
import { attachPrefixHistorySource } from "./narrator-prefix-state";
import {
	type QuestionHistoryResult,
	reconcileQuestionHistoryInTransaction,
} from "./narrator-question-history";
import {
	assertNoLazyChildrenForHistoryRewriteTx,
	ensureRefsCoverMessage,
	ensureRefsCoverSeq,
	hasUnmaterializedRefsBelow,
	prepareLazyChildrenForHistoryRewrite,
	resolveLazyLineage,
} from "./narrator-refs-backfill";
import { bumpMessageVersionSync, messageVersionOf } from "./narrator-runtime-counters";
import {
	authorizeRevertHistory,
	revertNarratorScopedForMessages,
	revertNarratorScopedForToolUses,
	type ScopedRevertOptions,
} from "./narrator-scoped-revert";
import { withNarratorWorkAdmission } from "./narrator-session-state";
import {
	committedNarratorStatusPatch,
	narratorStatusPatchColumns,
	versionNarratorStatusCommit,
} from "./narrator-status-version";
import {
	type NarratorSurfaceReadBudget,
	narratorSurfaceReadOptions,
} from "./narrator-surface-reads";
import { toolDetailSelectionRequired, validateToolDetailReference } from "./narrator-tool-detail";
import { assertDisplayReadActive, getPretextWindowManifest } from "./narrator-window";
import { shouldHidePendingPermission } from "./pending-permission-visibility";
import { attachSendTargetDetails } from "./send-delivery-resolution";
import {
	assertSnapshotRevertComplete,
	DEFAULT_REVERT_SCOPE,
	type RevertResult,
	type RevertScope,
	type RevertWarning,
	snapshotHistoryFailure,
	unavailableSnapshotRevert,
} from "./snapshot-revert";
// Pure in-memory state module (no imports of its own), so importing it here
// cannot widen this file's already-delicate import cycle with narrator-service.
import {
	getCurrentSubagentFileChangeOptions,
	getFileChangesBySubagent,
	type SubagentFileChanges,
} from "./subagent-file-changes";
import { getRecentSubagentModelInheritance } from "./subagent-model";
import { loadNestedSubagentSummaries } from "./subagent-nested";
import {
	copyToolOutputsSync,
	messageToolCallsQueryOptions,
	toolCallRowColumns,
	toolOutputJson,
	toolOutputSideBytes,
} from "./tool-call-output";
import { toolEditPreviewColumns } from "./tool-edit-preview";

// ── Internal helpers ───────────────────────────────────────────────────────

async function notifyQuestionHistoryAfterCommit(
	narratorId: string,
	history?: QuestionHistoryResult,
): Promise<void> {
	if (history?.canvasRequestsChanged) notifyHumanAttentionChanged();
	const questionIds = history?.affectedQuestionIds;
	if (!questionIds?.length) return;
	try {
		const { notifyQuestionHistoryChanged } = await import("./narrator-question-service");
		await notifyQuestionHistoryChanged(narratorId, questionIds);
	} catch (error) {
		logger.warn("Committed question history notification deferred", {
			narratorId,
			error: String(error),
		});
		broadcastToNarrator(narratorId, { type: "full_reload", narratorId });
	}
}

/** A scope is a choice, never permission to fall back to a broader writer. */
async function revertForDeletedMessages(
	narratorId: string,
	messageIds: string[],
	scope: RevertScope | undefined,
	options?: ScopedRevertOptions,
): Promise<RevertResult> {
	if ((scope ?? DEFAULT_REVERT_SCOPE) === "workspace") {
		return unavailableSnapshotRevert(
			"Workspace-wide restore requires a verified per-file plan; original history was retained.",
		);
	}
	return (
		(await revertNarratorScopedForMessages(narratorId, messageIds, options)) ??
		unavailableSnapshotRevert("Selected message history is unavailable.")
	);
}

async function revertForDeletedBlock(
	narratorId: string,
	removedBlock: { type: string; id?: string },
	messageId: string,
	opts?: BlockDeleteOptions,
): Promise<RevertResult | null> {
	if (opts?.skipRevert || removedBlock.type !== "tool_use") return null;
	if (!removedBlock.id) {
		return unavailableSnapshotRevert("The selected tool block has no stable tool-use identity.");
	}
	return revertForDeletedBlocks(
		narratorId,
		[{ messageId, toolUseId: removedBlock.id }],
		opts?.scope,
		opts,
	);
}

async function revertForDeletedBlocks(
	narratorId: string,
	toolUses: Array<{ messageId: string; toolUseId: string }>,
	scope: RevertScope | undefined,
	options?: ScopedRevertOptions,
): Promise<RevertResult> {
	// A message-wide workspace restore cannot express an arbitrary block selection.
	// Replay is not a safe substitute, even when workspace scope was requested.
	if ((scope ?? DEFAULT_REVERT_SCOPE) === "workspace") {
		return unavailableSnapshotRevert(
			"Workspace rollback is unavailable for block selections; no files or history were changed.",
		);
	}
	return (
		(await revertNarratorScopedForToolUses(narratorId, toolUses, options)) ??
		unavailableSnapshotRevert("Selected tool history is unavailable.")
	);
}

type MessageTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function minimumHistorySeqTx(
	tx: Pick<MessageTx, "select">,
	narratorId: string,
	messageIds: string[],
): number | null {
	return (
		tx
			.select({ seq: narratorMessageRefs.seq })
			.from(narratorMessageRefs)
			.where(
				and(
					eq(narratorMessageRefs.narratorId, narratorId),
					inArray(narratorMessageRefs.messageId, messageIds),
				),
			)
			.orderBy(narratorMessageRefs.seq)
			.limit(1)
			.get()?.seq ?? null
	);
}

/** Shared admissions are not mutexes: a fork can appear during any preparation yield. */
async function withPreparedLazyHistoryRewrite<T>(
	narratorId: string,
	minimum: (tx: Pick<MessageTx, "select">) => number | null,
	mutate: (tx: MessageTx) => T,
	signal?: AbortSignal,
): Promise<T> {
	const deadlineAt = Date.now() + 10_000;
	for (let attempt = 0; attempt < 3; attempt++) {
		signal?.throwIfAborted();
		try {
			const minSeq = minimum(db);
			if (minSeq !== null)
				await prepareLazyChildrenForHistoryRewrite(narratorId, minSeq, { signal, deadlineAt });
			return db.transaction((tx) => {
				signal?.throwIfAborted();
				const currentMin = minimum(tx);
				if (currentMin !== null)
					assertNoLazyChildrenForHistoryRewriteTx(tx, narratorId, currentMin);
				return mutate(tx);
			});
		} catch (error) {
			if (
				!(error instanceof AppError) ||
				error.code !== "HISTORY_LAZY_DEPENDENCY_CHANGED" ||
				attempt === 2
			)
				throw error;
		}
	}
	throw new AppError(
		"Derived history readers keep changing; retry the selection",
		409,
		"HISTORY_DELETE_STALE",
	);
}

type DeletableBlock = { type: string; id?: string; text?: string };
type BlockSelection = { messageId: string; blockIndex: number };
type BlockDeleteOptions = ScopedRevertOptions & {
	skipRevert?: boolean;
	/**
	 * Range deletion only: rows inside the range that stay (Retry keeps host-written rows that
	 * are nobody's turn, `narrator-session.ts:retryKeptHostRowIds`). Bounded by the caller.
	 */
	keepMessageIds?: readonly string[];
	skipNarratorUpdate?: boolean;
	preserveConversationId?: boolean;
	scope?: RevertScope;
};
type BlockDeletionPlan = {
	message: typeof narratorMessages.$inferSelect;
	ref: typeof narratorMessageRefs.$inferSelect;
	indices: number[];
	remaining: DeletableBlock[];
	removed: DeletableBlock[];
	isShared: boolean;
	toolCalls: Array<typeof narratorToolCalls.$inferSelect>;
	checkpointToolCalls: Array<typeof narratorToolCalls.$inferSelect>;
};

// M0 admission limits: apply to internal callers and skipRevert too, not only HTTP.
// Larger rewrites need the worker-backed history planner, not a larger main-thread tx.
const BLOCK_DELETE_ROW_LIMIT = 5_000;
const BLOCK_DELETE_BYTE_LIMIT = 4 * 1024 * 1024;

function isCheckpointWorthyCall(call: typeof narratorToolCalls.$inferSelect): boolean {
	return (
		call.status === "success" &&
		(call.toolName === "Write" ||
			call.toolName === "Edit" ||
			!!(call.treeHashBefore && call.treeHashAfter && call.treeHashBefore !== call.treeHashAfter))
	);
}

function storedRowBytes(columns: AnyColumn[]): SQL<number> {
	return sql<number>`${sql.join(
		columns
			.filter((column) => !column.generated)
			.map((column) => sql`coalesce(octet_length(${column}), 0)`),
		sql` + `,
	)}`;
}

/** A tool call's stored bytes: its ledger columns (bar `exclude`) and its side-table result. */
function toolCallStoredBytes(exclude: AnyColumn[] = []): SQL<number> {
	const columns = Object.values(getTableColumns(narratorToolCalls)).filter(
		(column) => !exclude.includes(column),
	);
	return sql<number>`(${storedRowBytes(columns)} + ${toolOutputSideBytes})`;
}

type HistoryBudget = (rows: number, bytes?: number) => void;
type HistoryWarning = {
	code: "DERIVED_HISTORY_RETAINED";
	reason: "legacy_origin_unverified" | "shared_parent" | "referenced";
	toolCallId?: string;
	toolUseId?: string;
	messageId?: string;
};
const historyToolMetadataColumns = {
	id: narratorToolCalls.id,
	narratorId: narratorToolCalls.narratorId,
	messageId: narratorToolCalls.messageId,
	toolUseId: narratorToolCalls.toolUseId,
	toolName: narratorToolCalls.toolName,
	executionOriginToolCallId: narratorToolCalls.executionOriginToolCallId,
	isFileHistoryCheckpoint: narratorToolCalls.isFileHistoryCheckpoint,
};
type HistoryToolMetadata = Pick<
	typeof narratorToolCalls.$inferSelect,
	keyof typeof historyToolMetadataColumns
>;
type FileHistoryTargetMetadata = Pick<
	typeof narratorToolCalls.$inferSelect,
	| "executionDeviceId"
	| "executionCwd"
	| "executionPathFlavor"
	| "resolvedFilePath"
	| "canonicalFilePath"
	| "runtimeGeneration"
	| "executionTargetsJson"
	| "deviceSelectionSource"
>;
type DerivedHistorySeed = { call: HistoryToolMetadata; seq: number; shared: boolean };

function createHistoryBudget(): HistoryBudget {
	let rows = 0;
	let bytes = 0;
	return (additionalRows, additionalBytes = 0) => {
		rows += additionalRows;
		bytes += additionalBytes;
		if (rows > BLOCK_DELETE_ROW_LIMIT || bytes > BLOCK_DELETE_BYTE_LIMIT) {
			throw new AppError(
				"History deletion exceeds the safety budget; select fewer messages or blocks.",
				409,
				"HISTORY_DELETE_TOO_LARGE",
			);
		}
	};
}

/** Metadata first: never load a tool's potentially large input/output just to find its children. */
function loadHistoryToolsTx(tx: MessageTx, messageIds: string[], reserve: HistoryBudget) {
	if (messageIds.length === 0) return [];
	const rows = tx
		.select({
			...historyToolMetadataColumns,
			// The flat columns too: the JSON column stores the primary target as a marker
			// they describe (tool-execution-plan-storage.ts).
			executionDeviceId: narratorToolCalls.executionDeviceId,
			executionCwd: narratorToolCalls.executionCwd,
			executionPathFlavor: narratorToolCalls.executionPathFlavor,
			resolvedFilePath: narratorToolCalls.resolvedFilePath,
			canonicalFilePath: narratorToolCalls.canonicalFilePath,
			runtimeGeneration: narratorToolCalls.runtimeGeneration,
			executionTargetsJson: narratorToolCalls.executionTargetsJson,
			deviceSelectionSource: narratorToolCalls.deviceSelectionSource,
			bytes: toolCallStoredBytes(),
		})
		.from(narratorToolCalls)
		.where(inArray(narratorToolCalls.messageId, messageIds))
		.limit(BLOCK_DELETE_ROW_LIMIT + 1)
		.all();
	reserve(
		rows.length * 2,
		rows.reduce((sum, row) => sum + row.bytes, 0),
	);
	return rows;
}

function hasEnabledFileHistoryTarget(call: FileHistoryTargetMetadata): boolean {
	// Stored execution endpoints are server-frozen targets, not tool input hints.
	// Preserve remote evidence even in a local-default, mixed-device selection.
	const targets = toolCallWithExecutionTargets(call).executionTargets;
	if (targets.length > 0)
		return targets.some(
			(target) => target.backendKind === "remote" && isFileHistoryEnabledForDevice(target.deviceId),
		);
	// Legacy calls without a frozen device are local/unknown, never evidence of
	// the narrator's current default device after a workspace/device switch.
	return isFileHistoryEnabledForDevice(call.executionDeviceId);
}

function checkpointGroupsTx(
	tx: MessageTx,
	refs: Array<{ messageId: string; seq: number }>,
	reserve: HistoryBudget,
	calls: Array<HistoryToolMetadata & FileHistoryTargetMetadata>,
): FileHistoryCheckpointGroup[] {
	const retainedCallIds = calls
		.filter((call) => hasEnabledFileHistoryTarget(call))
		.map((call) => call.id);
	if (refs.length === 0 || retainedCallIds.length === 0) return [];
	// loadHistoryToolsTx (or the block planner) already admitted every row's bytes.
	const rows = tx
		.select()
		.from(narratorToolCalls)
		.where(
			and(
				inArray(
					narratorToolCalls.messageId,
					refs.map((ref) => ref.messageId),
				),
				eq(narratorToolCalls.status, "success"),
				checkpointWorthyToolCall(),
				inArray(narratorToolCalls.id, retainedCallIds),
			),
		)
		.orderBy(narratorToolCalls.createdAt, narratorToolCalls.id)
		.limit(BLOCK_DELETE_ROW_LIMIT + 1)
		.all();
	const groups = new Map<string, FileHistoryCheckpointGroup>();
	const seqs = new Map(refs.map((ref) => [ref.messageId, ref.seq]));
	for (const call of rows) {
		const group = groups.get(call.messageId) ?? {
			messageId: call.messageId,
			seq: seqs.get(call.messageId) ?? 0,
			toolCalls: [],
		};
		group.toolCalls.push(call);
		groups.set(call.messageId, group);
	}
	reserve(rows.length + groups.size * 2);
	return [...groups.values()];
}

/**
 * Cleanup is not a second history selector. Only a real subagent origin may add
 * unreferenced messages; not even that origin permits deleting another ref.
 * A provider ID, same-narrator inline row, ordinary fork or timestamp proves no ancestry.
 */
function planDerivedHistoryCleanup(
	tx: MessageTx,
	seeds: DerivedHistorySeed[],
	explicitMessageIds: Set<string>,
	skipRevert: boolean,
	reserve: HistoryBudget,
) {
	const warnings: HistoryWarning[] = [];
	const messageIds: string[] = [];
	const toolCallIds: string[] = [];
	const displayToolIds: string[] = [];
	const checkpoints: FileHistoryCheckpointGroup[] = [];
	const observations: unknown[] = [];
	const warned = new Set<string>();
	const warn = (
		call: HistoryToolMetadata,
		reason: HistoryWarning["reason"],
		messageId?: string,
	) => {
		const warning: HistoryWarning = {
			code: "DERIVED_HISTORY_RETAINED",
			reason,
			toolCallId: call.id,
			...(messageId ? { messageId } : {}),
		};
		const key = JSON.stringify(warning);
		if (warned.has(key)) return;
		warned.add(key);
		warnings.push(warning);
	};
	const pending = seeds.map((seed) => ({ ...seed, depth: 0 }));
	const seenCalls = new Set<string>();
	const seenMessages = new Set(explicitMessageIds);
	/**
	 * Subagents whose origin Agent/Task tool call is part of this deletion.
	 * Their card is disappearing from the parent timeline, so they must be
	 * interrupted and archived after the history mutation commits — even when
	 * their own messages are retained (shared_parent / referenced).
	 */
	const subagentNarratorIds: string[] = [];
	const childNarratorsByParent = new Map<
		string,
		Array<{ id: string; type: string; variant: string; originToolCallId: string | null }>
	>();
	for (let index = 0; index < pending.length; index++) {
		const { call, seq, shared, depth } = pending[index];
		if (seenCalls.has(call.id) || call.isFileHistoryCheckpoint) continue;
		seenCalls.add(call.id);
		// Legacy inline messages belong to the original narrator, not a proven child.
		const inline = tx
			.select({ id: narratorMessages.id })
			.from(narratorMessages)
			.where(
				and(
					eq(narratorMessages.narratorId, call.narratorId),
					eq(narratorMessages.parentToolUseId, call.toolUseId),
				),
			)
			.limit(BLOCK_DELETE_ROW_LIMIT + 1)
			.all();
		reserve(inline.length);
		observations.push(inline);
		for (const row of inline) {
			if (!explicitMessageIds.has(row.id)) warn(call, "legacy_origin_unverified", row.id);
		}
		if (call.toolName !== "Agent" && call.toolName !== "Task") continue;
		if (shared || call.executionOriginToolCallId) {
			warn(call, "shared_parent");
			continue;
		}
		// A COW copy can outlive its original row. The provider ID only bounds this
		// lookup; only the exact immutable origin PK can prove a retained copy.
		const copies = tx
			.select(historyToolMetadataColumns)
			.from(narratorToolCalls)
			.where(eq(narratorToolCalls.toolUseId, call.toolUseId))
			.limit(BLOCK_DELETE_ROW_LIMIT + 1)
			.all();
		reserve(copies.length);
		observations.push(copies);
		if (
			copies.some(
				(copy) =>
					copy.executionOriginToolCallId === call.id && !explicitMessageIds.has(copy.messageId),
			)
		) {
			warn(call, "shared_parent");
			continue;
		}
		let children = childNarratorsByParent.get(call.narratorId);
		if (!children) {
			// LIMIT before filtering origin: there is an index on parentNarratorId,
			// but no origin index. Refuse a huge sibling set instead of scanning it.
			children = tx
				.select({
					id: narrators.id,
					type: narrators.type,
					variant: narrators.variant,
					originToolCallId: narrators.originToolCallId,
				})
				.from(narrators)
				.where(eq(narrators.parentNarratorId, call.narratorId))
				.limit(BLOCK_DELETE_ROW_LIMIT + 1)
				.all();
			reserve(children.length);
			childNarratorsByParent.set(call.narratorId, children);
			observations.push(children);
		}
		for (const child of children) {
			if (child.type !== "subagent" || !isSubagentVariant(child.variant)) continue;
			if (!child.originToolCallId) {
				warn(call, "legacy_origin_unverified");
				continue;
			}
			if (child.originToolCallId !== call.id) continue;
			// Proven ancestry: this card is being deleted, so retire the subagent.
			// Collected before message retention checks — a referenced/shared child
			// still must not keep waking from @all members after its card is gone.
			if (!subagentNarratorIds.includes(child.id)) subagentNarratorIds.push(child.id);
			if (depth >= 32)
				throw new AppError(
					"Derived history exceeds the nesting safety budget",
					409,
					"HISTORY_DELETE_TOO_LARGE",
				);
			const rows = tx
				.select({
					id: narratorMessages.id,
					parentToolUseId: narratorMessages.parentToolUseId,
					bytes: envelopeStoredBytesSql(),
				})
				.from(narratorMessages)
				.where(eq(narratorMessages.narratorId, child.id))
				.orderBy(narratorMessages.createdAt)
				.limit(BLOCK_DELETE_ROW_LIMIT + 1)
				.all();
			reserve(rows.length);
			observations.push(rows);
			if (rows.length === 0) continue;
			const refs = tx
				.select({
					id: narratorMessageRefs.id,
					messageId: narratorMessageRefs.messageId,
					narratorId: narratorMessageRefs.narratorId,
				})
				.from(narratorMessageRefs)
				.where(
					inArray(
						narratorMessageRefs.messageId,
						rows.map((row) => row.id),
					),
				)
				.limit(BLOCK_DELETE_ROW_LIMIT + 1)
				.all();
			reserve(refs.length);
			observations.push(refs);
			const referenced = new Set(refs.map((ref) => ref.messageId));
			const orphanIds: string[] = [];
			for (const row of rows) {
				if (seenMessages.has(row.id)) continue;
				seenMessages.add(row.id);
				if (row.parentToolUseId !== call.toolUseId) {
					warn(call, "legacy_origin_unverified", row.id);
					continue;
				}
				if (referenced.has(row.id)) {
					warn(call, "referenced", row.id);
					// A retained child is a traversal boundary. Its own children are not selected.
					continue;
				}
				reserve(1, row.bytes);
				orphanIds.push(row.id);
			}
			if (!orphanIds.length) continue;
			// The row/byte budget covers the whole child batch. Inspect its ledger and
			// compact state once, not once per envelope in a long child history.
			const childTools = loadHistoryToolsTx(tx, orphanIds, reserve);
			observations.push(childTools);
			if (!skipRevert && childTools.length > 0) {
				throw new AppError(
					"Child tool history requires a complete rollback selection",
					409,
					"HISTORY_DERIVED_SELECTION_REQUIRED",
				);
			}
			assertNoRunningCompactMessagesTx(tx, orphanIds);
			messageIds.push(...orphanIds);
			if (!childTools.length) continue;
			const groups = checkpointGroupsTx(
				tx,
				orphanIds.map((messageId) => ({ messageId, seq })),
				reserve,
				childTools,
			);
			const checkpointByMessage = new Map(groups.map((group) => [group.messageId, group]));
			const toolsByMessage = Map.groupBy(childTools, (tool) => tool.messageId);
			// Keep traversal and checkpoint order independent of the batched SQL order.
			for (const id of orphanIds) {
				const checkpoint = checkpointByMessage.get(id);
				if (checkpoint) checkpoints.push(checkpoint);
				for (const tool of toolsByMessage.get(id) ?? []) {
					toolCallIds.push(tool.id);
					if (isCanvasToolName(tool.toolName)) displayToolIds.push(tool.id);
					pending.push({ call: tool, seq, shared: false, depth: depth + 1 });
				}
			}
		}
	}
	return {
		messageIds,
		toolCallIds,
		displayToolIds,
		checkpoints,
		warnings,
		observations,
		subagentNarratorIds,
	};
}

function assertNoRunningCompactMessagesTx(tx: MessageTx, messageIds: string[]) {
	if (messageIds.length === 0) return [];
	// All selected message bytes have already been admitted by the caller.
	const rows = fillBodies(
		tx
			.select({ id: narratorMessages.id, contentJson: contentJsonSql() })
			.from(narratorMessages)
			.where(inArray(narratorMessages.id, messageIds))
			.limit(BLOCK_DELETE_ROW_LIMIT + 1)
			.all(),
	);
	const toolBlocks: Array<{ messageId: string; toolUseId: string }> = [];
	for (const row of rows) {
		const blocks = Array.isArray(row.contentJson) ? row.contentJson : [];
		if (blocks.some((block) => parseCompactMessageBlock(block)?.status === "compacting")) {
			throw new AppError(
				"A running compact must be cancelled before its message can be deleted",
				409,
				"COMPACT_IN_PROGRESS",
			);
		}
		for (const block of blocks as DeletableBlock[]) {
			if (block.type === "tool_use" && block.id)
				toolBlocks.push({ messageId: row.id, toolUseId: block.id });
		}
	}
	return toolBlocks;
}

function missingToolHistoryWarnings(
	blocks: Array<{ messageId: string; toolUseId: string }>,
	calls: HistoryToolMetadata[],
): HistoryWarning[] {
	const known = new Set(calls.map((call) => JSON.stringify([call.messageId, call.toolUseId])));
	return blocks
		.filter((block) => !known.has(JSON.stringify([block.messageId, block.toolUseId])))
		.map((block) => ({
			code: "DERIVED_HISTORY_RETAINED",
			reason: "legacy_origin_unverified",
			...block,
		}));
}

/** Fix indices, COW data and cleanup sets before any rollback touches the files. */
function planBlockDeletions(
	tx: MessageTx,
	narratorId: string,
	grouped: Map<string, number[]>,
	opts?: BlockDeleteOptions,
) {
	const narrator = tx
		.select({ messageVersion: messageVersionOf(narrators) })
		.from(narrators)
		.where(eq(narrators.id, narratorId))
		.get();
	if (!narrator) throw new NotFoundError("Narrator", narratorId);
	let rowCount = 0;
	let byteCount = 0;
	const reserve = (rows: number, bytes = 0) => {
		rowCount += rows;
		byteCount += bytes;
		if (rowCount > BLOCK_DELETE_ROW_LIMIT || byteCount > BLOCK_DELETE_BYTE_LIMIT) {
			throw new AppError(
				"Block deletion exceeds the history safety budget; select fewer blocks.",
				409,
				"HISTORY_DELETE_TOO_LARGE",
			);
		}
	};
	const minSeq = minimumHistorySeqTx(tx, narratorId, [...grouped.keys()]);
	if (minSeq !== null) assertNoLazyChildrenForHistoryRewriteTx(tx, narratorId, minSeq);
	const plans: BlockDeletionPlan[] = [];
	for (const [messageId, indices] of grouped) {
		const ref = tx.query.narratorMessageRefs
			.findFirst({
				where: and(
					eq(narratorMessageRefs.narratorId, narratorId),
					eq(narratorMessageRefs.messageId, messageId),
				),
			})
			.sync();
		if (!ref) throw new NotFoundError("Message", messageId);
		const size = tx
			.select({ bytes: envelopeStoredBytesSql() })
			.from(narratorMessages)
			.where(eq(narratorMessages.id, messageId))
			.get();
		if (!size) throw new NotFoundError("Message", messageId);
		// Check bytes in SQL before materializing any large JSON/text field.
		reserve(4, size.bytes);
		const message = readEnvelope(tx, messageId);
		if (!message) throw new NotFoundError("Message", messageId);
		const blocks = Array.isArray(message.contentJson)
			? (message.contentJson as DeletableBlock[])
			: [];
		if (blocks.some((block) => parseCompactMessageBlock(block)?.status === "compacting")) {
			throw new AppError(
				"A running compact must be cancelled before its message can be deleted",
				409,
				"COMPACT_IN_PROGRESS",
			);
		}
		for (const index of indices) {
			if (!Number.isInteger(index) || index < 0 || index >= blocks.length) {
				throw new ValidationError(
					`Block index ${index} out of range (0..${blocks.length - 1}) for message ${messageId}`,
				);
			}
		}
		const selected = new Set(indices);
		const injectionViews = injectionBlockViews(blocks);
		const contextViews = contextBlockViews(blocks);
		for (const index of indices) {
			const view =
				injectionViews.find((candidate) => candidate.blockIndex === index) ??
				contextViews.find((candidate) => candidate.blockIndex === index);
			for (const sourceIndex of view?.sourceIndices ?? []) selected.add(sourceIndex);
		}
		const remaining = blocks.filter((_, index) => !selected.has(index));
		const removed = [...selected].map((index) => blocks[index]);

		const removedToolIds = new Set(
			removed
				.filter(
					(block): block is DeletableBlock & { id: string } =>
						block.type === "tool_use" && !!block.id,
				)
				.map((block) => block.id),
		);
		if (
			remaining.some((block) => block.type === "tool_use" && removedToolIds.has(block.id ?? ""))
		) {
			throw new ValidationError("Selected and retained blocks share a tool-use identity");
		}
		const otherRef = tx.query.narratorMessageRefs
			.findFirst({
				where: and(
					eq(narratorMessageRefs.messageId, messageId),
					ne(narratorMessageRefs.narratorId, narratorId),
				),
				columns: { id: true },
			})
			.sync();
		const toolSizes = tx
			.select({ bytes: toolCallStoredBytes() })
			.from(narratorToolCalls)
			.where(eq(narratorToolCalls.messageId, messageId))
			.limit(BLOCK_DELETE_ROW_LIMIT + 1)
			.all();
		reserve(
			toolSizes.length * 2,
			toolSizes.reduce((sum, row) => sum + row.bytes, 0),
		);
		const toolCalls = tx
			.select()
			.from(narratorToolCalls)
			.where(eq(narratorToolCalls.messageId, messageId))
			.orderBy(narratorToolCalls.id)
			.limit(BLOCK_DELETE_ROW_LIMIT)
			.all();
		if (
			!opts?.skipRevert &&
			remaining.length === 0 &&
			toolCalls.some((call) => !call.isInternal && !removedToolIds.has(call.toolUseId))
		) {
			throw new ValidationError("Message contains tool calls outside the selected block set");
		}
		const checkpointToolCalls = opts?.skipRevert
			? toolCalls.filter(
					(call) =>
						(remaining.length === 0 || removedToolIds.has(call.toolUseId)) &&
						isCheckpointWorthyCall(call) &&
						hasEnabledFileHistoryTarget(call),
				)
			: [];
		plans.push({
			message,
			ref,
			indices,
			remaining,
			removed,
			isShared: !!otherRef,
			toolCalls,
			checkpointToolCalls,
		});
	}
	const derived = planDerivedHistoryCleanup(
		tx,
		plans.flatMap((plan) => {
			const removed = new Set(
				plan.removed.filter((block) => block.type === "tool_use").map((block) => block.id),
			);
			return plan.toolCalls
				.filter((call) => removed.has(call.toolUseId))
				.map((call) => ({
					call,
					seq: plan.ref.seq,
					shared: plan.isShared || call.narratorId !== narratorId,
				}));
		}),
		new Set(grouped.keys()),
		!!opts?.skipRevert,
		reserve,
	);
	// COW leaves a historical copy, not a live display. Only the original execution
	// owner losing its ref invalidates the show; another holder's copy does not.
	for (const plan of plans) {
		if (!plan.isShared || !plan.remaining.length) continue;
		for (const tool of plan.toolCalls) {
			if (tool.narratorId === narratorId && isCanvasToolName(tool.toolName))
				derived.displayToolIds.push(tool.id);
		}
	}
	derived.warnings.push(
		...missingToolHistoryWarnings(
			plans.flatMap((plan) =>
				plan.removed
					.filter(
						(block): block is DeletableBlock & { id: string } =>
							block.type === "tool_use" && !!block.id,
					)
					.map((block) => ({ messageId: plan.message.id, toolUseId: block.id })),
			),
			plans.flatMap((plan) => plan.toolCalls),
		),
	);
	const deletedMessageIds = [
		...plans
			.filter((plan) => !plan.isShared && plan.remaining.length === 0)
			.map((plan) => plan.message.id),
		...derived.messageIds,
	];
	const deletedToolIds = plans.flatMap((plan) => {
		const removed = new Set(
			plan.removed.filter((block) => block.type === "tool_use").map((block) => block.id),
		);
		return [
			...(!plan.isShared
				? plan.toolCalls
						.filter((call) => plan.remaining.length === 0 || removed.has(call.toolUseId))
						.map((call) => call.id)
				: []),
		];
	});
	const associations = collectHistoryDeleteAssociations(
		tx,
		deletedMessageIds,
		[...deletedToolIds, ...derived.toolCallIds],
		reserve,
	);
	return { messageVersion: narrator.messageVersion, plans, derived, associations };
}

function collectHistoryDeleteAssociations(
	tx: MessageTx,
	deletedMessageIds: string[],
	deletedToolIds: string[],
	reserve: HistoryBudget,
) {
	// Include FK cascades / SET NULL and the boundary pointers explicitly cleared by
	// deleteOrphanedMessages. Otherwise a small selection can hide an unbounded tx.
	return [
		{ table: narrators, column: narrators.forkMessageId, ids: deletedMessageIds },
		{ table: narratorPatches, column: narratorPatches.messageId, ids: deletedMessageIds },
		{ table: apiRequests, column: apiRequests.messageId, ids: deletedMessageIds },
		{
			table: knowledgeInjectionEvents,
			column: knowledgeInjectionEvents.triggerMessageId,
			ids: deletedMessageIds,
		},
		{ table: narratorQuestions, column: narratorQuestions.toolCallId, ids: deletedToolIds },
		{
			table: narratorToolContinuations,
			column: narratorToolContinuations.toolCallId,
			ids: deletedToolIds,
		},
		{
			table: knowledgeInjectionEvents,
			column: knowledgeInjectionEvents.triggerToolCallId,
			ids: deletedToolIds,
		},
	].map(({ table, column, ids }) => {
		if (ids.length === 0) return [];
		const rows = tx
			.select({ id: table.id, bytes: storedRowBytes(Object.values(getTableColumns(table))) })
			.from(table)
			.where(inArray(column, [...new Set(ids)]))
			.limit(BLOCK_DELETE_ROW_LIMIT + 1)
			.all();
		reserve(
			rows.length,
			rows.reduce((sum, row) => sum + row.bytes, 0),
		);
		return rows;
	});
}

function applyBlockDeletionTx(
	tx: MessageTx,
	narratorId: string,
	plan: BlockDeletionPlan,
	opts?: BlockDeleteOptions,
): string | null {
	const { message, ref, remaining, removed, isShared } = plan;
	if (plan.checkpointToolCalls.length > 0) {
		insertFileHistoryCheckpoints(tx, narratorId, [
			{ messageId: message.id, seq: ref.seq, toolCalls: plan.checkpointToolCalls },
		]);
	}
	const removedToolIds = removed
		.filter(
			(block): block is DeletableBlock & { id: string } => block.type === "tool_use" && !!block.id,
		)
		.map((block) => block.id);
	if (remaining.length === 0) {
		deleteRecipientMessageRefs(tx).where(eq(narratorMessageRefs.id, ref.id)).run();
		if (!isShared) deleteOrphanedMessages(tx, [message.id]);
		return null;
	}
	const contentText = modelTextFromContentBlocks(remaining);
	const patch = {
		contentJson: remaining,
		contentText: contentText || null,
		contextCharsJson: measureMessageCharacters(message.role, remaining, contentText),
		// A file rollback invalidates the old message-level boundary; text-only and
		// history-only edits do not change the captured filesystem observation.
		...(!opts?.skipRevert && removedToolIds.length > 0
			? { treeHashAfter: null, snapshotCommitSha: null }
			: {}),
	};
	if (isShared) {
		const retainedIds = new Set(
			remaining.filter((block) => block.type === "tool_use").map((block) => block.id),
		);
		return cowEnvelopeTx(tx, {
			original: message,
			ref: { id: ref.id, narratorId },
			changes: patch,
			toolCalls: plan.toolCalls.filter(
				(call) => !call.isInternal && retainedIds.has(call.toolUseId),
			),
			receipt: "semantic_edit",
		});
	} else {
		writeEnvelopeBody(tx, message.id, remaining, {
			set: patch,
			rows: () => {
				if (removedToolIds.length > 0)
					tx.delete(narratorToolCalls)
						.where(
							and(
								eq(narratorToolCalls.messageId, message.id),
								inArray(narratorToolCalls.toolUseId, removedToolIds),
							),
						)
						.run();
			},
		});
		updateRecipientMessageRef(tx, narratorId, ref.id, {
			kind: "semantic_edit",
			messageId: message.id,
		});
		return message.id;
	}
}

/**
 * File attempts finish first; a separate bounded history transaction retains COW and selection checks.
 * A delete by block id (`byBlock`) selects whole blocks, whose elements may outnumber the block
 * cap, and names the rows it removes: the transaction rebuilds the envelopes' rows with those
 * retired, so no remaining block takes over a removed block's id.
 */
async function deleteBlockSelection(
	narratorId: string,
	blocks: BlockSelection[],
	opts?: BlockDeleteOptions,
	byBlock?: { retiredRows: readonly string[] },
) {
	opts = {
		...opts,
		skipRevert: await resolveNarratorMessageOnlyRevert(
			narratorId,
			opts?.skipRevert,
			!!opts?.revertPlan || (opts?.skipRevert !== true && opts?.scope !== undefined),
		),
	};
	if (blocks.length > (byBlock ? MAX_BLOCK_DELETE_ELEMENTS : MAX_BATCH_DELETE_BLOCKS)) {
		throw new ValidationError(`Select at most ${MAX_BATCH_DELETE_BLOCKS} blocks`);
	}
	const grouped = new Map<string, number[]>();
	for (const { messageId, blockIndex } of blocks) {
		const indices = grouped.get(messageId) ?? [];
		if (!indices.includes(blockIndex)) indices.push(blockIndex);
		grouped.set(messageId, indices);
	}
	for (const indices of grouped.values()) indices.sort((a, b) => b - a);
	if (grouped.size === 0) return { deleted: 0, failed: 0, results: [] };
	for (const id of grouped.keys())
		await ensureRefsCoverMessage(narratorId, id, { signal: opts?.signal });
	const minimum = (tx: Pick<MessageTx, "select">) =>
		minimumHistorySeqTx(tx, narratorId, [...grouped.keys()]);
	let planned = await withPreparedLazyHistoryRewrite(
		narratorId,
		minimum,
		(tx) => planBlockDeletions(tx, narratorId, grouped, opts),
		opts?.signal,
	);
	let version = JSON.stringify(planned);
	const selectionIdentity = (plan: typeof planned) =>
		JSON.stringify({
			messageVersion: plan.messageVersion,
			plans: plan.plans.map(({ isShared: _shared, ...selected }) => selected),
		});
	const originalSelection = selectionIdentity(planned);
	const toolUses = planned.plans.flatMap(({ message, removed }) =>
		removed
			.filter((block) => block.type === "tool_use")
			.map((block) => ({ messageId: message.id, toolUseId: block.id })),
	);
	let snapshotRevert: RevertResult | null = null;
	if (!opts?.skipRevert && toolUses.length > 0) {
		if (toolUses.some((target) => !target.toolUseId)) {
			snapshotRevert = unavailableSnapshotRevert(
				"A selected tool block has no stable tool-use identity.",
			);
		} else if (toolUses.length === 1) {
			const target = toolUses[0];
			snapshotRevert = await revertForDeletedBlock(
				narratorId,
				{ type: "tool_use", id: target.toolUseId },
				target.messageId,
				opts,
			);
		} else {
			snapshotRevert = await revertForDeletedBlocks(
				narratorId,
				toolUses as Array<{ messageId: string; toolUseId: string }>,
				opts?.scope,
				opts,
			);
		}
	}
	const updatedMessageIds: Array<{ id: string; oldId?: string; seq: number }> = [];
	let removedRefMessageIds = planned.plans
		.filter((plan) => plan.remaining.length === 0)
		.map((plan) => plan.message.id);
	let questionHistory: QuestionHistoryResult | undefined;
	const mutate = (tx: MessageTx) => {
		// Recheck refs, content, tool evidence and narrator version after async rollback.
		// A drift rejects the whole transaction rather than following a moved index.
		if (JSON.stringify(planBlockDeletions(tx, narratorId, grouped, opts)) !== version) {
			throw new AppError(
				"Message history changed during block deletion; retry the selection.",
				409,
				"HISTORY_DELETE_STALE",
			);
		}
		questionHistory = reconcileQuestionHistoryInTransaction(tx, narratorId, {
			deletedMessageIds: removedRefMessageIds,
			derivedDisplayToolIds: planned.derived.displayToolIds,
			deletedToolBlocks: toolUses.filter(
				(block): block is { messageId: string; toolUseId: string } =>
					typeof block.toolUseId === "string",
			),
		});
		insertFileHistoryCheckpoints(tx, narratorId, planned.derived.checkpoints);
		deleteOrphanedMessages(tx, planned.derived.messageIds);
		for (const plan of planned.plans) {
			const updatedId = applyBlockDeletionTx(tx, narratorId, plan, opts);
			if (updatedId)
				updatedMessageIds.push({
					id: updatedId,
					...(updatedId !== plan.message.id ? { oldId: plan.message.id } : {}),
					seq: plan.ref.seq,
				});
		}
		if (!opts?.skipNarratorUpdate) {
			writeNarratorContextBlobsSync(tx, narratorId, { contextUsageSnapshotJson: null });
			bumpMessageVersionSync(tx, narratorId);
			tx.update(narrators)
				.set({
					...(opts?.preserveConversationId ? {} : { apiConversationId: null }),
					updatedAt: new Date().toISOString(),
				})
				.where(eq(narrators.id, narratorId))
				.run();
		}
	};
	if (snapshotRevert) assertSnapshotRevertComplete(snapshotRevert);
	try {
		if (snapshotRevert && opts?.principal) await authorizeRevertHistory(narratorId, opts);
		opts?.signal?.throwIfAborted();
		if (snapshotRevert) {
			// A fixed file result cannot be silently paired with a newly prepared history plan.
			withRetiredBlocks(byBlock?.retiredRows ?? [], () => db.transaction(mutate));
		} else {
			await withPreparedLazyHistoryRewrite(
				narratorId,
				minimum,
				(tx) => {
					const current = planBlockDeletions(tx, narratorId, grouped, opts);
					if (selectionIdentity(current) !== originalSelection)
						throw new AppError(
							"Selected blocks changed during history preparation",
							409,
							"HISTORY_DELETE_STALE",
						);
					planned = current;
					version = JSON.stringify(planned);
					removedRefMessageIds = planned.plans
						.filter((plan) => plan.remaining.length === 0)
						.map((plan) => plan.message.id);
					withRetiredBlocks(byBlock?.retiredRows ?? [], () => mutate(tx));
				},
				opts?.signal,
			);
		}
	} catch (error) {
		if (snapshotRevert) throw snapshotHistoryFailure(snapshotRevert, error);
		throw error;
	}
	if (snapshotRevert) snapshotRevert = { ...snapshotRevert, historyCommitted: true };
	await notifyQuestionHistoryAfterCommit(narratorId, questionHistory);

	// Persisted block edits must reach already-open narrators. Broadcast the exact
	// post-COW message row; a refresh remains the source of truth, while this keeps
	// the live view from retaining the pre-delete projection.
	try {
		const uniqueUpdated = [...new Map(updatedMessageIds.map((item) => [item.id, item])).values()];
		for (const item of uniqueUpdated) {
			const message = fillBody(
				db.query.narratorMessages
					.findFirst({
						...bodyColumns(),
						where: eq(narratorMessages.id, item.id),
						with: { toolCalls: messageToolCallsQueryOptions() },
					})
					.sync(),
			);
			if (!message) throw new Error("updated message disappeared after commit");
			broadcastToNarrator(narratorId, {
				type: "message_updated",
				narratorId,
				message: { ...message, seq: item.seq },
				...(item.oldId ? { oldMessageId: item.oldId, replacedMessageId: item.oldId } : {}),
			});
		}
	} catch (error) {
		logger.warn("history deletion broadcast projection failed; requesting bounded reload", {
			narratorId,
			error,
		});
		broadcastToNarrator(narratorId, { type: "full_reload", narratorId });
	}
	const deletedMessageIds = [...new Set([...planned.derived.messageIds, ...removedRefMessageIds])];
	if (deletedMessageIds.length > 0) {
		broadcastToNarrator(narratorId, {
			type: "messages_deleted",
			narratorId,
			deletedMessageIds,
		});
	}
	// Card removal retires its subagent(s): interrupt running work and archive so
	// TeamStatus broadcast (@all members) no longer wakes them. Best-effort after
	// the history mutation — a lifecycle failure must not undo a committed delete.
	if (planned.derived.subagentNarratorIds.length > 0) {
		const { archiveRetiredSubagents } = await import("./subagent-lifecycle");
		await archiveRetiredSubagents(planned.derived.subagentNarratorIds);
	}
	const results = planned.plans.flatMap(({ message, indices, remaining }) =>
		indices.map((blockIndex) => ({
			messageId: message.id,
			blockIndex,
			messageDeleted: remaining.length === 0,
		})),
	);
	return {
		deleted: results.length,
		failed: 0,
		results,
		...(snapshotRevert ? { revertResult: snapshotRevert } : {}),
		...(snapshotRevert?.warnings?.length ? { revertWarnings: snapshotRevert.warnings } : {}),
		...(planned.derived.warnings.length ? { historyWarnings: planned.derived.warnings } : {}),
		...(planned.derived.subagentNarratorIds.length
			? { archivedSubagentIds: planned.derived.subagentNarratorIds }
			: {}),
	};
}

function copySharedCompactMessageTx(
	tx: MessageTx,
	narratorId: string,
	message: typeof narratorMessages.$inferSelect,
	ref: typeof narratorMessageRefs.$inferSelect,
): { messageId: string; copied: boolean } {
	const refs = tx
		.select({ id: narratorMessageRefs.id })
		.from(narratorMessageRefs)
		.where(eq(narratorMessageRefs.messageId, message.id))
		.all();
	if (refs.length <= 1) return { messageId: message.id, copied: false };
	const messageId = cowEnvelopeTx(tx, {
		original: message,
		ref: { id: ref.id, narratorId },
		toolCalls: [],
	});
	return { messageId, copied: true };
}

function assertNoRunningCompactRefsTx(tx: MessageTx, narratorId: string, refIds: string[]): void {
	if (refIds.length === 0) return;
	const rows = fillBodies(
		tx
			.select({ id: narratorMessages.id, contentJson: contentJsonSql() })
			.from(narratorMessageRefs)
			.innerJoin(narratorMessages, eq(narratorMessageRefs.messageId, narratorMessages.id))
			.where(
				and(
					eq(narratorMessageRefs.narratorId, narratorId),
					inArray(narratorMessageRefs.id, refIds),
				),
			)
			.all(),
	);
	for (const row of rows) {
		const blocks = Array.isArray(row.contentJson) ? row.contentJson : [];
		const compactBlock = blocks.map(parseCompactMessageBlock).find(Boolean);
		if (compactBlock?.status === "compacting") {
			throw new AppError(
				"A running compact must be cancelled before its message can be deleted",
				409,
				"COMPACT_IN_PROGRESS",
			);
		}
	}
}

// Classification and single-ref removal share a transaction: never exempt a range.
function deleteOutputlessAssistantMessage(
	narratorId: string,
	messageId: string,
	kind: "reasoning-only" | "empty-placeholder",
): boolean {
	return db.transaction((tx) => {
		const ref = tx.query.narratorMessageRefs
			.findFirst({
				where: and(
					eq(narratorMessageRefs.narratorId, narratorId),
					eq(narratorMessageRefs.messageId, messageId),
				),
			})
			.sync();
		if (!ref) return false;
		const msg = fillBody(
			tx.query.narratorMessages
				.findFirst({
					where: eq(narratorMessages.id, messageId),
					...bodyColumns({
						id: true,
						role: true,
						contentJson: true,
						contentText: true,
						parentToolUseId: true,
						treeHashAfter: true,
						snapshotCommitSha: true,
					}),
					with: { toolCalls: { columns: { id: true }, limit: 1 } },
				})
				.sync(),
		);
		if (!msg) return false;
		const valid =
			kind === "reasoning-only"
				? isDanglingReasoningOnlyAssistantMessage(msg)
				: msg.role === "assistant" &&
					Array.isArray(msg.contentJson) &&
					msg.contentJson.length === 0 &&
					!msg.contentText?.trim() &&
					msg.toolCalls.length === 0 &&
					!msg.parentToolUseId &&
					!msg.treeHashAfter &&
					!msg.snapshotCommitSha &&
					!ref.isCompact &&
					!ref.segmentCompactId;
		if (!valid) throw new ValidationError(`Message is not a ${kind} assistant record`);
		if (kind === "empty-placeholder") {
			const patch = tx.query.narratorPatches
				.findFirst({
					where: eq(narratorPatches.messageId, messageId),
					columns: { id: true },
				})
				.sync();
			const boundary = tx.query.narrators
				.findFirst({
					where: eq(narrators.id, narratorId),
					columns: { forkMessageId: true },
				})
				.sync();
			// Other narrators' shared refs retain the original record below.
			if (patch || boundary?.forkMessageId === messageId)
				throw new ValidationError("Retry placeholder has file or history boundaries");
		}
		assertNoRunningCompactRefsTx(tx, narratorId, [ref.id]);
		deleteRecipientMessageRefs(tx).where(eq(narratorMessageRefs.id, ref.id)).run();
		const otherRef = tx.query.narratorMessageRefs
			.findFirst({
				where: eq(narratorMessageRefs.messageId, messageId),
				columns: { id: true },
			})
			.sync();
		if (!otherRef) tx.delete(narratorMessages).where(eq(narratorMessages.id, messageId)).run();
		writeNarratorContextBlobsSync(tx, narratorId, { contextUsageSnapshotJson: null });
		bumpMessageVersionSync(tx, narratorId);
		tx.update(narrators)
			.set({
				apiConversationId: null,
				messageStructureVersion: sql`${narrators.messageStructureVersion} + 1`,
				updatedAt: new Date().toISOString(),
			})
			.where(eq(narrators.id, narratorId))
			.run();
		return true;
	});
}

export function isCompactLifecycleMessage(message: { contentJson: unknown }): boolean {
	const blocks = Array.isArray(message.contentJson) ? message.contentJson : [];
	return blocks.some((block) => parseCompactMessageBlock(block) !== null);
}

export const CONTEXT_ASK_HISTORY_MESSAGE_LIMIT = 400;
const CONTEXT_ASK_MESSAGE_TEXT_LIMIT = 6_000;
const CONTEXT_ASK_TOOL_INPUT_LIMIT = 1_200;
const CONTEXT_ASK_TOOL_OUTPUT_LIMIT = 2_400;
const CONTEXT_ASK_TOOL_CALL_LIMIT = 1_000;
const CONTEXT_ASK_TOOL_CALLS_PER_MESSAGE_LIMIT = 20;
const CONTEXT_ASK_SOURCE_BYTE_LIMIT = 1_000_000;
const contextAskTextEncoder = new TextEncoder();

export interface ContextAskToolCallSnapshot {
	toolUseId: string;
	toolName: string;
	status: string;
	inputText: string | null;
	outputText: string | null;
	inputTruncated: boolean;
	outputTruncated: boolean;
}

export interface ContextAskMessageSnapshot {
	id: string;
	seq: number;
	role: string;
	contentText: string | null;
	contentTruncated: boolean;
	toolCalls: ContextAskToolCallSnapshot[];
	omittedToolCalls: number;
}

export interface ContextAskHistorySnapshot {
	messages: ContextAskMessageSnapshot[];
	hasMore: boolean;
	sourceTruncated: boolean;
	toolCallsTruncated: boolean;
	sourceBytes: number;
}

function contextAskUtf8Length(value: unknown): number {
	return contextAskTextEncoder.encode(JSON.stringify(value)).byteLength;
}

/**
 * Delete genuinely unreferenced messages and their tool calls in the caller's
 * transaction. A retained ref aborts the whole mutation; it is never erased here.
 * Callers preflight the bounded rows and FK associations before removing refs.
 */
function deleteOrphanedMessages(
	tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
	orphanIds: string[],
): void {
	if (orphanIds.length === 0) return;
	if (orphanIds.length > BLOCK_DELETE_ROW_LIMIT) {
		throw new AppError(
			"Orphan cleanup exceeds the history safety budget",
			409,
			"HISTORY_DELETE_TOO_LARGE",
		);
	}
	// Never manufacture an orphan by dropping refs owned by a different history.
	// Callers must remove only their explicit refs before reaching this helper.
	const retainedRef = tx
		.select({ id: narratorMessageRefs.id })
		.from(narratorMessageRefs)
		.where(inArray(narratorMessageRefs.messageId, orphanIds))
		.limit(1)
		.get();
	if (retainedRef) {
		throw new AppError(
			"Referenced messages cannot be deleted as orphaned history",
			409,
			"HISTORY_DELETE_REFERENCED",
		);
	}

	tx.update(narrators)
		.set({ forkMessageId: null })
		.where(inArray(narrators.forkMessageId, orphanIds))
		.run();

	tx.delete(narratorToolCalls).where(inArray(narratorToolCalls.messageId, orphanIds)).run();
	tx.delete(narratorMessages).where(inArray(narratorMessages.id, orphanIds)).run();
}

type FileHistoryToolCall = typeof narratorToolCalls.$inferSelect;
type FileHistoryCheckpointGroup = {
	messageId: string;
	seq: number;
	toolCalls: FileHistoryToolCall[];
};

/**
 * Which tool calls are worth preserving as a checkpoint.
 *
 * Write/Edit qualify because replay can reconstruct them from their recorded
 * input. Any call carrying a tree boundary that moved the workspace also
 * qualifies, regardless of tool: that boundary is what a later rollback needs, and
 * for Bash (or anything else whose input does not describe its writes) it is the
 * *only* record of the change. Dropping those rows on a `skipRevert` deletion
 * would discard the change's only description while the files stay on disk.
 */
function checkpointWorthyToolCall() {
	return or(
		sql`${narratorToolCalls.toolName} IN ('Write', 'Edit')`,
		and(
			isNotNull(narratorToolCalls.treeHashBefore),
			isNotNull(narratorToolCalls.treeHashAfter),
			ne(narratorToolCalls.treeHashBefore, narratorToolCalls.treeHashAfter),
		),
	);
}

/** Plan a bounded caller-owned ref range, checkpoints and proven orphan cleanup. */
function planMessageRangeDeletion(
	tx: MessageTx,
	narratorId: string,
	messageId: string,
	inclusive: boolean,
	opts?: BlockDeleteOptions,
) {
	const reserve = createHistoryBudget();
	const narrator = tx
		.select({ messageVersion: messageVersionOf(narrators) })
		.from(narrators)
		.where(eq(narrators.id, narratorId))
		.get();
	if (!narrator) throw new NotFoundError("Narrator", narratorId);
	const boundary = tx.query.narratorMessageRefs
		.findFirst({
			where: and(
				eq(narratorMessageRefs.narratorId, narratorId),
				eq(narratorMessageRefs.messageId, messageId),
			),
		})
		.sync();
	if (!boundary) throw new NotFoundError("Message", messageId);
	const refs = tx
		.select({
			id: narratorMessageRefs.id,
			messageId: narratorMessageRefs.messageId,
			seq: narratorMessageRefs.seq,
		})
		.from(narratorMessageRefs)
		.where(
			and(
				eq(narratorMessageRefs.narratorId, narratorId),
				inclusive
					? gte(narratorMessageRefs.seq, boundary.seq)
					: gt(narratorMessageRefs.seq, boundary.seq),
				opts?.keepMessageIds?.length
					? notInArray(narratorMessageRefs.messageId, [...opts.keepMessageIds])
					: undefined,
				// A history-only action must retain previously detached file evidence,
				// not delete/recreate its IDs on every retry. Match only our internal
				// checkpoint shape, never all hidden/compacted refs. File rollback still
				// selects these records through the ordinary range above.
				opts?.skipRevert
					? sql`NOT EXISTS (
						SELECT 1 FROM ${narratorMessages}
						WHERE ${narratorMessages.id} = ${narratorMessageRefs.messageId}
						AND ${narratorMessageRefs.segmentCompactId} = ${narratorMessageRefs.messageId}
						AND ${narratorMessages.role} = 'disp'
						AND ${hasStoredElementSql("file_history_checkpoint")}
					)`
					: undefined,
			),
		)
		.orderBy(narratorMessageRefs.seq)
		.limit(BLOCK_DELETE_ROW_LIMIT + 1)
		.all();
	reserve(refs.length);
	const refIds = new Set(refs.map((ref) => ref.id));
	const messageIds = refs.map((ref) => ref.messageId);
	const messages =
		messageIds.length > 0
			? tx
					.select({
						id: narratorMessages.id,
						narratorId: narratorMessages.narratorId,
						bytes: envelopeStoredBytesSql(),
					})
					.from(narratorMessages)
					.where(inArray(narratorMessages.id, messageIds))
					.orderBy(narratorMessages.id)
					.limit(BLOCK_DELETE_ROW_LIMIT + 1)
					.all()
			: [];
	reserve(
		messages.length,
		messages.reduce((sum, row) => sum + row.bytes, 0),
	);
	if (messages.length !== messageIds.length)
		throw new AppError("Selected history contains a missing message", 409, "HISTORY_DELETE_STALE");
	const toolBlocks = assertNoRunningCompactMessagesTx(tx, messageIds);
	reserve(toolBlocks.length);
	if (refs.length) assertNoLazyChildrenForHistoryRewriteTx(tx, narratorId, refs[0].seq);
	const allRefs =
		messageIds.length > 0
			? tx
					.select({
						id: narratorMessageRefs.id,
						messageId: narratorMessageRefs.messageId,
						narratorId: narratorMessageRefs.narratorId,
					})
					.from(narratorMessageRefs)
					.where(inArray(narratorMessageRefs.messageId, messageIds))
					.limit(BLOCK_DELETE_ROW_LIMIT + 1)
					.all()
			: [];
	reserve(allRefs.length);
	const retainedIds = new Set(
		allRefs.filter((ref) => !refIds.has(ref.id)).map((ref) => ref.messageId),
	);
	const tools = loadHistoryToolsTx(tx, messageIds, reserve);
	const seqs = new Map(refs.map((ref) => [ref.messageId, ref.seq]));
	const derived = planDerivedHistoryCleanup(
		tx,
		tools.map((call) => ({
			call,
			seq: seqs.get(call.messageId) ?? boundary.seq,
			shared: retainedIds.has(call.messageId) || call.narratorId !== narratorId,
		})),
		new Set(messageIds),
		!!opts?.skipRevert,
		reserve,
	);
	derived.warnings.push(...missingToolHistoryWarnings(toolBlocks, tools));
	const orphanIds = [...messageIds.filter((id) => !retainedIds.has(id)), ...derived.messageIds];
	const removedTools = [
		...tools.filter((call) => !retainedIds.has(call.messageId)).map((call) => call.id),
		...derived.toolCallIds,
	];
	const checkpoints = opts?.skipRevert
		? [...checkpointGroupsTx(tx, refs, reserve, tools), ...derived.checkpoints]
		: [];
	const associations = collectHistoryDeleteAssociations(tx, orphanIds, removedTools, reserve);
	return {
		messageVersion: narrator.messageVersion,
		boundary,
		refs,
		messages,
		allRefs,
		tools,
		derived,
		orphanIds,
		checkpoints,
		associations,
	};
}

/** Every file effect hangs off a tool call (own or delegated). A range with none owns
 * no file history: there is nothing to restore and no principal to require. Kept out of
 * the plan object, whose serialized form is the stale-history check. */
function ownsFileHistory(plan: ReturnType<typeof planMessageRangeDeletion>): boolean {
	return plan.tools.length > 0 || plan.derived.toolCallIds.length > 0;
}

async function deleteMessageRange(
	narratorId: string,
	messageId: string,
	inclusive: boolean,
	opts?: BlockDeleteOptions,
) {
	opts = {
		...opts,
		skipRevert: await resolveNarratorMessageOnlyRevert(
			narratorId,
			opts?.skipRevert,
			!!opts?.revertPlan || (opts?.skipRevert !== true && opts?.scope !== undefined),
		),
	};
	const timingId = generateId();
	const startedAt = new Date().toISOString();
	const context = { timingId, narratorId, messageId, inclusive, skipRevert: !!opts?.skipRevert };
	logger.info("Message history truncation started", { ...context, startedAt });
	const started = performance.now();
	const phaseDurationsMs: Record<string, number> = {};
	let success = false;
	let selectedMessageCount = 0;
	const recordPhase = (phase: string, phaseStarted: number) => {
		phaseDurationsMs[phase] = (phaseDurationsMs[phase] ?? 0) + performance.now() - phaseStarted;
	};
	const measureSync = <T>(phase: string, fn: () => T): T => {
		const phaseStarted = performance.now();
		try {
			return fn();
		} finally {
			recordPhase(phase, phaseStarted);
		}
	};
	const measureAsync = async <T>(phase: string, fn: () => Promise<T>): Promise<T> => {
		const phaseStarted = performance.now();
		try {
			return await fn();
		} finally {
			recordPhase(phase, phaseStarted);
		}
	};
	try {
		let questionHistory: QuestionHistoryResult | undefined;
		const apply = (tx: MessageTx, planned: ReturnType<typeof planMessageRangeDeletion>) => {
			if (planned.refs.length === 0) return;
			measureSync("questions", () => {
				questionHistory = reconcileQuestionHistoryInTransaction(tx, narratorId, {
					deletedMessageIds: planned.refs.map((ref) => ref.messageId),
					derivedDisplayToolIds: planned.derived.displayToolIds,
				});
			});
			measureSync("checkpoints", () =>
				insertFileHistoryCheckpoints(tx, narratorId, planned.checkpoints),
			);
			measureSync("deleteRefs", () =>
				deleteRecipientMessageRefs(tx)
					.where(
						and(
							eq(narratorMessageRefs.narratorId, narratorId),
							inArray(
								narratorMessageRefs.id,
								planned.refs.map((ref) => ref.id),
							),
						),
					)
					.run(),
			);
			measureSync("deleteOrphans", () => deleteOrphanedMessages(tx, planned.orphanIds));
			writeNarratorContextBlobsSync(tx, narratorId, { contextUsageSnapshotJson: null });
			measureSync("updateNarrator", () => {
				bumpMessageVersionSync(tx, narratorId);
				tx.update(narrators)
					.set({
						...(opts?.preserveConversationId ? {} : { apiConversationId: null }),
						updatedAt: new Date().toISOString(),
					})
					.where(eq(narrators.id, narratorId))
					.run();
			});
		};
		await ensureRefsCoverMessage(narratorId, messageId, { signal: opts?.signal });
		const minimum = (tx: Pick<MessageTx, "select">) => {
			const boundary = minimumHistorySeqTx(tx, narratorId, [messageId]);
			if (boundary === null) return null;
			return (
				tx
					.select({ seq: narratorMessageRefs.seq })
					.from(narratorMessageRefs)
					.where(
						and(
							eq(narratorMessageRefs.narratorId, narratorId),
							inclusive
								? gte(narratorMessageRefs.seq, boundary)
								: gt(narratorMessageRefs.seq, boundary),
						),
					)
					.orderBy(narratorMessageRefs.seq)
					.limit(1)
					.get()?.seq ?? null
			);
		};
		const planned = await measureAsync("transaction", () =>
			withPreparedLazyHistoryRewrite(
				narratorId,
				minimum,
				(tx) => {
					const plan = measureSync("plan", () =>
						planMessageRangeDeletion(tx, narratorId, messageId, inclusive, opts),
					);
					// History-only deletion needs no async gap: plan and mutation share this tx.
					// A range with no file history needs no restore, so it commits the same way.
					if (opts?.skipRevert || !ownsFileHistory(plan)) apply(tx, plan);
					return plan;
				},
				opts?.signal,
			),
		);
		selectedMessageCount = planned.refs.length;
		const messageIds = planned.refs.map((ref) => ref.messageId);
		let revertWarnings: RevertWarning[] = [];
		let revertResult: RevertResult | undefined;
		if (!opts?.skipRevert && messageIds.length > 0 && ownsFileHistory(planned)) {
			const version = JSON.stringify(planned);
			const result = await measureAsync("fileRevert", () =>
				revertForDeletedMessages(narratorId, messageIds, opts?.scope, opts),
			);
			assertSnapshotRevertComplete(result);
			try {
				if (opts?.principal) await authorizeRevertHistory(narratorId, opts);
				opts?.signal?.throwIfAborted();
				measureSync("transaction", () =>
					db.transaction((tx) => {
						const current = measureSync("plan", () =>
							planMessageRangeDeletion(tx, narratorId, messageId, inclusive, opts),
						);
						if (JSON.stringify(current) !== version) {
							throw new AppError(
								"Message history changed during deletion; retry the selection",
								409,
								"HISTORY_DELETE_STALE",
							);
						}
						apply(tx, planned);
					}),
				);
			} catch (error) {
				throw snapshotHistoryFailure(result, error);
			}
			revertResult = { ...result, historyCommitted: true };
			revertWarnings = result.warnings ?? [];
		}
		await measureAsync("questionNotifications", () =>
			notifyQuestionHistoryAfterCommit(narratorId, questionHistory),
		);
		// A removed Agent/Task card archives its subagent after the transaction commits.
		if (planned.derived.subagentNarratorIds.length > 0) {
			await measureAsync("archiveSubagents", async () => {
				const { archiveRetiredSubagents } = await import("./subagent-lifecycle");
				await archiveRetiredSubagents(planned.derived.subagentNarratorIds);
			});
		}
		success = true;
		return {
			deletedCount: planned.refs.length,
			deletedMessageIds: messageIds,
			revertWarnings,
			...(revertResult ? { revertResult } : {}),
			...(planned.derived.warnings.length ? { historyWarnings: planned.derived.warnings } : {}),
			...(planned.derived.subagentNarratorIds.length
				? { archivedSubagentIds: planned.derived.subagentNarratorIds }
				: {}),
		};
	} finally {
		const round = (ms: number) => Math.round(ms * 100) / 100;
		const durationMs = round(performance.now() - started);
		const log = durationMs >= 100 || !success ? logger.warn : logger.info;
		log("Message history truncation completed", {
			...context,
			startedAt,
			durationMs,
			success,
			selectedMessageCount,
			// Transaction and revertCommit contain their child phases; do not sum them.
			phaseDurationsMs: Object.fromEntries(
				Object.entries(phaseDurationsMs).map(([phase, ms]) => [phase, round(ms)]),
			),
		});
	}
}

function insertFileHistoryCheckpoints(
	tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
	narratorId: string,
	groups: FileHistoryCheckpointGroup[],
): void {
	for (const group of groups) {
		if (group.toolCalls.length === 0) continue;
		const checkpointId = generateId();
		insertEnvelope(tx, {
			id: checkpointId,
			narratorId,
			role: "disp",
			...newEnvelopeColumns(narratorId),
			contentJson: [{ type: "file_history_checkpoint" }],
			contextCharsJson: { segments: [] },
			contentText: null,
			createdAt: new Date().toISOString(),
		});
		tx.insert(narratorMessageRefs)
			.values({
				id: generateId(),
				narratorId,
				messageId: checkpointId,
				seq: group.seq,
				// A non-null segmentCompactId keeps this internal state out of all
				// normal message/model queries without a schema migration.
				segmentCompactId: checkpointId,
			})
			.run();
		const clones = group.toolCalls.map((toolCall) => ({ from: toolCall.id, to: generateId() }));
		tx.insert(narratorToolCalls)
			.values(
				group.toolCalls.map((toolCall, index) => ({
					...toolCall,
					id: clones[index].to,
					narratorId,
					messageId: checkpointId,
					toolUseId: generateId(),
					executionOriginToolCallId: toolCall.executionOriginToolCallId ?? toolCall.id,
					isFileHistoryCheckpoint: true,
				})),
			)
			.run();
		copyToolOutputsSync(tx, clones);
	}
}

/** Attach narrator_message_refs.seq so clients can sort across paginated pages. */
function attachMessageSeqs<T extends { id: string }>(
	messages: T[],
	seqMap: Map<string, number>,
): void {
	for (const msg of messages) {
		const seq = seqMap.get(msg.id);
		if (seq != null) {
			(msg as T & { seq?: number }).seq = seq;
		}
	}
}

/**
 * Build a tree from a flat array of messages.
 * Messages with parentToolUseId are nested under the message whose
 * toolCalls contains the matching toolUseId.
 */
// dynamic JSON structure
function buildMessageTree(flatMessages: any[]): any[] {
	// dynamic JSON structure
	const cloned = flatMessages.map((msg) => ({ ...msg, children: [] as any[] }));
	// dynamic JSON structure
	const toolUseIdToMsg = new Map<string, any>();
	for (const msg of cloned) {
		if (msg.toolCalls) {
			for (const tc of msg.toolCalls) {
				toolUseIdToMsg.set(tc.toolUseId, msg);
			}
		}
	}
	// dynamic JSON structure
	const topLevel: any[] = [];
	for (const msg of cloned) {
		if (msg.parentToolUseId && toolUseIdToMsg.has(msg.parentToolUseId)) {
			toolUseIdToMsg.get(msg.parentToolUseId).children.push(msg);
		} else if (!msg.parentToolUseId) {
			topLevel.push(msg);
		}
	}
	return topLevel;
}

/** Collect all toolUseIds from a set of messages (for iterative child fetching) */
// dynamic JSON structure
function collectToolUseIds(messages: any[]): string[] {
	const ids: string[] = [];
	for (const msg of messages) {
		if (msg.toolCalls) {
			for (const tc of msg.toolCalls) {
				ids.push(tc.toolUseId);
			}
		}
	}
	return ids;
}

/** Tool names that spawn subagents (whose child messages form a subagent tree). */
const SUBAGENT_TOOL_NAMES = new Set(["Agent", "Task", "Send"]);

/**
 * Collect toolUseIds of only subagent-spawning tool calls (Agent/Task/Send).
 * These are the ones whose children may be omitted + lazy-loaded; children of
 * any other tool call (rare/legacy) are always inlined.
 */
// dynamic JSON structure
function collectSubagentToolUseIds(messages: any[]): string[] {
	const ids: string[] = [];
	for (const msg of messages) {
		if (!msg.toolCalls) continue;
		for (const tc of msg.toolCalls) {
			if (SUBAGENT_TOOL_NAMES.has(tc.toolName)) ids.push(tc.toolUseId);
		}
	}
	return ids;
}

function upsertCursorChildAnchor(
	anchors: Map<string, CatchUpChildAnchor>,
	anchor: CatchUpChildAnchor,
): void {
	if (!anchor.parentToolUseId) return;
	const existing = anchors.get(anchor.parentToolUseId);
	anchors.delete(anchor.parentToolUseId);
	anchors.set(anchor.parentToolUseId, {
		parentToolUseId: anchor.parentToolUseId,
		narratorId: anchor.narratorId ?? existing?.narratorId,
		lastMessageId: anchor.lastMessageId ?? existing?.lastMessageId,
	});
}

function trimCursorChildAnchors(anchors: Map<string, CatchUpChildAnchor>): CatchUpChildAnchor[] {
	return [...anchors.values()].slice(-MAX_CATCH_UP_CHILD_ANCHORS);
}

type CatchUpCursorMessage = {
	id?: string;
	narratorId?: string;
	parentToolUseId?: string | null;
	toolCalls?: Array<{ toolUseId: string; toolName?: string }> | null;
};

function collectCursorToolUseIds(message: CatchUpCursorMessage): string[] {
	return message.toolCalls?.map((toolCall) => toolCall.toolUseId).filter(Boolean) ?? [];
}

function buildCatchUpCursor(params: {
	parentLastMessageId?: string;
	baseChildAnchors: CatchUpChildAnchor[];
	topMessages: CatchUpCursorMessage[];
	childMessages: CatchUpCursorMessage[];
}): CatchUpCursor {
	const anchors = new Map<string, CatchUpChildAnchor>();
	for (const anchor of params.baseChildAnchors) {
		upsertCursorChildAnchor(anchors, anchor);
	}
	for (const top of params.topMessages) {
		for (const toolUseId of collectCursorToolUseIds(top)) {
			upsertCursorChildAnchor(anchors, { parentToolUseId: toolUseId });
		}
	}
	for (const child of params.childMessages) {
		if (!child.parentToolUseId || !child.id) continue;
		upsertCursorChildAnchor(anchors, {
			parentToolUseId: child.parentToolUseId,
			narratorId: child.narratorId,
			lastMessageId: child.id,
		});
	}
	return {
		parentLastMessageId: params.parentLastMessageId,
		childAnchors: trimCursorChildAnchors(anchors),
	};
}

type ResolvedChildAnchor = CatchUpChildAnchor & { seq: number; narratorId: string };

async function resolveCatchUpChildAnchors(
	parentNarratorId: string,
	anchors: CatchUpChildAnchor[],
): Promise<{
	messageAnchors: Map<string, ResolvedChildAnchor>;
	subagentAnchors: Map<string, CatchUpChildAnchor>;
}> {
	const scope = db.transaction(
		(tx) =>
			resolveAggregateScopeTx(
				tx,
				parentNarratorId,
				anchors.map((anchor) => anchor.parentToolUseId),
			),
		{ behavior: "deferred" },
	);
	const messageAnchors = new Map<string, ResolvedChildAnchor>();
	const subagentAnchors = new Map<string, CatchUpChildAnchor>();
	for (const anchor of anchors) {
		const parent = scope.parents.get(anchor.parentToolUseId);
		if (!parent) continue;
		if (SUBAGENT_TOOL_NAMES.has(parent.toolName)) {
			subagentAnchors.set(anchor.parentToolUseId, { parentToolUseId: anchor.parentToolUseId });
			continue;
		}
		const rows = scope.inlineRows.filter((row) => row.parentToolUseId === anchor.parentToolUseId);
		const last = anchor.lastMessageId
			? rows.find((row) => row.id === anchor.lastMessageId)
			: undefined;
		if (anchor.lastMessageId && !last) continue;
		if (
			anchor.narratorId &&
			anchor.narratorId !== parentNarratorId &&
			!rows.some((row) => row.narratorId === anchor.narratorId)
		)
			continue;
		const seq = last?.seq ?? -1;
		const existing = messageAnchors.get(anchor.parentToolUseId);
		if (!existing || seq >= existing.seq) {
			messageAnchors.set(anchor.parentToolUseId, {
				parentToolUseId: anchor.parentToolUseId,
				// Cursor narratorId is a display hint, not authority over a ref stream.
				narratorId: parentNarratorId,
				lastMessageId: last?.id,
				seq,
			});
		}
	}
	return { messageAnchors, subagentAnchors };
}

function childCatchUpCondition(anchor: ResolvedChildAnchor): SQL<unknown> {
	return and(
		gt(narratorMessageRefs.seq, anchor.seq),
		eq(narratorMessages.parentToolUseId, anchor.parentToolUseId),
	) as SQL<unknown>;
}

/**
 * True when a visible top-level row of this narrator was written after the
 * catch-up anchor but sits below it in seq order.
 *
 * New rows normally take the next seq, so anything written after the anchor
 * sorts after it. A row written later that still sorts before it was placed
 * mid-history by `claimShiftInsertSlot` (a compact marker at its boundary, a
 * custom compact before a chosen message). `getMessagesAfter` only replays
 * `seq > anchor`, so the client cannot learn about such a row from a delta.
 *
 * A client that already received the marker live, and still names an older
 * anchor, also matches; it pays one full reload, which is always correct. The
 * scan is bounded by `idx_messages_narrator` to the rows written since the
 * anchor, i.e. what changed while the client was away.
 */
async function hasRowInsertedBelowAnchor(
	narratorId: string,
	anchor: { seq: number; createdAt: string; ownTurn: SQL | undefined },
): Promise<boolean> {
	const conditions = [
		eq(narratorMessages.narratorId, narratorId),
		gt(narratorMessages.createdAt, anchor.createdAt),
		eq(narratorMessageRefs.narratorId, narratorId),
		lt(narratorMessageRefs.seq, anchor.seq),
		isNull(narratorMessageRefs.segmentCompactId),
	];
	if (anchor.ownTurn) conditions.push(anchor.ownTurn);
	// CROSS JOIN keeps messages as the outer loop: SQLite seeks the rows written
	// since the anchor on `(narrator_id, created_at)`, then each one's ref by
	// `idx_narrator_refs_unique`. Without it, an un-analyzed database can start
	// from `idx_narrator_refs_seq` and walk every ref below the anchor.
	const rows = await db
		.select({ seq: narratorMessageRefs.seq })
		.from(narratorMessages)
		.crossJoin(narratorMessageRefs)
		.where(and(eq(narratorMessageRefs.messageId, narratorMessages.id), ...conditions))
		.limit(1);
	return rows.length > 0;
}

function combineOrConditions(conditions: SQL<unknown>[]): SQL<unknown> | undefined {
	if (conditions.length === 0) return undefined;
	if (conditions.length === 1) return conditions[0];
	return or(...conditions);
}

// ── Truncation & enrichment helpers (exported) ─────────────────────────────

/**
 * Truncate a tool payload FIELD BY FIELD, capping every oversized string leaf at
 * `maxLen` while leaving the object structure and short fields intact.
 *
 * This used to wrap the whole value (`JSON.stringify` → slice → `{_truncated,
 * preview}`), which dropped `_metadata` (so every structured card degraded to a
 * JSON dump), made `_text` unreadable, and forced header fields through a
 * hand-maintained `_hints` whitelist. See `@shared/pretext-layout/tool-io-projection`
 * for the full rationale.
 *
 * `maxLen` stays REQUIRED and keeps its 2000 default: the WS broadcast channels
 * and the exact-layout page want very different budgets, and an ambient default
 * is how a high-frequency channel silently inflates.
 */
// dynamic JSON structure
export function truncateJson(val: any, maxLen: number = DEFAULT_TOOL_IO_BUDGET): any {
	if (val === null || val === undefined) return val;
	// A small (broadcast) budget must not be overridden by the larger markdown
	// budget; only the exact-layout path opts into that (see EXACT_TOOL_IO_BUDGET).
	return projectToolIO(val, { leafBudget: maxLen, markdownBudget: maxLen });
}

/**
 * Default per-leaf budget (chars) for every path except the exact-layout page.
 *
 * Deliberately unchanged from the legacy value: WS broadcasts run on every
 * `tool_completed`, and CLAUDE.md requires high-frequency output to stay bounded.
 */
export const DEFAULT_TOOL_IO_BUDGET: number = TOOL_IO_BUDGETS.broadcastLeaf;

/**
 * Per-leaf budget (chars) for the exact-layout (`getPretextDocumentPage`) path.
 *
 * Chosen for CONTENT SUFFICIENCY, not height correctness: the vlist's largest
 * non-plan detail cap is 400px ≈ 26 lines ≈ 2600 chars, so 2000 could not fill
 * the box the card already reserved. Height correctness comes from the measure
 * layer's cap clamp, which is budget-independent.
 */
export const EXACT_TOOL_IO_BUDGET = TOOL_IO_BUDGETS.leaf;

/** Tool names whose inputJson/outputJson should never be truncated in message lists */
const SKIP_TRUNCATE_TOOLS = new Set(["ExitPlanMode"]);

/**
 * Tool names whose inputJson should not be truncated. OutlineEdit's input is the markdown it
 * writes, bounded by the tool (200 edits, 256 KiB of text), and its card renders it whole.
 * Canvas `render` carries the UI itself in `source` (schema-capped at 12K chars): a truncated
 * leaf is not markup, so the finished card would drop the UI and show the model-facing output.
 */
const SKIP_INPUT_TRUNCATE_TOOLS = new Set([
	"Agent",
	"Task",
	"Send",
	OUTLINE_EDIT_TOOL,
	...CANVAS_TOOL_NAMES,
]);

const SPEC_TASKS_URI = "spec://tasks.json";

/**
 * Whether a tool call is a Write/Edit on the Dynamic Spec task queue
 * (spec://tasks.json). Its input must stay untruncated so the client can render
 * the custom task-list card (SpecTasksDetail) during every phase — including the
 * pending taskReflection window, before the completed output carries the parsed
 * task metadata. tasks.json is small by design, so keeping the full input is cheap.
 */
// dynamic JSON structure
function isSpecTasksInput(toolName: string, input: any): boolean {
	if (toolName !== "Write" && toolName !== "Edit") return false;
	if (!input || typeof input !== "object") return false;
	const filePath = input.file_path ?? input.filePath ?? input.path;
	return filePath === SPEC_TASKS_URI;
}

/**
 * Recursively project inputJson/outputJson of every tool call in a message tree.
 *
 * `maxLen` is the PER-LEAF budget and keeps the conservative 2000 default: most
 * call sites are WS broadcasts or other collapsed summaries, and only
 * `getPretextDocumentPage` drives the vlist's exact measurement — so the one
 * caller that wants a larger budget opts in explicitly rather than every other
 * caller inheriting an inflated default.
 */
/** Display/model projection only: never use this selector as execution authority. */
export function latestToolCallAttempts<
	T extends {
		toolUseId: string;
		executionAttempt?: number | null;
		createdAt?: string | null;
		id?: string;
	},
>(toolCalls: readonly T[]): T[] {
	const selected = new Map<string, T>();
	for (const row of toolCalls) {
		const previous = selected.get(row.toolUseId);
		if (
			!previous ||
			(row.executionAttempt ?? 0) > (previous.executionAttempt ?? 0) ||
			((row.executionAttempt ?? 0) === (previous.executionAttempt ?? 0) &&
				((row.createdAt ?? "") > (previous.createdAt ?? "") ||
					(row.createdAt === previous.createdAt && (row.id ?? "") > (previous.id ?? ""))))
		) {
			selected.set(row.toolUseId, row);
		}
	}
	return [...selected.values()];
}

// dynamic JSON structure
export function truncateToolIO(tree: any[], maxLen = DEFAULT_TOOL_IO_BUDGET): any[] {
	return tree.map((msg) => {
		const toolCalls = msg.toolCalls ? latestToolCallAttempts(msg.toolCalls) : msg.toolCalls;
		return {
			...msg,
			// Display-only projection; the DB row and model-history snapshots stay intact.
			...(Array.isArray(msg.contentJson)
				? {
						contentJson: msg.contentJson.map((block: { type?: string } | null) =>
							block?.type === "file_reference"
								? fileReferenceDisplay(block as FileReferenceDisplay)
								: block,
						),
					}
				: {}),
			// dynamic JSON structure
			toolCalls: toolCalls?.map((tc: any) => {
				if (isClearedToolOutput(tc.outputJson))
					return toolCallWithExecutionTargets({ ...tc, inputJson: null });
				const withExecutionTargets = toolCallWithExecutionTargets(tc);
				if (SKIP_TRUNCATE_TOOLS.has(tc.toolName)) return withExecutionTargets;
				const skipInput =
					SKIP_INPUT_TRUNCATE_TOOLS.has(tc.toolName) || isSpecTasksInput(tc.toolName, tc.inputJson);
				return {
					...withExecutionTargets,
					inputJson: skipInput ? tc.inputJson : truncateJson(tc.inputJson, maxLen),
					outputJson: truncateJson(tc.outputJson, maxLen),
				};
			}),
			children: msg.children?.length ? truncateToolIO(msg.children, maxLen) : msg.children,
		};
	});
}

// dynamic JSON structure
export function enrichToolUseBlocks(tree: any[]): any[] {
	return tree.map((original) => {
		const msg = original.toolCalls?.some((tc: { outputJson?: unknown }) =>
			isClearedToolOutput(tc.outputJson),
		)
			? {
					...original,
					toolCalls: original.toolCalls.map((tc: { inputJson?: unknown; outputJson?: unknown }) =>
						isClearedToolOutput(tc.outputJson) ? { ...tc, inputJson: null } : tc,
					),
				}
			: original;
		if (!msg.toolCalls?.length || !Array.isArray(msg.contentJson)) {
			return msg.children?.length ? { ...msg, children: enrichToolUseBlocks(msg.children) } : msg;
		}
		// dynamic JSON structure
		const tcMap = new Map<string, any>(
			latestToolCallAttempts(msg.toolCalls).map((tc) => [tc.toolUseId, tc]),
		);
		// dynamic JSON structure
		const enrichedContent = msg.contentJson.map((block: any) => {
			if (block.type !== "tool_use") return block;
			const tc = tcMap.get(block.id);
			if (!tc) return block;
			const outputJson = tc.outputJson;
			const _metadata =
				outputJson && typeof outputJson === "object" && !Array.isArray(outputJson)
					? outputJson._metadata
					: undefined;
			return {
				...block,
				input: isClearedToolOutput(tc.outputJson) ? {} : block.input,
				inputJson: isClearedToolOutput(tc.outputJson) ? null : (tc.inputJson ?? block.input),
				outputJson: tc.outputJson,
				status: tc.status,
				executionAttempt: tc.executionAttempt,
				durationMs: tc.durationMs,
				streamStartedAt: tc.streamStartedAt,
				streamCompletedAt: tc.streamCompletedAt,
				permissionStartedAt: tc.permissionStartedAt,
				executionStartedAt: tc.executionStartedAt,
				// Exact-history pages drop toolCalls after enrichment. Copy only this
				// selected attempt's frozen facts, overwriting any stale block snapshot.
				executionDeviceId: tc.executionDeviceId,
				executionCwd: tc.executionCwd,
				resolvedFilePath: tc.resolvedFilePath,
				executionTarget: tc.executionTarget,
				executionTargets: tc.executionTargets,
				deviceSelectionSource: tc.deviceSelectionSource,
				completedAt: tc.completedAt,
				errorMessage: tc.errorMessage,
				permissionDecisionReason: tc.permissionDecisionReason,
				permissionDenyMessage: tc.permissionDenyMessage,
				permissionSuggestions: tc.permissionSuggestions,
				permissionDecidedAt: tc.permissionDecidedAt,
				permissionDecidedBy: tc.permissionDecidedBy,
				tcId: tc.id,
				tcCreatedAt: tc.createdAt,
				...(tc._subagentActivity ? { _subagentActivity: tc._subagentActivity } : {}),
				...(_metadata && { _metadata }),
				...(tc.scriptCallsOmitted && { _scriptCallsOmitted: tc.scriptCallsOmitted }),
			};
		});
		return {
			...msg,
			contentJson: enrichedContent,
			children: msg.children?.length ? enrichToolUseBlocks(msg.children) : msg.children,
		};
	});
}

/**
 * Drop the `toolCalls` relation array from an already-ENRICHED message tree.
 *
 * WHY THIS IS SAFE — and why it must run only after `enrichToolUseBlocks`.
 *
 * The wire payload used to carry every tool call twice: once as the relation row
 * in `toolCalls[]`, and once copied onto its `tool_use` block by
 * `enrichToolUseBlocks`. Measured on real narrators the array was ~33% of the
 * exact-layout page (98KB of 283KB, 151KB of 458KB), of which the duplicated
 * `outputJson` alone was 11-15%.
 *
 * The renderer never needs the array on this path. `segmentMessages`
 * (frontend/components/narrator/message/message-segments.ts) builds each `ToolCallData`
 * as `block.<field> ?? tc?.<field>` for every field it reads — the block is
 * always preferred and the row is only a fallback — and `enrichToolUseBlocks`
 * writes all of those fields onto the block (with `id`/`createdAt` landing as
 * `tcId`/`tcCreatedAt`, which is exactly where `segmentMessages` looks for them).
 * Verified empirically over 157 matched tool_use/toolCall pairs across the four
 * largest narrators: no field present on a row was ever missing from its block.
 *
 * HEIGHT NEUTRALITY: measurement reads only the `ToolCallData` that
 * `segmentMessages` produces, and that object is byte-identical whether or not
 * the fallback array was present — so no measured height can move. This is a
 * transport-only projection, which is why it is confined to the one endpoint
 * whose consumer is the vlist loader rather than applied in `truncateToolIO`
 * (whose other call sites include WS broadcasts, where the array is NOT
 * redundant).
 *
 * `toolCalls` is replaced with `[]` rather than deleted: `segmentMessages` and
 * several call sites do `msg.toolCalls?.find(...)` / `Array.isArray(msg.toolCalls)`,
 * and an empty array keeps every one of those a well-typed no-op.
 *
 * Calls a script made stay: they have no block of their own to be copied onto.
 */
// dynamic JSON structure
export function stripRedundantToolCallRows(tree: any[]): any[] {
	return tree.map((msg) => {
		const hasRows = Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0;
		const children = msg.children?.length ? stripRedundantToolCallRows(msg.children) : msg.children;
		if (!hasRows) return children === msg.children ? msg : { ...msg, children };
		return {
			...msg,
			toolCalls: msg.toolCalls.filter((tc: { scriptToolCallId?: string }) => tc.scriptToolCallId),
			children,
		};
	});
}

/**
 * Drop `providerMetadata` from every content block for transport.
 *
 * WHAT IT IS. `providerMetadata` (shared/agent-protocol/types.ts —
 * `ReasoningProviderMetadata`) is purely REPLAY state: every field exists so the
 * server can echo a reasoning block back to the upstream that minted it, and none
 * of them is displayable.
 *
 *   openai.reasoningEncryptedContent  opaque ciphertext, replayed as
 *                                     `encrypted_content`
 *   openai.itemId                     Responses API reasoning item id
 *   anthropic.signature               thinking-block signature, must be echoed
 *   gemini.thoughtSignature           ditto, or the next turn 400s
 *   signatureSource                   which upstream minted the signature
 *
 * `openai-provider.ts` is its only reader, and
 * they read it from the DATABASE when replaying history — never from anything the
 * browser sent back. The frontend has no API that returns a message body to the
 * server (edit / retry / fork all address messages by id), so removing it from a
 * read response cannot affect continuation.
 *
 * WHY IT IS WORTH REMOVING. Measured over the six largest narrators' first
 * screens: 254KB across 98 blocks, 10.9% of 2331KB. The ciphertext dominates
 * (212KB) but `anthropic.signature` is another 33KB, so eliding only the
 * ciphertext — the previous version of this function — left a third of the weight
 * on the wire for no reason.
 *
 * THE ONE BIT THAT MUST SURVIVE. Presence of a ciphertext is a display input even
 * though its content is not: `hasEncryptedReasoningMetadata`
 * (shared/pretext-layout/reasoning-segments.ts) tests
 * `typeof encrypted === "string" && encrypted.length > 0`, and
 * `getReasoningEncryptionState` turns that into `"only"` / `"partial"`, which
 * `MessageBubble` renders as a lock-icon placeholder and substitutes for the empty
 * reasoning text. A bare deletion would silently flip that state to `"none"`,
 * removing a rendered row. So the projection replaces the whole object with
 * `{ hasEncryptedReasoning: true }` on exactly the blocks that had one, and
 * `hasEncryptedReasoningMetadata` accepts that flag as an equivalent signal.
 *
 * The vlist adapter never reads `providerMetadata` at all (it derives a reasoning
 * row from `thinking`/`text`), so on the exact path this is height-neutral by
 * construction; the flag is what keeps it height-neutral for the collapsed
 * summary paths too. Both are pinned by tests.
 *
 * Transport-only, and confined to the exact-layout page for the same reason
 * `stripRedundantToolCallRows` is: the real value must survive on every path that
 * feeds history back to a provider.
 */
// dynamic JSON structure
export function stripProviderMetadata(tree: any[]): any[] {
	// dynamic JSON structure
	const stripBlock = (block: any) => {
		const providerMetadata = block?.providerMetadata;
		if (!providerMetadata || typeof providerMetadata !== "object") return block;
		if (
			providerMetadata.hasEncryptedReasoning === true &&
			Object.keys(providerMetadata).length === 1
		)
			return block;
		const hadEncrypted =
			providerMetadata.hasEncryptedReasoning === true ||
			Object.values(providerMetadata as Record<string, unknown>).some((metadata) => {
				if (!metadata || typeof metadata !== "object") return false;
				const encrypted = (metadata as Record<string, unknown>).reasoningEncryptedContent;
				return typeof encrypted === "string" && encrypted.length > 0;
			});
		const { providerMetadata: _dropped, ...rest } = block;
		return hadEncrypted ? { ...rest, providerMetadata: { hasEncryptedReasoning: true } } : rest;
	};

	return tree.map((msg) => {
		const blocks = Array.isArray(msg.contentJson) ? msg.contentJson : null;
		const children = msg.children?.length ? stripProviderMetadata(msg.children) : msg.children;
		if (!blocks) return children === msg.children ? msg : { ...msg, children };
		let changed = false;
		const contentJson = blocks.map((block: unknown) => {
			const next = stripBlock(block);
			if (next !== block) changed = true;
			return next;
		});
		if (!changed) return children === msg.children ? msg : { ...msg, children };
		return { ...msg, contentJson, children };
	});
}

export interface SubagentActivityToolCallTiming {
	streamStartedAt?: string | number | null;
	permissionStartedAt?: string | number | null;
	executionStartedAt?: string | number | null;
	completedAt?: string | number | null;
	durationMs?: number | null;
}

export interface SubagentActivityToolCall {
	toolCallId: string | null;
	executionAttempt?: number;
	toolUseId: string;
	toolName: string;
	status: string;
	createdAt: string | null;
	timing: SubagentActivityToolCallTiming | null;
	/**
	 * Whitelisted short input keys for the row label (Bash's `description`, a file
	 * tool's `file_path`, ...). Absent when the input had none, was unparseable, or
	 * exceeded the size guard — the row then falls back to the bare tool name.
	 */
	inputSummary?: SubagentToolInputSummary;
}

export interface SubagentActivity {
	subagentNarratorId: string | null;
	model: string | null;
	/** Effective tier used by the subagent, including the global default when stored override is null. */
	reasoningEffort: string | null;
	/** Last run's follow/fallback decision for `__parent__` children; absent when unknown. */
	modelInheritance?: SubagentModelInheritance;
	latestToolCalls: SubagentActivityToolCall[];
	/**
	 * Files this subagent changed, with cumulative line churn.
	 *
	 * A subagent has its own narrator record, so nothing else on the parent's card
	 * could show what its child wrote to disk. Aggregated ONCE for every card on the
	 * page (see `getFileChangesBySubagent`) rather than per card.
	 *
	 * Absent when the subagent changed nothing, so the common payload keeps its
	 * previous size. Height-AFFECTING on the client: the card lists these rows.
	 */
	fileChanges?: SubagentFileChanges;
	/**
	 * The helpers this subagent launched itself (its one nested level), so the card on the
	 * primary's page shows them and which one waits for a person. Absent when it has none.
	 * Height-AFFECTING on the client: the card lists these rows.
	 */
	nested?: SubagentNestedSummary;
}

export interface SubagentActivityCatchUp {
	parentToolUseId: string;
	activity: SubagentActivity;
}

export type SubagentActivitySnapshot = SubagentActivityCatchUp[];

interface SubagentActivityOwner {
	parentToolUseId: string;
	subagentNarratorId: string;
	model: string | null;
	reasoningEffort: string | null;
}

/**
 * Latest tool calls of each narrator, oldest first, as short summary rows — the
 * dashboard activity cards' snapshot. Same bounded projection as a subagent
 * card's recent calls: never reads `input_json` or outputs into JS.
 */
/**
 * The newest tool rows of each narrator, for activity cards. On SQLite this runs in a
 * database read worker: a WebSocket subscription can ask for a hundred narrators at
 * once, and running one query per narrator on the main thread held it for seconds.
 */
export function loadRecentToolCallActivity(
	narratorIds: string[],
	limit: number,
	signal?: AbortSignal,
): Promise<Map<string, SubagentActivityToolCall[]>> {
	return loadHistorySubagentToolCalls(narratorIds, signal, undefined, limit);
}

async function loadLatestSubagentToolCalls(
	narratorIds: string[],
	limit = SUBAGENT_ACTIVITY_LIMIT,
): Promise<Map<string, SubagentActivityToolCall[]>> {
	const result = new Map<string, SubagentActivityToolCall[]>();
	const uniqueNarratorIds = [...new Set(narratorIds)];
	if (uniqueNarratorIds.length === 0) return result;

	const rowsByNarrator = await Promise.all(
		uniqueNarratorIds.map(async (narratorId) => {
			const rows = await db
				.select({
					toolCallId: narratorToolCalls.id,
					executionAttempt: narratorToolCalls.executionAttempt,
					toolUseId: narratorToolCalls.toolUseId,
					toolName: narratorToolCalls.toolName,
					status: narratorToolCalls.status,
					createdAt: narratorToolCalls.createdAt,
					streamStartedAt: narratorToolCalls.streamStartedAt,
					streamCompletedAt: narratorToolCalls.streamCompletedAt,
					permissionStartedAt: narratorToolCalls.permissionStartedAt,
					executionStartedAt: narratorToolCalls.executionStartedAt,
					completedAt: narratorToolCalls.completedAt,
					durationMs: narratorToolCalls.durationMs,
					// Short whitelisted input keys only — never the `input_json` blob.
					inputSummary: sql<string | null>`${sql.raw(SUBAGENT_ACTIVITY_SUMMARY_SQL)}`,
				})
				.from(narratorToolCalls)
				.where(
					and(
						eq(narratorToolCalls.narratorId, narratorId),
						eq(narratorToolCalls.isFileHistoryCheckpoint, false),
						toolMessageRefExists(narratorId),
					),
				)
				.orderBy(desc(narratorToolCalls.createdAt), desc(narratorToolCalls.id))
				.limit(limit);
			return { narratorId, rows: rows.reverse() };
		}),
	);

	for (const { narratorId, rows } of rowsByNarrator) {
		result.set(narratorId, rows.map(projectActivityRow));
	}
	return result;
}

async function loadHistorySubagentToolCalls(
	narratorIds: string[],
	signal?: AbortSignal,
	deadlineAt?: number,
	limit = SUBAGENT_ACTIVITY_LIMIT,
): Promise<Map<string, SubagentActivityToolCall[]>> {
	if (!narratorIds.length) return new Map();
	assertDisplayReadActive(signal, deadlineAt);
	const { sqlite, activeDatabaseBackend } = modelHistoryDatabase;
	if (
		activeDatabaseBackend === "postgres" ||
		(process.env.NODE_ENV === "test" && sqlite.filename === ":memory:")
	)
		return loadLatestSubagentToolCalls(narratorIds, limit);
	if (!sqlite.filename || sqlite.filename === ":memory:" || sqlite.inTransaction)
		throw new WorkersUnavailableError("requires_committed_file");
	const rows = await runReadTask<SubagentActivityRows>(
		sqlite.filename,
		{ kind: "subagentActivity", narratorIds, limit },
		{ signal, timeoutMs: deadlineAt === undefined ? 15_000 : Math.max(1, deadlineAt - Date.now()) },
	);
	assertDisplayReadActive(signal, deadlineAt);
	return new Map(rows);
}

async function buildSubagentActivities(
	owners: SubagentActivityOwner[],
	expectedToolUseIds: string[] = [],
	signal?: AbortSignal,
	deadlineAt?: number,
): Promise<Map<string, SubagentActivity>> {
	const activities = new Map<string, SubagentActivity>();
	for (const toolUseId of expectedToolUseIds) {
		activities.set(toolUseId, {
			subagentNarratorId: null,
			model: null,
			reasoningEffort: null,
			latestToolCalls: [],
		});
	}
	const narratorIds = [...new Set(owners.map((owner) => owner.subagentNarratorId))];
	const currentOptions = await getCurrentSubagentFileChangeOptions(narratorIds, undefined, {
		signal,
		deadlineAt,
	});
	// One aggregate for EVERY card on the page. A per-card query here would turn
	// opening a session with a dozen Agent calls into a query storm on a list path.
	const fileChangesByNarrator = await getFileChangesBySubagent(narratorIds, currentOptions);
	// Same one-aggregate rule for the nested level: one bounded read for every card.
	const nestedByNarrator = await loadNestedSubagentSummaries(narratorIds);
	const toolCallsByNarrator = await loadHistorySubagentToolCalls(narratorIds, signal, deadlineAt);
	for (const owner of owners) {
		// An old or currently unsourced selection must not prevent opening history.
		// Inspect the configured target without running routing for every activity card.
		const target =
			owner.model && !owner.reasoningEffort ? configuredModelSelection(owner.model) : null;
		const profile =
			target?.kind === "auto" ? target.modelId : target && formatModelSelection(target);
		const provider = target?.kind === "legacy" ? resolveProvider(target.model) : undefined;
		const effectiveReasoningEffort =
			owner.reasoningEffort ??
			(profile ? resolveDefaultReasoningEffort(provider, profile) : undefined);
		// In-memory read of the last run's decision; resolving traits per card here
		// would turn a history page into a query storm.
		const modelInheritance =
			owner.model === FOLLOW_PARENT_MODEL
				? getRecentSubagentModelInheritance(owner.subagentNarratorId)
				: undefined;
		activities.set(owner.parentToolUseId, {
			subagentNarratorId: owner.subagentNarratorId,
			model: owner.model,
			reasoningEffort: effectiveReasoningEffort ?? null,
			...(modelInheritance ? { modelInheritance } : {}),
			latestToolCalls: toolCallsByNarrator.get(owner.subagentNarratorId) ?? [],
			// Omitted (not an empty aggregate) when the child changed nothing, so a card
			// that has no files to show carries no extra payload.
			...(fileChangesByNarrator.has(owner.subagentNarratorId)
				? { fileChanges: fileChangesByNarrator.get(owner.subagentNarratorId) }
				: {}),
			...(nestedByNarrator.has(owner.subagentNarratorId)
				? { nested: nestedByNarrator.get(owner.subagentNarratorId) }
				: {}),
		});
	}
	return activities;
}

const AGGREGATE_METADATA_LIMIT = MAX_HISTORY_TOOLS;

// The public 409 is also used for revoked references and ambiguous scopes.
// Only an actual admission failure may shorten a window or produce a local stub.
class HistoryBudgetError extends AppError {
	constructor() {
		super(
			"History aggregation exceeds its safety budget; request a smaller history window.",
			409,
			"HISTORY_AGGREGATE_UNAVAILABLE",
		);
	}
}
const AGGREGATE_BODY_BYTE_LIMIT = 4 * 1024 * 1024;
// Recovery scan thresholds: a message is "oversized" when it alone is likely to
// break the aggregate budget above. Aligned with the per-response tool-call cap.
const HISTORY_RECOVERY_TOOL_COUNT = 32;
const HISTORY_RECOVERY_BYTE_SIZE = 1024 * 1024;
const HISTORY_RECOVERY_CANDIDATES = 10;

function assertAggregateBudget(rows: number, bytes = 0): void {
	if (rows > AGGREGATE_METADATA_LIMIT || bytes > AGGREGATE_BODY_BYTE_LIMIT) {
		throw new HistoryBudgetError();
	}
}

/**
 * Resolve provider groups from real caller refs. No caller-supplied narrator ID
 * or matching parentToolUseId can authorize a child. Enumerate bounded metadata
 * before deciding uniqueness: an omitted tail cannot prove a group has one owner.
 */
function resolveAggregateScopeTx(tx: MessageTx, narratorId: string, toolUseIds: string[]) {
	const ids = [...new Set(toolUseIds)];
	assertAggregateBudget(ids.length);
	const parentRows =
		ids.length > 0
			? tx
					.select({
						...historyToolMetadataColumns,
						executionIdentityVersion: narratorToolCalls.executionIdentityVersion,
						executionAttempt: narratorToolCalls.executionAttempt,
						executionSegmentId: narratorToolCalls.executionSegmentId,
						executionStartedAt: narratorToolCalls.executionStartedAt,
						createdAt: narratorToolCalls.createdAt,
						completedAt: narratorToolCalls.completedAt,
						callerSeq: sql<
							number | null
						>`(SELECT aggregate_ref.seq FROM narrator_message_refs aggregate_ref
			WHERE aggregate_ref.narrator_id = ${narratorId}
			AND aggregate_ref.message_id = narrator_tool_calls.message_id
			AND aggregate_ref.segment_compact_id IS NULL)`,
					})
					.from(narratorToolCalls)
					.where(
						and(
							inArray(narratorToolCalls.toolUseId, ids),
							eq(narratorToolCalls.isFileHistoryCheckpoint, false),
							sql`EXISTS (SELECT 1 FROM narrator_message_refs aggregate_ref
								WHERE aggregate_ref.narrator_id = ${narratorId}
								AND aggregate_ref.message_id = narrator_tool_calls.message_id
								AND aggregate_ref.segment_compact_id IS NULL)`,
						),
					)
					.limit(AGGREGATE_METADATA_LIMIT + 1)
					.all()
			: [];
	assertAggregateBudget(parentRows.length);
	const parentGroups = new Map<string, typeof parentRows>();
	for (const row of parentRows) {
		if (row.callerSeq === null || row.isFileHistoryCheckpoint) continue;
		const group = parentGroups.get(row.toolUseId) ?? [];
		group.push(row);
		parentGroups.set(row.toolUseId, group);
	}
	// The output protocol keys by provider ID. Multiple visible parent rows must
	// remain unknown rather than attaching one row's child to another row.
	const parents = new Map(
		[...parentGroups].flatMap(([id, group]) =>
			group.length === 1 ? [[id, group[0]] as const] : [],
		),
	);
	// COW origins need not be caller-referenced. Fetch them by immutable PK, not
	// provider ID; they validate ancestry but never participate in visible uniqueness.
	const visibleIds = new Set(parentRows.map((row) => row.id));
	const originIds = [
		...new Set(
			[...parents.values()].flatMap((parent) =>
				parent.executionOriginToolCallId && !visibleIds.has(parent.executionOriginToolCallId)
					? [parent.executionOriginToolCallId]
					: [],
			),
		),
	];
	const originRows = originIds.length
		? tx
				.select({
					...historyToolMetadataColumns,
					executionIdentityVersion: narratorToolCalls.executionIdentityVersion,
				})
				.from(narratorToolCalls)
				.where(inArray(narratorToolCalls.id, originIds))
				.limit(AGGREGATE_METADATA_LIMIT + 1)
				.all()
		: [];
	assertAggregateBudget(parentRows.length + originRows.length);
	const originals = new Map([...parentRows, ...originRows].map((row) => [row.id, row]));
	const inlineToolUseIds: string[] = [];
	// Valid parents of the same origin share its parent narrator and provider tool-use ID.
	const ownerScopes = new Map<string, { parentNarratorId: string | null; toolUseId: string }>();
	const parentByOrigin = new Map<string, string | null>();
	for (const parent of parents.values()) {
		if (!SUBAGENT_TOOL_NAMES.has(parent.toolName)) {
			inlineToolUseIds.push(parent.toolUseId);
			continue;
		}
		const originId = parent.executionOriginToolCallId ?? parent.id;
		const original = originals.get(originId);
		if (
			(parent.toolName !== "Agent" && parent.toolName !== "Task") ||
			parent.executionIdentityVersion !== 1 ||
			(original &&
				(original.executionOriginToolCallId !== null ||
					original.executionIdentityVersion !== 1 ||
					original.isFileHistoryCheckpoint ||
					original.toolUseId !== parent.toolUseId ||
					(original.toolName !== "Agent" && original.toolName !== "Task")))
		)
			continue;
		// A deleted original cannot validate conflicting provider IDs on COW copies.
		// Do not let the last copy bind an owner's EXISTS proof to another group.
		parentByOrigin.set(originId, parentByOrigin.has(originId) ? null : parent.toolUseId);
		ownerScopes.set(originId, {
			parentNarratorId: original ? original.narratorId : null,
			toolUseId: parent.toolUseId,
		});
	}
	// One owner lookup for the whole page: the scope values table joins narrators by origin and
	// one correlated EXISTS proves each owner still has real child history through author refs,
	// without materializing its transcript. SQLite pins the origin index for this join.
	const sqliteOwnerLookup = modelHistoryDatabase.activeDatabaseBackend === "sqlite";
	const ownerRows = ownerScopes.size
		? tx.all<{
				id: string;
				originToolCallId: string | null;
				parentNarratorId: string | null;
				variant: string;
				model: string | null;
				reasoningEffort: string | null;
			}>(sql`
				WITH owner_scope(origin_id, parent_narrator_id, tool_use_id) AS (
					VALUES ${sql.join(
						[...ownerScopes].map(
							([originId, scope]) =>
								sql`(${originId}, ${scope.parentNarratorId}, ${scope.toolUseId})`,
						),
						sql`, `,
					)}
				)
				SELECT ${narrators.id} AS id, ${narrators.originToolCallId} AS originToolCallId,
					${narrators.parentNarratorId} AS parentNarratorId, ${narrators.variant} AS variant,
					${narrators.model} AS model, ${narrators.reasoningEffort} AS reasoningEffort
				FROM owner_scope
				JOIN narrators ${
					sqliteOwnerLookup ? sql`INDEXED BY idx_narrators_origin_tool_call` : sql``
				} ON ${narrators.originToolCallId} = owner_scope.origin_id
				WHERE ${narrators.type} = ${"subagent"}
					AND ${narrators.variant} GLOB 'subagent:*'
					AND ${narrators.parentNarratorId} IS NOT NULL
					AND (
						owner_scope.parent_narrator_id IS NULL
						OR ${narrators.parentNarratorId} = owner_scope.parent_narrator_id
					)
					AND EXISTS (
						SELECT 1 FROM narrator_messages aggregate_child
						INNER JOIN narrator_message_refs aggregate_author_ref
							ON aggregate_author_ref.message_id = aggregate_child.id
							AND aggregate_author_ref.narrator_id = ${narrators.id}
							AND aggregate_author_ref.segment_compact_id IS NULL
						WHERE aggregate_child.narrator_id = ${narrators.id}
							AND aggregate_child.parent_tool_use_id = owner_scope.tool_use_id
					)
				LIMIT ${AGGREGATE_METADATA_LIMIT + 1}`)
		: [];
	// Budget distinct owner entities separately from caller-referenced inline rows.
	// A child with a long transcript must not exhaust either metadata budget.
	assertAggregateBudget(ownerRows.length);
	// One `IN` list, not one `OR` branch per tool call: a page holds hundreds of calls, and
	// SQLite compiled each branch's subqueries again on every read. The join order and index are
	// fixed for the reason given in `getMessagesAfter`: when most messages have no parent,
	// planner statistics can turn this into a scan of every message in the library.
	const sqliteChildLookup = modelHistoryDatabase.activeDatabaseBackend === "sqlite";
	const childRows = inlineToolUseIds.length
		? tx
				.select({
					// Drizzle cannot tie plain columns to a table written with an index hint.
					id: sql<string>`${narratorMessages.id}`,
					narratorId: sql<string>`${narratorMessages.narratorId}`,
					parentToolUseId: sql<string>`${narratorMessages.parentToolUseId}`,
					callerSeq: narratorMessageRefs.seq,
				})
				.from(
					sqliteChildLookup
						? sql`${narratorMessages} INDEXED BY idx_messages_parent_tool_use_lookup`
						: narratorMessages,
				)
				.crossJoin(narratorMessageRefs)
				.where(
					and(
						inArray(narratorMessages.parentToolUseId, inlineToolUseIds),
						eq(narratorMessageRefs.messageId, narratorMessages.id),
						eq(narratorMessageRefs.narratorId, narratorId),
						isNull(narratorMessageRefs.segmentCompactId),
					),
				)
				.limit(AGGREGATE_METADATA_LIMIT + 1)
				.all()
		: [];
	assertAggregateBudget(childRows.length);
	const inlineRows: Array<{
		id: string;
		narratorId: string;
		parentToolUseId: string;
		seq: number;
	}> = [];
	const ownerGroups = new Map<string, Map<string, SubagentActivityOwner>>();
	for (const row of childRows) {
		const parent = parents.get(row.parentToolUseId);
		if (!parent) continue;
		// Legacy inline responses remain readable only with an actual caller ref.
		if (!SUBAGENT_TOOL_NAMES.has(parent.toolName))
			inlineRows.push({
				id: row.id,
				narratorId: row.narratorId,
				parentToolUseId: row.parentToolUseId,
				seq: row.callerSeq,
			});
	}
	for (const row of ownerRows) {
		const parentToolUseId = row.originToolCallId && parentByOrigin.get(row.originToolCallId);
		if (!parentToolUseId || !row.parentNarratorId || !isSubagentVariant(row.variant)) continue;
		const group = ownerGroups.get(parentToolUseId) ?? new Map<string, SubagentActivityOwner>();
		const parent = parents.get(parentToolUseId);
		if (!parent) continue;
		group.set(row.id, {
			parentToolUseId,
			subagentNarratorId: row.id,
			model: row.model,
			reasoningEffort: row.reasoningEffort,
		});
		ownerGroups.set(parentToolUseId, group);
	}
	const owners = [...ownerGroups.values()].flatMap((group) =>
		group.size === 1 ? [...group.values()] : [],
	);
	return { parents, inlineRows, owners };
}

function loadAggregateRefMessagesTx(tx: MessageTx, narratorId: string, messageIds: string[]) {
	const ids = [...new Set(messageIds)];
	assertAggregateBudget(ids.length);
	if (ids.length === 0) return [];
	const refs = tx
		.select({ messageId: narratorMessageRefs.messageId, seq: narratorMessageRefs.seq })
		.from(narratorMessageRefs)
		.where(
			and(
				eq(narratorMessageRefs.narratorId, narratorId),
				inArray(narratorMessageRefs.messageId, ids),
				isNull(narratorMessageRefs.segmentCompactId),
			),
		)
		.orderBy(narratorMessageRefs.messageId)
		.limit(AGGREGATE_METADATA_LIMIT + 1)
		.all();
	if (refs.length !== ids.length)
		throw new AppError(
			"History aggregation references changed; reload the history window.",
			409,
			"HISTORY_AGGREGATE_UNAVAILABLE",
		);
	// Payload/attempt byte limits are checked by the off-main reader before decoding.
	return refs;
}

function sameTransportWindow(
	left: ReadonlyArray<{ messageId: string; seq: number }>,
	right: ReadonlyArray<{ messageId: string; seq: number }>,
): boolean {
	if (left.length !== right.length) return false;
	return left.every(
		(row, index) => row.messageId === right[index]?.messageId && row.seq === right[index]?.seq,
	);
}

/** Total builds (first try included) an unpinned exact-layout page gets under version drift. */
export const PRETEXT_PAGE_DRIFT_ATTEMPTS = 4;

/**
 * Short jittered pause before rebuilding a page whose revision moved mid-build. Writes on a
 * live narrator come in bursts (a block commit, then its tool row, then the parent bump), so
 * an immediate rebuild would mostly collide with the same burst. Never sleeps past the read's
 * own deadline, and wakes early on cancellation.
 */
async function waitForPretextDriftRetry(
	attempt: number,
	signal: AbortSignal | undefined,
	deadlineAt: number,
): Promise<void> {
	const delayMs = Math.min(
		25 * 2 ** (attempt - 1) + Math.floor(Math.random() * 25),
		Math.max(0, deadlineAt - Date.now()),
	);
	if (delayMs > 0) {
		await new Promise<void>((resolve) => {
			const timer = setTimeout(done, delayMs);
			function done() {
				clearTimeout(timer);
				signal?.removeEventListener("abort", done);
				resolve();
			}
			signal?.addEventListener("abort", done, { once: true });
		});
	}
	assertDisplayReadActive(signal, deadlineAt);
}

async function loadAggregateRefMessages(
	narratorId: string,
	messageIds: string[],
	ioBudget: number,
	signal?: AbortSignal,
	deadlineAt?: number,
	maxRawBytes = AGGREGATE_BODY_BYTE_LIMIT,
	historyAnchor?: number,
	onOutputBytes?: (bytes: number) => void,
) {
	assertDisplayReadActive(signal, deadlineAt);
	const refs = db.transaction((tx) => loadAggregateRefMessagesTx(tx, narratorId, messageIds), {
		behavior: "deferred",
	});
	const options = {
		ioBudget,
		boundedHistory: true,
		historyAnchor,
		onOutputBytes,
		signal,
		maxRawBytes,
		timeoutMs: deadlineAt === undefined ? undefined : Math.max(1, deadlineAt - Date.now()),
	};
	const displayDatabase = modelHistoryDatabase;
	const read =
		displayDatabase.activeDatabaseBackend === "postgres"
			? readNarratorDisplayMessages(
					{
						backend: "postgres",
						port: displayDatabase.activePostgresReadUrl
							? createPostgresNarratorDisplayPagePort(displayDatabase.activePostgresReadUrl)
							: undefined,
					},
					messageIds,
					options,
				)
			: process.env.NODE_ENV === "test" && displayDatabase.sqlite.filename === ":memory:"
				? readDisplayFixtureMessages(displayDatabase.sqlite, messageIds, options)
				: readNarratorDisplayMessages(
						{ backend: "sqlite", dbPath: displayDatabase.sqlite.filename },
						messageIds,
						options,
					);
	const messages = await read.catch((error: unknown) => {
		if (error instanceof AppError && error.code === "DISPLAY_PAGE_BUDGET_EXCEEDED")
			throw new HistoryBudgetError();
		throw error;
	});
	assertDisplayReadActive(signal, deadlineAt);
	const current = db.transaction((tx) => loadAggregateRefMessagesTx(tx, narratorId, messageIds), {
		behavior: "deferred",
	});
	if (!sameAggregateRows(refs, current))
		throw new AppError(
			"History aggregation references changed; reload the history window.",
			409,
			"HISTORY_AGGREGATE_UNAVAILABLE",
		);
	return messages;
}

async function loadAggregateInlineMessages(narratorId: string, toolUseIds: string[]) {
	const scope = db.transaction((tx) => resolveAggregateScopeTx(tx, narratorId, toolUseIds), {
		behavior: "deferred",
	});
	const messages = await loadAggregateRefMessages(
		narratorId,
		scope.inlineRows.map((row) => row.id),
		EXACT_TOOL_IO_BUDGET,
	);
	assertAggregateScopeUnchanged(
		scope,
		db.transaction((tx) => resolveAggregateScopeTx(tx, narratorId, toolUseIds), {
			behavior: "deferred",
		}),
	);
	return messages;
}

function sameAggregateRows<T extends object>(left: readonly T[], right: readonly T[]): boolean {
	if (left.length !== right.length) return false;
	return left.every((row, index) => {
		const other = right[index];
		const keys = Object.keys(row) as Array<keyof T>;
		return (
			keys.length === Object.keys(other).length && keys.every((key) => row[key] === other[key])
		);
	});
}

function assertAggregateScopeUnchanged(
	scope: ReturnType<typeof resolveAggregateScopeTx>,
	current: ReturnType<typeof resolveAggregateScopeTx>,
): void {
	const sortedParents = (value: typeof scope) =>
		[...value.parents].sort(([a], [b]) => a.localeCompare(b)).map(([, row]) => row);
	const sortedOwners = (value: typeof scope) =>
		[...value.owners].sort((a, b) => a.subagentNarratorId.localeCompare(b.subagentNarratorId));
	const sortedInline = (value: typeof scope) =>
		[...value.inlineRows].sort((a, b) => a.id.localeCompare(b.id));
	if (
		!sameAggregateRows(sortedOwners(current), sortedOwners(scope)) ||
		!sameAggregateRows(sortedParents(current), sortedParents(scope)) ||
		!sameAggregateRows(sortedInline(current), sortedInline(scope))
	)
		throw new AppError(
			"History aggregation scope changed; reload the history window.",
			409,
			"HISTORY_AGGREGATE_UNAVAILABLE",
		);
}

async function loadSubagentActivitiesForToolUseIds(
	narratorId: string,
	toolUseIds: string[],
	initialScope?: ReturnType<typeof resolveAggregateScopeTx>,
	scopeToolUseIds = toolUseIds,
	signal?: AbortSignal,
	deadlineAt?: number,
): Promise<Map<string, SubagentActivity>> {
	if (toolUseIds.length === 0 && !initialScope) return new Map();
	const scope =
		initialScope ??
		db.transaction((tx) => resolveAggregateScopeTx(tx, narratorId, scopeToolUseIds), {
			behavior: "deferred",
		});
	const activities = await buildSubagentActivities(scope.owners, toolUseIds, signal, deadlineAt);
	assertDisplayReadActive(signal, deadlineAt);
	// Summary/file aggregation can await other services. A removed caller/child
	// ref must revoke this response too, rather than publishing a stale owner.
	db.transaction(
		(tx) => {
			assertAggregateScopeUnchanged(
				scope,
				resolveAggregateScopeTx(tx, narratorId, scopeToolUseIds),
			);
			const ownerByCall = new Map<string, string>();
			for (const activity of activities.values()) {
				if (!activity.subagentNarratorId) continue;
				for (const call of activity.latestToolCalls) {
					if (call.toolCallId) ownerByCall.set(call.toolCallId, activity.subagentNarratorId);
				}
			}
			const ids = [...ownerByCall.keys()];
			for (let offset = 0; offset < ids.length; offset += 200) {
				const batch = ids.slice(offset, offset + 200);
				const visible = tx
					.select({ id: narratorToolCalls.id, owner: narratorToolCalls.narratorId })
					.from(narratorToolCalls)
					.where(
						and(
							inArray(narratorToolCalls.id, batch),
							toolMessageRefExists(narratorToolCalls.narratorId),
						),
					)
					.all();
				if (
					visible.length !== batch.length ||
					visible.some(({ id, owner }) => ownerByCall.get(id) !== owner)
				)
					throw new AppError(
						"History activity references changed; reload the history window.",
						409,
						"HISTORY_AGGREGATE_UNAVAILABLE",
					);
			}
		},
		{ behavior: "deferred" },
	);
	return activities;
}

async function loadSubagentActivityCatchUp(
	narratorId: string,
	toolUseIds: string[],
): Promise<SubagentActivitySnapshot> {
	const activities = await loadSubagentActivitiesForToolUseIds(narratorId, toolUseIds);
	return [...activities].map(([parentToolUseId, activity]) => ({
		parentToolUseId,
		activity,
	}));
}

type SubagentActivityMessage = {
	toolCalls?: Array<{ toolUseId: string; _subagentActivity?: SubagentActivity }>;
};

function attachSubagentActivities(
	messages: SubagentActivityMessage[],
	activities: Map<string, SubagentActivity>,
): void {
	if (activities.size === 0) return;
	for (const message of messages) {
		for (const toolCall of message.toolCalls ?? []) {
			const activity = activities.get(toolCall.toolUseId);
			if (activity) toolCall._subagentActivity = activity;
		}
	}
}

/**
 * Build a fully-hydrated message tree from a set of top-level ref rows. Agent,
 * Task, and Send children are never loaded into their parent's tree; they expose
 * only a bounded activity snapshot. Non-subagent nested messages retain the
 * existing inline behavior.
 */
async function buildTreeFromTopLevelRefs(
	narratorId: string,
	refRows: Array<{ messageId: string; seq: number }>,
	/** The session's own-turn placement (`ownTurnPlacementOf`). */
	placement: OwnTurnPlacement,
	ioBudget: number,
	historyAnchor: number,
	signal?: AbortSignal,
	deadlineAt = Date.now() + 10_000,
	onOutputBytes?: (bytes: number) => void,
) {
	const started = performance.now();
	const messageIds = refRows.map((r) => r.messageId);
	const topMessages = await loadAggregateRefMessages(
		narratorId,
		messageIds,
		ioBudget,
		signal,
		deadlineAt,
		DISPLAY_PAGE_LIMITS.maxRawBytes,
		historyAnchor,
		onOutputBytes,
	);
	const seqMap = new Map(refRows.map((r) => [r.messageId, r.seq]));
	topMessages.sort((a, b) => (seqMap.get(a.id) ?? 0) - (seqMap.get(b.id) ?? 0));
	attachMessageSeqs(topMessages, seqMap);
	// Own turns placed under the session's destination are not nesting on its own page.
	for (const message of topMessages) {
		if (!isTopLevelMessage(message, placement))
			throw new AppError("Message placement changed", 409, "DISPLAY_PAGE_REFERENCES_CHANGED");
		message.parentToolUseId = null;
	}

	const subagentToolUseIds = collectSubagentToolUseIds(topMessages);
	const subagentToolUseIdSet = new Set(subagentToolUseIds);
	const inlineToolUseIds = collectToolUseIds(topMessages).filter(
		(toolUseId) => !subagentToolUseIdSet.has(toolUseId),
	);
	const hydratedAt = performance.now();
	const aggregateToolUseIds = [...subagentToolUseIds, ...inlineToolUseIds];
	const scope = db.transaction(
		(tx) => resolveAggregateScopeTx(tx, narratorId, aggregateToolUseIds),
		{ behavior: "deferred" },
	);
	const childMessages = await loadAggregateRefMessages(
		narratorId,
		scope.inlineRows.map((row) => row.id),
		ioBudget,
		signal,
		deadlineAt,
		AGGREGATE_BODY_BYTE_LIMIT,
		undefined,
		onOutputBytes,
	);
	const scopedAt = performance.now();
	const activities = await loadSubagentActivitiesForToolUseIds(
		narratorId,
		subagentToolUseIds,
		scope,
		aggregateToolUseIds,
		signal,
		deadlineAt,
	);
	assertDisplayReadActive(signal, deadlineAt);
	const summarizedAt = performance.now();
	attachSubagentActivities(topMessages, activities);
	// The worker has selected attempts and projected both copies of each IO
	// field. Do not truncate it again here. A preceding ExitPlanMode is a view
	// concern, not a reason to remove a canonical id from a transport page.
	const enriched = enrichToolUseBlocks(buildMessageTree([...topMessages, ...childMessages]));
	// A still-waiting Await knows its target only as a selector; resolve it so the
	// row can open the child's session before the wait returns.
	const awaitAgentIds = await resolveAwaitAgentIdsForMessages([...topMessages, ...childMessages]);
	const result = await attachSendTargetDetails(
		attachAwaitAgentNarratorIds(enriched, awaitAgentIds),
	);
	assertDisplayReadActive(signal, deadlineAt);
	const elapsedMs = Math.round(performance.now() - started);
	if (elapsedMs >= 250)
		logger.warn("Slow narrator display page hydration", {
			narratorId,
			elapsedMs,
			topRows: topMessages.length,
			inlineRows: childMessages.length,
			aggregateGroups: aggregateToolUseIds.length,
			hydrateMs: Math.round(hydratedAt - started),
			scopeMs: Math.round(scopedAt - hydratedAt),
			summaryMs: Math.round(summarizedAt - scopedAt),
			projectionMs: Math.round(performance.now() - summarizedAt),
		});
	const start = refRows.findIndex((ref) => ref.messageId === topMessages[0]?.id);
	return { tree: result, rows: refRows.slice(start, start + topMessages.length) };
}

type HistoryRef = { messageId: string; seq: number };

/** A display-only stub must not contain stale text, original edits, or inferred
 * tool ownership. Re-authorize the exact top-level ref after the failed read.
 * A changed/revoked ref is never a reason to publish even a placeholder. */
function historyFallbackRow(
	narratorId: string,
	ref: HistoryRef,
	placement: OwnTurnPlacement,
	reason: HistoryFallback["reason"],
) {
	const row = db
		.select({
			id: narratorMessages.id,
			narratorId: narratorMessages.narratorId,
			seq: narratorMessageRefs.seq,
			role: narratorMessages.role,
			// A system injection can have role=user. Without origin the client
			// treats this stub as a new human turn and collapses the previous one.
			origin: narratorMessages.origin,
			createdAt: narratorMessages.createdAt,
			bodyRevision: narratorMessages.bodyRevision,
			stateRevision: narratorMessages.stateRevision,
		})
		.from(narratorMessageRefs)
		.innerJoin(narratorMessages, eq(narratorMessages.id, narratorMessageRefs.messageId))
		.where(
			and(
				eq(narratorMessageRefs.narratorId, narratorId),
				eq(narratorMessageRefs.messageId, ref.messageId),
				eq(narratorMessageRefs.seq, ref.seq),
				isNull(narratorMessageRefs.segmentCompactId),
				ownTurnSql(placement),
			),
		)
		.limit(1)
		.get();
	if (!row) throw new AppError("History reference changed", 409, "DISPLAY_PAGE_REFERENCES_CHANGED");
	const historyFallback: HistoryFallback = {
		reason,
		bodyRevision: row.bodyRevision,
		stateRevision: row.stateRevision,
	};
	return {
		...row,
		historyFallback,
		parentToolUseId: null,
		contentJson: [],
		toolCalls: [],
		children: [],
	};
}

/** Most boundaries are chosen in the worker from stored sizes. JSON width,
 * projected allocations and child ownership can only be checked later. Narrow
 * the SAME contiguous interval logarithmically, sharing the original deadline.
 * A singleton is the only situation in which a display row may be substituted. */
async function readHistoryWindow(
	narratorId: string,
	rows: HistoryRef[],
	anchor: number,
	placement: OwnTurnPlacement,
	deadlineAt: number,
	signal?: AbortSignal,
	onOutputBytes?: (bytes: number) => void,
) {
	for (;;) {
		assertDisplayReadActive(signal, deadlineAt);
		try {
			return await buildTreeFromTopLevelRefs(
				narratorId,
				rows,
				placement,
				EXACT_TOOL_IO_BUDGET,
				anchor,
				signal,
				deadlineAt,
				onOutputBytes,
			);
		} catch (error) {
			const invalid = error instanceof AppError && error.code === "DISPLAY_PAGE_INVALID_JSON";
			if (!invalid && !(error instanceof HistoryBudgetError)) throw error;
			assertDisplayReadActive(signal, deadlineAt);
			if (rows.length === 1) {
				const fallback = historyFallbackRow(
					narratorId,
					rows[0],
					placement,
					invalid ? "invalid" : "budget",
				);
				logger.warn("Isolated a history display row", {
					narratorId,
					seq: fallback.seq,
					reason: fallback.historyFallback.reason,
				});
				return { tree: [fallback], rows };
			}
			({ rows, anchor } = smallerHistoryWindow(rows, anchor));
		}
	}
}

/** Count compact rows newest first, carrying folds across worker windows. This
 * is an admission estimate, not a second layout engine: never measure or parse
 * markdown here. The newest activity can disappear into the loaded boundary. */
function compactHistoryCounter(lod: 1 | 2) {
	let visible = 0;
	let activity = ACTIVITY_VISIBLE_SUFFIX;
	let countedReply = false;
	return (
		messages: readonly {
			role: string;
			origin?: unknown;
			contentJson?: unknown;
			historyFallback?: unknown;
		}[],
	) => {
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			const blocks = Array.isArray(message.contentJson) ? message.contentJson : [];
			const turn =
				message.role === "user" &&
				(message.origin == null || message.origin === "user" || message.origin === "assistant") &&
				!blocks.every((block) => block.type === "tool_result");
			if (turn || message.historyFallback) {
				visible += turn ? 2 : 1;
				activity = 0;
				countedReply = false;
				continue;
			}
			if (message.role !== "assistant") continue;
			for (let j = blocks.length - 1; j >= 0; j--) {
				const block = blocks[j];
				if (
					block.type === "text" &&
					typeof block.text === "string" &&
					block.text.length &&
					(lod === 2 || !countedReply)
				) {
					visible += 2;
					countedReply = true;
					activity = 0;
				} else if (
					block.type === "tool_use" ||
					block.type === "reasoning" ||
					block.type === "thinking"
				) {
					// L1 keeps one process header per finished round, L2 the visible suffix.
					if (activity++ < (lod === 1 ? 1 : ACTIVITY_VISIBLE_SUFFIX)) visible++;
				}
			}
		}
		return visible;
	};
}

/** One authorization/version fence and deadline for the entire negotiated page.
 * Each projection may admit only a suffix. Continue immediately BEFORE that
 * suffix, not before the requested batch (seq values need not be consecutive). */
async function readCompactHistoryWindow(
	narratorId: string,
	rows: HistoryRef[],
	target: OlderHistoryTarget,
	placement: OwnTurnPlacement,
	deadlineAt: number,
	signal?: AbortSignal,
) {
	const count = compactHistoryCounter(target.lod);
	let end = rows.length;
	let projectedBytes = 0;
	const charge = (bytes: number) => {
		projectedBytes += bytes;
	};
	const tree: Awaited<ReturnType<typeof readHistoryWindow>>["tree"][number][] = [];
	// Stop admitting batches at 2 MiB. A final bounded top + inline projection
	// adds at most another 2 MiB; cap work even for tiny/isolated fallback rows.
	for (let batch = 0; batch < 8 && end > 0 && projectedBytes < 2 * 1024 * 1024; batch++) {
		const slice = rows.slice(Math.max(0, end - 100), end);
		const part = await readHistoryWindow(
			narratorId,
			slice,
			slice.length - 1,
			placement,
			deadlineAt,
			signal,
			charge,
		);
		end -= part.rows.length;
		tree.unshift(...part.tree);
		if (count(part.tree) >= target.visibleRows) break;
	}
	return { tree, rows: rows.slice(end) };
}
/**
 * Resolve the pending Await-agent selectors across a batch of loaded messages.
 *
 * Kept next to its only callers so the extra work is obvious at the call site: it
 * runs at most two small indexed queries per team scope and returns an empty map
 * (no queries at all) when the page contains no in-flight Await-agent call, which
 * is the overwhelmingly common case.
 */
async function resolveAwaitAgentIdsForMessages(
	// dynamic JSON structure
	messages: any[],
): Promise<Map<string, AwaitAgentResolution>> {
	const candidates: Array<{
		toolUseId: string;
		toolName: string;
		inputJson?: unknown;
		outputJson?: unknown;
		narratorId?: string;
	}> = [];
	for (const msg of messages) {
		for (const tc of msg?.toolCalls ?? []) {
			if (tc?.toolName !== "Await" && tc?.toolName !== "Send") continue;
			candidates.push({
				toolUseId: tc.toolUseId,
				toolName: tc.toolName,
				inputJson: tc.inputJson,
				outputJson: tc.outputJson,
				narratorId: tc.narratorId ?? msg?.narratorId,
			});
		}
	}
	if (candidates.length === 0) return new Map();
	return resolveAwaitAgentIdsForToolCalls(candidates);
}

/**
 * Re-exported so callers already importing the message layer keep working; the
 * implementation lives in `await-agent-resolution` because this module sits in an
 * import cycle with `narrator-service` (importing it from a test would evaluate
 * that cycle and fail at module init).
 */
export { AWAIT_AGENT_RESOLVED_FIELD, attachAwaitAgentNarratorIds };

function toolMessageRefExists(narratorId: string | AnyColumn): SQL<boolean> {
	// Keep the outer table qualification literal. Drizzle strips Column qualifiers
	// in single-table projections, which would correlate message_id to detail_ref
	// itself and accidentally authorize every tool whenever any caller ref exists.
	return sql<boolean>`EXISTS (
		SELECT 1 FROM narrator_message_refs detail_ref
		WHERE detail_ref.narrator_id = ${narratorId}
			AND detail_ref.message_id = narrator_tool_calls.message_id
	)`;
}

/** Authorize and load a single row in the same read transaction (no async TOCTOU). */
function selectVisibleToolCallTx(
	tx: MessageTx,
	narratorId: string,
	toolUseId: string,
	reference?: ToolDetailReference,
) {
	validateToolDetailReference(reference);
	const parentColumns = {
		...historyToolMetadataColumns,
		executionIdentityVersion: narratorToolCalls.executionIdentityVersion,
		directRef: toolMessageRefExists(narratorId),
	};
	const candidates = tx
		.select({
			...parentColumns,
			messageNarratorId: narratorMessages.narratorId,
			parentToolUseId: narratorMessages.parentToolUseId,
			authorType: narrators.type,
			authorVariant: narrators.variant,
			authorParentNarratorId: narrators.parentNarratorId,
			authorOriginToolCallId: narrators.originToolCallId,
			authorRef: toolMessageRefExists(narratorMessages.narratorId),
		})
		.from(narratorToolCalls)
		.innerJoin(narratorMessages, eq(narratorMessages.id, narratorToolCalls.messageId))
		.innerJoin(narrators, eq(narrators.id, narratorMessages.narratorId))
		.where(
			and(
				eq(narratorToolCalls.toolUseId, toolUseId),
				reference?.toolCallId !== undefined
					? eq(narratorToolCalls.id, reference.toolCallId)
					: undefined,
				reference?.messageId !== undefined
					? eq(narratorToolCalls.messageId, reference.messageId)
					: undefined,
			),
		)
		.limit(TOOL_DETAIL_CANDIDATE_LIMIT + 1)
		.all();
	const selected = selectVisibleToolDetail(
		candidates,
		(id) =>
			tx.select(parentColumns).from(narratorToolCalls).where(eq(narratorToolCalls.id, id)).get(),
		(useId) =>
			tx
				.select(parentColumns)
				.from(narratorToolCalls)
				.where(eq(narratorToolCalls.toolUseId, useId))
				.limit(TOOL_DETAIL_CANDIDATE_LIMIT + 1)
				.all(),
	);
	if (selected.kind === "notFound") throw new NotFoundError("ToolCall", toolUseId);
	if (selected.kind !== "selected") throw toolDetailSelectionRequired();
	return selected;
}

function getToolCallDetailTx(
	tx: MessageTx,
	narratorId: string,
	toolUseId: string,
	reference?: ToolDetailReference,
) {
	const selected = selectVisibleToolCallTx(tx, narratorId, toolUseId, reference);
	// Even a unique authorized row has a response budget. Never truncate it and
	// claim it is complete, or parse a large payload just to discover its length.
	const allBytes = toolCallStoredBytes();
	const visibleBytes = toolCallStoredBytes([narratorToolCalls.inputJson]);
	const size = tx
		.select({
			bytes: sql<number>`CASE WHEN ${sql.raw(CLEARED_TOOL_OUTPUT_SQL)} THEN ${visibleBytes} ELSE ${allBytes} END`,
		})
		.from(narratorToolCalls)
		.where(eq(narratorToolCalls.id, selected.id))
		.get();
	if (!size) throw new NotFoundError("ToolCall", toolUseId);
	if (size.bytes > TOOL_DETAIL_PAYLOAD_BYTE_LIMIT) {
		throw new AppError(
			"Tool detail exceeds the payload byte limit",
			413,
			"TOOL_CALL_DETAIL_TOO_LARGE",
		);
	}
	const detail = tx
		.select({
			...toolCallRowColumns,
			inputJson:
				sql<unknown>`CASE WHEN ${sql.raw(CLEARED_TOOL_OUTPUT_SQL)} THEN NULL ELSE ${narratorToolCalls.inputJson} END`.mapWith(
					narratorToolCalls.inputJson,
				),
		})
		.from(narratorToolCalls)
		.where(eq(narratorToolCalls.id, selected.id))
		.get();
	if (!detail) throw new NotFoundError("ToolCall", toolUseId);
	return toolCallWithExecutionTargets(detail);
}

// ── narratorMessages object ────────────────────────────────────────────────

function withLiveCompactDetail(
	narratorId: string,
	messageId: string,
	detail: CompactMessageDetail,
): CompactMessageDetail {
	const live = detail.status === "compacting" ? liveCompactProgress.get(messageId) : undefined;
	if (
		!live ||
		live.narratorId !== narratorId ||
		(detail.attempt !== undefined && live.attempt !== detail.attempt)
	) {
		return detail;
	}
	return {
		...detail,
		model: live.model || detail.model,
		attempt: live.attempt ?? detail.attempt,
		pendingModel: live.pendingModel,
		canChangeModel: live.canChangeModel,
		streamVersion: live.streamVersion,
		startedAt: live.startedAt,
		finishedAt: undefined,
		reasoningEffort: live.reasoningEffort,
		output: live.output,
		thinking: live.thinking,
		outputChars: live.outputChars,
		thinkingChars: live.thinkingChars,
		outputTruncated: live.outputTruncated,
		thinkingTruncated: live.thinkingTruncated,
	};
}

async function readSqliteCompactSummaryDetail(
	narratorId: string,
	messageId: string,
	signal: AbortSignal,
	segment?: boolean,
): Promise<CompactMessageDetail> {
	const sqlite = modelHistoryDatabase.sqlite;
	if (!sqlite.filename || sqlite.filename === ":memory:" || sqlite.inTransaction) {
		throw new WorkersUnavailableError("requires_committed_file");
	}
	const result = await runReadTask<CompactSummaryReadResult>(
		sqlite.filename,
		{ kind: "compactSummary", narratorId, messageId, fromBlocks: blockReadsEnabled(), segment },
		{ timeoutMs: 10_000, signal },
	).catch((err: unknown) => {
		if (err instanceof Error && "code" in err && err.code === COMPACT_SUMMARY_BUDGET_EXCEEDED) {
			throw new AppError(err.message, 413, COMPACT_SUMMARY_BUDGET_EXCEEDED);
		}
		throw err;
	});
	signal.throwIfAborted();
	if ("notFound" in result) throw new NotFoundError(result.notFound, messageId);
	return withLiveCompactDetail(narratorId, messageId, result.detail);
}

/**
 * A message that carries flat text: content_text, or an unsealed step with a text block.
 * The block check keeps a textless step out of a reader's limit: an envelope converted
 * from history can look owed (its character stats were never filled) with no text at all.
 */
function carriesTextSql() {
	return sql`(${narratorMessages.contentText} IS NOT NULL OR (${sql.raw(STEP_TEXT_OWED_SQL)}
		AND EXISTS (SELECT 1 FROM narrator_blocks WHERE narrator_blocks.message_id = narrator_messages.id
			AND narrator_blocks.kind = 'output')))`;
}

/** Whether a row's flat text is still owed to its step's seal (select as `textOwed`). */
function textOwedSql() {
	return sql<number>`${sql.raw(STEP_TEXT_OWED_SQL)}`;
}

/**
 * Read an unsealed step's flat text from its body (its content_text lags until the seal),
 * and drop the rows that carry none.
 */
function withOwedText<
	R extends { contentText: string | null; contentJson: unknown; textOwed: unknown },
>(rows: R[]): Array<Omit<R, "textOwed">> {
	const filled: Array<Omit<R, "textOwed">> = [];
	for (const { textOwed, ...row } of rows) {
		const contentText =
			textOwed && Array.isArray(row.contentJson)
				? assistantFlatText(row.contentJson)
				: row.contentText;
		if (contentText != null) filled.push({ ...row, contentText });
	}
	return filled;
}

const narratorMessageQueriesUnlocked = {
	async getMessages(narratorId: string, limit = 100, offset = 0) {
		const refRows = await db
			.select({ messageId: narratorMessageRefs.messageId, seq: narratorMessageRefs.seq })
			.from(narratorMessageRefs)
			.where(eq(narratorMessageRefs.narratorId, narratorId))
			.orderBy(narratorMessageRefs.seq)
			.limit(limit)
			.offset(offset);
		if (refRows.length === 0) return [];

		const messageIds = refRows.map((row) => row.messageId);
		const messages = fillBodies(
			await db.query.narratorMessages.findMany({
				where: inArray(narratorMessages.id, messageIds),
				...bodyColumns(),
				with: { toolCalls: messageToolCallsQueryOptions() },
			}),
		);
		const seqMap = new Map(refRows.map((row) => [row.messageId, row.seq]));
		messages.sort((a, b) => (seqMap.get(a.id) ?? 0) - (seqMap.get(b.id) ?? 0));
		return messages.map((message) => ({
			...message,
			toolCalls: latestToolCallAttempts(message.toolCalls),
		}));
	},

	async getLatestCompactSeq(
		narratorId: string,
		options: NarratorSurfaceReadBudget = {},
	): Promise<number | null> {
		const lastCompactRow = await readQuery(
			db
				.select({ seq: narratorMessageRefs.seq })
				.from(narratorMessageRefs)
				.where(
					and(eq(narratorMessageRefs.narratorId, narratorId), eq(narratorMessageRefs.isCompact, 1)),
				)
				.orderBy(sql`${narratorMessageRefs.seq} DESC`)
				.limit(1),
			narratorSurfaceReadOptions(options),
		);
		return lastCompactRow[0]?.seq ?? null;
	},

	/**
	 * When the narrator's latest compact marker was written (its message's `created_at`), or null
	 * without one: one indexed read on the refs, one primary-key join.
	 */
	async getLatestCompactCreatedAt(narratorId: string): Promise<string | null> {
		const rows = await db
			.select({ createdAt: narratorMessages.createdAt })
			.from(narratorMessageRefs)
			.innerJoin(narratorMessages, eq(narratorMessages.id, narratorMessageRefs.messageId))
			.where(
				and(eq(narratorMessageRefs.narratorId, narratorId), eq(narratorMessageRefs.isCompact, 1)),
			)
			.orderBy(sql`${narratorMessageRefs.seq} DESC`)
			.limit(1);
		return rows[0]?.createdAt ?? null;
	},

	async getMessagesSinceLastCompact(narratorId: string) {
		const compactSeq = await this.getLatestCompactSeq(narratorId);

		const refRows = await db
			.select({ messageId: narratorMessageRefs.messageId, seq: narratorMessageRefs.seq })
			.from(narratorMessageRefs)
			.where(
				and(
					eq(narratorMessageRefs.narratorId, narratorId),
					compactSeq != null ? gt(narratorMessageRefs.seq, compactSeq) : undefined,
					isNull(narratorMessageRefs.segmentCompactId),
				),
			)
			.orderBy(narratorMessageRefs.seq);

		if (refRows.length === 0) return [];

		const messageIds = refRows.map((r) => r.messageId);
		const messages = fillBodies(
			await db.query.narratorMessages.findMany({
				where: inArray(narratorMessages.id, messageIds),
				...bodyColumns(),
				with: { toolCalls: messageToolCallsQueryOptions() },
			}),
		);

		if (messages.length !== refRows.length) {
			const foundIds = new Set(messages.map((m) => m.id));
			const missingMessageIds = messageIds.filter((id) => !foundIds.has(id)).slice(0, 20);
			logger.warn("Narrator message refs point to missing messages", {
				narratorId,
				refCount: refRows.length,
				messageCount: messages.length,
				missingMessageIds,
			});
		}

		const seqMap = new Map(refRows.map((r) => [r.messageId, r.seq]));
		messages.sort((a, b) => (seqMap.get(a.id) ?? 0) - (seqMap.get(b.id) ?? 0));
		return messages.map((message) => ({
			...message,
			toolCalls: latestToolCallAttempts(message.toolCalls),
		}));
	},

	/**
	 * Load a bounded, purpose-built snapshot for ContextAsk.
	 *
	 * The query keeps large message/tool fields bounded at the SQLite projection layer,
	 * prefers the most recent post-compact messages, and reports every form of truncation
	 * so callers never present a partial source as complete.
	 */
	async getContextAskHistorySnapshot(
		narratorId: string,
		limit = CONTEXT_ASK_HISTORY_MESSAGE_LIMIT,
	): Promise<ContextAskHistorySnapshot> {
		const boundedLimit = Math.min(
			Math.max(Math.trunc(limit), 1),
			CONTEXT_ASK_HISTORY_MESSAGE_LIMIT,
		);
		const compactSeq = await this.getLatestCompactSeq(narratorId);
		const rawRefRows = await db
			.select({ messageId: narratorMessageRefs.messageId, seq: narratorMessageRefs.seq })
			.from(narratorMessageRefs)
			.innerJoin(narratorMessages, eq(narratorMessageRefs.messageId, narratorMessages.id))
			.where(
				and(
					eq(narratorMessageRefs.narratorId, narratorId),
					compactSeq != null ? gt(narratorMessageRefs.seq, compactSeq) : undefined,
					ne(narratorMessages.role, "disp"),
					isNull(narratorMessageRefs.segmentCompactId),
					sql`NOT ${hasStoredElementSql("compact")}`,
				),
			)
			.orderBy(sql`${narratorMessageRefs.seq} DESC`)
			.limit(boundedLimit + 1);

		const hasMore = rawRefRows.length > boundedLimit;
		const refRows = rawRefRows.slice(0, boundedLimit).reverse();
		if (refRows.length === 0) {
			return {
				messages: [],
				hasMore: false,
				sourceTruncated: false,
				toolCallsTruncated: false,
				sourceBytes: 0,
			};
		}

		const messageIds = refRows.map((row) => row.messageId);
		const messageRows = await db
			.select({
				id: narratorMessages.id,
				role: narratorMessages.role,
				contentText: sql<string | null>`CASE
					WHEN ${narratorMessages.contentText} IS NULL THEN NULL
					ELSE substr(${narratorMessages.contentText}, 1, ${CONTEXT_ASK_MESSAGE_TEXT_LIMIT})
				END`,
				contentTruncated: sql<number>`CASE
					WHEN length(COALESCE(${narratorMessages.contentText}, '')) > ${CONTEXT_ASK_MESSAGE_TEXT_LIMIT}
					THEN 1 ELSE 0
				END`,
			})
			.from(narratorMessages)
			.where(inArray(narratorMessages.id, messageIds));

		const missingMessages = messageRows.length !== refRows.length;
		if (missingMessages) {
			const foundIds = new Set(messageRows.map((message) => message.id));
			logger.warn("ContextAsk refs point to missing messages", {
				narratorId,
				refCount: refRows.length,
				messageCount: messageRows.length,
				missingMessageIds: messageIds.filter((id) => !foundIds.has(id)).slice(0, 20),
			});
		}

		const rawToolRows = await db
			.select({
				messageId: narratorToolCalls.messageId,
				toolUseId: narratorToolCalls.toolUseId,
				toolName: narratorToolCalls.toolName,
				status: narratorToolCalls.status,
				inputText: sql<string | null>`CASE
					WHEN ${narratorToolCalls.inputJson} IS NULL OR ${sql.raw(CLEARED_TOOL_OUTPUT_SQL)} THEN NULL
					ELSE substr(CAST(${narratorToolCalls.inputJson} AS TEXT), 1, ${CONTEXT_ASK_TOOL_INPUT_LIMIT})
				END`,
				outputText: sql<string | null>`CASE
					WHEN ${toolOutputJson} IS NULL THEN NULL
					ELSE substr(CAST(${toolOutputJson} AS TEXT), 1, ${CONTEXT_ASK_TOOL_OUTPUT_LIMIT})
				END`,
				inputTruncated: sql<number>`CASE
					WHEN ${sql.raw(CLEARED_TOOL_OUTPUT_SQL)} THEN 0
					WHEN ${narratorToolCalls.inputJson} IS NOT NULL
						AND length(CAST(${narratorToolCalls.inputJson} AS TEXT)) > ${CONTEXT_ASK_TOOL_INPUT_LIMIT}
					THEN 1 ELSE 0
				END`,
				outputTruncated: sql<number>`CASE
					WHEN ${toolOutputJson} IS NOT NULL
						AND length(CAST(${toolOutputJson} AS TEXT)) > ${CONTEXT_ASK_TOOL_OUTPUT_LIMIT}
					THEN 1 ELSE 0
				END`,
			})
			.from(narratorToolCalls)
			.where(
				and(
					inArray(narratorToolCalls.messageId, messageIds),
					eq(narratorToolCalls.isInternal, false),
				),
			)
			.orderBy(sql`${narratorToolCalls.createdAt} DESC`)
			.limit(CONTEXT_ASK_TOOL_CALL_LIMIT + 1);

		const toolCallsTruncated = rawToolRows.length > CONTEXT_ASK_TOOL_CALL_LIMIT;
		const toolCallsByMessage = new Map<string, ContextAskToolCallSnapshot[]>();
		for (const row of rawToolRows.slice(0, CONTEXT_ASK_TOOL_CALL_LIMIT).reverse()) {
			if (!row.messageId) continue;
			const toolCall: ContextAskToolCallSnapshot = {
				toolUseId: row.toolUseId,
				toolName: row.toolName,
				status: row.status,
				inputText: row.inputText,
				outputText: row.outputText,
				inputTruncated: row.inputTruncated === 1,
				outputTruncated: row.outputTruncated === 1,
			};
			const existing = toolCallsByMessage.get(row.messageId);
			if (existing) existing.push(toolCall);
			else toolCallsByMessage.set(row.messageId, [toolCall]);
		}

		const rowById = new Map(messageRows.map((row) => [row.id, row]));
		const candidates: ContextAskMessageSnapshot[] = [];
		let perMessageToolCallsTruncated = false;
		for (const ref of refRows) {
			const row = rowById.get(ref.messageId);
			if (!row) continue;
			const allToolCalls = toolCallsByMessage.get(row.id) ?? [];
			const omittedToolCalls = Math.max(
				0,
				allToolCalls.length - CONTEXT_ASK_TOOL_CALLS_PER_MESSAGE_LIMIT,
			);
			if (omittedToolCalls > 0) perMessageToolCallsTruncated = true;
			candidates.push({
				id: row.id,
				seq: ref.seq,
				role: row.role,
				contentText: row.contentText,
				contentTruncated: row.contentTruncated === 1,
				toolCalls: allToolCalls.slice(-CONTEXT_ASK_TOOL_CALLS_PER_MESSAGE_LIMIT),
				omittedToolCalls,
			});
		}

		const messages: ContextAskMessageSnapshot[] = [];
		let sourceBytes = 0;
		let byteTruncated = false;
		for (let index = candidates.length - 1; index >= 0; index--) {
			const message = candidates[index];
			const messageBytes = contextAskUtf8Length(message);
			if (messages.length > 0 && sourceBytes + messageBytes > CONTEXT_ASK_SOURCE_BYTE_LIMIT) {
				byteTruncated = true;
				break;
			}
			messages.unshift(message);
			sourceBytes += messageBytes;
		}

		const fieldTruncated = messages.some(
			(message) =>
				message.contentTruncated ||
				message.omittedToolCalls > 0 ||
				message.toolCalls.some((toolCall) => toolCall.inputTruncated || toolCall.outputTruncated),
		);
		return {
			messages,
			hasMore: hasMore || byteTruncated,
			sourceTruncated:
				hasMore ||
				missingMessages ||
				toolCallsTruncated ||
				perMessageToolCallsTruncated ||
				byteTruncated ||
				fieldTruncated,
			toolCallsTruncated: toolCallsTruncated || perMessageToolCallsTruncated,
			sourceBytes,
		};
	},

	/**
	 * Load only the fields required to rebuild provider history.
	 *
	 * This is deliberately separate from getMessagesSinceLastCompact: the latter
	 * remains the complete row shape used by display/compatibility paths, while the
	 * agent loop does not need audit, billing, permission timeline, or UI metadata.
	 */
	async getModelHistorySinceLastCompact(
		narratorId: string,
		limit?: number,
		options: Omit<LoadModelHistoryOptions, "limit"> = {},
	): Promise<readonly ModelSourceRow[]> {
		const postgres = modelHistoryDatabase.postgresRuntime;
		if (
			modelHistoryDatabase.activeDatabaseBackend === "postgres" &&
			(!postgres || !modelHistoryDatabase.activePostgresReadUrl)
		)
			throw new Error("Model history PostgreSQL read source is unavailable");
		const backend =
			modelHistoryDatabase.activeDatabaseBackend === "postgres" && postgres
				? {
						backend: "postgres" as const,
						sql: postgres.client.sql,
						url: modelHistoryDatabase.activePostgresReadUrl ?? "",
					}
				: { backend: "sqlite" as const, sqlite: modelHistoryDatabase.sqlite };
		const source = await loadModelHistorySource(backend, narratorId, { ...options, limit });
		// Lifecycle/metadata-only rows are control-plane data, never provider boundaries.
		const messages = source.messages
			.filter(
				(message) =>
					!isCompactLifecycleMessage(message) &&
					!isMetadataOnlyEmptyReasoningAssistantMessage(message),
			)
			.map((message) => ({
				...message,
				toolCalls: latestToolCallAttempts(message.toolCalls),
			}));
		attachPrefixHistorySource(messages, source);
		return messages;
	},

	async getMessagesBefore(narratorId: string, beforeMessageId: string) {
		const targetRef = await db.query.narratorMessageRefs.findFirst({
			where: and(
				eq(narratorMessageRefs.narratorId, narratorId),
				eq(narratorMessageRefs.messageId, beforeMessageId),
			),
		});
		if (!targetRef) throw new NotFoundError("Message", beforeMessageId);

		const lastCompactRow = await db
			.select({ seq: narratorMessageRefs.seq })
			.from(narratorMessageRefs)
			.where(
				and(
					eq(narratorMessageRefs.narratorId, narratorId),
					eq(narratorMessageRefs.isCompact, 1),
					lt(narratorMessageRefs.seq, targetRef.seq),
				),
			)
			.orderBy(sql`${narratorMessageRefs.seq} DESC`)
			.limit(1);

		const compactSeq = lastCompactRow[0]?.seq;
		const lowerBound = compactSeq != null ? gt(narratorMessageRefs.seq, compactSeq) : sql`1=1`;

		const refRows = await db
			.select({ messageId: narratorMessageRefs.messageId, seq: narratorMessageRefs.seq })
			.from(narratorMessageRefs)
			.where(
				and(
					eq(narratorMessageRefs.narratorId, narratorId),
					lowerBound,
					lt(narratorMessageRefs.seq, targetRef.seq),
					isNull(narratorMessageRefs.segmentCompactId),
				),
			)
			.orderBy(narratorMessageRefs.seq);

		if (refRows.length === 0) return [];

		const messageIds = refRows.map((r) => r.messageId);
		const messages = fillBodies(
			await db.query.narratorMessages.findMany({
				where: inArray(narratorMessages.id, messageIds),
				...bodyColumns(),
				with: {
					toolCalls: messageToolCallsQueryOptions(),
					creator: { columns: { username: true } },
					narrator: { columns: { title: true } },
				},
			}),
		);

		const seqMap = new Map(refRows.map((r) => [r.messageId, r.seq]));
		messages.sort((a, b) => (seqMap.get(a.id) ?? 0) - (seqMap.get(b.id) ?? 0));
		// A failed earlier compact marker may sit inside this retry range. Keep it
		// visible in the transcript, but never summarize it into a later compact.
		const compactableMessages = messages.filter((message) => !isCompactLifecycleMessage(message));
		// A copy keeps its author: the sender label is the author's title, not the holder's.
		const authorIds = [
			...new Set(
				compactableMessages.flatMap((message) =>
					message.authorNarratorId && message.authorNarratorId !== message.narratorId
						? [message.authorNarratorId]
						: [],
				),
			),
		];
		const authorTitles = new Map(
			authorIds.length
				? (
						await db
							.select({ id: narrators.id, title: narrators.title })
							.from(narrators)
							.where(inArray(narrators.id, authorIds))
					).map((row) => [row.id, row.title])
				: [],
		);
		return compactableMessages.map((message) => ({
			...message,
			...(message.authorNarratorId && authorTitles.has(message.authorNarratorId)
				? { narrator: { title: authorTitles.get(message.authorNarratorId) ?? null } }
				: {}),
			toolCalls: latestToolCallAttempts(message.toolCalls),
		}));
	},

	async getEarliestMessages(narratorId: string, limit = 2) {
		const rows = await db
			.select({
				id: narratorMessages.id,
				narratorId: narratorMessages.narratorId,
				role: narratorMessages.role,
				contentJson: contentJsonSql(),
				contentText: narratorMessages.contentText,
				createdAt: narratorMessages.createdAt,
				textOwed: textOwedSql(),
			})
			.from(narratorMessageRefs)
			.innerJoin(narratorMessages, eq(narratorMessageRefs.messageId, narratorMessages.id))
			.where(
				and(
					eq(narratorMessageRefs.narratorId, narratorId),
					inArray(narratorMessages.role, ["user", "assistant"]),
					carriesTextSql(),
				),
			)
			.orderBy(narratorMessageRefs.seq)
			.limit(limit);
		return withOwedText(fillBodies(rows));
	},

	/** The session's own user/assistant turns since its last compact (`isTopLevelMessage`). */
	async _getPostCompactTopLevelRefs(narratorId: string, options: NarratorSurfaceReadBudget = {}) {
		const ownTurn = ownTurnSql(await this.ownTurnPlacement(narratorId));

		const lastCompactRow = await readQuery(
			db
				.select({ seq: narratorMessageRefs.seq })
				.from(narratorMessageRefs)
				.where(
					and(eq(narratorMessageRefs.narratorId, narratorId), eq(narratorMessageRefs.isCompact, 1)),
				)
				.orderBy(sql`${narratorMessageRefs.seq} DESC`)
				.limit(1),
			narratorSurfaceReadOptions(options),
		);

		const compactSeq = lastCompactRow[0]?.seq;

		return db
			.select({
				messageId: narratorMessageRefs.messageId,
				seq: narratorMessageRefs.seq,
			})
			.from(narratorMessageRefs)
			.innerJoin(narratorMessages, eq(narratorMessageRefs.messageId, narratorMessages.id))
			.where(
				and(
					eq(narratorMessageRefs.narratorId, narratorId),
					compactSeq != null ? gt(narratorMessageRefs.seq, compactSeq) : undefined,
					inArray(narratorMessages.role, ["user", "assistant"]),
					isNull(narratorMessageRefs.segmentCompactId),
					ownTurn,
				),
			)
			.orderBy(narratorMessageRefs.seq);
	},

	async getCompactBoundaryMessage(narratorId: string, keepPairs = 2): Promise<string | null> {
		const refs = await this._getPostCompactTopLevelRefs(narratorId);
		const keepCount = Math.max(1, Math.floor(keepPairs)) * 2;
		if (refs.length < keepCount + 2) return null;
		const boundaryRef = refs[refs.length - keepCount];
		return boundaryRef.messageId;
	},

	/**
	 * Emergency compact boundary used by context-overflow recovery.
	 *
	 * Unlike getCompactBoundaryMessage, this ignores the configured keepPairs and
	 * compacts everything except the most recent top-level message so that even a
	 * conversation with only a handful of messages (e.g. a single oversized
	 * message that blew the context window) still has something to summarize.
	 *
	 * Returns null only when there is genuinely nothing to compact (0 or 1
	 * post-compact messages), in which case no summary can reduce the context.
	 */
	async getEmergencyCompactBoundaryMessage(narratorId: string): Promise<string | null> {
		const refs = await this._getPostCompactTopLevelRefs(narratorId);
		// Need at least 2 messages: one to summarize + one to keep as the boundary.
		if (refs.length < 2) return null;
		// Keep only the most recent message; compact everything before it.
		const boundaryRef = refs[refs.length - 1];
		return boundaryRef.messageId;
	},

	async getRecentMessages(narratorId: string, limit = 4) {
		const rows = await db
			.select({
				id: narratorMessages.id,
				narratorId: narratorMessages.narratorId,
				role: narratorMessages.role,
				contentJson: contentJsonSql(),
				contentText: narratorMessages.contentText,
				createdAt: narratorMessages.createdAt,
				textOwed: textOwedSql(),
			})
			.from(narratorMessageRefs)
			.innerJoin(narratorMessages, eq(narratorMessageRefs.messageId, narratorMessages.id))
			.where(
				and(
					eq(narratorMessageRefs.narratorId, narratorId),
					inArray(narratorMessages.role, ["user", "assistant"]),
					carriesTextSql(),
				),
			)
			.orderBy(sql`${narratorMessageRefs.seq} DESC`)
			.limit(limit);
		return withOwedText(fillBodies(rows)).reverse();
	},

	/**
	 * Find the most recent assistant message that carries real text content,
	 * WITHOUT the compact-boundary restriction of getModelHistorySinceLastCompact.
	 *
	 * Needed because a background/mid-turn compact that finishes right before the
	 * subagent stops leaves the compact marker at the tail (highest seq). In that
	 * window getModelHistorySinceLastCompact() returns an empty set, so callers
	 * that derive the subagent's final answer (getSubagentFinalText /
	 * getSubagentResultMessageId) would wrongly see "(no output)". This query
	 * looks back across the boundary to recover the last thing the agent said.
	 *
	 * Bounded like getRecentMessages: narrow columns, seq DESC, small LIMIT. The
	 * first assistant message with non-empty text wins; the small limit guards
	 * against a short run of assistant messages that are tool-call-only.
	 */
	async getLatestAssistantTextAndId(
		narratorId: string,
		scanLimit = 10,
	): Promise<{ id: string; text: string } | null> {
		const rows = await db
			.select({
				id: narratorMessages.id,
				contentJson: contentJsonSql(),
			})
			.from(narratorMessageRefs)
			.innerJoin(narratorMessages, eq(narratorMessageRefs.messageId, narratorMessages.id))
			.where(
				and(
					eq(narratorMessageRefs.narratorId, narratorId),
					eq(narratorMessages.role, "assistant"),
					carriesTextSql(),
					isNull(narratorMessageRefs.segmentCompactId),
				),
			)
			.orderBy(sql`${narratorMessageRefs.seq} DESC`)
			.limit(Math.max(1, Math.floor(scanLimit)));

		for (const row of fillBodies(rows)) {
			const blocks = Array.isArray(row.contentJson)
				? (row.contentJson as Array<{ type: string; text?: string }>)
				: [];
			const text = blocks
				.filter((b) => b.type === "text" && b.text)
				.map((b) => b.text ?? "")
				.join("\n");
			if (text.trim()) return { id: row.id, text };
		}
		return null;
	},

	/**
	 * Return the summary and message id of the most recent SUCCESSFUL compact
	 * marker (isCompact=1), or null if none. Used as a fallback conclusion when a
	 * subagent stops immediately after a compact and has no post-compact assistant
	 * text — the compact summary is the best available description of its work.
	 */
	async getLatestSuccessfulCompactSummary(
		narratorId: string,
	): Promise<{ id: string; summary: string } | null> {
		const rows = await db
			.select({
				id: narratorMessages.id,
				contentJson: contentJsonSql(),
			})
			.from(narratorMessageRefs)
			.innerJoin(narratorMessages, eq(narratorMessageRefs.messageId, narratorMessages.id))
			.where(
				and(eq(narratorMessageRefs.narratorId, narratorId), eq(narratorMessageRefs.isCompact, 1)),
			)
			.orderBy(sql`${narratorMessageRefs.seq} DESC`)
			.limit(1);

		const row = fillBody(rows[0]);
		if (!row) return null;
		const blocks = Array.isArray(row.contentJson) ? row.contentJson : [];
		const compactBlock = blocks.map(parseCompactMessageBlock).find(Boolean);
		const summary = typeof compactBlock?.summary === "string" ? compactBlock.summary : "";
		if (!summary.trim()) return null;
		return { id: row.id, summary };
	},

	/**
	 * Bounded recovery scan for timelines that cannot paginate because one message
	 * blew past the history-aggregation budget. Deliberately SQL-level only: no
	 * content_json parse, no tool I/O, and never through resolveAggregateScopeTx —
	 * that is the very path which is already throwing.
	 */
	async getHistoryRecovery(narratorId: string): Promise<{
		candidates: Array<{
			messageId: string;
			seq: number;
			role: string;
			createdAt: string;
			toolCount: number;
			byteSize: number;
			preview: string | null;
			latest: boolean;
		}>;
		thresholds: { toolCount: number; byteSize: number };
	}> {
		const toolCount = sql<number>`(
			SELECT COUNT(*) FROM narrator_tool_calls
			WHERE narrator_tool_calls.message_id = ${narratorMessages.id}
				AND narrator_tool_calls.is_file_history_checkpoint = 0
				AND narrator_tool_calls.is_internal = 0
		)`;
		const byteSize = storedBodyBytesSql();
		const rows = await db
			.select({
				messageId: narratorMessageRefs.messageId,
				seq: narratorMessageRefs.seq,
				role: narratorMessages.role,
				createdAt: narratorMessages.createdAt,
				toolCount,
				byteSize,
				preview: sql<string | null>`substr(COALESCE(${narratorMessages.contentText}, ''), 1, 160)`,
			})
			.from(narratorMessageRefs)
			.innerJoin(narratorMessages, eq(narratorMessageRefs.messageId, narratorMessages.id))
			.where(
				and(
					eq(narratorMessageRefs.narratorId, narratorId),
					isNull(narratorMessageRefs.segmentCompactId),
					sql`(
						(SELECT COUNT(*) FROM narrator_tool_calls
						 WHERE narrator_tool_calls.message_id = ${narratorMessages.id}
						   AND narrator_tool_calls.is_file_history_checkpoint = 0
						   AND narrator_tool_calls.is_internal = 0)
						> ${HISTORY_RECOVERY_TOOL_COUNT}
						OR ${byteSize} > ${HISTORY_RECOVERY_BYTE_SIZE}
					)`,
				),
			)
			.orderBy(sql`${narratorMessageRefs.seq} DESC`)
			.limit(HISTORY_RECOVERY_CANDIDATES);
		const maxSeqRow = await db
			.select({ maxSeq: sql<number | null>`MAX(${narratorMessageRefs.seq})` })
			.from(narratorMessageRefs)
			.where(
				and(
					eq(narratorMessageRefs.narratorId, narratorId),
					isNull(narratorMessageRefs.segmentCompactId),
				),
			);
		const maxSeq = maxSeqRow[0]?.maxSeq ?? null;
		return {
			candidates: rows.map((row) => ({
				...row,
				latest: row.seq === maxSeq,
			})),
			thresholds: {
				toolCount: HISTORY_RECOVERY_TOOL_COUNT,
				byteSize: HISTORY_RECOVERY_BYTE_SIZE,
			},
		};
	},

	/**
	 * Where this session's own turns are placed (`ownTurnPlacementOf`): the tool call its
	 * run delivers to, `null` for none.
	 */
	async ownTurnPlacement(narratorId: string): Promise<OwnTurnPlacement> {
		const narrator = await db.query.narrators.findFirst({
			where: eq(narrators.id, narratorId),
			columns: RUNTIME_SOURCE_COLUMNS,
		});
		return narrator ? ownTurnPlacementOf(narrator) : null;
	},

	/**
	 * The monotonic message version for a narrator, used by the WS sync protocol
	 * (sync_check / subscribe short-circuit) to decide whether a client is already
	 * up to date and can skip a full catch-up query.
	 *
	 * IMPLICIT CONTRACT — every persistence path that bumps `messageVersion` MUST
	 * also emit a matching realtime broadcast (message / message_updated /
	 * messages_deleted / compact / …). The sync protocol treats an unchanged
	 * version as "nothing to replay", so a version bump WITHOUT a broadcast would
	 * silently strand the client on the old view until its next focus sync_check.
	 * The inverse (broadcast without a version bump) is fine — it just means an
	 * extra sync_check may return catch_up. When adding a new write path, keep the
	 * "bump version ⟺ broadcast" pairing intact.
	 */
	async getMessageVersion(narratorId: string): Promise<number> {
		const row = await db
			.select({ messageVersion: messageVersionOf(narrators) })
			.from(narrators)
			.where(eq(narrators.id, narratorId))
			.get();
		return row?.messageVersion ?? 0;
	},

	/**
	 * Resolve a message id to the top-level seq used by the chunk manifest.
	 *
	 * This is the lightweight replacement for the old around-window query: it only
	 * reads narrow indexed columns and never returns content_json/message trees.
	 * A session's own turns (`isTopLevelMessage`: no placement, or placed under the
	 * tool call its run delivers to) are their own location. A nested message is
	 * resolved by walking parent tool-use ownership until a referenced top-level
	 * message is found.
	 */
	async getMessageLocation(
		narratorId: string,
		messageId: string,
	): Promise<{
		messageId: string;
		topLevelMessageId: string;
		seq: number;
	}> {
		const [placement, target] = await Promise.all([
			this.ownTurnPlacement(narratorId),
			db.query.narratorMessages.findFirst({
				where: eq(narratorMessages.id, messageId),
				columns: { id: true, parentToolUseId: true },
			}),
		]);
		if (!target) throw new NotFoundError("Message", messageId);

		// Jumping to a message (from search, or a citation) may target history a lazy
		// fork has not materialized yet. Resolve it against the lineage and pull in
		// everything down to it, so the location — and the surrounding page the client
		// fetches next — actually exist locally.
		if (modelHistoryDatabase.activeDatabaseBackend === "sqlite")
			await ensureRefsCoverMessage(narratorId, messageId);

		const findVisibleRef = async (candidateMessageId: string) =>
			db.query.narratorMessageRefs.findFirst({
				where: and(
					eq(narratorMessageRefs.narratorId, narratorId),
					eq(narratorMessageRefs.messageId, candidateMessageId),
					isNull(narratorMessageRefs.segmentCompactId),
				),
				columns: { seq: true },
			});

		const directRef = await findVisibleRef(target.id);
		if (directRef && isTopLevelMessage(target, placement)) {
			return { messageId: target.id, topLevelMessageId: target.id, seq: directRef.seq };
		}

		let parentToolUseId = target.parentToolUseId;
		for (let depth = 0; parentToolUseId && depth < 32; depth++) {
			const candidates = await db
				.select({
					messageId: narratorToolCalls.messageId,
					parentToolUseId: narratorMessages.parentToolUseId,
					seq: narratorMessageRefs.seq,
				})
				.from(narratorToolCalls)
				.innerJoin(narratorMessages, eq(narratorToolCalls.messageId, narratorMessages.id))
				.innerJoin(
					narratorMessageRefs,
					and(
						eq(narratorToolCalls.messageId, narratorMessageRefs.messageId),
						eq(narratorMessageRefs.narratorId, narratorId),
						isNull(narratorMessageRefs.segmentCompactId),
					),
				)
				.where(eq(narratorToolCalls.toolUseId, parentToolUseId))
				.orderBy(narratorMessageRefs.seq)
				.limit(10);
			if (candidates.length === 0) break;

			let nextParentToolUseId: string | null = null;
			for (const candidate of candidates) {
				if (candidate.parentToolUseId) {
					nextParentToolUseId = candidate.parentToolUseId;
					continue;
				}
				return {
					messageId: target.id,
					topLevelMessageId: candidate.messageId,
					seq: candidate.seq,
				};
			}
			parentToolUseId = nextParentToolUseId;
		}

		if (directRef)
			return { messageId: target.id, topLevelMessageId: target.id, seq: directRef.seq };
		throw new NotFoundError("Message", messageId);
	},

	getPretextWindowManifest,

	/**
	 * A transport window, not a unit of layout. A resource boundary can shorten the
	 * contiguous sequence of refs, never change the projection of an admitted row.
	 */
	async getPretextDocumentPage(
		narratorId: string,
		opts: {
			afterSeq?: number;
			beforeSeq?: number;
			olderTarget?: OlderHistoryTarget;
			aroundSeq?: number;
			limit?: number;
			messageVersion?: number;
			signal?: AbortSignal;
		} = {},
	) {
		const deadlineAt = Date.now() + 10_000;
		assertDisplayReadActive(opts.signal, deadlineAt);
		const olderTarget =
			opts.beforeSeq != null &&
			Number.isSafeInteger(opts.beforeSeq) &&
			opts.afterSeq == null &&
			opts.aroundSeq == null
				? opts.olderTarget
				: undefined;
		const ceiling = olderTarget ? OLDER_HISTORY_MAX_REFS : 100;
		const limit = Math.min(Math.max(Math.trunc(opts.limit ?? ceiling), 1), ceiling);
		const hasAroundSeq =
			opts.afterSeq == null &&
			opts.beforeSeq == null &&
			opts.aroundSeq != null &&
			Number.isFinite(opts.aroundSeq);
		const aroundTarget = hasAroundSeq ? Math.trunc(opts.aroundSeq as number) : undefined;
		const aroundBeforeLimit = hasAroundSeq ? Math.min(20, Math.floor(limit / 4)) : 0;
		const aroundAfterLimit = hasAroundSeq ? Math.max(1, limit - aroundBeforeLimit) : 0;
		// A lazy fork only materialized the refs after its parent's last compact.
		// Reading older than `beforeSeq` (or around `aroundSeq`) means reading rows
		// BELOW it, so the backfill must cover the whole requested page — and it must
		// happen BEFORE the messageVersion snapshot below: materializing refs bumps
		// the version, and the page's own consistency check would otherwise fire on
		// the backfill it itself triggered.
		const readBudget = { signal: opts.signal, deadlineAt };
		// Only SQLite has lazy fork refs. Optional discovery must not route a
		// normal tail read through the SQLite-only backfill admission check.
		const canProbeLineage = modelHistoryDatabase.activeDatabaseBackend === "sqlite";
		if (opts.beforeSeq != null && Number.isFinite(opts.beforeSeq)) {
			await ensureRefsCoverSeq(
				narratorId,
				Math.trunc(opts.beforeSeq as number) - limit,
				readBudget,
			);
		} else if (canProbeLineage && aroundTarget != null) {
			await ensureRefsCoverSeq(narratorId, aroundTarget - aroundBeforeLimit, readBudget);
		}
		// The version check below is an optimistic-concurrency guard, and on a live
		// narrator it loses often: every committed block, tool completion and child
		// subagent row bumps `messageVersion`, while one page build awaits dozens of
		// reads. Surfacing each lost race as a 409 made the first screen of a running
		// narrator fail routinely. An unpinned read accepts drift that left its window
		// in place (see `assertDocumentUnchanged`) and rebuilds against the new
		// revision when the window moved — bounded by attempts and the shared
		// deadline. A pinned read (`opts.messageVersion`) still fails fast.
		const driftErrors = new WeakSet<AppError>();
		const markDrift = (error: AppError) => {
			driftErrors.add(error);
			return error;
		};
		const maxAttempts = opts.messageVersion == null ? PRETEXT_PAGE_DRIFT_ATTEMPTS : 1;
		const buildPage = async () => {
			const narratorMeta = await db.query.narrators.findFirst({
				where: eq(narrators.id, narratorId),
				columns: RUNTIME_SOURCE_COLUMNS,
				extras: (n) => ({ messageVersion: messageVersionOf(n).as("nrt_message_version") }),
			});
			const placement = narratorMeta ? ownTurnPlacementOf(narratorMeta) : null;
			const messageVersion = narratorMeta?.messageVersion ?? 0;
			if (opts.messageVersion != null && opts.messageVersion !== messageVersion)
				throw new AppError(
					"Narrator document changed before the exact-layout page was built",
					409,
					"PRETEXT_DOCUMENT_CHANGED",
				);
			// "Top-level message" is expressed as a correlated EXISTS rather than the
			// inner join this used to be, because the join form admitted a catastrophic
			// plan: SQLite drove from `narrator_messages` through
			// `idx_messages_parent_tool_use_lookup`, whose `parent_tool_use_id IS NULL`
			// predicate matches ~90% of all messages, re-looked-up every ref and sorted
			// the whole set in a temp B-tree merely to read the newest `limit` rows.
			// That is the FIRST request of every narrator open, and it measured 306ms
			// on a 131k-message library (p50 8.1s end to end in the logs).
			//
			// As EXISTS the planner walks `idx_narrator_refs_seq` in `seq DESC` order
			// and stops after `limit + 1` rows, since the subquery is answered by the
			// message primary key. Measured 0.07ms — row-for-row identical on the 12
			// largest narrators, for the tail page and the `beforeSeq` scroll-up page
			// alike. Deliberately NOT an `INDEXED BY` hint: this spelling needs no
			// SQLite-only syntax, so it stays off the dialect-migration ledger.
			// The session's own turns (`isTopLevelMessage`).
			const ownTurn = ownTurnSql(placement);
			const isTopLevelRef = (condition: SQL) =>
				exists(
					db
						.select({ one: sql`1` })
						.from(narratorMessages)
						.where(and(eq(narratorMessages.id, narratorMessageRefs.messageId), condition)),
				);
			const baseConditions = [
				eq(narratorMessageRefs.narratorId, narratorId),
				isNull(narratorMessageRefs.segmentCompactId),
				...(ownTurn ? [isTopLevelRef(ownTurn)] : []),
			];

			// `afterSeq` → ascending page after the cursor (kept for compatibility with
			// the legacy full-document loader/tests). Otherwise the newest `limit` rows
			// are taken descending and reversed to ascending: no argument = tail page
			// (first screen), `beforeSeq` = the page immediately older than that seq
			// (reverse infinite scroll toward the top).
			const ascending = opts.afterSeq != null && Number.isFinite(opts.afterSeq);
			const conditions = [...baseConditions];
			if (ascending) {
				conditions.push(gt(narratorMessageRefs.seq, Math.trunc(opts.afterSeq as number)));
			} else if (opts.beforeSeq != null && Number.isFinite(opts.beforeSeq)) {
				conditions.push(lt(narratorMessageRefs.seq, Math.trunc(opts.beforeSeq)));
			}

			const loadWindow = async () => {
				if (aroundTarget != null) {
					const [olderRows, newerRows] = await Promise.all([
						db
							.select({ messageId: narratorMessageRefs.messageId, seq: narratorMessageRefs.seq })
							.from(narratorMessageRefs)
							.where(and(...baseConditions, lt(narratorMessageRefs.seq, aroundTarget)))
							.orderBy(desc(narratorMessageRefs.seq))
							.limit(aroundBeforeLimit + 1),
						db
							.select({ messageId: narratorMessageRefs.messageId, seq: narratorMessageRefs.seq })
							.from(narratorMessageRefs)
							.where(and(...baseConditions, gte(narratorMessageRefs.seq, aroundTarget)))
							.orderBy(asc(narratorMessageRefs.seq))
							.limit(aroundAfterLimit + 1),
					]);
					const hasOlderAround = olderRows.length > aroundBeforeLimit;
					const hasNewerAround = newerRows.length > aroundAfterLimit;
					const olderSlice = hasOlderAround ? olderRows.slice(0, aroundBeforeLimit) : olderRows;
					olderSlice.reverse();
					const newerSlice = hasNewerAround ? newerRows.slice(0, aroundAfterLimit) : newerRows;
					return {
						pageRows: [...olderSlice, ...newerSlice],
						hasMoreInDirection: hasNewerAround,
						hasOlderAround,
					};
				}
				const refsQuery = db
					.select({ messageId: narratorMessageRefs.messageId, seq: narratorMessageRefs.seq })
					.from(narratorMessageRefs)
					.where(and(...conditions))
					.orderBy(ascending ? asc(narratorMessageRefs.seq) : desc(narratorMessageRefs.seq))
					.limit(limit + 1);
				const refRows = olderTarget
					? await readQuery(refsQuery, narratorSurfaceReadOptions(readBudget))
					: await refsQuery;
				const hasMoreInDirection = refRows.length > limit;
				const pageRows = hasMoreInDirection ? refRows.slice(0, limit) : refRows;
				// Descending queries return newest-first; flip to the ascending order the
				// exact-layout builder always consumes.
				if (!ascending) pageRows.reverse();
				return { pageRows, hasMoreInDirection, hasOlderAround: false };
			};
			let window = await loadWindow();
			// A numeric gap can be much wider than a page (segment compaction, or
			// a sparse fork). Find the nearest *visible top-level* ancestor off main,
			// then materialize through it once. Retrying the same empty cursor would
			// never make progress. The ordinary version check still fences this read.
			if (canProbeLineage && !window.pageRows.length && !ascending && aroundTarget == null) {
				const before = opts.beforeSeq ?? Number.MAX_SAFE_INTEGER;
				for (const step of await resolveLazyLineage(narratorId, readBudget)) {
					const [older] = await readQuery(
						db
							.select({ seq: narratorMessageRefs.seq })
							.from(narratorMessageRefs)
							.where(
								and(
									eq(narratorMessageRefs.narratorId, step.parentNarratorId),
									lt(narratorMessageRefs.seq, Math.min(before, step.upperBoundSeq)),
									isNull(narratorMessageRefs.segmentCompactId),
									ownTurn ? isTopLevelRef(ownTurn) : undefined,
								),
							)
							.orderBy(desc(narratorMessageRefs.seq))
							.limit(1),
						narratorSurfaceReadOptions(readBudget),
					);
					if (!older) continue;
					await ensureRefsCoverSeq(narratorId, older.seq, readBudget);
					window = await loadWindow();
					if (!window.pageRows.length)
						throw new AppError("Inherited history moved", 409, "DISPLAY_PAGE_REFERENCES_CHANGED");
					break;
				}
			}
			const { pageRows, hasMoreInDirection, hasOlderAround } = window;
			// Most version bumps on a live narrator rewrite bodies in place (a block
			// commit, a tool result, a child row's parent bump) and leave the page's
			// ordered top-level ids untouched. Such a page is not torn: its content is
			// at least as new as the snapshot it reports, and sync catch-up from that
			// snapshot replays the rest. So an unpinned read only rebuilds when the
			// window itself moved (insert, delete, compact). A pinned read is one page
			// of a multi-page walk and must observe exactly one revision.
			const assertDocumentUnchanged = async () => {
				assertDisplayReadActive(opts.signal, deadlineAt);
				if ((await this.getMessageVersion(narratorId)) === messageVersion) return;
				const drift = () =>
					markDrift(
						new AppError(
							"Narrator document changed while the exact-layout page was being built",
							409,
							"PRETEXT_DOCUMENT_CHANGED",
						),
					);
				if (opts.messageVersion != null) throw drift();
				const current = await loadWindow();
				if (
					current.hasMoreInDirection !== hasMoreInDirection ||
					current.hasOlderAround !== hasOlderAround ||
					!sameTransportWindow(pageRows, current.pageRows)
				)
					throw drift();
			};

			if (pageRows.length === 0) {
				await assertDocumentUnchanged();
				return {
					messages: [],
					minSeq: null,
					maxSeq: null,
					// Mirrors the non-empty descending branch: a `beforeSeq` page is by
					// definition preceded by newer rows the caller already holds.
					hasNext: !ascending && opts.beforeSeq != null,
					hasPrev: false,
					messageVersion,
				};
			}

			// An interior jump admits its target before either neighbour. If the target
			// was compacted away, prefer the next visible row, then the last older one.
			const target =
				aroundTarget == null ? -1 : pageRows.findIndex((row) => row.seq >= aroundTarget);
			const anchor = ascending ? 0 : target < 0 ? pageRows.length - 1 : target;
			const admitted = olderTarget
				? await readCompactHistoryWindow(
						narratorId,
						pageRows,
						olderTarget,
						placement,
						deadlineAt,
						opts.signal,
					)
				: await readHistoryWindow(narratorId, pageRows, anchor, placement, deadlineAt, opts.signal);
			const tree = stripProviderMetadata(stripRedundantToolCallRows(admitted.tree));
			const minSeq = admitted.rows[0].seq;
			const maxSeq = admitted.rows[admitted.rows.length - 1].seq;
			const omittedOlder = minSeq !== pageRows[0].seq;
			const omittedNewer = maxSeq !== pageRows[pageRows.length - 1].seq;

			let hasPrev: boolean;
			let hasNext: boolean;
			// A lazy fork can be out of local refs while its parent still holds older
			// history, so "no more rows here" is not the same as "start of history" —
			// the lazy-aware probe keeps hasPrev true until the lineage is exhausted.
			const probeUnmaterializedBelow = async (): Promise<boolean> =>
				canProbeLineage &&
				minSeq != null &&
				(await hasUnmaterializedRefsBelow(narratorId, minSeq, readBudget));
			if (aroundTarget != null) {
				hasPrev = omittedOlder || hasOlderAround || (await probeUnmaterializedBelow());
				hasNext = omittedNewer || hasMoreInDirection;
			} else if (ascending) {
				// Ascending page after `afterSeq`: more-in-direction means newer rows
				// remain; probe once (indexed LIMIT 1) for anything older than the window.
				hasNext = omittedNewer || hasMoreInDirection;
				hasPrev =
					(minSeq != null &&
						(
							await db
								.select({ seq: narratorMessageRefs.seq })
								.from(narratorMessageRefs)
								.innerJoin(narratorMessages, eq(narratorMessageRefs.messageId, narratorMessages.id))
								.where(and(...baseConditions, lt(narratorMessageRefs.seq, minSeq)))
								.limit(1)
						).length > 0) ||
					(await probeUnmaterializedBelow());
			} else {
				// Descending newest page: more-in-direction means older rows remain. The
				// tail page has nothing newer; a `beforeSeq` page is by definition
				// preceded by the newer rows the caller already holds.
				hasPrev = omittedOlder || hasMoreInDirection || (await probeUnmaterializedBelow());
				hasNext = opts.beforeSeq != null;
			}

			await assertDocumentUnchanged();
			return { messages: tree, minSeq, maxSeq, hasNext, hasPrev, messageVersion };
		};
		for (let attempt = 1; ; attempt++) {
			try {
				return await buildPage();
			} catch (error) {
				if (!(error instanceof AppError) || !driftErrors.has(error) || attempt >= maxAttempts)
					throw error;
			}
			await waitForPretextDriftRetry(attempt, opts.signal, deadlineAt);
		}
	},

	async getMessagesAfter(narratorId: string, after: CatchUpCursor, limit = 200) {
		const placement = await this.ownTurnPlacement(narratorId);
		const ownTurn = ownTurnSql(placement);
		const inputCursor: CatchUpCursor = after;

		let parentAnchorSeq: number | null = null;
		/** When the client's top-level anchor row was written; see `hasRowInsertedBelowAnchor`. */
		let parentAnchorCreatedAt: string | null = null;
		let parentLastMessageId = inputCursor.parentLastMessageId;
		const baseChildAnchors = new Map<string, CatchUpChildAnchor>();

		async function addOpenAnchorsForMessage(messageId: string) {
			const rows = await db.query.narratorToolCalls.findMany({
				where: and(
					eq(narratorToolCalls.messageId, messageId),
					eq(narratorToolCalls.isInternal, false),
				),
				columns: { toolUseId: true },
				limit: AGGREGATE_METADATA_LIMIT + 1,
			});
			assertAggregateBudget(rows.length);
			for (const row of rows) {
				upsertCursorChildAnchor(baseChildAnchors, { parentToolUseId: row.toolUseId });
			}
		}

		if (parentLastMessageId) {
			const parentRef = await db.query.narratorMessageRefs.findFirst({
				where: and(
					eq(narratorMessageRefs.narratorId, narratorId),
					eq(narratorMessageRefs.messageId, parentLastMessageId),
				),
				columns: { seq: true },
			});
			const parentMessage = await db.query.narratorMessages.findFirst({
				where: eq(narratorMessages.id, parentLastMessageId),
				columns: { narratorId: true, parentToolUseId: true, createdAt: true },
			});
			if (parentMessage?.parentToolUseId && !isTopLevelMessage(parentMessage, placement)) {
				const childAnchorMessageId = parentLastMessageId;
				const scope = db.transaction(
					(tx) =>
						resolveAggregateScopeTx(tx, narratorId, [parentMessage.parentToolUseId as string]),
					{ behavior: "deferred" },
				);
				const toolParent = scope.parents.get(parentMessage.parentToolUseId);
				const visibleInline = scope.inlineRows.some((row) => row.id === childAnchorMessageId);
				const visibleSubagent = scope.owners.some(
					(owner) => owner.subagentNarratorId === parentMessage.narratorId,
				);
				if (toolParent && (visibleInline || visibleSubagent)) {
					parentAnchorSeq = toolParent.callerSeq;
					parentLastMessageId = toolParent.messageId;
					upsertCursorChildAnchor(baseChildAnchors, {
						parentToolUseId: parentMessage.parentToolUseId,
						narratorId,
						lastMessageId: visibleInline ? childAnchorMessageId : undefined,
					});
				}
			} else if (parentRef) {
				parentAnchorSeq = parentRef.seq;
				parentAnchorCreatedAt = parentMessage?.createdAt ?? null;
				await addOpenAnchorsForMessage(parentLastMessageId);
			}
		}

		for (const anchor of inputCursor.childAnchors ?? []) {
			if (anchor.parentToolUseId) upsertCursorChildAnchor(baseChildAnchors, anchor);
		}

		const resolvedAnchors = await resolveCatchUpChildAnchors(
			narratorId,
			trimCursorChildAnchors(baseChildAnchors),
		);
		const resolvedChildAnchors = resolvedAnchors.messageAnchors;
		const cursorChildAnchors = trimCursorChildAnchors(
			new Map<string, CatchUpChildAnchor>([
				...[...resolvedChildAnchors].map(
					([toolUseId, { seq: _seq, ...anchor }]) => [toolUseId, anchor] as const,
				),
				...resolvedAnchors.subagentAnchors,
			]),
		);
		const subagentActivities = await loadSubagentActivityCatchUp(narratorId, [
			...resolvedAnchors.subagentAnchors.keys(),
		]);

		if (parentAnchorSeq == null && resolvedChildAnchors.size === 0) {
			if (subagentActivities.length > 0) {
				return {
					topLevel: [],
					orphanChildren: [],
					subagentActivities,
					hitLimit: false,
					cursor: buildCatchUpCursor({
						parentLastMessageId,
						baseChildAnchors: cursorChildAnchors,
						topMessages: [],
						childMessages: [],
					}),
				};
			}
			return { topLevel: [], orphanChildren: [], subagentActivities, hitLimit: true };
		}

		const childWhere = combineOrConditions(
			[...resolvedChildAnchors.values()].map((anchor) => childCatchUpCondition(anchor)),
		);

		// Fetch ref rows directly with LIMIT (limit + 1) instead of running a
		// full count(*) first. If either stream returns more than `limit` rows we
		// already know we're over the threshold, so we can short-circuit to a
		// full reload without reading any large message payloads. This avoids the
		// expensive count(*) range scan when the catch-up anchor is far behind.
		let refRows: Array<{ messageId: string; seq: number }> = [];
		if (parentAnchorSeq != null) {
			const rowConditions = [
				eq(narratorMessageRefs.narratorId, narratorId),
				gt(narratorMessageRefs.seq, parentAnchorSeq),
				isNull(narratorMessageRefs.segmentCompactId),
			];
			if (ownTurn) rowConditions.push(ownTurn);
			refRows = await db
				.select({
					messageId: narratorMessageRefs.messageId,
					seq: narratorMessageRefs.seq,
				})
				.from(narratorMessageRefs)
				.innerJoin(narratorMessages, eq(narratorMessageRefs.messageId, narratorMessages.id))
				.where(and(...rowConditions))
				.orderBy(sql`${narratorMessageRefs.seq} ASC`)
				.limit(limit + 1);
		}

		// CROSS JOIN fixes join order, not index choice: ANALYZE can turn the OR
		// into a global message scan when parentToolUseId is mostly NULL. On SQLite,
		// the existing index plus a message-only IN predicate keeps this a seek.
		// Resolved anchors all use the caller's refs, never a cursor's narratorId.
		const sqliteChildLookup = modelHistoryDatabase.activeDatabaseBackend === "sqlite";
		const childRefRows: Array<{ messageId: string; seq: number }> = childWhere
			? await db
					.select({
						messageId: narratorMessageRefs.messageId,
						seq: narratorMessageRefs.seq,
					})
					.from(
						sqliteChildLookup
							? sql`${narratorMessages} INDEXED BY idx_messages_parent_tool_use_lookup`
							: narratorMessages,
					)
					.crossJoin(narratorMessageRefs)
					.where(
						and(
							eq(narratorMessageRefs.messageId, narratorMessages.id),
							eq(narratorMessageRefs.narratorId, narratorId),
							isNull(narratorMessageRefs.segmentCompactId),
							sqliteChildLookup
								? inArray(narratorMessages.parentToolUseId, [...resolvedChildAnchors.keys()])
								: undefined,
							childWhere,
						),
					)
					.orderBy(sql`${narratorMessageRefs.seq} ASC`)
					.limit(limit + 1)
			: [];

		// Either stream returning more than `limit` rows means we're past the
		// catch-up threshold. Short-circuit to a full reload before reading any
		// large message payloads (content_json / input_json / output_json).
		if (refRows.length + childRefRows.length > limit) {
			return { topLevel: [], orphanChildren: [], subagentActivities, hitLimit: true };
		}

		// Catch-up only replays rows ABOVE the anchor. A row the server inserted
		// below it while this client was away (a compact marker placed at its
		// boundary, which shifts every later seq) can never arrive that way, and its
		// realtime broadcast went to a socket that no longer existed. Answer with a
		// full reload instead of an incomplete delta (or an empty `sync_ok`). Runs
		// after the limit check, so the rows written since the anchor are few.
		if (
			parentAnchorSeq != null &&
			parentAnchorCreatedAt &&
			(await hasRowInsertedBelowAnchor(narratorId, {
				seq: parentAnchorSeq,
				createdAt: parentAnchorCreatedAt,
				ownTurn,
			}))
		) {
			return { topLevel: [], orphanChildren: [], subagentActivities, hitLimit: true };
		}

		if (refRows.length === 0 && childRefRows.length === 0) {
			const cursor = buildCatchUpCursor({
				parentLastMessageId,
				baseChildAnchors: cursorChildAnchors,
				topMessages: [],
				childMessages: [],
			});
			return { topLevel: [], orphanChildren: [], subagentActivities, hitLimit: false, cursor };
		}

		const allRefRows = [...refRows, ...childRefRows];
		const messageIds = [...new Set(allRefRows.map((r) => r.messageId))];
		const allMessages = await loadAggregateRefMessages(
			narratorId,
			messageIds,
			EXACT_TOOL_IO_BUDGET,
		);

		const seqMap = new Map(allRefRows.map((r) => [r.messageId, r.seq]));
		allMessages.sort((a, b) => (seqMap.get(a.id) ?? 0) - (seqMap.get(b.id) ?? 0));
		attachMessageSeqs(allMessages, seqMap);

		const topMsgs = [] as typeof allMessages;
		const childMsgs = [] as typeof allMessages;
		for (const msg of allMessages) {
			if (isTopLevelMessage(msg, placement)) {
				msg.parentToolUseId = null;
				topMsgs.push(msg);
			} else {
				childMsgs.push(msg);
			}
		}

		const newTopToolUseIds = collectToolUseIds(topMsgs);
		const newTopSubagentToolUseIdSet = new Set(collectSubagentToolUseIds(topMsgs));
		const inlineTopToolUseIds = newTopToolUseIds.filter(
			(toolUseId) => !newTopSubagentToolUseIdSet.has(toolUseId),
		);
		const existingChildIds = new Set(childMsgs.map((m) => m.id));
		if (inlineTopToolUseIds.length > 0) {
			const extraChildren = await loadAggregateInlineMessages(narratorId, inlineTopToolUseIds);
			for (const child of extraChildren) {
				if (!existingChildIds.has(child.id)) childMsgs.push(child);
			}
		}

		const topActivities = await loadSubagentActivitiesForToolUseIds(narratorId, [
			...newTopSubagentToolUseIdSet,
		]);
		attachSubagentActivities(topMsgs, topActivities);
		const awaitAgentIds = await resolveAwaitAgentIdsForMessages([...topMsgs, ...childMsgs]);
		const tree = attachAwaitAgentNarratorIds(
			enrichToolUseBlocks(buildMessageTree([...topMsgs, ...childMsgs])),
			awaitAgentIds,
		);

		const newTopToolUseIdSet = new Set(newTopToolUseIds);
		const candidateOrphans = [] as typeof childMsgs;
		for (const child of childMsgs) {
			if (!child.parentToolUseId) continue;
			if (!newTopToolUseIdSet.has(child.parentToolUseId)) candidateOrphans.push(child);
		}

		const orphanChildren = candidateOrphans.map((c) => ({ ...c, children: [] }));
		const lastTopMessageId = topMsgs[topMsgs.length - 1]?.id ?? parentLastMessageId;
		const cursor = buildCatchUpCursor({
			parentLastMessageId: lastTopMessageId,
			baseChildAnchors: cursorChildAnchors,
			topMessages: topMsgs,
			childMessages: childMsgs,
		});

		return {
			topLevel: await attachSendTargetDetails(tree),
			orphanChildren: await attachSendTargetDetails(
				attachAwaitAgentNarratorIds(enrichToolUseBlocks(orphanChildren), awaitAgentIds),
			),
			subagentActivities,
			hitLimit: false,
			cursor,
		};
	},

	async getToolCallDetail(narratorId: string, toolUseId: string, reference?: ToolDetailReference) {
		return db.transaction((tx) => getToolCallDetailTx(tx, narratorId, toolUseId, reference));
	},

	async getToolCallPreviewMetadata(
		narratorId: string,
		toolUseId: string,
		reference?: ToolDetailReference,
	) {
		return db.transaction((tx) => {
			const selected = selectVisibleToolCallTx(tx, narratorId, toolUseId, reference);
			const row = tx
				.select({
					...toolEditPreviewColumns,
					payloadCleared: sql<boolean>`(${sql.raw(CLEARED_TOOL_OUTPUT_SQL)})`,
				})
				.from(narratorToolCalls)
				.where(eq(narratorToolCalls.id, selected.id))
				.get();
			if (!row) throw new NotFoundError("ToolCall", toolUseId);
			return row;
		});
	},

	async readCompactSummaryDetail(narratorId: string, messageId: string, signal: AbortSignal) {
		signal.throwIfAborted();
		if (modelHistoryDatabase.activeDatabaseBackend !== "sqlite") {
			return narratorMessageQueriesUnlocked.getCompactSummary(narratorId, messageId);
		}
		return readSqliteCompactSummaryDetail(narratorId, messageId, signal);
	},

	async readSegmentCompactSummaryDetail(
		narratorId: string,
		messageId: string,
		signal: AbortSignal,
	) {
		signal.throwIfAborted();
		if (modelHistoryDatabase.activeDatabaseBackend === "sqlite") {
			return readSqliteCompactSummaryDetail(narratorId, messageId, signal, true);
		}

		const msg = fillBody(
			await db.query.narratorMessages.findFirst({
				where: and(
					eq(narratorMessages.id, messageId),
					eq(narratorMessages.narratorId, narratorId),
					eq(narratorMessages.role, "user"),
				),
				...bodyColumns({ id: true, contentJson: true, createdAt: true }),
			}),
		);
		signal.throwIfAborted();
		if (!msg) throw new NotFoundError("Message", messageId);
		const detail = storedSegmentCompactDetail(msg.contentJson, msg.createdAt);
		if (!detail) throw new NotFoundError("CompactSummary", messageId);
		return withLiveCompactDetail(narratorId, messageId, detail);
	},

	async getCompactSummary(narratorId: string, messageId: string) {
		return db.transaction((tx) => {
			const msg = fillBody(
				tx.query.narratorMessages
					.findFirst({
						...bodyColumns({
							id: true,
							contentJson: true,
							tokensIn: true,
							contextPercent: true,
						}),
						where: and(eq(narratorMessages.id, messageId), eq(narratorMessages.role, "system")),
					})
					.sync(),
			);
			const ref = tx.query.narratorMessageRefs
				.findFirst({
					where: and(
						eq(narratorMessageRefs.narratorId, narratorId),
						eq(narratorMessageRefs.messageId, messageId),
					),
					columns: { seq: true, isCompact: true },
				})
				.sync();
			if (!msg || !ref) throw new NotFoundError("Message", messageId);

			const blocks = Array.isArray(msg.contentJson) ? msg.contentJson : [];
			const compactBlock = blocks.map(parseCompactMessageBlock).find(Boolean);
			if (!compactBlock) throw new NotFoundError("CompactSummary", messageId);
			const latestCompactRows = tx
				.select({ seq: narratorMessageRefs.seq })
				.from(narratorMessageRefs)
				.where(
					and(eq(narratorMessageRefs.narratorId, narratorId), eq(narratorMessageRefs.isCompact, 1)),
				)
				.orderBy(sql`${narratorMessageRefs.seq} DESC`)
				.limit(1)
				.all();
			const latestCompactSeq = latestCompactRows[0]?.seq ?? null;
			const canRetry =
				compactBlock.status === "failed" &&
				ref.isCompact === 0 &&
				(latestCompactSeq == null || ref.seq > latestCompactSeq);
			// Display fallbacks for markers written before both ends of the occupancy pair
			// were recorded. A marker without `before` inherits the last real occupancy its
			// history carried; a marker without `after` inherits its own row only when that
			// row came from the post-compact estimate — the summary model's own request
			// occupancy also lands in this column, and that is a percentage of a different
			// window, so it must not be shown as the narrator's occupancy.
			// The search stops at the previous compact boundary: anything older belongs to a
			// different context, and compact markers themselves (system rows) may carry the
			// summary model's own occupancy. Bounding it also keeps this read small.
			const previousCompactSeq = (() => {
				if (compactBlock.contextPercentBefore != null) return null;
				return (
					tx
						.select({ seq: narratorMessageRefs.seq })
						.from(narratorMessageRefs)
						.where(
							and(
								eq(narratorMessageRefs.narratorId, narratorId),
								eq(narratorMessageRefs.isCompact, 1),
								lt(narratorMessageRefs.seq, ref.seq),
							),
						)
						.orderBy(desc(narratorMessageRefs.seq))
						.limit(1)
						.get()?.seq ?? null
				);
			})();
			const contextPercentBefore =
				compactBlock.contextPercentBefore ??
				tx
					.select({ contextPercent: narratorMessages.contextPercent })
					.from(narratorMessageRefs)
					.innerJoin(narratorMessages, eq(narratorMessages.id, narratorMessageRefs.messageId))
					.where(
						and(
							eq(narratorMessageRefs.narratorId, narratorId),
							lt(narratorMessageRefs.seq, ref.seq),
							...(previousCompactSeq != null
								? [gt(narratorMessageRefs.seq, previousCompactSeq)]
								: []),
							ne(narratorMessages.role, "system"),
							isNotNull(narratorMessages.contextPercent),
						),
					)
					.orderBy(desc(narratorMessageRefs.seq))
					.limit(1)
					.get()?.contextPercent ??
				undefined;
			const contextPercentAfter =
				compactBlock.contextPercentAfter ??
				(msg.tokensIn != null ? (msg.contextPercent ?? undefined) : undefined);

			return withLiveCompactDetail(
				narratorId,
				messageId,
				storedCompactDetail(compactBlock, { contextPercentBefore, contextPercentAfter, canRetry }),
			);
		});
	},

	async deleteCompactMessage(narratorId: string, messageId: string) {
		await ensureRefsCoverMessage(narratorId, messageId);
		const result = await withPreparedLazyHistoryRewrite(
			narratorId,
			(tx) => minimumHistorySeqTx(tx, narratorId, [messageId]),
			(tx) => {
				// Resolve the message through the caller-owned ref. The message owner is
				// intentionally ignored because forked narrators share immutable history.
				const currentRef = tx.query.narratorMessageRefs
					.findFirst({
						where: and(
							eq(narratorMessageRefs.narratorId, narratorId),
							eq(narratorMessageRefs.messageId, messageId),
						),
					})
					.sync();
				const msg = fillBody(
					tx.query.narratorMessages
						.findFirst({
							...bodyColumns(),
							where: and(eq(narratorMessages.id, messageId), eq(narratorMessages.role, "system")),
						})
						.sync(),
				);
				if (!msg || !currentRef) throw new NotFoundError("Message", messageId);

				const blocks = Array.isArray(msg.contentJson) ? msg.contentJson : [];
				const compactBlock = blocks.map(parseCompactMessageBlock).find(Boolean);
				if (!compactBlock) throw new ValidationError("Message is not a compact message");
				if (compactBlock.status === "compacting") {
					throw new AppError(
						"A running compact must be cancelled before its marker can be deleted",
						409,
						"COMPACT_IN_PROGRESS",
					);
				}

				const previousCompact = tx
					.select({ seq: narratorMessageRefs.seq })
					.from(narratorMessageRefs)
					.where(
						and(
							eq(narratorMessageRefs.narratorId, narratorId),
							eq(narratorMessageRefs.isCompact, 1),
							lt(narratorMessageRefs.seq, currentRef.seq),
						),
					)
					.orderBy(sql`${narratorMessageRefs.seq} DESC`)
					.limit(1)
					.all();

				// Delete only this narrator's ref. A sibling fork keeps its own view of
				// the shared marker and its message row remains alive while referenced.
				deleteRecipientMessageRefs(tx).where(eq(narratorMessageRefs.id, currentRef.id)).run();
				const remainingRef = tx.query.narratorMessageRefs
					.findFirst({ where: eq(narratorMessageRefs.messageId, messageId) })
					.sync();
				if (!remainingRef) {
					tx.delete(narratorToolCalls).where(eq(narratorToolCalls.messageId, messageId)).run();
					tx.delete(narratorMessages).where(eq(narratorMessages.id, messageId)).run();
				}

				const now = new Date().toISOString();
				writeNarratorContextBlobsSync(tx, narratorId, {
					contextUsageSnapshotJson: null,
					...(compactBlock.status === "compacted" ? { contextSummary: null } : {}),
				});
				bumpMessageVersionSync(tx, narratorId);
				tx.update(narrators)
					.set({
						...(compactBlock.status === "compacted"
							? {
									contextSummaryChars: 0,
									apiConversationId: null,
								}
							: {}),
						updatedAt: now,
					})
					.where(eq(narrators.id, narratorId))
					.run();

				return {
					previousCompactExists: compactBlock.status === "compacted" && previousCompact.length > 0,
				};
			},
		);
		forgetCachedPrefixAnchor(narratorId);
		queueContextCharacterRefresh(narratorId);
		return result;
	},

	async deleteMessage(narratorId: string, messageId: string, opts?: BlockDeleteOptions) {
		const result = await deleteMessageRange(narratorId, messageId, true, opts);
		if (!opts?.preserveConversationId) {
			forgetCachedPrefixAnchor(narratorId);
		}
		return {
			deletedCount: result.deletedCount,
			...(result.revertResult ? { revertResult: result.revertResult } : {}),
			...(result.historyWarnings ? { historyWarnings: result.historyWarnings } : {}),
			...(result.archivedSubagentIds ? { archivedSubagentIds: result.archivedSubagentIds } : {}),
		};
	},

	async dismissSpecCarryoverMessage(narratorId: string, messageId: string) {
		const ref = await db.query.narratorMessageRefs.findFirst({
			where: and(
				eq(narratorMessageRefs.narratorId, narratorId),
				eq(narratorMessageRefs.messageId, messageId),
			),
		});
		if (!ref) return;

		const msg = fillBody(
			await db.query.narratorMessages.findFirst({
				where: eq(narratorMessages.id, messageId),
				...bodyColumns({ id: true, role: true, contentJson: true }),
			}),
		);
		const blocks = Array.isArray(msg?.contentJson)
			? (msg.contentJson as Array<{ type?: unknown }>)
			: [];
		const isSpecCarryover =
			blocks.length === 1 &&
			(blocks[0]?.type === "spec_fork_carryover" || blocks[0]?.type === "spec_context_cleared");
		if (msg?.role !== "disp" || !isSpecCarryover) {
			throw new ValidationError("Message is not a Dynamic Spec carryover notice");
		}

		db.transaction((tx) => {
			deleteRecipientMessageRefs(tx)
				.where(
					and(
						eq(narratorMessageRefs.narratorId, narratorId),
						eq(narratorMessageRefs.messageId, messageId),
					),
				)
				.run();
			const otherRef = tx.query.narratorMessageRefs
				.findFirst({
					where: eq(narratorMessageRefs.messageId, messageId),
				})
				.sync();
			if (!otherRef) {
				tx.delete(narratorMessages).where(eq(narratorMessages.id, messageId)).run();
			}
			writeNarratorContextBlobsSync(tx, narratorId, { contextUsageSnapshotJson: null });
			bumpMessageVersionSync(tx, narratorId);
			tx.update(narrators)
				.set({
					updatedAt: new Date().toISOString(),
				})
				.where(eq(narrators.id, narratorId))
				.run();
		});
	},

	/**
	 * Dismiss the interrupt task-guard reminder (source "interrupt_task_guard").
	 *
	 * Same three-step pattern as dismissSpecCarryoverMessage: the row is a plain
	 * role="sys" injection (a text block plus the system_injection block persisted by
	 * deliverInjection), so removing the narrator's ref — and the message itself when
	 * no other narrator references it — is enough; the next history rebuild simply
	 * stops reading it. Idempotent when the message is already gone.
	 */
	async dismissInterruptTaskGuardMessage(narratorId: string, messageId: string) {
		const ref = await db.query.narratorMessageRefs.findFirst({
			where: and(
				eq(narratorMessageRefs.narratorId, narratorId),
				eq(narratorMessageRefs.messageId, messageId),
			),
		});
		if (!ref) return;

		const msg = fillBody(
			await db.query.narratorMessages.findFirst({
				where: eq(narratorMessages.id, messageId),
				...bodyColumns({ id: true, role: true, contentJson: true }),
			}),
		);
		// Unreachable while foreign keys are on: `narrator_message_refs.message_id` is a
		// NOT NULL reference to `narrator_messages.id`, so a ref cannot outlive its
		// message. Treated as "already gone" (like the missing-ref case above) rather
		// than as an error, because that is what it would mean if it ever happened.
		if (!msg) return;
		const blocks = Array.isArray(msg.contentJson)
			? (msg.contentJson as Array<{ type?: unknown; source?: unknown }>)
			: [];
		const isInterruptTaskGuard = blocks.some(
			(block) => block?.type === "system_injection" && block?.source === "interrupt_task_guard",
		);
		if (msg.role !== "sys" || !isInterruptTaskGuard) {
			throw new ValidationError("Message is not an interrupt task-guard reminder");
		}

		db.transaction((tx) => {
			deleteRecipientMessageRefs(tx)
				.where(
					and(
						eq(narratorMessageRefs.narratorId, narratorId),
						eq(narratorMessageRefs.messageId, messageId),
					),
				)
				.run();
			const otherRef = tx.query.narratorMessageRefs
				.findFirst({
					where: eq(narratorMessageRefs.messageId, messageId),
				})
				.sync();
			if (!otherRef) {
				tx.delete(narratorMessages).where(eq(narratorMessages.id, messageId)).run();
			}
			writeNarratorContextBlobsSync(tx, narratorId, { contextUsageSnapshotJson: null });
			bumpMessageVersionSync(tx, narratorId);
			tx.update(narrators)
				.set({
					updatedAt: new Date().toISOString(),
				})
				.where(eq(narrators.id, narratorId))
				.run();
		});
	},

	/**
	 * Drop a single reasoning-only assistant record left behind by a turn that died
	 * after streaming its thinking.
	 *
	 * Deliberately narrow, in three ways:
	 *  - only this one ref is removed, unlike `deleteMessage`, which also removes
	 *    everything at a higher seq (background subagent traffic that landed after
	 *    the dead turn must survive)
	 *  - the caller's classification is re-verified here against the stored row, so a
	 *    stale id can never take out a real reply
	 *  - no workspace revert: the record has no tool call, so it changed no files
	 *
	 * Returns true when a row was removed, false when the ref is already gone.
	 * Throws when the target turns out not to be reasoning-only.
	 */
	async deleteDanglingReasoningMessage(narratorId: string, messageId: string): Promise<boolean> {
		return deleteOutputlessAssistantMessage(narratorId, messageId, "reasoning-only");
	},

	/** Retry-only cleanup of one empty record without tool/file/history boundaries. */
	async deleteEmptyRetryPlaceholder(narratorId: string, messageId: string): Promise<boolean> {
		return deleteOutputlessAssistantMessage(narratorId, messageId, "empty-placeholder");
	},

	async dismissCwdRecoveryMessage(narratorId: string, messageId: string) {
		const ref = await db.query.narratorMessageRefs.findFirst({
			where: and(
				eq(narratorMessageRefs.narratorId, narratorId),
				eq(narratorMessageRefs.messageId, messageId),
			),
		});
		if (!ref) return;

		const msg = fillBody(
			await db.query.narratorMessages.findFirst({
				where: eq(narratorMessages.id, messageId),
				...bodyColumns({ id: true, role: true, contentJson: true }),
			}),
		);
		const blocks = Array.isArray(msg?.contentJson)
			? (msg.contentJson as Array<{ type?: unknown }>)
			: [];
		const isCwdRecovery = blocks.some((block) => block.type === "cwd_recovery");
		if (msg?.role !== "disp" || !isCwdRecovery) {
			throw new ValidationError("Message is not a working directory recovery notice");
		}

		db.transaction((tx) => {
			deleteRecipientMessageRefs(tx)
				.where(
					and(
						eq(narratorMessageRefs.narratorId, narratorId),
						eq(narratorMessageRefs.messageId, messageId),
					),
				)
				.run();
			const otherRef = tx.query.narratorMessageRefs
				.findFirst({ where: eq(narratorMessageRefs.messageId, messageId) })
				.sync();
			if (!otherRef) {
				tx.delete(narratorMessages).where(eq(narratorMessages.id, messageId)).run();
			}
			writeNarratorContextBlobsSync(tx, narratorId, { contextUsageSnapshotJson: null });
			bumpMessageVersionSync(tx, narratorId);
			tx.update(narrators)
				.set({
					updatedAt: new Date().toISOString(),
				})
				.where(eq(narrators.id, narratorId))
				.run();
		});
	},

	/**
	 * Dismiss the post-error subagent recovery card (role="disp", block type
	 * `subagent_recovery`).
	 *
	 * The card's close button means "leave these subagents stopped, stop asking me":
	 * nothing is resumed and no state outside this display row changes. Same
	 * three-step pattern as dismissCwdRecoveryMessage — the row is UI-only (never
	 * part of the model history), so removing this narrator's ref, and the message
	 * itself when no other narrator references it, is all a dismissal needs.
	 * Idempotent when the row or the ref is already gone.
	 */
	async dismissSubagentRecoveryMessage(narratorId: string, messageId: string) {
		const ref = await db.query.narratorMessageRefs.findFirst({
			where: and(
				eq(narratorMessageRefs.narratorId, narratorId),
				eq(narratorMessageRefs.messageId, messageId),
			),
		});
		if (!ref) return;

		const msg = fillBody(
			await db.query.narratorMessages.findFirst({
				where: eq(narratorMessages.id, messageId),
				...bodyColumns({ id: true, role: true, contentJson: true }),
			}),
		);
		// Unreachable while foreign keys are on (a ref cannot outlive its message);
		// treated as "already gone" rather than as an error, like the missing-ref case.
		if (!msg) return;
		const blocks = Array.isArray(msg.contentJson)
			? (msg.contentJson as Array<{ type?: unknown }>)
			: [];
		const isSubagentRecovery = blocks.some((block) => block.type === "subagent_recovery");
		// Role is checked as well as the block: an assistant message could otherwise
		// carry a matching block and become deletable through this route.
		if (msg.role !== "disp" || !isSubagentRecovery) {
			throw new ValidationError("Message is not a subagent recovery notice");
		}

		db.transaction((tx) => {
			deleteRecipientMessageRefs(tx)
				.where(
					and(
						eq(narratorMessageRefs.narratorId, narratorId),
						eq(narratorMessageRefs.messageId, messageId),
					),
				)
				.run();
			const otherRef = tx.query.narratorMessageRefs
				.findFirst({ where: eq(narratorMessageRefs.messageId, messageId) })
				.sync();
			if (!otherRef) {
				tx.delete(narratorMessages).where(eq(narratorMessages.id, messageId)).run();
			}
			writeNarratorContextBlobsSync(tx, narratorId, { contextUsageSnapshotJson: null });
			bumpMessageVersionSync(tx, narratorId);
			tx.update(narrators)
				.set({
					updatedAt: new Date().toISOString(),
				})
				.where(eq(narrators.id, narratorId))
				.run();
		});
	},

	async dismissErrorMessage(narratorId: string, messageId: string) {
		const msg = fillBody(
			await db.query.narratorMessages.findFirst({
				where: eq(narratorMessages.id, messageId),
				...bodyColumns({ id: true, role: true, contentJson: true }),
			}),
		);

		// The message may already be gone (e.g. a historical "message without ref"
		// orphan that disappeared on reload, or a double-dismiss). Treat that as an
		// idempotent success: just clear the narrator-level error and notify, so the
		// user never sees a spurious "Message not found" when clicking dismiss.
		if (!msg) {
			writeNarratorContextBlobsSync(db, narratorId, { contextUsageSnapshotJson: null });
			bumpMessageVersionSync(db, narratorId);
			const committed = versionNarratorStatusCommit(
				db
					.update(narrators)
					.set({
						errorMessage: null,
						errorRetryable: null,
					})
					.where(eq(narrators.id, narratorId))
					.returning(narratorStatusPatchColumns)
					.get(),
			);
			if (committed)
				broadcastToNarrator(narratorId, {
					type: "status_change",
					narratorId,
					...(await committedNarratorStatusPatch(narratorId, committed)),
				});
			return;
		}

		if (
			msg.role !== "system" ||
			!Array.isArray(msg.contentJson) ||
			// dynamic JSON structure
			!(msg.contentJson as any[]).some((b: any) => b.type === "error")
		) {
			throw new ValidationError("Message is not an error notice");
		}

		// Delete the ref (if any) and the orphaned message idempotently. A missing
		// ref is NOT an error here: a non-atomic-write orphan still needs cleanup,
		// and the user-facing dismiss must always succeed for a real error notice.
		const committed = db.transaction((tx) => {
			deleteErrorCardSync(tx, narratorId, messageId);
			return versionNarratorStatusCommit(
				tx
					.update(narrators)
					.set({
						errorMessage: null,
						errorRetryable: null,
					})
					.where(eq(narrators.id, narratorId))
					.returning(narratorStatusPatchColumns)
					.get(),
			);
		});

		if (committed)
			broadcastToNarrator(narratorId, {
				type: "status_change",
				narratorId,
				...(await committedNarratorStatusPatch(narratorId, committed)),
			});
	},

	async deleteMessagesAfter(narratorId: string, messageId: string, opts?: BlockDeleteOptions) {
		return deleteMessageRange(narratorId, messageId, false, opts);
	},

	async deleteMessageBlock(
		narratorId: string,
		messageId: string,
		blockIndex: number,
		opts?: BlockDeleteOptions,
	) {
		const result = await deleteBlockSelection(narratorId, [{ messageId, blockIndex }], opts);
		return {
			messageDeleted: result.results[0]?.messageDeleted ?? false,
			...(result.revertResult ? { revertResult: result.revertResult } : {}),
			...(result.historyWarnings ? { historyWarnings: result.historyWarnings } : {}),
			...(result.archivedSubagentIds ? { archivedSubagentIds: result.archivedSubagentIds } : {}),
		};
	},

	async deleteMessageBlocks(
		narratorId: string,
		blocks: Array<{ messageId: string; blockIndex: number }>,
		opts?: BlockDeleteOptions,
	) {
		return deleteBlockSelection(narratorId, blocks, opts);
	},

	/**
	 * Delete blocks named by id (docs/BLOCK_STORAGE-DESIGN.md §5.5): each block whole, so a
	 * tool block goes with every ledger attempt of its call, an input with all its
	 * attachments, and a reasoning run is the ids of all its blocks.
	 */
	async deleteBlocks(narratorId: string, blockIds: string[], opts?: BlockDeleteOptions) {
		const targets = materializeTargets(resolveBlockTargets(narratorId, blockIds));
		const { results, ...outcome } = await deleteBlockSelection(
			narratorId,
			targetElements(targets),
			opts,
			{ retiredRows: targets.flatMap((target) => (target.rowId ? [target.rowId] : [])) },
		);
		const deletedMessages = new Set(
			results.filter((result) => result.messageDeleted).map((result) => result.messageId),
		);
		return {
			...outcome,
			deleted: targets.length,
			results: targets.map((target) => ({
				blockId: target.blockId,
				messageId: target.messageId,
				messageDeleted: deletedMessages.has(target.messageId),
			})),
		};
	},

	/**
	 * Whether a committed compact's `after` occupancy can still be re-measured from the
	 * narrator's current history: only while it is the latest compact boundary and nothing
	 * has been added after it since it finished. Otherwise the current estimate would
	 * measure later turns (or a different compact) and no longer describe this one.
	 */
	async isCompactAfterRemeasurable(narratorId: string, messageId: string): Promise<boolean> {
		return db.transaction((tx) => {
			const ref = tx.query.narratorMessageRefs
				.findFirst({
					where: and(
						eq(narratorMessageRefs.narratorId, narratorId),
						eq(narratorMessageRefs.messageId, messageId),
						eq(narratorMessageRefs.isCompact, 1),
					),
					columns: { seq: true },
				})
				.sync();
			if (!ref) return false;
			const newerCompact = tx
				.select({ seq: narratorMessageRefs.seq })
				.from(narratorMessageRefs)
				.where(
					and(
						eq(narratorMessageRefs.narratorId, narratorId),
						eq(narratorMessageRefs.isCompact, 1),
						gt(narratorMessageRefs.seq, ref.seq),
					),
				)
				.limit(1)
				.get();
			if (newerCompact) return false;
			const msg = fillBody(
				tx.query.narratorMessages
					.findFirst({
						...bodyColumns({ id: true, contentJson: true, createdAt: true }),
						where: eq(narratorMessages.id, messageId),
					})
					.sync(),
			);
			if (!msg) return false;
			const blocks = Array.isArray(msg.contentJson) ? msg.contentJson : [];
			const compactBlock = blocks.map(parseCompactMessageBlock).find(Boolean);
			if (compactBlock?.status !== "compacted") return false;
			// Messages kept after the boundary predate the compact; anything created after it
			// finished is new history the original estimate never saw.
			const finishedAt =
				normalizeCompactAttempts(compactBlock.attempts).at(-1)?.finishedAt ?? msg.createdAt;
			const newer = tx
				.select({ id: narratorMessages.id })
				.from(narratorMessageRefs)
				.innerJoin(narratorMessages, eq(narratorMessages.id, narratorMessageRefs.messageId))
				.where(
					and(
						eq(narratorMessageRefs.narratorId, narratorId),
						gt(narratorMessageRefs.seq, ref.seq),
						gt(narratorMessages.createdAt, finishedAt),
					),
				)
				.limit(1)
				.get();
			return !newer;
		});
	},

	async updateCompactSummary(narratorId: string, messageId: string, summary: string) {
		await ensureRefsCoverMessage(narratorId, messageId);
		const result = await withPreparedLazyHistoryRewrite(
			narratorId,
			(tx) => minimumHistorySeqTx(tx, narratorId, [messageId]),
			(tx) => {
				const ref = tx.query.narratorMessageRefs
					.findFirst({
						where: and(
							eq(narratorMessageRefs.narratorId, narratorId),
							eq(narratorMessageRefs.messageId, messageId),
						),
					})
					.sync();
				const msg = fillBody(
					tx.query.narratorMessages
						.findFirst({
							...bodyColumns(),
							where: and(eq(narratorMessages.id, messageId), eq(narratorMessages.role, "system")),
						})
						.sync(),
				);
				if (!msg || !ref) throw new NotFoundError("Message", messageId);

				const blocks = Array.isArray(msg.contentJson) ? msg.contentJson : [];
				const compactBlock = blocks
					.map(parseCompactMessageBlock)
					.find((block) => block?.status === "compacted");
				if (!compactBlock) throw new ValidationError("Message is not a compacted message");

				const isPlan = compactBlock.subtype === "plan";
				const newBlock = { ...compactBlock, summary };
				const prefix = isPlan ? "[Plan]" : "[Compact]";
				const now = new Date().toISOString();
				const copied = copySharedCompactMessageTx(tx, narratorId, msg, ref);

				writeEnvelopeBody(tx, copied.messageId, [newBlock], {
					allowHistoryRewrite: true,
					set: {
						contextCharsJson: { segments: [] },
						contentText: `${prefix} ${summary.slice(0, 200)}...`,
					},
				});

				writeNarratorContextBlobsSync(tx, narratorId, {
					contextUsageSnapshotJson: null,
					contextSummary: summary,
				});
				bumpMessageVersionSync(tx, narratorId);
				tx.update(narrators)
					.set({
						contextSummaryChars: measureSummaryCharacters(summary),
						apiConversationId: null,
						updatedAt: now,
					})
					.where(eq(narrators.id, narratorId))
					.run();
				return copied.messageId;
			},
		);
		forgetCachedPrefixAnchor(narratorId);
		queueContextCharacterRefresh(narratorId, result);
		return result;
	},

	async getPendingPermissions(narratorId: string) {
		const callerTool = alias(narratorToolCalls, "permission_caller_tool");
		// Start at pending rows, then check the caller's actual refs for each child.
		// Do not enumerate (or truncate) the caller's entire subagent-tool history.
		const childVisibility = and(
			eq(narrators.parentNarratorId, narratorId),
			exists(
				db
					.select({ one: sql`1` })
					.from(callerTool)
					.innerJoin(
						narratorMessageRefs,
						and(
							eq(narratorMessageRefs.messageId, callerTool.messageId),
							eq(narratorMessageRefs.narratorId, narratorId),
						),
					)
					.where(
						and(
							eq(callerTool.toolUseId, narratorMessages.parentToolUseId),
							inArray(callerTool.toolName, [...SUBAGENT_TOOL_NAMES]),
						),
					),
			),
		);
		const tcs = await db
			.select({
				id: narratorToolCalls.id,
				ownerNarratorId: narratorToolCalls.narratorId,
				parentToolUseId: narratorMessages.parentToolUseId,
				toolName: narratorToolCalls.toolName,
				toolUseId: narratorToolCalls.toolUseId,
				inputJson: narratorToolCalls.inputJson,
				permissionDecisionReason: narratorToolCalls.permissionDecisionReason,
				permissionSuggestions: narratorToolCalls.permissionSuggestions,
				executionDeviceId: narratorToolCalls.executionDeviceId,
				executionCwd: narratorToolCalls.executionCwd,
				executionPathFlavor: narratorToolCalls.executionPathFlavor,
				resolvedFilePath: narratorToolCalls.resolvedFilePath,
				canonicalFilePath: narratorToolCalls.canonicalFilePath,
				runtimeGeneration: narratorToolCalls.runtimeGeneration,
				executionTargetsJson: narratorToolCalls.executionTargetsJson,
				deviceSelectionSource: narratorToolCalls.deviceSelectionSource,
				createdAt: narratorToolCalls.createdAt,
			})
			.from(narratorToolCalls)
			.innerJoin(narratorMessages, eq(narratorMessages.id, narratorToolCalls.messageId))
			.innerJoin(narrators, eq(narrators.id, narratorToolCalls.narratorId))
			.where(
				and(
					eq(narratorToolCalls.status, "pending"),
					or(eq(narratorToolCalls.narratorId, narratorId), childVisibility),
				),
			)
			.orderBy(narratorToolCalls.createdAt);
		return tcs
			.filter((tc) => !shouldHidePendingPermission(tc.permissionSuggestions))
			.map((tc) =>
				toolCallWithExecutionTargets({
					id: tc.id,
					toolName: tc.toolName,
					toolUseId: tc.toolUseId,
					inputJson: tc.inputJson,
					decisionReason: tc.permissionDecisionReason,
					suggestions: tc.permissionSuggestions,
					executionDeviceId: tc.executionDeviceId,
					executionCwd: tc.executionCwd,
					executionPathFlavor: tc.executionPathFlavor,
					resolvedFilePath: tc.resolvedFilePath,
					canonicalFilePath: tc.canonicalFilePath,
					runtimeGeneration: tc.runtimeGeneration,
					executionTargetsJson: tc.executionTargetsJson,
					deviceSelectionSource: tc.deviceSelectionSource,
					parentToolUseId: tc.ownerNarratorId === narratorId ? null : tc.parentToolUseId,
					subagentNarratorId: tc.ownerNarratorId === narratorId ? null : tc.ownerNarratorId,
					ownerNarratorId: tc.ownerNarratorId,
				}),
			);
	},
};

function admittedMutation<A extends [string, ...unknown[]], R>(fn: (...args: A) => Promise<R>) {
	return (...args: A): Promise<R> => withNarratorWorkAdmission(args[0], () => fn(...args));
}

// Keep readers unchanged. Every mutation entry, including marker/card deletion,
// reserves admission before reading the history it will later modify.
export const narratorMessageQueries = {
	...narratorMessageQueriesUnlocked,
	deleteCompactMessage: admittedMutation(narratorMessageQueriesUnlocked.deleteCompactMessage),
	deleteMessage: admittedMutation(narratorMessageQueriesUnlocked.deleteMessage),
	deleteMessagesAfter: admittedMutation(narratorMessageQueriesUnlocked.deleteMessagesAfter),
	deleteMessageBlock: admittedMutation(narratorMessageQueriesUnlocked.deleteMessageBlock),
	deleteMessageBlocks: admittedMutation(narratorMessageQueriesUnlocked.deleteMessageBlocks),
	deleteBlocks: admittedMutation(narratorMessageQueriesUnlocked.deleteBlocks),
	deleteEmptyRetryPlaceholder: admittedMutation(
		narratorMessageQueriesUnlocked.deleteEmptyRetryPlaceholder,
	),
	deleteDanglingReasoningMessage: admittedMutation(
		narratorMessageQueriesUnlocked.deleteDanglingReasoningMessage,
	),
	updateCompactSummary: admittedMutation(narratorMessageQueriesUnlocked.updateCompactSummary),
	dismissSpecCarryoverMessage: admittedMutation(
		narratorMessageQueriesUnlocked.dismissSpecCarryoverMessage,
	),
	dismissInterruptTaskGuardMessage: admittedMutation(
		narratorMessageQueriesUnlocked.dismissInterruptTaskGuardMessage,
	),
	dismissCwdRecoveryMessage: admittedMutation(
		narratorMessageQueriesUnlocked.dismissCwdRecoveryMessage,
	),
	dismissSubagentRecoveryMessage: admittedMutation(
		narratorMessageQueriesUnlocked.dismissSubagentRecoveryMessage,
	),
	dismissErrorMessage: admittedMutation(narratorMessageQueriesUnlocked.dismissErrorMessage),
};
