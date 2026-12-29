import { MAX_COMPOSER_QUOTE_CHARS, parseComposerDocument } from "@shared/composer-document";
import { FAST_MODE_OVERRIDE_VALUES } from "@shared/fast-mode";
import { FILE_CHANGE_LIMITS } from "@shared/file-change-protocol";
import {
	HUMAN_ATTENTION_DEFAULT_PAGE_SIZE,
	HUMAN_ATTENTION_MAX_PAGE_SIZE,
} from "@shared/human-attention";
import { MAX_MEDIA_ATTACHMENTS } from "@shared/media-attachments";
import {
	handleLength,
	isValidHandle,
	MAX_HANDLE_LENGTH,
	MIN_HANDLE_LENGTH,
} from "@shared/narrator-handle";
import { MAX_NARRATOR_DRAFT_CHARS } from "@shared/narrator-limits";
import { PROMPT_OPTIMIZE_CONTEXT_MESSAGES } from "@shared/prompt-optimize";
import {
	QUESTION_ANSWER_MAX_BYTES,
	QUESTION_TOOL_CALL_BATCH_LIMIT,
	questionBytes,
} from "@shared/question-protocol";
import {
	MAX_EDIT_IMAGES_PER_MESSAGE,
	MAX_EDIT_TEXT_FILES_PER_MESSAGE,
} from "@shared/text-file-types";
import { z } from "zod";
import { permissionModeSchema } from "../permission-modes";
import { legacyRuleDeviceScopeSchema, pathFlavorSchema, ruleTargetSelectorSchema } from "./common";
import { fileReferencesSchema } from "./file-references";

export const modelTraceOptionsSchema = z.strictObject({
	fork: z.boolean().optional(),
	calibrate: z.boolean().optional(),
});

export const modelTraceCalibrationSchema = z.strictObject({
	resultId: z
		.string()
		.min(1)
		.max(128)
		.regex(/^[A-Za-z0-9_-]+$/),
});

const composerDocumentSchema = z
	.unknown()
	.transform((value, ctx) => {
		try {
			return parseComposerDocument(value);
		} catch {
			ctx.addIssue({ code: "custom", message: "Invalid composer document" });
			return z.NEVER;
		}
	})
	.optional();

const reasoningEffortSchema = z.enum(["none", "low", "medium", "high", "xhigh", "max"]);
const booleanOverrideSchema = z.enum(["inherit", "on", "off"]);
const dangerReflectionOverrideSchema = z.enum([
	"inherit",
	"on",
	"off",
	"light",
	"standard",
	"strict",
]);
const autoContinuationOverrideSchema = z.enum([
	"inherit",
	"always",
	"blockStop",
	"protectedOnly",
	"off",
]);

/**
 * Handle for "named narrators": globally-unique, human-friendly mention target.
 * Preserves the original case the user typed. Allowed chars: Unicode letters
 * (incl. CJK), Unicode digits, `_`, `-` — must start with a letter/digit.
 * Length 2-32 code points. Matching + uniqueness are case-insensitive (handled
 * by the service layer via `foldHandle`), so the stored value keeps its case.
 */
export const narratorHandleSchema = z
	.string()
	.trim()
	.refine((s) => handleLength(s) >= MIN_HANDLE_LENGTH && handleLength(s) <= MAX_HANDLE_LENGTH, {
		message: `handle must be ${MIN_HANDLE_LENGTH}-${MAX_HANDLE_LENGTH} characters`,
	})
	.refine((s) => isValidHandle(s), {
		message: "handle must start with a letter or digit and contain only letters, digits, _ or -",
	});

export const createNarratorSchema = z.object({
	/** 自定义会话标题；留空（或不传）时由首条消息自动命名。 */
	title: z.string().trim().min(1).max(200).optional(),
	contextProjectId: z.string().min(1).max(128).nullish(),
	/**
	 * Project whose scope authorizes a project-scoped execution device for this
	 * creation. It is stored as the narrator's contextProjectId so runtime device
	 * resolution finds the device, but unlike contextProjectId it does not select
	 * the project-page visibility defaults (sidebar sessions stay private under
	 * "auto").
	 */
	deviceProjectId: z.string().trim().min(1).max(128).nullish(),
	type: z.enum(["primary"]).optional(),
	model: z.string().optional(),
	systemPrompt: z.string().max(10000).optional(),
	permissionMode: permissionModeSchema.optional(),
	startInPlanMode: z.boolean().optional(),
	cwd: z.string().min(1).max(4096).optional(),
	/**
	 * Execution device the session starts on. Null/"local" (and omission) mean the
	 * NarraFork server; a remote id must be one the caller can see and that is online,
	 * and `cwd` is then an absolute path on that device, in its own grammar.
	 */
	deviceId: z.string().trim().min(1).max(128).nullish(),
	reasoningEffort: reasoningEffortSchema.nullable().optional(),
	/** @deprecated Use fastModeOverride. Kept so older clients keep working. */
	fastMode: z.boolean().optional(),
	fastModeOverride: z.enum(FAST_MODE_OVERRIDE_VALUES).optional(),
	relaxedPlan: z.boolean().optional(),
	planReflectionAutoApproveOverride: booleanOverrideSchema.optional(),
	dangerReflectionOverride: dangerReflectionOverrideSchema.optional(),
	questionReflectionOverride: booleanOverrideSchema.optional(),
	compactUsePrimaryModelOverride: booleanOverrideSchema.optional(),
	codeModeOverride: booleanOverrideSchema.optional(),
	autoContinuationOverride: autoContinuationOverrideSchema.optional(),
	behaviorFenceIntervalOverride: z
		.number()
		.int()
		.min(-1)
		.max(1000)
		.refine((v) => v === -1 || v >= 5, {
			message: "Interval must be -1 or at least 5",
		})
		.nullable()
		.optional(),
	tasksReminderIntervalOverride: z
		.number()
		.int()
		.min(-1)
		.max(1000)
		.refine((v) => v === -1 || v >= 5, {
			message: "Interval must be -1 or at least 5",
		})
		.nullable()
		.optional(),
	behaviorFenceAttachOverride: booleanOverrideSchema.optional(),
	// Named narrator: when makeNamed is true, handle is required and the narrator
	// gets the "named" trait. Named narrators are standalone, long-lived, and
	// mentionable via @handle in any session.
	makeNamed: z.boolean().optional(),
	handle: narratorHandleSchema.optional(),
	// Specialized standalone narrator kind. All must be standalone.
	//   "knowledge" → Knowledge Steward (knowledge-base mgmt): preinstalls the knowledge
	//                 toolset and a steward system prompt.
	//   "setup"     → Setup Assistant (installs missing system dependencies): preinstalls
	//                 Terminal and a setup-assistant system prompt.
	//   "bot"       → a bot: people talk to it in a chat room and see only what it sends
	//                 them with Send({ user }). Requires `title`, its name in that room.
	kind: z.enum(["knowledge", "setup", "bot"]).optional(),
});

/**
 * Spawn a Setup Assistant narrator.
 *
 * `authorization` is how much authority the user grants it:
 *   "full"    → bypassPermissions + strict danger reflection (no approval cards,
 *               but the agent must still justify non-read-only work)
 *   "default" → normal permission mode; sudo/package commands ask each time
 * Declining is not a value here — the client simply does not call this endpoint.
 */
export const createSetupAssistantSchema = z.object({
	authorization: z.enum(["full", "default"]).default("default"),
});

/** Update a narrator's handle (rename / claim / clear a named narrator handle). */
export const updateNarratorHandleSchema = z.object({
	handle: narratorHandleSchema.nullable(),
});

export const codexUpdateCredentialSchema = z.object({
	displayName: z.string().optional(),
	priority: z.number().optional(),
	useCreditQuota: z.boolean().optional(),
	/** Network identity; validated by `normalizeCredentialNetwork`. `null` clears it. */
	network: z.unknown().optional(),
});

const codexGroupNameSchema = z.string().trim().min(1).max(64);

export const codexCreateGroupSchema = z.object({
	name: codexGroupNameSchema,
	/** Chosen for the caller when absent. */
	prefix: z
		.string()
		.trim()
		.regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
		.optional(),
	credentialIds: z.array(z.string()).max(1000).optional(),
});

export const codexRenameGroupSchema = z.object({ name: codexGroupNameSchema });

/** `groupId: null` puts the accounts back into the built-in Codex group. */
export const codexMoveAccountsSchema = z.object({
	credentialIds: z.array(z.string()).min(1).max(1000),
	groupId: z.string().nullable(),
});

export const codexUseWebSocketSchema = z.object({
	useWebSocket: z.boolean().optional(),
});

export const codexUseWebSearchSchema = z.object({
	useWebSearch: z.boolean().optional(),
});

export const codexUseImageGenerationSchema = z.object({
	useImageGeneration: z.boolean().optional(),
});

/**
 * Manually pasted Codex OAuth callback URL (remote deployments where the
 * localhost redirect can't reach the server). Accepts a full URL, a bare query
 * string, or the raw code value, so validation only caps the length.
 */
export const codexBrowserCallbackSchema = z.object({
	callbackUrl: z.string().min(1).max(4096),
});

export const codexTierOrderSchema = z.object({
	tierOrder: z.array(z.enum(["free", "plus", "team", "k12", "prolite", "pro", "other"])).max(7),
});

/** Codex client fingerprint config (User-Agent mode + extra headers + emulation). */
export const codexFingerprintSchema = z.object({
	userAgentMode: z.enum(["narrafork", "claude-code", "codex", "custom"]).optional(),
	customUserAgent: z.string().max(500).optional(),
	extraHeaders: z.record(z.string(), z.string().max(2048)).optional(),
});

export const bufferQueueModeSchema = z.enum(["turn", "tool", "interrupt"]);
export const updateBufferedMessageModeSchema = z.object({ mode: bufferQueueModeSchema }).strict();

export const clientSubmissionIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);

export const sendMessageSchema = z
	.object({
		message: z.string().default(""),
		clientSubmissionId: clientSubmissionIdSchema.optional(),
		priority: z.boolean().optional(),
		interrupt: z.boolean().optional(),
		queueMode: bufferQueueModeSchema.optional(),
		fileReferences: fileReferencesSchema.optional(),
		composerDocument: composerDocumentSchema,
	})
	.refine((body) => !!body.message.trim() || !!body.fileReferences?.length, {
		message: "message or an attachment is required",
	});

export const updateNarratorDraftSchema = z.object({
	text: z.string().max(MAX_NARRATOR_DRAFT_CHARS),
	fileReferences: fileReferencesSchema.optional(),
	composerDocument: composerDocumentSchema,
	sourceId: z.string().min(1).max(120).optional(),
	/** The revision the writer last saw; lets other editors tell continuation from overwrite. */
	baseRevision: z.number().int().nonnegative().optional(),
});

export const restoreNarratorDraftSchema = z.object({
	sourceId: z.string().min(1).max(120).optional(),
});

/**
 * How wide a file rollback reaches.
 *
 * Omitted means the server default (`narrator`), which undoes only the requesting
 * narrator's own changes — a shared worktree makes discarding another actor's work
 * the more dangerous default.
 */
export const revertScopeSchema = z.literal("narrator").optional();

const revertPlanIdentifierSchema = z
	.string()
	.min(1)
	.max(256)
	.refine(
		(value) => !value.includes("\0") && Buffer.byteLength(value) <= 256,
		"Invalid bounded identifier",
	);
export const revertPlanIdSchema = z.string().regex(/^[A-Za-z0-9_-]{21}$/);
const revertPlanSelectorSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("all") }).strict(),
	z
		.object({
			kind: z.literal("from_seq"),
			minSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
		})
		.strict(),
	z
		.object({
			kind: z.literal("messages"),
			messageIds: z
				.array(revertPlanIdentifierSchema)
				.min(1)
				.max(FILE_CHANGE_LIMITS.historyMessageRefChanges),
		})
		.strict(),
	z
		.object({
			kind: z.literal("tool_calls"),
			toolCallIds: z
				.array(revertPlanIdentifierSchema)
				.min(1)
				.max(FILE_CHANGE_LIMITS.historyToolRelatedChanges),
		})
		.strict(),
	z
		.object({
			kind: z.literal("after_block"),
			messageId: revertPlanIdentifierSchema,
			keepThroughBlockIndex: z
				.number()
				.int()
				.min(-1)
				.max(FILE_CHANGE_LIMITS.historyToolRelatedChanges),
		})
		.strict(),
]);
/** Preview only. No client-supplied subject/project/raw refs, proof, or scope upgrade. */
export const createRevertPlanSchema = z
	.object({
		idempotencyKey: revertPlanIdentifierSchema,
		expectedMessageVersion: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
		kind: z.enum(["revert", "history_delete", "rollback_to_block"]),
		revertScope: z.literal("narrator").default("narrator"),
		selector: revertPlanSelectorSchema,
	})
	.strict()
	.refine(
		(value) => value.kind !== "rollback_to_block" || value.selector.kind === "after_block",
		"Block rollback requires an after_block selector",
	);
export const revertActionSchema = z.enum([
	"revert_files",
	"rollback_to_block",
	"delete_tool_block",
	"edit_and_regenerate",
]);
export const createRevertActionPreviewSchema = z
	.object({
		action: revertActionSchema,
		messageId: revertPlanIdentifierSchema,
		blockIndex: z
			.number()
			.int()
			.min(0)
			.max(FILE_CHANGE_LIMITS.historyToolRelatedChanges)
			.optional(),
		idempotencyKey: revertPlanIdentifierSchema,
		recoveryMode: z.literal("snapshot").optional(),
	})
	.strict()
	.refine(
		(value) =>
			value.action === "revert_files" || value.action === "edit_and_regenerate"
				? value.blockIndex === undefined
				: value.messageId !== "__all__" && value.blockIndex !== undefined,
		"The action requires an exact message/block boundary",
	);
const confirmedRevertPlanSchema = z
	.object({
		planId: revertPlanIdSchema,
		planHash: z.string().regex(/^[a-f0-9]{64}$/),
		action: revertActionSchema,
		acceptSnapshotRestore: z.literal(true).optional(),
	})
	.strict();

export const applyRevertPlanSchema = z
	.object({
		planHash: z.string().regex(/^[a-f0-9]{64}$/),
		action: revertActionSchema.exclude(["edit_and_regenerate"]),
		acceptSnapshotRestore: z.literal(true).optional(),
	})
	.strict();

export const revertPlanFilesQuerySchema = z
	.object({
		cursor: z
			.string()
			.regex(/^[a-f0-9]{64}$/)
			.optional(),
		limit: z.coerce.number().int().min(1).max(FILE_CHANGE_LIMITS.historyPageItems).default(32),
	})
	.strict();

export const revertFilesSchema = z.object({
	messageId: z.string().min(1),
	scope: revertScopeSchema,
});

export const rollbackToBlockSchema = z.object({
	revertPlan: confirmedRevertPlanSchema
		.extend({ action: z.literal("rollback_to_block") })
		.optional(),
	blockIndex: z.number().int().min(0),
	skipRevert: z.boolean().optional(),
	scope: revertScopeSchema,
});

export const permissionDecisionSchema = z.object({
	decision: z.enum(["allow", "deny"]),
	message: z.string().optional(),
	answers: z.record(z.string(), z.string()).optional(),
	feedbackText: z.string().optional(),
	compactAfter: z.boolean().optional(),
	updatedPlan: z.string().optional(),
});

/**
 * Answers to an asynchronous AskUserQuestion.
 *
 * `answers` is required and non-empty: an "answer" with nothing in it is a dismissal,
 * and that has its own endpoint. Accepting it here would record a question as answered
 * while telling the agent nothing.
 */
export const asyncQuestionAnswerSchema = z
	.object({
		answers: z
			.record(z.string(), z.string().max(10_000))
			.refine((value) => Object.keys(value).length > 0, "Provide at least one answer"),
		annotations: z
			.record(
				z.string(),
				z.object({
					preview: z.string().max(10_000).optional(),
					notes: z.string().max(10_000).optional(),
				}),
			)
			.optional(),
	})
	.refine(
		(value) =>
			questionBytes({ answers: value.answers, annotations: value.annotations ?? null }) <=
			QUESTION_ANSWER_MAX_BYTES,
		`Question answer exceeds ${QUESTION_ANSWER_MAX_BYTES} UTF-8 bytes`,
	);

export const humanAttentionListQuerySchema = z.object({
	cursor: z.string().min(1).max(2048).optional(),
	limit: z.coerce
		.number()
		.int()
		.min(1)
		.max(HUMAN_ATTENTION_MAX_PAGE_SIZE)
		.default(HUMAN_ATTENTION_DEFAULT_PAGE_SIZE),
});

export const asyncQuestionListQuerySchema = z
	.object({
		status: z.enum(["open", "answered", "dismissed", "withdrawn"]).optional(),
		filter: z.enum(["all", "open", "pending", "history"]).optional(),
		cursor: z.string().min(1).max(2048).optional(),
		limit: z.coerce.number().int().min(1).max(32).optional(),
		toolCallIds: z
			.array(
				z
					.string()
					.min(1)
					.max(128)
					.regex(/^[A-Za-z0-9_-]+$/),
			)
			.min(1)
			.max(QUESTION_TOOL_CALL_BATCH_LIMIT)
			.optional(),
	})
	.refine(
		({ toolCallIds, filter, status, cursor, limit }) =>
			!toolCallIds ||
			(!status &&
				!cursor &&
				(!filter || filter === "all") &&
				(!limit || toolCallIds.length <= limit)),
		"Tool call lookup must fit one unfiltered question summary page",
	);

export const asyncQuestionDetailQuerySchema = z.object({
	cursor: z
		.string()
		.min(1)
		.max(16)
		.regex(/^\d+$/)
		.refine((cursor) => Number.isSafeInteger(Number(cursor)), "Invalid question event cursor")
		.optional(),
	limit: z.coerce.number().int().min(1).max(32).optional(),
});

export const asyncQuestionSupplementSchema = z.object({
	text: z
		.string()
		.max(16_384)
		.refine((text) => text.trim().length > 0, "Provide a supplement")
		.refine(
			(text) => questionBytes(text) <= QUESTION_ANSWER_MAX_BYTES,
			`Question supplement exceeds ${QUESTION_ANSWER_MAX_BYTES} UTF-8 bytes`,
		),
	answerMessageId: z.string().min(1).max(200).optional(),
});

const ruleTargetFields = {
	selector: ruleTargetSelectorSchema.optional(),
	deviceScope: legacyRuleDeviceScopeSchema,
};

export const createWhitelistDirSchema = z.object({
	path: z.string().trim().min(1).max(4096),
	pathFlavor: pathFlavorSchema.optional(),
	pathKey: z.string().trim().min(1).max(4096).optional(),
	accessLevel: z.enum(["readOnly", "readWrite", "full"]).default("readOnly"),
	enabled: z.boolean().default(true),
	...ruleTargetFields,
});

export const updateWhitelistDirSchema = z.object({
	path: z.string().trim().min(1).max(4096).optional(),
	pathFlavor: pathFlavorSchema.optional(),
	pathKey: z.string().trim().min(1).max(4096).optional(),
	accessLevel: z.enum(["readOnly", "readWrite", "full"]).optional(),
	enabled: z.boolean().optional(),
	...ruleTargetFields,
});

export const createBlacklistDirSchema = z.object({
	path: z.string().trim().min(1).max(4096),
	pathFlavor: pathFlavorSchema.optional(),
	pathKey: z.string().trim().min(1).max(4096).optional(),
	denyLevel: z.enum(["denyWrite", "denyAll"]).default("denyAll"),
	enabled: z.boolean().default(true),
	...ruleTargetFields,
});

export const updateBlacklistDirSchema = z.object({
	path: z.string().trim().min(1).max(4096).optional(),
	pathFlavor: pathFlavorSchema.optional(),
	pathKey: z.string().trim().min(1).max(4096).optional(),
	denyLevel: z.enum(["denyWrite", "denyAll"]).optional(),
	enabled: z.boolean().optional(),
	...ruleTargetFields,
});

// === Narrator command whitelist/blacklist ===

export const createWhitelistCmdSchema = z.object({
	pattern: z.string().trim().min(1).max(200),
	enabled: z.boolean().default(true),
	...ruleTargetFields,
});

export const updateWhitelistCmdSchema = z.object({
	pattern: z.string().trim().min(1).max(200).optional(),
	enabled: z.boolean().optional(),
	...ruleTargetFields,
});

export const createBlacklistCmdSchema = z.object({
	pattern: z.string().trim().min(1).max(200),
	denyPrompt: z.string().max(2000).optional(),
	enabled: z.boolean().default(true),
	...ruleTargetFields,
});

export const updateBlacklistCmdSchema = z.object({
	pattern: z.string().trim().min(1).max(200).optional(),
	denyPrompt: z.string().max(2000).nullable().optional(),
	enabled: z.boolean().optional(),
	...ruleTargetFields,
});

// === Buffered messages ===

/**
 * Edit one queued message.
 *
 * `text` is optional because an attachment carries a message on its own: an edit
 * may legitimately clear the wording while keeping the images. The route rejects
 * the case where BOTH text and attachments end up empty.
 *
 * Both keep lists are "omitted = keep everything" (so existing text-only clients
 * never lose attachments) and "given = keep exactly these". Text files are
 * identified positionally, not by name: the primary queue persists with
 * `basename` so names are unique there, but a taken-over subagent's queue holds
 * the original File objects where two same-named files can coexist.
 */
export const bufferEditLeaseSchema = z.object({
	token: z.string().min(1).max(200),
	expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
});

export const updateBufferedMessageSchema = z.object({
	text: z.string().max(MAX_NARRATOR_DRAFT_CHARS).optional(),
	fileReferences: fileReferencesSchema.optional(),
	composerDocument: composerDocumentSchema,
	keepImageIds: z.array(z.string().min(1)).max(MAX_EDIT_IMAGES_PER_MESSAGE).optional(),
	keepMediaIds: z.array(z.string().min(1)).max(MAX_MEDIA_ATTACHMENTS).optional(),
	keepTextFiles: z
		.array(z.object({ index: z.number().int().min(0), filename: z.string().min(1) }))
		.max(MAX_EDIT_TEXT_FILES_PER_MESSAGE)
		.optional(),
});

export const reorderBufferSchema = z.object({
	orderedIds: z.array(z.string().min(1)).min(1),
});

// === Segment compact ===

export const segmentCompactSchema = z.object({
	messageIds: z.array(z.string().min(1)).min(1).max(500),
});

export const updateSegmentCompactSummarySchema = z.object({
	summary: z.string().min(1).max(100_000),
});

export const retryFailedCompactSchema = z
	.object({
		model: z.string().trim().min(1).max(200).optional(),
		useSessionModel: z.boolean().optional(),
		expectedAttempt: z.number().int().positive().optional(),
	})
	.refine(({ model, useSessionModel }) => !(model && useSessionModel), {
		message: "Choose either an explicit compact model or the session model",
	});

// === Narrator title ===

export const updateNarratorTitleSchema = z.object({
	title: z.string().min(1).max(200),
});

export const updateNarratorCwdSchema = z.object({
	cwd: z.string().trim().min(1).max(4096),
});

// === Narrator Fork (standalone narrators only) ===

export const forkNarratorSchema = z
	.object({
		/** Fork point by SDK message uuid (assistant messages only). */
		forkMessageUuid: z.string().min(1).optional(),
		/** Fork point by local narrator message id (any role) — preferred for UI forks. */
		forkMessageId: z.string().min(1).optional(),
		title: z.string().min(1).max(200).optional(),
		inheritMode: z.enum(["full", "compressed", "fresh"]).optional(),
	})
	.refine((data) => !!(data.forkMessageUuid || data.forkMessageId), {
		message: "forkMessageId or forkMessageUuid is required",
	});

/**
 * Extract a subagent into an independent primary narrator (materialized history copy).
 * Distinct from fork: the source stays a subagent; the product is a primary session.
 */
export const extractPrimarySchema = z.object({
	title: z.string().min(1).max(200).optional(),
	inheritMode: z.enum(["full", "compressed"]).optional(),
	locale: z.enum(["en", "zh-CN"]).optional(),
});

export const askInPassingSchema = z.object({
	question: z.string().min(1).max(10000),
	pendingMessageId: z.string().min(1),
	/** Selected excerpt the question is about; sent to the fork ahead of the question. */
	quote: z
		.object({
			label: z
				.string()
				.min(1)
				.max(200)
				.regex(/^\S[^\r\n]*$/u),
			text: z.string().min(1).max(MAX_COMPOSER_QUOTE_CHARS),
			anchor: z
				.string()
				.regex(/^[mt]:[A-Za-z0-9_-]{4,}$/u)
				.optional(),
		})
		.optional(),
});

export const askInPassingStartSchema = z.object({
	sourceMessageId: z.string().min(1),
	sourceMessageUuid: z.string().min(1).optional(),
});

export const updateNarratorFastModeSchema = createNarratorSchema
	.pick({ fastMode: true, fastModeOverride: true })
	.refine((data) => data.fastModeOverride !== undefined || data.fastMode !== undefined, {
		message: "Provide fastModeOverride or fastMode",
	});

export const updateNarratorModelSchema = z.object({
	model: z.union([z.literal("__default__"), z.string().min(1).max(200)]),
});

// === Git commit identity pick ===

/**
 * Which of MY git identities this narrator commits under; null clears the pick so
 * the default identity applies again. The service validates that the id belongs
 * to the caller — one user cannot select (or even see) another's identity.
 */
export const setNarratorGitIdentitySchema = z.object({
	identityId: z.string().min(1).max(64).nullable(),
});

// === Narrator transcript export ===

/**
 * Query for `GET /api/narrators/:id/export`.
 *
 * Every field defaults. `scope` defaults to `visible` — the transcript as the
 * user currently sees it — and `full` opts into pre-compact history. The export
 * itself states when `visible` left earlier messages out, so the narrower default
 * cannot masquerade as a complete archive.
 *
 * Booleans arrive as query strings, so they are parsed from the explicit
 * "true"/"false" spellings rather than JS truthiness (where "false" is true).
 */
const exportBooleanSchema = z
	.enum(["true", "false", "1", "0"])
	.transform((value) => value === "true" || value === "1");

export const narratorExportQuerySchema = z.object({
	format: z.enum(["markdown", "json"]).default("markdown"),
	scope: z.enum(["full", "visible"]).default("visible"),
	includeToolIO: exportBooleanSchema.default(true),
	lang: z.enum(["en", "zh-CN"]).default("en"),
	/** `1,2,3-10,15,21`；省略表示导出当前 scope 的全部消息。 */
	range: z
		.string()
		.max(512)
		.optional()
		.transform((value) => value ?? ""),
});

/** 导出范围选择弹窗读取的轮次摘要；scope 与导出保持一致。 */
export const narratorExportTurnsQuerySchema = z.object({
	scope: z.enum(["full", "visible"]).default("visible"),
});

/**
 * Bulk-migrate narrators off a model whose provider can no longer serve them.
 * The id list is explicit (never "all matching") so the confirmed set is exactly
 * what the user reviewed in the dialog.
 */
export const migrateBrokenModelNarratorsSchema = z.object({
	targetModel: z.string().min(1).max(200),
	narratorIds: z.array(z.string().min(1)).min(1).max(5000),
	includeArchived: z.boolean().optional(),
});

/** Provider prefixes whose pinned sessions are counted, from repeated `prefix` parameters. */
export const providerUsageQuerySchema = z.array(z.string().min(1).max(1024)).min(1).max(50);

// === Browser session interaction ===

const browserCoordinateSchema = z.object({
	x: z.number().finite(),
	y: z.number().finite(),
});

const browserKeyEntrySchema = z
	.object({
		text: z.string().optional(),
		key: z.string().optional(),
	})
	.refine((v) => v.text !== undefined || v.key !== undefined, {
		message: "each keys entry must include text or key",
	});

export const browserInteractSchema = z
	.object({
		action: z.enum(["click", "scroll", "drag", "type"]),
		coordinate: browserCoordinateSchema.optional(),
		endCoordinate: browserCoordinateSchema.optional(),
		direction: z.enum(["up", "down"]).optional(),
		amount: z.number().finite().positive().max(100000).optional(),
		text: z.string().optional(),
		key: z.string().optional(),
		keys: z.array(browserKeyEntrySchema).min(1).max(200).optional(),
	})
	.superRefine((v, ctx) => {
		if (v.action !== "type" && !v.coordinate) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: "coordinate is required for this action",
			});
		}
		if (v.action === "drag" && !v.endCoordinate) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: "coordinate and endCoordinate are required for drag action",
			});
		}
		if (v.action === "type" && v.text === undefined && v.key === undefined && !v.keys) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: "text, key, or keys is required for type action",
			});
		}
	});

// === Narrator suggest answers ===

export const suggestAnswersSchema = z.object({
	questions: z
		.array(
			z.object({
				// Advertised shape is header + description only; legacy key fields are
				// accepted so older clients can still post suggest payloads.
				id: z.string().min(1).optional(),
				question: z.string().min(1).optional(),
				header: z.string().min(1),
				description: z.string().optional(),
				options: z.array(
					z.object({
						header: z.string().min(1).optional(),
						label: z.string().optional(),
						description: z.string().optional(),
					}),
				),
				multiSelect: z.boolean().optional(),
			}),
		)
		.min(1),
});

export const MAX_BATCH_DELETE_BLOCKS = 200;

/** Block ids of one operation (docs/BLOCK_STORAGE-DESIGN.md §5.5): rows, or decoded ids. */
export const blockIdsSchema = z
	.array(z.string().min(1).max(256))
	.min(1)
	.max(MAX_BATCH_DELETE_BLOCKS)
	.transform((ids) => [...new Set(ids)]);

export const deleteBlocksSchema = z.object({
	blockIds: blockIdsSchema,
	skipRevert: z.boolean().optional(),
	scope: revertScopeSchema,
});

export const rollbackToBlocksSchema = rollbackToBlockSchema
	.omit({ blockIndex: true })
	.extend({ blockIds: blockIdsSchema });

/** A file-restore preview for an operation addressed by block id. */
export const blockRevertActionPreviewSchema = z
	.object({
		action: z.enum(["rollback_to_block", "delete_tool_block"]),
		blockIds: blockIdsSchema,
		idempotencyKey: revertPlanIdentifierSchema,
		recoveryMode: z.literal("snapshot").optional(),
	})
	.strict();

export const forkFromMessagesSchema = z.object({
	messageIds: z.array(z.string().min(1)).min(1).max(500),
	title: z.string().max(200).optional(),
});

// Edit assistant message text without deleting later messages or regenerating.
export const editAssistantMessageSchema = z.object({
	content: z.string().min(1).max(100000),
});

/**
 * JSON body for edit-and-regenerate (the multipart variant is parsed by hand
 * because it also carries files).
 *
 * `content` may be empty: an edit that keeps only attachments is valid, and the
 * service rejects the genuinely empty case where no text and no attachment remains.
 *
 * `rollback` is the superseded field. It is still accepted so an older client keeps
 * working, and its ORIGINAL meaning — "revert the files" — is what the route honours,
 * since that is what its UI offered.
 */
export const editAndRegenerateJsonSchema = z.object({
	content: z.string().max(MAX_NARRATOR_DRAFT_CHARS).optional(),
	fileReferences: fileReferencesSchema.optional(),
	composerDocument: composerDocumentSchema,
	keepImageIds: z.array(z.string()).max(100).optional(),
	keepMediaIds: z.array(z.string().min(1)).max(MAX_MEDIA_ATTACHMENTS).optional(),
	keepTextFilePaths: z.array(z.string()).max(100).optional(),
	/** True => delete the messages but leave the workspace alone. */
	skipRevert: z.boolean().optional(),
	scope: revertScopeSchema,
	rollback: z.boolean().optional(),
	revertPlan: confirmedRevertPlanSchema
		.extend({ action: z.literal("edit_and_regenerate") })
		.optional(),
});

// ─────────────────────────────────────────────────────────────────────────────
// Access control (sharing)
// ─────────────────────────────────────────────────────────────────────────────

/** Read audience of a narrator. Write access never comes from here. */
export const narratorVisibilitySchema = z.object({
	visibility: z.enum(["private", "project", "public"]),
});

/**
 * Write audience of a narrator — who may drive it without an individual grant.
 *
 * Separate from `visibility` because sharing a view of the work and handing over the
 * ability to approve commands are different decisions.
 */
export const narratorWriteAudienceSchema = z.object({
	writeAudience: z.enum(["owner", "project", "public"]),
});

/**
 * Share with specific users.
 *
 * Bounded at 50 per call: sharing is a deliberate act on a handful of colleagues,
 * and an unbounded list would turn one request into an arbitrarily large write
 * transaction on the main thread.
 */
export const narratorGrantCreateSchema = z.object({
	userIds: z.array(z.string().min(1).max(128)).min(1).max(50),
	access: z.enum(["read", "write"]).default("read"),
});

export const narratorGrantUpdateSchema = z.object({
	access: z.enum(["read", "write"]),
});

export const narratorTransferOwnerSchema = z.object({
	/** null hands the narrator back to "no owner" (admin-managed). */
	userId: z.string().min(1).max(128).nullable(),
});

/**
 * Optimize prompt input validation.
 */
export const optimizePromptSchema = z.object({
	text: z.string().min(1).max(MAX_NARRATOR_DRAFT_CHARS),
	style: z.enum(["clarify", "concise", "structured", "translate_en"]),
	withContext: z.boolean().optional().default(false),
	/** Overrides `agent.promptOptimizeContextMaxMessages` for this request. */
	contextMessageCount: z
		.number()
		.int()
		.min(PROMPT_OPTIMIZE_CONTEXT_MESSAGES.min)
		.max(PROMPT_OPTIMIZE_CONTEXT_MESSAGES.max)
		.optional(),
	messageId: z.string().optional(),
});

/**
 * Optimizing a draft prompt that has no session yet (the "new session" dialog's
 * project-prompt box).
 *
 * Only `text` and `style`, because the omitted fields are exactly the ones that
 * describe a SESSION: `withContext` would need messages to attach and `messageId`
 * would need an inline editor. Deriving rather than restating keeps the text cap and
 * the style list in one place; unknown keys are stripped by Zod, so a client that
 * sends them gets the documented behaviour (none) instead of a silent context load.
 */
export const optimizeDraftPromptSchema = optimizePromptSchema.pick({ text: true, style: true });
