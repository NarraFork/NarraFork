import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import type { PendingAgentMessagesPage } from "@shared/agent-inbox";
import {
	type AskInPassingSession,
	emptyAskInPassingSessions,
} from "@shared/ask-in-passing-sessions";
import { resolveBufferQueueMode } from "@shared/buffer-queue-mode";
import { canvasLocator, parseCanvasHref } from "@shared/canvas";
import { CANVAS_DATA_LIMITS } from "@shared/canvas-data";
import { type ComposerDocument, composerQuoteBlock } from "@shared/composer-document";
import { FILE_CHANGE_LIMITS, isFileHistoryEnabledForDevice } from "@shared/file-change-protocol";
import {
	type FileReference,
	fileReferenceMessageForDisplay,
	type FileReferenceSnapshot,
} from "@shared/file-reference";
import { REQUEST_FIELD_LIMITS } from "@shared/gen-ui-request";
import {
	HISTORY_DETAIL_MAX_BYTES,
	OLDER_HISTORY_MAX_VISIBLE_ROWS,
	type OlderHistoryTarget,
} from "@shared/history-display";
import { MAX_MEDIA_ATTACHMENTS, type MediaRef } from "@shared/media-attachments";
import { FOLLOW_PARENT_MODEL } from "@shared/model-inheritance";
import { SCRIPT_TOOL_NAME } from "@shared/nested-tool-call";
import type { OutlinePlanDecisionResponse } from "@shared/outline-api";
import type { NarratorCurrentTaskResponse } from "@shared/outline-task-board";
import type { TeamPersonDecisionEventKind } from "@shared/project-teams";
import type { ReasoningEffort } from "@shared/reasoning-effort";
import {
	MAX_EDIT_IMAGES_PER_MESSAGE,
	MAX_EDIT_TEXT_FILES_PER_MESSAGE,
	MAX_NARRATOR_ATTACHMENT_BYTES,
	MAX_STAGED_ATTACHMENTS_TOTAL_BYTES,
} from "@shared/text-file-types";
import {
	aliasedTable,
	and,
	asc,
	type Column,
	count as countFn,
	desc,
	eq,
	exists,
	getTableColumns,
	gt,
	inArray,
	isNull,
	lt,
	ne,
	notInArray,
	or,
	type SQL,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { activeDatabaseBackend, db } from "../db";
import {
	containerInstances,
	narratorBlacklistCmds,
	narratorBlacklistDirs,
	narratorMessageRefs,
	narratorMessages,
	narratorQuestions,
	narrators,
	narratorToolCalls,
	narratorWhitelistCmds,
	narratorWhitelistDirs,
	narratorWorktreeResources,
	projects,
	terminals,
	users,
} from "../db/schema";
import { readQuery, readQueryFirst } from "../db/worker-read";
import { localBackend } from "../lib/agent/execution/local-backend";
import { getFileReferenceSnapshots } from "../lib/agent/file-reference-projection";
import { decodeFileBytes, looksBinary } from "../lib/agent/tools/encoding";
import { takeOverExitPlanReflection } from "../lib/agent/tools/exit-plan-reflection";
import { previewStructSedChange } from "../lib/agent/tools/struct-sed";
import { takeOverTaskReflection } from "../lib/agent/tools/task-reflection";
import { narratorTraitsLock } from "../lib/async-mutex";
import { digestAttachment } from "../lib/attachment-digest";
import {
	discardStagedAttachment,
	findStagedAttachment,
	releaseStagedAttachment,
	stagedAttachmentAsFile,
} from "../lib/attachment-staging";
import {
	AUTO_CONTINUATION_OVERRIDE_VALUES,
	type AutoContinuationOverride,
	BOOLEAN_OVERRIDE_VALUES,
	type BooleanOverride,
	DANGER_REFLECTION_OVERRIDE_VALUES,
	type DangerReflectionOverride,
	normalizeAutoContinuationOverride,
	normalizeBooleanOverride,
	normalizeDangerReflectionOverride,
} from "../lib/boolean-override";
import {
	click as browserClick,
	screenshot as browserScreenshot,
	scroll as browserScroll,
	type as browserType,
} from "../lib/browser/actions";
import { DEFAULT_VIEWPORT } from "../lib/browser/pool";
import type { BrowserSession as BrowserSessionType } from "../lib/browser/session";
import {
	closeSession as closeBrowserSession,
	getSession as getBrowserSession,
	listSessions as listBrowserSessions,
	MAX_SESSION_TTL_MS,
	MIN_SESSION_TTL_MS,
	setSessionTtl as setBrowserSessionTtl,
	stopTracing as stopBrowserTracing,
	touchSessionVisual,
} from "../lib/browser/session";
import { getBuiltinToolNames, getBuiltinToolRoutines } from "../lib/builtin-routines";
import {
	bindComposerDocumentReferences,
	bindComposerMediaProjection,
	parseOptionalComposerDocument,
	restoreMultipartComposerText,
	validateComposerAssets,
	validateComposerProjection,
} from "../lib/composer-document";
import {
	AppError,
	catalogError,
	NotFoundError,
	TeamCoordinatorProjectWriteError,
	ValidationError,
	zodValidationError,
} from "../lib/errors";
import { fastModeOverrideFromLegacyInput } from "../lib/fast-mode";
import {
	parseFileReferenceInput,
	replaceFileReferenceSnapshots,
} from "../lib/file-reference-input";
import { checkWriteBoundary } from "../lib/fs-write-boundary";
import { generateId, generateShortId } from "../lib/id";
import { logger } from "../lib/logger";
import {
	deleteUploadedMedia,
	saveUploadedMedia,
	validateUploadedMedia,
} from "../lib/media-uploads";
import { readMessageLanguagePreferences } from "../lib/message-language-read";
import { buildRuntimeModelSummary } from "../lib/model-runtime";
import {
	getAuthorizedNarrator,
	getAuthorizedNarratorGate,
	narratorPrincipalOf,
	requireAccessToNarratorRow,
	requireNarratorAccess,
	requireNarratorGateAccess,
	requireOwningNarratorAccess,
} from "../lib/narrator-access";
import { resolveNarratorAudiences } from "../lib/narrator-audiences";
import {
	BLOCKED_SKILLS_TRAIT_PREFIX,
	buildCustomTraitsResponse,
	DISABLED_TOOLS_TRAIT_PREFIX,
	getBlockedSkills,
	getDisabledToolSet,
	normalizeBlockedSkills,
	normalizeDisabledTools,
	normalizeSubagentModelRestriction,
	removeEncodedTrait,
	SUBAGENT_MODEL_RESTRICTION_TRAIT_PREFIX,
	upsertEncodedTrait,
} from "../lib/narrator-custom-traits";
import {
	addTrait,
	askInPassingPromptCacheKey,
	codexLineageFromTraits,
	hasTrait,
	isSubagentVariant,
	parseSubstatus,
	parseTraits,
	redactInternalTraits,
	removeTrait,
	withCodexLineageTrait,
	withPromptCacheKeyTrait,
} from "../lib/narrator-utils";
import { isPermissionMode, PERMISSION_MODES } from "../lib/permission-modes";
import { buildPlanFileRelPath } from "../lib/plan-file-path";
import { getHome } from "../lib/platform";
import { requireProjectAccess } from "../lib/project-access";
import {
	buildSetupAssistantSystemPrompt,
	formatDependencyBriefing,
	getSetupAssistantStartMessage,
	getSetupAssistantTitle,
	getToolMessage,
	getToolMessageWithParams,
	getUserLanguage,
	getUserReplyInLanguage,
	type Locale,
	resolveSetupAuthorization,
	selectActionableDependencies,
} from "../lib/prompt-i18n";
import { runPromptOptimize } from "../lib/prompts/prompt-optimize-run";
import { saveRequestRecording } from "../lib/request-recorder";
import { policySourceIdOf } from "../lib/runtime-source";
import {
	FOLLOW_DEFAULT_MODEL,
	getQueueDuringCompaction,
	normalizeAutoModelValueForSave,
	resolveCodeMode,
	resolveEffectiveModel,
	settings,
} from "../lib/settings";
import { parseRuntimeModelSelection } from "../lib/settings/provider";
import { expandStoredExecutionTargets } from "../lib/tool-execution-plan-storage";
import {
	deleteAvatarImage,
	deleteUploadedImage,
	type ImageRef,
	saveAvatarImage,
	saveUploadedImage,
	validateTextFile,
	validateUploadedImage,
} from "../lib/uploads";
import {
	askInPassingSchema,
	askInPassingStartSchema,
	asyncQuestionAnswerSchema,
	asyncQuestionDetailQuerySchema,
	asyncQuestionListQuerySchema,
	asyncQuestionSupplementSchema,
	browserInteractSchema,
	bufferEditLeaseSchema,
	bufferQueueModeSchema,
	clientSubmissionIdSchema,
	createBlacklistCmdSchema,
	createBlacklistDirSchema,
	createNarratorSchema,
	createSetupAssistantSchema,
	createWhitelistCmdSchema,
	createWhitelistDirSchema,
	deviceBrowseQuerySchema,
	editAndRegenerateJsonSchema,
	editAssistantMessageSchema,
	forkNarratorSchema,
	humanAttentionListQuerySchema,
	migrateBrokenModelNarratorsSchema,
	narratorExportQuerySchema,
	narratorExportTurnsQuerySchema,
	narratorGrantCreateSchema,
	narratorGrantUpdateSchema,
	narratorTransferOwnerSchema,
	narratorVisibilitySchema,
	narratorWriteAudienceSchema,
	permissionDecisionSchema,
	providerUsageQuerySchema,
	reorderBufferSchema,
	restoreNarratorDraftSchema,
	retryFailedCompactSchema,
	revertScopeSchema,
	segmentCompactSchema,
	sendMessageSchema,
	sessionExportDownloadQuerySchema,
	sessionExportToSchema,
	setNarratorGitIdentitySchema,
	suggestAnswersSchema,
	updateBlacklistCmdSchema,
	updateBlacklistDirSchema,
	updateBufferedMessageModeSchema,
	updateBufferedMessageSchema,
	updateNarratorDraftSchema,
	updateNarratorFastModeSchema,
	updateNarratorHandleSchema,
	updateNarratorModelSchema,
	updateNarratorTitleSchema,
	updateSegmentCompactSummarySchema,
	updateWhitelistCmdSchema,
	updateWhitelistDirSchema,
} from "../lib/validators";
import { agentCapabilityPatchSchema } from "../lib/validators/agent-capabilities";
import {
	applyRevertPlanSchema,
	blockIdsSchema,
	blockRevertActionPreviewSchema,
	createRevertActionPreviewSchema,
	createRevertPlanSchema,
	deleteBlocksSchema,
	modelTraceCalibrationSchema,
	modelTraceOptionsSchema,
	optimizePromptSchema,
	revertPlanFilesQuerySchema,
	revertPlanIdSchema,
	rollbackToBlocksSchema,
} from "../lib/validators/narrators";
import { outlinePlanDecisionSchema } from "../lib/validators/outline";
import { validateSubagentModelRestrictionInput } from "../lib/validators/subagent-models";
import { requireAdmin } from "../middleware/auth";
import {
	assertUserSubmissionReplay,
	type SubmissionAttachment,
	submissionFingerprint,
	USER_SUBMISSION_WINDOW_MS,
} from "../services/agent-runtime/user-submission";
import { coerceAskQuestions } from "../services/ask-user-question-coerce";
import { generateAskUserQuestionAnswers } from "../services/ask-user-question-reflection";
import { lastServedForSummary, lastServedProvider } from "../services/auto-sticky-source";
import {
	countNarratorsByProvider,
	hasBrokenModelMigrationUndo,
	migrateBrokenModelNarrators,
	scanBrokenModelNarrators,
	undoLastBrokenModelMigration,
} from "../services/broken-model-migration-service";
import { bufferEditHolds } from "../services/buffer-edit-hold";
import {
	readBufferEditLeaseBody,
	withBufferEditRequestDeadline,
} from "../services/buffer-edit-request";
import type {
	BashCommandResult,
	BlockAllSkillsResult,
	BlockSkillResult,
	LoadSkillResult,
	LoadToolNotFound,
	LoadToolResult,
	SpecGoalCommandResult,
	UnblockAllSkillsResult,
	UnblockSkillResult,
	UnloadToolNotFound,
	UnloadToolResult,
} from "../services/command-service";
import {
	getDraftSlashMenuItems,
	getSlashMenuItems,
	resolveCommand,
} from "../services/command-service";
import {
	liveCompactProgress,
	type LiveCompactStreamEvent,
	subscribeLiveCompactProgress,
} from "../services/compact-live-state";
import { readContextUpdateDetail } from "../services/context-update-detail";
import { dependencyService } from "../services/dependency-service";
import {
	browseRemoteDirectory,
	resolveRemoteBrowsePath,
	resolveRemoteBrowseTarget,
} from "../services/device-transfer-service";
import {
	resolveCreationDevice,
	resolveRemoteCreationCwd,
} from "../services/execution-device-target";
import { normalizePathKey, type PathFlavor, pathKeyContains } from "../services/execution-policy";
import {
	assertFileHistoryEnabledForDevice,
	isNarratorFileHistoryEnabled,
	resolveNarratorMessageOnlyRevert,
} from "../services/file-history-policy";
import {
	authorizeEditorReferenceContext,
	captureFileReferences,
} from "../services/file-reference-service";
import {
	applyToolCall,
	type DeviceFileIdentity,
	FileHistoryError,
	getToolCallFileIdentityStrict,
	rebuildDeviceFileState,
} from "../services/file-state-rebuild";
import { assertCanvasAccess } from "../services/gen-ui/input-request";
import {
	getNarratorFolderGitIdentityPick,
	getNarratorGitIdentityPick,
	getParentGitIdentityPick,
	listUserGitIdentities,
	setNarratorGitIdentityPick,
} from "../services/git-identities";
import { gitService } from "../services/git-service";
import { getStatusSummaryCached } from "../services/git-status-cache";
import {
	getHumanAttentionForPrincipal,
	listHumanAttentionForPrincipal,
} from "../services/human-attention-service";
import { listNamedNarratorSuggestions } from "../services/named-narrator-suggestions";
import {
	canWriteNarrator,
	filterReadableNarrators,
	loadNarratorForAccess,
	NARRATOR_ACL_COLUMNS,
	type NarratorPrincipal,
	narratorReadableWhere,
} from "../services/narrator-acl";
import { transitionNarratorArchiveGroup } from "../services/narrator-archive";
import { toBlockPage, toEnvelopes } from "../services/narrator-block-page";
import { newEnvelopeColumns } from "../services/narrator-block-sync";
import {
	blockDetail,
	lastTargetElement,
	resolveBlockTargets,
	toolElementIndex,
} from "../services/narrator-block-targets";
import { bodyColumns, fillBody } from "../services/narrator-body-reads";
import { insertEnvelope, writeEnvelopeBody } from "../services/narrator-body-writes";
import {
	beginBufferedMessageEdit,
	canEditBufferedMessage,
	type CanvasMessageAdmission,
	deleteBufferedTextFile,
	persistAdditionalBufferedTextFiles,
	readUserSubmission,
	releaseStagedFiles,
	retryBufferedMessage,
	updateBufferedMessageMode,
} from "../services/narrator-buffer";
import { queueLiveCompactModel } from "../services/narrator-compact";
import { readCommittedComposerDocument } from "../services/narrator-composer-document";
import {
	type LegacyNarratorBlobKey,
	narratorContextBlobExtras,
	type NarratorContextBlobs,
	type NarratorRecord,
} from "../services/narrator-context-blobs";
import { getNarratorContextComposition } from "../services/narrator-context-composition";
import { liveCompactStats, setLiveCompactOverride } from "../lib/agent/live-compact/stats";
import {
	getNarratorDraft,
	getNarratorIdsWithDraft,
	narratorHasDraft,
	restoreNarratorDraftPrevious,
	updateNarratorDraft,
} from "../services/narrator-draft-service";
import {
	buildExportFileName,
	listNarratorExportTurns,
	resolveSelectedTurns,
	streamNarratorExport,
} from "../services/narrator-export";
import { resolveNarratorFastMode } from "../services/narrator-fast-mode";
import { getNarratorGitSummary } from "../services/narrator-git-summary";
import { readHistoryDetail } from "../services/narrator-history-detail";
import {
	countNarratorMessageRefs,
	countNarratorMessageRefsBatch,
} from "../services/narrator-message-count";
import { getNarratorNavigationSummary } from "../services/narrator-navigation-summary";
import { getNarratorPanelState } from "../services/narrator-panel-state";
import {
	deferPendingQuestion,
	disarmQuestionReflection,
	getQuestionReflectionDeadline,
	isPendingPlanReflectionAvailable,
	recheckPendingRuleRequests,
	reflectPendingAskUserQuestion,
	reflectPendingExitPlanMode,
	resolveDecisionNarratorId,
	startAutomaticPlanReflectionForNarrator,
	stopDangerReflectionLoop,
	takeOverQuestionReflection,
} from "../services/narrator-permission";
import {
	narratorPersistence,
	reconstructToolExecutionTarget,
} from "../services/narrator-persistence";
import { enterNarratorPlanMode, exitNarratorPlanMode } from "../services/narrator-plan-mode";
import {
	answerAsyncQuestion,
	countOpenAsyncQuestions,
	dismissAsyncQuestion,
	getBoundedQuestionDetail,
	ignoreAsyncQuestion,
	listAllOpenAsyncQuestionsForPrincipal,
	listAsyncQuestions,
	listQuestionSummaries,
	listQuestionSummariesByToolCalls,
	supplementAsyncQuestion,
} from "../services/narrator-question-service";
import {
	requireSqliteLazyRefsBackfill,
	resolveLazyLineage,
} from "../services/narrator-refs-backfill";
import { dbTransactionWithSeqFloor } from "../services/narrator-refs/seq-floor-tx";
import { claimShiftInsertSlot } from "../services/narrator-refs/seq-store";
import { listNarratorRounds } from "../services/narrator-rounds";
import { bumpMessageVersionSync, messageCountOf } from "../services/narrator-runtime-counters";
import { previewNarratorScopedForToolUses } from "../services/narrator-scoped-revert";
import {
	handleBashCommand,
	handleBlockAllSkillsCommand,
	handleBlockSkillCommand,
	handleLoadSkillCommand,
	handleLoadToolCommand,
	handleUnblockAllSkillsCommand,
	handleUnblockSkillCommand,
	handleUnloadToolCommand,
	interruptManualBash,
	narratorService,
} from "../services/narrator-service";
import {
	acceptUserMessage,
	type BufferCreator,
	cancelCompact,
	cancelPendingExitPlanMode,
	clearBufferedMessageSoftStopIfIdle,
	closeNarrator,
	continueNarrator,
	editAndRegenerate,
	editAssistantMessage,
	editOutputBlock,
	executeQueuedGoalCommand,
	getBufferedMessagesAsync,
	getNarratorExecutionDeviceState,
	interruptAndWaitForIdle,
	interruptNarrator,
	isCompactInProgress,
	isComputerUseSwitchRequest,
	isLoopRunning,
	isNarratorActive,
	isRefusedOutlineGoal,
	normalizeRollbackBlockIndexForMessage,
	reconcileRunningStatus,
	reExecuteDeniedToolCall,
	refreshCompactContextPercentAfter,
	reorderBufferedMessages,
	reprocessAllPendingPermissions,
	resolveOptionalToolState,
	resolvePermissionOrDangerReflection,
	resolveSessionDevices,
	restoreAssistantMessage,
	restoreOutputBlock,
	retryFailedCompact,
	retryLastMessage,
	rollbackToBlocks,
	runCustomCompact,
	runSegmentCompact,
	sendHumanMessage as sendMessage,
	setNarratorDefaultDevice,
	startSpecContinuationIfPossible,
	toBufferSummary,
	updateActiveBlockedSkills,
	updateActiveDisabledTools,
	updateBufferedMessage,
	updateNarratorModel,
	updateNarratorPermissionMode,
	updateNarratorReasoningEffort,
} from "../services/narrator-session";
import {
	activeNarrators,
	type BufferedMessage,
	getNarratorRuntimeModel,
	planModeAskedOnce,
	requestPlanModePromptRebuild,
	resetActiveUpstreamSession,
	type SavedBufferedFile,
	withNarratorWorkAdmission,
} from "../services/narrator-session-state";
import {
	getNarratorAccess,
	grantNarratorAccess,
	revokeNarratorGrant,
	setNarratorVisibility,
	setNarratorWriteAudience,
	transferNarratorOwner,
	updateNarratorGrant,
} from "../services/narrator-sharing";
import {
	assertNarratorSurfaceObservation,
	narratorSurfaceReadOptions,
} from "../services/narrator-surface-reads";
import { generateTitle, persistTitle } from "../services/narrator-title";
import { readCommittedToolDetail } from "../services/narrator-tool-detail";
import { getNarratorUiSummary } from "../services/narrator-ui-summary";
import { permissionRuleService } from "../services/permission-rule-service";
import { usableProjectDir } from "../services/project-dir";
import {
	applyLocalRevertPlan,
	getLocalRevertPlan,
	listLocalRevertPlanFiles,
	prepareLocalRevertAction,
	prepareLocalRevertPlan,
} from "../services/revert-planner-local-access";
import { searchService } from "../services/search-service";
import { exportNarratorSession } from "../services/session-interchange/export";
import { resolveSessionLocation } from "../services/session-interchange/locations";
import { buildSessionDownload, writeSessionExport } from "../services/session-interchange/sinks";
import { skillService } from "../services/skill-service";
import {
	DEFAULT_REVERT_SCOPE,
	resolveNarratorCwd,
	type RevertResult,
	type RevertScope,
	SnapshotRevertError,
	unavailableSnapshotRevert,
} from "../services/snapshot-revert";
import { resolveStandaloneNarratorCwd } from "../services/standalone-narrator-cwd";
import {
	resolveSubagentModelForRun,
	resolveSubagentModelInheritance,
} from "../services/subagent-model";
import {
	resolveTaskBackend,
	type TaskBackend,
	taskSourceForNarrator,
} from "../services/task-source";
import {
	assertCanDriveTeamCoordinator,
	canDriveTeamCoordinator,
	isOwnQueuedInput,
} from "../services/teams/coordinator-drive-access";
import { readDecisionTarget, recordTeamPersonDecision } from "../services/teams/team-decisions";
import { personActor, runAsTeamStatusActor } from "../services/teams/team-records";
import { messageToolCallsQueryOptions } from "../services/tool-call-output";
import { getToolEditPreview } from "../services/tool-edit-preview";
import {
	parseHistoricalWriteDocumentReference,
	parseTextDocumentRangeQuery,
	toolInputStreamSource,
} from "../services/tool-input-stream-source";
import { usageHistoryService } from "../services/usage-history-service";
import { syncNarratorDraftToRecentTabs } from "../services/user-preferences-service";
import { assertWorkspaceHistoryRevertSupported } from "../services/workspace-context-service";
import {
	broadcastToNarrator,
	broadcastToUser,
	getNarratorIdsWithPresence,
	getNarratorPresenceBatch,
} from "../websocket/narrator-ws";
import { registerNarratorCommunicationRoutes } from "./narrator-communication";
import { fileReferenceRoutes } from "./narrator-file-references";
import { narratorManualResourceRoutes } from "./narrator-manual-resources";
import { narratorWorkspaceContextRoutes } from "./narrator-workspace-context";
import { requestRecordingRoutes } from "./request-recordings";

function parseNewCommand(message: string): { rawCommand: string; initialMessage: string } | null {
	const match = message.trim().match(/^\/new(?:\s+([\s\S]*))?$/);
	if (!match) return null;
	return { rawCommand: message.trim(), initialMessage: match[1]?.trim() ?? "" };
}

/** Index is in the original newly-added textFiles list, excluding kept attachments. */
export interface StagedAttachmentInput {
	uploadId: string;
	index: number;
}

const MAX_STAGED_ATTACHMENT_IDS = MAX_EDIT_TEXT_FILES_PER_MESSAGE;

/** Parse the `stagedAttachments` form field, rejecting anything malformed outright. */
export function parseStagedAttachmentInput(
	raw: FormDataEntryValue | null | undefined,
): StagedAttachmentInput[] {
	if (raw === null || raw === undefined) return [];
	if (typeof raw !== "string") {
		throw new ValidationError("stagedAttachments must be a JSON array");
	}
	// At most ten small descriptors; reject oversized control data before JSON.parse.
	if (raw.length > 4096) throw new ValidationError("stagedAttachments metadata is too large");
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new ValidationError("stagedAttachments must be valid JSON");
	}
	if (!Array.isArray(parsed)) throw new ValidationError("stagedAttachments must be a JSON array");
	if (parsed.length > MAX_STAGED_ATTACHMENT_IDS) {
		throw new ValidationError(`Maximum ${MAX_EDIT_TEXT_FILES_PER_MESSAGE} text files per message`);
	}
	const out: StagedAttachmentInput[] = [];
	const ids = new Set<string>();
	const indexes = new Set<number>();
	for (const entry of parsed) {
		const uploadId = entry && typeof entry === "object" ? entry.uploadId : undefined;
		const index = entry && typeof entry === "object" ? entry.index : undefined;
		if (typeof uploadId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(uploadId)) {
			throw new ValidationError("Each staged attachment needs a valid uploadId");
		}
		if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
			throw new ValidationError("Each staged attachment needs a valid index");
		}
		if (ids.has(uploadId) || indexes.has(index)) {
			throw new ValidationError("Duplicate staged attachment uploadId or index");
		}
		ids.add(uploadId);
		indexes.add(index);
		out.push({ uploadId, index });
	}
	return out;
}

/**
 * Turn staged upload ids into disk-backed `File` values for the shared pipeline.
 *
 * The returned objects behave like any other upload: `size`, `name` and `type`
 * are real, and `Bun.write` streams from the staged path. That is what lets the
 * buffered mailbox, the worktree copy and the retry path stay unaware that these
 * attachments never travelled inside a request body.
 *
 * A missing id is a user-visible condition, not an internal one: the TTL sweep,
 * a restart or another tab can remove it between upload and send.
 */
export function resolveStagedAttachments(
	narratorId: string,
	inputs: readonly StagedAttachmentInput[],
	inlineFiles: readonly FormDataEntryValue[] = [],
): File[] {
	const count = inputs.length + inlineFiles.length;
	if (count > MAX_EDIT_TEXT_FILES_PER_MESSAGE) {
		throw new ValidationError(`Maximum ${MAX_EDIT_TEXT_FILES_PER_MESSAGE} text files per message`);
	}
	for (const file of inlineFiles) {
		if (!(file instanceof File)) throw new ValidationError("textFiles must contain files");
	}
	const stagedByIndex = new Map<number, File>();
	for (const { uploadId, index } of inputs) {
		if (!Number.isInteger(index) || index < 0 || index >= count || stagedByIndex.has(index)) {
			throw new ValidationError("Invalid or duplicate staged attachment index");
		}
		const staged = findStagedAttachment(narratorId, uploadId);
		if (!staged) {
			throw new ValidationError(
				"An attached file is no longer available (its upload expired); attach it again",
			);
		}
		stagedByIndex.set(index, stagedAttachmentAsFile(staged));
	}
	let inlineIndex = 0;
	return Array.from(
		{ length: count },
		(_, index) => stagedByIndex.get(index) ?? (inlineFiles[inlineIndex++] as File),
	);
}

/** Combined size of a set of attachment files, in bytes. */
export function attachmentBytesOf(files: readonly File[]): number {
	return files.reduce((total, file) => total + file.size, 0);
}

async function submissionAttachmentSnapshot(
	narratorId: string,
	groups: { images: File[]; media: File[]; textFiles: File[] },
	staged: StagedAttachmentInput[],
	previousMetadata: string | null | undefined,
	signal?: AbortSignal,
): Promise<SubmissionAttachment[]> {
	const snapshots: SubmissionAttachment[] = [];
	for (const channel of ["images", "media"] as const) {
		for (const file of groups[channel]) {
			if (!(file instanceof File)) throw new ValidationError(`${channel} must contain files`);
			snapshots.push({
				channel,
				name: file.name,
				size: file.size,
				type: file.type,
				digest: await digestAttachment(file, { signal }),
			});
		}
	}
	const textCount = groups.textFiles.length + staged.length;
	if (textCount > MAX_EDIT_TEXT_FILES_PER_MESSAGE) throw new ValidationError("Too many text files");
	const previous = JSON.parse(previousMetadata ?? "{}") as {
		submissionAttachments?: SubmissionAttachment[];
	};
	let inlineIndex = 0;
	for (let index = 0; index < textCount; index++) {
		const descriptor = staged.find((item) => item.index === index);
		if (descriptor) {
			const current = findStagedAttachment(narratorId, descriptor.uploadId);
			// A consumed immutable stage is resolved only from this exact original receipt.
			const original = previous.submissionAttachments?.find(
				(item) => item.channel === "textFiles" && item.uploadId === descriptor.uploadId,
			);
			if (!current && !original)
				throw new ValidationError("Staged attachment is no longer available");
			if (current)
				snapshots.push({
					channel: "textFiles",
					uploadId: descriptor.uploadId,
					name: current.filename,
					size: current.size,
					type: current.mediaType,
					digest: current.contentDigest ?? (await digestAttachment(current.path, { signal })),
				});
			else if (original) snapshots.push({ ...original });
		} else {
			const file = groups.textFiles[inlineIndex++];
			if (!(file instanceof File)) throw new ValidationError("Invalid staged attachment index");
			snapshots.push({
				channel: "textFiles",
				name: file.name,
				size: file.size,
				type: file.type,
				digest: await digestAttachment(file, { signal }),
			});
		}
	}
	if (inlineIndex !== groups.textFiles.length)
		throw new ValidationError("Invalid staged attachment index");
	return snapshots;
}

/** Parse message request supporting both JSON and multipart/form-data (with images and text files) */
export async function parseMessageRequest(
	c: {
		req: {
			header: (name: string) => string | undefined;
			formData: () => Promise<FormData>;
			json: () => Promise<unknown>;
			raw?: { signal: AbortSignal };
		};
	},
	narratorId: string,
	lookupSubmission?: (clientSubmissionId: string) => Promise<
		| {
				id: string;
				bufferedAt: string;
				metadataJson: string | null;
				dedupeExpiresAt: string | null;
		  }
		| undefined
	>,
): Promise<{
	replayedSubmission?: { id: string; bufferedAt: string };
	message: string;
	images: ImageRef[];
	media: MediaRef[];
	textFiles: File[];
	priority?: boolean;
	interrupt?: boolean;
	queueMode?: import("@shared/buffer-queue-mode").BufferQueueMode;
	fileReferences?: FileReference[];
	composerDocument?: ComposerDocument;
	clientSubmissionId?: string;
	submissionFingerprint?: string;
	submissionAttachments?: SubmissionAttachment[];
}> {
	const contentType = c.req.header("content-type") ?? "";
	if (contentType.split(";")[0]?.trim().toLowerCase() === "multipart/form-data") {
		const formData = await c.req.formData();
		const rawMode = formData.get("queueMode");
		const modeResult = bufferQueueModeSchema.optional().safeParse(rawMode ?? undefined);
		if (!modeResult.success) throw new ValidationError(modeResult.error.message);
		const submissionResult = clientSubmissionIdSchema
			.optional()
			.safeParse(formData.get("clientSubmissionId") ?? undefined);
		if (!submissionResult.success) throw new ValidationError(submissionResult.error.message);
		const rawMessage = formData.get("message");
		let fileReferences = parseFileReferenceInput(formData.get("fileReferences"));
		let composerDocument = parseOptionalComposerDocument(formData.get("composerDocument"));
		let message = restoreMultipartComposerText(
			typeof rawMessage === "string" ? rawMessage : "",
			composerDocument,
		);
		validateComposerProjection(composerDocument, message, fileReferences);
		const mediaFiles = formData.getAll("media") as File[];
		if (mediaFiles.length > MAX_MEDIA_ATTACHMENTS)
			throw new ValidationError(`Maximum ${MAX_MEDIA_ATTACHMENTS} media attachments per message`);
		const mediaMetadata: Array<{ filename: string; size: number; mediaType: string }> = [];
		for (const file of mediaFiles) {
			mediaMetadata.push({
				filename: file.name,
				size: file.size,
				mediaType: await validateUploadedMedia(file),
			});
		}
		const imageFiles = formData.getAll("images") as File[];
		if (imageFiles.length > MAX_EDIT_IMAGES_PER_MESSAGE) {
			throw new ValidationError(`Maximum ${MAX_EDIT_IMAGES_PER_MESSAGE} images per message`);
		}
		const textFileEntries = formData.getAll("textFiles") as File[];
		const stagedInputs = parseStagedAttachmentInput(formData.get("stagedAttachments"));
		const previous =
			submissionResult.data && lookupSubmission
				? await lookupSubmission(submissionResult.data)
				: undefined;
		const submissionAttachments = submissionResult.data
			? await submissionAttachmentSnapshot(
					narratorId,
					{ images: imageFiles, media: mediaFiles, textFiles: textFileEntries },
					stagedInputs,
					previous?.metadataJson,
					c.req.raw?.signal,
				)
			: undefined;
		const fingerprint = submissionResult.data
			? submissionFingerprint({
					message,
					composerDocument,
					fileReferences,
					queueMode: modeResult.data,
					priority: formData.get("priority"),
					interrupt: formData.get("interrupt"),
					attachments: submissionAttachments?.map(
						({ uploadId: _coordinate, ...content }) => content,
					),
				})
			: undefined;
		if (previous && fingerprint && submissionResult.data) {
			assertUserSubmissionReplay(previous, {
				clientSubmissionId: submissionResult.data,
				fingerprint,
			});
			for (const descriptor of stagedInputs)
				discardStagedAttachment(narratorId, descriptor.uploadId);
			return {
				replayedSubmission: { id: previous.id, bufferedAt: previous.bufferedAt },
				message,
				images: [],
				media: [],
				textFiles: [],
				clientSubmissionId: submissionResult.data,
				submissionFingerprint: fingerprint,
			};
		}
		// Attachments over the buffered ceiling never appear here: the composer
		// uploaded them through the streaming endpoint and sent only their ids, so
		// the multipart body stays small no matter how large the file is.
		const allTextFiles = resolveStagedAttachments(narratorId, stagedInputs, textFileEntries);
		// An attachment carries the turn on its own: images (and text files, whose
		// paths are injected as an <attached_files> hint) are meaningful content even
		// when the user typed nothing. Only a fully empty request is rejected.
		if (
			!message.trim() &&
			imageFiles.length === 0 &&
			mediaFiles.length === 0 &&
			allTextFiles.length === 0 &&
			!fileReferences?.length
		) {
			throw new ValidationError("message or an attachment is required");
		}
		// Validate everything before any disk write so a rejected attachment cannot
		// leave already-saved images orphaned on disk.
		for (const file of textFileEntries) {
			validateTextFile(file);
		}
		// Staged files were size-checked while streaming, and re-reading a gigabyte
		// to check it again would undo the point of staging; only the count and the
		// combined ceiling apply to them.
		if (attachmentBytesOf(allTextFiles) > MAX_STAGED_ATTACHMENTS_TOTAL_BYTES) {
			throw new ValidationError("Combined attachments exceed the 2 GiB limit");
		}
		for (const file of imageFiles) {
			validateUploadedImage(file);
		}
		({
			document: composerDocument,
			text: message,
			references: fileReferences,
		} = bindComposerMediaProjection(composerDocument, message, fileReferences, mediaMetadata));
		validateComposerAssets(composerDocument, imageFiles, allTextFiles, mediaMetadata);
		const images: ImageRef[] = [];
		const media: MediaRef[] = [];
		try {
			for (const file of mediaFiles) media.push(await saveUploadedMedia(narratorId, file));
			for (const file of imageFiles) {
				const image = await saveUploadedImage(narratorId, file);
				images.push(
					composerDocument ? { ...image, size: file.size, sourceMimeType: file.type } : image,
				);
			}
		} catch (error) {
			// Validation above catches the common rejections, but a write can still fail
			// mid-batch (permissions, ENOSPC, a decode error). The request is aborted, so
			// the images already on disk have no message referencing them.
			for (const image of images) {
				try {
					deleteUploadedImage(narratorId, image.imageId);
				} catch {
					// Best-effort: the original failure is what the caller needs to see.
				}
			}
			for (const item of media) deleteUploadedMedia(narratorId, item.mediaId);
			throw error;
		}
		const priority = formData.get("priority") === "true";
		return {
			message,
			images,
			media,
			textFiles: allTextFiles,
			priority: priority || undefined,
			interrupt: formData.get("interrupt") === "true" || undefined,
			queueMode: modeResult.data,
			clientSubmissionId: submissionResult.data,
			submissionFingerprint: fingerprint,
			submissionAttachments,
			fileReferences,
			composerDocument,
		};
	}
	const body = await c.req.json();
	const parsed = sendMessageSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	validateComposerProjection(
		parsed.data.composerDocument,
		parsed.data.message,
		parsed.data.fileReferences,
	);
	validateComposerAssets(parsed.data.composerDocument, [], []);
	return {
		message: parsed.data.message,
		images: [],
		media: [],
		textFiles: [],
		priority: parsed.data.priority,
		interrupt: parsed.data.interrupt,
		queueMode: parsed.data.queueMode,
		clientSubmissionId: parsed.data.clientSubmissionId,
		submissionFingerprint: parsed.data.clientSubmissionId
			? submissionFingerprint({
					message: parsed.data.message,
					composerDocument: parsed.data.composerDocument,
					fileReferences: parsed.data.fileReferences,
					queueMode: parsed.data.queueMode,
					priority: parsed.data.priority,
					interrupt: parsed.data.interrupt,
				})
			: undefined,
		fileReferences: parsed.data.fileReferences,
		composerDocument: parsed.data.composerDocument,
	};
}

export const narratorRoutes = new Hono();
narratorRoutes.onError((error, c) => {
	if (error instanceof SnapshotRevertError) {
		c.header("Cache-Control", "no-store");
		return c.json(revertConflictBody(error.result), 409);
	}
	throw error;
});

/**
 * The narrator HTTP surface still depends on the SQLite-shaped narrator domain, session, ACL, and
 * event-handler services. Reject PostgreSQL requests before body parsing, access checks, uploads,
 * or session admission until a complete narrator read/session port exists.
 */
export function requireSqliteNarratorSurface(backend: string = activeDatabaseBackend): void {
	if (backend === "postgres") {
		throw new AppError(
			"Narrator HTTP API is not yet supported on the PostgreSQL backend",
			503,
			"POSTGRES_UNSUPPORTED",
		);
	}
}

narratorRoutes.use("*", async (_c, next) => {
	requireSqliteNarratorSurface();
	return next();
});

/**
 * Unarchive on the caller's behalf (the unarchive route and the auto-unarchive on interaction).
 * Only this status write runs as the caller, so a team coordinator's unarchive event names the
 * person; whatever the request goes on to start does not inherit them (see team-records.ts).
 */
function unarchiveAsCaller(c: Context, id: string) {
	return runAsTeamStatusActor(personActor(c.get("user")?.sub), () =>
		narratorService.updateStatus(id, "idle"),
	);
}

narratorRoutes.use("/:id/buffer/:mid/edit", async (c, next) => {
	await requireNarratorGateAccess(c, c.req.param("id"), "write");
	// Refused before any lease work; the general gate below repeats it.
	await assertCanDriveTeamCoordinator(c.req.param("id"), narratorPrincipalOf(c));
	if (c.req.method === "DELETE") return next();
	return withBufferEditRequestDeadline(
		c.req.raw,
		async (request) => {
			c.req.raw = await readBufferEditLeaseBody(request);
			await next();
		},
		10_000,
	);
});

// Pin before either body-limit middleware reads the streamed body: even a slow
// multipart upload must not outlive its edit lease and get dispatched half-edited.
narratorRoutes.use("/:id/buffer/:mid", async (c, next) => {
	if (c.req.method !== "PATCH") return next();
	const id = c.req.param("id");
	const messageId = c.req.param("mid");
	await requireNarratorGateAccess(c, id, "write");
	await assertCanDriveTeamCoordinator(id, narratorPrincipalOf(c));
	const rawToken = c.req.header("X-Buffer-Edit-Token");
	const parsed =
		rawToken === undefined ? undefined : bufferEditLeaseSchema.safeParse({ token: rawToken });
	if (parsed && !parsed.success) throw new ValidationError(parsed.error.message);
	const identity = parsed?.success
		? { messageId, userId: c.get("user").sub, token: parsed.data.token }
		: undefined;
	await bufferEditHolds.mutate(
		id,
		messageId,
		() =>
			withBufferEditRequestDeadline(
				c.req.raw,
				async (request) => {
					c.req.raw = request;
					if (!(await canEditBufferedMessage(id, messageId)))
						throw new NotFoundError("Buffered message", messageId);
					await next();
				},
				undefined,
				bufferEditHolds.mutationSignal(),
			),
		identity,
	);
	if (identity && c.res.ok) await bufferEditHolds.release(id, identity);
});

// JSON composer requests never inherit the much larger multipart attachment budget.
// The middleware bounds streamed bodies before req.json(), including absent/lying Content-Length.
const boundedComposerJsonRequest = bodyLimit({
	maxSize: 4 * 1024 * 1024,
	onError: (c) =>
		c.json(
			{ error: "Composer JSON request exceeds the 4 MiB limit", code: "COMPOSER_JSON_TOO_LARGE" },
			413,
		),
});
for (const path of [
	"/:id/messages",
	"/:id/draft",
	"/:id/edit-and-regenerate/:messageId",
	"/:id/blocks/:blockId/edit-and-regenerate",
	"/:id/buffer/:mid",
]) {
	narratorRoutes.use(path, (c, next) => {
		// Draft is JSON-only, regardless of the advertised content type. The other
		// handlers use a real multipart decoder for precisely this media type.
		if (
			path !== "/:id/draft" &&
			c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() === "multipart/form-data"
		)
			return next();
		// Hono's limiter trusts Content-Length when present. Force its counting-stream
		// path so a missing or dishonest length cannot reach req.json() unbounded.
		const headers = new Headers(c.req.raw.headers);
		headers.delete("content-length");
		c.req.raw = new Request(c.req.raw, { headers });
		return boundedComposerJsonRequest(c, next);
	});
}

// This smaller guard MUST run before the general attachment-body middleware below.
// Preview inputs contain only bounded selectors, never tool bodies or raw evidence.
const boundedRevertRequest = bodyLimit({
	maxSize: FILE_CHANGE_LIMITS.summaryBytes,
	onError: (c) =>
		c.json(
			{
				error: "Preview request exceeds the selector byte limit",
				code: "REVERT_PREVIEW_REQUEST_TOO_LARGE",
			},
			413,
		),
});
narratorRoutes.use("/:id/revert-plans", boundedRevertRequest);
narratorRoutes.use("/:id/revert-action-preview", boundedRevertRequest);
narratorRoutes.use("/:id/blocks/revert-action-preview", boundedRevertRequest);
narratorRoutes.use("/:id/revert-plans/:planId/apply", boundedRevertRequest);

const boundedQuestionRequest = bodyLimit({
	maxSize: 128 * 1024,
	onError: (c) =>
		c.json(
			{ error: "Question request exceeds the byte limit", code: "QUESTION_REQUEST_TOO_LARGE" },
			413,
		),
});
narratorRoutes.use("/:id/questions/:questionId/answer", boundedQuestionRequest);
narratorRoutes.use("/:id/questions/:questionId/supplement", boundedQuestionRequest);

narratorRoutes.use(
	"*",
	bodyLimit({
		maxSize: MAX_NARRATOR_ATTACHMENT_BYTES,
		onError: (c) =>
			c.json(
				{
					error: "Narrator request exceeds the 128 MiB limit",
					code: "NARRATOR_REQUEST_TOO_LARGE",
				},
				413,
			),
	}),
);

/**
 * Access gate for every `/:id/...` route in this router.
 *
 * Deliberately a middleware rather than a call inside each handler. This file has
 * ~150 endpoints and 69 separate `getById` sites; auditing them one by one would
 * make "the author forgot" the default failure mode, and each new endpoint would
 * silently start out unprotected. One gate means a route is protected by virtue of
 * existing here.
 *
 * A GET is treated as read and every mutating method as write. That is the right
 * default for this surface: the mutating routes send messages, decide permission
 * requests, roll back history and change models — all of which really are "driving
 * the session". A handful of routes need a different rule and are listed below.
 *
 * Literal path segments that could be mistaken for an id (`/named`,
 * `/permissions/...`, `/whitelist-dirs/...`) are matched by more specific routes
 * registered separately, so they never reach a `/:id/...` pattern; the guard
 * below skips them explicitly for the ones that share the shape.
 */
const NARRATOR_ID_GATE_EXEMPT_SEGMENTS = new Set([
	// Collection-level routes whose first segment is not a narrator id.
	"named",
	"by-handle",
	"broken-models",
	"setup-assistant",
	"permissions",
	// The GLOBAL question inbox (`/questions/all`). Exempt because it spans narrators,
	// so there is no single id to authorize against; the service filters each row by
	// its own narrator's ACL instead. Note the per-narrator inbox lives at
	// `/:id/questions` and is still gated normally — only this literal first segment
	// is skipped.
	"questions",
	// Every inbox row/detail is authorized against its actual owner by the service.
	"human-attention",
	// Session-less dashboard composer: resolves user-level commands and cwd skills only.
	"draft-composer",
	// 模型级 ModelTrace 舱的查询入口（`/modeltrace/lookup`）：第一个路径段是字面量，
	// 没有可鉴权的叙述者 id；查询本身只返回「该模型是否已有舱」。
	"modeltrace",
	"whitelist-dirs",
	"blacklist-dirs",
	"cmd-whitelist",
	"cmd-blacklist",
	// Creating a session needs a device list and a directory browser BEFORE the
	// narrator exists, so these cannot be keyed on a narrator id. Both authorize
	// against the caller's own device visibility instead (`assertWorkspaceDeviceVisible`).
	"workspace-devices",
	"workspace-directory-browse",
]);

/**
 * Sub-paths that mutate but must stay reachable with read access only.
 *
 * `leave` just clears the "interrupted" badge when someone closes the tab, and a
 * read-only viewer legitimately triggers it. Denying it would leave the badge
 * stuck for everyone else.
 *
 * Matched against the WHOLE sub-path after the narrator id, not its last segment.
 * A last-segment test grants the exemption to anything that happens to end in the
 * same word — a future `/:id/rooms/:roomId/leave` would silently inherit a
 * downgrade nobody chose, and the resulting hole looks exactly like correct code.
 */
// Resolving a target reads metadata only; it still requires this narrator's read ACL.
// `session-export-to` writes files on another machine but only reads the narrator;
// its target is authorized separately in `resolveSessionLocation`.
const READ_ONLY_WRITE_SUBPATHS = new Set(["leave", "file-references/resolve", "session-export-to"]);

/**
 * Writes on a team coordinator that do not need project write (see
 * `services/teams/coordinator-drive-access.ts`). Every other write on a coordinator — a message,
 * a queued input, a retry, an edit, a resume, an answered question, a setting or a rollback —
 * makes it act on the project, so it needs project write besides the narrator write grant.
 * These never make it act: the viewer's own composer draft and unread mark, `interrupt`, which
 * only stops it (a safety action), and `archive` / `unarchive`, which stop it or bring it back
 * idle without starting a round — the team's own archive routes need only the coordinator grant
 * too, and the archive dialog interrupts before it archives, so refusing the second half would
 * leave the coordinator stopped but not archived. Whole sub-paths, for the same reason as
 * {@link READ_ONLY_WRITE_SUBPATHS}. Withdrawing one's own queued input is the other exception,
 * see {@link withdrawsOwnQueuedInput}.
 */
const COORDINATOR_UNGATED_WRITE_SUBPATHS = new Set([
	"draft",
	"draft/restore",
	"mark-read",
	"interrupt",
	"archive",
	"unarchive",
]);

/**
 * Actions on a coordinator's pending request that only stop an automatic review or its countdown
 * and leave the request pending for a person: they never decide it nor start a review, so they
 * need the narrator write grant only. Whole action names after `/permissions/:requestId/`.
 */
const COORDINATOR_UNGATED_DECISION_ACTIONS = new Set([
	"disarm-question-reflection",
	"stop-question-reflection",
	"stop-reflection",
	"stop-plan-reflection",
	"stop-task-reflection",
]);

/**
 * `DELETE /:id/buffer/:mid` of a message the caller queued themselves: withdrawing it before it is
 * sent never makes the coordinator act. Read only after the coordinator gate refused, so other
 * requests never pay for it. A message whose sender is not recorded, or someone else's, stays
 * refused; clearing the whole queue (`DELETE /:id/buffer`) is not an exception either.
 */
async function withdrawsOwnQueuedInput(
	c: Context,
	narratorId: string,
	subPath: string,
): Promise<boolean> {
	if (c.req.method !== "DELETE") return false;
	const messageId = /^buffer\/([^/]+)$/.exec(subPath)?.[1];
	const userId = narratorPrincipalOf(c).userId;
	if (!messageId || !userId) return false;
	let decoded: string;
	try {
		decoded = decodeURIComponent(messageId);
	} catch {
		// Malformed escapes: not an id anyone queued, so the refusal stands (not a 500).
		return false;
	}
	return isOwnQueuedInput(narratorId, decoded, userId);
}

// Search traverses lazy inherited refs. Keep the refusal ahead of the general ACL/work admission
// middleware so PG never reaches the legacy SQLite lineage query first. The pretext tail page is
// a normal read; its service only calls the backfill helper for an older-window request.
for (const subPath of ["search"]) {
	narratorRoutes.use(`/:id/${subPath}`, async (_c, next) => {
		requireSqliteLazyRefsBackfill(`Narrator ${subPath} fallback`);
		return next();
	});
}
narratorRoutes.use("/:id/pretext-document", async (c, next) => {
	if (c.req.query("beforeSeq") !== undefined)
		requireSqliteLazyRefsBackfill("Narrator pretext older-window fallback");
	return next();
});

/** The path after `/api/narrators/:id/`, or "" when there is none. */
function narratorSubPath(requestPath: string, id: string): string {
	const marker = `/${encodeURIComponent(id)}/`;
	const at = requestPath.indexOf(marker);
	if (at === -1) {
		// The id may arrive unencoded; nanoid ids never need escaping, so this is the
		// ordinary case rather than a fallback.
		const plain = requestPath.indexOf(`/${id}/`);
		if (plain === -1) return "";
		return requestPath.slice(plain + id.length + 2);
	}
	return requestPath.slice(at + marker.length);
}

// This handler owns the same read ACL using only NARRATOR_ACL_COLUMNS. Register it
// before the generic gate, whose full narrator snapshot is unnecessary for badges.
narratorRoutes.get("/:id/ui-summary", async (c) => {
	return c.json(
		await getNarratorUiSummary(c.req.param("id"), narratorPrincipalOf(c), c.req.raw.signal),
	);
});

narratorRoutes.use("/:id/*", async (c, next) => {
	const id = c.req.param("id");
	if (!id || NARRATOR_ID_GATE_EXEMPT_SEGMENTS.has(id)) return next();
	const subPath = narratorSubPath(c.req.path, id);
	const need =
		c.req.method === "GET" || READ_ONLY_WRITE_SUBPATHS.has(subPath)
			? ("read" as const)
			: ("write" as const);
	await requireNarratorGateAccess(c, id, need);
	if (
		need === "write" &&
		!COORDINATOR_UNGATED_WRITE_SUBPATHS.has(subPath) &&
		!(await canDriveTeamCoordinator(id, narratorPrincipalOf(c))) &&
		!(await withdrawsOwnQueuedInput(c, id, subPath))
	)
		throw new TeamCoordinatorProjectWriteError();
	// Legacy rollback cannot reinterpret historical trees under a new cwd. Scoped plans
	// instead bind recorded file identities and recheck the current write boundary on
	// preview and apply, so a prior workspace switch alone must not disable them.
	// Mixed history/file handlers below check only after parsing skipRevert; their
	// history-only branch (and retry) must never depend on file restoration support.
	const scopedRevert =
		subPath === "revert" ||
		subPath === "revert-action-preview" ||
		subPath === "revert-plans" ||
		/^revert-plans\/[^/]+\/apply$/.test(subPath);
	const fileHistoryRequest =
		scopedRevert ||
		subPath === "unrevert" ||
		/^revert-plans\//.test(subPath) ||
		subPath === "blocks/revert-action-preview" ||
		subPath === "blocks/rollback-preview" ||
		/^blocks\/[^/]+\/(?:edit|delete)-preview$/.test(subPath);
	if (fileHistoryRequest && !(await isNarratorFileHistoryEnabled(id)))
		assertFileHistoryEnabledForDevice("local");
	if (
		need === "write" &&
		!scopedRevert &&
		/^(?:revert(?:$|[-/])|unrevert$|resume(?:$|\/))/.test(subPath)
	)
		await assertWorkspaceHistoryRevertSupported(id);
	// Apply owns its exclusive admission through whenSettled; wrapping it in shared
	// work would deadlock it. Preview remains a shared read/selection operation and
	// must not interrupt an active narrator before confirmation.
	if (need === "write" && subPath !== "revert" && !/^revert-plans\/[^/]+\/apply$/.test(subPath))
		return withNarratorWorkAdmission(id, next);
	return next();
});

// The bare `/:id` routes are not covered by the `/:id/*` pattern above.
narratorRoutes.use("/:id", async (c, next) => {
	const id = c.req.param("id");
	if (!id || NARRATOR_ID_GATE_EXEMPT_SEGMENTS.has(id)) return next();
	await requireNarratorAccess(c, id, c.req.method === "GET" ? "read" : "write");
	if (c.req.method === "GET") return next();
	// Changing a coordinator's settings steers its next rounds: project write too.
	await assertCanDriveTeamCoordinator(id, narratorPrincipalOf(c));
	return withNarratorWorkAdmission(id, next);
});

registerNarratorCommunicationRoutes(narratorRoutes);

// A mailbox admission exists before (and independently of) message materialization.
narratorRoutes.get("/:id/submissions/:clientSubmissionId", async (c) => {
	const receipt = await readUserSubmission(
		c.req.param("id"),
		c.get("user").sub,
		clientSubmissionIdSchema.parse(c.req.param("clientSubmissionId")),
	);
	if (!receipt)
		return c.json({ status: "not_found", dedupeWindowMs: USER_SUBMISSION_WINDOW_MS }, 404);
	const { metadataJson: _metadata, ...accepted } = receipt;
	return c.json(accepted, 200);
});

narratorRoutes.route("/:id/file-references", fileReferenceRoutes);
narratorRoutes.route("/:id/request-recordings", requestRecordingRoutes);

// The /:id/* middleware above enforces requireNarratorGateAccess(..., "read").
narratorRoutes.get("/:id/context-composition", async (c) => {
	return c.json(await getNarratorContextComposition(c.req.param("id"), c.req.raw.signal));
});

// Live Compact status for the composer pill. The /:id/* gate above already requires
// read access for GET and write access for PUT, and admits a narrator-work change.
narratorRoutes.get("/:id/live-compact", async (c) => {
	return c.json(liveCompactStats(c.req.param("id")));
});

narratorRoutes.put("/:id/live-compact", async (c) => {
	const body = (await c.req.json().catch(() => ({}))) as { overrideEnabled?: unknown };
	const value = body.overrideEnabled;
	if (value !== null && typeof value !== "boolean")
		throw new ValidationError("overrideEnabled must be true, false, or null");
	return c.json(setLiveCompactOverride(c.req.param("id"), value));
});

/**
 * Gate for the routes keyed by a permission request id.
 *
 * Approving a tool call is the single most consequential action on this surface —
 * it is what lets an agent write files or run commands — and the path carries no
 * narrator id, so the gates above cannot see these routes at all. The owning
 * narrator is resolved through `resolveDecisionNarratorId`, which knows every
 * decision registry (permission, danger/plan/task/question reflection) plus the
 * tool-call-row fallback, and write access is required.
 */
narratorRoutes.use("/permissions/:requestId/*", async (c, next) => {
	const requestId = c.req.param("requestId");
	if (!requestId) return next();
	const narratorId = await resolveDecisionNarratorId(requestId, { signal: c.req.raw.signal });
	await requireOwningNarratorAccess(c, async () => narratorId, "write");
	// Deciding a coordinator's request (or starting a review that decides it) resumes its round:
	// project write, as for a message. Stopping a review or its countdown does not.
	const action = /\/permissions\/[^/]+\/(.+)$/.exec(c.req.path)?.[1];
	if (narratorId && !(action && COORDINATOR_UNGATED_DECISION_ACTIONS.has(action)))
		await assertCanDriveTeamCoordinator(narratorId, narratorPrincipalOf(c));
	return next();
});

/**
 * Gate for the per-entry allow/deny-list routes (`/whitelist-dirs/:dirId` and
 * friends). Editing what a narrator may touch without confirmation is a change to
 * its authority, so it needs write access on the owning narrator.
 */
for (const segment of [
	"whitelist-dirs",
	"blacklist-dirs",
	"cmd-whitelist",
	"cmd-blacklist",
] as const) {
	narratorRoutes.use(`/${segment}/:entryId`, async (c, next) => {
		const entryId = c.req.param("entryId");
		if (!entryId) return next();
		await requireOwningNarratorAccess(
			c,
			() => resolveRuleNarratorId(segment, entryId, c.req.raw.signal),
			"write",
		);
		return next();
	});
}

/** The narrator owning one allow/deny-list entry. */
async function resolveRuleNarratorId(
	segment: "whitelist-dirs" | "blacklist-dirs" | "cmd-whitelist" | "cmd-blacklist",
	entryId: string,
	signal?: AbortSignal,
): Promise<string | null> {
	switch (segment) {
		case "whitelist-dirs": {
			const row = await readQueryFirst(
				db.query.narratorWhitelistDirs.findMany({
					limit: 1,
					where: eq(narratorWhitelistDirs.id, entryId),
					columns: { narratorId: true },
				}),
				narratorSurfaceReadOptions({ signal }),
			);
			return row?.narratorId ?? null;
		}
		case "blacklist-dirs": {
			const row = await readQueryFirst(
				db.query.narratorBlacklistDirs.findMany({
					limit: 1,
					where: eq(narratorBlacklistDirs.id, entryId),
					columns: { narratorId: true },
				}),
				narratorSurfaceReadOptions({ signal }),
			);
			return row?.narratorId ?? null;
		}
		case "cmd-whitelist": {
			const row = await readQueryFirst(
				db.query.narratorWhitelistCmds.findMany({
					limit: 1,
					where: eq(narratorWhitelistCmds.id, entryId),
					columns: { narratorId: true },
				}),
				narratorSurfaceReadOptions({ signal }),
			);
			return row?.narratorId ?? null;
		}
		case "cmd-blacklist": {
			const row = await readQueryFirst(
				db.query.narratorBlacklistCmds.findMany({
					limit: 1,
					where: eq(narratorBlacklistCmds.id, entryId),
					columns: { narratorId: true },
				}),
				narratorSurfaceReadOptions({ signal }),
			);
			return row?.narratorId ?? null;
		}
	}
}

function parseBooleanOverride(value: unknown, field: string): BooleanOverride {
	if (typeof value === "string" && BOOLEAN_OVERRIDE_VALUES.includes(value as BooleanOverride)) {
		return value as BooleanOverride;
	}
	throw new ValidationError(`${field} must be one of: ${BOOLEAN_OVERRIDE_VALUES.join(", ")}`);
}

function parseDangerReflectionOverride(value: unknown, field: string): DangerReflectionOverride {
	if (
		typeof value === "string" &&
		DANGER_REFLECTION_OVERRIDE_VALUES.includes(value as DangerReflectionOverride)
	) {
		return value as DangerReflectionOverride;
	}
	throw new ValidationError(
		`${field} must be one of: ${DANGER_REFLECTION_OVERRIDE_VALUES.join(", ")}`,
	);
}

function parseAutoContinuationOverride(value: unknown, field: string): AutoContinuationOverride {
	if (
		typeof value === "string" &&
		AUTO_CONTINUATION_OVERRIDE_VALUES.includes(value as AutoContinuationOverride)
	) {
		return value as AutoContinuationOverride;
	}
	throw new ValidationError(
		`${field} must be one of: ${AUTO_CONTINUATION_OVERRIDE_VALUES.join(", ")}`,
	);
}

function publicNarratorResponse<
	T extends {
		traits: unknown;
		substatus?: unknown;
		askInPassingGroupId?: unknown;
		archivedWithNarratorId?: unknown;
	} & NarratorContextBlobs & { [K in LegacyNarratorBlobKey]?: never },
>(narrator: T, hasDraft = false) {
	const {
		askInPassingGroupId: _group,
		archivedWithNarratorId: _archivedWith,
		...publicRow
	} = narrator;
	return {
		...publicRow,
		traits: redactInternalTraits(narrator.traits),
		hasDraft,
		substatus: parseSubstatus(narrator.substatus),
	};
}

/**
 * The trait array clients are allowed to see: semantic tags and encoded user settings,
 * with server-internal bookkeeping (draft bodies, recovery watermarks) stripped. See
 * NARRATOR_INTERNAL_TRAIT_PREFIXES for why those must not leak.
 */
function publicTraitsResponse(traits: unknown): string[] {
	return redactInternalTraits(traits);
}

const ASK_IN_PASSING_CHILD_ROWS_PER_PARENT = 20;
const {
	runtimeRegistrationJson: _runtimeRegistration,
	legacySystemPrompt: _legacySystemPrompt,
	legacyContextUsageSnapshotJson: _legacyUsageSnapshot,
	legacyContextCharCacheJson: _legacyCharCache,
	legacyContextSummary: _legacySummary,
	...narratorRowListColumns
} = getTableColumns(narrators);
const narratorListColumns = { ...narratorRowListColumns, ...narratorContextBlobExtras() };

function askInPassingGroupMatches(
	table: Record<"askInPassingGroupId" | "parentNarratorId", Column>,
	groupId: SQLWrapper | string,
) {
	return or(
		eq(table.askInPassingGroupId, groupId),
		and(isNull(table.askInPassingGroupId), eq(table.parentNarratorId, groupId)),
	);
}

function listableSessions(
	table: Record<"variant" | "hiddenFromLists" | "status", Column>,
	archived: boolean,
) {
	return and(
		eq(table.variant, "primary"),
		eq(table.hiddenFromLists, false),
		archived ? eq(table.status, "archived") : ne(table.status, "archived"),
	);
}

function canHostAskInPassingGroup(
	table: Record<"isAskInPassing" | "askInPassingGroupId" | "parentNarratorId", Column>,
) {
	// Fall back to standalone rows for legacy nested forks without a display root.
	return or(
		eq(table.isAskInPassing, false),
		and(isNull(table.askInPassingGroupId), isNull(table.parentNarratorId)),
	);
}

function rankedAskInPassingChildren(
	hostId: SQLWrapper,
	principal: NarratorPrincipal,
	archived: boolean,
) {
	const child = aliasedTable(narrators, "ask_child");
	return db
		.select({ id: child.id })
		.from(child)
		.where(
			and(
				eq(child.isAskInPassing, true),
				askInPassingGroupMatches(child, hostId),
				listableSessions(child, archived),
				narratorReadableWhere(principal, child),
			),
		)
		.orderBy(desc(child.updatedAt), desc(child.id))
		.limit(ASK_IN_PASSING_CHILD_ROWS_PER_PARENT);
}

function groupedAskInPassingChild(principal: NarratorPrincipal, archived: boolean) {
	const host = aliasedTable(narrators, "ask_host");
	return and(
		eq(narrators.isAskInPassing, true),
		exists(
			db
				.select({ id: host.id })
				.from(host)
				.where(
					and(
						eq(
							host.id,
							sql`coalesce(${narrators.askInPassingGroupId}, ${narrators.parentNarratorId})`,
						),
						listableSessions(host, archived),
						canHostAskInPassingGroup(host),
						narratorReadableWhere(principal, host),
						inArray(narrators.id, rankedAskInPassingChildren(host.id, principal, archived)),
					),
				),
		),
	);
}

async function askInPassingChildrenByParent(
	parentIds: string[],
	principal: NarratorPrincipal,
	archived: boolean,
	signal: AbortSignal,
) {
	const byParent = new Map<string, Omit<NarratorRecord, "runtimeRegistrationJson">[]>();
	if (!parentIds.length) return byParent;
	const host = aliasedTable(narrators, "ask_host");
	const rows = await readQuery(
		db
			.select({ ...narratorListColumns, hostId: host.id })
			.from(host)
			.innerJoin(
				narrators,
				inArray(narrators.id, rankedAskInPassingChildren(host.id, principal, archived)),
			)
			.where(inArray(host.id, parentIds))
			.orderBy(desc(narrators.updatedAt), desc(narrators.id)),
		{
			signal,
			diagnosticSource: "narrators.list.ask-in-passing",
			maxRows: parentIds.length * ASK_IN_PASSING_CHILD_ROWS_PER_PARENT,
		},
	);
	for (const { hostId, ...row } of rows) {
		const siblings = byParent.get(hostId);
		if (siblings) siblings.push(row);
		else byParent.set(hostId, [row]);
	}
	return byParent;
}

// List narrators (paginated)
narratorRoutes.get("/", async (c) => {
	const readOptions = narratorSurfaceReadOptions({ signal: c.req.raw.signal });
	const userId = c.get("user").sub;
	const projectId = c.req.query("projectId")?.trim();
	if (projectId !== undefined) {
		if (!projectId || projectId.length > 128) throw new ValidationError("Invalid projectId");
		await requireProjectAccess(c, projectId, "read");
	}

	const status = c.req.query("status");
	const rawSortBy = c.req.query("sortBy") ?? "updatedAt";
	const sortOrder = c.req.query("sortOrder") ?? "desc";
	const rawLimit = Number.parseInt(c.req.query("limit") ?? "20", 10);
	const limit = Math.min(Number.isNaN(rawLimit) ? 20 : rawLimit, 100);
	const cursorParam = c.req.query("cursor");

	// Presence-based filters
	const hasTerminals = c.req.query("hasTerminals") === "true";
	const hasContainers = c.req.query("hasContainers") === "true";
	const hasRunningContainers = c.req.query("hasRunningContainers") === "true";
	const hasViewers = c.req.query("hasViewers") === "true";

	// Build base where conditions.
	//
	// The visibility predicate is pushed into SQL rather than applied to the fetched
	// page: filtering afterwards would break `LIMIT limit + 1` as the "hasMore"
	// signal. Returns undefined for admins, which `and(...)` treats as no extra
	// restriction.
	const principal = narratorPrincipalOf(c);
	// Only the session lists render child rows. Filtered requests must match each row independently.
	const grouped =
		c.req.query("groupAskInPassing") === "true" &&
		(!status || status === "archived") &&
		!projectId &&
		!hasTerminals &&
		!hasContainers &&
		!hasRunningContainers &&
		!hasViewers;
	const conditions = [
		eq(narrators.variant, "primary"),
		eq(narrators.hiddenFromLists, false),
		narratorReadableWhere(principal),
	];
	if (grouped)
		conditions.push(sql`not (${groupedAskInPassingChild(principal, status === "archived")})`);

	if (status === "archived") {
		conditions.push(eq(narrators.status, "archived"));
	} else if (status === "idle" || status === "working" || status === "waiting") {
		// Exact per-status filter (e.g. dashboard working/waiting counts and lists)
		conditions.push(eq(narrators.status, status));
	} else {
		conditions.push(ne(narrators.status, "archived"));
	}

	// A session is on a project's page through any of its links (primary or
	// additional); `context_project_id` is checked too, so an explicit project shows up
	// before the index has caught up with a freshly created session.
	if (projectId) {
		conditions.push(
			sql`${narrators.id} IN (SELECT npl.narrator_id FROM narrator_project_links npl WHERE npl.project_id = ${projectId} UNION SELECT n2.id FROM narrators n2 WHERE n2.context_project_id = ${projectId})`,
		);
	}

	// Filter: has active terminals
	if (hasTerminals) {
		conditions.push(
			sql`EXISTS (SELECT 1 FROM terminals WHERE terminals.narrator_id = ${narrators.id} AND terminals.status = 'running')`,
		);
	}

	// Filter: has containers (via the narrator's worktree resources)
	if (hasContainers) {
		conditions.push(
			sql`EXISTS (SELECT 1 FROM container_instances JOIN narrator_worktree_resources ON narrator_worktree_resources.id = container_instances.worktree_resource_id WHERE narrator_worktree_resources.owner_narrator_id = ${narrators.id})`,
		);
	}

	// Filter: has running containers
	if (hasRunningContainers) {
		conditions.push(
			sql`EXISTS (SELECT 1 FROM container_instances JOIN narrator_worktree_resources ON narrator_worktree_resources.id = container_instances.worktree_resource_id WHERE narrator_worktree_resources.owner_narrator_id = ${narrators.id} AND container_instances.status = 'running')`,
		);
	}

	// Filter: has viewers (in-memory presence)
	if (hasViewers) {
		const viewedIds = getNarratorIdsWithPresence();
		if (viewedIds.size === 0) {
			// No narrators have viewers — return empty result
			return c.json({ items: [], hasMore: false, nextCursor: null });
		}
		conditions.push(sql`${narrators.id} IN ${[...viewedIds]}`);
	}

	const baseWhere = and(...conditions);

	// messageCount sorts on the stored column, which is an insert-only upper bound
	// (see narrator-message-count.ts). Ordering is the one job that genuinely needs
	// a stored value: it must be applied before LIMIT, so it cannot use the exact
	// per-page counts computed after pagination. An approximate ordering with exact
	// displayed numbers is the right trade here — the alternative is a correlated
	// count(*) per candidate row, measured at 40ms per list request.
	// The count lives on `narrator_runtime` (one primary-key probe per candidate row).
	const sortColumnMap: Record<string, Column | SQL> = {
		updatedAt: narrators.updatedAt,
		createdAt: narrators.createdAt,
		title: narrators.title,
		messageCount: messageCountOf(narrators),
	};
	const sortBy = rawSortBy in sortColumnMap ? rawSortBy : "updatedAt";
	// Every sort key is compared as an SQL expression (the count is a subquery).
	const column = sql`${sortColumnMap[sortBy]}`;
	const orderFn = sortOrder === "asc" ? asc : desc;
	const cmpFn = sortOrder === "asc" ? gt : lt;

	// Decode cursor: { v: sortValue, id: narratorId }
	let cursorWhere: ReturnType<typeof and> | undefined;
	if (cursorParam) {
		try {
			const decoded = JSON.parse(Buffer.from(cursorParam, "base64url").toString());
			const cursorVal = decoded.v;
			const cursorId = decoded.id;
			cursorWhere = or(
				cmpFn(column, cursorVal),
				and(eq(column, cursorVal), cmpFn(narrators.id, cursorId)),
			);
		} catch {
			// Invalid cursor — ignore, start from beginning
		}
	}

	const whereClause = cursorWhere ? and(baseWhere, cursorWhere) : baseWhere;

	// One page plus one row decides `hasMore`. No total: a `count(*)` with the permission
	// EXISTS walked every visible primary session on each list request, and no client shows it.
	const list = await readQuery(
		db
			.select(narratorListColumns)
			.from(narrators)
			.where(whereClause)
			.orderBy(orderFn(column), orderFn(narrators.id))
			.limit(limit + 1),
		{ ...readOptions, diagnosticSource: "narrators.list.page", maxRows: limit + 1 },
	);

	const hasMore = list.length > limit;
	const rawItems = hasMore ? list.slice(0, limit) : list;
	const lastItem = rawItems[rawItems.length - 1];
	const nextCursor =
		hasMore && lastItem
			? Buffer.from(
					JSON.stringify({
						v: (lastItem as Record<string, unknown>)[sortBy] ?? lastItem.updatedAt,
						id: lastItem.id,
					}),
				).toString("base64url")
			: null;

	// Enrich items with terminal and container counts, and viewers
	const narratorIds = rawItems.map((n) => n.id);

	// Batch fetch active terminal counts
	const terminalCounts = new Map<string, number>();
	if (narratorIds.length > 0) {
		const termRows = await readQuery(
			db
				.select({
					narratorId: terminals.narratorId,
					count: countFn(),
				})
				.from(terminals)
				.where(and(sql`${terminals.narratorId} IN ${narratorIds}`, eq(terminals.status, "running")))
				.groupBy(terminals.narratorId),
			{
				...readOptions,
				diagnosticSource: "narrators.list.terminals",
				maxRows: narratorIds.length,
			},
		);
		for (const row of termRows) {
			if (row.narratorId) terminalCounts.set(row.narratorId, row.count);
		}
	}

	// Batch fetch container counts per narrator (total + running), through the
	// worktree resources each narrator owns.
	const containerCounts = new Map<string, { total: number; running: number }>();
	if (narratorIds.length > 0) {
		const containerRows = await readQuery(
			db
				.select({
					narratorId: narratorWorktreeResources.ownerNarratorId,
					total: countFn(),
					running: sql<number>`SUM(CASE WHEN ${containerInstances.status} = 'running' THEN 1 ELSE 0 END)`,
				})
				.from(containerInstances)
				.innerJoin(
					narratorWorktreeResources,
					eq(narratorWorktreeResources.id, containerInstances.worktreeResourceId),
				)
				.where(sql`${narratorWorktreeResources.ownerNarratorId} IN ${narratorIds}`)
				.groupBy(narratorWorktreeResources.ownerNarratorId),
			{
				...readOptions,
				diagnosticSource: "narrators.list.containers",
				maxRows: narratorIds.length,
			},
		);
		for (const row of containerRows) {
			if (row.narratorId === null) continue;
			containerCounts.set(row.narratorId, {
				total: row.total,
				running: row.running ?? 0,
			});
		}
	}

	// Exact message counts for this page. The stored `message_count` column is
	// incremented per ref insert but never decremented (refs are removed from many
	// scattered call sites), so it is an upper bound — a rolled-back or compacted
	// conversation would keep reporting its high-water mark. Counting the page's
	// ids is one grouped, indexed query: 0.8ms for a typical page, 11ms for a
	// synthetic page of the 20 largest narrators in the database.
	const messageCounts = await countNarratorMessageRefsBatch(narratorIds, {
		...readOptions,
		diagnosticSource: "narrators.list.messages",
	});

	// Batch fetch presence and the current user's private draft markers
	const presenceMap = getNarratorPresenceBatch(narratorIds);
	const draftNarratorIds = await getNarratorIdsWithDraft(userId, narratorIds);

	const askInPassingChildren = grouped
		? await askInPassingChildrenByParent(
				rawItems
					.filter(
						(row) => !row.isAskInPassing || !(row.askInPassingGroupId ?? row.parentNarratorId),
					)
					.map((row) => row.id),
				principal,
				status === "archived",
				c.req.raw.signal,
			)
		: undefined;

	// Batch fetch active background task counts (subagents + bash + transfers).
	// Lazy import matches the other background-task routes in this file.
	let backgroundTaskCounts:
		Map<string, import("@shared/background-task-list").BackgroundTaskActiveCounts> | undefined;
	try {
		const { backgroundTaskService } = await import("../services/background-task-service");
		backgroundTaskCounts = await backgroundTaskService.countActiveKindsByParentBatch(narratorIds);
	} catch (err) {
		// Occupancy is auxiliary: unknown counts must not become fabricated zeros.
		logger.warn("Failed to load background counts for narrator list", {
			count: narratorIds.length,
			error: err instanceof Error ? err.message : String(err),
		});
	}

	const items = rawItems.map((n) => ({
		...publicNarratorResponse(n, draftNarratorIds.has(n.id)),
		messageCount: messageCounts.get(n.id) ?? 0,
		activeTerminalCount: terminalCounts.get(n.id) ?? 0,
		...(backgroundTaskCounts
			? {
					activeBackgroundTaskCount: backgroundTaskCounts.get(n.id)?.activeCount ?? 0,
					activeBackgroundWorkCount: backgroundTaskCounts.get(n.id)?.activeWorkCount ?? 0,
					activeBackgroundServiceCount: backgroundTaskCounts.get(n.id)?.activeServiceCount ?? 0,
				}
			: {}),
		containerCount: containerCounts.get(n.id)?.total ?? 0,
		runningContainerCount: containerCounts.get(n.id)?.running ?? 0,
		viewers: presenceMap.get(n.id) ?? [],
		...(grouped && {
			askInPassingSessions: (askInPassingChildren?.get(n.id) ?? []).map((child) =>
				publicNarratorResponse(child),
			),
		}),
	}));

	return c.json({ items, hasMore, nextCursor });
});

/**
 * Bind the standalone-cwd decision to this process's real filesystem and settings.
 *
 * The decision itself lives in `standalone-narrator-cwd` so its branches are
 * unit-testable without a disk. Nothing is created: with no directory in the request
 * and no existing default, creation is refused so the client asks the user to choose.
 */
function standaloneNarratorCwd(
	input: {
		cwd?: string;
	},
	projectDir?: string | null,
): string | undefined {
	// Project paths are metadata, not an invitation to create or validate a repository.
	if (!input.cwd?.trim() && projectDir) return projectDir;
	const decision = resolveStandaloneNarratorCwd(input, {
		home: getHome(),
		configuredDir: settings.paths.defaultProjectDir,
		isDirectory: (path) => {
			try {
				return statSync(path).isDirectory();
			} catch {
				return false;
			}
		},
		toAbsolute: (path) => resolve(path),
	});
	if (decision.kind === "required") {
		throw new ValidationError(
			"Choose a working directory: no default project directory is set, or it no longer exists",
			"PROJECT_DIR_REQUIRED",
		);
	}
	return decision.kind === "cwd" ? decision.cwd : undefined;
}

/**
 * The caller must be able to see the device at all.
 *
 * An unknown id gets the same answer as an unauthorized one, so this cannot be used to
 * enumerate device ids. Visibility is the same project-axis list (`getSessionDevices`,
 * which already filters by project membership and private ownership) that authorizes
 * the caller's own tool routing.
 */
async function assertWorkspaceDeviceVisible(
	deviceId: string,
	projectId: string | null,
	userId: string,
): Promise<NonNullable<Awaited<ReturnType<typeof resolveSessionDevices>>>[number]> {
	const devices = (await resolveSessionDevices(projectId, userId)) ?? [];
	const device = devices.find((entry) => entry.id === deviceId || entry.slug === deviceId);
	if (!device) throw new ValidationError(`Unknown or unauthorized device: ${deviceId}`);
	return device;
}

/**
 * Devices this caller may start a session on.
 *
 * The creation dialog needs this list BEFORE a narrator exists, so it cannot be the
 * per-narrator endpoint. Authorization is the caller's own device visibility; nothing
 * here reveals a device the caller could not otherwise route tools to.
 */
narratorRoutes.get("/workspace-devices", async (c) => {
	const projectId = c.req.query("projectId")?.trim() || null;
	const devices = (await resolveSessionDevices(projectId, c.get("user").sub)) ?? [];
	return c.json({
		devices: devices.map((device) => ({
			id: device.id,
			name: device.name,
			online: device.online,
			platform: device.platform ? { os: device.platform.os } : undefined,
			defaultCwd: device.defaultCwd ?? null,
			ownedByActingUser: device.ownedByActingUser ?? false,
			scope: device.scope,
		})),
	});
});

/**
 * Browse one level of a device filesystem before the session exists.
 *
 * Deliberately narrower than `/:id/device-browse`: there is no narrator whose rules
 * could anchor a non-admin caller, and `/api/devices` (arbitrary device browse) is
 * admin-only because `allowRoots` defaults to empty. So a non-admin may only walk the
 * subtree of the device's own declared workspace root (`defaultCwd`) — a path the
 * creation dialog is handed anyway as `defaultCwd`, so listing inside it reveals
 * nothing the caller could not already see. Widening that means changing the device's
 * `defaultCwd` (or making the caller an administrator); there is intentionally no
 * "browse anywhere" for non-admins.
 */
narratorRoutes.get("/workspace-directory-browse", async (c) => {
	const deviceId = c.req.query("deviceId")?.trim();
	if (!deviceId) throw new ValidationError("deviceId is required");
	const parsed = deviceBrowseQuerySchema.safeParse({
		path: c.req.query("path") || undefined,
		showHidden: c.req.query("showHidden") === "1",
	});
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const device = await assertWorkspaceDeviceVisible(
		deviceId,
		c.req.query("projectId")?.trim() || null,
		c.get("user").sub,
	);
	// Admins already hold the unrestricted /api/devices browse capability, so deriving a
	// narrower scope for them would only break the admin picker.
	if (c.get("user").role !== "admin") {
		// Resolve the target the way the listing itself will, then decide: a refused path
		// never reaches the device.
		let target: ReturnType<typeof resolveRemoteBrowseTarget>;
		try {
			target = resolveRemoteBrowseTarget(device.id, parsed.data.path);
		} catch (err) {
			throw new ValidationError(err instanceof Error ? err.message : String(err));
		}
		const allowed = await isRemoteDeviceBrowsePathWithinNarratorScope({
			deviceId: device.id,
			target,
			defaultCwd: device.defaultCwd ?? null,
			rules: [],
		});
		if (!allowed) throw new AppError(DEVICE_BROWSE_FORBIDDEN_MESSAGE, 403, "FORBIDDEN");
	}
	try {
		return c.json(
			await browseRemoteDirectory(device.id, parsed.data.path, {
				showHidden: parsed.data.showHidden,
			}),
		);
	} catch (err) {
		throw new ValidationError(err instanceof Error ? err.message : String(err));
	}
});

// Create narrator
narratorRoutes.post("/", async (c) => {
	const body = await c.req.json();
	const parsed = createNarratorSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);

	// fastMode is intentionally NOT resolved here: the narrator stores the
	// session override and "inherit" is resolved against the user's
	// fastModeDefault on every turn, so changing that default also affects
	// narrators created before the change.
	const { deviceProjectId: requestedDeviceProjectId, ...parsedInput } = parsed.data;
	const input = { ...parsedInput, model: normalizeAutoModelValueForSave(parsedInput.model) };
	const deviceProjectId = requestedDeviceProjectId?.trim() || null;

	// For specialized kinds (e.g. knowledge steward), the service preinstalls tools and a
	// system prompt. Pass the creator's admin status (server-trusted, never from the body)
	// so admin-only tools like KnowledgeAdmin are only preinstalled for admins, plus the
	// locale for the default kind-specific prompt.
	// Ownership always comes from the authenticated session, never from the body:
	// a client must not be able to create a narrator on someone else's behalf.
	const ownerUserId = c.get("user").sub;
	if (deviceProjectId && input.contextProjectId && deviceProjectId !== input.contextProjectId) {
		throw new ValidationError("deviceProjectId must match contextProjectId when both are provided");
	}
	// A project-scoped device authorizes through its project, and that project stays on
	// the session so runtime device resolution finds the same device. Only an explicit
	// contextProjectId selects the project-page visibility defaults; a deviceProjectId
	// keeps the session's own (auto => private) visibility.
	const effectiveContextProjectId = input.contextProjectId ?? deviceProjectId;
	let projectDir: string | undefined;
	let expectedProject: { id: string; gitPath: string | null | undefined } | undefined;
	if (effectiveContextProjectId) {
		await requireProjectAccess(c, effectiveContextProjectId, "write");
		const project = await readQueryFirst(
			db.query.projects.findMany({
				limit: 1,
				where: eq(projects.id, effectiveContextProjectId),
				columns: { gitPath: true },
			}),
			narratorSurfaceReadOptions({ signal: c.req.raw.signal }),
		);
		projectDir = project?.gitPath ?? undefined;
		expectedProject = { id: effectiveContextProjectId, gitPath: project?.gitPath };
	}
	// The device comes first: it decides what the directory even means.
	const deviceId = await resolveCreationDevice(
		ownerUserId,
		effectiveContextProjectId,
		input.deviceId?.trim() || "local",
	);
	const resolvedCwd =
		deviceId === "local"
			? standaloneNarratorCwd(input, projectDir)
			: await resolveRemoteCreationCwd(deviceId, input.cwd);
	// Only ordinary HTTP project sessions adopt the legacy project defaults. External
	// provisioning still uses the service's private default and frozen OAuth policy.
	const audiences = input.contextProjectId
		? resolveNarratorAudiences(
				undefined,
				undefined,
				input.contextProjectId,
				settings.agent.defaultNarratorVisibility,
				settings.agent.defaultNarratorWriteAudience,
			)
		: {};

	if (input.kind) {
		const user = c.get("user");
		const locale = await getUserLanguage(user.sub);
		const narrator = await narratorService.create(
			{
				...input,
				...audiences,
				contextProjectId: effectiveContextProjectId ?? null,
				cwd: resolvedCwd,
				defaultDeviceId: deviceId === "local" ? null : deviceId,
				ownerUserId,
				creatorIsAdmin: user.role === "admin",
				locale,
			},
			{ expectedProject, signal: c.req.raw.signal },
		);
		return c.json(publicNarratorResponse(narrator), 201);
	}

	const narrator = await narratorService.create(
		{
			...input,
			...audiences,
			contextProjectId: effectiveContextProjectId ?? null,
			cwd: resolvedCwd,
			defaultDeviceId: deviceId === "local" ? null : deviceId,
			ownerUserId,
		},
		{ expectedProject, signal: c.req.raw.signal },
	);
	return c.json(publicNarratorResponse(narrator), 201);
});

// Create a Setup Assistant narrator that installs the missing system dependencies.
//
// Rationale: a hard-coded install-command matrix cannot cover every distro,
// package manager and permission model, but an agent with Bash can probe the
// machine and adapt. Installing system software is an instance-wide operation,
// so this mirrors POST /api/dependencies/:name/install and stays admin-only.
//
// How much authority the narrator gets is the USER's call, never a default we
// pick for them: "default" keeps per-command approval cards, "full" grants
// bypassPermissions and pins strict danger reflection (a same-model review turn
// for classifier-flagged calls — not human review, and not a sandbox). A user who
// wants neither simply never calls this endpoint and installs the deps themselves.
//
// Registered before "/:id" so the literal path is not captured as an id.
narratorRoutes.post("/setup-assistant", requireAdmin, async (c) => {
	// Body is optional: an empty POST means "use the standard authorization".
	const rawBody = await c.req.json().catch(() => ({}));
	const parsed = createSetupAssistantSchema.safeParse(rawBody ?? {});
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const { authorization } = parsed.data;

	const check = dependencyService.checkAll();
	const missing = selectActionableDependencies(check.dependencies);
	if (missing.length === 0) {
		// Nothing installable is missing (everything present, or only
		// platform-unsupported optionals remain) — don't spawn a narrator with no job.
		return c.json({ created: false, dependencies: check });
	}

	const user = c.get("user");
	const locale = await getUserLanguage(user.sub);
	const replyInUserLanguage = await getUserReplyInLanguage(user.sub);
	const briefing = formatDependencyBriefing(check);
	const { permissionMode, dangerReflectionOverride } = resolveSetupAuthorization(authorization);

	const narrator = await narratorService.create({
		kind: "setup",
		locale,
		creatorIsAdmin: user.role === "admin",
		ownerUserId: user.sub,
		// Installing system dependencies is an instance-wide action and this route is
		// admin-only, so the session stays readable to the whole team: whoever picks up
		// the machine next needs to see what was installed and why.
		visibility: "public",
		systemPrompt: buildSetupAssistantSystemPrompt(locale, briefing, authorization),
		permissionMode,
		dangerReflectionOverride,
		// Dependency installation is machine-scoped, not project-scoped, so the
		// home directory is the only sensible cwd for a standalone narrator here.
		cwd: getHome(),
		title: getSetupAssistantTitle(
			locale,
			missing.map((dep) => dep.name),
		),
	});

	await sendMessage(
		narrator.id,
		getSetupAssistantStartMessage(
			locale,
			missing.map((dep) => dep.name),
		),
		[],
		locale,
		replyInUserLanguage,
		null,
		user.sub,
	);

	return c.json(
		{
			created: true,
			authorization,
			narrator: publicNarratorResponse(narrator),
			dependencies: check,
		},
		201,
	);
});

// Resolve a named narrator by its handle (case-insensitive). Used by @mention.
// Must be registered before "/:id" so "by-handle" is not captured as an id.
// Resolve a named narrator by @handle.
//
// Handles live in one global namespace, so a private named narrator still occupies
// its name and other people can type the mention — they just cannot open it. That
// is reported as "no such handle" rather than "not yours", so the handle namespace
// does not become a directory of other people's private sessions.
narratorRoutes.get("/by-handle/:handle", async (c) => {
	const handle = c.req.param("handle");
	const narrator = await narratorService.getByHandle(handle, { signal: c.req.raw.signal });
	if (!narrator) throw new NotFoundError("Named narrator", handle);
	await requireAccessToNarratorRow(c, narrator, "read").catch(() => {
		throw new NotFoundError("Named narrator", handle);
	});
	const hasDraft = await narratorHasDraft(c.get("user").sub, narrator.id);
	return c.json(publicNarratorResponse(narrator, hasDraft));
});

// List all named narrators (handle-based @mention targets).
narratorRoutes.get("/named", async (c) => {
	if (c.req.query("view") === "suggestions") {
		return c.json(
			await listNamedNarratorSuggestions(narratorPrincipalOf(c), {
				q: c.req.query("q"),
				limit: c.req.query("limit"),
				cursor: c.req.query("cursor"),
				signal: c.req.raw.signal,
			}),
		);
	}
	// Bounded set (named narrators are deliberately few), so filtering in memory is
	// fine here; the paginated list endpoint pushes the same predicate into SQL.
	const named = await filterReadableNarrators(
		await narratorService.listNamed({ signal: c.req.raw.signal }),
		narratorPrincipalOf(c),
	);
	const draftNarratorIds = await getNarratorIdsWithDraft(
		c.get("user").sub,
		named.map((narrator) => narrator.id),
	);
	return c.json(
		named.map((narrator) => publicNarratorResponse(narrator, draftNarratorIds.has(narrator.id))),
	);
});

// --- Broken model migration ---
// Registered before "/:id" so these literal paths are not swallowed by the param route.
// Admin-only: rewriting other users' narrator models is an instance-wide operation,
// matching the rule that only admins may change the instance summary model.

/**
 * The GLOBAL async-question inbox: every open question the caller may see.
 *
 * Collection-level rather than per-narrator, because the problem it solves is
 * cross-session: a user with several running narrators cannot be expected to open each
 * one to discover it is waiting on them. Per-row ACL filtering happens in the service —
 * a question is readable exactly when its narrator is.
 */
narratorRoutes.get("/questions/all", async (c) => {
	const items = await listAllOpenAsyncQuestionsForPrincipal(narratorPrincipalOf(c));
	return c.json({
		items,
		openCount: items.length,
		awaitedCount: items.filter((q) => q.awaited).length,
	});
});

narratorRoutes.get("/questions", async (c) => {
	const parsed = asyncQuestionListQuerySchema.safeParse(c.req.query());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	c.header("Cache-Control", "no-store");
	return c.json(
		await listQuestionSummaries({
			principal: narratorPrincipalOf(c),
			filter: parsed.data.filter ?? "pending",
			cursor: parsed.data.cursor,
			limit: parsed.data.limit,
		}),
	);
});

/** The unified inbox is a projection; all decisions keep their existing guarded endpoints. */
narratorRoutes.get("/human-attention", async (c) => {
	const parsed = humanAttentionListQuerySchema.safeParse(c.req.query());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	c.header("Cache-Control", "no-store");
	return c.json(
		await listHumanAttentionForPrincipal(narratorPrincipalOf(c), {
			...parsed.data,
			signal: c.req.raw.signal,
		}),
	);
});

narratorRoutes.get("/human-attention/:attentionId", async (c) => {
	c.header("Cache-Control", "no-store");
	return c.json(
		await getHumanAttentionForPrincipal(narratorPrincipalOf(c), c.req.param("attentionId"), {
			signal: c.req.raw.signal,
		}),
	);
});

// Slash menu for a composer with no session yet (dashboard): user commands and the
// skills visible from the directory the session would be created in.
narratorRoutes.get("/draft-composer/commands", async (c) => {
	const cwd =
		c.req.query("cwd")?.trim() || usableProjectDir(settings.paths.defaultProjectDir, getHome());
	return c.json(await getDraftSlashMenuItems(c.get("user").sub, cwd));
});

narratorRoutes.get("/broken-models", requireAdmin, async (c) => {
	const includeArchived = c.req.query("includeArchived") === "true";
	const scan = await scanBrokenModelNarrators({ includeArchived });
	return c.json({ ...scan, undoAvailable: hasBrokenModelMigrationUndo() });
});

// Asked before a provider is removed or disabled: how many sessions that would strand.
narratorRoutes.get("/broken-models/provider-usage", requireAdmin, async (c) => {
	const parsed = providerUsageQuerySchema.safeParse(c.req.queries("prefix") ?? []);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json({ sessions: await countNarratorsByProvider(parsed.data) });
});

narratorRoutes.post("/broken-models/migrate", requireAdmin, async (c) => {
	const parsed = migrateBrokenModelNarratorsSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(await migrateBrokenModelNarrators(parsed.data));
});

narratorRoutes.post("/broken-models/undo", requireAdmin, async (c) => {
	return c.json(await undoLastBrokenModelMigration());
});

// Get narrator
narratorRoutes.get("/:id", async (c) => {
	const started = performance.now();
	const id = c.req.param("id");
	const narrator =
		getAuthorizedNarrator(c, id, "read") ?? (await requireNarratorAccess(c, id, "read"));
	const detailRead = { signal: c.req.raw.signal, deadlineAt: Date.now() + 30_000 };
	const [hasDraft, navigationSummary, messageCount, fastMode] = await Promise.all([
		narratorHasDraft(c.get("user").sub, id),
		getNarratorNavigationSummary(narrator, narratorPrincipalOf(c), detailRead),
		countNarratorMessageRefs(id, narrator.messageVersion, detailRead),
		resolveNarratorFastMode(id, { signal: c.req.raw.signal }),
	]);
	const runtimeModel = getNarratorRuntimeModel(id, narrator.model?.trim() || FOLLOW_DEFAULT_MODEL);
	// Policy decision only: do not predict or perform a dispatch on a read path.
	// A resolution failure just leaves the plain "follow parent" label.
	const modelInheritance =
		narrator.model === FOLLOW_PARENT_MODEL
			? await resolveSubagentModelInheritance(narrator, c.get("user").sub, 0, detailRead)
					.then((result) => result.inheritance)
					.catch(() => undefined)
			: undefined;
	const lastServed = runtimeModel
		? undefined
		: await lastServedForSummary(
				id,
				modelInheritance?.model ?? (narrator.model?.trim() || FOLLOW_DEFAULT_MODEL),
			);
	await requireNarratorGateAccess(c, id, "read");
	const elapsedMs = Math.round(performance.now() - started);
	if (elapsedMs >= 250)
		logger.warn("Slow narrator detail hydration", { narratorId: id, elapsedMs, messageCount });
	return c.json({
		...publicNarratorResponse(narrator, hasDraft),
		...fastMode,
		// Legacy clients remain compatible; Git facts are loaded by the opt-in endpoint.
		gitSummary: null,
		navigationSummary,
		messageCount,
		...(modelInheritance && { modelInheritance }),
		modelSummary: buildRuntimeModelSummary({
			selection: narrator.model?.trim() || FOLLOW_DEFAULT_MODEL,
			inheritance: modelInheritance,
			observation: runtimeModel,
			lastServed,
		}),
		...(runtimeModel && {
			runtimeModel: {
				provider: runtimeModel.provider,
				model: runtimeModel.model,
				concreteValue: runtimeModel.concreteValue,
				resolvedAt: runtimeModel.resolvedAt,
			},
		}),
	});
});

narratorRoutes.get("/:id/git/summary", async (c) => {
	const id = c.req.param("id");
	const narrator =
		getAuthorizedNarratorGate(c, id, "read") ?? (await requireNarratorGateAccess(c, id, "read"));
	const summary = await getNarratorGitSummary(
		id,
		narrator.workspaceRevision,
		narratorPrincipalOf(c),
		c.req.raw.signal,
	).catch((error: unknown) => {
		if (c.req.raw.signal.aborted) throw catalogError("GIT_REQUEST_CANCELLED");
		throw error;
	});
	await requireNarratorGateAccess(c, id, "read");
	return c.json(summary);
});

/**
 * The status bar's current task, from the task source (outline P2 PR 5): the first task in
 * progress for either task backend (with its outline address), and for an outline session how
 * many of its person-created goals wait for confirmation of being done, and how many of those the
 * caller decides. Read access to the session.
 */
narratorRoutes.get("/:id/tasks/current", async (c) => {
	const id = c.req.param("id");
	getAuthorizedNarratorGate(c, id, "read") ?? (await requireNarratorGateAccess(c, id, "read"));
	const source = await taskSourceForNarrator(id);
	// One read of the tasks; an unreadable source shows nothing rather than failing the bar.
	const view = await source.statusBar(c.get("user").sub).catch(() => null);
	const current = view?.current ?? null;
	const body: NarratorCurrentTaskResponse = {
		backend: source.backend,
		current: current
			? { text: current.text, address: current.address, protected: current.protected }
			: null,
		awaitingConfirmation: view?.awaitingConfirmation.total ?? 0,
		awaitingYourConfirmation: view?.awaitingConfirmation.mine ?? 0,
		awaitingFrom: view?.awaitingConfirmation.from ?? [],
	};
	return c.json(body);
});

narratorRoutes.get("/:id/panel-state", async (c) => {
	const id = c.req.param("id");
	const result = await getNarratorPanelState(
		id,
		c.get("user").sub,
		{
			permissionsCursor: c.req.query("permissionsCursor"),
			bufferCursor: c.req.query("bufferCursor"),
		},
		{ signal: c.req.raw.signal },
	);
	await requireNarratorGateAccess(c, id, "read");
	return c.json(result);
});

narratorRoutes.get("/:id/messages/:mid/composer-document", async (c) => {
	const id = c.req.param("id");
	const json = await readCommittedComposerDocument(id, c.req.param("mid"), c.req.raw.signal, () =>
		requireNarratorAccess(c, id, "read"),
	);
	return c.body(json, 200, { "Content-Type": "application/json; charset=UTF-8" });
});

narratorRoutes.get("/:id/buffer/:mid/composer-document", async (c) => {
	const located = await locateBufferedMessage(c.req.param("id"), c.req.param("mid"));
	if (!located) throw new NotFoundError("Buffered message", c.req.param("mid"));
	const message = located.message;
	const images = (message.images ?? []).map((image) => ({
		imageId: image.imageId,
		filename: image.filename,
		mediaType: image.mediaType,
		width: image.width,
		height: image.height,
		uploadNarratorId: image.uploadNarratorId ?? c.req.param("id"),
		size: image.size,
		sourceMimeType: image.sourceMimeType,
	}));
	const textFiles =
		message._savedFiles?.map((file, index) => ({
			index,
			filename: file.filename,
			size: file.size,
		})) ??
		(message.textFiles ?? []).map((file, index) => ({
			index,
			filename: file.name,
			size: file.size,
		}));
	return c.json({
		composerDocument: message.composerDocument,
		images,
		media: message.media ?? [],
		textFiles,
		text: message.text,
		fileReferences: (message.fileReferences ?? []).map((snapshot) => snapshot.reference),
	});
});

narratorRoutes.get("/:id/draft", async (c) => {
	const id = c.req.param("id");
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	return c.json(await getNarratorDraft(c.get("user").sub, id));
});

narratorRoutes.put("/:id/draft", async (c) => {
	const id = c.req.param("id");
	const userId = c.get("user").sub;
	const body = await c.req.json().catch(() => ({}));
	const parsed = updateNarratorDraftSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	const update = await updateNarratorDraft(
		userId,
		id,
		parsed.data.text,
		parsed.data.sourceId,
		parsed.data.fileReferences,
		parsed.data.composerDocument,
		parsed.data.baseRevision,
	);

	broadcastToUser(userId, {
		type: "draft_changed",
		narratorId: id,
		hasDraft: update.hasDraft,
		text: update.text,
		fileReferences: update.fileReferences,
		hasComposerDocument: !!update.composerDocument,
		revision: update.revision,
		updatedAt: update.updatedAt,
		updatedBy: update.updatedBy,
		sourceId: update.sourceId,
		continues: update.continues,
	});
	await syncNarratorDraftToRecentTabs(userId, id, {
		promote: !update.previousHasDraft && update.hasDraft,
	});
	return c.json({
		ok: true,
		composerDocument: update.composerDocument,
		traits: publicTraitsResponse(narrator.traits),
		hasDraft: update.hasDraft,
		text: update.text,
		fileReferences: update.fileReferences,
		hasComposerDocument: !!update.composerDocument,
		revision: update.revision,
		updatedAt: update.updatedAt,
		updatedBy: update.updatedBy,
		sourceId: update.sourceId,
		hasPrevious: update.hasPrevious,
	});
});

narratorRoutes.post("/:id/draft/restore", async (c) => {
	const id = c.req.param("id");
	const userId = c.get("user").sub;
	const body = await c.req.json().catch(() => ({}));
	const parsed = restoreNarratorDraftSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	const update = await restoreNarratorDraftPrevious(userId, id, parsed.data.sourceId);
	if (!update) throw new NotFoundError("Draft undo slot", id);
	broadcastToUser(userId, {
		type: "draft_changed",
		narratorId: id,
		hasDraft: update.hasDraft,
		text: update.text,
		fileReferences: update.fileReferences,
		hasComposerDocument: !!update.composerDocument,
		revision: update.revision,
		updatedAt: update.updatedAt,
		updatedBy: update.updatedBy,
		sourceId: update.sourceId,
		continues: update.continues,
	});
	await syncNarratorDraftToRecentTabs(userId, id, {
		promote: !update.previousHasDraft && update.hasDraft,
	});
	return c.json({
		ok: true,
		composerDocument: update.composerDocument,
		hasDraft: update.hasDraft,
		text: update.text,
		fileReferences: update.fileReferences,
		hasComposerDocument: !!update.composerDocument,
		revision: update.revision,
		updatedAt: update.updatedAt,
		updatedBy: update.updatedBy,
		sourceId: update.sourceId,
		hasPrevious: update.hasPrevious,
	});
});

// ─── Access control (sharing) ────────────────────────────────────────────────
//
// The `/:id/*` gate above already requires read for GET and write for mutations.
// The service layer additionally requires owner-or-admin, because a write grant
// means "you may work here", not "you may hand this to more people".

narratorRoutes.get("/:id/access", async (c) => {
	return c.json(await getNarratorAccess(c.req.param("id"), narratorPrincipalOf(c)));
});

narratorRoutes.patch("/:id/visibility", async (c) => {
	const parsed = narratorVisibilitySchema.safeParse(await c.req.json().catch(() => ({})));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(
		await setNarratorVisibility(c.req.param("id"), parsed.data.visibility, narratorPrincipalOf(c)),
	);
});

narratorRoutes.patch("/:id/write-audience", async (c) => {
	const parsed = narratorWriteAudienceSchema.safeParse(await c.req.json().catch(() => ({})));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(
		await setNarratorWriteAudience(
			c.req.param("id"),
			parsed.data.writeAudience,
			narratorPrincipalOf(c),
		),
	);
});

narratorRoutes.post("/:id/grants", async (c) => {
	const parsed = narratorGrantCreateSchema.safeParse(await c.req.json().catch(() => ({})));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const id = c.req.param("id");
	const principal = narratorPrincipalOf(c);
	const outcome = await grantNarratorAccess(id, parsed.data.userIds, parsed.data.access, principal);
	// Returns the resulting state alongside the per-user outcome so the panel does not
	// need a second round trip, and so a partially successful batch is visible.
	return c.json({ ...outcome, access: await getNarratorAccess(id, principal) });
});

narratorRoutes.patch("/:id/grants/:grantId", async (c) => {
	const parsed = narratorGrantUpdateSchema.safeParse(await c.req.json().catch(() => ({})));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json({
		grants: await updateNarratorGrant(
			c.req.param("id"),
			c.req.param("grantId"),
			parsed.data.access,
			narratorPrincipalOf(c),
		),
	});
});

narratorRoutes.delete("/:id/grants/:grantId", async (c) => {
	await revokeNarratorGrant(c.req.param("id"), c.req.param("grantId"), narratorPrincipalOf(c));
	return c.json({ ok: true });
});

// Owner-or-admin is enforced by the sharing service, including legacy ownerless rows.
narratorRoutes.post("/:id/transfer-owner", async (c) => {
	const parsed = narratorTransferOwnerSchema.safeParse(await c.req.json().catch(() => ({})));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(
		await transferNarratorOwner(c.req.param("id"), parsed.data.userId, narratorPrincipalOf(c)),
	);
});

/**
 * POST /:id/optimize-prompt — Optimize user's prompt text using configured model
 */
narratorRoutes.post("/:id/optimize-prompt", async (c) => {
	const narratorId = c.req.param("id");
	const userId = c.get("user").sub;

	// ACL: narrator must exist and user must have access
	const narrator = await readQueryFirst(
		db.query.narrators.findMany({ limit: 1, where: eq(narrators.id, narratorId) }),
		narratorSurfaceReadOptions({ signal: c.req.raw.signal }),
	);
	if (!narrator) throw new NotFoundError("Narrator", narratorId);
	await requireAccessToNarratorRow(c, narrator, "read");

	// Parse and validate input
	const body = await c.req.json();
	const { text, style, withContext, contextMessageCount, messageId } =
		optimizePromptSchema.parse(body);

	const locale = await getUserLanguage(userId);

	// Load context if requested
	let contextText = "";
	if (withContext) {
		const { loadRecentMessages, formatMessagesAsContext } =
			await import("../lib/prompts/prompt-optimize-context");
		const contextMessages = await loadRecentMessages(narratorId, messageId, contextMessageCount);
		contextText = formatMessagesAsContext(contextMessages);
	}

	const result = await runPromptOptimize({
		text,
		style,
		locale,
		contextText,
		narratorId,
		signal: c.req.raw.signal,
	});
	return c.json(result);
});

// Get usage stats for this narrator, optionally including direct subagents.
narratorRoutes.get("/:id/usage-stats", async (c) => {
	const narratorId = c.req.param("id");
	await narratorService.getById(narratorId, undefined, { signal: c.req.raw.signal });
	const includeSubagents = c.req.query("includeSubagents") !== "false";
	const stats = await usageHistoryService.getUsageStats({ narratorId, includeSubagents });
	return c.json(stats);
});

// Get available commands + skills for the slash menu
narratorRoutes.get("/:id/commands", async (c) => {
	const id = c.req.param("id");
	const userId = c.get("user").sub;
	const result = await getSlashMenuItems(id, userId);
	return c.json(result);
});

// Get skills available to this narrator's current project/cwd context.
narratorRoutes.get("/:id/skills", async (c) => {
	const id = c.req.param("id");
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	const refresh = c.req.query("refresh") === "true";
	const context = await skillService.resolveSkillContextForNarrator(id);
	const result = await skillService.loadSkillSummariesForContext(context, {
		forceRefresh: refresh,
	});
	return c.json({
		skills: result.skills.filter((skill) => !skill.disabled),
		roots: result.roots,
		scopeKey: result.scopeKey,
	});
});

function customTraitsResponse(traits: unknown) {
	return buildCustomTraitsResponse(traits);
}

async function updateNarratorTraits(
	id: string,
	signal: AbortSignal,
	update: (traits: string[]) => string[],
) {
	const traits = await narratorTraitsLock.acquire(id, async () => {
		const narrator = await narratorService.getById(id, undefined, { signal });
		const nextTraits = update(parseTraits(narrator.traits));
		db.transaction((tx) => {
			const current = tx
				.select({ traits: narrators.traits })
				.from(narrators)
				.where(eq(narrators.id, id))
				.get();
			assertNarratorSurfaceObservation({ traits: narrator.traits }, current, ["traits"]);
			tx.update(narrators)
				.set({ traits: nextTraits, updatedAt: new Date().toISOString() })
				.where(eq(narrators.id, id))
				.run();
		});
		return nextTraits;
	});
	// The in-memory session state must reflect the *resolved* traits, otherwise an
	// edit here would appear to relax a restriction that the project/user layer
	// enforces. The narrator's own row keeps only what was written above.
	const narratorRow = await narratorService.getById(id, undefined, { signal });
	const { resolveEffectiveTraits, resolveNarratorProjectId } =
		await import("../services/trait-layer-service");
	const effective = await resolveEffectiveTraits({
		narratorTraits: traits,
		projectId: await resolveNarratorProjectId(narratorRow),
		actingUserId: null,
		policySourceId: policySourceIdOf(narratorRow),
	});
	updateActiveDisabledTools(id, getDisabledToolSet(effective.traits));
	const blocked = getBlockedSkills(effective.traits);
	updateActiveBlockedSkills(id, { all: blocked.all, names: blocked.names });
	broadcastToNarrator(id, {
		type: "custom_traits_changed",
		narratorId: id,
		traits: publicTraitsResponse(traits),
		customTraits: customTraitsResponse(traits),
	});
	return traits;
}

narratorRoutes.get("/:id/agent-capabilities", async (c) => {
	const { getAgentCapabilities } = await import("../services/agent-capabilities");
	return c.json(await getAgentCapabilities(c.req.param("id"), c.get("user").sub));
});

narratorRoutes.patch("/:id/agent-capabilities", bodyLimit({ maxSize: 4096 }), async (c) => {
	const parsed = agentCapabilityPatchSchema.safeParse(await c.req.json().catch(() => null));
	if (!parsed.success) throw new ValidationError(parsed.error.issues[0].message);
	const patch = parsed.data;
	const { updateAgentCapabilities } = await import("../services/agent-capabilities");
	return c.json(await updateAgentCapabilities(c.req.param("id"), c.get("user").sub, patch));
});

narratorRoutes.get("/:id/custom-traits", async (c) => {
	const id = c.req.param("id");
	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	return c.json(customTraitsResponse(narrator.traits));
});

narratorRoutes.put("/:id/custom-traits/subagent-model-restriction", async (c) => {
	const id = c.req.param("id");
	const body = await c.req.json().catch(() => ({}));
	validateSubagentModelRestrictionInput(body);
	const restriction = normalizeSubagentModelRestriction(body);
	const traits = await updateNarratorTraits(id, c.req.raw.signal, (currentTraits) =>
		Object.keys(restriction.pools).length === 0
			? removeEncodedTrait(currentTraits, SUBAGENT_MODEL_RESTRICTION_TRAIT_PREFIX)
			: upsertEncodedTrait(currentTraits, SUBAGENT_MODEL_RESTRICTION_TRAIT_PREFIX, restriction),
	);
	return c.json({
		ok: true,
		traits: publicTraitsResponse(traits),
		customTraits: customTraitsResponse(traits),
	});
});

// === Narrator avatar ===
//
// A custom bitmap overrides the procedural identicon (which is derived from the
// narrator id and needs no storage). Reuses the user-avatar pipeline: the narrator
// id is the directory key, one file per narrator, replaced on each upload.

narratorRoutes.patch("/:id/avatar", async (c) => {
	const id = c.req.param("id");
	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	if (!narrator) throw new NotFoundError("Narrator", id);

	const formData = await c.req.formData();
	const file = formData.get("file");
	if (!file || !(file instanceof File)) {
		throw new ValidationError("No file provided");
	}

	const { imageId } = await saveAvatarImage(id, file);
	await db
		.update(narrators)
		.set({ avatarImageId: imageId, updatedAt: new Date().toISOString() })
		.where(eq(narrators.id, id));

	return c.json({ ok: true, avatarImageId: imageId });
});

narratorRoutes.delete("/:id/avatar", async (c) => {
	const id = c.req.param("id");
	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	if (!narrator) throw new NotFoundError("Narrator", id);

	deleteAvatarImage(id);
	await db
		.update(narrators)
		.set({ avatarImageId: null, updatedAt: new Date().toISOString() })
		.where(eq(narrators.id, id));
	return c.json({ ok: true });
});

narratorRoutes.delete("/:id/custom-traits/subagent-model-restriction", async (c) => {
	const id = c.req.param("id");
	const traits = await updateNarratorTraits(id, c.req.raw.signal, (currentTraits) =>
		removeEncodedTrait(currentTraits, SUBAGENT_MODEL_RESTRICTION_TRAIT_PREFIX),
	);
	return c.json({
		ok: true,
		traits: publicTraitsResponse(traits),
		customTraits: customTraitsResponse(traits),
	});
});

narratorRoutes.put("/:id/custom-traits/disabled-tools", async (c) => {
	const id = c.req.param("id");
	const body = await c.req.json().catch(() => ({}));
	const disabledTools = normalizeDisabledTools(body);
	const traits = await updateNarratorTraits(id, c.req.raw.signal, (currentTraits) =>
		upsertEncodedTrait(currentTraits, DISABLED_TOOLS_TRAIT_PREFIX, disabledTools),
	);
	return c.json({
		ok: true,
		traits: publicTraitsResponse(traits),
		customTraits: customTraitsResponse(traits),
	});
});

narratorRoutes.delete("/:id/custom-traits/disabled-tools", async (c) => {
	const id = c.req.param("id");
	const traits = await updateNarratorTraits(id, c.req.raw.signal, (currentTraits) =>
		removeEncodedTrait(currentTraits, DISABLED_TOOLS_TRAIT_PREFIX),
	);
	return c.json({
		ok: true,
		traits: publicTraitsResponse(traits),
		customTraits: customTraitsResponse(traits),
	});
});

narratorRoutes.put("/:id/custom-traits/blocked-skills", async (c) => {
	const id = c.req.param("id");
	const body = await c.req.json().catch(() => ({}));
	const blockedSkills = normalizeBlockedSkills(body);
	const traits = await updateNarratorTraits(id, c.req.raw.signal, (currentTraits) =>
		!blockedSkills.all && blockedSkills.names.length === 0
			? removeEncodedTrait(currentTraits, BLOCKED_SKILLS_TRAIT_PREFIX)
			: upsertEncodedTrait(currentTraits, BLOCKED_SKILLS_TRAIT_PREFIX, blockedSkills),
	);
	return c.json({
		ok: true,
		traits: publicTraitsResponse(traits),
		customTraits: customTraitsResponse(traits),
	});
});

narratorRoutes.delete("/:id/custom-traits/blocked-skills", async (c) => {
	const id = c.req.param("id");
	const traits = await updateNarratorTraits(id, c.req.raw.signal, (currentTraits) =>
		removeEncodedTrait(currentTraits, BLOCKED_SKILLS_TRAIT_PREFIX),
	);
	return c.json({
		ok: true,
		traits: publicTraitsResponse(traits),
		customTraits: customTraitsResponse(traits),
	});
});

// Send message — fire-and-forget; all streaming events delivered via WebSocket
narratorRoutes.post("/:id/messages", async (c) => {
	const id = c.req.param("id");
	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal }); // throws NotFoundError if missing
	// A canvas link selects a destination, never an authorization grant. Strip all
	// navigation data and recheck the locator in the eventual mailbox transaction.
	const userId = c.get("user").sub;
	const canvasLink = c.req.header("X-NarraFork-Canvas");
	let canvasAdmission: CanvasMessageAdmission | undefined;
	if (canvasLink !== undefined) {
		const link = parseCanvasHref(canvasLink);
		if (!link || link.targetNarratorId !== id)
			throw new ValidationError("Invalid canvas destination");
		if (c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
			throw new ValidationError("Canvas actions require a JSON text message");
		canvasAdmission = { canvas: canvasLocator(link), signal: c.req.raw.signal };
		await assertCanvasAccess({ narratorId: id, userId, ...canvasAdmission }, "message");
	}

	const {
		message,
		images,
		media,
		textFiles,
		priority: requestedPriority,
		interrupt: requestedInterrupt,
		queueMode,
		fileReferences,
		composerDocument: requestedComposerDocument,
		clientSubmissionId,
		submissionFingerprint: fingerprint,
		submissionAttachments,
		replayedSubmission,
	} = await parseMessageRequest(c, id, (submissionId) =>
		readUserSubmission(id, userId, submissionId),
	);
	if (replayedSubmission) return c.json({ buffered: true, ...replayedSubmission }, 202);
	const submission =
		clientSubmissionId && fingerprint
			? {
					clientSubmissionId,
					// Bind replays to this action, not just the text. The locator is only
					// a dedupe coordinate; attribution comes from the admission transaction.
					fingerprint: canvasAdmission
						? submissionFingerprint({ fingerprint, canvas: canvasAdmission.canvas })
						: fingerprint,
					attachments: submissionAttachments,
				}
			: undefined;
	// Explicit mode wins over legacy booleans; omission retains existing callers.
	const interrupt = queueMode ? queueMode === "interrupt" : requestedInterrupt;
	const priority = queueMode ? queueMode !== "turn" : requestedPriority || interrupt;
	// Only a successfully persisted message/queue owns these uploads. In particular,
	// a rejected reference must not strand images saved by multipart parsing.
	let uploadsAccepted = false;
	try {
		if (canvasAdmission) {
			if (message.trimStart().startsWith("/"))
				throw new ValidationError("Canvas actions send messages, not slash commands");
			if (
				message.length > REQUEST_FIELD_LIMITS.text ||
				requestedPriority ||
				requestedInterrupt ||
				priority ||
				fileReferences?.length ||
				requestedComposerDocument
			)
				throw new ValidationError(
					`Canvas actions only send plain text up to ${REQUEST_FIELD_LIMITS.text} characters`,
				);
		}
		// Reconcile before command expansion, file snapshots, interruption or peer checks.
		if (submission) {
			const previous = await readUserSubmission(id, userId, submission.clientSubmissionId);
			if (previous) {
				assertUserSubmissionReplay(previous, submission);
				return c.json({ buffered: true, id: previous.id, bufferedAt: previous.bufferedAt }, 202);
			}
		}
		// Only a new interaction revives an archived session; a receipt replay does not.
		if (!canvasAdmission && narrator.status === "archived") await unarchiveAsCaller(c, id);
		const mixedDocument = requestedComposerDocument?.paragraphs.some((paragraph) =>
			paragraph.children.some((node) => node.type !== "text" && node.type !== "break"),
		);
		const queuedNewCommand = mixedDocument ? null : parseNewCommand(message);
		if (queuedNewCommand && fileReferences?.length) {
			throw new ValidationError(
				"File references are not supported by /new; send them in the new session",
			);
		}

		// Whether an idle-but-compacting narrator should QUEUE this message instead of
		// starting a turn right now. Evaluated up-front because two independent paths need
		// the same answer: the `/goal` fast path (which would otherwise mutate tasks.json
		// and start a Spec turn against the history being replaced) and the ordinary send
		// path. `priority` is the user's explicit cut-in and opts out. Every session —
		// delegated or not — has the same mailbox and post-compact drain.
		const compactionQueueEligible = !priority && getQueueDuringCompaction();
		const queueBehindCompaction = compactionQueueEligible && isCompactInProgress(id);

		// Resolve slash commands
		let finalMessage = message;
		let commandText: string | null = queuedNewCommand?.rawCommand ?? null;
		// Set when a busy `/goal` falls through to the buffer path, so the buffered
		// response can prompt the UI to show a "queued protected task" toast.
		let specGoalQueued = false;
		let specGoalBackend: TaskBackend = "spec";
		let specGoalObjective = "";
		const cmdResult =
			canvasAdmission || queuedNewCommand || mixedDocument
				? ({ resolved: false } as Awaited<ReturnType<typeof resolveCommand>>)
				: await resolveCommand(message, id, userId);
		if (
			fileReferences?.length &&
			cmdResult.resolved &&
			!("expandedPrompt" in cmdResult) &&
			!("loadSkill" in cmdResult)
		) {
			throw new ValidationError("File references require a model message, not a control command");
		}
		// Save the current recording immediately, even while the narrator is working.
		// It is a local inspection control: never queue, interrupt or invoke the model.
		if (cmdResult.resolved && "saveDump" in cmdResult) {
			return c.json(await saveRequestRecording(id), 200);
		}
		// Interrupting controls use the same durable admission as ordinary input: never
		// abort an owner until the replacement is safely queued. Non-interrupt controls
		// deliberately retain their existing live-session behavior.
		if (
			interrupt &&
			cmdResult.resolved &&
			!("expandedPrompt" in cmdResult) &&
			!("loadSkill" in cmdResult) &&
			!("specGoal" in cmdResult)
		) {
			const locale = await getUserLanguage(userId);
			const replyInUserLanguage = await getUserReplyInLanguage(userId);
			const result = await acceptUserMessage(id, message, {
				humanReplyContext: { locale, replyInUserLanguage },
				userId,
				commandText: message,
				locale: await getUserLanguage(userId),
				interrupt: true,
				queueMode,
				executionIntent: { controlCommand: true },
				submission,
			});
			// Controls do not consume attachments; retain the direct path's cleanup.
			return c.json(result, result.buffered ? 202 : 201);
		}
		if (cmdResult.resolved && ("loadTool" in cmdResult || "loadToolNotFound" in cmdResult)) {
			const locale = await getUserLanguage(userId);
			const result = await handleLoadToolCommand(
				id,
				cmdResult as LoadToolResult | LoadToolNotFound,
				locale,
				userId,
			);
			return c.json(result, 200);
		}
		if (cmdResult.resolved && ("unloadTool" in cmdResult || "unloadToolNotFound" in cmdResult)) {
			const locale = await getUserLanguage(userId);
			const result = await handleUnloadToolCommand(
				id,
				cmdResult as UnloadToolResult | UnloadToolNotFound,
				locale,
				userId,
			);
			return c.json(result, 200);
		}
		if (cmdResult.resolved && "blockSkill" in cmdResult) {
			const locale = await getUserLanguage(userId);
			const result = await handleBlockSkillCommand(id, cmdResult as BlockSkillResult, locale);
			return c.json(result, 200);
		}
		if (cmdResult.resolved && "blockAllSkills" in cmdResult) {
			const locale = await getUserLanguage(userId);
			const result = await handleBlockAllSkillsCommand(
				id,
				cmdResult as BlockAllSkillsResult,
				locale,
			);
			return c.json(result, 200);
		}
		if (cmdResult.resolved && "unblockSkill" in cmdResult) {
			const locale = await getUserLanguage(userId);
			const result = await handleUnblockSkillCommand(id, cmdResult as UnblockSkillResult, locale);
			return c.json(result, 200);
		}
		if (cmdResult.resolved && "unblockAllSkills" in cmdResult) {
			const locale = await getUserLanguage(userId);
			const result = await handleUnblockAllSkillsCommand(
				id,
				cmdResult as UnblockAllSkillsResult,
				locale,
			);
			return c.json(result, 200);
		}
		if (cmdResult.resolved && "loadSkill" in cmdResult) {
			const skillResult = await handleLoadSkillCommand(id, cmdResult as LoadSkillResult);
			if (!skillResult.found) {
				if (fileReferences?.length) {
					throw new ValidationError("Skill was not found; file references were not sent");
				}
				return c.json({ skillName: skillResult.skillName, loaded: false }, 200);
			}
			// Inject skill content into the message, preserving user input after the skill name
			const userInput = (cmdResult as LoadSkillResult).skillInput;
			finalMessage = `<command-name>${skillResult.skillName}</command-name>\n${skillResult.content}${userInput ? `\n\n${userInput}` : ""}`;
			commandText = cmdResult.rawCommand;
		}
		// Only the built-in /bash command should short-circuit here. Custom slash commands
		// with runBashFirst also carry bashCommand, but they must continue below so the
		// expanded prompt is sent after the pre-prompt Bash command completes.
		if (cmdResult.resolved && "bashCommand" in cmdResult && !("expandedPrompt" in cmdResult)) {
			const bashResult = await handleBashCommand(
				id,
				(cmdResult as BashCommandResult).bashCommand,
				cmdResult.rawCommand,
				userId,
			);
			return c.json(bashResult, 201);
		}
		// Handle /goal <objective> — add its task where the session keeps its tasks (a protected
		// todo in spec://tasks.json, or a person-created, locked task in the outline: P2 PR 5) and
		// immediately start its first execution turn. When the narrator is busy, queue the command
		// and add/start it once the buffer consumer reaches it; this avoids changing the tasks in
		// the middle of the current turn.
		if (cmdResult.resolved && "specGoal" in cmdResult) {
			const { objective, rawCommand } = cmdResult as SpecGoalCommandResult;
			// An outline subagent has no tasks of its own to add the goal to. Refused before
			// anything is persisted, so nothing lands where the session cannot see.
			if (await isRefusedOutlineGoal(id, rawCommand)) {
				throw catalogError("GOAL_IN_OUTLINE_SESSION");
			}
			const goalBackend = await resolveTaskBackend(id);
			// A compacting narrator counts as busy here for the same reason a running one
			// does: appending the protected task now and starting its Spec turn would run
			// that turn against the history the compact is replacing.
			const goalNarratorBusy =
				narrator.status === "working" ||
				narrator.status === "waiting" ||
				isLoopRunning(id) ||
				queueBehindCompaction;
			if (!goalNarratorBusy) {
				const locale = await getUserLanguage(userId);
				const replyInUserLanguage = await getUserReplyInLanguage(userId);
				const {
					enqueueBufferedMessage,
					projectMailboxUserMessage,
					readBufferedMessageDeliveryReceipt,
				} = await import("../services/narrator-buffer");
				const { isNarratorRuntimeBusy, withNarratorStartAdmission } =
					await import("../services/narrator-session-state");
				const { getExecutionOwner } = await import("../services/agent-runtime/ownership");
				const { claimInboxHead, withInboxOwner, wakeInboxIfEligible } =
					await import("../services/agent-runtime/inbox");
				const result = await withNarratorStartAdmission(id, async () => {
					// Recheck under admission: an idle HTTP snapshot does not own execution.
					if (getExecutionOwner(id) || isNarratorRuntimeBusy(id) || isCompactInProgress(id))
						return null;
					const accepted = await enqueueBufferedMessage(
						id,
						rawCommand,
						undefined,
						rawCommand,
						userId,
						undefined,
						undefined,
						"back",
						undefined,
						undefined,
						"fifo",
						undefined,
						"turn",
						undefined,
						undefined,
						{ locale, replyInUserLanguage },
						submission,
					);
					if (accepted.duplicate) return { accepted, outcome: null };
					if (!accepted.ok) throw new ValidationError("Message queue is full");
					try {
						return await withInboxOwner(id, async () => {
							const claimed = await claimInboxHead(
								id,
								(row) => row.id === accepted.id && row.kind === "user_input",
							);
							if (!claimed) return { accepted, outcome: null };
							const outcome = await executeQueuedGoalCommand(
								id,
								projectMailboxUserMessage(claimed),
								objective,
							);
							return { accepted, outcome };
						});
					} catch (error) {
						// Acceptance already committed. Owner cleanup releases an uncommitted
						// claim; never make the client retry and duplicate that durable input.
						logger.warn("Accepted goal dispatch failed", {
							narratorId: id,
							messageId: accepted.id,
							error: String(error),
						});
						const receipt = await readBufferedMessageDeliveryReceipt(id, accepted.id).catch(
							() => undefined,
						);
						if (
							receipt &&
							(receipt.state === "queued" ||
								receipt.state === "failed" ||
								receipt.state === "claimed")
						)
							return { accepted, outcome: null };
						// After materialization the user message/policy is committed, but a later
						// task write can fail. Acknowledge it without claiming it is still queued.
						return {
							accepted,
							outcome: null,
							dispatchFailure: {
								messageId: receipt?.recipientMessageId,
								error: String(error),
							},
						};
					}
				});
				if (result?.outcome) {
					if (result.outcome.refused) throw catalogError("GOAL_IN_OUTLINE_SESSION");
					const { started } = await startSpecContinuationIfPossible(
						id,
						locale,
						replyInUserLanguage,
						userId,
						{ personalInputUserId: userId },
					).catch((error) => {
						logger.warn("Accepted goal continuation deferred", {
							narratorId: id,
							error: String(error),
						});
						return { started: false };
					});
					const outcome = result.outcome;
					return c.json(
						{
							specGoal: true,
							added: outcome.added,
							objective,
							started,
							...(outcome.outline
								? {
										taskBackend: "outline" as const,
										address: outcome.outline.address,
										locked: outcome.outline.locked,
									}
								: goalBackend === "steps"
									? { taskBackend: "steps" as const }
									: {}),
						},
						200,
					);
				}
				if (result && "dispatchFailure" in result && result.dispatchFailure) {
					try {
						broadcastToNarrator(id, {
							type: "narrator_error",
							narratorId: id,
							error:
								locale === "zh-CN"
									? `/goal 输入已接收，但目标处理失败。请检查任务列表后再决定是否重试。${result.dispatchFailure.error}`
									: `The /goal input was accepted, but goal processing failed. Check the task list before retrying. ${result.dispatchFailure.error}`,
						});
					} catch (error) {
						logger.warn("Accepted goal error notification deferred", {
							narratorId: id,
							error: String(error),
						});
					}
					return c.json(
						{
							accepted: true,
							buffered: false,
							objective,
							started: false,
							messageId: result.dispatchFailure.messageId,
							goalError: result.dispatchFailure.error,
						},
						202,
					);
				}
				if (result) {
					// An earlier inbox row owns the next turn; do not consume this goal twice.
					try {
						broadcastToNarrator(id, {
							type: "buffer_set",
							narratorId: id,
							messages: toBufferSummary(await getBufferedMessagesAsync(id)),
						});
					} catch (error) {
						logger.warn("Accepted goal buffer notification deferred", {
							narratorId: id,
							error: String(error),
						});
					}
					void wakeInboxIfEligible(id, locale).catch((error) =>
						logger.warn("Queued goal wake deferred", { narratorId: id, error: String(error) }),
					);
					return c.json(
						{
							buffered: true,
							id: result.accepted.id,
							bufferedAt: result.accepted.bufferedAt,
							specGoalQueued: true,
							objective,
							...(goalBackend === "spec" ? {} : { taskBackend: goalBackend }),
						},
						202,
					);
				}
			}
			// Busy: fall through to the shared buffer path. Carry the raw command so the
			// buffer consumer recognizes it as a /goal, appends the task, and starts its
			// Spec turn then. The flag lets the UI show a "queued" toast.
			finalMessage = rawCommand;
			commandText = rawCommand;
			specGoalQueued = true;
			specGoalObjective = objective;
			specGoalBackend = goalBackend;
		}
		let prePromptBashCommand: string | undefined;
		if (cmdResult.resolved && "expandedPrompt" in cmdResult) {
			finalMessage = cmdResult.expandedPrompt;
			commandText = cmdResult.rawCommand;
			prePromptBashCommand = cmdResult.bashCommand;
		}

		// Freeze once before deciding between direct delivery and either queue. The
		// service owns the read/time budget and reauthorizes the actual HTTP user.
		const snapshots = fileReferences?.length
			? await captureFileReferences(id, userId, fileReferences, c.req.raw.signal)
			: undefined;
		const composerDocument = bindComposerDocumentReferences(
			requestedComposerDocument,
			snapshots?.map((snapshot) => snapshot.reference),
		);

		// Extract model override from resolved command (if any)
		const command = cmdResult.resolved && "command" in cmdResult ? cmdResult.command : undefined;
		const modelOverride = command?.modelOverride;
		// Refuse before admission: the message is not saved, so the client keeps the draft.
		if (command && modelOverride?.model && !parseRuntimeModelSelection(modelOverride.model))
			throw catalogError("COMMAND_MODEL_UNAVAILABLE", { command: command.name });

		// Busy = DB status says running OR a loop is actually running in memory. The
		// in-memory check is authoritative: it catches the case where the DB status
		// went stale to idle while the loop was still draining, which would otherwise
		// let this message start a second concurrent loop instead of being buffered.
		const narratorBusy =
			narrator.status === "working" ||
			narrator.status === "waiting" ||
			isLoopRunning(id) ||
			queueBehindCompaction;

		if (queuedNewCommand && !narratorBusy) {
			const currentCwd = narrator.cwd ?? undefined;
			const newModel =
				narrator.model === FOLLOW_PARENT_MODEL
					? (
							await resolveSubagentModelForRun(narrator, userId, undefined, {
								signal: c.req.raw.signal,
							})
						).model
					: (narrator.model ?? undefined);
			const newNarrator = await narratorService.create({
				model: newModel,
				systemPrompt: narrator.systemPrompt ?? undefined,
				permissionMode: narrator.permissionMode ?? undefined,
				reasoningEffort: narrator.reasoningEffort ?? undefined,
				fastModeOverride: narrator.fastModeOverride,
				relaxedPlan: narrator.relaxedPlan ?? undefined,
				planReflectionAutoApproveOverride: normalizeBooleanOverride(
					narrator.planReflectionAutoApproveOverride,
				),
				dangerReflectionOverride: normalizeDangerReflectionOverride(
					narrator.dangerReflectionOverride,
				),
				questionReflectionOverride: normalizeBooleanOverride(narrator.questionReflectionOverride),
				compactUsePrimaryModelOverride: normalizeBooleanOverride(
					narrator.compactUsePrimaryModelOverride,
				),
				codeModeOverride: normalizeBooleanOverride(narrator.codeModeOverride),
				autoContinuationOverride: normalizeAutoContinuationOverride(
					narrator.autoContinuationOverride,
				),
				cwd: currentCwd,
				// `/new` spawns a session for the person who typed it, not for the source
				// narrator's owner — they may differ when working in a shared session.
				ownerUserId: userId,
			});
			const locale = await getUserLanguage(userId);
			const replyInUserLanguage = await getUserReplyInLanguage(userId);
			if (queuedNewCommand.initialMessage || media.length > 0) {
				await sendMessage(
					newNarrator.id,
					queuedNewCommand.initialMessage ?? "",
					images,
					locale,
					replyInUserLanguage,
					undefined,
					userId,
					textFiles,
					undefined,
					undefined,
					undefined,
					undefined,
					media,
				);
				uploadsAccepted = true;
			}
			return c.json({ newNarrator: publicNarratorResponse(newNarrator) }, 201);
		}

		const { locale, replyInUserLanguage } = await readMessageLanguagePreferences(
			userId,
			c.req.raw.signal,
		);

		// Every session takes the same admission: a running one (including a run the
		// user holds) queues the input for its next safe boundary, an idle one starts.
		// Model overrides belong to the accepted input, not to the running turn.
		const user = await readQueryFirst(
			db.query.users.findMany({
				limit: 1,
				where: eq(users.id, userId),
				columns: { id: true, username: true, avatarColor: true, avatarImageId: true },
			}),
			narratorSurfaceReadOptions({ signal: c.req.raw.signal }),
		);
		const creator: BufferCreator | null = user
			? {
					id: user.id,
					username: user.username,
					avatarColor: user.avatarColor,
					avatarImageId: user.avatarImageId,
				}
			: null;
		// The service atomically enqueues and claims this message, or leaves it queued
		// behind an existing owner/backlog. HTTP status observations never decide admission.
		const result = await acceptUserMessage(id, finalMessage, {
			canvasAdmission,
			submission,
			humanReplyContext: { locale, replyInUserLanguage },
			images,
			media,
			locale,
			replyInUserLanguage,
			commandText,
			userId,
			creator,
			textFiles,
			preBashCommand: prePromptBashCommand,
			fileReferences: snapshots,
			composerDocument: finalMessage === message ? composerDocument : undefined,
			priority,
			interrupt,
			queueMode,
			queueOnly: queueBehindCompaction,
			executionIntent: canvasAdmission
				? { literal: true }
				: modelOverride?.model
					? { modelOverride }
					: undefined,
		});
		uploadsAccepted = !result.buffered || !result.duplicate;

		if (result.buffered) {
			return c.json(
				{
					buffered: true,
					bufferedAt: result.bufferedAt,
					id: result.id,
					...(specGoalQueued
						? {
								specGoalQueued: true,
								objective: specGoalObjective,
								...(specGoalBackend === "spec" ? {} : { taskBackend: specGoalBackend }),
							}
						: {}),
				},
				202,
			);
		}
		return c.json(fileReferenceMessageForDisplay(result.userMsg), 201);
	} finally {
		if (!uploadsAccepted) {
			for (const item of media) {
				try {
					deleteUploadedMedia(id, item.mediaId);
				} catch (error) {
					logger.warn("Failed to clean rejected media upload", {
						mediaId: item.mediaId,
						error: String(error),
					});
				}
			}
			for (const image of images) {
				try {
					deleteUploadedImage(id, image.imageId);
				} catch (error) {
					logger.warn("Failed to clean rejected message upload", {
						narratorId: id,
						imageId: image.imageId,
						error: String(error),
					});
				}
			}
			// Staged uploads are only consumed once an attachment reaches its
			// durable location. A rejected message never got that far, so anything
			// still staged would sit there until the TTL sweep — which for a
			// gigabyte attachment is a long time to hold disk for a failed send.
			for (const file of textFiles) {
				try {
					releaseStagedAttachment(file);
				} catch (error) {
					logger.warn("Failed to clean rejected staged attachment", {
						narratorId: id,
						error: String(error),
					});
				}
			}
		}
	}
});

// Retry last user message — re-run agent loop without creating a new message
narratorRoutes.post("/:id/retry", async (c) => {
	const id = c.req.param("id");
	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });

	if (narrator.status === "archived") {
		await unarchiveAsCaller(c, id);
	}

	const userId = c.get("user").sub;
	const locale = await getUserLanguage(userId);
	const replyInUserLanguage = await getUserReplyInLanguage(userId);

	const result = await retryLastMessage(id, locale, replyInUserLanguage, userId, {
		locale,
		replyInUserLanguage,
	});
	return c.json(result);
});

// Continue the agent loop — resume from trailing tool_use without a new user message
narratorRoutes.post("/:id/continue", async (c) => {
	const id = c.req.param("id");
	const recoveryMessageId = c.req.query("recoveryMessageId");
	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });

	// Reconcile FIRST, then judge. This repairs a status that disagrees with the
	// runtime in either direction: a stale idle status is promoted back to working (so
	// the user regains the interrupt button), and a working/waiting status with no
	// runtime owner is dropped to idle (so this request is admitted instead of being
	// rejected forever by a row that outlived its writer).
	if (await reconcileRunningStatus(id)) {
		narrator.status = (
			await narratorService.getById(id, undefined, { signal: c.req.raw.signal })
		).status;
	}
	// Busy = DB status running OR a loop actually running in memory (authoritative,
	// catches a stale-idle DB status that would otherwise start a second loop).
	if (narrator.status === "working" || narrator.status === "waiting" || isLoopRunning(id)) {
		throw new ValidationError("Cannot continue while narrator is already running");
	}

	if (narrator.status === "archived") {
		await unarchiveAsCaller(c, id);
	}

	const userId = c.get("user").sub;
	const locale = await getUserLanguage(userId);
	const dismissRecoveryMessage = async () => {
		if (!recoveryMessageId) return;
		await narratorService.dismissCwdRecoveryMessage(id, recoveryMessageId);
		broadcastToNarrator(id, {
			type: "messages_deleted",
			narratorId: id,
			deletedMessageIds: [recoveryMessageId],
		});
	};
	const replyInUserLanguage = await getUserReplyInLanguage(userId);
	const humanReplyContext = { locale, replyInUserLanguage };

	const { manuallyResumeRestartRecovery } = await import("../services/restart-recovery-service");
	if (await manuallyResumeRestartRecovery(id, humanReplyContext)) {
		await dismissRecoveryMessage();
		return c.json({
			ok: true,
			recovering: true,
			deletedMessageIds: recoveryMessageId ? [recoveryMessageId] : [],
		});
	}

	const result = await continueNarrator(
		id,
		locale,
		replyInUserLanguage,
		userId,
		undefined,
		humanReplyContext,
	);
	await dismissRecoveryMessage();
	return c.json({
		...result,
		deletedMessageIds: recoveryMessageId ? [recoveryMessageId] : [],
	});
});

// Allow and re-execute a denied tool call from the latest assistant turn.
// After an interrupt the in-memory pending-permission entry is gone, so this
// path resets the tool call row, executes it with a pre-granted permission,
// writes the fresh result back, and auto-continues the loop.
narratorRoutes.post("/:id/tool-calls/:toolUseId/allow-retry", (c) =>
	allowRetryResponse(c, c.req.param("id"), c.req.param("toolUseId")),
);

/** Re-execute a denied tool call. */
async function allowRetryResponse(c: Context, id: string, toolUseId: string) {
	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });

	// Reconcile FIRST, then judge: repair a stale idle status (so the user regains the
	// interrupt button) or a running status with no runtime owner (so a denied tool can
	// still be retried after the turn that owned it died).
	if (await reconcileRunningStatus(id)) {
		narrator.status = (
			await narratorService.getById(id, undefined, { signal: c.req.raw.signal })
		).status;
	}
	if (narrator.status === "working" || narrator.status === "waiting" || isLoopRunning(id)) {
		throw new ValidationError("Cannot re-execute a tool call while narrator is already running");
	}

	if (narrator.status === "archived") {
		await unarchiveAsCaller(c, id);
	}

	const userId = c.get("user").sub;
	const locale = await getUserLanguage(userId);
	const replyInUserLanguage = await getUserReplyInLanguage(userId);

	const result = await reExecuteDeniedToolCall(id, toolUseId, locale, replyInUserLanguage, userId);
	if (!result.ok) {
		const statusCode = result.reason === "not_found" ? 404 : 400;
		return c.json({ error: "Cannot re-execute tool call", reason: result.reason }, statusCode);
	}
	return c.json({ ok: true });
}

/** Read snapshots only from the message being edited, never from a different session. */
async function resolveEditedFileReferences(
	narratorId: string,
	messageId: string,
	requested: FileReference[] | undefined,
	userId: string,
	signal: AbortSignal,
): Promise<FileReferenceSnapshot[] | undefined> {
	if (requested === undefined) return undefined;
	const ref = await readQueryFirst(
		db.query.narratorMessageRefs.findMany({
			limit: 1,
			where: and(
				eq(narratorMessageRefs.narratorId, narratorId),
				eq(narratorMessageRefs.messageId, messageId),
			),
			columns: { messageId: true },
		}),
		narratorSurfaceReadOptions({ signal }),
	);
	if (!ref) throw new NotFoundError("Message", messageId);
	const message = fillBody(
		await db.query.narratorMessages.findFirst({
			where: eq(narratorMessages.id, ref.messageId),
			...bodyColumns({ id: true, role: true, contentJson: true }),
		}),
	);
	if (!message) throw new NotFoundError("Message", messageId);
	if (message.role !== "user") throw new ValidationError("Can only edit user messages");
	return replaceFileReferenceSnapshots(
		getFileReferenceSnapshots(message.contentJson),
		requested,
		(references) => captureFileReferences(narratorId, userId, references, signal),
	);
}

// Edit a user message and regenerate the response.
// Supports JSON (text-only / keep-image-subset) and multipart/form-data (when the
// user adds new images during editing).
narratorRoutes.post("/:id/edit-and-regenerate/:messageId", (c) =>
	editAndRegenerateResponse(c, c.req.param("id"), c.req.param("messageId")),
);

async function editAndRegenerateResponse(c: Context, id: string, messageId: string) {
	let content: string;
	let fileReferences: FileReference[] | undefined;
	let composerDocument: ComposerDocument | undefined;
	// Whether the truncated messages' file changes are rolled back, and how wide.
	// Undefined => honor the legacy `rollback` field, then the execution device default.
	let skipRevert: boolean | undefined;
	let legacyRollback: boolean | undefined;
	let revertPlan:
		import("../services/narrator-scoped-revert").ConfirmedScopedRevertPlan | undefined;
	let scope: RevertScope | undefined;
	// undefined => keep all existing images (legacy); array => keep only these ids.
	let keepImageIds: string[] | undefined;
	let keepMediaIds: string[] | undefined;
	// undefined => keep all existing text files (legacy); array => keep only these paths.
	let keepTextFilePaths: string[] | undefined;
	// Editing uploads are only parsed/validated here. The service owns every file write.
	const newImages: File[] = [];
	const newMedia: File[] = [];
	const newTextFiles: File[] = [];

	const parseJsonStringArray = (raw: FormDataEntryValue | null, field: string): string[] => {
		if (typeof raw !== "string") return [];
		try {
			const parsed = JSON.parse(raw);
			if (Array.isArray(parsed)) {
				return parsed.filter((v): v is string => typeof v === "string");
			}
		} catch {
			throw new ValidationError(`${field} must be a JSON array of strings`);
		}
		return [];
	};

	const contentType = c.req.header("content-type") ?? "";
	if (contentType.split(";")[0]?.trim().toLowerCase() === "multipart/form-data") {
		const formData = await c.req.formData();
		fileReferences = parseFileReferenceInput(formData.get("fileReferences"));
		composerDocument = parseOptionalComposerDocument(formData.get("composerDocument"));
		content = restoreMultipartComposerText(
			(formData.get("content") as string) ?? "",
			composerDocument,
		);
		const rawSkipRevert = formData.get("skipRevert");
		if (typeof rawSkipRevert === "string") skipRevert = rawSkipRevert === "true";
		const rawRollback = formData.get("rollback");
		if (typeof rawRollback === "string") legacyRollback = rawRollback === "true";
		const rawScope = formData.get("scope");
		scope = revertScopeSchema.parse(typeof rawScope === "string" ? rawScope : undefined);
		const rawPlan = formData.get("revertPlan");
		if (rawPlan !== null) {
			if (typeof rawPlan !== "string") throw new ValidationError("Invalid confirmed revert plan");
			try {
				revertPlan = editAndRegenerateJsonSchema.shape.revertPlan.parse(JSON.parse(rawPlan));
			} catch {
				throw new ValidationError("Invalid confirmed revert plan");
			}
		}
		if (formData.has("keepMediaIds"))
			keepMediaIds = parseJsonStringArray(formData.get("keepMediaIds"), "keepMediaIds");
		if (typeof formData.get("keepImageIds") === "string") {
			keepImageIds = parseJsonStringArray(formData.get("keepImageIds"), "keepImageIds");
		}
		if (typeof formData.get("keepTextFilePaths") === "string") {
			keepTextFilePaths = parseJsonStringArray(
				formData.get("keepTextFilePaths"),
				"keepTextFilePaths",
			);
		}
		const mediaFiles = formData.getAll("media") as File[];
		if (mediaFiles.length > MAX_MEDIA_ATTACHMENTS)
			throw new ValidationError(`Maximum ${MAX_MEDIA_ATTACHMENTS} media attachments per message`);
		const detectedMedia = [];
		for (const file of mediaFiles)
			detectedMedia.push({
				filename: file.name,
				size: file.size,
				mediaType: await validateUploadedMedia(file),
			});
		({
			document: composerDocument,
			text: content,
			references: fileReferences,
		} = bindComposerMediaProjection(composerDocument, content, fileReferences, detectedMedia));
		const imageFiles = formData.getAll("images") as File[];
		if (imageFiles.length > MAX_EDIT_IMAGES_PER_MESSAGE) {
			throw new ValidationError(`Maximum ${MAX_EDIT_IMAGES_PER_MESSAGE} images per message`);
		}
		for (const file of imageFiles) {
			validateUploadedImage(file);
			newImages.push(file);
		}
		const textFileEntries = formData.getAll("textFiles") as File[];
		const orderedTextFiles = resolveStagedAttachments(
			id,
			parseStagedAttachmentInput(formData.get("stagedAttachments")),
			textFileEntries,
		);
		for (const file of textFileEntries) {
			validateTextFile(file);
		}
		newMedia.push(...mediaFiles);
		newTextFiles.push(...orderedTextFiles);
		// Everything that arrived inside this multipart body was buffered by
		// `req.formData()`; staged text files did not, so they are excluded here and
		// bounded by the 2 GiB ceiling below instead.
		const bodyBytes = [...imageFiles, ...textFileEntries, ...mediaFiles].reduce(
			(total, file) => total + file.size,
			0,
		);
		if (bodyBytes > MAX_NARRATOR_ATTACHMENT_BYTES) {
			throw new ValidationError("Combined attachments exceed the 128 MiB limit");
		}
		if (attachmentBytesOf(newTextFiles) > MAX_STAGED_ATTACHMENTS_TOTAL_BYTES) {
			throw new ValidationError("Combined attachments exceed the 2 GiB limit");
		}
	} else {
		const body = editAndRegenerateJsonSchema.parse(await c.req.json());
		content = body.content ?? "";
		fileReferences = body.fileReferences;
		composerDocument = body.composerDocument;
		skipRevert = body.skipRevert;
		legacyRollback = body.rollback;
		revertPlan = body.revertPlan;
		scope = body.scope;
		keepImageIds = body.keepImageIds;
		keepMediaIds = body.keepMediaIds;
		keepTextFilePaths = body.keepTextFilePaths;
	}

	// Explicit file recovery remains a request, never a hint we can silently discard.
	// Without one, local edits only rewrite messages; remote defaults remain unchanged.
	const historyOnly = await resolveNarratorMessageOnlyRevert(
		id,
		skipRevert ?? (legacyRollback === undefined ? undefined : !legacyRollback),
		!!revertPlan || (skipRevert !== true && legacyRollback !== false && scope !== undefined),
	);
	const revertFiles = !historyOnly;
	if (revertFiles && !revertPlan)
		throw new AppError(
			"Review a fresh edit preview before restoring files",
			409,
			"REVERT_CONFIRMATION_REQUIRED",
		);
	// Confirmed restores here execute through RevertPlannerLocalAccess, irrespective
	// of a remote session default. Reject its disabled actual backend before interruption.
	if (revertFiles || revertPlan) assertFileHistoryEnabledForDevice(localBackend.deviceId);

	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	const userId = c.get("user").sub;
	validateComposerProjection(composerDocument, content, fileReferences);
	// Invalid/new references must fail before interrupting or rewriting history.
	const snapshots = await resolveEditedFileReferences(
		id,
		messageId,
		fileReferences,
		userId,
		c.req.raw.signal,
	);
	composerDocument = bindComposerDocumentReferences(
		composerDocument,
		snapshots?.map((snapshot) => snapshot.reference),
	);

	// Editing a message truncates everything after it and regenerates, so the running
	// turn is exactly what the user is replacing. Interrupt it for them rather than
	// refusing and asking them to press Stop first.
	await prepareHistoryRewrite(id);

	if (narrator.status === "archived") {
		await unarchiveAsCaller(c, id);
	}

	const locale = await getUserLanguage(userId);
	const replyInUserLanguage = await getUserReplyInLanguage(userId);

	const result = await editAndRegenerate(id, messageId, content, locale, replyInUserLanguage, {
		humanReplyContext: { locale, replyInUserLanguage },
		fileReferences: snapshots,
		composerDocument,
		keepImageIds,
		keepMediaIds,
		newMedia: newMedia.length ? newMedia : undefined,
		newImages: newImages.length > 0 ? newImages : undefined,
		keepTextFilePaths,
		newTextFiles: newTextFiles.length > 0 ? newTextFiles : undefined,
		userId,
		revertFiles,
		revertPlan,
		...(scope ? { revertScope: scope } : {}),
	});
	// Editing acknowledges the rewrite; refreshed message bubbles arrive separately.
	// Do not expose internal message/snapshot fields if the service result grows.
	return c.json({
		ok: result.ok,
		...(result.revertResult ? { revertResult: result.revertResult } : {}),
		...(result.warnings?.length ? { warnings: result.warnings } : {}),
	});
}

// Edit an assistant message's text without deleting later messages or regenerating.
// The edited text is persisted for display and subsequent history assembly, while
// edit metadata (editedAt/editedBy/originalContentJson) stays outside contentJson
// and is never sent to the AI provider.
narratorRoutes.post("/:id/edit-message/:messageId", async (c) => {
	const id = c.req.param("id");
	const messageId = c.req.param("messageId");
	const body = await c.req.json();
	const { content } = editAssistantMessageSchema.parse(body);

	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });

	if (narrator.status === "archived") {
		await unarchiveAsCaller(c, id);
	}

	const userId = c.get("user").sub;
	const result = await editAssistantMessage(id, messageId, content, userId);
	return c.json({ ok: result.ok });
});

// Restore an edited assistant message back to its original text, clearing the
// edit metadata so the message looks like it was never edited.
narratorRoutes.post("/:id/restore-message/:messageId", async (c) => {
	const id = c.req.param("id");
	const messageId = c.req.param("messageId");

	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });

	if (narrator.status === "archived") {
		await unarchiveAsCaller(c, id);
	}

	const result = await restoreAssistantMessage(id, messageId);
	return c.json({ ok: result.ok });
});

/** Primary and subagent user queues are projections of the same durable mailbox. */
async function resolveBufferQueue(narratorId: string) {
	return toBufferSummary(await getBufferedMessagesAsync(narratorId));
}

/** Broadcast the post-mutation buffer queue to every client on this narrator. */
async function broadcastBufferQueue(narratorId: string): Promise<void> {
	broadcastToNarrator(narratorId, {
		type: "buffer_set",
		narratorId,
		messages: await resolveBufferQueue(narratorId),
	});
}

// Get buffered message queue (for multi-device hydration on page load)
narratorRoutes.get("/:id/buffer", async (c) => {
	const id = c.req.param("id");
	return c.json(await resolveBufferQueue(id));
});

narratorRoutes.post("/:id/buffer/:mid/edit", async (c) => {
	const parsed = bufferEditLeaseSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(
		await beginBufferedMessageEdit(
			c.req.param("id"),
			c.req.param("mid"),
			c.get("user").sub,
			parsed.data.token,
			parsed.data.expectedRevision,
		),
	);
});

narratorRoutes.patch("/:id/buffer/:mid/edit", async (c) => {
	const parsed = bufferEditLeaseSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(
		await bufferEditHolds.renew(
			c.req.param("id"),
			{
				messageId: c.req.param("mid"),
				userId: c.get("user").sub,
				token: parsed.data.token,
			},
			parsed.data.expectedRevision,
		),
	);
});

narratorRoutes.delete("/:id/buffer/:mid/edit", async (c) => {
	const parsed = bufferEditLeaseSchema.safeParse({ token: c.req.header("X-Buffer-Edit-Token") });
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	await bufferEditHolds.release(c.req.param("id"), {
		messageId: c.req.param("mid"),
		userId: c.get("user").sub,
		token: parsed.data.token,
	});
	return c.json({ ok: true });
});

interface LocatedBufferedMessage {
	message: BufferedMessage;
}

async function locateBufferedMessage(
	narratorId: string,
	messageId: string,
): Promise<LocatedBufferedMessage | null> {
	const message = (await getBufferedMessagesAsync(narratorId)).find((m) => m.id === messageId);
	return message ? { message } : null;
}

/**
 * The attachments a queue edit intends to keep, resolved against what the message
 * currently holds.
 *
 * `undefined` keep lists mean "keep everything" so a text-only client (including
 * the WS `update_buffer` path) never silently drops attachments.
 *
 * Text files are matched positionally with the filename as a consistency check.
 * A mismatch means the client is looking at a stale queue — the message may have
 * been edited from another device — so the edit is refused rather than guessing
 * which file the user meant to drop.
 */
function resolveKeptBufferAttachments(
	located: LocatedBufferedMessage,
	keepImageIds: string[] | undefined,
	keepTextFiles: Array<{ index: number; filename: string }> | undefined,
): { keptImages: ImageRef[]; keptTextFileIndexes: number[] } {
	const currentImages = located.message.images ?? [];
	const keptImages =
		keepImageIds === undefined
			? [...currentImages]
			: currentImages.filter((image) => keepImageIds.includes(image.imageId));

	const currentNames = bufferedTextFileNames(located);
	let keptTextFileIndexes: number[];
	if (keepTextFiles === undefined) {
		keptTextFileIndexes = currentNames.map((_, index) => index);
	} else {
		keptTextFileIndexes = [];
		for (const entry of keepTextFiles) {
			if (currentNames[entry.index] !== entry.filename) {
				throw new ValidationError(
					"Queued attachments changed since this edit started; reload and try again",
				);
			}
			keptTextFileIndexes.push(entry.index);
		}
	}
	return { keptImages, keptTextFileIndexes };
}

/**
 * Filenames of a queued message's text files, in the order the summary reports.
 *
 * Mirrors `toBufferSummary`: the persisted metadata the mailbox row carries.
 */
function bufferedTextFileNames(located: LocatedBufferedMessage): string[] {
	return (located.message._savedFiles ?? []).map((file) => file.filename);
}

/** Parse a form field that carries a JSON array of strings/objects. */
function parseJsonArrayField(raw: FormDataEntryValue | null, field: string): unknown[] | undefined {
	if (typeof raw !== "string") return undefined;
	try {
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) throw new Error("not an array");
		return parsed;
	} catch {
		throw new ValidationError(`${field} must be a JSON array`);
	}
}

/**
 * Edit a queued buffered message.
 *
 * JSON handles text-only edits and keep-subset edits; multipart is used when the
 * edit uploads new attachments. Files are only validated and written here — the
 * buffer service owns the queue mutation, and every file this request created is
 * removed again if that mutation does not land.
 */
narratorRoutes.patch("/:id/buffer/:mid", async (c) => {
	const id = c.req.param("id");
	const mid = c.req.param("mid");

	let rawText: string | undefined;
	let fileReferences: FileReference[] | undefined;
	let composerDocument: ComposerDocument | undefined;
	let keepImageIds: string[] | undefined;
	let keepMediaIds: string[] | undefined;
	let keepTextFiles: Array<{ index: number; filename: string }> | undefined;
	const newImageFiles: File[] = [];
	const newMediaFiles: File[] = [];
	const newTextFiles: File[] = [];

	const contentType = c.req.header("content-type") ?? "";
	if (contentType.split(";")[0]?.trim().toLowerCase() === "multipart/form-data") {
		const formData = await c.req.formData();
		const rawTextField = formData.get("text");
		if (typeof rawTextField === "string") rawText = rawTextField;
		const parsed = updateBufferedMessageSchema.safeParse({
			...(rawText !== undefined ? { text: rawText } : {}),
			fileReferences: parseFileReferenceInput(formData.get("fileReferences")),
			composerDocument: parseOptionalComposerDocument(formData.get("composerDocument")),
			...(formData.has("keepMediaIds")
				? { keepMediaIds: parseJsonArrayField(formData.get("keepMediaIds"), "keepMediaIds") }
				: {}),
			...(formData.has("keepImageIds")
				? { keepImageIds: parseJsonArrayField(formData.get("keepImageIds"), "keepImageIds") }
				: {}),
			...(formData.has("keepTextFiles")
				? { keepTextFiles: parseJsonArrayField(formData.get("keepTextFiles"), "keepTextFiles") }
				: {}),
		});
		if (!parsed.success) throw new ValidationError(parsed.error.message);
		keepImageIds = parsed.data.keepImageIds;
		keepMediaIds = parsed.data.keepMediaIds;
		keepTextFiles = parsed.data.keepTextFiles;
		fileReferences = parsed.data.fileReferences;
		composerDocument = parsed.data.composerDocument;
		if (rawText !== undefined) rawText = restoreMultipartComposerText(rawText, composerDocument);

		for (const file of formData.getAll("media") as File[]) {
			await validateUploadedMedia(file);
			newMediaFiles.push(file);
		}
		for (const file of formData.getAll("images") as File[]) {
			validateUploadedImage(file);
			newImageFiles.push(file);
		}
		const textFileEntries = formData.getAll("textFiles") as File[];
		const orderedTextFiles = resolveStagedAttachments(
			id,
			parseStagedAttachmentInput(formData.get("stagedAttachments")),
			textFileEntries,
		);
		for (const file of textFileEntries) {
			validateTextFile(file);
		}
		newTextFiles.push(...orderedTextFiles);
		// The multipart body (images, inline text files, media) was buffered whole by
		// `req.formData()` and keeps the 128 MiB budget; staged text files only count
		// toward the 2 GiB per-message ceiling.
		const bodyBytes = [...newImageFiles, ...textFileEntries, ...newMediaFiles].reduce(
			(total, file) => total + file.size,
			0,
		);
		if (bodyBytes > MAX_NARRATOR_ATTACHMENT_BYTES) {
			throw new ValidationError("Combined attachments exceed the 128 MiB limit");
		}
		const uploadBytes = [...newImageFiles, ...newTextFiles, ...newMediaFiles].reduce(
			(total, file) => total + file.size,
			0,
		);
		if (uploadBytes > MAX_STAGED_ATTACHMENTS_TOTAL_BYTES) {
			throw new ValidationError("Combined attachments exceed the 2 GiB limit");
		}
	} else {
		const parsed = updateBufferedMessageSchema.safeParse(await c.req.json());
		if (!parsed.success) throw new ValidationError(parsed.error.message);
		rawText = parsed.data.text;
		keepImageIds = parsed.data.keepImageIds;
		keepMediaIds = parsed.data.keepMediaIds;
		keepTextFiles = parsed.data.keepTextFiles;
		fileReferences = parsed.data.fileReferences;
		composerDocument = parsed.data.composerDocument;
	}

	const located = await locateBufferedMessage(id, mid);
	if (!located) throw new NotFoundError("Buffered message", mid);

	// Omitted text keeps the current wording, so a client that only manages
	// attachments does not have to echo the message body back.
	let text = composerDocument
		? (rawText ?? located.message.text)
		: (rawText ?? located.message.text).trim();
	const { keptImages, keptTextFileIndexes } = resolveKeptBufferAttachments(
		located,
		keepImageIds,
		keepTextFiles,
	);

	if (
		keepMediaIds?.some(
			(mediaId) => !(located.message.media ?? []).some((item) => item.mediaId === mediaId),
		)
	) {
		throw new ValidationError(
			"Queued attachments changed since this edit started; reload and try again",
		);
	}
	const keptMedia = (located.message.media ?? []).filter(
		(item) => keepMediaIds === undefined || keepMediaIds.includes(item.mediaId),
	);
	const detectedMedia = await Promise.all(
		newMediaFiles.map(async (file) => ({
			filename: file.name,
			size: file.size,
			mediaType: await validateUploadedMedia(file),
		})),
	);
	const normalized = bindComposerMediaProjection(
		composerDocument,
		text,
		fileReferences ?? located.message.fileReferences?.map((snapshot) => snapshot.reference),
		[...keptMedia, ...detectedMedia],
	);
	composerDocument = normalized.document;
	text = normalized.text;
	// Persist the normalized projection even when the client omitted references and
	// the queue's existing snapshots supplied them. The replacement helper reuses
	// their captured bytes while updating the projected ranges.
	if (fileReferences !== undefined || (composerDocument && located.message.fileReferences?.length))
		fileReferences = normalized.references;
	if (keptMedia.length + newMediaFiles.length > MAX_MEDIA_ATTACHMENTS)
		throw new ValidationError(`Maximum ${MAX_MEDIA_ATTACHMENTS} media attachments per message`);
	if (keptImages.length + newImageFiles.length > MAX_EDIT_IMAGES_PER_MESSAGE) {
		throw new ValidationError(`Maximum ${MAX_EDIT_IMAGES_PER_MESSAGE} images per message`);
	}
	if (keptTextFileIndexes.length + newTextFiles.length > MAX_EDIT_TEXT_FILES_PER_MESSAGE) {
		throw new ValidationError(`Maximum ${MAX_EDIT_TEXT_FILES_PER_MESSAGE} text files per message`);
	}
	// The buffer consumer interprets /new and /goal rather than sending them as
	// ordinary model turns. Editing must not bypass send-time rejection.
	if (
		!composerDocument?.paragraphs.some((paragraph) =>
			paragraph.children.some((node) => node.type !== "text" && node.type !== "break"),
		) &&
		(fileReferences ?? located.message.fileReferences ?? []).length > 0 &&
		[text, located.message.commandText ?? ""].some((value) =>
			/^\/(?:new|goal)(?:\s|$)/.test(value.trim()),
		)
	) {
		throw new ValidationError("File references are not supported by queued /new or /goal commands");
	}
	// Nor an outline subagent's refusal of /goal: an edit must not turn a queued message into one.
	if (
		await isRefusedOutlineGoal(
			id,
			text,
			located.message.commandText,
			composerDocument,
			located.message.executionIntent,
		)
	) {
		throw catalogError("GOAL_IN_OUTLINE_SESSION");
	}
	const snapshots = await replaceFileReferenceSnapshots(
		located.message.fileReferences ?? [],
		fileReferences,
		(references) => captureFileReferences(id, c.get("user").sub, references, c.req.raw.signal),
	);
	composerDocument = bindComposerDocumentReferences(
		composerDocument,
		snapshots?.map((snapshot) => snapshot.reference),
	);
	const finalReferenceCount = (snapshots ?? located.message.fileReferences ?? []).length;
	const finalImageCount = keptImages.length + newImageFiles.length;
	const finalTextFileCount = keptTextFileIndexes.length + newTextFiles.length;
	if (
		!text &&
		finalImageCount === 0 &&
		finalTextFileCount === 0 &&
		finalReferenceCount === 0 &&
		keptMedia.length + newMediaFiles.length === 0
	) {
		throw new ValidationError("Message cannot be empty");
	}

	// The kept halves, resolved before anything is written so the compensating
	// deletes below know exactly which old files this edit orphans.
	const currentSavedFiles = located.message._savedFiles ?? [];
	const keptSavedFiles = currentSavedFiles.filter((_, index) =>
		keptTextFileIndexes.includes(index),
	);
	const droppedSavedFiles = currentSavedFiles.filter(
		(_, index) => !keptTextFileIndexes.includes(index),
	);
	const droppedImages = (located.message.images ?? []).filter(
		(image) => !keptImages.some((kept) => kept.imageId === image.imageId),
	);

	// Everything this request writes to disk, so a failure leaves nothing behind.
	const createdImageIds: string[] = [];
	const createdMedia: MediaRef[] = [];
	let createdSavedFiles: SavedBufferedFile[] = [];
	let committed = false;
	try {
		const newImages: ImageRef[] = [];
		for (const file of newImageFiles) {
			const saved = await saveUploadedImage(id, file);
			createdImageIds.push(saved.imageId);
			newImages.push(
				composerDocument ? { ...saved, size: file.size, sourceMimeType: file.type } : saved,
			);
		}

		for (const file of newMediaFiles) createdMedia.push(await saveUploadedMedia(id, file));
		// Both actor types retain the same saved paths; never re-upload kept Files.
		createdSavedFiles = newTextFiles.length
			? await persistAdditionalBufferedTextFiles(
					mid,
					newTextFiles,
					keptSavedFiles.map((file) => file.filename),
				)
			: [];
		const savedFiles = [...keptSavedFiles, ...createdSavedFiles];
		c.req.raw.signal.throwIfAborted();
		const ok = await updateBufferedMessage(id, mid, text, {
			editedBy: c.get("user")?.sub,
			signal: c.req.raw.signal,
			images: [...keptImages, ...newImages],
			media: [...keptMedia, ...createdMedia],
			savedFiles,
			fileReferences: snapshots,
			composerDocument,
		});
		if (!ok) throw new NotFoundError("Buffered message", mid);
		committed = true;
		// The queued row now references its own mailbox copies, so the staged
		// originals can go. Only after the update landed: a refused edit keeps them,
		// so the composer's retry can still claim the same uploads.
		releaseStagedFiles(newTextFiles);
	} finally {
		if (!committed) {
			for (const item of createdMedia) deleteUploadedMedia(id, item.mediaId);
			for (const imageId of createdImageIds) deleteUploadedImage(id, imageId);
			for (const file of createdSavedFiles) deleteBufferedTextFile(file);
		}
	}

	// Only now that the queue holds the new set: these files are referenced by
	// nothing else, since an unconsumed queued message owns its uploads outright.
	for (const image of droppedImages) {
		deleteUploadedImage(image.uploadNarratorId ?? id, image.imageId);
	}
	// A source-owned media reference may also be used by a fork. Removing a ref
	// never deletes shared bytes; only newly-created uncommitted uploads are rolled back.
	for (const file of droppedSavedFiles) deleteBufferedTextFile(file);

	await broadcastBufferQueue(id);
	return c.json({ ok: true });
});

/** Called under start admission; only signal owners, never await their finalizers. */
async function applyPendingBufferModeControl(
	id: string,
	mid: string,
	mode: import("@shared/buffer-queue-mode").BufferQueueMode,
): Promise<boolean> {
	const { applyBufferedQueueModeControl: applyControl } =
		await import("../services/narrator-session");
	// Always consult async authority: PostgreSQL must not fall into SQLite probes.
	// Resolve imports first so there is no async gap between authority and signaling.
	const remaining = await getBufferedMessagesAsync(id);
	const target = remaining.find((message) => message.id === mid);
	const targetQueued = target !== undefined && target.state !== "failed";
	const effectiveMode = target ? resolveBufferQueueMode(target.queueMode, target.priority) : mode;
	const hasPendingGuidance = remaining.some(
		(message) =>
			message.state !== "failed" &&
			resolveBufferQueueMode(message.queueMode, message.priority) !== "turn",
	);
	await applyControl(id, effectiveMode, hasPendingGuidance, targetQueued);
	return targetQueued && effectiveMode !== "turn";
}

// Changing a queued mode never mutates or retries its durable payload.
narratorRoutes.patch("/:id/buffer/:mid/mode", async (c) => {
	const id = c.req.param("id");
	const mid = c.req.param("mid");
	const parsed = updateBufferedMessageModeSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const { withNarratorStartAdmission } = await import("../services/narrator-session-state");
	let shouldWake = false;
	let awaitDelivery = false;
	let independentNew: (() => Promise<string>) | undefined;
	await withNarratorStartAdmission(id, async () => {
		if (parsed.data.mode !== "turn") {
			const { prepareIndependentQueuedNewCommand } = await import("../services/narrator-session");
			independentNew = await prepareIndependentQueuedNewCommand(id, mid);
			if (independentNew) return;
		}
		if (!(await updateBufferedMessageMode(id, mid, parsed.data.mode))) {
			if (parsed.data.mode === "interrupt") {
				const { readBufferedMessageDeliveryReceipt } = await import("../services/narrator-buffer");
				const receipt = await readBufferedMessageDeliveryReceipt(id, mid);
				if (receipt?.state === "claimed" || receipt?.state === "materialized") {
					// Retry/a concurrent request already owns this delivery. Never abort its new owner.
					awaitDelivery = true;
					return;
				}
			}
			throw new AppError("Buffered message was claimed or is no longer pending", 409, "CONFLICT");
		}
		shouldWake = await applyPendingBufferModeControl(id, mid, parsed.data.mode);
		awaitDelivery = shouldWake && parsed.data.mode === "interrupt";
	});
	try {
		if (independentNew) {
			return c.json({ ok: true, newNarratorId: await independentNew() });
		}
		if (awaitDelivery) {
			const { waitForBufferedMessageDelivery } = await import("../services/narrator-buffer");
			const delivered = await waitForBufferedMessageDelivery(id, mid, { signal: c.req.raw.signal });
			return c.json({ ok: true, ...delivered });
		}
		if (shouldWake) {
			// Admission must be released before waking; existing owners retain delivery responsibility.
			const { wakeInboxIfEligible } = await import("../services/agent-runtime/inbox");
			await wakeInboxIfEligible(id);
		}
		return c.json({ ok: true });
	} finally {
		// Timeout/error is not rollback: publish the retained durable mode and payload too.
		await broadcastBufferQueue(id);
	}
});

// Explicit retry retains the stable mailbox/recipient identity and resets failed attempts.
narratorRoutes.post("/:id/buffer/:mid/retry", async (c) => {
	const id = c.req.param("id");
	const mid = c.req.param("mid");
	const { withNarratorStartAdmission } = await import("../services/narrator-session-state");
	let urgentRetry = false;
	let independentNew: (() => Promise<string>) | undefined;
	await withNarratorStartAdmission(id, async () => {
		// Retain mode before the transition: the recovered row may be claimed immediately.
		const previous = (await getBufferedMessagesAsync(id)).find((message) => message.id === mid);
		if (!previous || previous.state === "failed") {
			const { prepareIndependentQueuedNewCommand } = await import("../services/narrator-session");
			independentNew = await prepareIndependentQueuedNewCommand(id, mid, { retry: true });
			if (independentNew) return;
		}
		let retried: boolean;
		try {
			retried = await retryBufferedMessage(id, mid);
		} catch (error) {
			if (error instanceof AppError) throw error;
			throw new ValidationError(
				error instanceof Error ? error.message : "Buffered payload unavailable",
			);
		}
		if (!retried) throw new ValidationError("Only a failed user message can be retried");
		urgentRetry = resolveBufferQueueMode(previous?.queueMode, previous?.priority) === "interrupt";
		if (urgentRetry && !(await updateBufferedMessageMode(id, mid, "interrupt"))) {
			const { readBufferedMessageDeliveryReceipt } = await import("../services/narrator-buffer");
			const receipt = await readBufferedMessageDeliveryReceipt(id, mid);
			if (receipt?.state === "claimed" || receipt?.state === "materialized") {
				// Another consumer already owns the restored input; confirm it outside
				// admission without aborting that consumer's fresh execution owner.
				return;
			}
			throw new AppError("Retried urgent input is no longer pending", 409, "CONFLICT");
		}
		// Promotion and cancellation share admission: no later urgent row can be
		// dispatched ahead of the selected retry before its control signal lands.
		// A control failure must not roll back or repeat this committed durable transition.
		await applyPendingBufferModeControl(
			id,
			mid,
			resolveBufferQueueMode(previous?.queueMode, previous?.priority),
		);
	});
	try {
		if (independentNew) {
			return c.json({ ok: true, resumed: false, newNarratorId: await independentNew() });
		}
		if (urgentRetry) {
			const { waitForBufferedMessageDelivery } = await import("../services/narrator-buffer");
			const delivered = await waitForBufferedMessageDelivery(id, mid, { signal: c.req.raw.signal });
			return c.json({ ok: true, resumed: true, ...delivered });
		}
		const { wakeInboxIfEligible } = await import("../services/agent-runtime/inbox");
		const resumed = await wakeInboxIfEligible(id);
		return c.json({ ok: true, resumed });
	} finally {
		await broadcastBufferQueue(id);
	}
});

// Remove a single queued buffered message
narratorRoutes.delete("/:id/buffer/:mid", async (c) => {
	const id = c.req.param("id");
	const mid = c.req.param("mid");
	const { removeBufferedMessage } = await import("../services/narrator-buffer");
	const ok = await removeBufferedMessage(id, mid);
	if (!ok) throw new NotFoundError("Buffered message", mid);
	const remaining = await getBufferedMessagesAsync(id);
	await clearBufferedMessageSoftStopIfIdle(
		id,
		remaining.some(
			(message) =>
				message.state !== "failed" &&
				resolveBufferQueueMode(message.queueMode, message.priority) !== "turn",
		),
	);
	await broadcastBufferQueue(id);
	return c.json({ ok: true });
});

// Queued agent messages (Send/team traffic) — previews only, for the recipient page.
narratorRoutes.get("/:id/inbox/agent-messages", async (c) => {
	const id = c.req.param("id");
	const [{ listPendingAgentMessages, blockingStopReason }, narrator] = await Promise.all([
		import("../services/agent-runtime/inbox"),
		narratorService.getById(id, undefined, { signal: c.req.raw.signal }),
	]);
	const pending = await listPendingAgentMessages(id);
	const running =
		narrator.status === "working" || narrator.status === "waiting" || isLoopRunning(id);
	return c.json({
		...pending,
		running,
		blockedReason:
			!running && narrator.status === "idle" ? blockingStopReason(narrator.lastStopReason) : null,
	} satisfies PendingAgentMessagesPage);
});

// Explicit user resume: lets queued agent messages restart a failed or user-stopped session.
narratorRoutes.post("/:id/inbox/resume", async (c) => {
	const id = c.req.param("id");
	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	if (narrator.status === "archived") throw new ValidationError("Narrator is archived");
	const { wakeInboxIfEligible, notifyAgentInboxChanged } =
		await import("../services/agent-runtime/inbox");
	const locale = await getUserLanguage(c.get("user").sub);
	const resumed = await wakeInboxIfEligible(id, locale, {
		resumeStopped: ["error", "user_interrupt"],
	});
	notifyAgentInboxChanged(id);
	return c.json({ ok: true, resumed });
});

narratorRoutes.delete("/:id/inbox/agent-messages/:mid", async (c) => {
	const id = c.req.param("id");
	const mid = c.req.param("mid");
	const { discardPendingAgentMessage, notifyAgentInboxChanged } =
		await import("../services/agent-runtime/inbox");
	if (!(await discardPendingAgentMessage(id, mid, "Discarded by user")))
		throw new NotFoundError("Queued agent message", mid);
	notifyAgentInboxChanged(id);
	return c.json({ ok: true });
});

// Reorder queued buffered messages
narratorRoutes.put("/:id/buffer/reorder", async (c) => {
	const id = c.req.param("id");
	const body = await c.req.json();
	const parsed = reorderBufferSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const ok = await reorderBufferedMessages(id, parsed.data.orderedIds);
	if (!ok) throw new ValidationError("Invalid reorder: ids do not match the current queue");
	await broadcastBufferQueue(id);
	return c.json({ ok: true });
});

// Clear entire buffer queue
narratorRoutes.delete("/:id/buffer", async (c) => {
	const id = c.req.param("id");
	// One persistent cancellation, then the session's ephemeral soft stop.
	const { clearBufferedMessages } = await import("../services/narrator-buffer");
	await clearBufferedMessages(id);
	const remaining = await getBufferedMessagesAsync(id);
	await clearBufferedMessageSoftStopIfIdle(
		id,
		remaining.some(
			(message) =>
				message.state !== "failed" &&
				resolveBufferQueueMode(message.queueMode, message.priority) !== "turn",
		),
	);
	await broadcastBufferQueue(id);
	return c.json({ ok: true });
});

// Exact-layout input page for the pretext document model. Pages are transport
// batches only; they are never scrollbar units and carry no height estimates.
narratorRoutes.get("/:id/pretext-document", async (c) => {
	const id = c.req.param("id");
	if (c.req.query("manifest") !== undefined) {
		getAuthorizedNarratorGate(c, id, "read") ?? (await requireNarratorGateAccess(c, id, "read"));
		const query = c.req.query();
		if (
			query.manifest !== "1" ||
			Object.keys(query).some(
				(key) => !["manifest", "afterSeq", "throughSeq", "limit"].includes(key),
			)
		)
			throw new ValidationError("Invalid history window parameters");
		const integer = (value: string) => {
			if (!/^(?:-1|0|[1-9]\d{0,15})$/.test(value) || !Number.isSafeInteger(Number(value)))
				throw new ValidationError("Invalid history window cursor or limit");
			return Number(value);
		};
		const manifest = await narratorService.getPretextWindowManifest(id, {
			afterSeq: integer(query.afterSeq ?? "-1"),
			throughSeq: query.throughSeq == null ? undefined : integer(query.throughSeq),
			limit: query.limit == null ? undefined : integer(query.limit),
			signal: c.req.raw.signal,
		});
		await requireNarratorGateAccess(c, id, "read");
		c.req.raw.signal.throwIfAborted();
		c.header("Cache-Control", "no-store");
		return c.json(manifest);
	}
	const afterSeqRaw = c.req.query("afterSeq");
	const beforeSeqRaw = c.req.query("beforeSeq");
	const aroundSeqRaw = c.req.query("aroundSeq");
	const limitRaw = c.req.query("limit");
	const messageVersionRaw = c.req.query("messageVersion");
	const afterSeq = afterSeqRaw != null ? Number.parseInt(afterSeqRaw, 10) : undefined;
	const beforeSeq = beforeSeqRaw != null ? Number.parseInt(beforeSeqRaw, 10) : undefined;
	const aroundSeq = aroundSeqRaw != null ? Number.parseInt(aroundSeqRaw, 10) : undefined;
	const requestedLimit = limitRaw != null ? Number.parseInt(limitRaw, 10) : undefined;
	const expectedMessageVersion =
		messageVersionRaw != null ? Number.parseInt(messageVersionRaw, 10) : undefined;
	const lod = c.req.query("historyLod");
	const visibleRows = c.req.query("visibleRows");
	let olderTarget: OlderHistoryTarget | undefined;
	if (lod != null || visibleRows != null) {
		if (
			beforeSeqRaw == null ||
			!/^\d+$/.test(beforeSeqRaw) ||
			!Number.isSafeInteger(beforeSeq) ||
			afterSeqRaw != null ||
			aroundSeqRaw != null ||
			(lod !== "1" && lod !== "2") ||
			!visibleRows ||
			!/^[1-9]\d{0,2}$/.test(visibleRows) ||
			Number(visibleRows) > OLDER_HISTORY_MAX_VISIBLE_ROWS
		)
			throw new ValidationError("Invalid older history viewport target");
		olderTarget = { lod: lod === "1" ? 1 : 2, visibleRows: Number(visibleRows) };
	}
	const result = await narratorService.getPretextDocumentPage(id, {
		afterSeq: afterSeq != null && !Number.isNaN(afterSeq) ? afterSeq : undefined,
		beforeSeq: beforeSeq != null && !Number.isNaN(beforeSeq) ? beforeSeq : undefined,
		aroundSeq: aroundSeq != null && !Number.isNaN(aroundSeq) ? aroundSeq : undefined,
		limit: Number.isFinite(requestedLimit) ? requestedLimit : undefined,
		olderTarget,
		signal: c.req.raw.signal,
		messageVersion:
			expectedMessageVersion != null && !Number.isNaN(expectedMessageVersion)
				? expectedMessageVersion
				: undefined,
	});
	// The page is internally consistent on its own: the service snapshots
	// `messageVersion` after any lazy-ref backfill and re-checks it after the build
	// (rebuilding unpinned pages on drift). A second comparison here only reopened a
	// window in which any unrelated write on a live narrator turned a good page into
	// a 409, so this read is just the existence check.
	await requireNarratorGateAccess(c, id, "read");
	const narratorMeta = await readQueryFirst(
		db.query.narrators.findMany({ limit: 1, where: eq(narrators.id, id), columns: { id: true } }),
		narratorSurfaceReadOptions({ signal: c.req.raw.signal }),
	);
	if (!narratorMeta) throw new NotFoundError("Narrator", id);
	const isInitialTail =
		beforeSeq === undefined && afterSeq === undefined && aroundSeq === undefined;
	let rounds: Awaited<ReturnType<typeof listNarratorRounds>> | undefined;
	if (isInitialTail) {
		try {
			rounds = await listNarratorRounds(id, {
				limit: 200,
				signal: c.req.raw.signal,
				timeoutMs: 1_500,
			});
		} catch (error) {
			if (c.req.raw.signal.aborted) throw error;
			logger.warn("Initial pretext-document round index omitted", {
				narratorId: id,
				error: String(error),
			});
		}
	}
	// Envelopes + blocks (§8.1); the page says so (`protocol: 2`).
	return c.json({
		...toBlockPage(result),
		...(rounds ? { rounds } : {}),
	});
});

/** The newest messages as plain text, oldest first: what a canvas shows of a conversation. */
narratorRoutes.get("/:id/recent-messages", async (c) => {
	const limit = Number(c.req.query("limit") ?? 20);
	if (!Number.isInteger(limit) || limit < 1 || limit > CANVAS_DATA_LIMITS.messages)
		throw new ValidationError(`limit must be 1 to ${CANVAS_DATA_LIMITS.messages}`);
	const max = CANVAS_DATA_LIMITS.messageChars;
	const rows = await readQuery(
		db
			.select({
				id: narratorMessages.id,
				role: narratorMessages.role,
				// Cut in SQL: one message can be far larger than the whole answer may be.
				text: sql<string>`substr(${narratorMessages.contentText}, 1, ${max + 1})`,
				origin: narratorMessages.origin,
				createdBy: narratorMessages.createdBy,
				createdAt: narratorMessages.createdAt,
			})
			.from(narratorMessageRefs)
			.innerJoin(narratorMessages, eq(narratorMessages.id, narratorMessageRefs.messageId))
			.where(
				and(
					eq(narratorMessageRefs.narratorId, c.req.param("id")),
					eq(narratorMessageRefs.isCompact, 0),
					inArray(narratorMessages.role, ["user", "assistant"]),
					// A message that only calls tools has no text to show.
					ne(narratorMessages.contentText, ""),
				),
			)
			.orderBy(desc(narratorMessageRefs.seq))
			.limit(limit),
		{ maxRows: limit, signal: c.req.raw.signal },
	);
	return c.json({
		items: rows.reverse().map(({ text, origin, createdBy, role, ...row }) => ({
			...row,
			// Injected notices are stored as user turns; no person wrote them.
			role: role === "user" && (origin === "system" || (!origin && !createdBy)) ? "system" : role,
			text: text.slice(0, max),
			truncated: text.length > max,
		})),
	});
});

// Resolve a message id to the document coordinate the exact-layout list jumps to.
narratorRoutes.get("/:id/message-location/:messageId", async (c) => {
	const id = c.req.param("id");
	const messageId = c.req.param("messageId");
	const location = await narratorService.getMessageLocation(id, messageId);
	return c.json(location);
});

/**
 * Bounded recovery scan for sessions whose timeline cannot paginate because one
 * message exceeded the history-aggregation budget. Lists oversized messages with
 * metadata only so the client can offer "delete this message and after" without
 * ever loading the broken aggregate.
 */
narratorRoutes.get("/:id/history-recovery", async (c) => {
	const id = c.req.param("id");
	const recovery = await narratorService.getHistoryRecovery(id);
	return c.json(recovery);
});

// Private display fallback only. The holder's read gate and visible ref must
// still match after the asynchronous read, including when it shares a fork row.
narratorRoutes.get("/:id/history-detail/:messageId", async (c) => {
	const id = c.req.param("id");
	getAuthorizedNarratorGate(c, id, "read") ?? (await requireNarratorGateAccess(c, id, "read"));
	const page = await readHistoryDetail(
		id,
		c.req.param("messageId"),
		c.req.query(),
		c.req.raw.signal,
		() => requireNarratorGateAccess(c, id, "read"),
	);
	const body = JSON.stringify(page);
	if (Buffer.byteLength(body) > HISTORY_DETAIL_MAX_BYTES)
		throw new AppError("History detail exceeds its byte budget", 413, "HISTORY_DETAIL_TOO_LARGE");
	return c.body(body, 200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
});

// Full-text search within this narrator's own conversation history.
narratorRoutes.get("/:id/search", async (c) => {
	const id = c.req.param("id");
	const q = c.req.query("q");
	if (!q?.trim()) return c.json({ results: [] });
	const rawLimit = Number.parseInt(c.req.query("limit") ?? "60", 10);
	const limit = Number.isNaN(rawLimit) ? 60 : rawLimit;
	// A lazy fork leaves pre-compact history in its ancestors, so search has to look
	// there too — otherwise a fork would appear to have lost its earlier transcript.
	// Each step carries the seq bound that keeps the ancestor's post-fork messages out.
	const lineage = await resolveLazyLineage(id);
	const results = await searchService.searchNarratorMessages(
		id,
		q.trim(),
		limit,
		lineage.map((step) => ({
			narratorId: step.parentNarratorId,
			upperBoundSeq: step.upperBoundSeq,
		})),
	);
	return c.json({ results });
});

/**
 * 导出范围选择弹窗的数据：与导出同一 scope 的轮次摘要。
 *
 * 弹窗只列"将要导出的那份内容"里的轮次，所以选到的轮次一定导得出来。客户端关掉弹窗
 * 时请求被中止，遍历随之停下，不会在主线程上空跑完整段会话。
 */
narratorRoutes.get("/:id/export-turns", async (c) => {
	const parsed = narratorExportTurnsQuerySchema.safeParse(c.req.query());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const id = c.req.param("id");
	// 先确认会话存在，再走可能很长的遍历。
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	return c.json(await listNarratorExportTurns(id, parsed.data.scope, c.req.raw.signal));
});

/**
 * Download this narrator's transcript as Markdown or JSON.
 *
 * Streamed rather than buffered: a long history is tens of MB, and serializing it
 * whole would hold it all in memory and block the loop while doing so. The
 * generator pages with the event loop yielded in between, so the response starts
 * flowing immediately and other requests keep being served.
 */
narratorRoutes.get("/:id/export", async (c) => {
	const id = c.req.param("id");
	const parsed = narratorExportQuerySchema.safeParse(c.req.query());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const options = parsed.data;
	// 范围在这里挡掉：导出是一份要下载的文件，格式错误不该变成"导出了全部"。
	// 与服务层共用同一个校验，响应开始前就以 400 失败。
	resolveSelectedTurns(options.range);

	// Resolve the narrator up front so a bad id is a clean 404 rather than an
	// attachment whose body happens to contain an error.
	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });

	const fileName = buildExportFileName(narrator.title, options.format, new Date(), options.range);
	// One controller shared by start() and cancel(): a client that closes the tab
	// mid-download must stop the paging loop, not leave it querying into a void.
	const abort = new AbortController();
	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			const encoder = new TextEncoder();
			try {
				for await (const chunk of streamNarratorExport(id, options, abort.signal)) {
					if (abort.signal.aborted) break;
					controller.enqueue(encoder.encode(chunk));
				}
			} catch (error) {
				// streamNarratorExport already converts mid-stream failures into an
				// explicit "incomplete" tail; reaching here means the consumer went
				// away, so there is nothing left to report to.
				logger.warn("Narrator export stream ended early", {
					narratorId: id,
					error: error instanceof Error ? error.message : String(error),
				});
			} finally {
				try {
					controller.close();
				} catch {
					// Already closed by cancel().
				}
			}
		},
		cancel() {
			abort.abort();
		},
	});

	return new Response(stream, {
		headers: {
			"Content-Type":
				options.format === "json"
					? "application/json; charset=utf-8"
					: "text/markdown; charset=utf-8",
			// Both spellings: the ASCII name is the safe fallback, `filename*` carries
			// the real (possibly CJK) title per RFC 5987.
			"Content-Disposition": `attachment; filename="${fileName.ascii}"; filename*=UTF-8''${encodeURIComponent(
				fileName.utf8,
			)}`,
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
		},
	});
});

/**
 * Download this narrator as a resumable Claude Code / Codex session.
 *
 * Read access is enough (the `/:id/*` gate enforces it): the files contain nothing
 * the caller cannot already read through the transcript export. A single file is
 * returned as-is; a session with subagents comes back as a zip laid out like the
 * CLI's config dir.
 */
narratorRoutes.get("/:id/session-export", async (c) => {
	const id = c.req.param("id");
	const parsed = sessionExportDownloadQuerySchema.safeParse(c.req.query());
	if (!parsed.success) throw zodValidationError(parsed.error);
	const result = await exportNarratorSession(id, parsed.data, c.req.raw.signal);
	const download = buildSessionDownload(result);
	return new Response(download.body, {
		headers: {
			"Content-Type": download.contentType,
			"Content-Disposition": `attachment; filename="${download.fileName.replace(/[^\x20-\x7e]|"/g, "_")}"; filename*=UTF-8''${encodeURIComponent(download.fileName)}`,
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
			// The client shows these next to the download; headers keep the body a plain file.
			"X-Session-Id": result.sessionId,
			"X-Resume-Command": encodeURIComponent(result.resumeCommand),
			"X-Session-Warnings": encodeURIComponent(JSON.stringify(result.warnings)),
			// Single file only: where it belongs under the CLI's config dir.
			...(download.placement ? { "X-Session-Path": encodeURIComponent(download.placement) } : {}),
		},
	});
});

/**
 * Write this narrator as a resumable session into a CLI's config dir on the
 * server or a device.
 *
 * POST, but it only READS the narrator (listed in READ_ONLY_WRITE_SUBPATHS), so
 * read access suffices and no session work admission is taken. The target side
 * is authorized separately: the server needs an admin, a device needs its
 * manager, and a project-scoped device must belong to this narrator's project.
 */
narratorRoutes.post("/:id/session-export-to", async (c) => {
	const id = c.req.param("id");
	const parsed = sessionExportToSchema.safeParse(await c.req.json().catch(() => null));
	if (!parsed.success) throw zodValidationError(parsed.error);
	const { location, ...options } = parsed.data;
	const user = c.get("user");
	const narrator = await requireNarratorAccess(c, id, "read");
	const { resolveNarratorProjectId } = await import("../services/narrator-project");
	const resolved = await resolveSessionLocation(
		location,
		options.format,
		{ userId: user.sub, isAdmin: user.role === "admin" },
		{ signal: c.req.raw.signal, projectId: await resolveNarratorProjectId(narrator) },
	);
	const result = await exportNarratorSession(id, options, c.req.raw.signal);
	const written = await writeSessionExport(resolved.fs, resolved.root, result);
	return c.json({
		format: result.format,
		sessionId: result.sessionId,
		cwd: result.cwd,
		title: result.title,
		root: written.root,
		paths: written.paths,
		cwdExists: written.cwdExists,
		resumeCommand: result.resumeCommand,
		warnings: written.warnings,
	});
});
// Exact historical file bodies, authorized by the same ref/COW/child selector as detail.
narratorRoutes.get("/:id/tool-calls/:toolUseId/file-edit-preview", async (c) => {
	const row = await narratorService.getToolCallPreviewMetadata(
		c.req.param("id"),
		c.req.param("toolUseId"),
		{ toolCallId: c.req.query("toolCallId"), messageId: c.req.query("messageId") },
	);
	const preview = await getToolEditPreview(row, c.req.raw.signal);
	// Blob/git IO yields: a revoked narrator ACL or message ref must not leak a
	// response that was authorized before that asynchronous read began.
	await requireNarratorGateAccess(c, c.req.param("id"), "read");
	await narratorService.getToolCallPreviewMetadata(c.req.param("id"), row.toolUseId, {
		toolCallId: row.id,
		messageId: row.messageId,
	});
	c.header("Cache-Control", "no-store");
	return c.json(preview);
});

// The calls a script made. They are recorded under the session that ran it, which for a
// fork's inherited history is not the one being viewed.
narratorRoutes.get("/:id/tool-calls/:toolUseId/script-calls", async (c) => {
	const row = await narratorService.getToolCallPreviewMetadata(
		c.req.param("id"),
		c.req.param("toolUseId"),
		{ toolCallId: c.req.query("toolCallId"), messageId: c.req.query("messageId") },
	);
	return c.json(await narratorPersistence.listNestedCalls(row.narratorId, row.id));
});

// Get full tool call detail (untruncated inputJson/outputJson). Provider IDs can
// repeat, so callers may pin the actual tool row or containing message.
narratorRoutes.get("/:id/tool-calls/:toolUseId/input-document", async (c) => {
	const narratorId = c.req.param("id");
	await requireNarratorGateAccess(c, narratorId, "read");
	const reference = parseHistoricalWriteDocumentReference(c.req.query());
	const ref = await toolInputStreamSource.ensureWriteDocumentSource(
		narratorId,
		c.req.param("toolUseId"),
		reference,
		c.req.raw.signal,
	);
	await requireNarratorGateAccess(c, narratorId, "read");
	c.header("Cache-Control", "no-store");
	return c.json(ref);
});

narratorRoutes.get("/:id/text-documents/:refId", async (c) => {
	const narratorId = c.req.param("id");
	const { offset, limit } = parseTextDocumentRangeQuery(c.req.query());
	const range = await toolInputStreamSource.getTextDocumentRange(
		narratorId,
		c.req.param("refId"),
		offset,
		limit,
		c.req.raw.signal,
	);
	// The existing /:id/* gate applies first; re-check ACL after async disk reads.
	await requireNarratorGateAccess(c, narratorId, "read");
	c.header("Cache-Control", "no-store");
	return c.json(range);
});

narratorRoutes.get("/:id/tool-calls/:toolUseId", async (c) => {
	const id = c.req.param("id");
	const toolUseId = c.req.param("toolUseId");
	const json = await readCommittedToolDetail(
		id,
		toolUseId,
		{ toolCallId: c.req.query("toolCallId"), messageId: c.req.query("messageId") },
		c.req.raw.signal,
		() => requireNarratorAccess(c, id, "read"),
	);
	return c.body(json, 200, { "Content-Type": "application/json; charset=UTF-8" });
});

// Stream live compact text only after the detail modal has explicitly opened.
narratorRoutes.get("/:id/compact/:messageId/live", async (c) => {
	const narratorId = c.req.param("id");
	const messageId = c.req.param("messageId");
	const parseOffset = (name: string): number => {
		const raw = c.req.query(name);
		if (raw === undefined || raw === "") return 0;
		const value = Number(raw);
		if (!Number.isSafeInteger(value) || value < 0) {
			throw new ValidationError(`${name} must be a non-negative integer`);
		}
		return value;
	};
	const outputOffset = parseOffset("outputOffset");
	const thinkingOffset = parseOffset("thinkingOffset");
	const streamVersion =
		c.req.query("streamVersion") === undefined ? undefined : parseOffset("streamVersion");
	await requireNarratorGateAccess(c, narratorId, "read");
	if (liveCompactProgress.get(messageId)?.narratorId !== narratorId) {
		return c.json({ error: "Compact is no longer running", code: "COMPACT_NOT_RUNNING" }, 409);
	}

	return streamSSE(c, async (stream) => {
		type StreamEvent = Readonly<LiveCompactStreamEvent>;
		const queue: StreamEvent[] = [];
		let wake: (() => void) | undefined;
		let finished = false;
		let stopped = false;
		const enqueue = (event: StreamEvent) => {
			if (event.kind === "delta") {
				const previous = queue.at(-1);
				if (
					previous?.kind === "delta" &&
					previous.channel === event.channel &&
					previous.delta.length + event.delta.length <= 32_000
				) {
					// Subscribers share the broadcast event; replace only the local queue entry.
					queue[queue.length - 1] = { ...event, delta: previous.delta + event.delta };
					wake?.();
					return;
				}
			}
			queue.push(event);
			if (event.kind === "finished") finished = true;
			wake?.();
			wake = undefined;
		};
		const unsubscribe = subscribeLiveCompactProgress(
			messageId,
			{ output: outputOffset, thinking: thinkingOffset, streamVersion },
			enqueue,
		);
		if (!unsubscribe) {
			await stream.writeSSE({
				event: "error",
				data: JSON.stringify({ code: "COMPACT_LIVE_UNAVAILABLE" }),
			});
			return;
		}
		const heartbeat = () => {
			const current = liveCompactProgress.get(messageId);
			if (!current) return;
			enqueue({
				kind: "heartbeat",
				outputChars: current.outputChars,
				thinkingChars: current.thinkingChars,
			});
		};
		heartbeat();
		const keepAlive = setInterval(heartbeat, 15_000);
		const abort = () => {
			stopped = true;
			wake?.();
			wake = undefined;
		};
		c.req.raw.signal.addEventListener("abort", abort, { once: true });
		stream.onAbort(abort);
		if (c.req.raw.signal.aborted) abort();
		try {
			while (!stopped) {
				if (queue.length === 0) {
					if (finished) break;
					await new Promise<void>((resolve) => {
						wake = resolve;
						if (stopped || queue.length > 0) {
							wake = undefined;
							resolve();
						}
					});
					continue;
				}
				const event = queue.shift();
				if (!event) continue;
				await stream.writeSSE({ event: event.kind, data: JSON.stringify(event) });
				if (event.kind === "finished") break;
			}
		} finally {
			clearInterval(keepAlive);
			c.req.raw.signal.removeEventListener("abort", abort);
			unsubscribe();
		}
	});
});

// Get lifecycle detail for a specific compact message, including failed markers.
narratorRoutes.get("/:id/compact/:messageId", async (c) => {
	const narratorId = c.req.param("id");
	const messageId = c.req.param("messageId");
	const signal = c.req.raw.signal;
	const detail = await narratorService
		.readCompactSummaryDetail(narratorId, messageId, signal)
		.finally(async () => {
			if (!signal.aborted) await requireNarratorGateAccess(c, narratorId, "read");
		});
	return c.json(detail);
});

// What a host `context_update` row told the model: its snapshot's text, for the inspector.
narratorRoutes.get("/:id/context-updates/:messageId", async (c) => {
	const narratorId = c.req.param("id");
	const signal = c.req.raw.signal;
	try {
		return c.json(await readContextUpdateDetail(narratorId, c.req.param("messageId"), signal));
	} finally {
		// Rechecked after the read, as for the compact detail: access may have changed.
		if (!signal.aborted) await requireNarratorGateAccess(c, narratorId, "read");
	}
});

export function buildRetryFailedCompactResponse(
	requestedMessageId: string,
	result: {
		messageId?: unknown;
		oldMessageId?: unknown;
		replacedMessageId?: unknown;
	},
) {
	const messageId =
		typeof result.messageId === "string" && result.messageId.length > 0
			? result.messageId
			: requestedMessageId;
	const oldMessageId =
		typeof result.oldMessageId === "string" && result.oldMessageId.length > 0
			? result.oldMessageId
			: undefined;
	const replacedMessageId =
		typeof result.replacedMessageId === "string" && result.replacedMessageId.length > 0
			? result.replacedMessageId
			: undefined;
	return {
		ok: true as const,
		messageId,
		...(oldMessageId ? { oldMessageId } : {}),
		...(replacedMessageId ? { replacedMessageId } : {}),
	};
}

narratorRoutes.post("/:id/compact/:messageId/retry", async (c) => {
	const narratorId = c.req.param("id");
	const messageId = c.req.param("messageId");
	const body = retryFailedCompactSchema.parse(await c.req.json().catch(() => ({})));
	const signal = c.req.raw.signal;
	const narrator = await narratorService.getById(narratorId, undefined, { signal });
	const userId = c.get("user").sub;
	const active = activeNarrators.get(narratorId);
	const model = body.useSessionModel
		? (active?.model ??
			(
				await resolveSubagentModelForRun(narrator, userId, await lastServedProvider(narratorId), {
					signal,
				})
			).model)
		: body.model
			? resolveEffectiveModel(body.model)
			: undefined;
	if (model) {
		const queued = queueLiveCompactModel(narratorId, messageId, model, body.expectedAttempt);
		if (queued) return c.json({ ok: true, messageId, queued: true, ...queued });
	}
	if (isCompactInProgress(narratorId)) {
		return c.json({ ok: false, reason: "compact_in_progress" }, 409);
	}
	const detail = await narratorService.getCompactSummary(narratorId, messageId);
	if (
		!detail.canRetry ||
		(body.expectedAttempt && body.expectedAttempt !== detail.attempts.at(-1)?.attempt)
	) {
		return c.json({ ok: false, reason: "compact_not_retryable" }, 409);
	}
	const locale = await getUserLanguage(userId);
	const result = await retryFailedCompact(
		narratorId,
		locale,
		messageId,
		model,
		userId,
		detail.attempts.at(-1)?.attempt,
	);
	result.promise.catch((err) => {
		logger.error("Failed compact retry failed", {
			narratorId,
			messageId: result.messageId ?? messageId,
			requestedMessageId: messageId,
			model,
			error: String(err),
		});
	});
	return c.json(buildRetryFailedCompactResponse(messageId, result));
});

// Delete a compact message (undo compact)
narratorRoutes.delete("/:id/compact/:messageId", async (c) => {
	const narratorId = c.req.param("id");
	const messageId = c.req.param("messageId");
	const result = await narratorService.deleteCompactMessage(narratorId, messageId);
	broadcastToNarrator(narratorId, {
		type: "messages_deleted",
		narratorId,
		deletedMessageIds: [messageId],
	});
	broadcastToNarrator(narratorId, { type: "compact_done", narratorId });
	return c.json({ ok: true, ...result });
});

/**
 * Clear the way for an operation that rewrites this narrator's history.
 *
 * Editing history while the narrator's own loop is running is a genuine conflict:
 * the loop is still appending the very message and tool-call rows being removed. But
 * refusing was the wrong answer — the user asking to delete or roll back has already
 * decided this turn is not what they want, so making them press Stop first is a
 * detour through a state they do not care about. So the loop is interrupted on their
 * behalf and we wait for it to actually leave (an abort only takes effect at the next
 * await point; acting on the synchronous return would race its cleanup).
 *
 * A loop that will not stop within the budget is reported rather than silently
 * worked around: proceeding would interleave our deletion with its writes.
 *
 * Deliberately NOT checked here: whether something else is writing to the same
 * worktree. That check matched by path, so a different narrator or a background
 * subagent sharing the worktree made every deletion fail — including "delete
 * messages only", which touches no file at all. It was also redundant for the file
 * rollback, which restores file by file through the file-write queue and reports a
 * conflict only on the paths actually being restored. That is a precise answer where
 * this was a guess, so the guess is gone.
 */
async function prepareHistoryRewrite(narratorId: string): Promise<void> {
	if (!(await interruptAndWaitForIdle(narratorId))) {
		throw new ValidationError(
			"This narrator did not stop after being interrupted; try again in a moment",
		);
	}
}

/**
 * HTTP deletions only rewrite history. File restores must execute a reviewed plan
 * (rollback preview, or the single-block delete plan), and multi-block or
 * message-range deletions have no previewable plan, so they never restore files.
 */
function requireHistoryOnlyDeletion(historyOnly: boolean): void {
	if (!historyOnly)
		throw new AppError(
			"Deleting history does not restore files; send skipRevert or review a rollback preview",
			409,
			"REVERT_CONFIRMATION_REQUIRED",
		);
}

// === Operations addressed by block id (docs/BLOCK_STORAGE-DESIGN.md §5.5) ===
// Each target is a whole block: a tool block with every ledger attempt of its call, an
// input with its attachments, a reasoning run as the ids of all its blocks. They are the
// only routes that act on part of a message.

// Delete blocks.
narratorRoutes.delete("/:id/blocks", async (c) => {
	const narratorId = c.req.param("id");
	const { blockIds, skipRevert, scope } = deleteBlocksSchema.parse(await c.req.json());
	requireHistoryOnlyDeletion(
		await resolveNarratorMessageOnlyRevert(
			narratorId,
			skipRevert,
			skipRevert !== true && scope !== undefined,
		),
	);
	await prepareHistoryRewrite(narratorId);
	const result = await narratorService.deleteBlocks(narratorId, blockIds, {
		skipRevert: true,
		principal: narratorPrincipalOf(c),
		signal: c.req.raw.signal,
	});
	return c.json({ ok: true, ...result });
});

// Roll back to blocks: keep them whole, delete what follows the last (no re-run).
narratorRoutes.post("/:id/blocks/rollback", async (c) => {
	const id = c.req.param("id");
	const { blockIds, skipRevert, scope, revertPlan } = rollbackToBlocksSchema.parse(
		await c.req.json(),
	);
	const historyOnly = await resolveNarratorMessageOnlyRevert(
		id,
		skipRevert,
		!!revertPlan || (skipRevert !== true && scope !== undefined),
	);
	if (!historyOnly && !revertPlan)
		throw new AppError(
			"Review a fresh rollback preview before restoring files",
			409,
			"REVERT_CONFIRMATION_REQUIRED",
		);
	// The reviewed-plan executor is the local adapter, not the session default.
	if (revertPlan || !historyOnly) assertFileHistoryEnabledForDevice(localBackend.deviceId);
	if (!historyOnly) await assertWorkspaceHistoryRevertSupported(id);
	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	// As for the index route: the rollback discards the running turn it lands in.
	await prepareHistoryRewrite(id);
	if (narrator.status === "archived") await unarchiveAsCaller(c, id);
	const result = await rollbackToBlocks(id, blockIds, {
		revertPlan,
		skipRevert: historyOnly,
		principal: narratorPrincipalOf(c),
		signal: c.req.raw.signal,
		...(scope ? { scope } : {}),
	});
	return c.json(result);
});

// The file-restore plan of a block rollback or a tool block deletion.
narratorRoutes.post("/:id/blocks/revert-action-preview", async (c) => {
	const narratorId = c.req.param("id");
	const raw = await c.req.json().catch((error: unknown) => {
		if (!(error instanceof SyntaxError)) throw error;
		throw new ValidationError("Invalid preview JSON body");
	});
	const { action, blockIds, idempotencyKey, recoveryMode } = validRevertPreview(
		blockRevertActionPreviewSchema.safeParse(raw),
	);
	const targets = resolveBlockTargets(narratorId, blockIds);
	let boundary: { messageId: string; blockIndex: number };
	if (action === "delete_tool_block") {
		if (targets.length !== 1 || targets[0].kind !== "tool")
			throw new ValidationError("A tool block deletion names exactly one tool block");
		boundary = { messageId: targets[0].messageId, blockIndex: toolElementIndex(targets[0]) };
	} else boundary = lastTargetElement(targets);
	const result = await prepareLocalRevertAction(
		narratorPrincipalOf(c),
		narratorId,
		{ action, ...boundary, idempotencyKey, ...(recoveryMode ? { recoveryMode } : {}) },
		AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(60_000)]),
	);
	return revertPreviewJson(c, result);
});

// What rolling back to blocks would delete and restore (`?blockIds=a,b`).
narratorRoutes.get("/:id/blocks/rollback-preview", async (c) => {
	const narratorId = c.req.param("id");
	const blockIds = blockIdsSchema.parse((c.req.query("blockIds") ?? "").split(",").filter(Boolean));
	const boundary = lastTargetElement(resolveBlockTargets(narratorId, blockIds));
	return rollbackPreviewResponse(c, narratorId, boundary.messageId, boundary.blockIndex);
});

// One block in full; a tool block with its call's ledger detail.
narratorRoutes.get("/:id/blocks/:blockId", async (c) => {
	const id = c.req.param("id");
	const [target] = resolveBlockTargets(id, [c.req.param("blockId")]);
	const block = blockDetail(target);
	const toolCall =
		target.kind === "tool" && target.wireId
			? await narratorService.getToolCallDetail(id, target.wireId, { messageId: target.messageId })
			: null;
	return c.json({ block, ...(toolCall ? { toolCall } : {}) });
});

// What editing an input block and regenerating would delete and restore.
narratorRoutes.get("/:id/blocks/:blockId/edit-preview", async (c) => {
	const narratorId = c.req.param("id");
	const [target] = resolveBlockTargets(narratorId, [c.req.param("blockId")]);
	if (target.kind !== "input") throw new ValidationError("Only an input block is edited this way");
	return rollbackPreviewResponse(c, narratorId, target.messageId, null);
});

// The files deleting a tool block would roll back.
narratorRoutes.get("/:id/blocks/:blockId/delete-preview", async (c) => {
	const narratorId = c.req.param("id");
	const [target] = resolveBlockTargets(narratorId, [c.req.param("blockId")]);
	if (target.kind !== "tool" || !target.wireId) return notAToolUse(c);
	return toolBlockDeletePreviewResponse(c, narratorId, target.messageId, target.wireId);
});

// Edit an output block's text; the envelope's other blocks stay as they are.
narratorRoutes.post("/:id/blocks/:blockId/edit", async (c) => {
	const id = c.req.param("id");
	const { content } = editAssistantMessageSchema.parse(await c.req.json());
	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	if (narrator.status === "archived") await unarchiveAsCaller(c, id);
	return c.json(await editOutputBlock(id, c.req.param("blockId"), content, c.get("user").sub));
});

// Put an edited output block back to its text before its first edit.
narratorRoutes.post("/:id/blocks/:blockId/restore", async (c) => {
	const id = c.req.param("id");
	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	if (narrator.status === "archived") await unarchiveAsCaller(c, id);
	return c.json(await restoreOutputBlock(id, c.req.param("blockId")));
});

// Edit an input block and regenerate from it.
narratorRoutes.post("/:id/blocks/:blockId/edit-and-regenerate", async (c) => {
	const id = c.req.param("id");
	const [target] = resolveBlockTargets(id, [c.req.param("blockId")]);
	if (target.kind !== "input") throw new ValidationError("Only an input block is edited this way");
	return editAndRegenerateResponse(c, id, target.messageId);
});

// Re-execute a denied tool block.
narratorRoutes.post("/:id/blocks/:blockId/allow-retry", async (c) => {
	const id = c.req.param("id");
	const [target] = resolveBlockTargets(id, [c.req.param("blockId")]);
	if (target.kind !== "tool" || !target.wireId)
		throw new ValidationError("Only a tool block can be re-executed");
	return allowRetryResponse(c, id, target.wireId);
});

// Delete a message and all subsequent messages
narratorRoutes.delete("/:id/messages/:messageId", async (c) => {
	const narratorId = c.req.param("id");
	const messageId = c.req.param("messageId");
	const requestedSkipRevert = c.req.query("skipRevert");
	requireHistoryOnlyDeletion(
		await resolveNarratorMessageOnlyRevert(
			narratorId,
			requestedSkipRevert === undefined ? undefined : requestedSkipRevert === "1",
		),
	);
	await prepareHistoryRewrite(narratorId);
	const result = await narratorService.deleteMessage(narratorId, messageId, {
		skipRevert: true,
		principal: narratorPrincipalOf(c),
		signal: c.req.raw.signal,
	});
	return c.json({ ok: true, ...result });
});

// Dismiss a Dynamic Spec carryover display message after its action completes.
narratorRoutes.delete("/:id/spec-carryover-messages/:messageId", async (c) => {
	const narratorId = c.req.param("id");
	const messageId = c.req.param("messageId");
	await narratorService.dismissSpecCarryoverMessage(narratorId, messageId);
	broadcastToNarrator(narratorId, {
		type: "messages_deleted",
		narratorId,
		deletedMessageIds: [messageId],
	});
	return c.json({ ok: true, deletedMessageIds: [messageId] });
});

// Dismiss a working-directory recovery display message after continuation succeeds.
narratorRoutes.delete("/:id/cwd-recovery-messages/:messageId", async (c) => {
	const narratorId = c.req.param("id");
	const messageId = c.req.param("messageId");
	await narratorService.dismissCwdRecoveryMessage(narratorId, messageId);
	broadcastToNarrator(narratorId, {
		type: "messages_deleted",
		narratorId,
		deletedMessageIds: [messageId],
	});
	return c.json({ ok: true, deletedMessageIds: [messageId] });
});

// Dismiss the interrupt task-guard reminder message
narratorRoutes.delete("/:id/interrupt-task-guard-messages/:messageId", async (c) => {
	const narratorId = c.req.param("id");
	const messageId = c.req.param("messageId");
	await narratorService.dismissInterruptTaskGuardMessage(narratorId, messageId);
	broadcastToNarrator(narratorId, {
		type: "messages_deleted",
		narratorId,
		deletedMessageIds: [messageId],
	});
	return c.json({ ok: true, deletedMessageIds: [messageId] });
});

// Dismiss a single error system message
narratorRoutes.delete("/:id/error-messages/:messageId", async (c) => {
	const narratorId = c.req.param("id");
	const messageId = c.req.param("messageId");
	await narratorService.dismissErrorMessage(narratorId, messageId);
	broadcastToNarrator(narratorId, {
		type: "messages_deleted",
		narratorId,
		deletedMessageIds: [messageId],
	});
	return c.json({ ok: true, deletedMessageIds: [messageId] });
});

// Update a compact message summary
narratorRoutes.patch("/:id/compact/:messageId", async (c) => {
	const narratorId = c.req.param("id");
	const messageId = c.req.param("messageId");
	const { summary } = await c.req.json<{ summary?: unknown }>();
	if (!summary || typeof summary !== "string") throw new ValidationError("summary is required");
	// A summary shared with a fork is copied on write, so the edit may land on a new row:
	// re-measure that row, never the original the fork still owns.
	const editedMessageId = await narratorService.updateCompactSummary(
		narratorId,
		messageId,
		summary,
	);
	// An edited summary changes how much history the next request carries, and the editor
	// refetches the detail as soon as this responds: re-measure before answering, or the
	// client would read back the previous percentage.
	const locale = await getUserLanguage(c.get("user").sub);
	await refreshCompactContextPercentAfter(narratorId, editedMessageId, locale);
	return c.json({ ok: true, messageId: editedMessageId });
});

// Trigger manual compact
narratorRoutes.post("/:id/compact", async (c) => {
	const narratorId = c.req.param("id");
	await narratorService.getById(narratorId, undefined, { signal: c.req.raw.signal });
	const userId = c.get("user").sub;
	const locale = await getUserLanguage(userId);
	const body: { beforeMessageId?: string | null } = await c.req
		.json<{ beforeMessageId?: string | null }>()
		.catch(() => ({}));
	const beforeMessageId = body.beforeMessageId ?? undefined;

	if (isCompactInProgress(narratorId)) {
		return c.json({ ok: false, reason: "compact_in_progress" }, 409);
	}

	// Fire-and-forget — compact may take a while (AI summary generation).
	// compact_done / compact_failed are broadcast from doRunCustomCompact itself.
	runCustomCompact(narratorId, locale, beforeMessageId, { userId: c.get("user").sub }).catch(
		(err) => {
			logger.error("Manual compact failed", { narratorId, err: String(err) });
		},
	);
	return c.json({ ok: true });
});

// Cancel an in-progress compact — aborts the summary-model request and rolls
// back the placeholder marker. Rollback + WS broadcasts happen inside
// doRunCustomCompact's abort branch once the aborted request rejects.
narratorRoutes.post("/:id/compact/cancel", async (c) => {
	const narratorId = c.req.param("id");
	await narratorService.getById(narratorId, undefined, { signal: c.req.raw.signal });
	const cancelled = cancelCompact(narratorId);
	if (!cancelled) {
		return c.json({ ok: false, reason: "no_compact_in_progress" }, 409);
	}
	return c.json({ ok: true });
});

// Clear context — insert an empty compact marker so subsequent queries start fresh.
// When `beforeMessageId` is provided, the marker is positioned before that message
// (discarding earlier context up to that point); otherwise it is appended at the end.
narratorRoutes.post("/:id/clear-context", async (c) => {
	const narratorId = c.req.param("id");
	await narratorService.getById(narratorId, undefined, { signal: c.req.raw.signal });
	const body: { beforeMessageId?: string | null } = await c.req
		.json<{ beforeMessageId?: string | null }>()
		.catch(() => ({}));
	const beforeMessageId = body.beforeMessageId ?? undefined;
	const msg = beforeMessageId
		? await narratorService.clearContextBefore(narratorId, beforeMessageId)
		: await narratorService.clearContext(narratorId);
	resetActiveUpstreamSession(narratorId);
	broadcastToNarrator(narratorId, { type: "message", narratorId, message: msg });
	broadcastToNarrator(narratorId, { type: "compact_done", narratorId });
	// On a full context clear (no anchor), the Dynamic Spec tasks.json is left
	// intact. If tasks remain, surface a UI-only card so the user can clear the
	// tasks or reset the spec — mirroring the fork carryover card. Skipped for
	// "clear to here", where mid-conversation tasks are likely still in use.
	if (!beforeMessageId) {
		await narratorService.insertSpecClearedCarryoverCard(narratorId);
	}
	return c.json({ ok: true, messageId: msg.id });
});

// Create a plan compact message
narratorRoutes.post("/:id/plan", async (c) => {
	const narratorId = c.req.param("id");
	await narratorService.getById(narratorId, undefined, { signal: c.req.raw.signal });
	const { content } = await c.req.json<{ content?: unknown }>();
	if (!content || typeof content !== "string") throw new ValidationError("content is required");
	const msg = await narratorService.persistPlanMessage(narratorId, content);
	return c.json(msg);
});

// === Segment compact routes ===

// Trigger segment compact for selected messages
narratorRoutes.post("/:id/segment-compact", async (c) => {
	const narratorId = c.req.param("id");
	await narratorService.getById(narratorId, undefined, { signal: c.req.raw.signal });
	const userId = c.get("user").sub;
	const locale = await getUserLanguage(userId);
	const body = await c.req.json();
	const parsed = segmentCompactSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const { messageIds } = parsed.data;

	if (isCompactInProgress(narratorId)) {
		return c.json({ ok: false, reason: "compact_in_progress" }, 409);
	}

	runSegmentCompact(narratorId, locale, messageIds, c.get("user").sub).catch((err) => {
		logger.error("Segment compact failed", { narratorId, err: String(err) });
	});
	return c.json({ ok: true });
});

// Get segment compact summary
narratorRoutes.get("/:id/segment-compact/:messageId", async (c) => {
	const narratorId = c.req.param("id");
	const messageId = c.req.param("messageId");
	const signal = c.req.raw.signal;
	const detail = await narratorService
		.readSegmentCompactSummaryDetail(narratorId, messageId, signal)
		.finally(async () => {
			if (!signal.aborted) await requireNarratorGateAccess(c, narratorId, "read");
		});
	return c.json(detail);
});

// Delete segment compact (undo)
narratorRoutes.delete("/:id/segment-compact/:messageId", async (c) => {
	const narratorId = c.req.param("id");
	const messageId = c.req.param("messageId");
	await narratorService.deleteSegmentCompact(narratorId, messageId);
	broadcastToNarrator(narratorId, {
		type: "messages_deleted",
		narratorId,
		deletedMessageIds: [messageId],
	});
	broadcastToNarrator(narratorId, { type: "compact_done", narratorId });
	return c.json({ ok: true });
});

// Update segment compact summary
narratorRoutes.patch("/:id/segment-compact/:messageId", async (c) => {
	const narratorId = c.req.param("id");
	const messageId = c.req.param("messageId");
	const body = await c.req.json();
	const parsed = updateSegmentCompactSummarySchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	await narratorService.updateSegmentCompactSummary(narratorId, messageId, parsed.data.summary);
	return c.json({ ok: true });
});

// Interrupt active session
narratorRoutes.post("/:id/interrupt", async (c) => {
	const id = c.req.param("id");
	// Always try to abort any in-flight manual /bash command. These run outside
	// the agent loop (both the standalone /bash command with no active loop, and
	// the runBashFirst pre-prompt flow), so the loop-level abort below cannot
	// reach the underlying process on its own.
	let interrupted = interruptManualBash(id);
	if (interruptNarrator(id)) interrupted = true;
	if (!interrupted) {
		// A running child between turns may only be reachable through its task.
		const { cancelBackgroundTask } = await import("../services/narrator-subagent");
		interrupted = await cancelBackgroundTask(id);
	}
	// Repair an orphaned working row when neither a live turn nor a task could stop it.
	if (!interrupted) {
		const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
		if (narrator.status === "working" || narrator.status === "waiting") {
			await narratorService.updateStatus(id, "idle", { substatus: ["interrupted"] });
			interrupted = true;
		}
	}

	// The ordinary Stop route remains fire-and-forget for compatibility. The
	// interrupt-and-insert composer path opts into waiting so the loop's complete
	// finalizer (including interrupt_task_guard persistence) finishes before the
	// replacement user message is accepted.
	if (c.req.query("waitForIdle") === "1") {
		// The narrator may have become idle between the UI's active-state check
		// and this request. That is already a safe boundary for replacement input.
		if (!interrupted) return c.json({ interrupted: false, settled: true });
		const settled = await interruptAndWaitForIdle(id);
		if (!settled) return c.json({ interrupted: true, settled: false }, 409);
		return c.json({ interrupted: true, settled: true });
	}
	return c.json({ interrupted });
});

// Adopt a running Bash execution without interrupting or respawning it.
// The narrator write-access gate above also covers this tool-specific route.
narratorRoutes.post("/:id/tools/:toolUseId/detach", async (c) => {
	const { detachBashProcess } = await import("../lib/agent/tools/bash");
	const detached = await detachBashProcess(c.req.param("toolUseId"), c.req.param("id"));
	if (!detached) {
		return c.json({ error: "Bash is not running in foreground mode" }, 409);
	}
	return c.json({ detached: true, ...detached });
});

// User left the narrator page — reset interrupted status to idle
narratorRoutes.post("/:id/leave", async (c) => {
	const id = c.req.param("id");
	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	if (narrator?.substatus?.includes("interrupted")) {
		await narratorService.updateStatus(id, "idle", { substatus: [] });
	}
	return c.json({ ok: true });
});

// List execution devices visible to this narrator and its current session default.
narratorRoutes.get("/:id/execution-devices", async (c) => {
	return c.json(await getNarratorExecutionDeviceState(c.req.param("id")));
});

/**
 * Browse one level of a device's filesystem, for the permission-rule path picker.
 *
 * /api/devices is admin-only because remote executors grant file and command
 * execution on other machines, and `allowRoots` defaults to empty (unrestricted),
 * so a raw `fs.list` can walk a device's whole filesystem. Device visibility to a
 * narrator is NOT a substitute for that gate: any logged-in user can name any
 * narratorId here, and narrator visibility is per-project, not per-caller. So the
 * previous "the narrator could already execute there anyway" argument does not
 * transfer to the *caller* of this endpoint.
 *
 * The authorization actually enforced below:
 *  - admins get the same reach as /api/devices/:id/browse (no extra restriction);
 *  - every other session is confined to directories that are already reachable
 *    without this endpoint — the device's own declared workspace root (defaultCwd,
 *    which the picker opens at and which the narrator's tools use as their cwd) and
 *    any directory covered by an enabled directory rule scoped to this device. Rule
 *    paths are readable through /:id/whitelist-dirs and /:id/blacklist-dirs, and the
 *    workspace root is readable through /:id/execution-devices, so listing inside
 *    them reveals no path a non-admin caller could not already reach.
 * Anything outside that set is refused with one normalized message, so a non-admin
 * cannot use hit/miss responses to probe for directories.
 */
export const DEVICE_BROWSE_FORBIDDEN_MESSAGE =
	"Path is outside this narrator's device rules; only administrators may browse arbitrary device paths";

/**
 * Whether a non-admin caller may list `requestedPath` on `deviceId`.
 *
 * Containment (not equality) is intentional: the picker drills down from a root,
 * and every descendant of an allowed root is already within the narrator's own
 * declared scope. Blacklist rules count as anchors too — they are user-authored
 * paths on this device that the caller can already read back, and denying browse
 * inside them would make blacklists impossible to edit through the picker.
 */
export function isDeviceBrowsePathWithinNarratorScope(input: {
	requestedPath: string;
	pathFlavor: PathFlavor;
	defaultCwd: string | null;
	rules: readonly { path: string; pathFlavor: PathFlavor; enabled: boolean }[];
}): boolean {
	// normalizePathKey (not identityKey) because pathKeyContains compares
	// "/"-separated keys, which is exactly the form rule.pathKey is stored in.
	const toKey = (path: string) => normalizePathKey(path, input.pathFlavor);
	const requestedKey = toKey(input.requestedPath);
	const anchors: string[] = [];
	if (input.defaultCwd?.trim()) anchors.push(input.defaultCwd.trim());
	for (const rule of input.rules) {
		if (!rule.enabled || rule.pathFlavor !== input.pathFlavor) continue;
		anchors.push(rule.path);
	}
	return anchors.some((anchor) => {
		try {
			return pathKeyContains(toKey(anchor), requestedKey, input.pathFlavor);
		} catch {
			// A malformed stored rule must never widen or crash the check.
			return false;
		}
	});
}

/**
 * Canonical counterpart to the cheap lexical preflight above. Both are required:
 * lexical containment rejects obvious escapes without any device RPC, while the
 * device-resolved paths catch symlinks and Windows junctions before `fs.list`.
 * Missing canonical support, malformed responses and unreadable roots fail closed.
 */
export async function isRemoteDeviceBrowsePathWithinNarratorScope(
	input: {
		deviceId: string;
		target: ReturnType<typeof resolveRemoteBrowseTarget>;
		defaultCwd: string | null;
		rules: readonly { path: string; pathFlavor: PathFlavor; enabled: boolean }[];
	},
	resolvePath: (deviceId: string, path: string) => Promise<string> = resolveRemoteBrowsePath,
): Promise<boolean> {
	if (
		!isDeviceBrowsePathWithinNarratorScope({
			requestedPath: input.target.path,
			pathFlavor: input.target.pathFlavor,
			defaultCwd: input.defaultCwd,
			rules: input.rules,
		})
	) {
		return false;
	}

	let resolvedTarget: string;
	try {
		resolvedTarget = await resolvePath(input.deviceId, input.target.path);
	} catch {
		return false;
	}
	const anchors = [
		...(input.defaultCwd?.trim() ? [input.defaultCwd.trim()] : []),
		...input.rules
			.filter((rule) => rule.enabled && rule.pathFlavor === input.target.pathFlavor)
			.map((rule) => rule.path),
	];
	for (const anchor of anchors) {
		try {
			const resolvedAnchor = await resolvePath(input.deviceId, anchor);
			if (
				isDeviceBrowsePathWithinNarratorScope({
					requestedPath: resolvedTarget,
					pathFlavor: input.target.pathFlavor,
					defaultCwd: resolvedAnchor,
					rules: [],
				})
			) {
				return true;
			}
		} catch {
			// One malformed or disappearing rule must not authorize the target, but it
			// also need not disable another independent valid root.
		}
	}
	return false;
}

narratorRoutes.get("/:id/device-browse", async (c) => {
	const narratorId = c.req.param("id");
	const deviceId = c.req.query("deviceId");
	if (!deviceId) throw new ValidationError("deviceId is required");
	const parsed = deviceBrowseQuerySchema.safeParse({
		path: c.req.query("path") || undefined,
		showHidden: c.req.query("showHidden") === "1",
	});
	if (!parsed.success) throw new ValidationError(parsed.error.message);

	const state = await getNarratorExecutionDeviceState(narratorId);
	if (!state.devices.some((device) => device.id === deviceId)) {
		throw new ValidationError(`Device ${deviceId} is not available to this narrator`);
	}

	// Admins already hold the unrestricted /api/devices browse capability, so
	// re-deriving a narrower scope for them would only break the admin picker.
	const isAdmin = c.get("user").role === "admin";
	if (!isAdmin) {
		// Resolve the target the way the listing itself will, then decide. Doing this
		// before the fs.list RPC means a refused path never reaches the device.
		let target: ReturnType<typeof resolveRemoteBrowseTarget>;
		try {
			target = resolveRemoteBrowseTarget(deviceId, parsed.data.path);
		} catch (err) {
			throw new ValidationError(err instanceof Error ? err.message : String(err));
		}
		const rules = await permissionRuleService.listNarratorRules(narratorId);
		const deviceRules = [...rules.directoryWhitelist, ...rules.directoryBlacklist].filter(
			(rule) => rule.selector.kind === "device" && rule.selector.deviceId === deviceId,
		);
		const allowed = await isRemoteDeviceBrowsePathWithinNarratorScope({
			deviceId,
			target,
			defaultCwd: target.defaultCwd,
			rules: deviceRules,
		});
		if (!allowed) throw new AppError(DEVICE_BROWSE_FORBIDDEN_MESSAGE, 403, "FORBIDDEN");
	}

	try {
		return c.json(
			await browseRemoteDirectory(deviceId, parsed.data.path, {
				showHidden: parsed.data.showHidden,
			}),
		);
	} catch (err) {
		// Offline devices, missing dirs and remote permission errors are all
		// user-correctable input problems, not server faults. The message names the
		// remote absolute path and device id, which is why it is only safe to return
		// after the authorization check above.
		throw new ValidationError(err instanceof Error ? err.message : String(err));
	}
});

// Change the session default execution target. null/"local" selects the server.
narratorRoutes.patch("/:id/default-device", async (c) => {
	const body = (await c.req.json()) as unknown;
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		throw new ValidationError("Request body must be an object");
	}
	const value = (body as Record<string, unknown>).deviceId;
	if (value !== null && value !== undefined && typeof value !== "string") {
		throw new ValidationError("deviceId must be a string or null");
	}
	return c.json(
		await setNarratorDefaultDevice(c.req.param("id"), value ?? null, {
			origin: "http",
			userId: c.get("user").sub,
		}),
	);
});

// Which of MY git identities this narrator commits under. Personal by design:
// several people driving one narrator each keep their own pick, so both routes
// act on the caller's row only — another user's pick is never returned, and its
// identity id is not selectable from here.
narratorRoutes.get("/:id/git-identity", async (c) => {
	const userId = c.get("user").sub;
	const narratorId = c.req.param("id");
	// 会话自己没有 pick 时先跟它所在的侧栏文件夹，子代理再跟父会话：UI 要说清跟的是哪一条身份。
	const [identities, selectedId, folderSelectedId, parentSelectedId] = await Promise.all([
		listUserGitIdentities(userId),
		getNarratorGitIdentityPick(userId, narratorId),
		getNarratorFolderGitIdentityPick(userId, narratorId),
		getParentGitIdentityPick(userId, narratorId),
	]);
	return c.json({ identities, selectedId, folderSelectedId, parentSelectedId });
});

narratorRoutes.put("/:id/git-identity", async (c) => {
	const parsed = setNarratorGitIdentitySchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const userId = c.get("user").sub;
	await setNarratorGitIdentityPick(userId, c.req.param("id"), parsed.data.identityId);
	return c.json({ ok: true });
});

// Update model
narratorRoutes.patch("/:id/model", async (c) => {
	const id = c.req.param("id");
	const parsed = updateNarratorModelSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	if (parsed.data.model === FOLLOW_PARENT_MODEL) {
		// Following is relative to the registered source, whatever created the session.
		if (!policySourceIdOf(narrator)) {
			throw new ValidationError("Only a narrator with a registered source can follow its model");
		}
		await resolveSubagentModelForRun(
			{ ...narrator, model: FOLLOW_PARENT_MODEL },
			c.get("user").sub,
			undefined,
			{ signal: c.req.raw.signal },
		);
	}
	const model = normalizeAutoModelValueForSave(parsed.data.model);
	await narratorService.updateModel(id, model, { pickedBy: "user" });
	await updateNarratorModel(id, model);
	return c.json({ ok: true });
});

// Update permission mode
narratorRoutes.patch("/:id/permission-mode", async (c) => {
	const id = c.req.param("id");
	const { permissionMode } = await c.req.json<{ permissionMode?: unknown }>();
	if (!isPermissionMode(permissionMode)) {
		throw new ValidationError(`permissionMode must be one of: ${PERMISSION_MODES.join(", ")}`);
	}
	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });

	// Ask-in-passing narrators are locked to readOnly until promoted
	if (hasTrait(parseTraits(narrator.traits), "ask-in-passing")) {
		throw new ValidationError(
			"Cannot change permission mode of an ask-in-passing narrator. Use promote to unlock.",
		);
	}

	await narratorService.updatePermissionMode(id, permissionMode);
	await updateNarratorPermissionMode(id, permissionMode);

	// When switching to bypassPermissions, re-run pending permission requests for
	// this narrator and its subagents. Do not blindly approve: the normal pipeline
	// must still detect fatal/blacklisted/dangerous operations and trigger danger reflection.
	if (permissionMode === "bypassPermissions") {
		// 强制宽松规划，忽略用户默认宽松设置，防止后续计划模式阻塞。
		if (!narrator.relaxedPlan) {
			broadcastToNarrator(id, {
				type: "relaxed_plan_changed",
				narratorId: id,
				relaxedPlan: true,
			});
		}
		reprocessAllPendingPermissions(id);
	} else {
		recheckPendingRuleRequests(id);
	}

	return c.json({ ok: true });
});

// Enter plan mode as a narrator trait (not a permission mode)
narratorRoutes.post("/:id/plan-mode/enter", async (c) => {
	const id = c.req.param("id");
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	const planState = await enterNarratorPlanMode(id);
	const active = activeNarrators.get(id);
	if (active) {
		active._planFileId = planState.planFileId;
		active._planFilePath = planState.planFilePath;
		active._previousPermissionMode = planState.previousPermissionMode;
	}
	if (planState.relaxedPlanChanged) {
		broadcastToNarrator(id, {
			type: "relaxed_plan_changed",
			narratorId: id,
			relaxedPlan: true,
		});
	}
	if (planState.wasPlanMode) {
		// Already in plan mode, so nothing changed and there is nothing to announce. The
		// live override is deliberately NOT written here: whichever path turned plan mode
		// on (this route earlier, or the model's own EnterPlanMode) already set it, and
		// writing it on a no-op would pair a live override with no rebuild request.
		return c.json({ ok: true, planMode: true, traits: publicTraitsResponse(planState.traits) });
	}

	if (active) {
		// A running pass froze `planMode`/`relaxedPlan` into its AgentConfig before this
		// toggle. These live values are what its getters read, so the tool-description
		// override and the relaxed-plan checks switch over without waiting for the next
		// pass. Set only past the no-op return above, so every live override written here
		// is paired with the rebuild request below.
		active._planModeLive = true;
		active._relaxedPlanLive = planState.relaxedPlan;
	}

	const userId = c.get("user").sub;
	const locale = await getUserLanguage(userId);
	const toolUseId = `toolu_manual_${generateShortId()}`;
	const msg = await narratorService.persistAssistantMessage(id, {
		uuid: randomUUID(),
		session_id: randomUUID(),
		parent_tool_use_id: null,
		message: {
			content: [
				{
					type: "tool_use",
					id: toolUseId,
					name: "EnterPlanMode",
					input: {},
				},
			],
		},
	});
	const manualToolCall = await readQueryFirst(
		db.query.narratorToolCalls.findMany({
			limit: 1,
			where: and(
				eq(narratorToolCalls.messageId, msg.id),
				eq(narratorToolCalls.narratorId, id),
				eq(narratorToolCalls.toolUseId, toolUseId),
			),
			columns: { id: true },
		}),
		narratorSurfaceReadOptions({ signal: c.req.raw.signal }),
	);
	if (!manualToolCall) throw new Error("Manual plan-mode message has no persisted tool row");
	// An outline session plans in the outline (outline P2 PR 8): its plan root is made or resumed
	// now, and the result names it instead of a plan file.
	const { enterOutlinePlanMode } = await import("../services/outline-plan-mode");
	const outline = await enterOutlinePlanMode({
		narratorId: id,
		userId,
		input: {},
		locale: locale as Locale,
		toolCallId: manualToolCall.id,
		messageId: msg.id,
	}).catch((error: unknown) => {
		logger.warn("Outline plan root could not be made on the plan-mode switch", {
			narratorId: id,
			error: String(error),
		});
		return null;
	});
	await narratorService.updateToolCallResult(
		toolUseId,
		{
			output:
				outline?.output ??
				getToolMessageWithParams("enterPlanModeOutputWithPath", locale as Locale, {
					planFilePath: planState.planFilePath ?? buildPlanFileRelPath("<id>"),
				}),
			status: "success",
			// The following message broadcast already accounts for this persisted tool state.
			bumpMessageVersion: false,
		},
		msg.id,
		manualToolCall.id,
	);
	const fullMsg = fillBody(
		await db.query.narratorMessages.findFirst({
			where: eq(narratorMessages.id, msg.id),
			...bodyColumns(),
			with: { toolCalls: messageToolCallsQueryOptions() },
		}),
	);
	if (fullMsg) {
		broadcastToNarrator(id, {
			type: "message",
			narratorId: id,
			message: { ...fullMsg, seq: msg.seq },
		});
	}

	// Make the running loop pick all of this up at its next turn boundary.
	//
	// Two things are stale in a pass that started before this toggle, and one rebuild fixes
	// both: the system prompt (which is where the plan-mode reminder lives, fixed at pass
	// start) and the in-memory history (built before the rows above existed). Because the
	// rebuild re-reads history from the DB, the EnterPlanMode tool call and its result —
	// which already state the designated plan file and the next steps — reach the model as
	// its own turn. No separate notification is needed, and inventing a user message to
	// carry one would put words in the user's mouth.
	requestPlanModePromptRebuild(id);

	broadcastToNarrator(id, {
		type: "plan_mode_changed",
		narratorId: id,
		planMode: true,
		traits: publicTraitsResponse(planState.traits),
	});
	return c.json({ ok: true, planMode: true, traits: publicTraitsResponse(planState.traits) });
});

// Cancel plan mode trait without changing the narrator's permission policy.
narratorRoutes.post("/:id/plan-mode/exit", async (c) => {
	const id = c.req.param("id");
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	const userId = c.get("user").sub;
	const locale = (await getUserLanguage(userId)) as Locale;
	const message = getToolMessage("planModeCancelled", locale);
	const cancelledPermissions = await cancelPendingExitPlanMode(id, message);
	const planState = await exitNarratorPlanMode(id);
	// An outline session's unapproved plan stays planning (never executed); an empty one goes
	// (outline P2 PR 8, D48 Q3).
	if (planState.wasPlanMode) {
		const { cancelOutlinePlanMode } = await import("../services/outline-plan-mode");
		await cancelOutlinePlanMode(id, userId);
	}
	const active = activeNarrators.get(id);
	if (active) {
		active._planFileId = undefined;
		active._planFilePath = undefined;
		active._previousPermissionMode = undefined;
	}
	planModeAskedOnce.delete(id);

	if (!planState.wasPlanMode && cancelledPermissions === 0) {
		// Nothing was in plan mode and no permission was cancelled, so this changed
		// nothing. Same reason as the enter route for not writing the live override on a
		// no-op: `false` would shadow a model-driven EnterPlanMode later in the same pass.
		return c.json({ ok: true, planMode: false, traits: publicTraitsResponse(planState.traits) });
	}

	if (active) {
		// Symmetric to the enter route: a running pass froze `planMode: true`, so its getter
		// needs the live value to release the tool-description override.
		active._planModeLive = false;
		// Left undefined rather than false: exiting plan mode must not change the user's
		// permission policy, so relaxed-plan falls back to the narrator's own DB value.
		active._relaxedPlanLive = undefined;
	}

	const msg = await narratorService.persistSystemMessage(id, message, undefined, userId);
	broadcastToNarrator(id, {
		type: "message",
		narratorId: id,
		message: msg,
	});

	// Same reason as the enter route: the row above is invisible to a pass whose history was
	// built before it, and the stale prompt still carries the plan-mode constraint. The
	// rebuild delivers the constraint-free prompt and brings that row in with it.
	requestPlanModePromptRebuild(id);

	broadcastToNarrator(id, {
		type: "plan_mode_changed",
		narratorId: id,
		planMode: false,
		traits: publicTraitsResponse(planState.traits),
	});
	return c.json({
		ok: true,
		planMode: false,
		traits: publicTraitsResponse(planState.traits),
		cancelledPermissions,
	});
});

// Update reasoning effort
narratorRoutes.patch("/:id/reasoning-effort", async (c) => {
	const id = c.req.param("id");
	const { reasoningEffort } = await c.req.json<{ reasoningEffort?: ReasoningEffort | null }>();
	const validEfforts: readonly ReasoningEffort[] = [
		"none",
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	];
	if (
		reasoningEffort !== null &&
		reasoningEffort !== undefined &&
		!validEfforts.includes(reasoningEffort)
	) {
		throw new ValidationError(`reasoningEffort must be one of: ${validEfforts.join(", ")} or null`);
	}
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal }); // ensure exists
	await narratorService.updateReasoningEffort(id, reasoningEffort ?? null);
	updateNarratorReasoningEffort(id, reasoningEffort ?? null);
	return c.json({ ok: true });
});

// Update fast mode (a legacy boolean is still accepted)
narratorRoutes.patch("/:id/fast-mode", async (c) => {
	const id = c.req.param("id");
	const parsed = updateNarratorFastModeSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const override = fastModeOverrideFromLegacyInput(
		parsed.data.fastModeOverride,
		parsed.data.fastMode,
	);
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal }); // ensure exists
	await narratorService.updateFastModeOverride(id, override);
	const fastMode = await resolveNarratorFastMode(id, { signal: c.req.raw.signal });
	return c.json({
		ok: true,
		fastModeOverride: override,
		fastMode: fastMode.effectiveFastMode,
		...fastMode,
	});
});

// Update relaxed plan toggle
narratorRoutes.patch("/:id/relaxed-plan", async (c) => {
	const id = c.req.param("id");
	const { relaxedPlan } = await c.req.json<{ relaxedPlan?: unknown }>();
	if (typeof relaxedPlan !== "boolean") {
		throw new ValidationError("relaxedPlan must be a boolean");
	}
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal }); // ensure exists
	const effectiveRelaxedPlan = await narratorService.updateRelaxedPlan(id, relaxedPlan);
	broadcastToNarrator(id, {
		type: "relaxed_plan_changed",
		narratorId: id,
		relaxedPlan: effectiveRelaxedPlan,
	});
	return c.json({ ok: true, relaxedPlan: effectiveRelaxedPlan });
});

// Update per-session reflection overrides
narratorRoutes.patch("/:id/reflection-overrides", async (c) => {
	const id = c.req.param("id");
	const body = (await c.req.json()) as unknown;
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		throw new ValidationError("Request body must be an object");
	}
	const input = body as Record<string, unknown>;
	const updates: {
		planReflectionAutoApproveOverride?: BooleanOverride;
		dangerReflectionOverride?: DangerReflectionOverride;
		questionReflectionOverride?: BooleanOverride;
		compactUsePrimaryModelOverride?: BooleanOverride;
		codeModeOverride?: BooleanOverride;
		autoContinuationOverride?: AutoContinuationOverride;
		tasksReminderIntervalOverride?: number | null;
	} = {};
	if (Object.hasOwn(input, "planReflectionAutoApproveOverride")) {
		updates.planReflectionAutoApproveOverride = parseBooleanOverride(
			input.planReflectionAutoApproveOverride,
			"planReflectionAutoApproveOverride",
		);
	}
	if (Object.hasOwn(input, "questionReflectionOverride")) {
		updates.questionReflectionOverride = parseBooleanOverride(
			input.questionReflectionOverride,
			"questionReflectionOverride",
		);
	}
	if (Object.hasOwn(input, "compactUsePrimaryModelOverride")) {
		updates.compactUsePrimaryModelOverride = parseBooleanOverride(
			input.compactUsePrimaryModelOverride,
			"compactUsePrimaryModelOverride",
		);
	}
	if (Object.hasOwn(input, "codeModeOverride")) {
		updates.codeModeOverride = parseBooleanOverride(input.codeModeOverride, "codeModeOverride");
	}
	if (Object.hasOwn(input, "dangerReflectionOverride")) {
		updates.dangerReflectionOverride = parseDangerReflectionOverride(
			input.dangerReflectionOverride,
			"dangerReflectionOverride",
		);
	}
	if (Object.hasOwn(input, "autoContinuationOverride")) {
		updates.autoContinuationOverride = parseAutoContinuationOverride(
			input.autoContinuationOverride,
			"autoContinuationOverride",
		);
	}
	if (Object.hasOwn(input, "tasksReminderIntervalOverride")) {
		const raw = input.tasksReminderIntervalOverride;
		if (raw === null) {
			updates.tasksReminderIntervalOverride = null;
		} else if (
			typeof raw === "number" &&
			Number.isInteger(raw) &&
			raw >= -1 &&
			raw <= 1000 &&
			!(raw >= 0 && raw <= 4)
		) {
			updates.tasksReminderIntervalOverride = raw;
		} else {
			throw new ValidationError(
				"tasksReminderIntervalOverride must be null, -1, or an integer between 5 and 1000",
			);
		}
	}
	if (
		!updates.planReflectionAutoApproveOverride &&
		!updates.questionReflectionOverride &&
		!updates.compactUsePrimaryModelOverride &&
		!updates.codeModeOverride &&
		!updates.dangerReflectionOverride &&
		!updates.autoContinuationOverride &&
		!Object.hasOwn(updates, "tasksReminderIntervalOverride")
	) {
		throw new ValidationError("At least one override must be provided");
	}
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	await narratorService.updateReflectionOverrides(id, updates);
	broadcastToNarrator(id, { type: "reflection_overrides_changed", narratorId: id, ...updates });
	if (updates.codeModeOverride && resolveCodeMode(updates.codeModeOverride)) {
		const user = c.get("user");
		const { requestToolDeclarationRebaseline } = await import("../services/tool-loading-service");
		await requestToolDeclarationRebaseline(
			id,
			SCRIPT_TOOL_NAME,
			await getUserLanguage(user.sub),
		).catch((error) =>
			// Without it the tool is declared at the next compaction instead.
			logger.warn("Could not ask for the Script tool to be declared", {
				narratorId: id,
				error: String(error),
			}),
		);
	}
	// A plan that blocked earlier did so because this switch was off, and only a review can
	// release it without a click: turning it on is this session asking for exactly that.
	// Fire-and-forget — a review takes minutes and must not hold the settings write open.
	if (updates.planReflectionAutoApproveOverride === "on") {
		// Whoever turned the switch on must still be allowed to drive this session when a review's
		// verdict lands, minutes later.
		const principal = narratorPrincipalOf(c);
		startAutomaticPlanReflectionForNarrator(id, {
			assertStillAllowed: async () => {
				await loadNarratorForAccess(id, principal, "write");
			},
		});
	}
	return c.json({ ok: true });
});

// Update per-narrator behavior-fence injection settings (interval + tasks-attach override)
narratorRoutes.patch("/:id/behavior-fence", async (c) => {
	const id = c.req.param("id");
	const body = (await c.req.json()) as unknown;
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		throw new ValidationError("Request body must be an object");
	}
	const input = body as Record<string, unknown>;
	const updates: {
		behaviorFenceIntervalOverride?: number | null;
		behaviorFenceAttachOverride?: BooleanOverride;
	} = {};
	if (Object.hasOwn(input, "behaviorFenceIntervalOverride")) {
		const raw = input.behaviorFenceIntervalOverride;
		if (raw === null) {
			updates.behaviorFenceIntervalOverride = null;
		} else if (
			typeof raw === "number" &&
			Number.isInteger(raw) &&
			raw >= -1 &&
			raw <= 1000 &&
			!(raw >= 0 && raw <= 4)
		) {
			updates.behaviorFenceIntervalOverride = raw;
		} else {
			throw new ValidationError(
				"behaviorFenceIntervalOverride must be null, -1, or an integer between 5 and 1000",
			);
		}
	}
	if (Object.hasOwn(input, "behaviorFenceAttachOverride")) {
		updates.behaviorFenceAttachOverride = parseBooleanOverride(
			input.behaviorFenceAttachOverride,
			"behaviorFenceAttachOverride",
		);
	}
	if (
		!Object.hasOwn(updates, "behaviorFenceIntervalOverride") &&
		!updates.behaviorFenceAttachOverride
	) {
		throw new ValidationError("At least one behavior-fence setting must be provided");
	}
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	await narratorService.updateBehaviorFenceSettings(id, updates);
	broadcastToNarrator(id, { type: "behavior_fence_settings_changed", narratorId: id, ...updates });
	return c.json({ ok: true });
});

// Update narrator title
narratorRoutes.patch("/:id/title", async (c) => {
	const id = c.req.param("id");
	const parsed = updateNarratorTitleSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	await persistTitle(id, parsed.data.title);
	return c.json({ ok: true, title: parsed.data.title });
});

// Assign, change, or clear a narrator's @handle (named narrator). null clears it.
narratorRoutes.patch("/:id/handle", async (c) => {
	const id = c.req.param("id");
	const parsed = updateNarratorHandleSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const updated = await narratorService.setHandle(id, parsed.data.handle, {
		signal: c.req.raw.signal,
	});
	return c.json(publicNarratorResponse(updated));
});

narratorRoutes.route("/", narratorWorkspaceContextRoutes);
narratorRoutes.route("/", narratorManualResourceRoutes);
narratorRoutes.get("/:id/permission-rule-requests", async (c) => {
	const { listPermissionRuleRequests } =
		await import("../services/permission-rule-request-service");
	return c.json(await listPermissionRuleRequests(c.req.param("id"), c.req.query()));
});

// Regenerate narrator title via AI
narratorRoutes.post("/:id/generate-title", async (c) => {
	const id = c.req.param("id");
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	const userId = c.get("user").sub;
	const locale = await getUserLanguage(userId);
	const title = await generateTitle(id, locale, userId);
	await persistTitle(id, title);
	return c.json({ title });
});

// Archive narrator
narratorRoutes.patch("/:id/archive", async (c) => {
	const archivedChildIds = await transitionNarratorArchiveGroup(
		narratorPrincipalOf(c),
		c.req.param("id"),
		"archived",
	);
	return c.json({ ok: true, archivedChildIds });
});

// Unarchive narrator
narratorRoutes.patch("/:id/unarchive", async (c) => {
	await transitionNarratorArchiveGroup(narratorPrincipalOf(c), c.req.param("id"), "idle");
	return c.json({ ok: true });
});

// Delete narrator (must be archived)
narratorRoutes.delete("/:id", async (c) => {
	const id = c.req.param("id");
	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	if (narrator.status !== "archived") {
		throw new ValidationError("Only archived narrators can be deleted");
	}
	if (isNarratorActive(id)) closeNarrator(id);
	await narratorService.remove(id);
	return c.json({ ok: true });
});

// Mark narrator as read (clear unread substatus)
// Error sessions are preserved because only unread substatus can transition.
narratorRoutes.patch("/:id/mark-read", async (c) => {
	const id = c.req.param("id");
	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	const currentSubstatus = parseSubstatus(narrator.substatus);
	if (narrator.status === "idle" && currentSubstatus.includes("unread") && !narrator.errorMessage) {
		// Only remove the unread tag. Other tags (e.g. compacting/suspended)
		// can coexist with unread and must not be clobbered by a read acknowledgement.
		const finishedSubagent =
			(narrator.type === "subagent" || isSubagentVariant(narrator.variant ?? "")) &&
			!currentSubstatus.includes("interrupted") &&
			!currentSubstatus.includes("error");
		// A subagent's parent still needs to know that its last turn finished well: the task row
		// may hold an earlier failure (see `resolveBackgroundTaskEffectiveStatus`). The next turn
		// clears the tag like any other.
		await narratorService.removeSubstatus(id, "unread", {
			replaceWith: finishedSubagent ? "completed" : undefined,
		});
	}
	return c.json({ ok: true });
});

// Fork: create a new standalone narrator containing only the specified messages
narratorRoutes.post("/:id/fork-messages", async (c) => {
	const id = c.req.param("id");
	const body = await c.req.json();
	const { forkFromMessagesSchema } = await import("../lib/validators");
	const parsed = forkFromMessagesSchema.parse(body);
	const newNarrator = await narratorService.forkFromMessages(id, parsed.messageIds, {
		title: parsed.title,
	});
	return c.json(publicNarratorResponse(newNarrator), 201);
});

// Ordinary fork always creates an independent narrator.
narratorRoutes.post("/:id/fork", async (c) => {
	const id = c.req.param("id");
	const body = await c.req.json();
	if (
		body &&
		typeof body === "object" &&
		["worktreeSource", "commitSha"].some((key) => Object.hasOwn(body, key))
	)
		throw new ValidationError(
			"worktreeSource and commitSha are unsupported by ordinary narrator forks",
			"NARRATOR_WORKTREE_FORK_UNSUPPORTED",
		);
	const parsed = forkNarratorSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const newNarrator = await narratorService.forkNarrator(id, parsed.data.forkMessageUuid ?? null, {
		title: parsed.data.title,
		userId: c.get("user").sub,
		inheritMode: parsed.data.inheritMode ?? "full",
		forkMessageId: parsed.data.forkMessageId,
	});
	return c.json(publicNarratorResponse(newNarrator), 201);
});

// Extract a subagent into an independent primary narrator (not fork — control-plane promotion)
narratorRoutes.post("/:id/extract-primary", async (c) => {
	const id = c.req.param("id");
	const body = await c.req.json().catch(() => ({}));
	const { extractPrimarySchema } = await import("../lib/validators");
	const parsed = extractPrimarySchema.parse(body ?? {});
	const newNarrator = await narratorService.extractSubagentToPrimary(id, {
		signal: c.req.raw.signal,
		title: parsed.title,
		inheritMode: parsed.inheritMode ?? "full",
		locale: parsed.locale ?? "en",
	});
	return c.json({ type: "extracted", narrator: publicNarratorResponse(newNarrator) }, 201);
});

// === Ask in passing ===

type AskInPassingPendingBlock = {
	type: "ask_in_passing";
	status: "pending";
	sourceMessageId?: string;
	sourceMessageUuid?: string | null;
};

const ASK_IN_PASSING_CONTENT_PREFIX = "[Ask in passing]";

function buildAskInPassingContentText(question?: string): string {
	const trimmedQuestion = question?.trim();
	return trimmedQuestion
		? `${ASK_IN_PASSING_CONTENT_PREFIX} ${trimmedQuestion}`
		: ASK_IN_PASSING_CONTENT_PREFIX;
}

function getAskInPassingPendingBlock(
	message: { role: string; contentJson: unknown } | null | undefined,
): AskInPassingPendingBlock | null {
	if (!message || message.role !== "system" || !Array.isArray(message.contentJson)) {
		return null;
	}

	for (const block of message.contentJson) {
		if (!block || typeof block !== "object") continue;
		const candidate = block as Record<string, unknown>;
		if (candidate.type === "ask_in_passing" && candidate.status === "pending") {
			return candidate as AskInPassingPendingBlock;
		}
	}

	return null;
}

/** 模型资料弹窗的入口：当前用户这个模型有没有舱。 */
narratorRoutes.get("/modeltrace/lookup", async (c) => {
	const model = c.req.query("model")?.trim();
	if (!model || model.length > 200) throw new ValidationError("Invalid model");
	const { findModelTraceNarrator } = await import("../services/modeltrace-store");
	return c.json({
		narratorId: await findModelTraceNarrator(c.get("user").sub, model),
	});
});

// Start one diagnostic round; no body is the legacy single-sample request.
narratorRoutes.post("/:id/modeltrace", async (c) => {
	const userId = c.get("user").sub;
	let body: unknown;
	try {
		body = c.req.raw.body === null ? {} : await c.req.json();
	} catch {
		throw new ValidationError("Invalid ModelTrace options JSON");
	}
	const parsed = modelTraceOptionsSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const { startModelTrace } = await import("../services/modeltrace-service");
	const result = await startModelTrace(
		c.req.param("id"),
		narratorPrincipalOf(c),
		await getUserLanguage(userId),
		parsed.data,
	);
	return c.json(result, 201);
});
// Retry one sampling round in the same diagnostic session.
narratorRoutes.post("/:id/modeltrace/retry", async (c) => {
	const userId = c.get("user").sub;
	const { retryModelTrace } = await import("../services/modeltrace-service");
	const result = await retryModelTrace(
		c.req.param("id"),
		narratorPrincipalOf(c),
		await getUserLanguage(userId),
	);
	return c.json(result);
});

// Reuse the sample associated with an eligible result in the diagnostic narrator.
narratorRoutes.post("/:id/modeltrace/calibrate", async (c) => {
	const userId = c.get("user").sub;
	const bytes = new Uint8Array(512);
	let length = 0;
	const reader = c.req.raw.body?.getReader();
	if (reader) {
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (length + value.byteLength > bytes.byteLength) {
					void reader.cancel().catch(() => {});
					return c.json({ error: "ModelTrace calibration request is too large" }, 413);
				}
				bytes.set(value, length);
				length += value.byteLength;
			}
		} finally {
			reader.releaseLock();
		}
	}
	let body: unknown;
	try {
		body = JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
	} catch {
		throw new ValidationError("Invalid ModelTrace calibration JSON");
	}
	const parsed = modelTraceCalibrationSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const { calibrateModelTrace } = await import("../services/modeltrace-service");
	const result = await calibrateModelTrace(
		c.req.param("id"),
		parsed.data.resultId,
		narratorPrincipalOf(c),
		await getUserLanguage(userId),
	);
	return c.json(result, 202);
});

// Start: create a persistent pending message in the source narrator's chat
narratorRoutes.post("/:id/ask-in-passing/start", async (c) => {
	const id = c.req.param("id");
	const userId = c.get("user").sub;
	const body = await c.req.json();
	const parsed = askInPassingStartSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);

	const { sourceMessageId, sourceMessageUuid } = parsed.data;

	// Verify the source message belongs to this narrator and capture its position.
	const ref = await db.query.narratorMessageRefs.findFirst({
		where: and(
			eq(narratorMessageRefs.narratorId, id),
			eq(narratorMessageRefs.messageId, sourceMessageId),
		),
		columns: { seq: true },
	});
	if (!ref) throw new ValidationError("Source message not found in this narrator");

	const now = new Date().toISOString();
	const msgId = generateId();
	const msg = dbTransactionWithSeqFloor(id, (tx) => {
		const insertedMsg = insertEnvelope(tx, {
			id: msgId,
			narratorId: id,
			role: "system",
			...newEnvelopeColumns(id),
			contentJson: [
				{
					type: "ask_in_passing",
					status: "pending",
					sourceMessageId,
					sourceMessageUuid: sourceMessageUuid ?? null,
				},
			],
			contentText: buildAskInPassingContentText(),
			contextCharsJson: { segments: [] },
			createdBy: userId,
			createdAt: now,
		});

		// Single seq authority (narrator-refs/seq-store.ts): the shift consumes one
		// top-of-history slot; the primitive owns both the shift and the
		// `narrator_runtime.next_seq` claim that serializes it against concurrent appends.
		// The async membership check above can predate another insertion. Resolve
		// the source again inside the same transaction as the shift/version claim.
		const currentRef = tx.query.narratorMessageRefs
			.findFirst({
				where: and(
					eq(narratorMessageRefs.narratorId, id),
					eq(narratorMessageRefs.messageId, sourceMessageId),
				),
				columns: { seq: true },
			})
			.sync();
		if (!currentRef) throw new ValidationError("Source message not found in this narrator");
		const insertSeq = currentRef.seq + 1;
		claimShiftInsertSlot(tx, id, insertSeq);

		tx.insert(narratorMessageRefs)
			.values({
				id: generateId(),
				narratorId: id,
				messageId: msgId,
				seq: insertSeq,
			})
			.run();

		const version = bumpMessageVersionSync(tx, id);

		return { ...insertedMsg, seq: insertSeq, askInsertVersion: version };
	});

	// Broadcast so the UI updates in real-time
	broadcastToNarrator(id, {
		type: "message",
		narratorId: id,
		message: msg,
	});

	// The message in the block protocol, as every other message reaches the client.
	return c.json({ messageId: msgId, message: toEnvelopes([msg]) }, 201);
});

// Resolve: fork + send question + update pending message to resolved
narratorRoutes.post("/:id/ask-in-passing", async (c) => {
	const id = c.req.param("id");
	const userId = c.get("user").sub;
	const body = await c.req.json();
	const parsed = askInPassingSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);

	const { question, pendingMessageId, quote } = parsed.data;

	// Verify the pending message exists, belongs to this narrator, and is still pending
	const pendingMsg = fillBody(
		await db.query.narratorMessages.findFirst({
			...bodyColumns(),
			where: and(eq(narratorMessages.id, pendingMessageId), eq(narratorMessages.narratorId, id)),
		}),
	);
	const pendingBlock = getAskInPassingPendingBlock(pendingMsg);
	if (!pendingMsg || !pendingBlock) {
		throw new ValidationError("Pending ask-in-passing message not found");
	}

	const sourceMessageId = pendingBlock.sourceMessageId;
	const sourceMessageUuid = pendingBlock.sourceMessageUuid ?? null;
	if (!sourceMessageId && !sourceMessageUuid) {
		throw new ValidationError("Pending ask-in-passing message is missing source reference");
	}

	// Auto-generate title from the question (truncate to 80 chars, take first line)
	const title = question.replace(/\n.*/s, "").slice(0, 80);

	const source = await db.query.narrators.findFirst({
		columns: {
			isAskInPassing: true,
			askInPassingGroupId: true,
			parentNarratorId: true,
			traits: true,
			apiConversationId: true,
		},
		where: eq(narrators.id, id),
	});
	const groupId = source?.isAskInPassing
		? (source.askInPassingGroupId ?? source.parentNarratorId ?? id)
		: id;

	// Fork narrator from the source recorded in the pending card (single source of truth)
	const newNarrator = await narratorService.forkNarrator(id, sourceMessageUuid, {
		inheritMode: "full",
		forkMessageId: sourceMessageId,
		title,
		// Ask-in-passing is a lightweight, read-only side conversation; inherited
		// task management is just noise there, so clear it instead of surfacing
		// the reset card.
		specCarryover: "clear",
	});

	// Lock to readOnly + mark as ask-in-passing (user can "promote" later to unlock).
	// The aside's request repeats the source's prefix, which is cached under the source's
	// prompt cache key; sending its own fresh key would route it to a cache that never saw
	// that prefix. Routing headers share the host session, while its thread and body identity
	// stay independent (see the fork's apiConversationId and the side lineage below).
	const sourcePromptCacheKey = source ? askInPassingPromptCacheKey(source) : null;
	const sourceCodexSessionId = source
		? (codexLineageFromTraits(source.traits)?.sessionId ?? sourcePromptCacheKey)
		: null;
	const aipTraits = withCodexLineageTrait(
		withPromptCacheKeyTrait(
			addTrait(parseTraits(newNarrator.traits), "ask-in-passing"),
			sourcePromptCacheKey,
		),
		{
			kind: "side",
			...(sourceCodexSessionId ? { sessionId: sourceCodexSessionId } : {}),
			...(source?.apiConversationId ? { forkedFromThreadId: source.apiConversationId } : {}),
		},
	);
	await db
		.update(narrators)
		.set({
			permissionMode: "readOnly",
			isAskInPassing: true,
			traits: aipTraits,
			askInPassingGroupId: groupId,
		})
		.where(eq(narrators.id, newNarrator.id));

	// Send the user's question to the new narrator.
	// NOTE: `userId` belongs in slot 7, not slot 6 (`commandText`). Passing it as
	// the 6th argument previously stored the user id as the message's command text
	// and left createdBy empty, so the question rendered without its author.
	const locale = await getUserLanguage(userId);
	const replyInUserLanguage = await getUserReplyInLanguage(userId);
	// A selection-started question carries its excerpt as the composer's quote block,
	// so the fork sees the context and its bubble renders the quote chip.
	const sentText = quote ? `${composerQuoteBlock(quote)}${question}` : question;
	await sendMessage(newNarrator.id, sentText, [], locale, replyInUserLanguage, null, userId);

	// Update the pending message to resolved
	const resolvedContentJson = [
		{
			type: "ask_in_passing",
			status: "resolved",
			sourceMessageId: sourceMessageId ?? null,
			question,
			// Lets the card show what was asked about, not only the question.
			...(quote ? { quote } : {}),
			targetNarratorId: newNarrator.id,
			createdAt: new Date().toISOString(),
		},
	];
	const resolvedContentText = buildAskInPassingContentText(question);
	const updatedMsg = db.transaction((tx) => {
		writeEnvelopeBody(tx, pendingMessageId, resolvedContentJson, {
			set: { contentText: resolvedContentText, contextCharsJson: { segments: [] } },
		});

		bumpMessageVersionSync(tx, id);

		return {
			...pendingMsg,
			contentJson: resolvedContentJson,
			contentText: resolvedContentText,
		};
	});

	// Broadcast the update
	broadcastToNarrator(id, {
		type: "message_updated",
		narratorId: id,
		message: updatedMsg,
	});

	return c.json(
		{ ...publicNarratorResponse(newNarrator), message: toEnvelopes([updatedMsg]) },
		201,
	);
});

// Cancel: delete a pending message
narratorRoutes.delete("/:id/ask-in-passing/:messageId", async (c) => {
	const narratorId = c.req.param("id");
	const messageId = c.req.param("messageId");

	// Verify the message exists and is a pending ask-in-passing
	const msg = fillBody(
		await db.query.narratorMessages.findFirst({
			where: and(eq(narratorMessages.id, messageId), eq(narratorMessages.narratorId, narratorId)),
			...bodyColumns(),
		}),
	);
	if (!msg || !getAskInPassingPendingBlock(msg)) {
		throw new ValidationError("Pending ask-in-passing message not found");
	}

	db.transaction((tx) => {
		tx.delete(narratorMessageRefs)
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

		bumpMessageVersionSync(tx, narratorId);
	});

	// Broadcast deletion
	broadcastToNarrator(narratorId, {
		type: "messages_deleted",
		narratorId,
		deletedMessageIds: [messageId],
	});

	return c.json({ ok: true });
});

/**
 * Child rows of one ask-in-passing group.
 *
 * `limit + 1` rather than a count query: the panel only ever shows the newest
 * 20 and needs to know whether anything was left out, which one extra row
 * answers without a second scan.
 */
function rankedAskInPassingSessionRows(
	hostId: string,
	excludedIds: readonly string[],
	principal: NarratorPrincipal,
	archived: boolean,
	signal: AbortSignal,
) {
	return readQuery(
		db
			.select({
				id: narrators.id,
				title: narrators.title,
				status: narrators.status,
				substatus: narrators.substatus,
				parentNarratorId: narrators.parentNarratorId,
				createdAt: narrators.createdAt,
				updatedAt: narrators.updatedAt,
				traits: narrators.traits,
				permissionMode: narrators.permissionMode,
				// The ACL columns ride along so write capability can be decided for the
				// row without reading it a second time.
				ownerUserId: narrators.ownerUserId,
				visibility: narrators.visibility,
				writeAudience: narrators.writeAudience,
				type: narrators.type,
				aclRootNarratorId: narrators.aclRootNarratorId,
				contextProjectId: narrators.contextProjectId,
			})
			.from(narrators)
			.where(
				and(
					eq(narrators.isAskInPassing, true),
					askInPassingGroupMatches(narrators, hostId),
					listableSessions(narrators, archived),
					narratorReadableWhere(principal),
					// The host is never a child of its own group, and neither is the
					// session being viewed: a child asked FROM an aside lists its group,
					// which would otherwise include itself.
					notInArray(narrators.id, [...excludedIds]),
				),
			)
			.orderBy(desc(narrators.updatedAt), desc(narrators.id))
			.limit(ASK_IN_PASSING_CHILD_ROWS_PER_PARENT + 1),
		{
			signal,
			diagnosticSource: "narrators.ask-in-passing.sessions",
			maxRows: ASK_IN_PASSING_CHILD_ROWS_PER_PARENT * 2 + 2,
		},
	);
}

function askInPassingSessionResponse(
	row: Awaited<ReturnType<typeof rankedAskInPassingSessionRows>>[number],
	canWrite: boolean,
): AskInPassingSession {
	return {
		id: row.id,
		title: row.title,
		status: row.status,
		substatus: parseSubstatus(row.substatus),
		parentNarratorId: row.parentNarratorId,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		// Same redaction as the session list: internal bookkeeping (draft bodies,
		// recovery watermarks) must not reach a client just because it asked here.
		traits: redactInternalTraits(row.traits),
		permissionMode: row.permissionMode,
		canWrite,
	};
}

/** One section: the rows the client will see, and whether anything was left out. */
function askInPassingSessionPage(rows: Awaited<ReturnType<typeof rankedAskInPassingSessionRows>>) {
	return {
		// The extra row queried past the cap is a truncation signal, not a row.
		rows: rows.slice(0, ASK_IN_PASSING_CHILD_ROWS_PER_PARENT),
		truncated: rows.length > ASK_IN_PASSING_CHILD_ROWS_PER_PARENT,
	};
}

/**
 * How many write probes may be in flight at once.
 *
 * A probe for a row the caller does not own resolves the row's project through a
 * worker read, and the pool keeps only a small window of ordinary reads. Probing
 * the whole section at once could fill that window with one panel opening and get
 * the list itself rejected, so the probes go out in bounded batches.
 */
const ASK_IN_PASSING_WRITE_PROBE_BATCH = 4;

/**
 * Which of these children the caller may archive or restore.
 *
 * Decided with `canWriteNarrator` — the rule the archive endpoint applies — so a
 * row never offers an action the server would refuse. A probe that cannot finish
 * (worker pressure, aborted request) answers "not writable": that hides a button
 * instead of failing the whole list, and the endpoint still enforces write, so the
 * fallback can only under-offer.
 */
async function askInPassingWritableIds(
	rows: Awaited<ReturnType<typeof rankedAskInPassingSessionRows>>,
	principal: NarratorPrincipal,
	signal: AbortSignal,
): Promise<Map<string, boolean>> {
	const verdicts = new Map<string, boolean>();
	for (let start = 0; start < rows.length; start += ASK_IN_PASSING_WRITE_PROBE_BATCH) {
		signal.throwIfAborted();
		const batch = rows.slice(start, start + ASK_IN_PASSING_WRITE_PROBE_BATCH);
		const settled = await Promise.allSettled(
			batch.map((row) => canWriteNarrator(row, principal, { signal })),
		);
		settled.forEach((result, index) => {
			verdicts.set(batch[index].id, result.status === "fulfilled" && result.value);
		});
	}
	return verdicts;
}

/**
 * GET /api/narrators/:id/ask-in-passing
 *
 * The ask-in-passing sessions of this conversation, live and archived.
 *
 * They already existed as children in the session list, but that grouping is
 * invisible from inside a conversation — the only way back to an aside was to
 * scroll its transcript card, which is exactly what a reader asking "what did I
 * ask about this?" cannot do. The background-tasks panel is where a session's
 * side work lives, so it reads them from here.
 *
 * Both lists share the session list's 20-per-parent budget and report truncation
 * instead of paging: a group that big is already unreadable as a list.
 */
narratorRoutes.get("/:id/ask-in-passing", async (c) => {
	const narratorId = c.req.param("id");
	const principal = narratorPrincipalOf(c);
	const signal = c.req.raw.signal;

	// A group is owned by the session the FIRST question was asked in. Asking in
	// passing from an aside records that host in `askInPassingGroupId`, so a
	// nested session must list its group rather than report an empty group of one.
	const source = await readQueryFirst(
		db
			.select({
				isAskInPassing: narrators.isAskInPassing,
				askInPassingGroupId: narrators.askInPassingGroupId,
				parentNarratorId: narrators.parentNarratorId,
			})
			.from(narrators)
			.where(eq(narrators.id, narratorId))
			.limit(1),
		{
			signal,
			diagnosticSource: "narrators.ask-in-passing.host",
			maxRows: 1,
			shortRead: true,
		},
	);
	const hostId = source?.isAskInPassing
		? (source.askInPassingGroupId ?? source.parentNarratorId ?? narratorId)
		: narratorId;

	// Reading a child does not imply reading the conversation it was asked in.
	// When the group root is out of reach the answer is an empty list, not its
	// children: their titles restate questions from a session this caller cannot
	// open. (For a top-level host the `/:id/*` gate already checked exactly this
	// row, so the extra read is skipped.)
	if (hostId !== narratorId) {
		const hostReadable = await readQueryFirst(
			db
				.select({ id: narrators.id })
				.from(narrators)
				.where(and(eq(narrators.id, hostId), narratorReadableWhere(principal)))
				.limit(1),
			{
				signal,
				diagnosticSource: "narrators.ask-in-passing.host-access",
				maxRows: 1,
				shortRead: true,
			},
		);
		if (!hostReadable) return c.json(emptyAskInPassingSessions());
	}

	const [activeRows, archivedRows] = await Promise.all([
		rankedAskInPassingSessionRows(hostId, [hostId, narratorId], principal, false, signal),
		rankedAskInPassingSessionRows(hostId, [hostId, narratorId], principal, true, signal),
	]);
	const activePage = askInPassingSessionPage(activeRows);
	const archivedPage = askInPassingSessionPage(archivedRows);
	// Reading a child does not imply writing to it, and the archive endpoint gates on
	// write — so each row carries its own answer instead of letting the panel offer a
	// button that must fail. Only the rows actually returned are probed.
	const canWriteById = await askInPassingWritableIds(
		[...activePage.rows, ...archivedPage.rows],
		principal,
		signal,
	);
	const sessions = (rows: typeof activePage.rows) =>
		rows.map((row) => askInPassingSessionResponse(row, canWriteById.get(row.id) === true));

	return c.json({
		active: sessions(activePage.rows),
		archived: sessions(archivedPage.rows),
		activeTruncated: activePage.truncated,
		archivedTruncated: archivedPage.truncated,
	});
});

// === Promote ask-in-passing narrator ===
// Unlocks the narrator (drops the ask-in-passing label); never broadens its execution policy.
narratorRoutes.post("/:id/promote", async (c) => {
	const id = c.req.param("id");
	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });

	const narratorTraits = parseTraits(narrator.traits);

	if (!hasTrait(narratorTraits, "ask-in-passing")) {
		throw new ValidationError("Only ask-in-passing narrators can be promoted");
	}

	await narratorTraitsLock.acquire(id, async () => {
		const current = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
		const unlockedTraits = withCodexLineageTrait(
			withPromptCacheKeyTrait(removeTrait(parseTraits(current.traits), "ask-in-passing"), null),
			null,
		);
		await db
			.update(narrators)
			.set({
				isAskInPassing: false,
				traits: unlockedTraits,
				updatedAt: new Date().toISOString(),
			})
			.where(eq(narrators.id, id));
	});

	// Promotion removes the ask label, never broadens the existing execution policy.
	await updateNarratorPermissionMode(id, narrator.permissionMode ?? "readOnly");

	const updated = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	broadcastToNarrator(id, {
		type: "permission_mode_changed",
		narratorId: id,
		permissionMode: updated.permissionMode ?? "readOnly",
	});

	return c.json({
		type: "unlocked",
		narratorId: updated.id,
		narrator: publicNarratorResponse(updated),
	});
});

// Get pending permissions
narratorRoutes.get("/:id/permissions", async (c) => {
	const id = c.req.param("id");
	const permissions = await narratorService.getPendingPermissions(id);
	// Attach the live AskUserQuestion reflection deadline (in-memory only) so the
	// frontend can restore its countdown after a reconnect / refetch.
	return c.json(
		permissions.map((p) => {
			const reflectionDeadline = getQuestionReflectionDeadline(p.id);
			const withDeadline = reflectionDeadline !== null ? { ...p, reflectionDeadline } : p;
			// Only a plan approval carries 计划反思, and only while the loop that raised it still
			// holds a reflection runner (in-memory, so it does not survive a restart by itself).
			return p.toolName === "ExitPlanMode"
				? { ...withDeadline, planReflectionAvailable: isPendingPlanReflectionAvailable(p.id) }
				: withDeadline;
		}),
	);
});

/**
 * Asynchronous AskUserQuestion inbox.
 *
 * Separate from `/permissions` on purpose. A pending permission is a SUSPENDED loop:
 * the row lives in memory, answering it resumes a promise, and the narrator sits in
 * `waiting`. An async question is none of those things — it is a durable row, the loop
 * moved on long ago, and answering it injects a message. Sharing the permission
 * endpoints would mean every consumer of "pending permissions" (the composer send
 * gate, the Enter-key binding, the attention notifications) inheriting behaviour that
 * is wrong for a question nobody is blocked on.
 */
narratorRoutes.get("/:id/questions", async (c) => {
	const id = c.req.param("id");
	const parsed = asyncQuestionListQuerySchema.safeParse({
		...c.req.query(),
		toolCallIds: c.req.queries("toolCallIds"),
	});
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	c.header("Cache-Control", "no-store");
	if (parsed.data.toolCallIds) {
		const owner =
			getAuthorizedNarratorGate(c, id, "read") ?? (await requireNarratorGateAccess(c, id, "read"));
		const principal = narratorPrincipalOf(c);
		const budget = narratorSurfaceReadOptions({ signal: c.req.raw.signal });
		const canAct =
			(await canWriteNarrator(owner, principal, budget)) &&
			(await canDriveTeamCoordinator(id, principal));
		return c.json(
			await listQuestionSummariesByToolCalls({
				...budget,
				narratorId: id,
				toolCallIds: parsed.data.toolCallIds,
				canAct,
			}),
		);
	}
	if (parsed.data.filter || !parsed.data.status) {
		return c.json(
			await listQuestionSummaries({
				signal: c.req.raw.signal,
				questionnaireOnly: true,
				narratorId: id,
				filter: parsed.data.filter ?? "all",
				cursor: parsed.data.cursor,
				limit: parsed.data.limit,
			}),
		);
	}
	const { items, nextCursor } = await listAsyncQuestions({
		signal: c.req.raw.signal,
		narratorId: id,
		status: parsed.data.status,
		cursor: parsed.data.cursor,
		limit: parsed.data.limit,
	});
	const openCount = await countOpenAsyncQuestions(id, {
		signal: c.req.raw.signal,
		questionnaireOnly: true,
	});
	return c.json({ items, nextCursor, openCount });
});

narratorRoutes.get("/:id/questions/:questionId", async (c) => {
	const narratorId = c.req.param("id");
	const parsed = asyncQuestionDetailQuerySchema.safeParse(c.req.query());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	c.header("Cache-Control", "no-store");
	const detail = await getBoundedQuestionDetail(c.req.param("questionId"), {
		signal: c.req.raw.signal,
		narratorId,
		cursor: parsed.data.cursor,
		limit: parsed.data.limit,
	});
	if (detail.tooLarge) {
		return c.json({ error: "Question detail exceeds the byte limit", tooLarge: true }, 413);
	}
	if (!detail.record || detail.record.origin === "input_request")
		return c.json({ error: "Question not found" }, 404);
	const narrator = await readQueryFirst(
		db.query.narrators.findMany({
			limit: 1,
			where: eq(narrators.id, narratorId),
			columns: NARRATOR_ACL_COLUMNS,
		}),
		narratorSurfaceReadOptions({ signal: c.req.raw.signal }),
	);
	const canAct = !!narrator && (await canWriteNarrator(narrator, narratorPrincipalOf(c)));
	return c.json({
		question: detail.record,
		supplements: detail.events,
		nextCursor: detail.nextCursor,
		canAct,
	});
});

/** A person's action on an asynchronous question of a team tree, recorded with them (M1). */
function recordAsyncQuestionAction(
	narratorId: string,
	questionId: string,
	userId: string,
	kind: TeamPersonDecisionEventKind,
) {
	recordTeamPersonDecision({
		requestId: questionId,
		target: { narratorId, toolName: "AskUserQuestion" },
		userId,
		decision: kind === "question.answered" ? "allow" : "deny",
		kind,
		questionId,
	});
}

narratorRoutes.post("/:id/questions/:questionId/supplement", async (c) => {
	const narratorId = c.req.param("id");
	const questionId = c.req.param("questionId");
	const parsed = asyncQuestionSupplementSchema.safeParse(await c.req.json().catch(() => ({})));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const [existing] = await readQuery(
		db
			.select({ narratorId: narratorQuestions.narratorId })
			.from(narratorQuestions)
			.where(eq(narratorQuestions.id, questionId))
			.limit(1),
		narratorSurfaceReadOptions({ signal: c.req.raw.signal }),
	);
	if (!existing || existing.narratorId !== narratorId) {
		return c.json({ error: "Question not found" }, 404);
	}
	const userId = c.get("user").sub;
	const locale = (await getUserLanguage(userId)) as Locale;
	// Last await before deciding: the gate ran before the body arrived.
	await requireNarratorGateAccess(c, narratorId, "write");
	const result = await supplementAsyncQuestion(questionId, {
		signal: c.req.raw.signal,
		narratorId,
		text: parsed.data.text,
		expectedAnswerMessageId: parsed.data.answerMessageId,
		userId,
		locale,
	});
	if (!result.ok) {
		return c.json(
			{ error: result.reason === "not_found" ? "Question not found" : "Question answer changed" },
			result.reason === "not_found" ? 404 : 409,
		);
	}
	recordAsyncQuestionAction(narratorId, questionId, userId, "question.supplemented");
	return c.json({ ok: true, question: result.record });
});

narratorRoutes.post("/:id/questions/:questionId/answer", async (c) => {
	const narratorId = c.req.param("id");
	const questionId = c.req.param("questionId");
	const userId = c.get("user").sub;
	const body = await c.req.json().catch(() => ({}));
	const parsed = asyncQuestionAnswerSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);

	// Ownership is checked against the question's own narrator rather than trusting the
	// path: the `/:id/*` gate authorized `narratorId`, so a question belonging to a
	// DIFFERENT narrator must not be reachable by naming an id the caller can access.
	const existing = await readQueryFirst(
		db
			.select({ narratorId: narratorQuestions.narratorId })
			.from(narratorQuestions)
			.where(eq(narratorQuestions.id, questionId))
			.limit(1),
		narratorSurfaceReadOptions({ signal: c.req.raw.signal }),
	);
	if (!existing || existing.narratorId !== narratorId) {
		return c.json({ error: "Question not found" }, 404);
	}

	const locale = (await getUserLanguage(userId)) as Locale;
	// Last await before deciding: the gate ran before the body arrived.
	await requireNarratorGateAccess(c, narratorId, "write");
	const result = await answerAsyncQuestion(questionId, {
		signal: c.req.raw.signal,
		narratorId,
		answers: parsed.data.answers,
		annotations: parsed.data.annotations ?? null,
		userId,
		locale,
	});
	if (!result.ok) {
		return c.json(
			{ error: result.reason === "stale" ? "Question already decided" : "Question not found" },
			result.reason === "stale" ? 409 : 404,
		);
	}
	recordAsyncQuestionAction(narratorId, questionId, userId, "question.answered");
	return c.json({ ok: true, question: result.record });
});

narratorRoutes.post("/:id/questions/:questionId/dismiss", async (c) => {
	const narratorId = c.req.param("id");
	const questionId = c.req.param("questionId");
	const userId = c.get("user").sub;

	const existing = await readQueryFirst(
		db
			.select({ narratorId: narratorQuestions.narratorId })
			.from(narratorQuestions)
			.where(eq(narratorQuestions.id, questionId))
			.limit(1),
		narratorSurfaceReadOptions({ signal: c.req.raw.signal }),
	);
	if (!existing || existing.narratorId !== narratorId) {
		return c.json({ error: "Question not found" }, 404);
	}

	const locale = (await getUserLanguage(userId)) as Locale;
	// Last await before deciding (the gate ran before the request was read).
	await requireNarratorGateAccess(c, narratorId, "write");
	const result = await dismissAsyncQuestion(questionId, {
		userId,
		locale,
		narratorId,
		signal: c.req.raw.signal,
	});
	if (!result.ok) {
		return c.json(
			{ error: result.reason === "stale" ? "Question already decided" : "Question not found" },
			result.reason === "stale" ? 409 : 404,
		);
	}
	recordAsyncQuestionAction(narratorId, questionId, userId, "question.dismissed");
	return c.json({ ok: true, question: result.record });
});

// Close the question WITHOUT notifying the narrator — see ignoreAsyncQuestion for why
// this is a separate action from dismiss rather than a flag on it.
narratorRoutes.post("/:id/questions/:questionId/ignore", async (c) => {
	const narratorId = c.req.param("id");
	const questionId = c.req.param("questionId");
	const userId = c.get("user").sub;

	const existing = await readQueryFirst(
		db
			.select({ narratorId: narratorQuestions.narratorId })
			.from(narratorQuestions)
			.where(eq(narratorQuestions.id, questionId))
			.limit(1),
		narratorSurfaceReadOptions({ signal: c.req.raw.signal }),
	);
	if (!existing || existing.narratorId !== narratorId) {
		return c.json({ error: "Question not found" }, 404);
	}

	const locale = (await getUserLanguage(userId)) as Locale;
	// Last await before deciding (the gate ran before the request was read).
	await requireNarratorGateAccess(c, narratorId, "write");
	const result = await ignoreAsyncQuestion(questionId, {
		userId,
		locale,
		narratorId,
		signal: c.req.raw.signal,
	});
	if (!result.ok) {
		return c.json(
			{ error: result.reason === "stale" ? "Question already decided" : "Question not found" },
			result.reason === "stale" ? 409 : 404,
		);
	}
	recordAsyncQuestionAction(narratorId, questionId, userId, "question.ignored");
	return c.json({ ok: true, question: result.record });
});

/**
 * A person's decision on a pending call: read the call first (the team's record of who decided,
 * M1, needs it, and deciding takes it out of the live registries), then check write access on
 * its session again, then decide. The gate above ran before the body arrived; `assertStillAllowed`
 * runs once more inside the decision, after any wait to resume a paused restart recovery, so
 * access revoked while the request was in flight (a member removed from a team) never lets it
 * through.
 */
async function prepareDecision(c: Context, requestId: string) {
	const target = await readDecisionTarget(requestId);
	const assertStillAllowed = async () => {
		const narratorId = await resolveDecisionNarratorId(requestId, { signal: c.req.raw.signal });
		await requireOwningNarratorAccess(c, async () => narratorId, "write");
		// Re-checked after any restart-recovery wait, with the narrator grant above.
		if (narratorId) await assertCanDriveTeamCoordinator(narratorId, narratorPrincipalOf(c));
	};
	await assertStillAllowed();
	return { target, assertStillAllowed };
}

// Approve permission
narratorRoutes.post("/permissions/:requestId/approve", async (c) => {
	const requestId = c.req.param("requestId");
	const userId = c.get("user").sub;
	const body = await c.req.json<Record<string, unknown>>().catch(() => ({}));
	const parsed = permissionDecisionSchema.safeParse({ decision: "allow", ...body });
	const { target, assertStillAllowed } = await prepareDecision(c, requestId);
	if (isComputerUseSwitchRequest(requestId))
		return c.json({ error: "An administrator must turn desktop control on with its switch" }, 409);
	const resolved = await resolvePermissionOrDangerReflection(requestId, "allow", {
		assertStillAllowed,
		answers: parsed.success ? parsed.data.answers : undefined,
		feedbackText: parsed.success ? parsed.data.feedbackText : undefined,
		compactAfter: parsed.success ? parsed.data.compactAfter : undefined,
		updatedPlan: parsed.success ? parsed.data.updatedPlan : undefined,
		userId,
		decidedBy: "user",
	});
	if (!resolved) return c.json({ error: "Permission request not found" }, 404);
	if (target)
		recordTeamPersonDecision({
			requestId,
			target,
			userId,
			decision: "allow",
			answered: parsed.success && !!parsed.data.answers,
		});
	return c.json({ ok: true });
});

// Deny permission
narratorRoutes.post("/permissions/:requestId/deny", async (c) => {
	const requestId = c.req.param("requestId");
	const userId = c.get("user").sub;
	const body = await c.req.json<Record<string, unknown>>().catch(() => ({}));
	const parsed = permissionDecisionSchema.safeParse({ decision: "deny", ...body });
	const { target, assertStillAllowed } = await prepareDecision(c, requestId);
	const resolved = await resolvePermissionOrDangerReflection(requestId, "deny", {
		assertStillAllowed,
		denyMessage: parsed.success ? parsed.data.message : undefined,
		answers: parsed.success ? parsed.data.answers : undefined,
		feedbackText: parsed.success ? parsed.data.feedbackText : undefined,
		updatedPlan: parsed.success ? parsed.data.updatedPlan : undefined,
		userId,
		decidedBy: "user",
	});
	if (!resolved) return c.json({ error: "Permission request not found" }, 404);
	if (target) recordTeamPersonDecision({ requestId, target, userId, decision: "deny" });
	return c.json({ ok: true });
});

/**
 * A person's decision on an outline session's submitted plan (outline P2 PR 8, D48): return it,
 * execute it as a draft, or lock it and execute it. The outline is written first, then the
 * waiting ExitPlanMode is resolved, so a refused decision (403, 409) leaves it waiting.
 */
narratorRoutes.post("/permissions/:requestId/plan", async (c) => {
	const requestId = c.req.param("requestId");
	const user = c.get("user");
	const parsed = outlinePlanDecisionSchema.safeParse(await c.req.json().catch(() => ({})));
	if (!parsed.success) throw zodValidationError(parsed.error);
	const { decideOutlinePlanRequest } = await import("../services/outline-plan-mode");
	// Read the call, then check write access again: the gate ran before the body arrived.
	const { target, assertStillAllowed } = await prepareDecision(c, requestId);
	const result = await decideOutlinePlanRequest({
		requestId,
		principal: { userId: user.sub, isAdmin: user.role === "admin" },
		body: parsed.data,
		assertStillAllowed,
	});
	if (target)
		recordTeamPersonDecision({
			requestId,
			target,
			userId: user.sub,
			decision: parsed.data.action === "return" ? "deny" : "allow",
		});
	const response: OutlinePlanDecisionResponse = { ok: true, commit: result.commit };
	return c.json(response);
});

/**
 * "Answer later": release a blocking AskUserQuestion without deciding it.
 *
 * Resolved as ALLOW rather than deny. The distinction is not cosmetic: a denial tells
 * the agent its call was refused, when in fact the question was accepted and merely
 * moved to the inbox. The gate flips the tool input to `async`, so the tool files the
 * question itself and returns the "carry on with a default" instruction — one code path
 * for both ways a question becomes asynchronous.
 */
narratorRoutes.post("/permissions/:requestId/defer", async (c) => {
	const requestId = c.req.param("requestId");
	const userId = c.get("user").sub;
	const { target } = await prepareDecision(c, requestId);
	const result = await deferPendingQuestion(requestId, { userId });
	if (result.ok && target)
		recordTeamPersonDecision({
			requestId,
			target,
			userId,
			decision: "allow",
			kind: "question.deferred",
		});
	if (!result.ok) {
		return c.json(
			{
				error:
					result.reason === "not_a_question"
						? "Only an AskUserQuestion request can be deferred"
						: "Permission request not found",
			},
			result.reason === "not_a_question" ? 400 : 404,
		);
	}
	return c.json({ ok: true });
});

// Run AskUserQuestion reflection immediately and submit the generated answers
narratorRoutes.post("/permissions/:requestId/reflect-question", async (c) => {
	const requestId = c.req.param("requestId");
	const { target } = await prepareDecision(c, requestId);
	const result = await reflectPendingAskUserQuestion(requestId);
	if (!result.ok) {
		return c.json({ error: result.reason ?? "Question reflection request not found" }, 404);
	}
	// A person had the AI answer: recorded with them (M1), as its own kind.
	if (target)
		recordTeamPersonDecision({
			requestId,
			target,
			userId: c.get("user").sub,
			decision: "allow",
			kind: "question.answered_by_ai",
		});
	return c.json({ ok: true, answers: result.answers ?? {} });
});

/**
 * Run one plan reflection for a plan that is ALREADY waiting for approval, then apply its
 * decision to that request: confirm approves it (skipping the person), revise sends the feedback
 * back to the model, an undecidable review leaves the card with the person.
 *
 * Answers as soon as the review is STARTED. A review takes minutes and must not hold an HTTP
 * request open; the card follows it through the ordinary `plan_reflection_*` frames.
 */
narratorRoutes.post("/permissions/:requestId/reflect-plan", async (c) => {
	const requestId = c.req.param("requestId");
	if (!isPendingPlanReflectionAvailable(requestId)) {
		return c.json({ error: "Plan reflection is not available for this request" }, 409);
	}
	// The middleware above checked write access when the review STARTED; its verdict lands
	// minutes later, so the same check runs again right before it is applied. The principal is
	// captured now: this request has long been answered by then.
	const principal = narratorPrincipalOf(c);
	const assertStillAllowed = async () => {
		const narratorId = await resolveDecisionNarratorId(requestId);
		if (!narratorId) throw new NotFoundError("Narrator", "unknown");
		await loadNarratorForAccess(narratorId, principal, "write");
		// The verdict resumes a coordinator's round: its project write is re-checked too.
		await assertCanDriveTeamCoordinator(narratorId, principal);
	};
	void reflectPendingExitPlanMode(requestId, { assertStillAllowed }).catch((err) => {
		logger.warn("Plan reflection request failed", {
			requestId,
			error: err instanceof Error ? err.message : String(err),
		});
	});
	return c.json({ ok: true, started: true });
});

// Silently cancel the automatic AskUserQuestion reflection countdown (e.g. the
// user started answering). Idempotent — always succeeds even if nothing was armed.
narratorRoutes.post("/permissions/:requestId/disarm-question-reflection", async (c) => {
	const requestId = c.req.param("requestId");
	const disarmed = disarmQuestionReflection(requestId);
	return c.json({ ok: true, disarmed });
});

// Stop an AskUserQuestion reflection (timer or in-flight generation) and hand the
// question back to the user to answer.
narratorRoutes.post("/permissions/:requestId/stop-question-reflection", async (c) => {
	const requestId = c.req.param("requestId");
	const body: { reason?: unknown } = await c.req.json<{ reason?: unknown }>().catch(() => ({}));
	const reason = typeof body.reason === "string" ? body.reason : undefined;
	const stopped = await takeOverQuestionReflection(requestId, reason);
	if (!stopped) return c.json({ error: "Question reflection request not found" }, 404);
	return c.json({ ok: true });
});

// Stop automatic danger reflection but leave the tool permission pending for user decision
narratorRoutes.post("/permissions/:requestId/stop-reflection", async (c) => {
	const requestId = c.req.param("requestId");
	const body: { reason?: unknown } = await c.req.json<{ reason?: unknown }>().catch(() => ({}));
	const reason = typeof body.reason === "string" ? body.reason : undefined;
	const stopped = await stopDangerReflectionLoop(requestId, reason);
	if (!stopped) return c.json({ error: "Danger reflection request not found" }, 404);
	return c.json({ ok: true });
});

// Stop automatic plan reflection and fall back to the normal ExitPlanMode approval request
narratorRoutes.post("/permissions/:requestId/stop-plan-reflection", async (c) => {
	const requestId = c.req.param("requestId");
	const body: { reason?: unknown } = await c.req.json<{ reason?: unknown }>().catch(() => ({}));
	const reason = typeof body.reason === "string" ? body.reason : undefined;
	const stopped = await takeOverExitPlanReflection(requestId, reason);
	if (!stopped) return c.json({ error: "Plan reflection request not found" }, 404);
	return c.json({ ok: true });
});

// Stop automatic task reflection and leave the protected-task change pending for user decision
narratorRoutes.post("/permissions/:requestId/stop-task-reflection", async (c) => {
	const requestId = c.req.param("requestId");
	const body: { reason?: unknown } = await c.req.json<{ reason?: unknown }>().catch(() => ({}));
	const reason = typeof body.reason === "string" ? body.reason : undefined;
	const stopped = await takeOverTaskReflection(requestId, reason);
	if (!stopped) return c.json({ error: "Task reflection request not found" }, 404);
	return c.json({ ok: true });
});

// Suggest best-practice answers for AskUserQuestion
narratorRoutes.post("/:id/suggest-answers", async (c) => {
	const id = c.req.param("id");
	const narrator = await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	const userId = c.get("user").sub;
	const locale = (await getUserLanguage(userId)) as Locale;

	const body = await c.req.json();
	const parsed = suggestAnswersSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	// Normalize legacy/advertised shapes before reflection; answers are keyed by header.
	const questions = coerceAskQuestions(parsed.data.questions);
	const answers = await generateAskUserQuestionAnswers(id, questions, {
		locale,
		model: narrator.model,
		actingUserId: userId,
		mode: "suggest",
	});

	return c.json({ answers });
});

// === Snapshot / Patch routes ===

function revertConflictBody(result: RevertResult) {
	return {
		error: "File operation could not be completed safely",
		code: "SNAPSHOT_REVERT_FAILED",
		...result,
	};
}

function fileHistoryConflictBody(error: unknown) {
	const historyError = error instanceof FileHistoryError ? error : null;
	return {
		error: error instanceof Error ? error.message : String(error),
		code:
			historyError?.code ??
			(error instanceof AppError ? error.code : "FILE_HISTORY_PREPARE_FAILED"),
	};
}

/** Durable preview only: these endpoints do not apply files or mutate history. */
function revertPreviewJson(c: Context, value: unknown) {
	const body = JSON.stringify(value);
	if (Buffer.byteLength(body) >= FILE_CHANGE_LIMITS.summaryBytes)
		throw new AppError(
			"Preview response exceeds its metadata byte budget",
			409,
			"REVERT_PREVIEW_RESPONSE_TOO_LARGE",
		);
	return c.body(body, 200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
}

function validRevertPreview<T>(result: { success: true; data: T } | { success: false }): T {
	if (!result.success)
		throw new ValidationError("Invalid narrator-only preview request, selector or pagination");
	return result.data;
}

narratorRoutes.post("/:id/revert-action-preview", async (c) => {
	const raw = await c.req.json().catch((error: unknown) => {
		if (!(error instanceof SyntaxError)) throw error;
		throw new ValidationError("Invalid preview JSON body");
	});
	const body = validRevertPreview(createRevertActionPreviewSchema.safeParse(raw));
	const result = await prepareLocalRevertAction(
		narratorPrincipalOf(c),
		c.req.param("id"),
		body,
		AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(60_000)]),
	);
	return revertPreviewJson(c, result);
});

narratorRoutes.post("/:id/revert-plans/:planId/apply", async (c) => {
	const raw = await c.req.json().catch((error: unknown) => {
		if (!(error instanceof SyntaxError)) throw error;
		throw new ValidationError("Invalid apply JSON body");
	});
	const body = validRevertPreview(applyRevertPlanSchema.safeParse(raw));
	const result = await applyLocalRevertPlan(
		narratorPrincipalOf(c),
		c.req.param("id"),
		validRevertPreview(revertPlanIdSchema.safeParse(c.req.param("planId"))),
		body,
		AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(60_000)]),
	);
	c.header("Cache-Control", "no-store");
	if (result.status !== "committed" || result.settling)
		return c.json(
			{
				...result,
				code: "REVERT_APPLY_NOT_COMMITTED",
				error: result.reason ?? "Rollback did not commit",
			},
			409,
		);
	return c.json(result);
});

narratorRoutes.post("/:id/revert-plans", async (c) => {
	const raw = await c.req.json().catch((error: unknown) => {
		// Preserve bodyLimit's own 413 handling and request cancellation.
		if (!(error instanceof SyntaxError)) throw error;
		throw new ValidationError("Invalid preview JSON body");
	});
	const body = validRevertPreview(createRevertPlanSchema.safeParse(raw));
	const result = await prepareLocalRevertPlan({
		...body,
		principal: narratorPrincipalOf(c),
		narratorId: c.req.param("id"),
		signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(60_000)]),
	});
	return revertPreviewJson(c, result);
});
narratorRoutes.get("/:id/revert-plans/:planId", async (c) => {
	const result = await getLocalRevertPlan(
		narratorPrincipalOf(c),
		c.req.param("id"),
		validRevertPreview(revertPlanIdSchema.safeParse(c.req.param("planId"))),
		AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(30_000)]),
	);
	return revertPreviewJson(c, result);
});
narratorRoutes.get("/:id/revert-plans/:planId/files", async (c) => {
	const query = validRevertPreview(revertPlanFilesQuerySchema.safeParse(c.req.query()));
	const result = await listLocalRevertPlanFiles(
		narratorPrincipalOf(c),
		c.req.param("id"),
		validRevertPreview(revertPlanIdSchema.safeParse(c.req.param("planId"))),
		{
			limit: query.limit,
			cursor: query.cursor ? { fileKey: query.cursor } : undefined,
			signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(30_000)]),
		},
	);
	return revertPreviewJson(c, result);
});

/** Retired immediate execution: file restores require a reviewed durable plan. */
narratorRoutes.post("/:id/revert", async () => {
	throw new AppError(
		"Review a fresh action preview and submit its plan ID and hash before restoring files",
		409,
		"REVERT_CONFIRMATION_REQUIRED",
	);
});

/** Unrevert requires the real pre-revert states in a durable revert journal. */
narratorRoutes.post("/:id/unrevert", async (c) => {
	const narratorId = c.req.param("id");
	if (isNarratorActive(narratorId)) {
		return c.json({ error: "Cannot unrevert while narrator is running" }, 409);
	}
	// M0 has no persistent revert operation to address. Replaying all historical
	// Write/Edit inputs would overwrite later edits and failed first-touch baselines.
	return c.json(
		revertConflictBody(
			unavailableSnapshotRevert(
				"legacy_unverified: unrevert requires a committed durable revert journal; files were not changed.",
			),
		),
		409,
	);
});

/**
 * Current lightweight Git file states for the narrator file tree.
 *
 * The tree is rooted at the narrator's cwd, which may be a subdirectory inside a
 * repository, so this route is narrator-scoped. Git's status query is likewise scoped to
 * that cwd; paths therefore match the tree's relative
 * keys without the client guessing how the cwd relates to the repository root.
 */
narratorRoutes.get("/:id/file-tree-status", async (c) => {
	const narratorId = c.req.param("id");
	const cwd = await resolveNarratorCwd(narratorId);
	if (!cwd || !(await gitService.getRepositoryRoot(cwd))) {
		return c.json({ isGitRepo: false, files: [], totalFiles: 0, truncated: false });
	}

	// Share the same short-lived cache used by the Git panel. The watcher invalidates it
	// before broadcasting file activity, and concurrent file-tree surfaces then reuse the
	// one fresh Git query instead of each spawning their own set of processes.
	const status = await getStatusSummaryCached(cwd, { signal: c.req.raw.signal });
	return c.json({
		isGitRepo: true,
		files: status.files.map((file) => ({
			path: file.path,
			status: file.status,
			oldPath: file.oldPath,
			linesAdded: file.linesAdded,
			linesRemoved: file.linesRemoved,
		})),
		totalFiles: status.totalFiles,
		totalFilesExact: status.totalFilesExact,
		truncated: status.truncated === true || status.totalFiles > status.files.length,
	});
});

/**
 * What rolling back to `requestedBlockIndex` of a message would delete and restore; a
 * null index keeps the whole message (the edit-and-regenerate preview).
 */
async function rollbackPreviewResponse(
	c: Context,
	narratorId: string,
	messageId: string,
	requestedBlockIndex: number | null,
) {
	// Verify narrator exists
	const narrator = await db.query.narrators.findFirst({
		where: eq(narrators.id, narratorId),
		columns: { id: true },
	});
	if (!narrator) return c.json({ error: "Narrator not found" }, 404);

	const targetRef = await db.query.narratorMessageRefs.findFirst({
		where: and(
			eq(narratorMessageRefs.narratorId, narratorId),
			eq(narratorMessageRefs.messageId, messageId),
		),
		columns: { seq: true },
	});
	if (!targetRef) return c.json({ error: "Message not found for this narrator" }, 404);

	const targetMsg = fillBody(
		await db.query.narratorMessages.findFirst({
			where: eq(narratorMessages.id, messageId),
			...bodyColumns({ id: true, role: true, contentJson: true }),
		}),
	);
	if (!targetMsg) return c.json({ error: "Message not found" }, 404);

	const blocks = Array.isArray(targetMsg.contentJson)
		? (targetMsg.contentJson as { type: string; id?: string }[])
		: [];
	if (requestedBlockIndex !== null && requestedBlockIndex >= blocks.length) {
		return c.json({ error: `Block index ${requestedBlockIndex} out of range` }, 400);
	}

	// No index requested => keep the whole message, drop what follows.
	const effectiveBlockIndex =
		requestedBlockIndex === null
			? blocks.length - 1
			: normalizeRollbackBlockIndexForMessage(targetMsg.role, requestedBlockIndex, blocks.length);

	const principal = narratorPrincipalOf(c);
	const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(60_000)]);
	const prepared = await prepareLocalRevertAction(
		principal,
		narratorId,
		{
			action: requestedBlockIndex === null ? "edit_and_regenerate" : "rollback_to_block",
			messageId,
			...(requestedBlockIndex === null ? {} : { blockIndex: effectiveBlockIndex }),
			idempotencyKey: generateId(),
		},
		signal,
	);
	const page = prepared.plan
		? await listLocalRevertPlanFiles(principal, narratorId, prepared.plan.id, {
				limit: 100,
				signal,
			})
		: null;
	const files = (page?.items ?? []).map((file) => ({
		deviceId: file.identityJson.deviceId,
		filePath: file.identityJson.displayPath,
		willBeDeleted: file.desiredStateJson.kind === "absent",
	}));
	const preview = {
		available: prepared.plan?.coverageComplete === true,
		plan: prepared.plan,
		reason:
			"unavailable" in prepared
				? prepared.unavailable
				: prepared.plan?.coverageComplete === false
					? "incomplete_coverage"
					: undefined,
		files,
		conflicts: [],
		hasMore: page?.hasMore,
		totalFileCount: prepared.plan?.expectedFileCount,
		historySummary: prepared.historySummary,
	};
	return revertPreviewJson(c, {
		scope: DEFAULT_REVERT_SCOPE,
		affectedFiles: files,
		narratorScope: { ...preview, files },
		workspaceScope: { available: false, reason: "legacy_unverified", files: [], warnings: [] },
		deletedBlockCount:
			preview.historySummary?.deletedBlockCount ?? blocks.length - effectiveBlockIndex - 1,
		deletedMessageCount: preview.historySummary?.deletedMessageCount ?? 0,
	});
}

function notAToolUse(c: Context) {
	return c.json({ available: false, reason: "not_a_tool_use", files: [], conflicts: [] });
}

/** The files deleting the tool call `toolUseId` of a message would roll back. */
async function toolBlockDeletePreviewResponse(
	c: Context,
	narratorId: string,
	messageId: string,
	toolUseId: string,
) {
	const preview = await previewNarratorScopedForToolUses(narratorId, [{ messageId, toolUseId }], {
		withContents: true,
		principal: narratorPrincipalOf(c),
		signal: c.req.raw.signal,
	});
	return revertPreviewJson(c, {
		available: preview.available && preview.plan?.coverageComplete === true,
		...(preview.reason
			? { reason: preview.reason }
			: preview.plan?.coverageComplete === false
				? { reason: "incomplete_coverage" }
				: {}),
		files: preview.files.map(({ relPath: _relPath, ...file }) => file),
		conflicts: preview.conflicts,
		plan: preview.plan,
		totalFileCount: preview.totalFileCount,
		hasMore: preview.hasMore,
	});
}

/** Preview file state for a pending Write/Edit permission request */
narratorRoutes.get("/:id/permission-file-preview", async (c) => {
	const narratorId = c.req.param("id");
	const toolUseId = c.req.query("toolUseId");
	if (!toolUseId) return c.json({ error: "toolUseId query param is required" }, 400);

	const toolCall = await db.query.narratorToolCalls.findFirst({
		where: and(
			eq(narratorToolCalls.narratorId, narratorId),
			eq(narratorToolCalls.toolUseId, toolUseId),
		),
		columns: {
			toolUseId: true,
			toolName: true,
			inputJson: true,
			executionDeviceId: true,
			executionCwd: true,
			executionPathFlavor: true,
			resolvedFilePath: true,
			canonicalFilePath: true,
			runtimeGeneration: true,
			executionTargetsJson: true,
			deviceSelectionSource: true,
		},
	});
	if (!toolCall) return c.json({ error: "Tool call not found" }, 404);

	// StructSed records no replayable file identity until it has written, and its pending
	// input is a selector (symbol / address) rather than text. Preview it by re-running the
	// tool's own pipeline as a dry run against the frozen target: that reads the file and
	// resolves the address exactly as the approved call will, and writes nothing.
	if (toolCall.toolName === "StructSed") {
		const input =
			toolCall.inputJson &&
			typeof toolCall.inputJson === "object" &&
			!Array.isArray(toolCall.inputJson)
				? (toolCall.inputJson as Record<string, unknown>)
				: null;
		if (!input) return c.json({ error: "Tool call has no input" }, 400);
		const target = reconstructToolExecutionTarget(toolCall);
		const cwd = target?.cwd ?? (await resolveNarratorCwd(narratorId));
		if (!cwd) return c.json({ error: "Tool call has no working directory" }, 409);
		const outcome = await previewStructSedChange(input, {
			narratorId,
			cwd,
			signal: c.req.raw.signal,
			locale: (await getUserLanguage(c.get("user").sub)) as Locale,
			requestPermission: async () => ({ behavior: "deny", message: "preview only" }),
			...(target ? { executionTarget: target } : {}),
		});
		if ("error" in outcome) {
			return c.json({ error: outcome.error, code: "STRUCT_SED_PREVIEW_FAILED" }, 409);
		}
		return c.json({
			deviceId: target?.deviceId ?? "local",
			filePath: outcome.preview.filePath,
			currentContent: outcome.preview.before,
			previewContent: outcome.preview.after,
			diffHunks: outcome.diff?.hunks ?? [],
			...(outcome.diff?.omittedHunks ? { diffOmittedHunks: outcome.diff.omittedHunks } : {}),
			toolName: toolCall.toolName,
			inputJson: toolCall.inputJson,
		});
	}

	let identity: DeviceFileIdentity | null;
	try {
		identity = getToolCallFileIdentityStrict(toolCall, await resolveNarratorCwd(narratorId));
	} catch (error) {
		return c.json(fileHistoryConflictBody(error), 409);
	}
	if (!identity) return c.json({ error: "Tool call is not a file modification" }, 400);

	let currentContent: string | null;
	try {
		if (isFileHistoryEnabledForDevice(identity.deviceId)) {
			currentContent = await rebuildDeviceFileState(narratorId, identity);
		} else {
			const unavailable = () =>
				new AppError(
					"Current file cannot be read safely for this permission preview",
					409,
					"PERMISSION_FILE_PREVIEW_UNAVAILABLE",
				);
			const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(5_000)]);
			// Keep both frozen names: canonical identity does not replace the lexical
			// path, whose own secret/Read rules and later symlink changes still apply.
			const filePath = toolCall.resolvedFilePath;
			const deviceId = identity.deviceId;
			const expectedCanonicalPath = toolCall.canonicalFilePath;
			const expectedCwd = toolCall.executionCwd;
			const expectedGeneration = toolCall.runtimeGeneration;
			if (
				!filePath ||
				!expectedCanonicalPath ||
				!expectedCwd ||
				toolCall.executionDeviceId !== deviceId ||
				identity.pathFlavor !== localBackend.pathFlavor ||
				toolCall.executionPathFlavor !== localBackend.pathFlavor ||
				expectedGeneration !== localBackend.runtimeGeneration ||
				!localBackend.paths.isAbsolute(filePath) ||
				!localBackend.paths.isAbsolute(expectedCanonicalPath) ||
				!localBackend.paths.isAbsolute(expectedCwd) ||
				!localBackend.paths.equals(identity.filePath, expectedCanonicalPath)
			)
				throw unavailable();
			const authorizeCurrent = async () => {
				signal.throwIfAborted();
				let abort = () => {};
				const cancelled = new Promise<never>((_resolve, reject) => {
					abort = () => reject(unavailable());
					signal.addEventListener("abort", abort, { once: true });
					if (signal.aborted) abort();
				});
				try {
					// The formal read boundary authorizes the actual user, device, Read
					// rules and secret paths before any content IO. Ask is not approval.
					const current = await Promise.race([
						authorizeEditorReferenceContext(
							narratorId,
							c.get("user").sub,
							filePath,
							deviceId,
							"read",
						),
						cancelled,
					]);
					signal.throwIfAborted();
					const canonical = current.target.canonicalPath;
					if (
						current.backend.kind !== "local" ||
						current.backend.deviceId !== deviceId ||
						current.target.runtimeGeneration !== expectedGeneration ||
						!canonical ||
						!localBackend.paths.equals(canonical, expectedCanonicalPath) ||
						!localBackend.paths.equals(current.target.cwd, expectedCwd)
					)
						throw unavailable();
					return current;
				} catch {
					throw unavailable();
				} finally {
					signal.removeEventListener("abort", abort);
				}
			};
			const authorized = await authorizeCurrent();
			const boundary = checkWriteBoundary(filePath, [
				authorized.target.cwd,
				...(settings.paths.extraWritableDirs ?? []),
			]);
			if (
				!boundary.allowed ||
				!boundary.physicalPath ||
				!expectedCanonicalPath ||
				!localBackend.paths.equals(boundary.physicalPath, expectedCanonicalPath)
			)
				throw unavailable();
			const live = await localBackend.resolvePathIdentity(filePath, { signal }).catch(() => {
				throw unavailable();
			});
			if (!localBackend.paths.equals(live.canonicalPath, boundary.physicalPath))
				throw unavailable();
			if (!live.exists) currentContent = null;
			else {
				const read = await localBackend
					.readFileBytes(filePath, {
						maxBytes: 1024 * 1024,
						expectedResolvedPath: boundary.physicalPath,
						signal,
					})
					.catch(() => {
						throw unavailable();
					});
				if (read.truncated || looksBinary(read.bytes)) throw unavailable();
				currentContent = decodeFileBytes(read.bytes).text;
			}
			await authorizeCurrent();
		}
	} catch (error) {
		return c.json(fileHistoryConflictBody(error), 409);
	}

	// Simulate applying this tool call to get preview
	const fakeOrdered = {
		toolUseId,
		toolName: toolCall.toolName,
		inputJson: toolCall.inputJson,
		status: "success",
		messageId: "",
		seq: 0,
		createdAt: "",
	};
	// A diverged replay means this call can no longer be reproduced against the
	// rebuilt baseline. Report it instead of presenting a misleading preview.
	let previewContent: string | null;
	try {
		previewContent = applyToolCall(currentContent, fakeOrdered);
	} catch (error) {
		return c.json(fileHistoryConflictBody(error), 409);
	}
	const storedTargets = expandStoredExecutionTargets(toolCall.executionTargetsJson, toolCall);
	const executionPlan =
		storedTargets &&
		typeof storedTargets === "object" &&
		!Array.isArray(storedTargets) &&
		Array.isArray((storedTargets as { endpoints?: unknown }).endpoints)
			? storedTargets
			: null;
	const executionTargets = Array.isArray(storedTargets)
		? storedTargets
		: executionPlan
			? (executionPlan as { endpoints: Array<{ target?: unknown }> }).endpoints.map(
					(endpoint) => endpoint.target,
				)
			: [];

	return c.json({
		deviceId: identity.deviceId,
		filePath: identity.filePath,
		pathFlavor: identity.pathFlavor,
		identityKey: identity.identityKey,
		executionPathFlavor: toolCall.executionPathFlavor,
		lexicalPath: toolCall.resolvedFilePath,
		canonicalPath: toolCall.canonicalFilePath,
		runtimeGeneration: toolCall.runtimeGeneration,
		executionPlan,
		executionTargets,
		currentContent,
		previewContent,
		toolName: toolCall.toolName,
		inputJson: toolCall.inputJson,
	});
});

// Like the inbox, this view is private to readers of the named narrator. Never accept
// sender or recipient filters that could expand the endpoint's scope.
narratorRoutes.get("/:id/message-tasks", async (c) => {
	const id = c.req.param("id");
	// Reserved collection segments skip the router's generic /:id/* gate.
	if (!getAuthorizedNarratorGate(c, id, "read")) await requireNarratorGateAccess(c, id, "read");
	const { listAgentMessageTasks } = await import("../services/agent-message-task-view");
	c.header("Cache-Control", "private, no-store");
	return c.json(await listAgentMessageTasks(id, c.req.query("cursor"), c.req.raw.signal));
});

/** The session's goals and steps, its subagents' and their helpers' (`services/agent-steps.ts`). */
narratorRoutes.get("/:id/agent-steps", async (c) => {
	const id = c.req.param("id");
	if (!getAuthorizedNarratorGate(c, id, "read")) await requireNarratorGateAccess(c, id, "read");
	const { readAgentStepsTree } = await import("../services/agent-steps");
	c.header("Cache-Control", "private, no-store");
	return c.json(await readAgentStepsTree(id, c.req.raw.signal));
});

/** A person takes a goal of the session back. */
narratorRoutes.delete("/:id/goals/:goalId", async (c) => {
	const id = c.req.param("id");
	if (!getAuthorizedNarratorGate(c, id, "write")) await requireNarratorGateAccess(c, id, "write");
	const { removeAgentGoal } = await import("../services/agent-steps");
	return c.json({ removed: await removeAgentGoal(id, c.req.param("goalId")) });
});

// === Background task routes ===

/**
 * GET /api/narrators/:id/background-tasks
 * Cursor page, or a bounded compatibility snapshot for pre-paging clients.
 */
narratorRoutes.get("/:id/background-tasks", async (c) => {
	const parentNarratorId = c.req.param("id");
	const limitRaw = c.req.query("limit");
	const cursor = c.req.query("cursor");
	const limit = limitRaw != null ? Number.parseInt(limitRaw, 10) : undefined;
	const { backgroundTaskService } = await import("../services/background-task-service");
	// Old tabs do not send pagination parameters. Keep their required array shape
	// and active rows without restoring an unbounded full-history query.
	if (limitRaw === undefined && cursor === undefined) {
		return c.json(await backgroundTaskService.listLegacySnapshotByParent(parentNarratorId));
	}
	// In-process liveness (a subagent whose loop is running while its task row is
	// already terminal) is applied inside the service, not here: `activeCount`, the
	// `activeTasks` set, the paged rows and the delta upserts all have to agree, and
	// a route-only overlay left the badge disagreeing with the rows beside it.
	return c.json(
		await backgroundTaskService.listPageByParent(parentNarratorId, {
			cursor,
			limit: limit != null && !Number.isNaN(limit) ? limit : undefined,
		}),
	);
});

/**
 * GET /api/narrators/:id/background-tasks/resolve?target=…
 * Resolve an Await/Send target (task id, alias, or subagent narrator id) to the
 * subagent narrator id. A one-shot lookup so a tool card never has to fetch the
 * whole task list for a single id.
 */
narratorRoutes.get("/:id/background-tasks/resolve", async (c) => {
	const parentNarratorId = c.req.param("id");
	const target = c.req.query("target") ?? "";
	if (!target) throw new ValidationError("target is required");
	const { backgroundTaskService } = await import("../services/background-task-service");
	const subagentNarratorId = await backgroundTaskService.resolveSubagentNarratorId(
		parentNarratorId,
		target,
	);
	return c.json({ subagentNarratorId });
});

/**
 * POST /api/narrators/:id/background-tasks/:taskId/cancel
 * Stop active work represented by a background task card.
 */
narratorRoutes.post("/:id/background-tasks/:taskId/cancel", async (c) => {
	const parentNarratorId = c.req.param("id");
	const taskId = c.req.param("taskId");
	const { backgroundTaskService } = await import("../services/background-task-service");
	const task = await backgroundTaskService.getById(taskId);
	if (task && task.parentNarratorId !== parentNarratorId) {
		return c.json({ error: "Task does not belong to this narrator" }, 403);
	}

	// A transfer's projection row cannot be cancelled on its own: the work lives in
	// the owning `device_transfer_tasks` row, which holds the resume checkpoint. Only
	// cancelling that discards the checkpoint and aborts the in-flight run — marking
	// the projection alone would show "cancelled" while bytes kept moving.
	if (task?.type === "transfer") {
		if (!task.transferTaskId) {
			return c.json({ error: "Transfer task has no owning transfer record" }, 409);
		}
		const { cancelDeviceTransferTaskById } = await import("../services/device-transfer-service");
		const cancelled = await cancelDeviceTransferTaskById(task.transferTaskId);
		if (!cancelled) {
			return c.json({ error: "Transfer is not cancellable" }, 409);
		}
		// The projection follows from the runner's own terminal report, so it is not
		// written here — one owner, one writer.
		return c.json({
			success: true,
			cancelledTask: true,
			interruptedContinuation: false,
			cancelledChildren: 0,
		});
	}

	const subagentId = task?.type === "agent" ? (task.subagentNarratorId ?? task.id) : taskId;
	const subagent = await narratorService
		.getById(subagentId, undefined, { signal: c.req.raw.signal })
		.catch((error: unknown) => {
			if (error instanceof NotFoundError) return null;
			throw error;
		});
	if (!task && subagent?.parentNarratorId !== parentNarratorId) {
		return c.json({ error: "Task is not running or does not exist" }, 404);
	}

	let cancelledTask = false;
	if (task?.status === "running") {
		cancelledTask = await backgroundTaskService.cancel(task.id);
	}

	let interruptedContinuation = false;
	const hasActiveContinuation =
		!!subagent &&
		(subagent.status === "working" ||
			subagent.status === "waiting" ||
			isNarratorActive(subagent.id) ||
			isLoopRunning(subagent.id));
	if (subagent && hasActiveContinuation) {
		const { controlRun } = await import("../services/agent-runtime/run");
		interruptedContinuation = await controlRun(subagent.id, {
			kind: "cancel",
			reason: "Cancelled",
		});
		if (!interruptedContinuation && (isNarratorActive(subagent.id) || isLoopRunning(subagent.id))) {
			interruptedContinuation = interruptNarrator(subagent.id);
		}
	}

	const cancelledChildren = subagent
		? await backgroundTaskService.cancelRunningByParent(subagent.id)
		: 0;

	if (!task && subagent?.isBackground && subagent.backgroundStatus === "running") {
		const { cancelBackgroundTask } = await import("../services/narrator-subagent");
		cancelledTask = await cancelBackgroundTask(subagent.id);
	}

	if (cancelledTask || interruptedContinuation || cancelledChildren > 0) {
		return c.json({
			success: true,
			cancelledTask,
			interruptedContinuation,
			cancelledChildren,
		});
	}

	return c.json({ error: "Task has no active work to stop" }, 404);
});

/**
 * GET /api/narrators/:id/background-tasks/:taskId/output
 * Get full output of a background bash task.
 */
narratorRoutes.get("/:id/background-tasks/:taskId/output", async (c) => {
	const narratorId = c.req.param("id");
	const taskId = c.req.param("taskId");
	const { backgroundTaskService } = await import("../services/background-task-service");
	const task = await backgroundTaskService.getById(taskId);
	if (!task) {
		return c.json({ error: "Task not found" }, 404);
	}
	if (task.parentNarratorId !== narratorId) {
		return c.json({ error: "Task does not belong to this narrator" }, 403);
	}
	return c.json({ output: task.output, status: task.status });
});

/**
 * GET /api/narrators/:id/background-tasks/:taskId/output/tail
 * Bounded tail of a background task's output. While a bash task is still
 * running this serves the live in-memory buffer, so the task panel can poll it
 * for a real-time view without ever materializing the whole output.
 */
narratorRoutes.get("/:id/background-tasks/:taskId/output/tail", async (c) => {
	const narratorId = c.req.param("id");
	const taskId = c.req.param("taskId");
	const requestedChars = Number.parseInt(c.req.query("chars") ?? "", 10);
	const { backgroundTaskService, OUTPUT_TAIL_MAX_CHARS } =
		await import("../services/background-task-service");
	const task = await backgroundTaskService.getById(taskId);
	if (!task) {
		return c.json({ error: "Task not found" }, 404);
	}
	if (task.parentNarratorId !== narratorId) {
		return c.json({ error: "Task does not belong to this narrator" }, 403);
	}
	const tail = await backgroundTaskService.readOutputTail(
		taskId,
		Number.isFinite(requestedChars) && requestedChars > 0 ? requestedChars : OUTPUT_TAIL_MAX_CHARS,
	);
	if (!tail) {
		return c.json({ error: "Task not found" }, 404);
	}
	return c.json(tail);
});

// ── Whitelist directories ──────────────────────────────────

narratorRoutes.get("/:id/whitelist-dirs", async (c) => {
	const id = c.req.param("id");
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal }); // ensure exists
	const rules = await permissionRuleService.listNarratorRules(id);
	return c.json(rules.directoryWhitelist);
});

narratorRoutes.post("/:id/whitelist-dirs", async (c) => {
	const id = c.req.param("id");
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	const body = await c.req.json();
	const parsed = createWhitelistDirSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const rule = await permissionRuleService.createNarratorRule(id, {
		ruleType: "directoryWhitelist",
		value: parsed.data,
	});
	return c.json(rule, 201);
});

narratorRoutes.patch("/whitelist-dirs/:dirId", async (c) => {
	const dirId = c.req.param("dirId");
	const body = await c.req.json();
	const parsed = updateWhitelistDirSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const existing = await readQueryFirst(
		db.query.narratorWhitelistDirs.findMany({
			limit: 1,
			where: eq(narratorWhitelistDirs.id, dirId),
		}),
		narratorSurfaceReadOptions({ signal: c.req.raw.signal }),
	);
	if (!existing) throw new NotFoundError("Whitelist directory", dirId);
	const rule = await permissionRuleService.updateNarratorRule(
		existing.narratorId,
		{
			ruleType: "directoryWhitelist",
			value: { ...existing, ...parsed.data, id: dirId },
		},
		{ ruleType: "directoryWhitelist", value: existing },
	);
	return c.json(rule);
});

narratorRoutes.delete("/whitelist-dirs/:dirId", async (c) => {
	const dirId = c.req.param("dirId");
	const existing = await readQueryFirst(
		db.query.narratorWhitelistDirs.findMany({
			limit: 1,
			where: eq(narratorWhitelistDirs.id, dirId),
			columns: { narratorId: true },
		}),
		narratorSurfaceReadOptions({ signal: c.req.raw.signal }),
	);
	if (!existing) throw new NotFoundError("Whitelist directory", dirId);
	await permissionRuleService.deleteNarratorRule(existing.narratorId, "directoryWhitelist", dirId);
	return c.json({ ok: true });
});

// ── Blacklist directories ──────────────────────────────────

narratorRoutes.get("/:id/blacklist-dirs", async (c) => {
	const id = c.req.param("id");
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal }); // ensure exists
	const rules = await permissionRuleService.listNarratorRules(id);
	return c.json(rules.directoryBlacklist);
});

narratorRoutes.post("/:id/blacklist-dirs", async (c) => {
	const id = c.req.param("id");
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	const body = await c.req.json();
	const parsed = createBlacklistDirSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const rule = await permissionRuleService.createNarratorRule(id, {
		ruleType: "directoryBlacklist",
		value: parsed.data,
	});
	return c.json(rule, 201);
});

narratorRoutes.patch("/blacklist-dirs/:dirId", async (c) => {
	const dirId = c.req.param("dirId");
	const body = await c.req.json();
	const parsed = updateBlacklistDirSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const existing = await readQueryFirst(
		db.query.narratorBlacklistDirs.findMany({
			limit: 1,
			where: eq(narratorBlacklistDirs.id, dirId),
		}),
		narratorSurfaceReadOptions({ signal: c.req.raw.signal }),
	);
	if (!existing) throw new NotFoundError("Blacklist directory", dirId);
	const rule = await permissionRuleService.updateNarratorRule(
		existing.narratorId,
		{
			ruleType: "directoryBlacklist",
			value: { ...existing, ...parsed.data, id: dirId },
		},
		{ ruleType: "directoryBlacklist", value: existing },
	);
	return c.json(rule);
});

narratorRoutes.delete("/blacklist-dirs/:dirId", async (c) => {
	const dirId = c.req.param("dirId");
	const existing = await readQueryFirst(
		db.query.narratorBlacklistDirs.findMany({
			limit: 1,
			where: eq(narratorBlacklistDirs.id, dirId),
			columns: { narratorId: true },
		}),
		narratorSurfaceReadOptions({ signal: c.req.raw.signal }),
	);
	if (!existing) throw new NotFoundError("Blacklist directory", dirId);
	await permissionRuleService.deleteNarratorRule(existing.narratorId, "directoryBlacklist", dirId);
	return c.json({ ok: true });
});

// ── Command whitelist ──────────────────────────────────────

narratorRoutes.get("/:id/cmd-whitelist", async (c) => {
	const id = c.req.param("id");
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	const rules = await permissionRuleService.listNarratorRules(id);
	return c.json(rules.commandWhitelist);
});

narratorRoutes.post("/:id/cmd-whitelist", async (c) => {
	const id = c.req.param("id");
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	const body = await c.req.json();
	const parsed = createWhitelistCmdSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const rule = await permissionRuleService.createNarratorRule(id, {
		ruleType: "commandWhitelist",
		value: parsed.data,
	});
	return c.json(rule, 201);
});

narratorRoutes.patch("/cmd-whitelist/:entryId", async (c) => {
	const entryId = c.req.param("entryId");
	const body = await c.req.json();
	const parsed = updateWhitelistCmdSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const existing = await readQueryFirst(
		db.query.narratorWhitelistCmds.findMany({
			limit: 1,
			where: eq(narratorWhitelistCmds.id, entryId),
		}),
		narratorSurfaceReadOptions({ signal: c.req.raw.signal }),
	);
	if (!existing) throw new NotFoundError("Whitelist command", entryId);
	const rule = await permissionRuleService.updateNarratorRule(
		existing.narratorId,
		{
			ruleType: "commandWhitelist",
			value: { ...existing, ...parsed.data, id: entryId },
		},
		{ ruleType: "commandWhitelist", value: existing },
	);
	return c.json(rule);
});

narratorRoutes.delete("/cmd-whitelist/:entryId", async (c) => {
	const entryId = c.req.param("entryId");
	const existing = await readQueryFirst(
		db.query.narratorWhitelistCmds.findMany({
			limit: 1,
			where: eq(narratorWhitelistCmds.id, entryId),
			columns: { narratorId: true },
		}),
		narratorSurfaceReadOptions({ signal: c.req.raw.signal }),
	);
	if (!existing) throw new NotFoundError("Whitelist command", entryId);
	await permissionRuleService.deleteNarratorRule(existing.narratorId, "commandWhitelist", entryId);
	return c.json({ ok: true });
});

// ── Command blacklist ──────────────────────────────────────

narratorRoutes.get("/:id/cmd-blacklist", async (c) => {
	const id = c.req.param("id");
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	const rules = await permissionRuleService.listNarratorRules(id);
	return c.json(rules.commandBlacklist);
});

narratorRoutes.post("/:id/cmd-blacklist", async (c) => {
	const id = c.req.param("id");
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal });
	const body = await c.req.json();
	const parsed = createBlacklistCmdSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const rule = await permissionRuleService.createNarratorRule(id, {
		ruleType: "commandBlacklist",
		value: parsed.data,
	});
	return c.json(rule, 201);
});

narratorRoutes.patch("/cmd-blacklist/:entryId", async (c) => {
	const entryId = c.req.param("entryId");
	const body = await c.req.json();
	const parsed = updateBlacklistCmdSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const existing = await readQueryFirst(
		db.query.narratorBlacklistCmds.findMany({
			limit: 1,
			where: eq(narratorBlacklistCmds.id, entryId),
		}),
		narratorSurfaceReadOptions({ signal: c.req.raw.signal }),
	);
	if (!existing) throw new NotFoundError("Blacklist command", entryId);
	const rule = await permissionRuleService.updateNarratorRule(
		existing.narratorId,
		{
			ruleType: "commandBlacklist",
			value: { ...existing, ...parsed.data, id: entryId },
		},
		{ ruleType: "commandBlacklist", value: existing },
	);
	return c.json(rule);
});

narratorRoutes.delete("/cmd-blacklist/:entryId", async (c) => {
	const entryId = c.req.param("entryId");
	const existing = await readQueryFirst(
		db.query.narratorBlacklistCmds.findMany({
			limit: 1,
			where: eq(narratorBlacklistCmds.id, entryId),
			columns: { narratorId: true },
		}),
		narratorSurfaceReadOptions({ signal: c.req.raw.signal }),
	);
	if (!existing) throw new NotFoundError("Blacklist command", entryId);
	await permissionRuleService.deleteNarratorRule(existing.narratorId, "commandBlacklist", entryId);
	return c.json({ ok: true });
});

// ── Optional tools ───────────────────────────────────────────────────────────

/**
 * Whether one optional tool is currently visible to the model for this narrator.
 * Used by tool panels (e.g. the Browser dock) to offer a one-click load button
 * when the session has no such tool yet.
 */
narratorRoutes.get("/:id/optional-tools/:toolId", async (c) => {
	const id = c.req.param("id");
	const toolId = c.req.param("toolId");
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal }); // 404 if missing

	const routine = getBuiltinToolRoutines().find((r) => r.id === toolId && r.tool);
	if (!routine?.tool) throw new NotFoundError("OptionalTool", toolId);

	// A routine can control several registry tools; the tool is only fully
	// available once every one of them resolves as loaded.
	const toolNames = getBuiltinToolNames(routine.tool);
	const states = await Promise.all(
		toolNames.map((toolName) => resolveOptionalToolState(id, toolName, c.get("user").sub)),
	);
	const disabledByTrait = states.some((s) => s.state === "disabled_by_trait");
	const loaded = !disabledByTrait && states.every((s) => s.state === "loaded");

	return c.json({
		toolId,
		toolNames,
		loaded,
		disabledByTrait,
		globallyEnabled: states.every((s) => s.globallyEnabled),
	});
});

/** Load an optional tool into the session — same effect as `/load <toolId>`. */
narratorRoutes.post("/:id/optional-tools/:toolId/load", async (c) => {
	const id = c.req.param("id");
	const toolId = c.req.param("toolId");
	const userId = c.get("user").sub;
	await narratorService.getById(id, undefined, { signal: c.req.raw.signal }); // 404 if missing

	const routine = getBuiltinToolRoutines().find((r) => r.id === toolId && r.tool);
	if (!routine?.tool) throw new NotFoundError("OptionalTool", toolId);

	const toolNames = getBuiltinToolNames(routine.tool);
	const locale = await getUserLanguage(userId);
	// Reuse the slash-command handler so admin gating, trait deny-lists, the
	// display message and the model-visible notice all behave identically.
	const result = await handleLoadToolCommand(
		id,
		{
			resolved: true,
			loadTool: routine.tool.toolName,
			...(toolNames.length > 1 ? { loadTools: toolNames, loadToolId: routine.id } : {}),
			rawCommand: `/load ${toolId}`,
		},
		locale,
		userId,
	);
	return c.json(result);
});

// ── Browser sessions ─────────────────────────────────────────────────────────

narratorRoutes.get("/:id/browser-sessions", (c) => {
	const narratorId = c.req.param("id");
	const sessions = listBrowserSessions(narratorId);
	return c.json(sessions.map((s) => ({ ...s, viewport: DEFAULT_VIEWPORT })));
});

narratorRoutes.patch("/:id/browser-sessions/:sessionId/ttl", async (c) => {
	const narratorId = c.req.param("id");
	const sessionId = c.req.param("sessionId");
	const body = await c.req.json().catch(() => ({}));
	const ttlMs = Number((body as { ttlMs?: unknown }).ttlMs);
	if (!Number.isFinite(ttlMs) || !Number.isInteger(ttlMs)) {
		throw new ValidationError("ttlMs must be an integer number of milliseconds");
	}
	if (ttlMs < MIN_SESSION_TTL_MS || ttlMs > MAX_SESSION_TTL_MS) {
		throw new ValidationError(
			`ttlMs must be between ${MIN_SESSION_TTL_MS} and ${MAX_SESSION_TTL_MS}`,
		);
	}
	const session = setBrowserSessionTtl(narratorId, sessionId, ttlMs);
	if (!session) throw new NotFoundError("BrowserSession", sessionId);
	return c.json({
		ok: true,
		session: {
			id: session.id,
			url: session.page.url(),
			lastActivity: session.lastActivity,
			ttlMs: session.ttlMs,
			expiresAt: session.lastActivity + session.ttlMs,
			headless: session.headless,
			tracing: session.tracing
				? { active: session.tracing.active, startedAt: session.tracing.startedAt }
				: null,
			networkRequestCount: session.networkRequests.length,
			networkCaptureEnabled: session.networkCaptureEnabled,
		},
	});
});

narratorRoutes.delete("/:id/browser-sessions/:sessionId", async (c) => {
	const narratorId = c.req.param("id");
	const sessionId = c.req.param("sessionId");

	// Check if tracing was active before closing — we need to notify the model
	const session = getBrowserSession(narratorId, sessionId);
	const hadTracing = session?.tracing?.active ?? false;

	const closed = await closeBrowserSession(narratorId, sessionId);
	if (!closed) throw new NotFoundError("BrowserSession", sessionId);

	if (hadTracing) {
		const text =
			`[System] Browser session ${sessionId} was closed by the user while performance tracing was active. ` +
			`The trace data was discarded. If you need a trace, start a new session and recording.`;
		const msg = await narratorService.persistSystemMessage(narratorId, text);
		broadcastToNarrator(narratorId, {
			type: "message",
			narratorId,
			message: {
				id: msg.id,
				narratorId,
				role: "sys",
				contentJson: msg.contentJson,
				contentText: msg.contentText,
				createdAt: msg.createdAt,
				children: [],
			},
		});
	}

	return c.json({ ok: true });
});

/**
 * Capture a screenshot as a PNG response.
 *
 * Chrome can refuse to produce a frame (occluded headed window, lost GPU surface, wedged target).
 * That is an upstream browser condition, not a server bug, so it is reported as 502 with a readable
 * message instead of bubbling up as an anonymous 500 plus a stack trace in the logs.
 */
async function browserScreenshotResponse(session: BrowserSessionType): Promise<Response> {
	let result: Awaited<ReturnType<typeof browserScreenshot>>;
	try {
		result = await browserScreenshot(session);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		logger.warn("Browser screenshot capture failed", {
			narratorId: session.narratorId,
			sessionId: session.id,
			error: message.slice(0, 300),
		});
		return Response.json(
			{ error: `Browser screenshot failed: ${message}`, code: "BROWSER_SCREENSHOT_FAILED" },
			{ status: 502 },
		);
	}
	const buffer = Buffer.from(result.base64, "base64");
	return new Response(buffer, {
		headers: {
			"Content-Type": "image/png",
			"Cache-Control": "no-store",
		},
	});
}

narratorRoutes.get("/:id/browser-sessions/:sessionId/screenshot", async (c) => {
	const narratorId = c.req.param("id");
	const sessionId = c.req.param("sessionId");
	const session = getBrowserSession(narratorId, sessionId);
	if (!session) throw new NotFoundError("BrowserSession", sessionId);
	return browserScreenshotResponse(session);
});

narratorRoutes.post("/:id/browser-sessions/:sessionId/interact", async (c) => {
	const narratorId = c.req.param("id");
	const sessionId = c.req.param("sessionId");
	const session = getBrowserSession(narratorId, sessionId);
	if (!session) throw new NotFoundError("BrowserSession", sessionId);

	const rawBody = await c.req.json().catch(() => ({}));
	const parsed = browserInteractSchema.safeParse(rawBody);
	if (!parsed.success) {
		return c.json({ error: parsed.error.issues[0]?.message ?? "Invalid interact request" }, 400);
	}
	const { action, coordinate, endCoordinate, direction, amount, text, key, keys } = parsed.data;

	const { page } = session;

	switch (action) {
		case "click":
			await browserClick(session, "", { coordinate });
			break;
		case "scroll": {
			const scrollDirection = direction ?? "down";
			const scrollAmount = amount ?? 300;
			await browserScroll(session, {
				direction: scrollDirection,
				amount: scrollAmount,
				coordinate,
			});
			break;
		}
		case "drag": {
			// Presence of coordinate/endCoordinate is guaranteed by the schema.
			if (!coordinate || !endCoordinate) break;
			touchSessionVisual(session);
			await page.mouse.move(coordinate.x, coordinate.y);
			await page.mouse.down();
			await page.mouse.move(endCoordinate.x, endCoordinate.y, { steps: 10 });
			await page.mouse.up();
			break;
		}
		case "type": {
			if (keys) {
				// Batch: execute a sequence of key/text inputs in order
				for (const item of keys) {
					if (item.key) {
						await browserType(session, { key: item.key });
					} else if (item.text) {
						await browserType(session, { value: item.text });
					}
				}
			} else {
				await browserType(session, { value: text, key });
			}
			break;
		}
	}

	// Return fresh screenshot after the interaction
	return browserScreenshotResponse(session);
});

narratorRoutes.post("/:id/browser-sessions/:sessionId/stop-tracing", async (c) => {
	const narratorId = c.req.param("id");
	const sessionId = c.req.param("sessionId");
	const stopped = await stopBrowserTracing(narratorId, sessionId);
	if (!stopped) throw new NotFoundError("BrowserSession", sessionId);

	// Inject a system message so the model knows tracing was stopped externally
	const text =
		`[System] Performance tracing on browser session ${sessionId} was stopped by the user from the management panel. ` +
		`The trace data was discarded. If you need a trace, start a new recording with perf_start.`;
	const msg = await narratorService.persistSystemMessage(narratorId, text);
	broadcastToNarrator(narratorId, {
		type: "message",
		narratorId,
		message: {
			id: msg.id,
			narratorId,
			role: "sys",
			contentJson: msg.contentJson,
			contentText: msg.contentText,
			createdAt: msg.createdAt,
			children: [],
		},
	});

	return c.json({ ok: true });
});
