import type { AgentCapabilityChanges } from "@shared/agent-capabilities";
import { encodeToolOutput } from "@shared/agent-protocol/tool-output";
import { type FastModeOverride, normalizeFastModeOverride } from "@shared/fast-mode";
import {
	type MediaContentBlock,
	type MediaRef,
	mediaRefToContentBlock,
} from "@shared/media-attachments";
import type { MessageOriginOptions } from "@shared/message-origin";
import { FOLLOW_PARENT_MODEL, formatModelSelection } from "@shared/model-selection";
import { foldHandle } from "@shared/narrator-handle";
import { toolDisplayName } from "@shared/tool-display-name";
import {
	inferWorkspacePathFlavor,
	isAbsoluteForFlavor,
	normalizeWorkspacePathFlavor,
	parseWorkspaceDirectoryMap,
	withDeviceDirectory,
	type WorkspaceDirectoryMap,
	type WorkspacePathFlavor,
} from "@shared/workspace-directories";
import {
	and,
	asc,
	desc,
	eq,
	gt,
	inArray,
	isNotNull,
	isNull,
	like,
	notInArray,
	or,
	sql,
} from "drizzle-orm";
import { db } from "../db";
import {
	aclGrants,
	backgroundTasks,
	executorSessionCleanups,
	gatewaySessionMappings,
	integrationResourceBindings,
	narratorBlacklistCmds,
	narratorBlacklistDirs,
	narratorBlocks,
	narratorBufferedMessages,
	narratorMessageRefs,
	narratorMessages,
	narratorProjectLinks,
	narrators,
	narratorToolCalls,
	narratorWhitelistCmds,
	narratorWhitelistDirs,
	projects,
	terminals,
	terminalViewState,
	workspacePanels,
	workspaces,
} from "../db/schema";
import { readQuery, readQueryFirst } from "../db/worker-read";
import type { ExecutionBackend } from "../lib/agent/execution/backend";
import { bindSessionWorkspaceCwd } from "../lib/agent/execution/path-resolve";
import { localPathSemantics } from "../lib/agent/execution/path-semantics";
import { LOCAL_DEVICE_ID, resolveBackend } from "../lib/agent/execution/registry";
import {
	KNOWLEDGE_KIND_PRELOAD_TOOLS,
	KNOWLEDGE_KIND_PRELOAD_TOOLS_ADMIN,
} from "../lib/agent/tools/knowledge-kind";
import { SETUP_KIND_PRELOAD_TOOLS, SETUP_KIND_TRAIT } from "../lib/agent/tools/setup-kind";
import { narratorHandleLock, narratorTraitsLock } from "../lib/async-mutex";
import { buildAttachedFilesHint } from "../lib/attached-files";
import type {
	AutoContinuationOverride,
	BooleanOverride,
	DangerReflectionOverride,
} from "../lib/boolean-override";
import {
	measureMessageCharacters,
	measureSummaryCharacters,
	queueContextCharacterRefresh,
} from "../lib/context-characters";
import { withDbRetry } from "../lib/db-resilience";
import { AppError, NotFoundError, ValidationError } from "../lib/errors";
import { eventBus } from "../lib/event-bus";
import { fastModeOverrideFromLegacyInput, legacyFastModeMirror } from "../lib/fast-mode";
import { hotSafe } from "../lib/hot-safe";
import { generateId } from "../lib/id";
import { LOCAL_EXECUTOR_ENDPOINT_ID } from "../lib/local-executor/endpoint";
import { logger } from "../lib/logger";
import { resolveNarratorAudiences } from "../lib/narrator-audiences";
import {
	BLOCKED_SKILLS_TRAIT_PREFIX,
	type BlockedSkillsTrait,
	buildCustomTraitsResponse,
	getBlockedSkills,
	isBlockedSkillsEmpty,
	isSkillBlocked,
	normalizeBlockedSkills,
	removeEncodedTrait,
	upsertEncodedTrait,
} from "../lib/narrator-custom-traits";
import {
	BOT_TRAIT,
	codexLineageFromTraits,
	isSubagentVariant,
	KNOWLEDGE_KIND_TRAIT,
	MODEL_ASSIGNED_TRAIT,
	MODEL_PICKED_TRAIT,
	type NarratorTrait,
	parseTraits,
	promptCacheKeyFromTraits,
	redactDraftTraits,
	subagentVariant,
	TEAM_TRAIT,
	withCodexLineageTrait,
	withPromptCacheKeyTrait,
} from "../lib/narrator-utils";
import { normalizeLegacyPermissionMode, resolveInitialRelaxedPlan } from "../lib/permission-modes";
import { getHome } from "../lib/platform";
import {
	buildKnowledgeStewardSystemPrompt,
	buildSetupAssistantSystemPrompt,
	type Locale,
} from "../lib/prompt-i18n";
import {
	appendRuntimePolicyTrait,
	parseRuntimePolicyTraits,
	type RuntimePolicyTrait,
	withRuntimePolicyTrait,
} from "../lib/runtime-policy-trait";
import {
	addressableTeamMembersWhere,
	modelPoolKeyOf,
	ownTurnPlacementOf,
	policySourceIdOf,
	type RuntimeSourceRow,
	teamMembersWhere,
} from "../lib/runtime-source";
import { FOLLOW_DEFAULT_MODEL, settings } from "../lib/settings";
import { requireModelSelection } from "../lib/settings/provider";
import { escapeLikeNeedle } from "../lib/sql-like";
import {
	type ImageRef,
	imageRefToContentBlock,
	type PersistedUserImageBlock,
	type TextFileRef,
} from "../lib/uploads";
import { delegationRegistration } from "../lib/validators/runtime-registration";
import { generateWordSlug } from "../lib/words";
import { broadcastToNarrator } from "../websocket/narrator-ws";
import { agentMessageDeliveryBody } from "./agent-message-delivery";
import { type AgentMessageSender, buildAgentMessageOrigin } from "./agent-message-origin";
import {
	BOT_RUNTIME_CEILING,
	DELEGATION_OPTIONAL_TOOLS,
	editDelegationPolicy,
	isRuntimeToolAllowed,
	MAX_DELEGATION_DEPTH,
	resolveRuntimePolicy,
	type RuntimePolicy,
	withDelegationDepth,
} from "./agent-runtime/policy";
import { retryReadConflict, RuntimeReadConflictError } from "./agent-runtime/read-conflict";
import { backgroundOccupancyStore } from "./background-occupancy-store";
import type {
	BlockAllSkillsResult,
	BlockSkillResult,
	LoadSkillResult,
	LoadToolNotFound,
	LoadToolResult,
	UnblockAllSkillsResult,
	UnblockSkillResult,
	UnloadToolNotFound,
	UnloadToolResult,
} from "./command-service";
import { getAvailableOptionalToolIds } from "./command-service";
import { compileDelegationCeiling } from "./custom-subagent-service";
import { integrationResourceBindingService } from "./integration-resource-binding-service";
import { assertNarratorAccess, type NarratorAccessNeed } from "./narrator-acl";
import { newEnvelopeColumns } from "./narrator-block-sync";
import { insertEnvelope, writeEnvelopeBody } from "./narrator-body-writes";
import { publishCommunicationChanged } from "./narrator-communication/service";
import {
	detachCommunicationBeforeDeleteTx,
	ensureCommunicationNodeTx,
} from "./narrator-communication/store";
import {
	decodeNarratorBlobJson,
	insertNarratorContextBlobsSync,
	NARRATOR_CONTEXT_BLOB_FIELDS,
	NARRATOR_COUNTER_FIELDS,
	narratorContextBlobExtras,
	type NarratorContextBlobPatch,
	narratorExtrasFor,
	type NarratorRecord,
	narratorRecordFromRow,
	narratorRecordQueryOptions,
	readNarratorContextBlobsSync,
	readNarratorCountersSync,
	WITHOUT_LEGACY_BLOB_COLUMNS,
} from "./narrator-context-blobs";
import { isFormerChapterSessionWithoutDirectory, resolveNarratorSessionCwd } from "./narrator-cwd";
import { buildSystemInjectionBlock, type SystemInjectionBlock } from "./narrator-injection";
import { DEFAULT_TOOL_IO_BUDGET, narratorMessageQueries, truncateJson } from "./narrator-messages";
// `bumpParentNarratorMessageVersion` is deliberately NOT imported any more: the bump
// now happens inside `persistUserMessage`/`persistSystemMessage`, so every writer of a
// child row gets it rather than only the subagent entry point that remembered to call it.
import {
	extendMutableForkPrefixTx,
	narratorPersistence,
	snapshotMutableForkMessagesTx,
} from "./narrator-persistence";
import { narratorProjectIdColumn } from "./narrator-project";
import { noteNarratorTombstoned, scheduleNarratorPurge } from "./narrator-purge";
import {
	claimNextRefSeq,
	initializeRefSeqFloor,
	withSeqFloorRaiseScope,
} from "./narrator-refs/seq-store";
import { ensureReplyContext } from "./narrator-reply-context";
import { isSignedReviewBoundaryRow, signReviewBoundaryRuleId } from "./narrator-review-boundary";
import { activeNarrators, withNarratorWorkAdmission } from "./narrator-session-state";
import { narratorStore } from "./narrator-store";
import {
	assertNarratorSurfaceObservation,
	type NarratorSurfaceReadBudget,
	narratorSurfaceReadOptions,
} from "./narrator-surface-reads";
import { rememberNestedSubagentRoot } from "./nested-subagent-routing";
import { syncNarratorProjectLinksSafely } from "./project-index";
import { resolveSkillContextForNarrator } from "./skill-service";
import { specVfsService } from "./spec-vfs-service";
import { storedTitleSlug } from "./subagent-alias";
import type { ForkOrigin } from "./subagent-fork";
import { defaultTaskBackendForNewSession } from "./task-source";
import { readTaskBackend } from "./task-source/backend";
import { assertTeamRemovable, deleteTeamOfNarratorInTransaction } from "./teams/team-records";
import { removeTabFromAllUsers } from "./user-preferences-service";
import {
	assertWorkspaceAdmission,
	canonicalWorkspaceAdmissionTarget,
	type LifecycleTarget,
	ResourceProtectionError,
	withWorkspaceAdmission,
} from "./worktree-lifecycle-guard";

export {
	DEFAULT_TOOL_IO_BUDGET,
	EXACT_TOOL_IO_BUDGET,
	enrichToolUseBlocks,
	narratorMessageQueries,
	truncateJson,
	truncateToolIO,
} from "./narrator-messages";
export { narratorPersistence } from "./narrator-persistence";

/**
 * SQLite has a max variable number limit (~32766 in bun:sqlite).
 * Each narratorMessageRefs row has ~6 columns, so we batch at 500 rows
 * (3000 variables) to stay well within the limit.
 */
const REFS_INSERT_BATCH = 500;
/** Bound on the executor-backed terminals one narrator delete stops (each is one shell). */
const MAX_DELETED_EXECUTOR_TERMINALS = 1_000;
/** Children and policy dependents one delete reads per page; a session may have many more. */
const DELETE_DEPENDENT_PAGE = 200;
const MAX_INHERITED_FULL_FORK_REFS = 500;

/**
 * Cap for the "and N more" figure reported by `listSubagentsForTeamView`.
 *
 * An exact remainder would be an unbounded `COUNT(*)` over a table that grows for
 * the whole lifetime of a session; past this point "500+" tells the caller the
 * same thing an exact number would.
 */
const TEAM_VIEW_OMITTED_COUNT_CAP = 500;
/** Rows per keyset page of {@link narratorService.listTeamMembers}. */
const TEAM_MEMBERS_PAGE_SIZE = 500;

/** The selector handles of a team member — no prompt/summary columns. */
export interface TeamMemberSelectorRow {
	id: string;
	title: string | null;
	traits: string[];
	createdAt: string;
}
export const TEAM_BROADCAST_MAX_TARGETS = 100;
export const TEAM_BROADCAST_RECENT_IDLE_LIMIT = 100;

/**
 * The narrator columns a team listing renders. Deliberately narrower than the
 * full row: `systemPrompt` / `contextSummary` are large and unused by any listing,
 * and `traits` is needed only because it carries the alias a label resolves from.
 */
export interface TeamViewSubagent {
	id: string;
	title: string | null;
	traits: string[];
	variant: string;
	status: string;
	createdAt: string;
}

/**
 * A history compact marker is transient while its block is `compacting` (or
 * legacy `running`) or while its latest persisted attempt is still running.  A fork
 * must not share that row: the parent finalizer may COW it, leaving the child
 * with an impossible-to-finish marker forever.  Segment compact rows deliberately
 * remain visible.
 *
 * `narratorMessages.compactPending` is a virtual generated column projecting
 * exactly this predicate out of `contentJson`, backed by a partial index over
 * the pending rows only. Reading the flag through that index costs a constant
 * handful of pages; evaluating the predicate inline would instead pull every
 * prefix message's `contentJson` off disk (~149 MB for a 31k-message narrator)
 * just to discover the set is almost always empty.
 */
function pendingCompactMessageCondition() {
	return eq(narratorMessages.compactPending, 1);
}

/**
 * Ids of the messages a fork must NOT share, i.e. those carrying an in-flight
 * compact marker. Resolved up front through the partial index so the ref queries
 * can run against `narrator_message_refs` alone, without joining message bodies.
 *
 * Must be called inside the fork transaction: the set has to reflect the same
 * committed state the ref copy sees. The result is normally empty.
 */
function selectPendingCompactMessageIds(
	tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
): string[] {
	return tx
		.select({ id: narratorMessages.id })
		.from(narratorMessages)
		.where(pendingCompactMessageCondition())
		.all()
		.map((row) => row.id);
}

/**
 * Drizzle condition excluding the pending-compact messages from a refs query.
 * Returns undefined for the common empty case, so `and()` drops it entirely and
 * the statement stays a plain index range scan.
 */
function excludePendingCompactCondition(pendingIds: string[]) {
	return pendingIds.length > 0 ? notInArray(narratorMessageRefs.messageId, pendingIds) : undefined;
}

/** Raw-SQL equivalent of {@link excludePendingCompactCondition} for INSERT...SELECT. */
function excludePendingCompactRawCondition(pendingIds: string[]) {
	if (pendingIds.length === 0) return sql.raw("");
	// Ids come from our own generators, but quote defensively so this can never
	// become an injection point.
	const list = pendingIds.map((id) => `'${id.replace(/'/g, "''")}'`).join(",");
	return sql.raw(`AND refs.message_id NOT IN (${list})`);
}

/** Include producers of legacy shared refs, not just the immediate fork parent. */
function activePartialMessageIds(): string[] {
	const ids: string[] = [];
	for (const active of activeNarrators.values()) {
		if (active._partialMessageId) ids.push(active._partialMessageId);
	}
	return ids;
}

/**
 * Resolve fork UI coordinates only against the parent's current refs. A previous
 * live fork may have replaced the original message id with its private snapshot;
 * block lineage maps that old coordinate without changing any execution identity.
 */
function resolveForkRefTx(
	tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
	narratorId: string,
	coordinate: string,
	acceptUuid = false,
) {
	const direct = tx.query.narratorMessageRefs
		.findFirst({
			where: and(
				eq(narratorMessageRefs.narratorId, narratorId),
				eq(narratorMessageRefs.messageId, coordinate),
			),
		})
		.sync();
	if (direct) return direct;
	const unique = (matches: Array<{ ref: typeof narratorMessageRefs.$inferSelect }>) => {
		if (matches.length > 1)
			throw new ValidationError("Fork message coordinate is ambiguous; use its current message id");
		return matches[0]?.ref;
	};
	const findByUuid = (uuid: string, source?: { author: string; createdAt: string }) =>
		unique(
			tx
				.select({ ref: narratorMessageRefs })
				.from(narratorMessageRefs)
				.innerJoin(narratorMessages, eq(narratorMessages.id, narratorMessageRefs.messageId))
				.where(
					and(
						eq(narratorMessageRefs.narratorId, narratorId),
						eq(narratorMessages.messageUuid, uuid),
						source
							? sql`coalesce(${narratorMessages.authorNarratorId}, ${narratorMessages.narratorId}) = ${source.author}`
							: undefined,
						source ? eq(narratorMessages.createdAt, source.createdAt) : undefined,
					),
				)
				.limit(2)
				.all(),
		);
	if (acceptUuid) {
		const byUuid = findByUuid(coordinate);
		if (byUuid) return byUuid;
	}
	const roots = tx
		.select({ id: sql<string>`coalesce(${narratorBlocks.originBlockId}, ${narratorBlocks.id})` })
		.from(narratorBlocks)
		.where(eq(narratorBlocks.messageId, coordinate))
		.limit(2049)
		.all();
	if (roots.length > 2048) throw new ValidationError("Fork message lineage exceeds safe row limit");
	if (roots.length) {
		const rootIds = roots.map((root) => root.id);
		const byLineage = unique(
			tx
				.selectDistinct({ ref: narratorMessageRefs })
				.from(narratorBlocks)
				.innerJoin(narratorMessageRefs, eq(narratorMessageRefs.messageId, narratorBlocks.messageId))
				.where(
					and(
						eq(narratorMessageRefs.narratorId, narratorId),
						or(inArray(narratorBlocks.id, rootIds), inArray(narratorBlocks.originBlockId, rootIds)),
					),
				)
				.limit(2)
				.all(),
		);
		if (byLineage) return byLineage;
	}
	// Empty partials have no blocks yet. Match their retained UUID only with
	// the same immutable author/time, not an unrelated producer's reused UUID.
	const source = tx
		.select({
			uuid: narratorMessages.messageUuid,
			author: sql<string>`coalesce(${narratorMessages.authorNarratorId}, ${narratorMessages.narratorId})`,
			createdAt: narratorMessages.createdAt,
		})
		.from(narratorMessages)
		.where(eq(narratorMessages.id, coordinate))
		.get();
	return source?.uuid ? findByUuid(source.uuid, source) : undefined;
}

/** Batch-insert narratorMessageRefs rows, chunking to stay within SQLite's variable limit. */
function insertRefsBatched(
	tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
	values: (typeof narratorMessageRefs.$inferInsert)[],
) {
	for (let i = 0; i < values.length; i += REFS_INSERT_BATCH) {
		tx.insert(narratorMessageRefs)
			.values(values.slice(i, i + REFS_INSERT_BATCH))
			.run();
	}
}

export interface CreateNarratorInput {
	/** Internal creation provenance; not accepted by the public narrator API. */
	scheduledTaskId?: string | null;
	type?: "primary";
	model?: string;
	systemPrompt?: string;
	permissionMode?: string;
	cwd?: string;
	reasoningEffort?: "none" | "low" | "medium" | "high" | "xhigh" | "max" | null;
	/** @deprecated Legacy boolean; coerced into `fastModeOverride` ("on"/"off"). */
	fastMode?: boolean;
	/** Explicit speed selection. "inherit" follows the user's fastModeDefault. */
	fastModeOverride?: FastModeOverride;
	relaxedPlan?: boolean;
	planReflectionAutoApproveOverride?: BooleanOverride;
	dangerReflectionOverride?: DangerReflectionOverride;
	/** AskUserQuestion 自动反思回答的三态覆盖；inherit = 跟随 settings.agent.questionReflectionEnabled。 */
	questionReflectionOverride?: BooleanOverride;
	/** 主模型上下文压缩的三态覆盖；inherit = 跟随 settings.agent.compactUsePrimaryModel。 */
	compactUsePrimaryModelOverride?: BooleanOverride;
	/** Whether this session may run scripts that call tools; inherit = settings.agent.codeMode. */
	codeModeOverride?: BooleanOverride;
	autoContinuationOverride?: AutoContinuationOverride;
	behaviorFenceIntervalOverride?: number | null;
	behaviorFenceAttachOverride?: BooleanOverride;
	startInPlanMode?: boolean;
	title?: string;
	/** When true, create a "named narrator": standalone, long-lived, @handle-mentionable. Requires `handle`. */
	makeNamed?: boolean;
	/** Globally-unique mention handle. Only used when makeNamed is true. */
	handle?: string;
	/**
	 * Specialized standalone narrator kind.
	 * "knowledge" → a Knowledge Steward (knowledge-base management).
	 * "setup" → a Setup Assistant (installs missing system dependencies).
	 * "bot" → a bot, faced through chat rooms (see `BOT_TRAIT`). Requires `title`.
	 */
	kind?: "knowledge" | "setup" | "bot";
	/** Whether the creating user is an admin (gates KnowledgeAdmin preinstall for kind="knowledge"). */
	creatorIsAdmin?: boolean;
	/** Locale for generating the default kind-specific system prompt. */
	locale?: Locale;
	/** Extra permanent trait tags to attach (merged with derived traits, deduped). */
	extraTraits?: NarratorTrait[];
	/** Explicit project context for the narrator; independent of its cwd. */
	contextProjectId?: string | null;
	/** Frozen OAuth client policy applied at provisioning time. */
	oauthPolicySnapshotJson?: Record<string, unknown> | null;
	/** Initial default execution device, written atomically with external ownership. */
	defaultDeviceId?: string | null;
	/**
	 * The user this narrator belongs to. Every request-initiated path must pass it,
	 * or the narrator lands ownerless and only admins can ever share it. Left null
	 * only where there genuinely is no human initiator.
	 */
	ownerUserId?: string | null;
	/**
	 * Read audience. Omitted follows agent.defaultNarratorVisibility; auto keeps
	 * narrators private (project-page sessions pass explicit audiences).
	 */
	visibility?: "private" | "project" | "public";
	/**
	 * Write audience. Omitted follows agent.defaultNarratorWriteAudience, narrowed
	 * to effective visibility; auto uses the widest legal audience for that visibility.
	 */
	writeAudience?: "owner" | "project" | "public";
	/**
	 * Where the session's tasks live. Omitted: `outline` while the outline is switched on,
	 * `spec` otherwise (`defaultTaskBackendForNewSession`). Not accepted by the public API.
	 */
	taskBackend?: "spec" | "outline";
}

interface CreateSubagentInput {
	/** Historical transcript placement only; never a result destination. */
	historyToolUseId?: string;
	/** Immutable source Agent row; omitted only for non-tool/legacy creation paths. */
	originToolCallId?: string;
	/** Only trusted non-tool creation paths may explicitly declare standalone provenance. */
	subagentOriginKind?: "standalone";
	parentNarratorId: string;
	/** Current parent turn when creation originates in an Agent tool call. */
	parentTurnId?: string;
	/** Root turn inherited from the parent; falls back to parentTurnId. */
	rootTurnId?: string;
	subagentType: string;
	cwd: string;
	title?: string;
	permissionMode?: string;
	planReflectionAutoApproveOverride?: BooleanOverride;
	questionReflectionOverride?: BooleanOverride;
	compactUsePrimaryModelOverride?: BooleanOverride;
	codeModeOverride?: BooleanOverride;
	model?: string;
	reasoningEffort?: "none" | "low" | "medium" | "high" | "xhigh" | "max" | null;
	systemPrompt?: string;
	/** Compiled template ceiling; compiled from `subagentType` when omitted. */
	runtimePolicy?: RuntimePolicyTrait;
	capabilities?: AgentCapabilityChanges;
	defaultDeviceId?: string | null;
	/**
	 * Per-device directories for a subagent of a remote session. Without them the child's
	 * `cwd` (a remote path) is read as a local claim and it runs in the device default.
	 */
	workspaceDirectories?: WorkspaceDirectoryMap;
}

/**
 * A helper's own stored ceiling also carries its delegating subagent's write limits: a
 * read-only (or read-only-git) subagent cannot create a writable helper. The live policy
 * source already narrows the helper the same way; storing it keeps the row honest when
 * read on its own. Primary narrators' children (`parent` null) are unchanged.
 */
function nestedCeiling(
	trait: RuntimePolicyTrait,
	parent: RuntimePolicy | null,
): RuntimePolicyTrait {
	if (!parent) return trait;
	return {
		...trait,
		...(parent.tools.readOnly ? { readOnly: true } : {}),
		...(parent.readOnlyGitShell ? { readOnlyGitShell: true } : {}),
		...(parent.searchOnly ? { searchOnly: true } : {}),
	};
}

/**
 * Select optional tools by the resulting delegation rather than by a template name.
 */
function subagentPreloadTools(ceiling: RuntimePolicyTrait, delegator: RuntimePolicy): string[] {
	const own = resolveRuntimePolicy([ceiling]);
	return DELEGATION_OPTIONAL_TOOLS.filter(
		(name) => isRuntimeToolAllowed(own, name) && isRuntimeToolAllowed(delegator, name),
	);
}

function formatAvailableOptionalToolIds(): string {
	return getAvailableOptionalToolIds().join(", ");
}

/**
 * Resolve a narrator's traits across the user/project/narrator layers.
 *
 * Local helper so the several command handlers below share one lazy import; the
 * trait layer service is imported dynamically to avoid a cycle
 * (trait-layer-service → db → … → narrator-service).
 */
async function resolveLayeredTraitsFor(
	narrator: {
		id: string;
		traits: unknown;
		contextProjectId?: string | null;
	} & RuntimeSourceRow,
	userId: string | undefined,
): Promise<string[]> {
	// No narrator-only fallback: these traits gate tool loading and skills, and a
	// failed upper-layer or policy-source read must not drop their restrictions.
	const { resolveEffectiveTraits, resolveNarratorProjectId } =
		await import("./trait-layer-service");
	const resolved = await resolveEffectiveTraits({
		narratorTraits: narrator.traits,
		projectId: await resolveNarratorProjectId(narrator),
		actingUserId: userId ?? null,
		policySourceId: policySourceIdOf(narrator),
	});
	return resolved.traits;
}

/**
 * Shared handler for `/load <tool>` commands.
 */
export async function handleLoadToolCommand(
	narratorId: string,
	cmdResult: LoadToolResult | LoadToolNotFound,
	locale: Locale = "en",
	userId?: string,
): Promise<{ toolName: string; loaded: boolean; alreadyLoaded: boolean }> {
	if ("loadToolNotFound" in cmdResult) {
		const toolId = cmdResult.loadToolNotFound;
		const available = formatAvailableOptionalToolIds();
		const infoText =
			locale === "zh-CN"
				? `⚠️ 未知工具：${toolId}。可用：${available}`
				: `⚠️ Unknown tool: ${toolId}. Available: ${available}`;
		await narratorService.persistDisplayMessage(narratorId, infoText);
		return { toolName: toolId, loaded: false, alreadyLoaded: false };
	}
	const toolNames = cmdResult.loadTools ?? [cmdResult.loadTool];
	const groupId = cmdResult.loadToolId ?? cmdResult.loadTool;
	const displayToolName = toolDisplayName(groupId);
	const { changeLoadedToolGroup } = await import("./tool-loading-service");
	const status = await changeLoadedToolGroup(
		narratorId,
		{
			id: groupId,
			toolNames,
			description: displayToolName,
		},
		true,
		userId,
		undefined,
		locale,
	);
	if (status.startsWith("denied")) {
		const infoText =
			status === "denied_trait"
				? locale === "zh-CN"
					? `⛔ 工具已被此叙述者的自定义 trait 禁用：${displayToolName}`
					: `⛔ Tool disabled by this narrator's custom trait: ${displayToolName}`
				: status === "denied_admin"
					? locale === "zh-CN"
						? "⛔ 只有管理员才能加载此工具"
						: "⛔ Only administrators can load this tool"
					: locale === "zh-CN"
						? `⛔ 工具当前不可加载：${displayToolName}`
						: `⛔ Tool is not available for loading: ${displayToolName}`;
		await narratorService.persistDisplayMessage(narratorId, infoText);
		return { toolName: groupId, loaded: false, alreadyLoaded: false };
	}
	const alreadyLoaded = status === "already_loaded";
	let infoText = alreadyLoaded
		? locale === "zh-CN"
			? `🔧 工具已加载：${displayToolName}`
			: `🔧 Tool already loaded: ${displayToolName}`
		: locale === "zh-CN"
			? `🔧 工具加载成功：${displayToolName}`
			: `🔧 Tool loaded: ${displayToolName}`;
	if (status === "loaded_new_epoch") {
		const { suggestProtocolsForToolLoading } = await import("./tool-loading-service");
		const protocols = await suggestProtocolsForToolLoading(narratorId, locale);
		infoText +=
			locale === "zh-CN"
				? `\n当前协议无法在对话中途追加工具声明，下一次请求会重建提示缓存（对话内容保留）。${
						protocols.length
							? `把这个模型的协议切换为 ${protocols.join(" 或 ")} 后，之后加载工具可以保持缓存。`
							: ""
					}`
				: `\nThis protocol cannot add tool declarations mid-conversation, so the next request rebuilds the prompt cache (the conversation is kept).${
						protocols.length
							? ` Switching this model's protocol to ${protocols.join(" or ")} would let later tool loads keep the cache.`
							: ""
					}`;
	}
	await narratorService.persistDisplayMessage(narratorId, infoText);

	return { toolName: groupId, loaded: true, alreadyLoaded };
}

/**
 * Shared handler for `/unload <tool>` commands.
 */
export async function handleUnloadToolCommand(
	narratorId: string,
	cmdResult: UnloadToolResult | UnloadToolNotFound,
	locale: Locale = "en",
	userId?: string,
): Promise<{ toolName: string; unloaded: boolean; notLoaded: boolean }> {
	if ("unloadToolNotFound" in cmdResult) {
		const toolId = cmdResult.unloadToolNotFound;
		const available = formatAvailableOptionalToolIds();
		const infoText =
			locale === "zh-CN"
				? `⚠️ 未知工具：${toolId}。可用：${available}`
				: `⚠️ Unknown tool: ${toolId}. Available: ${available}`;
		await narratorService.persistDisplayMessage(narratorId, infoText);
		return { toolName: toolId, unloaded: false, notLoaded: false };
	}

	const toolNames = cmdResult.unloadTools ?? [cmdResult.unloadTool];
	const groupId = cmdResult.unloadToolId ?? cmdResult.unloadTool;
	const displayToolName = toolDisplayName(groupId);
	const { changeLoadedToolGroup } = await import("./tool-loading-service");
	const status = await changeLoadedToolGroup(
		narratorId,
		{
			id: groupId,
			toolNames,
			description: displayToolName,
		},
		false,
		userId,
		undefined,
		locale,
	);
	const notLoaded = status === "not_loaded";
	const unknownTool = status.startsWith("denied");
	const infoText = unknownTool
		? locale === "zh-CN"
			? `⚠️ 未知工具：${displayToolName}`
			: `⚠️ Unknown tool: ${displayToolName}`
		: notLoaded
			? locale === "zh-CN"
				? `🔧 工具尚未加载：${displayToolName}`
				: `🔧 Tool not loaded: ${displayToolName}`
			: locale === "zh-CN"
				? `🔧 工具已卸载：${displayToolName}`
				: `🔧 Tool unloaded: ${displayToolName}`;
	await narratorService.persistDisplayMessage(narratorId, infoText);

	return { toolName: groupId, unloaded: !notLoaded && !unknownTool, notLoaded };
}

/**
 * Handle `/skill <name>` slash command.
 */
export async function handleLoadSkillCommand(
	narratorId: string,
	cmdResult: LoadSkillResult,
): Promise<
	{ found: true; skillName: string; content: string } | { found: false; skillName: string }
> {
	const { dirname, join } = await import("node:path");
	const {
		loadSkillByNameForContext,
		loadSkillSummariesForContext,
		resolveSkillContextForNarrator,
	} = await import("./skill-service");

	const skillContext = await resolveSkillContextForNarrator(narratorId);
	const summaries = await loadSkillSummariesForContext(skillContext);
	const found = await loadSkillByNameForContext(skillContext, cmdResult.loadSkill);

	if (!found) {
		const available = summaries.skills
			.filter((s) => !s.disabled)
			.map((s) => s.name)
			.join(", ");
		const infoText = `⚠️ Skill "${cmdResult.loadSkill}" not found. Available: ${available || "(none)"}`;
		await narratorService.persistDisplayMessage(narratorId, infoText);
		return { found: false, skillName: cmdResult.loadSkill };
	}

	// Respect the blocked-skills trait: a blocked skill cannot be manually injected.
	// Resolved across layers so a project-level block also applies. No acting user
	// is threaded into this command, so only the project layer contributes.
	const narratorForBlock = await narratorService.getById(narratorId);
	const blocked = getBlockedSkills(await resolveLayeredTraitsFor(narratorForBlock, undefined));
	if (isSkillBlocked(blocked, found.name)) {
		const infoText = blocked.all
			? `⛔ Skills are disabled for this narrator. Use "/load all_skills" to re-enable them.`
			: `⛔ Skill "${found.name}" is blocked. Use "/load skill ${found.name}" to unblock it first.`;
		await narratorService.persistDisplayMessage(narratorId, infoText);
		return { found: false, skillName: found.name };
	}

	const skillDir = dirname(found.location);
	const lines = [`<skill_content name="${escapeXmlAttr(found.name)}">`];
	lines.push(`# Skill: ${found.name}`);
	lines.push("");
	if (found.content) {
		lines.push(found.content);
		lines.push("");
	}
	lines.push(`Base directory for this skill: ${skillDir}`);
	if (found.files.length > 0) {
		lines.push("");
		lines.push("<skill_files>");
		for (const f of found.files) {
			lines.push(`<file>${join(skillDir, f)}</file>`);
		}
		lines.push("</skill_files>");
	}
	lines.push("</skill_content>");

	await narratorService.persistDisplayMessage(narratorId, `🔧 Skill loaded: ${found.name}`);

	return { found: true, skillName: found.name, content: lines.join("\n") };
}

/**
 * Apply a mutation to the blocked-skills trait under the shared traits lock,
 * then sync the live session and broadcast the change. Mirrors the route-level
 * updateNarratorTraits flow so panel + slash-command edits stay consistent.
 */
async function mutateBlockedSkillsTrait(
	narratorId: string,
	mutate: (current: BlockedSkillsTrait) => BlockedSkillsTrait,
): Promise<BlockedSkillsTrait> {
	const { updateActiveBlockedSkills } = await import("./narrator-session");
	const { traits, next } = await narratorTraitsLock.acquire(narratorId, async () => {
		const narrator = await narratorService.getById(narratorId);
		const current = normalizeBlockedSkills(getBlockedSkillsTrait(narrator.traits));
		const next = normalizeBlockedSkills(mutate(current));
		const traits = isBlockedSkillsEmpty(next)
			? removeEncodedTrait(narrator.traits, BLOCKED_SKILLS_TRAIT_PREFIX)
			: upsertEncodedTrait(narrator.traits, BLOCKED_SKILLS_TRAIT_PREFIX, next);
		await db
			.update(narrators)
			.set({ traits, updatedAt: new Date().toISOString() })
			.where(eq(narrators.id, narratorId));
		return { traits, next };
	});
	// Sync the live session from the *resolved* traits: an edit here must not
	// appear to lift a block that the project/user layer enforces.
	const narratorRow = await narratorService.getById(narratorId);
	const effectiveBlocked = getBlockedSkills(
		await resolveLayeredTraitsFor({ ...narratorRow, traits }, undefined),
	);
	updateActiveBlockedSkills(narratorId, {
		all: effectiveBlocked.all,
		names: effectiveBlocked.names,
	});
	broadcastToNarrator(narratorId, {
		type: "custom_traits_changed",
		narratorId,
		traits: redactDraftTraits(traits),
		customTraits: buildCustomTraitsResponse(traits),
	});
	return next;
}

/** Read the current blocked-skills trait as a plain object (defaults if absent). */
function getBlockedSkillsTrait(traits: unknown): BlockedSkillsTrait {
	const state = getBlockedSkills(traits);
	return { version: 1, all: state.all, names: [...state.names] };
}

/**
 * Handle `/unload skill <name>` — block a specific skill for this narrator.
 */
export async function handleBlockSkillCommand(
	narratorId: string,
	cmdResult: BlockSkillResult,
	locale: Locale = "en",
): Promise<{ skillName: string; blocked: boolean }> {
	const { resolveSkillContextForNarrator, loadSkillSummariesForContext } =
		await import("./skill-service");
	// Normalize the requested name to the canonical skill name when it exists.
	let skillName = cmdResult.blockSkill;
	try {
		const context = await resolveSkillContextForNarrator(narratorId);
		const summaries = await loadSkillSummariesForContext(context);
		const match = summaries.skills.find(
			(s) => s.name === skillName || s.name.toLowerCase() === skillName.toLowerCase(),
		);
		if (match) skillName = match.name;
	} catch {
		// Non-fatal — fall back to the raw name.
	}

	const next = await mutateBlockedSkillsTrait(narratorId, (current) => ({
		...current,
		names: current.names.includes(skillName) ? current.names : [...current.names, skillName],
	}));

	const infoText = next.all
		? locale === "zh-CN"
			? `⛔ 已屏蔽技能：${skillName}（所有技能当前已被屏蔽）`
			: `⛔ Blocked skill: ${skillName} (all skills are currently blocked)`
		: locale === "zh-CN"
			? `⛔ 已屏蔽技能：${skillName}`
			: `⛔ Blocked skill: ${skillName}`;
	await narratorService.persistDisplayMessage(narratorId, infoText);
	return { skillName, blocked: true };
}

/**
 * Handle `/unload all_skills` — block every skill for this narrator.
 */
export async function handleBlockAllSkillsCommand(
	narratorId: string,
	_cmdResult: BlockAllSkillsResult,
	locale: Locale = "en",
): Promise<{ all: true }> {
	await mutateBlockedSkillsTrait(narratorId, (current) => ({ ...current, all: true }));
	const infoText =
		locale === "zh-CN"
			? "⛔ 已屏蔽所有技能。使用 /load all_skills 可重新启用。"
			: '⛔ All skills are now blocked. Use "/load all_skills" to re-enable.';
	await narratorService.persistDisplayMessage(narratorId, infoText);
	return { all: true };
}

/**
 * Handle `/load skill <name>` — unblock a specific skill.
 */
export async function handleUnblockSkillCommand(
	narratorId: string,
	cmdResult: UnblockSkillResult,
	locale: Locale = "en",
): Promise<{ skillName: string; unblocked: boolean }> {
	const skillName = cmdResult.unblockSkill;
	const before = getBlockedSkills((await narratorService.getById(narratorId)).traits);
	// Match case-insensitively against currently blocked names.
	const matched = [...before.names].find(
		(n) => n === skillName || n.toLowerCase() === skillName.toLowerCase(),
	);

	await mutateBlockedSkillsTrait(narratorId, (current) => ({
		...current,
		names: current.names.filter((n) => n !== (matched ?? skillName)),
	}));

	const wasBlocked = before.all || !!matched;
	const infoText = before.all
		? locale === "zh-CN"
			? `ℹ️ 所有技能仍处于屏蔽状态。使用 /load all_skills 可全部解除。`
			: `ℹ️ All skills are still blocked. Use "/load all_skills" to unblock every skill.`
		: wasBlocked
			? locale === "zh-CN"
				? `✅ 已解除屏蔽技能：${matched ?? skillName}`
				: `✅ Unblocked skill: ${matched ?? skillName}`
			: locale === "zh-CN"
				? `ℹ️ 技能未被屏蔽：${skillName}`
				: `ℹ️ Skill was not blocked: ${skillName}`;
	await narratorService.persistDisplayMessage(narratorId, infoText);
	return { skillName: matched ?? skillName, unblocked: wasBlocked && !before.all };
}

/**
 * Handle `/load all_skills` — clear the blocked-skills restriction entirely.
 */
export async function handleUnblockAllSkillsCommand(
	narratorId: string,
	_cmdResult: UnblockAllSkillsResult,
	locale: Locale = "en",
): Promise<{ cleared: true }> {
	await mutateBlockedSkillsTrait(narratorId, () => ({ version: 1, all: false, names: [] }));
	const infoText =
		locale === "zh-CN"
			? "✅ 已解除所有技能屏蔽，技能重新可用。"
			: "✅ Skill restrictions cleared — all skills are available again.";
	await narratorService.persistDisplayMessage(narratorId, infoText);
	return { cleared: true };
}

/**
 * Handle `/bash <command>` slash command.
 * Directly executes a bash command without AI involvement.
 * Persists a running tool card before execution, then streams output via WS.
 */
/**
 * AbortControllers for in-flight manual `/bash` commands, keyed by narratorId.
 * Manual `/bash` runs (both the standalone command and the runBashFirst pre-prompt
 * flow) execute outside the normal tool-executor path, so the agent loop's abort
 * signal never reaches them. We track their controllers here so the interrupt
 * endpoint can terminate the underlying process.
 *
 * A narrator can have more than one manual bash in flight (e.g. a runBashFirst
 * pre-prompt command plus a separately triggered one), so we keep a Set per
 * narrator instead of a single controller — otherwise a later command would
 * overwrite the earlier one's entry and leave it un-interruptible.
 *
 * Pinned to globalThis via hotSafe so hot reloads don't lose references to
 * running child processes.
 */
const manualBashAborts = hotSafe(
	"narrafork:manualBashAborts",
	() => new Map<string, Set<AbortController>>(),
);

/**
 * Abort ALL in-flight manual `/bash` commands for this narrator.
 * Returns true if at least one running manual bash command was found and aborted.
 */
export function interruptManualBash(narratorId: string): boolean {
	const ctrls = manualBashAborts.get(narratorId);
	if (!ctrls || ctrls.size === 0) return false;
	// Snapshot before aborting: abort() may synchronously trigger the finally
	// block that mutates the Set we're iterating.
	for (const ctrl of [...ctrls]) {
		try {
			ctrl.abort();
		} catch {
			// already aborted
		}
	}
	logger.info("Manual bash command interrupted", { narratorId });
	return true;
}

/**
 * Backend for a direct command (`/bash`, `runBashFirst`) on a session's execution target.
 *
 * Direct commands bypass the agent executor, so they repeat its two steps here: the
 * target (local or remote) must still be authorized for this session and the acting
 * user, and a remote backend is bound to the session's directory on that device from
 * the session's workspace context.
 */
async function resolveDirectCommandBackend(
	narratorId: string,
	deviceId: string | null,
	userId: string | null | undefined,
): Promise<ExecutionBackend | undefined> {
	const { assertSessionExecutionDevice } = await import("./narrator-session");
	await assertSessionExecutionDevice(narratorId, deviceId, userId);
	if (!deviceId || deviceId === LOCAL_DEVICE_ID) return undefined;
	const { workspaceContextService } = await import("./workspace-context-service");
	return bindSessionWorkspaceCwd(
		resolveBackend({ sessionDefault: deviceId }),
		await workspaceContextService.get(narratorId),
	);
}

export async function handleBashCommand(
	narratorId: string,
	command: string,
	rawCommand: string,
	userId?: string,
	options?: { skipUserMessage?: boolean; signal?: AbortSignal },
): Promise<{ type: "bash"; id: string; output: string; isError: boolean }> {
	const narrator = await narratorService.getById(narratorId);
	const active = activeNarrators.get(narratorId);
	const defaultDeviceId = narrator.workspaceContext
		? (narrator.defaultDeviceId ?? null)
		: (active?._defaultDeviceId ?? narrator.defaultDeviceId ?? null);
	const remoteDeviceId =
		defaultDeviceId && defaultDeviceId !== LOCAL_DEVICE_ID ? defaultDeviceId : null;
	const actingUserId = userId ?? active?._currentUserId ?? null;
	const cwd = narrator.cwd ?? process.cwd();

	// 1. Persist and broadcast the user-visible /bash command immediately.
	// When skipUserMessage is set (runBashFirst flow), the user's slash command was
	// already persisted as a separate message, so we skip the extra "$ cmd" bubble
	// and only render the Bash tool card below.
	let userMsg: Awaited<ReturnType<typeof narratorService.persistUserMessage>> | undefined;
	if (!options?.skipUserMessage) {
		userMsg = await narratorService.persistUserMessage(
			narratorId,
			rawCommand,
			[{ type: "bash_command", command }],
			rawCommand,
			userId,
		);
		broadcastToNarrator(narratorId, {
			type: "user_message",
			narratorId,
			message: {
				id: userMsg.id,
				narratorId,
				role: "user",
				contentJson: userMsg.contentJson,
				contentText: userMsg.contentText,
				commandText: rawCommand,
				createdAt: userMsg.createdAt,
				seq: userMsg.seq,
				children: [],
				creator: userMsg.creator ?? null,
			},
		});
	}

	const { bashTool } = await import("../lib/agent/tools/bash");
	const toolUseId = `toolu_bash_${generateId()}`;
	const toolCallId = generateId();
	const assistantMsgId = generateId();
	const streamStartedAt = Date.now();
	const streamStartedAtIso = new Date(streamStartedAt).toISOString();
	const toolInput = { command, description: command };
	const toolUseBlock = {
		type: "tool_use" as const,
		id: toolUseId,
		name: "Bash",
		input: toolInput,
		streamStartedAt,
	};
	const now = new Date().toISOString();

	// 2. Persist and broadcast a running assistant tool card before the process starts.
	const assistantMsg = await narratorStore.callManualTool(narratorId, {
		messageId: assistantMsgId,
		toolCallId,
		toolUseBlock,
		streamStartedAt: streamStartedAtIso,
		createdAt: now,
	});
	const assistantSeq = assistantMsg.seq;

	broadcastToNarrator(narratorId, {
		type: "message",
		narratorId,
		message: {
			id: assistantMsg.id,
			narratorId,
			role: "assistant",
			contentJson: assistantMsg.contentJson,
			contentText: assistantMsg.contentText,
			createdAt: assistantMsg.createdAt,
			seq: assistantSeq,
			children: [],
			toolCalls: [
				{
					id: toolCallId,
					toolUseId,
					toolName: "Bash",
					inputJson: toolInput,
					status: "running",
					streamStartedAt: streamStartedAtIso,
				},
			],
		},
	});
	broadcastToNarrator(narratorId, {
		type: "tool_started",
		narratorId,
		toolCallId,
		toolUseId,
		toolName: "Bash",
		input: toolInput,
		streamStartedAt,
	});

	// 3. Execute the process with live-output callbacks wired into the WS channel.
	// Set up an AbortController so the interrupt endpoint (Stop button) can
	// terminate this process. When a parent loop signal is provided (runBashFirst
	// flow), chain it so aborting the loop also aborts the bash process.
	const bashAbort = new AbortController();
	const parentSignal = options?.signal;
	const onParentAbort = () => bashAbort.abort();
	if (parentSignal) {
		if (parentSignal.aborted) bashAbort.abort();
		else parentSignal.addEventListener("abort", onParentAbort, { once: true });
	}
	let bashControllers = manualBashAborts.get(narratorId);
	if (!bashControllers) {
		bashControllers = new Set<AbortController>();
		manualBashAborts.set(narratorId, bashControllers);
	}
	bashControllers.add(bashAbort);

	let executionStartedAt = streamStartedAt;
	const progressTimer = setInterval(() => {
		broadcastToNarrator(narratorId, {
			type: "tool_progress",
			narratorId,
			toolUseId,
			elapsed: Math.floor((Date.now() - executionStartedAt) / 1000),
		});
	}, 5000);

	let result: Awaited<ReturnType<typeof bashTool.execute>>;
	try {
		// Direct commands bypass the agent executor: persist the execution boundary
		// before tool I/O, and use that same timestamp for live and settled views.
		const [started] = await db
			.update(narratorToolCalls)
			.set({
				executionStartedAt: sql`coalesce(${narratorToolCalls.executionStartedAt}, ${new Date().toISOString()})`,
			})
			.where(
				and(
					eq(narratorToolCalls.id, toolCallId),
					eq(narratorToolCalls.narratorId, narratorId),
					eq(narratorToolCalls.toolUseId, toolUseId),
				),
			)
			.returning({ executionStartedAt: narratorToolCalls.executionStartedAt });
		if (!started?.executionStartedAt) throw new NotFoundError("Tool call", toolCallId);
		executionStartedAt = Date.parse(started.executionStartedAt);
		broadcastToNarrator(narratorId, {
			type: "tool_executing",
			narratorId,
			toolUseId,
			executionStartedAt,
		});
		const sessionBackend = await resolveDirectCommandBackend(
			narratorId,
			remoteDeviceId,
			actingUserId,
		);
		result = await bashTool.execute(toolInput, {
			narratorId,
			cwd,
			signal: bashAbort.signal,
			locale: "en",
			requestPermission: async () => ({ behavior: "allow" as const }),
			currentToolUseId: toolUseId,
			defaultDeviceId: remoteDeviceId,
			// A direct command runs on exactly the authorized session device; any other
			// target would skip the gate above.
			...(sessionBackend
				? {
						resolveBackend: (device?: string) => {
							if (device !== undefined && device !== remoteDeviceId)
								throw new ValidationError(
									`Direct commands run on the session device "${remoteDeviceId}", not "${device}".`,
								);
							return sessionBackend;
						},
					}
				: {}),
			emitOutput: (output) => {
				broadcastToNarrator(narratorId, {
					type: "tool_output",
					narratorId,
					toolUseId,
					output,
				});
			},
			emitLongRunning: (_toolUseId, elapsed) => {
				broadcastToNarrator(narratorId, {
					type: "tool_long_running",
					narratorId,
					toolUseId,
					elapsed,
				});
			},
		});
	} catch (err) {
		result = {
			output: `Tool error: ${err instanceof Error ? err.message : String(err)}`,
			isError: true,
		};
	} finally {
		clearInterval(progressTimer);
		if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
		// Remove only this command's controller; other concurrent manual bash
		// commands for the same narrator keep their entries. Drop the Set once
		// it's empty so the map doesn't accumulate stale narrator keys.
		const controllers = manualBashAborts.get(narratorId);
		if (controllers) {
			controllers.delete(bashAbort);
			if (controllers.size === 0) manualBashAborts.delete(narratorId);
		}
	}

	const completedAt = Date.now();
	const durationMs = completedAt - executionStartedAt;
	const status = result.isError ? "fail" : "success";
	const persistedOutput = encodeToolOutput(result.output, { metadata: result.metadata });
	const toolResultBlock = {
		type: "tool_result",
		tool_use_id: toolUseId,
		content: result.output,
		is_error: result.isError ?? false,
	};

	// The card's display copy of the result and the ledger result are one transaction.
	await narratorStore.settleTool(
		toolUseId,
		{
			output: persistedOutput,
			status,
			errorMessage: result.isError ? result.output : undefined,
			durationMs,
			executionStartedAt,
			completedAt,
			onPersist: (tx) => {
				writeEnvelopeBody(tx, assistantMsgId, [toolUseBlock, toolResultBlock], {
					set: {
						contextCharsJson: measureMessageCharacters("assistant", [
							toolUseBlock,
							toolResultBlock,
						]),
						durationMs,
					},
				});
			},
		},
		assistantMsgId,
		toolCallId,
	);

	broadcastToNarrator(narratorId, {
		type: "tool_completed",
		narratorId,
		toolCallId,
		toolUseId,
		toolName: "Bash",
		status,
		// Same projection as every other broadcast (this used to be a hand-rolled
		// copy of it); the default budget keeps the WS payload bounded.
		output: truncateJson(result.output, DEFAULT_TOOL_IO_BUDGET),
		durationMs,
		...(result.metadata && { metadata: result.metadata }),
	});

	return {
		type: "bash" as const,
		id: userMsg?.id ?? assistantMsgId,
		output: result.output,
		isError: result.isError ?? false,
	};
}

/** Escape characters that would break XML attribute values. */
function escapeXmlAttr(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

/**
 * Controls what happens to a forked narrator's inherited Dynamic Spec tasks:
 * - `"card"` (default): if the parent had any tasks, insert a UI-only display
 *   card in the child so the user can review, clear the tasks, or reset the
 *   whole spec. The card never enters the model history.
 * - `"clear"`: silently empty the child's tasks.json (used for lightweight,
 *   read-only forks like ask-in-passing where task management is just noise).
 */
export type SpecForkCarryover = "card" | "clear";

/**
 * After a fork has copied the parent's Dynamic Spec into the child's (fresh,
 * independent) namespace, apply the requested carryover behavior. All spec
 * operations here target the CHILD narrator only, so nothing can affect the
 * parent. Failures are swallowed: spec carryover must never break a fork.
 */
async function applySpecForkCarryover(
	parentNarratorId: string,
	childNarratorId: string,
	carryover: SpecForkCarryover,
): Promise<void> {
	try {
		// A fork of an outline session keeps its tasks in the outline: there are no spec tasks to
		// clear or offer a card for (and clearing them would be refused).
		const backend = await readTaskBackend(childNarratorId);
		if (backend === "outline") return;
		if (backend === "steps") {
			const { forkAgentSteps } = await import("./agent-steps");
			await forkAgentSteps(parentNarratorId, childNarratorId, carryover === "clear");
			return;
		}
		if (carryover === "clear") {
			await specVfsService.clearSpecTasks(childNarratorId);
			return;
		}
		// "card": only surface the reset card when there is something to manage.
		const summary = await specVfsService.summarizeSpecTasks(childNarratorId);
		if (summary.total <= 0) return;
		await narratorPersistence.persistDisplayMessage(childNarratorId, "", [
			{
				type: "spec_fork_carryover",
				total: summary.total,
				open: summary.open,
				protectedOpen: summary.protectedOpen,
			},
		]);
	} catch (err) {
		logger.warn("Failed to apply spec fork carryover (non-fatal)", {
			childNarratorId,
			carryover,
			error: err instanceof Error ? err.message : String(err),
		});
	}
}

/**
 * After a narrator's context is fully cleared, its Dynamic Spec tasks.json is
 * left untouched (clearing context only drops model history). If any tasks
 * remain, surface a UI-only card so the user can review, clear the tasks, or
 * reset the whole spec — mirroring the fork carryover card. The card never
 * enters the model history. Failures are swallowed: this must never break the
 * clear-context flow.
 */
async function insertSpecClearedCarryoverCard(narratorId: string): Promise<void> {
	try {
		// An outline session's tasks are not in Dynamic Spec (outline P2 PR 12a): a card would
		// point at spec tasks it does not use (and reading them would create a spec namespace).
		if ((await readTaskBackend(narratorId)) !== "spec") return;
		const summary = await specVfsService.summarizeSpecTasks(narratorId);
		if (summary.total <= 0) return;
		await narratorPersistence.persistDisplayMessage(narratorId, "", [
			{
				type: "spec_context_cleared",
				total: summary.total,
				open: summary.open,
				protectedOpen: summary.protectedOpen,
			},
		]);
	} catch (err) {
		logger.warn("Failed to insert spec cleared carryover card (non-fatal)", {
			narratorId,
			error: err instanceof Error ? err.message : String(err),
		});
	}
}

type NarratorInsertExecutor = Pick<typeof db, "insert" | "select">;
export type NarratorCreationTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
function assertHandleFree(
	executor: Pick<typeof db, "select">,
	handleFold: string | null,
	excludeId?: string,
): void {
	if (!handleFold) return;
	const current = executor
		.select({ id: narrators.id })
		.from(narrators)
		.where(eq(narrators.handleFold, handleFold))
		.get();
	if (current && current.id !== excludeId) throw new RuntimeReadConflictError();
}

/** A fork keeps execution constraints and explicit audiences, but not named/task identity. */
async function forkTraits(parent: NarratorRecord): Promise<string[]> {
	// A fork of a bot is an ordinary narrator: a bot is made at creation (named and
	// standalone), and its people's conversations stay with the original. Ceilings,
	// the bot's included, carry over like any other — a fork never widens.
	// Nor does a fork of a team coordinator become a second coordinator: the team is its
	// `project_teams` row, which the fork does not get.
	const excluded = new Set([
		"standalone",
		"named",
		"scheduled",
		"background",
		BOT_TRAIT,
		TEAM_TRAIT,
		MODEL_ASSIGNED_TRAIT,
		MODEL_PICKED_TRAIT,
	]);
	const traits = [
		"standalone",
		...parseTraits(parent.traits).filter((trait) => !excluded.has(trait)),
	];
	// Borrowed cache/lineage belongs to the aside or subagent that was given it; a fork is
	// its own conversation (the ask-in-passing route sets the side identity it needs).
	return withCodexLineageTrait(withPromptCacheKeyTrait(traits, null), null);
}

/**
 * A surviving session must never be widened by losing its policy source: freeze the
 * source's effective ceiling into each dependent's own traits (narrow-only), then
 * clear the source. Delegated children are deleted with the source before this runs.
 * Tombstoned dependents need no ceiling (they can never run again; their dangling source
 * is cleared by the FK when the source row is purged), and live dependents are read in
 * pages because a deleted session may have had more than one read should carry.
 */
async function freezePolicyDependents(sourceId: string): Promise<void> {
	let ceilings: ReturnType<typeof parseRuntimePolicyTraits> | undefined;
	for (;;) {
		const dependents = await readQuery(
			db.query.narrators.findMany({
				where: and(eq(narrators.policySourceNarratorId, sourceId), isNull(narrators.deletedAt)),
				columns: { id: true, traits: true, policySourceNarratorId: true },
				limit: DELETE_DEPENDENT_PAGE,
			}),
			narratorSurfaceReadOptions(),
		);
		if (!dependents.length) return;
		if (!ceilings) {
			const { resolveNarratorCapabilities } = await import("./trait-layer-service");
			ceilings = parseRuntimePolicyTraits(
				(await resolveNarratorCapabilities(sourceId)).traits.traits,
			);
		}
		const activeCeilings = ceilings;
		// Freezing a row clears its policy source, so the next page starts on what is left.
		for (const row of dependents) {
			await narratorTraitsLock.acquire(row.id, async () => {
				const traits = activeCeilings.reduce<unknown>(appendRuntimePolicyTrait, row.traits);
				db.transaction((tx) => {
					const current = tx.query.narrators
						.findFirst({
							where: eq(narrators.id, row.id),
							columns: { id: true, traits: true, policySourceNarratorId: true },
						})
						.sync();
					assertNarratorSurfaceObservation(row, current, ["traits", "policySourceNarratorId"]);
					tx.update(narrators)
						.set({ traits: parseTraits(traits), policySourceNarratorId: null })
						.where(eq(narrators.id, row.id))
						.run();
				});
			});
		}
	}
}

/** Keep the policy/model source, never the parent's controller or run/result destination. */
function forkPolicySource(parent: NarratorRecord) {
	const modelPool = modelPoolKeyOf(parent);
	// Inherited rows keep where they are placed, so the fork reads them as its own turns too.
	const [placement] = [ownTurnPlacementOf(parent)].flat();
	return {
		policySourceNarratorId: policySourceIdOf(parent),
		runtimeRegistrationJson:
			modelPool || placement
				? {
						version: 1 as const,
						...(modelPool && { modelPool }),
						...(placement && { historyPlacement: { toolUseId: placement } }),
					}
				: null,
	};
}

/**
 * Whose settings and access a fork of `source` takes: its own, or for a subagent those of its
 * main session around the subagent's conversation (`subagent-fork.ts`).
 */
async function resolveForkOrigin(source: NarratorRecord): Promise<ForkOrigin> {
	if (!isSubagentVariant(source.variant))
		return { settings: source, access: source, projects: null, ruleSourceIds: [source.id] };
	if (!source.aclRootNarratorId)
		throw new ValidationError(
			"Cannot fork this subagent: its main session is not recorded, so who may open the fork is unknown",
		);
	const { subagentForkOrigin } = await import("./subagent-fork");
	return subagentForkOrigin(source, await narratorService.getById(source.aclRootNarratorId));
}

/** Refuse a fork whose main session changed after its settings were read. */
function assertForkAccessUnchanged(tx: NarratorCreationTransaction, origin: ForkOrigin): void {
	if (!origin.projects) return;
	const projectOf = (id: string) =>
		tx
			.select({ projectId: narratorProjectIdColumn })
			.from(narrators)
			.where(eq(narrators.id, id))
			.get()?.projectId ?? null;
	assertNarratorSurfaceObservation(
		origin.projects,
		{ sourceProject: projectOf(origin.settings.id), mainProject: projectOf(origin.access.id) },
		["sourceProject", "mainProject"],
	);
	assertNarratorSurfaceObservation(
		origin.access,
		decodeNarratorBlobJson(
			tx.query.narrators
				.findFirst({ ...narratorRecordQueryOptions(), where: eq(narrators.id, origin.access.id) })
				.sync(),
		),
		[
			"ownerUserId",
			"visibility",
			"writeAudience",
			"contextProjectId",
			"cwd",
			"defaultDeviceId",
			"traits",
			"enabledTools",
			"systemPrompt",
			"policySourceNarratorId",
			"oauthPolicySnapshotJson",
			"isAskInPassing",
			"deletedAt",
		],
	);
}

function copyForkAccessAndRules(
	tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
	origin: ForkOrigin,
	childId: string,
) {
	const parentId = origin.access.id;
	const delegateIds = origin.ruleSourceIds.filter((id) => id !== parentId);
	// Refuse oversized profiles rather than silently dropping restrictions or monopolizing SQLite.
	const copied = <T extends { id: string }>(rows: T[]): T[] => {
		if (rows.length > 1_000) throw new ValidationError("Fork access profile exceeds limit");
		return rows.map((row) => ({ ...row, id: generateId() }));
	};
	// Keep authority provenance atomically with its frozen snapshot. A missing/revoked
	// authority must continue failing closed in the child, never become ordinary access.
	const provenance = tx.query.integrationResourceBindings
		.findFirst({
			where: and(
				eq(integrationResourceBindings.resourceType, "narrator"),
				eq(integrationResourceBindings.resourceId, parentId),
			),
		})
		.sync();
	if (provenance)
		integrationResourceBindingService.createInTransaction(tx, {
			resourceType: "narrator",
			resourceId: childId,
			sourceType: provenance.sourceType,
			sourceId: provenance.sourceId,
			authorityType: provenance.authorityType,
			authorityId: provenance.authorityId,
			state: provenance.state,
			metadataJson: provenance.metadataJson,
		});
	// A cwd-derived gate must be live in the same commit as the shares it guards. Use the
	// source's directory link (not the main session's); moving the fork can still reindex it.
	if (!origin.settings.contextProjectId) {
		const primary = tx
			.select()
			.from(narratorProjectLinks)
			.where(
				and(
					eq(narratorProjectLinks.narratorId, origin.settings.id),
					eq(narratorProjectLinks.role, "primary"),
				),
			)
			.get();
		if (primary)
			tx.insert(narratorProjectLinks)
				.values({ ...primary, narratorId: childId, updatedAt: new Date().toISOString() })
				.run();
	}
	const copyGrants =
		!origin.projects || origin.projects.sourceProject === origin.projects.mainProject;
	const grants = copyGrants
		? copied(
				tx
					.select()
					.from(aclGrants)
					.where(and(eq(aclGrants.scopeType, "narrator"), eq(aclGrants.scopeId, parentId)))
					.limit(1_001)
					.all(),
			)
		: [];
	if (grants.length)
		tx.insert(aclGrants)
			.values(grants.map((row) => ({ ...row, scopeId: childId })))
			.run();
	const whiteDirs = copied(
		tx
			.select()
			.from(narratorWhitelistDirs)
			.where(eq(narratorWhitelistDirs.narratorId, parentId))
			.limit(1_001)
			.all(),
	);
	if (whiteDirs.length)
		tx.insert(narratorWhitelistDirs)
			.values(whiteDirs.map((row) => ({ ...row, narratorId: childId })))
			.run();
	const sourceBlackDirs = tx
		.select()
		.from(narratorBlacklistDirs)
		.where(eq(narratorBlacklistDirs.narratorId, parentId))
		.limit(1_001)
		.all();
	const blackDirs = copied(sourceBlackDirs).map((row, index) => ({
		...row,
		// Re-sign only verified server provenance, never an ID prefix from legacy input.
		id: isSignedReviewBoundaryRow(sourceBlackDirs[index])
			? signReviewBoundaryRuleId(childId, row.path)
			: row.id,
		narratorId: childId,
	}));
	if (blackDirs.length > 1_000) throw new ValidationError("Fork access profile exceeds limit");
	if (blackDirs.length)
		tx.insert(narratorBlacklistDirs)
			.values(blackDirs.map((row) => ({ ...row, narratorId: childId })))
			.run();
	const whiteCmds = copied(
		tx
			.select()
			.from(narratorWhitelistCmds)
			.where(eq(narratorWhitelistCmds.narratorId, parentId))
			.limit(1_001)
			.all(),
	);
	if (whiteCmds.length)
		tx.insert(narratorWhitelistCmds)
			.values(whiteCmds.map((row) => ({ ...row, narratorId: childId })))
			.run();
	const blackCmds = copied(
		tx
			.select()
			.from(narratorBlacklistCmds)
			.where(eq(narratorBlacklistCmds.narratorId, parentId))
			.limit(1_001)
			.all(),
	);
	if (blackCmds.length)
		tx.insert(narratorBlacklistCmds)
			.values(blackCmds.map((row) => ({ ...row, narratorId: childId })))
			.run();
	for (const delegateId of delegateIds) copyDelegateRulesTx(tx, delegateId, childId);
}

/**
 * Add a subagent's own rules to a fork that already holds its main session's. One path or
 * pattern has one row per device, so when both have it the stricter deny stays.
 */
function copyDelegateRulesTx(
	tx: NarratorCreationTransaction,
	delegateId: string,
	childId: string,
): void {
	const owned = <T extends { id: string; narratorId: string }>(rows: T[]): T[] => {
		if (rows.length > 1_000) throw new ValidationError("Fork access profile exceeds limit");
		return rows.map((row) => ({ ...row, id: generateId(), narratorId: childId }));
	};
	const whiteDirs = owned(
		tx
			.select()
			.from(narratorWhitelistDirs)
			.where(eq(narratorWhitelistDirs.narratorId, delegateId))
			.limit(1_001)
			.all(),
	);
	if (whiteDirs.length)
		tx.insert(narratorWhitelistDirs).values(whiteDirs).onConflictDoNothing().run();
	const whiteCmds = owned(
		tx
			.select()
			.from(narratorWhitelistCmds)
			.where(eq(narratorWhitelistCmds.narratorId, delegateId))
			.limit(1_001)
			.all(),
	);
	if (whiteCmds.length)
		tx.insert(narratorWhitelistCmds).values(whiteCmds).onConflictDoNothing().run();
	const blackDirs = tx
		.select()
		.from(narratorBlacklistDirs)
		.where(eq(narratorBlacklistDirs.narratorId, delegateId))
		.limit(1_001)
		.all();
	// A signed review boundary is part of the errand (nobody can edit it), so it stays behind
	// with the template's other limits.
	for (const row of owned(blackDirs.filter((row) => !isSignedReviewBoundaryRow(row)))) {
		const added = tx
			.insert(narratorBlacklistDirs)
			.values(row)
			.onConflictDoNothing()
			.returning({ id: narratorBlacklistDirs.id })
			.all();
		if (added.length || !row.enabled) continue;
		tx.update(narratorBlacklistDirs)
			.set({
				enabled: true,
				denyLevel:
					row.denyLevel === "denyAll"
						? "denyAll"
						: sql`CASE WHEN ${narratorBlacklistDirs.enabled} THEN ${narratorBlacklistDirs.denyLevel} ELSE ${row.denyLevel} END`,
			})
			.where(
				and(
					eq(narratorBlacklistDirs.narratorId, childId),
					eq(narratorBlacklistDirs.path, row.path),
					row.deviceScope === null
						? isNull(narratorBlacklistDirs.deviceScope)
						: eq(narratorBlacklistDirs.deviceScope, row.deviceScope),
				),
			)
			.run();
	}
	const blackCmds = owned(
		tx
			.select()
			.from(narratorBlacklistCmds)
			.where(eq(narratorBlacklistCmds.narratorId, delegateId))
			.limit(1_001)
			.all(),
	);
	for (const row of blackCmds) {
		const added = tx
			.insert(narratorBlacklistCmds)
			.values(row)
			.onConflictDoNothing()
			.returning({ id: narratorBlacklistCmds.id })
			.all();
		if (added.length || !row.enabled) continue;
		tx.update(narratorBlacklistCmds)
			.set({ enabled: true })
			.where(
				and(
					eq(narratorBlacklistCmds.narratorId, childId),
					eq(narratorBlacklistCmds.pattern, row.pattern),
					row.deviceScope === null
						? isNull(narratorBlacklistCmds.deviceScope)
						: eq(narratorBlacklistCmds.deviceScope, row.deviceScope),
				),
			)
			.run();
	}
}

async function resolveForkExecutionContext(parent: NarratorRecord) {
	const context = await resolveSkillContextForNarrator(parent.id);
	const committedContext =
		parent.workspaceContext?.revision === parent.workspaceRevision &&
		parent.workspaceContext.deviceId === (parent.defaultDeviceId ?? "local")
			? parent.workspaceContext
			: null;
	// A committed workspace is authoritative. Never reinterpret a remote session's
	// absent cwd as the host project's path; an unresolved remote workspace stays blocked.
	const remote = parent.defaultDeviceId && parent.defaultDeviceId !== "local";
	// A former chapter session without a directory has none to hand down; the fork must
	// not quietly start in the home directory (see narrator-cwd.ts).
	if (
		!remote &&
		isFormerChapterSessionWithoutDirectory({
			cwd: committedContext?.cwd || parent.cwd,
			traits: parent.traits,
		})
	) {
		throw new AppError(
			"This legacy workspace has no directory. Choose a working directory before forking.",
			409,
			"WORKSPACE_DIRECTORY_REQUIRED",
		);
	}
	const cwd = committedContext?.cwd || parent.cwd || (remote ? null : context.cwd);
	if (remote && !cwd) {
		throw new ValidationError(
			"Remote workspace is unresolved; select a device directory before forking",
		);
	}
	const contextProjectId = parent.contextProjectId ?? null;
	return {
		cwd,
		defaultDeviceId: parent.defaultDeviceId,
		workspaceRevision: 0,
		workspaceContext: committedContext
			? { ...committedContext, revision: 0, contextProjectId: contextProjectId ?? undefined }
			: null,
		// A fork may switch devices, so it carries the parent's per-device directories
		// instead of starting with an empty map the picker would read as "unconfigured".
		workspaceDirectories: parseWorkspaceDirectoryMap(parent.workspaceDirectories),
		aclRootNarratorId: parent.aclRootNarratorId,
		enabledTools: parent.enabledTools,
		isAskInPassing: parent.isAskInPassing,
		contextProjectId,
		oauthPolicySnapshotJson: parent.oauthPolicySnapshotJson,
		// A fork carries on the parent's work, so it keeps the parent's task backend: a spec
		// session's fork inherits its spec namespace, an outline session's fork stays in the
		// outline (its session space is not copied yet).
		taskBackend: parent.taskBackend,
	};
}

export interface PreparedNarratorCreation {
	row: typeof narrators.$inferInsert;
	/** Written to `narrator_context_blobs` in the narrator's insert transaction. */
	blobs: NarratorContextBlobPatch;
	handle: string | null;
	handleFold: string | null;
}

export async function prepareNarratorCreation(
	input: CreateNarratorInput,
	options: NarratorSurfaceReadBudget = {},
): Promise<PreparedNarratorCreation> {
	const type = input.type ?? "primary";
	const now = new Date().toISOString();
	const resolvedPermMode = normalizeLegacyPermissionMode(
		input.permissionMode ?? settings.agent.defaultPermissionMode,
		"default",
	);
	// A bot can't leave plan mode: approving a plan is denied by its ceiling (below).
	const startInPlanMode =
		input.kind !== "bot" && (input.startInPlanMode ?? settings.agent.defaultStartInPlanMode);
	const previousPermissionMode = startInPlanMode ? resolvedPermMode : null;
	const planFileId = startInPlanMode ? generateWordSlug() : null;
	const storedModel = formatModelSelection(
		requireModelSelection(input.model?.trim() || FOLLOW_DEFAULT_MODEL),
	);
	if (storedModel === FOLLOW_PARENT_MODEL) {
		throw new ValidationError("Only subagents can follow a parent model");
	}
	// Do not固化 the global default: store null unless an explicit effort was
	// passed. A null reasoningEffort means "follow the global default", which
	// is resolved (and clamped per-model) at request time.
	const resolvedReasoningEffort = input.reasoningEffort ?? null;
	// Same reasoning for fast mode: default to "inherit" so a later change to the
	// user's fastModeDefault preference applies to this narrator too. Only an
	// explicit caller choice pins it.
	const resolvedFastModeOverride = fastModeOverrideFromLegacyInput(
		input.fastModeOverride,
		input.fastMode,
	);

	const traits: string[] = ["standalone"];
	if (startInPlanMode) traits.push("plan");

	// Knowledge Steward: a specialized standalone narrator for knowledge-base management.
	// Mark it with a trait, preinstall the knowledge tools (KnowledgeAdmin only for admins),
	// and default its system prompt to the steward instructions when none was supplied.
	const enabledToolsSet = new Set<string>();
	let resolvedSystemPrompt = input.systemPrompt;
	if (input.kind === "knowledge") {
		traits.push(KNOWLEDGE_KIND_TRAIT);
		for (const tool of KNOWLEDGE_KIND_PRELOAD_TOOLS) enabledToolsSet.add(tool);
		if (input.creatorIsAdmin) enabledToolsSet.add(KNOWLEDGE_KIND_PRELOAD_TOOLS_ADMIN);
		if (!resolvedSystemPrompt) {
			resolvedSystemPrompt = buildKnowledgeStewardSystemPrompt(input.locale ?? "en");
		}
	}

	// Setup Assistant: a specialized standalone narrator that installs the system
	// dependencies NarraFork needs (git / rg). It preinstalls Terminal
	// because package managers often want a PTY. Its dependency briefing is
	// rendered by the caller and passed in as `systemPrompt`; the fallback below
	// only covers callers that supply none.
	if (input.kind === "setup") {
		traits.push(SETUP_KIND_TRAIT);
		for (const tool of SETUP_KIND_PRELOAD_TOOLS) enabledToolsSet.add(tool);
		if (!resolvedSystemPrompt) {
			resolvedSystemPrompt = buildSetupAssistantSystemPrompt(input.locale ?? "en");
		}
	}

	// Bot: a narrator people meet in a chat room instead of its transcript. Named up
	// front because its title is how it signs every message — the first-message
	// auto-title would rename it after whatever the first person happened to ask.
	if (input.kind === "bot") {
		if (!input.title?.trim()) throw new ValidationError("A bot needs a name (title)");
		traits.push(BOT_TRAIT, ...appendRuntimePolicyTrait([], BOT_RUNTIME_CEILING));
	}

	const makeNamed = input.makeNamed ?? false;
	let displayHandle: string | null = null;
	let foldedHandle: string | null = null;
	if (makeNamed) {
		if (!input.handle) {
			throw new ValidationError("handle is required when creating a named narrator");
		}
		displayHandle = input.handle.trim();
		foldedHandle = foldHandle(displayHandle);
		traits.push("named");
	}

	if (input.extraTraits?.length) {
		for (const trait of input.extraTraits) {
			if (!traits.includes(trait)) traits.push(trait);
		}
	}

	const prepared: PreparedNarratorCreation = {
		handle: displayHandle,
		handleFold: foldedHandle,
		blobs: { systemPrompt: resolvedSystemPrompt ?? null },
		row: {
			id: generateId(),
			scheduledTaskId: input.scheduledTaskId ?? null,
			type,
			variant: "primary",
			traits,
			handle: displayHandle,
			handleFold: foldedHandle,
			enabledTools: enabledToolsSet.size > 0 ? [...enabledToolsSet] : undefined,
			model: storedModel,
			permissionMode: resolvedPermMode,
			previousPermissionMode,
			planFileId,
			planMode: startInPlanMode,
			reasoningEffort: resolvedReasoningEffort,
			fastModeOverride: resolvedFastModeOverride,
			fastMode: legacyFastModeMirror(resolvedFastModeOverride),
			relaxedPlan: resolveInitialRelaxedPlan({
				permissionMode: resolvedPermMode,
				explicit: input.relaxedPlan,
				defaultRelaxedPlan: settings.agent.defaultRelaxedPlan,
			}),
			planReflectionAutoApproveOverride: input.planReflectionAutoApproveOverride ?? "inherit",
			dangerReflectionOverride: input.dangerReflectionOverride ?? "inherit",
			questionReflectionOverride: input.questionReflectionOverride ?? "inherit",
			compactUsePrimaryModelOverride: input.compactUsePrimaryModelOverride ?? "inherit",
			codeModeOverride: input.codeModeOverride ?? "inherit",
			autoContinuationOverride: input.autoContinuationOverride ?? "inherit",
			behaviorFenceIntervalOverride: input.behaviorFenceIntervalOverride ?? null,
			behaviorFenceAttachOverride: input.behaviorFenceAttachOverride ?? "inherit",
			// A new root session: the outline's when it is switched on (plan §3).
			taskBackend: input.taskBackend ?? defaultTaskBackendForNewSession(),
			cwd: input.cwd ?? null,
			contextProjectId: input.contextProjectId ?? null,
			oauthPolicySnapshotJson: input.oauthPolicySnapshotJson ?? null,
			defaultDeviceId: input.defaultDeviceId ?? null,
			workspaceDirectories: initialWorkspaceDirectories(input),
			ownerUserId: input.ownerUserId ?? null,
			...resolveNarratorAudiences(
				input.visibility,
				input.writeAudience,
				null,
				settings.agent.defaultNarratorVisibility,
				settings.agent.defaultNarratorWriteAudience,
			),
			inheritMode: "fresh",
			status: "idle",
			title: input.title ?? null,
			titleSlug: storedTitleSlug(input.title),
			createdAt: now,
			updatedAt: now,
		},
	};
	const target = await narratorCreationWorkspaceTarget(prepared.row, options);
	preparedWorkspaceAdmissions.set(prepared, {
		target,
		fields: creationWorkspaceFields(prepared.row),
	});
	return prepared;
}

type CreationWorkspace = Pick<
	typeof narrators.$inferInsert,
	"contextProjectId" | "cwd" | "workspaceContext" | "workspaceDirectories" | "defaultDeviceId"
>;
type CreationProjectObservation = { id: string; gitPath: string | null | undefined };
const creationProjectObservations = new WeakMap<CreationWorkspace, CreationProjectObservation>();
function assertCreationProject(
	executor: Pick<typeof db, "select">,
	expected: CreationProjectObservation | undefined,
): void {
	if (!expected) return;
	const current = executor
		.select({ gitPath: projects.gitPath })
		.from(projects)
		.where(eq(projects.id, expected.id))
		.get();
	assertNarratorSurfaceObservation({ gitPath: expected.gitPath }, { gitPath: current?.gitPath }, [
		"gitPath",
	]);
}
const preparedWorkspaceAdmissions = new WeakMap<
	PreparedNarratorCreation,
	{ target: LifecycleTarget[]; fields: string }
>();
function creationWorkspaceFields(row: CreationWorkspace): string {
	return JSON.stringify([
		row.contextProjectId ?? null,
		row.cwd ?? null,
		row.defaultDeviceId ?? null,
		row.workspaceContext ?? null,
		row.workspaceDirectories ?? null,
	]);
}

/** Path grammar of a device, as far as it can be known before a handshake. */
function workspacePathFlavorForDevice(deviceId: string, cwd?: string): WorkspacePathFlavor {
	if (deviceId === "local") return normalizeWorkspacePathFlavor(localPathSemantics.flavor);
	try {
		return normalizeWorkspacePathFlavor(resolveBackend({ requested: deviceId }).pathFlavor);
	} catch {
		return cwd ? inferWorkspacePathFlavor(cwd) : "posix";
	}
}

/**
 * Seed the per-device directory map for a creation on a remote device.
 *
 * A local creation needs nothing here: `cwd` + `defaultDeviceId` are read as the
 * local entry. A remote one must be explicit, because `cwd` never meant "a remote
 * directory" before this map existed, so the picker would otherwise consider the
 * device unconfigured on the session it was just created on.
 */
function initialWorkspaceDirectories(
	input: Pick<CreateNarratorInput, "cwd" | "defaultDeviceId">,
): WorkspaceDirectoryMap | undefined {
	const cwd = input.cwd?.trim();
	const deviceId = input.defaultDeviceId?.trim();
	if (!cwd || !deviceId || deviceId === "local") return undefined;
	return withDeviceDirectory({}, deviceId, {
		cwd,
		pathFlavor: workspacePathFlavorForDevice(deviceId, cwd),
	});
}

export async function narratorCreationWorkspaceTarget(
	row: CreationWorkspace,
	options: NarratorSurfaceReadBudget = {},
): Promise<LifecycleTarget[]> {
	const scopeProjectId = row.contextProjectId ?? row.workspaceContext?.contextProjectId ?? null;
	const project = scopeProjectId
		? await readQueryFirst(
				db
					.select({ path: projects.gitPath })
					.from(projects)
					.where(eq(projects.id, scopeProjectId))
					.limit(1),
				narratorSurfaceReadOptions(options),
			)
		: undefined;
	if (scopeProjectId)
		creationProjectObservations.set(row, { id: scopeProjectId, gitPath: project?.path });
	// The row's own device decides the path grammar. A remote Windows `C:\…` is not a
	// relative path, and a remote POSIX `/srv/app` is not this server's directory —
	// checking with the host's grammar got both of those wrong.
	const requestedDeviceId = row.defaultDeviceId ?? row.workspaceContext?.deviceId ?? "local";
	const flavor = workspacePathFlavorForDevice(
		requestedDeviceId,
		row.cwd ?? row.workspaceContext?.cwd ?? undefined,
	);
	const explicitCwd = row.cwd?.trim();
	const remoteCwd =
		requestedDeviceId !== "local" && explicitCwd && isAbsoluteForFlavor(explicitCwd, flavor)
			? explicitCwd
			: null;
	// Everything else (empty, relative, or a path that only makes sense here) stays a
	// local claim, resolved from the project/home exactly as before.
	const cwd = remoteCwd ?? resolveNarratorSessionCwd(row.cwd, project?.path, getHome());
	const deviceId = remoteCwd ? requestedDeviceId : "local";
	const target = await canonicalWorkspaceAdmissionTarget({
		deviceId,
		// Match the trusted local backend's lexical base for old relative cwd rows.
		path: deviceId === "local" ? localPathSemantics.resolve(process.cwd(), cwd) : cwd,
		scopeProjectId,
		repositoryKey: row.workspaceContext?.git?.repositoryKey,
	});
	// Store canonical explicit claims; cwd and committed context may be distinct devices.
	if (row.cwd && target.canonicalCwd && localPathSemantics.isAbsolute(row.cwd))
		row.cwd = target.canonicalCwd;
	const targets = [target];
	if (row.workspaceContext) {
		const context = row.workspaceContext;
		const contextTarget = await canonicalWorkspaceAdmissionTarget({
			deviceId: context.deviceId,
			path: context.cwd,
			scopeProjectId: context.contextProjectId ?? scopeProjectId,
			repositoryKey: context.git?.repositoryKey,
		});
		row.workspaceContext = { ...context, cwd: contextTarget.canonicalCwd ?? context.cwd };
		targets.push(contextTarget);
	}
	return targets;
}
/** Insert a prepared narrator using the caller's synchronous SQLite transaction. */
export function createPreparedNarratorInTransaction(
	executor: NarratorInsertExecutor,
	prepared: PreparedNarratorCreation,
): NarratorRecord {
	const admission = preparedWorkspaceAdmissions.get(prepared);
	if (!admission || admission.fields !== creationWorkspaceFields(prepared.row))
		throw new ResourceProtectionError("narrator claim insertion", {
			status: "unavailable",
			complete: false,
			claims: [],
		});
	// Synchronous assertion and insert share this transaction with no await gap.
	assertCreationProject(executor, creationProjectObservations.get(prepared.row));
	assertHandleFree(executor, prepared.handleFold);
	for (const target of admission.target) assertWorkspaceAdmission(target);
	const row = executor.insert(narrators).values(prepared.row).returning().get();
	const blobs = insertNarratorContextBlobsSync(executor, row.id, prepared.blobs);
	ensureCommunicationNodeTx(executor, row.id, null);
	return narratorRecordFromRow(row, blobs);
}

/** Publish non-transactional narrator creation side effects after commit. */
export function publishNarratorCreated(
	narrator: Pick<NarratorRecord, "id" | "type" | "handle">,
): void {
	publishCommunicationChanged([narrator.id]);
	backgroundOccupancyStore.refreshNarrator(narrator.id);
	logger.info("Narrator created", {
		id: narrator.id,
		type: narrator.type,
		handle: narrator.handle,
	});
}

/** A narrator as {@link narratorService.getById} returns it, every column read. */
type NarratorRow = NarratorRecord;

/** A `columns:` selection over `narrators` for {@link narratorService.getColumns}. */
export type NarratorColumnSelection = { readonly [K in keyof NarratorRow]?: true };

/** What {@link narratorService.getColumns} returns: the selected columns and `id`. */
export type NarratorColumns<C extends NarratorColumnSelection> = Pick<
	NarratorRow,
	Extract<keyof C, keyof NarratorRow> | "id"
>;

export const narratorService = {
	// ── Core CRUD ──────────────────────────────────────────────────────────────

	/**
	 * `options.inTransaction` writes rows that must exist exactly when the narrator does (a
	 * team's `project_teams` row) in the narrator's own insert transaction; a throw there
	 * rolls the narrator back too.
	 */
	async create(
		input: CreateNarratorInput,
		options?: NarratorSurfaceReadBudget & {
			/** Internal durable dispatch identity; never supplied by public create input. */
			reservedId?: string;
			expectedProject?: CreationProjectObservation;
			inTransaction?: (tx: NarratorCreationTransaction, narrator: NarratorRecord) => void;
		},
	) {
		const prepared = await prepareNarratorCreation(input, options);
		if (options?.reservedId) {
			if (!/^[A-Za-z0-9_-]{21}$/u.test(options.reservedId)) {
				throw new ValidationError("Invalid reserved narrator ID");
			}
			prepared.row.id = options.reservedId;
		}
		const insertNarrator = async () => {
			const target = await narratorCreationWorkspaceTarget(prepared.row, options);
			preparedWorkspaceAdmissions.set(prepared, {
				target,
				fields: creationWorkspaceFields(prepared.row),
			});
			return withWorkspaceAdmission(target, async () =>
				db.transaction((tx) => {
					assertCreationProject(tx, options?.expectedProject);
					const narrator = createPreparedNarratorInTransaction(tx, prepared);
					options?.inTransaction?.(tx, narrator);
					return narrator;
				}),
			);
		};

		// Reserve the handle under a global lock so concurrent creates can't both
		// pass the uniqueness check before either inserts.
		const narrator = prepared.handleFold
			? await narratorHandleLock.acquire("handle", async () => {
					await this.assertHandleAvailable(prepared.handle as string, undefined, options);
					return insertNarrator();
				})
			: await insertNarrator();

		publishNarratorCreated(narrator);
		await syncNarratorProjectLinksSafely(narrator.id);
		return narrator;
	},

	/**
	 * Creates a subagent from its parent's current state. Permission mode, ceiling, workspace and
	 * ownership are read before the insert and compared inside it. When one of them changed in
	 * between, nothing was written, so the whole preparation runs again: the child gets what the
	 * parent has now, never the values of the lost attempt, and a parent that may no longer
	 * create it (stopped call, tightened ceiling) refuses with its own error.
	 */
	async createSubagent(input: CreateSubagentInput) {
		return withNarratorWorkAdmission(input.parentNarratorId, async () => {
			return retryReadConflict(
				"narrator.createSubagent",
				{
					parentNarratorId: input.parentNarratorId,
					originToolCallId: input.originToolCallId ?? null,
				},
				() => this.createSubagentOnce(input),
			);
		});
	},

	/** One attempt of `createSubagent`, inside its work admission. */
	async createSubagentOnce(input: CreateSubagentInput) {
		if (input.subagentOriginKind === "standalone" && input.originToolCallId != null) {
			throw new ValidationError("Standalone subagents cannot have an Agent tool-call origin");
		}
		const parent = await this.getById(input.parentNarratorId);

		// Creation backstop for nesting: the level comes from the parent chain as well as
		// from the parent's stamped ceiling, so neither a lost stamp nor a loosened layer
		// lets a subagent at the deepest level create a third one.
		const { delegationDepthOf, DELEGATION_DEPTH_LIMIT_MESSAGE } =
			await import("./delegation-depth");
		const { resolveNarratorRuntimePolicy } = await import("./trait-layer-service");
		const parentPolicy = await resolveNarratorRuntimePolicy(parent.id);
		const parentDepth = Math.max(await delegationDepthOf(parent.id), parentPolicy.delegationDepth);
		if (parentDepth >= MAX_DELEGATION_DEPTH) {
			throw new ValidationError(DELEGATION_DEPTH_LIMIT_MESSAGE);
		}
		if (!parentPolicy.capabilities.spawnAgent) {
			throw new ValidationError(
				"This narrator's capability ceiling does not allow spawning agents",
			);
		}
		let assertOrigin: ((tx: NarratorCreationTransaction) => void) | undefined;
		if (input.originToolCallId != null) {
			const origin = await readQueryFirst(
				db.query.narratorToolCalls.findMany({
					limit: 1,
					where: eq(narratorToolCalls.id, input.originToolCallId),
					columns: {
						narratorId: true,
						toolUseId: true,
						toolName: true,
						status: true,
						executionAttempt: true,
						executionStartedAt: true,
					},
				}),
				narratorSurfaceReadOptions({}),
			);
			if (
				!origin ||
				origin.narratorId !== input.parentNarratorId ||
				origin.toolName !== "Agent" ||
				origin.status !== "running" ||
				!origin.executionStartedAt
			) {
				throw new ValidationError("Subagent origin must be its parent's executing Agent row");
			}
			assertOrigin = (tx) => {
				const current = tx.query.narratorToolCalls
					.findFirst({
						where: eq(narratorToolCalls.id, input.originToolCallId as string),
						columns: {
							narratorId: true,
							toolUseId: true,
							toolName: true,
							status: true,
							executionAttempt: true,
							executionStartedAt: true,
						},
					})
					.sync();
				assertNarratorSurfaceObservation(origin, current, [
					"narratorId",
					"toolUseId",
					"toolName",
					"status",
					"executionAttempt",
					"executionStartedAt",
				]);
			};
			await narratorPersistence.validateToolCallBinding(input.parentNarratorId, origin.toolUseId, {
				toolCallId: input.originToolCallId,
				attempt: origin.executionAttempt,
			});
		}

		const now = new Date().toISOString();
		const id = generateId();

		let basePermMode = input.permissionMode ?? parent.permissionMode ?? "default";
		if (parseTraits(parent.traits).includes("plan")) {
			const parentRelaxed = resolveInitialRelaxedPlan({
				permissionMode: parent.permissionMode,
				explicit: parent.relaxedPlan ?? undefined,
				defaultRelaxedPlan: settings.agent.defaultRelaxedPlan,
			});
			basePermMode = parentRelaxed ? (parent.permissionMode ?? "default") : "readOnly";
		}
		const resolvedPermMode = basePermMode as
			"default" | "acceptEdits" | "bypassPermissions" | "readOnly" | "dontAsk";
		const resolvedRelaxedPlan = resolveInitialRelaxedPlan({
			permissionMode: resolvedPermMode,
			explicit: parent.relaxedPlan ?? undefined,
			defaultRelaxedPlan: settings.agent.defaultRelaxedPlan,
		});

		// Store the pool-authorized reference, never the provider chosen during preflight.
		const storedModel = formatModelSelection(
			requireModelSelection(input.model?.trim() || FOLLOW_PARENT_MODEL),
		);
		// A following child stores no tier of its own: it reads the parent's override
		// live at run time (subagentRunReasoningEffort), so a later parent change
		// reaches it. Copying it here would freeze a snapshot that then outranks the
		// parent forever. Pinned children keep the creation-time copy.
		// Never固化 the resolved default here.
		const resolvedReasoningEffort =
			input.reasoningEffort ??
			(storedModel === FOLLOW_PARENT_MODEL ? null : (parent.reasoningEffort ?? null));

		// The template is compiled into an ordinary ceiling trait; the parent's own
		// restrictions are not copied but followed live through the registered
		// policy source, so a later tightening of the parent reaches the child.
		const preset =
			input.runtimePolicy ??
			(await compileDelegationCeiling(input.subagentType, {
				outlineSession: parent.taskBackend === "outline",
			}));
		const runtimePolicy = nestedCeiling(
			withDelegationDepth(
				editDelegationPolicy(preset, { capabilities: input.capabilities }),
				parentDepth + 1,
			),
			parentDepth > 0 ? parentPolicy : null,
		);
		const parentLineage = codexLineageFromTraits(parent.traits);
		const rootTurnId = input.rootTurnId ?? input.parentTurnId ?? parentLineage?.rootTurnId;
		const rootSessionId =
			parentLineage?.sessionId ??
			promptCacheKeyFromTraits(parent.traits) ??
			parent.apiConversationId ??
			undefined;
		const lineage = {
			kind: "subagent" as const,
			// Codex-only root session/cache lineage. The generic prompt-cache-key trait
			// belongs to full-prefix side forks and must not leak into other providers.
			...(rootSessionId ? { sessionId: rootSessionId } : {}),
			...(parent.apiConversationId ? { parentThreadId: parent.apiConversationId } : {}),
			...(input.parentTurnId ? { parentTurnId: input.parentTurnId } : {}),
			...(rootTurnId ? { rootTurnId } : {}),
			agentName: `${parentLineage?.agentName ?? "/root"}/${id}`,
		};
		const subTraits = withCodexLineageTrait(
			withRuntimePolicyTrait(["standalone"], runtimePolicy),
			lineage,
		);
		const preloadTools = subagentPreloadTools(runtimePolicy, parentPolicy);
		// The delegator is the policy/model source and the controller; the model pool
		// the child follows the source within is fixed now, from the template.
		const runtimeRegistration = {
			...delegationRegistration(input.parentNarratorId, input.subagentType),
			...(input.historyToolUseId && { historyPlacement: { toolUseId: input.historyToolUseId } }),
		};

		const creationWorkspace: CreationWorkspace = {
			contextProjectId: parent.contextProjectId,
			cwd: input.cwd,
			defaultDeviceId: input.defaultDeviceId ?? parent.defaultDeviceId ?? null,
			...(input.workspaceDirectories && { workspaceDirectories: input.workspaceDirectories }),
		};
		const creationTarget = await narratorCreationWorkspaceTarget(creationWorkspace);
		return withWorkspaceAdmission(creationTarget, async () => {
			// Legacy initialization is a write: resource admission must accept creation first.
			const replyContext = await ensureReplyContext(parent.id);
			// IMMEDIATE + retry: this section reads (parent, origin, project) before it inserts.
			// Deferred, the insert has to upgrade a read snapshot, which SQLite refuses at once
			// ("database is locked") when a worker connection committed in between — parallel
			// Agent calls made that routine. The id is fixed above, so a retry is the same row.
			const [narrator] = await withDbRetry(
				async () =>
					db.transaction(
						(tx) => {
							assertCreationProject(tx, creationProjectObservations.get(creationWorkspace));
							assertNarratorSurfaceObservation(
								parent,
								decodeNarratorBlobJson(
									tx.query.narrators
										.findFirst({
											...narratorRecordQueryOptions(),
											where: eq(narrators.id, parent.id),
										})
										.sync(),
								),
								[
									"runtimeRegistrationJson",
									"policySourceNarratorId",
									"cwd",
									"workspaceContext",
									"workspaceRevision",
									"id",
									"permissionMode",
									"traits",
									"relaxedPlan",
									"reasoningEffort",
									"taskBackend",
									"contextProjectId",
									"defaultDeviceId",
									"planReflectionAutoApproveOverride",
									"dangerReflectionOverride",
									"questionReflectionOverride",
									"compactUsePrimaryModelOverride",
									"codeModeOverride",
									"autoContinuationOverride",
									"behaviorFenceIntervalOverride",
									"behaviorFenceAttachOverride",
									"aclRootNarratorId",
									"ownerUserId",
								],
							);
							assertOrigin?.(tx);
							const created = tx
								.insert(narrators)
								.values({
									id,
									type: "subagent",
									replyContext,
									subagentType: input.subagentType,
									variant: subagentVariant(input.subagentType),
									traits: subTraits,
									enabledTools: preloadTools.length > 0 ? preloadTools : undefined,
									title: input.title ?? null,
									titleSlug: storedTitleSlug(input.title),
									model: storedModel,
									permissionMode: resolvedPermMode,
									reasoningEffort: resolvedReasoningEffort,
									fastModeOverride: "inherit",
									fastMode: legacyFastModeMirror("inherit"),
									relaxedPlan: resolvedRelaxedPlan,
									planReflectionAutoApproveOverride:
										input.planReflectionAutoApproveOverride ??
										parent.planReflectionAutoApproveOverride ??
										"inherit",
									dangerReflectionOverride: parent.dangerReflectionOverride ?? "inherit",
									questionReflectionOverride:
										input.questionReflectionOverride ??
										parent.questionReflectionOverride ??
										"inherit",
									compactUsePrimaryModelOverride:
										input.compactUsePrimaryModelOverride ??
										parent.compactUsePrimaryModelOverride ??
										"inherit",
									codeModeOverride: input.codeModeOverride ?? parent.codeModeOverride ?? "inherit",
									autoContinuationOverride: parent.autoContinuationOverride ?? "inherit",
									behaviorFenceIntervalOverride: parent.behaviorFenceIntervalOverride ?? null,
									behaviorFenceAttachOverride: parent.behaviorFenceAttachOverride ?? "inherit",
									// Its session's (D31): the task source reads the root's anyway; the copy keeps
									// the row from claiming a backend its session does not have.
									taskBackend: parent.taskBackend,
									parentNarratorId: input.parentNarratorId,
									originToolCallId: input.originToolCallId ?? null,
									subagentOriginKind:
										input.originToolCallId != null ? "tool" : (input.subagentOriginKind ?? null),
									cwd: creationWorkspace.cwd,
									contextProjectId: creationWorkspace.contextProjectId,
									defaultDeviceId: creationWorkspace.defaultDeviceId,
									...(creationWorkspace.workspaceDirectories && {
										workspaceDirectories: creationWorkspace.workspaceDirectories,
									}),
									// A subagent is part of its parent's work, so its access is DELEGATED to the
									// root rather than copied: `acl_root_narrator_id` is the only thing consulted
									// when deciding who may read or drive it. That is what makes a later sharing
									// change on the main session reach its subagents — there is nothing to
									// propagate, because there is no copy. Copying used to be the approach, and
									// sharing a parent afterwards silently left its subagents unreachable.
									//
									// Nested subagents point at the same root, so the chain is never walked on a
									// decision path.
									aclRootNarratorId: parent.aclRootNarratorId ?? input.parentNarratorId,
									runtimeRegistrationJson: runtimeRegistration,
									policySourceNarratorId: input.parentNarratorId,
									// Kept because "whose work is this" is still read for listings, attribution
									// and user deletion — it just no longer decides access.
									ownerUserId: parent.ownerUserId,
									// Frozen at their strictest values ON PURPOSE, not copied from the parent.
									// Delegation means these are never consulted, and a copy that cannot follow
									// the root is a trap: any future code path that reads them instead of the
									// judged row would get a stale snapshot that may be WIDER than the root.
									// Pinning them here makes such a mistake fail closed instead of leaking.
									visibility: "private",
									writeAudience: "owner",
									inheritMode: "fresh",
									status: "working",
									createdAt: now,
									updatedAt: now,
								})
								.returning()
								.all();
							const blobs = insertNarratorContextBlobsSync(tx, id, {
								systemPrompt: input.systemPrompt ?? null,
							});
							ensureCommunicationNodeTx(tx, id, input.parentNarratorId);
							return created.map((row) => narratorRecordFromRow(row, blobs));
						},
						{ behavior: "immediate" },
					),
				{ label: "narrator.createSubagent" },
			);

			publishCommunicationChanged([id, input.parentNarratorId]);
			backgroundOccupancyStore.refreshNarrator(id);
			// A nested helper's permission and reflection frames also reach its root's page.
			rememberNestedSubagentRoot(narrator);
			logger.info("Subagent created", {
				id,
				parentNarratorId: input.parentNarratorId,
				subagentType: input.subagentType,
			});
			return narrator;
		});
	},

	/** Status defines broadcast membership; recent idle members are suggestions only. */
	async listSubagentsForBroadcast(parentNarratorId: string, senderId: string, now = Date.now()) {
		const columns = {
			id: narrators.id,
			title: narrators.title,
			traits: narrators.traits,
			variant: narrators.variant,
			status: narrators.status,
		};
		const scope = and(teamMembersWhere(parentNarratorId), notInArray(narrators.id, [senderId]));
		// Match the existing last-activity convention, not incidental title/settings edits.
		const lastActivity = sql<string>`COALESCE(${narrators.lastMessageAt}, ${narrators.updatedAt}, ${narrators.createdAt})`;
		const targets = await readQuery(
			db
				.select(columns)
				.from(narrators)
				.where(and(scope, inArray(narrators.status, ["working", "waiting"])))
				.limit(TEAM_BROADCAST_MAX_TARGETS + 1),
			narratorSurfaceReadOptions({}),
		);
		const idle = await readQuery(
			db
				.select({ ...columns, lastActivityAt: lastActivity })
				.from(narrators)
				.where(
					and(
						scope,
						eq(narrators.status, "idle"),
						sql`${lastActivity} >= ${new Date(now - 60 * 60 * 1000).toISOString()}`,
						sql`${lastActivity} <= ${new Date(now).toISOString()}`,
					),
				)
				.orderBy(desc(lastActivity), desc(narrators.id))
				.limit(TEAM_BROADCAST_RECENT_IDLE_LIMIT + 1),
			narratorSurfaceReadOptions({}),
		);
		return {
			targets,
			recentIdle: idle.slice(0, TEAM_BROADCAST_RECENT_IDLE_LIMIT),
			recentIdleTruncated: idle.length > TEAM_BROADCAST_RECENT_IDLE_LIMIT,
		};
	},

	/**
	 * Addressable team members' selector handles, for explicit Send/Await/Watch
	 * selector resolution and the TeamStatus bash scope. Archived members are
	 * omitted: they are finished and no longer part of the team the caller can
	 * address, so a selector must not land on them. Idle, working and waiting
	 * members stay. Each row is only `id`/`title`/`traits`, which is all
	 * `subagentMatchesSelector` and `agentLabelFromNarrator` look at. Callers re-read
	 * the one matched target with `getById`. Reading full rows here pulled every
	 * member's `systemPrompt`/`contextSummary` and blew the query result budget on
	 * large teams.
	 *
	 * Pages are keyset-bounded on `(createdAt, id)` so no single query materializes
	 * the whole team at once.
	 *
	 * Display uses listSubagentsForTeamView; broadcast uses listSubagentsForBroadcast.
	 */
	async listTeamMembers(
		rootId: string,
		options: NarratorSurfaceReadBudget = {},
	): Promise<TeamMemberSelectorRow[]> {
		const readBudget = narratorSurfaceReadOptions(options);
		const members: TeamMemberSelectorRow[] = [];
		let cursor: { createdAt: string; id: string } | null = null;
		for (;;) {
			const page: TeamMemberSelectorRow[] = await readQuery(
				db
					.select({
						id: narrators.id,
						title: narrators.title,
						traits: narrators.traits,
						createdAt: narrators.createdAt,
					})
					.from(narrators)
					.where(
						and(
							addressableTeamMembersWhere(rootId),
							cursor
								? or(
										sql`${narrators.createdAt} > ${cursor.createdAt}`,
										and(
											eq(narrators.createdAt, cursor.createdAt),
											sql`${narrators.id} > ${cursor.id}`,
										),
									)
								: undefined,
						),
					)
					.orderBy(narrators.createdAt, narrators.id)
					.limit(TEAM_MEMBERS_PAGE_SIZE),
				narratorSurfaceReadOptions(readBudget),
			);
			members.push(...page);
			if (page.length < TEAM_MEMBERS_PAGE_SIZE) return members;
			const last = page[page.length - 1];
			cursor = { createdAt: last.createdAt, id: last.id };
		}
	},

	/**
	 * Bounded team listing for display, ordered by usefulness rather than by age.
	 *
	 * A narrator that keeps working keeps spawning subagents, and unlike background
	 * task rows these are never reaped — so the full list grows for the lifetime of
	 * the session. `TeamStatus` printed all of it into the model's context.
	 *
	 * Ordering is `active first, then most recent`: `working`/`waiting` members are
	 * what a coordination question is actually about, and among the rest the newest
	 * are the ones the caller just launched. Plain `createdAt` ordering buries a
	 * still-running agent under dozens of finished ones as soon as the team is
	 * larger than the limit. The same ordering applies to a search, so `omitted`
	 * stays a correct remainder for the rows actually shown.
	 *
	 * `query` matches title / alias traits / id prefix — the same handles the
	 * listing prints, so a member found by name can be addressed by that name.
	 *
	 * Only the display columns are selected: the full row carries `systemPrompt` and
	 * `contextSummary`, which can be large and which no listing renders.
	 *
	 * `omitted` is capped: an exact remainder would be an unbounded `COUNT(*)` on
	 * the very table this method exists to stop scanning.
	 */
	async listSubagentsForTeamView(input: {
		parentNarratorId: string;
		limit: number;
		query?: string;
	}): Promise<{
		subagents: TeamViewSubagent[];
		omitted: number;
		omittedCapped: boolean;
	}> {
		const limit = Math.max(1, Math.trunc(input.limit));
		const needle = escapeLikeNeedle(input.query);
		const conditions = [teamMembersWhere(input.parentNarratorId)];
		if (needle) {
			const like = `%${needle}%`;
			const match = or(
				sql`${narrators.title} LIKE ${like} ESCAPE '\\'`,
				// Aliases live in the traits JSON array as `subagent-alias:<slug>`; a
				// LIKE over the raw JSON text is enough for a display filter and needs
				// no json1 table function.
				sql`${narrators.traits} LIKE ${like} ESCAPE '\\'`,
				sql`${narrators.id} LIKE ${`${needle}%`} ESCAPE '\\'`,
			);
			if (match) conditions.push(match);
		}
		const where = and(...conditions);
		// Active members first. A CASE rather than a status filter so both groups come
		// back in one query and one ordering — and NOT a bare `sql\`1\``, which SQLite
		// reads as the ordinal of the first selected column.
		const activeFirst = sql`CASE WHEN ${narrators.status} IN ('working','waiting') THEN 0 ELSE 1 END`;

		const rows = await readQuery(
			db
				.select({
					id: narrators.id,
					title: narrators.title,
					traits: narrators.traits,
					variant: narrators.variant,
					status: narrators.status,
					createdAt: narrators.createdAt,
				})
				.from(narrators)
				.where(where)
				.orderBy(activeFirst, desc(narrators.createdAt), desc(narrators.id))
				.limit(limit),
			narratorSurfaceReadOptions({}),
		);

		const remainder = await readQuery(
			db
				.select({ id: narrators.id })
				.from(narrators)
				.where(where)
				.orderBy(activeFirst, desc(narrators.createdAt), desc(narrators.id))
				.limit(TEAM_VIEW_OMITTED_COUNT_CAP + 1)
				.offset(rows.length),
			narratorSurfaceReadOptions({}),
		);

		return {
			subagents: rows,
			omitted: Math.min(remainder.length, TEAM_VIEW_OMITTED_COUNT_CAP),
			omittedCapped: remainder.length > TEAM_VIEW_OMITTED_COUNT_CAP,
		};
	},

	/**
	 * The helpers of each listed team member, for the one nested level of a team tree
	 * (TeamStatus, nested cards). At most `perParent` per member, active ones first, with
	 * each member's total so a listing can say what it left out. One query over the
	 * `parent_narrator_id` index; only short columns are read.
	 */
	async listNestedSubagentsForTeamView(
		parentIds: readonly string[],
		perParent: number,
	): Promise<Map<string, { subagents: TeamViewSubagent[]; total: number }>> {
		const { listNestedSubagents } = await import("./subagent-nested");
		return listNestedSubagents(parentIds, perParent);
	},

	/**
	 * Persist a subagent's `role: "user"` turn.
	 *
	 * ## What is left here, and why it is not drift
	 *
	 * The WRITE itself is now `persistUserMessage` with a `parentToolUseId` placement —
	 * there is one insert path for user rows again. Three things remain this method's
	 * own, and each is a decision the generic entry point must NOT make:
	 *
	 * 1. **Explicit delivery attribution.** The in-pass drain, pass-restart drain and
	 *    `resumeSubagent` carry an envelope only for agent-authored messages. It owns
	 *    the exact reserved message ID and reader-facing body. No text/hash registry is
	 *    consulted: a cleared, reordered or failed delivery cannot label human input.
	 * 2. **Withholding the creator for AI-authored text.** `createdBy` stays audit data,
	 *    but the creator ROW is what a bubble header renders as the author, so a machine's
	 *    words must not be signed with a real person's avatar. The generic path keeps
	 *    returning the creator whenever `createdBy` is set, because primary-narrator
	 *    producers (a scheduled task run) legitimately pair an account with a non-human
	 *    origin and their UI depends on it.
	 * 3. **Attachment blocks + the empty-text placeholder.** Image/text-file blocks and
	 *    the `[user sent image(s)]` fallback are a subagent-page input concern; the
	 *    primary path builds its blocks in `feedMessage`.
	 *
	 * An explicit `origin` still wins, so a caller that knows better is never overridden.
	 */
	async persistSubagentUserMessage(
		narratorId: string,
		text: string,
		parentToolUseId: string,
		options?: {
			images?: ImageRef[];
			media?: MediaRef[];
			textFiles?: TextFileRef[];
			fileReferences?: import("@shared/file-reference").FileReferenceSnapshot[];
			composerDocument?: import("@shared/composer-document").ComposerDocument;
			commandText?: string | null;
			createdBy?: string | null;
			origin?: MessageOriginOptions;
			/** Commit the initial assignment with its one real recipient message. */
			messageTask?: { senderId: string; text: string };
			/** Agent dispatches have an author but are not Send deliveries/receipts. */
			sender?: AgentMessageSender;
			delivery?: import("./agent-message-delivery").AgentMessageDelivery;
			mailboxClaim?: import("./agent-runtime/mailbox-types").MailboxClaim;
		},
	) {
		const delivery = options?.delivery;
		if (delivery && delivery.recipientNarratorId !== narratorId) {
			throw new ValidationError("Agent delivery recipient does not match message recipient");
		}
		const author = delivery?.sender ?? options?.sender;
		const origin = options?.origin ?? (author ? buildAgentMessageOrigin(author) : undefined);
		const contentJson: Array<
			| { type: "text"; text: string }
			| PersistedUserImageBlock
			| MediaContentBlock
			| SystemInjectionBlock
			| { type: "text_file"; filename: string; size: number; filePath: string }
			| import("@shared/file-reference").FileReferenceSnapshot
		> = [];
		for (const image of options?.images ?? []) {
			contentJson.push(imageRefToContentBlock(image));
		}
		for (const media of options?.media ?? [])
			contentJson.push(mediaRefToContentBlock(media, narratorId));
		for (const file of options?.textFiles ?? []) {
			contentJson.push({
				type: "text_file",
				filename: file.filename,
				size: file.size,
				filePath: file.filePath,
			});
		}
		contentJson.push(...(options?.fileReferences ?? []));
		contentJson.push({ type: "text", text });
		if (delivery) {
			contentJson.push(
				buildSystemInjectionBlock("subagent_message", agentMessageDeliveryBody(delivery)),
			);
		} else if (author) {
			contentJson.push(
				buildSystemInjectionBlock("subagent_message", {
					kind: "messages",
					items: [{ fromId: author.id, fromTitle: author.title, fromLabel: author.label, text }],
				}),
			);
		}
		const effectiveText =
			(!text.trim() && (options?.media?.length ?? 0) > 0
				? "[user sent attachment(s)]"
				: !text.trim() && (options?.images?.length ?? 0) > 0
					? "[user sent image(s)]"
					: text) + buildAttachedFilesHint(options?.textFiles ?? []);
		const msg = await narratorPersistence.persistUserMessage(
			narratorId,
			effectiveText,
			contentJson,
			options?.commandText ?? null,
			options?.createdBy ?? null,
			origin,
			{
				parentToolUseId,
				messageId: delivery?.recipientMessageId,
				messageTask: options?.messageTask,
				mailboxClaim: options?.mailboxClaim ?? delivery?.mailboxClaim,
				composerDocument: options?.composerDocument,
			},
		);
		if (options?.messageTask) {
			const { notifyAgentInboxChanged } = await import("./agent-runtime/inbox");
			notifyAgentInboxChanged(narratorId);
			notifyAgentInboxChanged(options.messageTask.senderId);
		}
		// See (2) above: withheld here rather than in the shared entry point, so the
		// row's `created_by` survives as audit data while the rendered author does not
		// claim a human wrote it.
		const authoredByHuman = (origin?.origin ?? "user") === "user";
		return authoredByHuman ? msg : { ...msg, creator: null };
	},

	/**
	 * Load a narrator, optionally enforcing that a user may reach it.
	 *
	 * `acl` is optional on purpose. Internal callers — the agent loop, background
	 * jobs, event handlers, cascade deletes — act on behalf of the system and have
	 * no requesting user, so demanding one would either be a lie or force every
	 * such path to invent an identity. Anything serving an HTTP/WS request passes
	 * `acl` (routes normally go through `requireNarratorAccess`, which does it for
	 * them).
	 *
	 * A denied access reports NotFoundError, identical to a missing row, so no
	 * caller can distinguish "exists but not yours" from "does not exist".
	 */
	async getById(
		id: string,
		acl?: { userId: string; isAdmin: boolean; need?: NarratorAccessNeed },
		readBudget: NarratorSurfaceReadBudget = {},
	) {
		const options = narratorSurfaceReadOptions(readBudget);
		const narrator = await readQueryFirst(
			// A tombstoned (deleted) session reads as missing everywhere; see narrator-purge.ts.
			db.query.narrators.findMany({
				...narratorRecordQueryOptions(),
				limit: 1,
				where: and(eq(narrators.id, id), isNull(narrators.deletedAt)),
			}),
			options,
		);
		if (!narrator) throw new NotFoundError("Narrator", id);
		decodeNarratorBlobJson(narrator);
		if (acl) {
			await assertNarratorAccess(
				narrator,
				{ userId: acl.userId, isAdmin: acl.isAdmin },
				acl.need ?? "read",
				narratorSurfaceReadOptions(options),
			);
		}
		return narrator;
	},

	/**
	 * {@link getById} for internal callers that need a few columns, not the wide row: only
	 * `columns` (and `id`) cross from the read worker and get decoded, so a hot path that
	 * needs no prompt, summary or usage snapshot does not copy and parse them. Always a
	 * fresh read: a configuration change is seen by the next call. Same NotFoundError.
	 */
	async getColumns<const C extends NarratorColumnSelection>(
		id: string,
		columns: C,
		readBudget: NarratorSurfaceReadBudget = {},
	): Promise<NarratorColumns<C>> {
		const selection: Record<string, true> = { id: true };
		// Blob fields and message counters live on side tables; they are read as extras.
		const sideFields: string[] = [];
		for (const [key, wanted] of Object.entries(columns as NarratorColumnSelection)) {
			if (!wanted) continue;
			if (
				(NARRATOR_CONTEXT_BLOB_FIELDS as readonly string[]).includes(key) ||
				(NARRATOR_COUNTER_FIELDS as readonly string[]).includes(key)
			)
				sideFields.push(key);
			else selection[key] = true;
		}
		const narrator = await readQueryFirst(
			db.query.narrators.findMany({
				limit: 1,
				columns: selection,
				...(sideFields.length > 0 && {
					extras: (n) => narratorExtrasFor(n, sideFields),
				}),
				where: and(eq(narrators.id, id), isNull(narrators.deletedAt)),
			}),
			narratorSurfaceReadOptions(readBudget),
		);
		if (!narrator) throw new NotFoundError("Narrator", id);
		return decodeNarratorBlobJson(narrator) as unknown as NarratorColumns<C>;
	},

	// ── Named narrators (handle-based @mention targets) ─────────────────────────

	/**
	 * Look up a named narrator by its handle (case-insensitive). Matches against
	 * the folded form so "@MyBot"/"@mybot"/"@MYBOT" all resolve to the same
	 * narrator. Returns null if no narrator owns the handle. Does not throw.
	 */
	async getByHandle(handle: string, readBudget: NarratorSurfaceReadBudget = {}) {
		const folded = foldHandle(handle.trim());
		if (!folded) return null;
		const narrator = await readQueryFirst(
			db.query.narrators.findMany({
				...narratorRecordQueryOptions(),
				limit: 1,
				where: and(eq(narrators.handleFold, folded), isNull(narrators.deletedAt)),
			}),
			narratorSurfaceReadOptions(readBudget),
		);
		return decodeNarratorBlobJson(narrator) ?? null;
	},

	/**
	 * Throw a ValidationError if the handle is already taken by another narrator
	 * (case-insensitive). `excludeNarratorId` lets a narrator keep its own handle
	 * when re-validating.
	 */
	async assertHandleAvailable(
		handle: string,
		excludeNarratorId?: string,
		readBudget: NarratorSurfaceReadBudget = {},
	) {
		const existing = await this.getByHandle(handle, readBudget);
		if (existing && existing.id !== excludeNarratorId) {
			throw new ValidationError(`Handle "@${handle}" is already taken`);
		}
	},

	/** List all named narrators (traits include "named"), most recent first. */
	async listNamed(readBudget: NarratorSurfaceReadBudget = {}) {
		const rows = await readQuery(
			db.query.narrators.findMany({
				columns: { ...WITHOUT_LEGACY_BLOB_COLUMNS, runtimeRegistrationJson: false },
				extras: (n) => narratorContextBlobExtras(n),
				limit: 1001,
				// Valid handles are non-empty. The range predicate uses idx_narrators_handle;
				// IS NOT NULL made SQLite scan every narrator before sorting this small result.
				where: and(
					eq(narrators.type, "primary"),
					gt(narrators.handle, ""),
					isNull(narrators.deletedAt),
				),
				orderBy: (n, { desc }) => [desc(n.lastMessageAt), desc(n.createdAt)],
			}),
			narratorSurfaceReadOptions(readBudget),
		);
		if (rows.length > 1000) throw new ValidationError("Named narrator listing exceeds limit");
		// Defensive: only return those actually flagged as named.
		return rows
			.filter((n) => parseTraits(n.traits).includes("named"))
			.map((n) => decodeNarratorBlobJson(n));
	},

	/**
	 * Assign, change, or clear a narrator's handle. Passing null clears it and
	 * removes the "named" trait. Uniqueness is enforced under a global lock.
	 */
	async setHandle(
		narratorId: string,
		handle: string | null,
		options: NarratorSurfaceReadBudget = {},
	) {
		return narratorHandleLock.acquire("handle", async () => {
			const readBudget = narratorSurfaceReadOptions(options);
			const narrator = await this.getById(narratorId, undefined, readBudget);
			if (isSubagentVariant(narrator.variant)) {
				throw new ValidationError("Subagents cannot be named");
			}
			// Preserve the user's original case in `handle`; match/uniqueness use the fold.
			const displayHandle = handle === null ? null : handle.trim();
			const foldedHandle = displayHandle ? foldHandle(displayHandle) : null;
			if (displayHandle) {
				await this.assertHandleAvailable(displayHandle, narratorId, readBudget);
			}
			const currentTraits = parseTraits(narrator.traits);
			const nextTraits = currentTraits.filter((t) => t !== "named");
			if (displayHandle) {
				nextTraits.push("named");
			}
			const [updated] = db.transaction((tx) => {
				const current = decodeNarratorBlobJson(
					tx.query.narrators
						.findFirst({ ...narratorRecordQueryOptions(), where: eq(narrators.id, narratorId) })
						.sync(),
				);
				assertNarratorSurfaceObservation(narrator, current, [
					"traits",
					"variant",
					"handle",
					"handleFold",
				]);
				assertHandleFree(tx, foldedHandle, narratorId);
				const rows = tx
					.update(narrators)
					.set({
						handle: displayHandle,
						handleFold: foldedHandle,
						traits: nextTraits,
						updatedAt: new Date().toISOString(),
					})
					.where(eq(narrators.id, narratorId))
					.returning()
					.all();
				const blobs = readNarratorContextBlobsSync(tx, [narratorId]);
				const counters = readNarratorCountersSync(tx, [narratorId]);
				return rows.map((row) =>
					narratorRecordFromRow(row, blobs.get(row.id), counters.get(row.id)),
				);
			});
			logger.info("Narrator handle updated", { narratorId, handle: displayHandle });
			return updated;
		});
	},

	/**
	 * Delete a session. One short transaction tombstones it (`deleted_at`): from then on it is
	 * in no list, search or read, cannot be opened, forked or written to, and what ran for it
	 * (terminals, background tasks, buffered input, gateway routes, team, communication links)
	 * is stopped; primary forks are detached and subagents are deleted with it. Its history is
	 * removed afterwards, in short paced transactions, by `narrator-purge.ts`.
	 */
	async remove(narratorId: string) {
		// A team coordinator with live work must not lose the only record of its worktrees;
		// refuse before anything below starts deleting (re-checked in the transaction).
		assertTeamRemovable(narratorId);
		// What names it once the row is gone (the `narrator:deleted` event below).
		const current = await readQueryFirst(
			db.query.narrators.findMany({
				limit: 1,
				where: eq(narrators.id, narratorId),
				columns: { title: true, deletedAt: true },
			}),
			{ ...narratorSurfaceReadOptions({}), maxRows: 1 },
		);
		if (!current) return;
		// Deleted already: its purge is pending or running.
		if (current.deletedAt) {
			scheduleNarratorPurge();
			return;
		}
		const title = current.title ?? null;
		// A primary fork is an independent history owner, not a disposable subagent. Its history
		// stays: the purge moves every message it still reads to it. A long-lived session can
		// have more children than one read should carry, so they are walked by id: subagents
		// are removed as they are met, forks are only remembered for the detach below.
		const survivingForkIds: string[] = [];
		let afterChildId: string | undefined;
		for (;;) {
			const page = await readQuery(
				db.query.narrators.findMany({
					where: and(
						eq(narrators.parentNarratorId, narratorId),
						isNull(narrators.deletedAt),
						...(afterChildId ? [gt(narrators.id, afterChildId)] : []),
					),
					columns: { id: true, type: true, variant: true },
					orderBy: asc(narrators.id),
					limit: DELETE_DEPENDENT_PAGE,
				}),
				narratorSurfaceReadOptions({}),
			);
			if (!page.length) break;
			for (const child of page) {
				if (child.type !== "subagent" && !isSubagentVariant(child.variant)) {
					survivingForkIds.push(child.id);
					continue;
				}
				await this.remove(child.id);
			}
			if (page.length < DELETE_DEPENDENT_PAGE) break;
			afterChildId = page[page.length - 1].id;
		}
		await freezePolicyDependents(narratorId);
		// The rows below go with the narrator; a subagent's running shells and browser tabs
		// must not outlive them (a no-op for primaries and for subagents archived first).
		const { closeSubagentResources } = await import("./subagent-resources");
		await closeSubagentResources(narratorId);

		// Shells in executor sessions outlive the terminal rows deleted below: their stop is
		// recorded in the same transaction and delivered after it (as a terminal close does).
		let stoppedSessions: { terminalId: string; endpoint: string; sessionId: string }[] = [];
		const bindingTransition = db.transaction((tx) => {
			// Subagent children were removed above; one that appeared since is a conflict, not a
			// fork to detach. Every other live child is a primary fork, detached in one statement
			// below so even thousands of them never become one SQL parameter list.
			const subagentChild = tx
				.select({ id: narrators.id })
				.from(narrators)
				.where(
					and(
						eq(narrators.parentNarratorId, narratorId),
						isNull(narrators.deletedAt),
						or(eq(narrators.type, "subagent"), like(narrators.variant, "subagent:%")),
					),
				)
				.limit(1)
				.get();
			if (subagentChild) throw new RuntimeReadConflictError();
			tx.update(narrators)
				.set({ parentNarratorId: null })
				.where(and(eq(narrators.parentNarratorId, narratorId), isNull(narrators.deletedAt)))
				.run();
			const transition = integrationResourceBindingService.markDeletedInTransaction(
				tx,
				"narrator",
				narratorId,
			);
			tx.delete(terminalViewState).where(eq(terminalViewState.narratorId, narratorId)).run();
			stoppedSessions = tx
				.select({
					terminalId: terminals.id,
					deviceId: terminals.deviceId,
					sessionId: terminals.executorSessionId,
				})
				.from(terminals)
				.where(and(eq(terminals.narratorId, narratorId), isNotNull(terminals.executorSessionId)))
				.limit(MAX_DELETED_EXECUTOR_TERMINALS)
				.all()
				.map((row) => ({
					terminalId: row.terminalId,
					endpoint: row.deviceId ?? LOCAL_EXECUTOR_ENDPOINT_ID,
					sessionId: row.sessionId as string,
				}));
			const createdAt = new Date().toISOString();
			for (const stop of stoppedSessions)
				tx.insert(executorSessionCleanups)
					.values({ deviceId: stop.endpoint, sessionId: stop.sessionId, createdAt })
					.onConflictDoNothing()
					.run();
			tx.delete(terminals).where(eq(terminals.narratorId, narratorId)).run();
			tx.delete(narratorBufferedMessages)
				.where(eq(narratorBufferedMessages.narratorId, narratorId))
				.run();
			tx.delete(gatewaySessionMappings)
				.where(eq(gatewaySessionMappings.narratorId, narratorId))
				.run();
			tx.delete(backgroundTasks).where(eq(backgroundTasks.subagentNarratorId, narratorId)).run();
			tx.delete(backgroundTasks).where(eq(backgroundTasks.parentNarratorId, narratorId)).run();

			// Invalidate generated workspace candidates, and take the session out of every
			// workspace now rather than when the purge's cascade reaches the panels.
			tx.update(workspaces)
				.set({ titleRevision: sql`${workspaces.titleRevision} + 1` })
				.where(
					inArray(
						workspaces.id,
						tx
							.select({ id: workspacePanels.workspaceId })
							.from(workspacePanels)
							.where(eq(workspacePanels.narratorId, narratorId)),
					),
				)
				.run();
			tx.delete(workspacePanels).where(eq(workspacePanels.narratorId, narratorId)).run();
			// The team row restricts the narrator delete; its finished items and events cascade.
			deleteTeamOfNarratorInTransaction(tx, narratorId);
			detachCommunicationBeforeDeleteTx(tx, narratorId);
			const now = new Date().toISOString();
			tx.update(narrators)
				.set({
					deletedAt: now,
					updatedAt: now,
					// Unique keys a new session may take while this row waits for its purge.
					handle: null,
					handleFold: null,
					modeltraceKey: null,
					oauthProvisionKey: null,
				})
				.where(and(eq(narrators.id, narratorId), isNull(narrators.deletedAt)))
				.run();
			return transition;
		});
		noteNarratorTombstoned(narratorId);
		publishCommunicationChanged([narratorId]);
		backgroundOccupancyStore.removeNarrators([narratorId]);
		backgroundOccupancyStore.refreshNarrators(survivingForkIds);
		// Its open questions and prompts are no longer anyone's to answer (they are read through
		// the narrator, which is now hidden); the purge's cascade removes the rows.
		eventBus.emit({ type: "human_attention:changed" });
		// Rows that only name the narrator (no FK), such as outline task claims, are let go by
		// their owners' listeners.
		eventBus.emit({ type: "narrator:deleted", narratorId, title });
		if (stoppedSessions.length) {
			const { terminalService } = await import("./terminal-service");
			const { stopExecutorSession } = await import("./executor-session-cleanup");
			await terminalService.releaseDeletedTerminals(stoppedSessions.map((stop) => stop.terminalId));
			for (const stop of stoppedSessions) await stopExecutorSession(stop.endpoint, stop.sessionId);
		}
		if (bindingTransition) {
			await integrationResourceBindingService.recordTransitionAudit(
				"resource_binding.delete",
				bindingTransition,
			);
		}

		await removeTabFromAllUsers("narrator", narratorId).catch((err) => {
			logger.warn("Failed to clean up recent tabs after narrator delete", {
				narratorId,
				error: err instanceof Error ? err.message : String(err),
			});
		});
		// A coordinator's delete took its team with it: a pinned team tab goes too. One indexed
		// read of `(type, entity_id)`, empty for every narrator that never led a team.
		await removeTabFromAllUsers("team", narratorId).catch((err) => {
			logger.warn("Failed to clean up team tabs after narrator delete", {
				narratorId,
				error: err instanceof Error ? err.message : String(err),
			});
		});

		logger.info("Narrator deleted; its history is purged in the background", { narratorId });
	},

	// ── Fork ──────────────────────────────────────────────────────────────────

	async forkFromMessages(
		parentNarratorId: string,
		messageIds: string[],
		opts?: { title?: string },
	) {
		return withNarratorWorkAdmission(parentNarratorId, async () => {
			const source = await this.getById(parentNarratorId);
			const origin = await resolveForkOrigin(source);
			const parent = origin.settings;

			const now = new Date().toISOString();
			const id = generateId();
			const storedModel = formatModelSelection(
				requireModelSelection(parent.model || FOLLOW_DEFAULT_MODEL),
			);
			const resolvedPermMode = (parent.permissionMode ?? "default") as
				"default" | "acceptEdits" | "bypassPermissions" | "readOnly" | "dontAsk";

			const executionContext = await resolveForkExecutionContext(parent);
			const inheritedTraits = await forkTraits(parent);
			const policySource = forkPolicySource(parent);

			// Fork inserts the narrator row first, then initializeRefSeqFloor — do not pre-raise
			// a not-yet-inserted id. withSeqFloorRaiseScope marks after the tx commits because
			// initializeRefSeqFloor records into the active raise scope.
			const creationWorkspace: CreationWorkspace = { ...executionContext };
			const creationTarget = await narratorCreationWorkspaceTarget(creationWorkspace);
			const newNarrator = await withWorkspaceAdmission(creationTarget, async () => {
				// Legacy initialization is a write: resource admission must accept creation first.
				const replyContext = await ensureReplyContext(parent.id);
				return withSeqFloorRaiseScope(() =>
					db.transaction((tx) => {
						assertCreationProject(tx, creationProjectObservations.get(creationWorkspace));
						assertForkAccessUnchanged(tx, origin);
						assertNarratorSurfaceObservation(
							source,
							decodeNarratorBlobJson(
								tx.query.narrators
									.findFirst({
										...narratorRecordQueryOptions(),
										where: eq(narrators.id, parent.id),
									})
									.sync(),
							),
							[
								"traits",
								"cwd",
								"defaultDeviceId",
								"contextProjectId",
								"workspaceContext",
								"workspaceRevision",
								"runtimeRegistrationJson",
								"policySourceNarratorId",
								"variant",
								"model",
								"permissionMode",
								"id",
								"systemPrompt",
								"contextSystemChars",
								"contextToolsChars",
								"reasoningEffort",
								"fastModeOverride",
								"relaxedPlan",
								"planReflectionAutoApproveOverride",
								"dangerReflectionOverride",
								"questionReflectionOverride",
								"compactUsePrimaryModelOverride",
								"codeModeOverride",
								"autoContinuationOverride",
								"behaviorFenceIntervalOverride",
								"behaviorFenceAttachOverride",
								"ownerUserId",
								"visibility",
								"writeAudience",
							],
						);
						// Insert first so this transaction owns SQLite's write lock before it
						// snapshots the parent's marker state.
						const created = tx
							.insert(narrators)
							.values({
								id,
								type: "primary",
								variant: "primary",
								traits: inheritedTraits,
								...policySource,
								replyContext,
								...executionContext,
								...creationWorkspace,
								model: storedModel,
								contextSystemChars: parent.contextSystemChars,
								contextToolsChars: parent.contextToolsChars,
								permissionMode: resolvedPermMode,
								reasoningEffort: parent.reasoningEffort ?? null,
								fastModeOverride: normalizeFastModeOverride(parent.fastModeOverride),
								fastMode: legacyFastModeMirror(parent.fastModeOverride),
								relaxedPlan: resolveInitialRelaxedPlan({
									permissionMode: resolvedPermMode,
									explicit: parent.relaxedPlan ?? undefined,
									defaultRelaxedPlan: false,
								}),
								planReflectionAutoApproveOverride:
									parent.planReflectionAutoApproveOverride ?? "inherit",
								dangerReflectionOverride: parent.dangerReflectionOverride ?? "inherit",
								questionReflectionOverride: parent.questionReflectionOverride ?? "inherit",
								compactUsePrimaryModelOverride: parent.compactUsePrimaryModelOverride ?? "inherit",
								codeModeOverride: parent.codeModeOverride ?? "inherit",
								autoContinuationOverride: parent.autoContinuationOverride ?? "inherit",
								behaviorFenceIntervalOverride: parent.behaviorFenceIntervalOverride ?? null,
								behaviorFenceAttachOverride: parent.behaviorFenceAttachOverride ?? "inherit",
								parentNarratorId,
								// A fork carries the parent's history, so it must not be reachable by a
								// wider audience than the parent was. Both axes are copied, not delegated:
								// a fork is an independent session (`type: "primary"`), and its owner must
								// be able to re-share it without the origin's settings overriding them.
								ownerUserId: parent.ownerUserId,
								visibility: parent.visibility,
								writeAudience: parent.writeAudience,
								inheritMode: "full",
								status: "idle",
								title: opts?.title ?? null,
								titleSlug: storedTitleSlug(opts?.title),
								createdAt: now,
								updatedAt: now,
							})
							.returning()
							.get();
						insertNarratorContextBlobsSync(tx, id, { systemPrompt: parent.systemPrompt });

						ensureCommunicationNodeTx(tx, id, null);
						copyForkAccessAndRules(tx, origin, id);

						// Re-read selected refs in this synchronous transaction. A compact can
						// finalize after the request preflight; only the state visible here may be
						// shared with the child.
						const resolvedMessageIds = messageIds.flatMap((messageId) => {
							const ref = resolveForkRefTx(tx, parentNarratorId, messageId);
							return ref ? [ref.messageId] : [];
						});
						if (!resolvedMessageIds.length) {
							throw new ValidationError("None of the specified messages belong to this narrator");
						}
						const pendingCompactIds = selectPendingCompactMessageIds(tx);
						const stableParentRefs = tx
							.select({
								messageId: narratorMessageRefs.messageId,
								seq: narratorMessageRefs.seq,
								isCompact: narratorMessageRefs.isCompact,
							})
							.from(narratorMessageRefs)
							.where(
								and(
									eq(narratorMessageRefs.narratorId, parentNarratorId),
									inArray(narratorMessageRefs.messageId, resolvedMessageIds),
									excludePendingCompactCondition(pendingCompactIds),
								),
							)
							.orderBy(narratorMessageRefs.seq)
							.all();

						const dupRefValues = stableParentRefs.map((row, i) => ({
							id: generateId(),
							narratorId: id,
							messageId: row.messageId,
							seq: i + 1,
							isCompact: 0,
						}));
						insertRefsBatched(tx, dupRefValues);
						tx.update(narrators)
							.set({ forkMessageId: stableParentRefs.at(-1)?.messageId ?? null })
							.where(eq(narrators.id, id))
							.run();
						snapshotMutableForkMessagesTx(tx, id, activePartialMessageIds());
						const nextSeq = initializeRefSeqFloor(tx, id);
						const finalNarrator = tx.query.narrators
							.findFirst({ ...narratorRecordQueryOptions(), where: eq(narrators.id, created.id) })
							.sync();
						if (!finalNarrator) throw new NotFoundError("Narrator", id);
						return { ...decodeNarratorBlobJson(finalNarrator), nextSeq };
					}),
				);
			});

			await specVfsService.forkSpecNamespace(parentNarratorId, newNarrator.id);
			await applySpecForkCarryover(parentNarratorId, newNarrator.id, "card");
			// An outline fork gets its parent's behavior page (outline plan PR 4); never rejects.
			const { copyOutlineBehaviorPage } = await import("./task-source/outline-behavior");
			await copyOutlineBehaviorPage(parentNarratorId, newNarrator.id);
			return newNarrator;
		});
	},

	async forkNarrator(
		parentNarratorId: string,
		forkMessageUuid: string | null,
		opts?: {
			title?: string;
			model?: string;
			inheritMode?: "full" | "compressed" | "fresh";
			userId?: string | null;
			locale?: string;
			forkMessageId?: string;
			/**
			 * What to do with the inherited Dynamic Spec tasks in the child.
			 * Defaults to `"card"` (surface a reset card when tasks exist).
			 */
			specCarryover?: SpecForkCarryover;
		},
	) {
		return withNarratorWorkAdmission(parentNarratorId, async () => {
			const source = await this.getById(parentNarratorId);
			const origin = await resolveForkOrigin(source);
			const parent = origin.settings;

			let inheritMode = opts?.inheritMode ?? "fresh";
			const now = new Date().toISOString();
			const id = generateId();

			const resolvedPermMode = (parent.permissionMode ?? "default") as
				"default" | "acceptEdits" | "bypassPermissions" | "readOnly" | "dontAsk";

			let contextSummary: string | null = null;
			let apiConversationId: string | null = null;
			let systemPrompt = parent.systemPrompt;

			if (inheritMode === "compressed") {
				const { narratorContext } = await import("./narrator-context");
				const locale = (opts?.locale ?? "en") as import("../lib/prompt-i18n").Locale;
				try {
					contextSummary = await narratorContext.generateContextSummary(parentNarratorId, locale, {
						userId: opts?.userId,
					});
				} catch (error) {
					// The history itself needs no model: inherit it rather than fork without context.
					logger.warn("Fork summary failed; inheriting the full history instead", {
						narratorId: parentNarratorId,
						error: String(error),
					});
					inheritMode = "full";
				}
				if (contextSummary && parent.systemPrompt) {
					systemPrompt = `${parent.systemPrompt}\n\n## Previous Context Summary\n\nThis session continues from a previous conversation. Here is a summary of the prior context:\n\n${contextSummary}`;
				}
			}
			if (inheritMode === "full") {
				// Do NOT inherit apiConversationId: forked narrators must use their
				// own upstream session to avoid sharing a sticky routing slot in NUG
				// (which causes queue contention and unintended co-migration on
				// credential switches). The first request will establish a fresh
				// upstream session automatically.
				apiConversationId = null;
				contextSummary = parent.contextSummary ?? null;
			}

			let prefixRows: Array<{
				messageId: string;
				seq: number;
				isCompact: number;
				segmentCompactId: string | null;
			}> = [];
			let resolvedForkMessageId: string | null = null;
			let forkCompactSeq: number | undefined;
			let forkUpperSeq: number | undefined;
			let expandedLivePrefix = false;
			const requestedForkCoordinate =
				inheritMode === "fresh" ? null : (opts?.forkMessageId ?? forkMessageUuid);
			let pendingCompactIds: string[] = [];

			const storedModel = formatModelSelection(
				requireModelSelection(opts?.model?.trim() || parent.model || FOLLOW_DEFAULT_MODEL),
			);
			// Inherit the parent's explicit override if any; otherwise store null
			// (follow the global default). Never固化 the resolved default here.
			const resolvedReasoningEffort = parent.reasoningEffort ?? null;

			const forkTraits2 = await forkTraits(parent);
			const policySource = forkPolicySource(parent);
			const executionContext = await resolveForkExecutionContext(parent);

			// Same as forkFromMessages: insert first, initializeRefSeqFloor after refs land.
			const creationWorkspace: CreationWorkspace = { ...executionContext };
			const creationTarget = await narratorCreationWorkspaceTarget(creationWorkspace);
			const newNarrator = await withWorkspaceAdmission(creationTarget, async () => {
				// Legacy initialization is a write: resource admission must accept creation first.
				const replyContext = await ensureReplyContext(parent.id);
				return withSeqFloorRaiseScope(() =>
					db.transaction((tx) => {
						assertCreationProject(tx, creationProjectObservations.get(creationWorkspace));
						assertForkAccessUnchanged(tx, origin);
						assertNarratorSurfaceObservation(
							source,
							decodeNarratorBlobJson(
								tx.query.narrators
									.findFirst({
										...narratorRecordQueryOptions(),
										where: eq(narrators.id, parent.id),
									})
									.sync(),
							),
							[
								"traits",
								"cwd",
								"defaultDeviceId",
								"contextProjectId",
								"workspaceContext",
								"workspaceRevision",
								"runtimeRegistrationJson",
								"policySourceNarratorId",
								"variant",
								"permissionMode",
								"systemPrompt",
								"contextSummary",
								"model",
								"reasoningEffort",
								"id",
								"fastModeOverride",
								"relaxedPlan",
								"planReflectionAutoApproveOverride",
								"dangerReflectionOverride",
								"questionReflectionOverride",
								"compactUsePrimaryModelOverride",
								"codeModeOverride",
								"autoContinuationOverride",
								"behaviorFenceIntervalOverride",
								"behaviorFenceAttachOverride",
								"ownerUserId",
								"visibility",
								"writeAudience",
								"contextSummaryChars",
								"contextSystemChars",
								"contextToolsChars",
								"apiConversationId",
								"refsInheritedFrom",
								"refsBackfillCursor",
							],
						);
						// Insert before reading parent refs so this transaction acquires the write
						// lock first; a concurrent finalize then waits and cannot change the state
						// between our final read and ref copy.
						tx.insert(narrators)
							.values({
								id,
								type: "primary",
								variant: "primary",
								traits: forkTraits2,
								...policySource,
								replyContext,
								...executionContext,
								...creationWorkspace,
								model: storedModel,
								permissionMode: resolvedPermMode,
								reasoningEffort: resolvedReasoningEffort,
								fastModeOverride: normalizeFastModeOverride(parent.fastModeOverride),
								fastMode: legacyFastModeMirror(parent.fastModeOverride),
								relaxedPlan: resolveInitialRelaxedPlan({
									permissionMode: resolvedPermMode,
									explicit: parent.relaxedPlan ?? undefined,
									defaultRelaxedPlan: settings.agent.defaultRelaxedPlan,
								}),
								planReflectionAutoApproveOverride:
									parent.planReflectionAutoApproveOverride ?? "inherit",
								dangerReflectionOverride: parent.dangerReflectionOverride ?? "inherit",
								questionReflectionOverride: parent.questionReflectionOverride ?? "inherit",
								compactUsePrimaryModelOverride: parent.compactUsePrimaryModelOverride ?? "inherit",
								codeModeOverride: parent.codeModeOverride ?? "inherit",
								autoContinuationOverride: parent.autoContinuationOverride ?? "inherit",
								behaviorFenceIntervalOverride: parent.behaviorFenceIntervalOverride ?? null,
								behaviorFenceAttachOverride: parent.behaviorFenceAttachOverride ?? "inherit",
								parentNarratorId,
								forkMessageId: null,
								// Same rule as forkFromMessages: inherited history keeps the parent's
								// audiences, both of them.
								ownerUserId: parent.ownerUserId,
								visibility: parent.visibility,
								writeAudience: parent.writeAudience,
								inheritMode,
								apiConversationId,
								contextSummaryChars:
									inheritMode === "full"
										? parent.contextSummaryChars
										: measureSummaryCharacters(contextSummary),
								contextSystemChars: inheritMode === "full" ? parent.contextSystemChars : 0,
								contextToolsChars: inheritMode === "full" ? parent.contextToolsChars : 0,
								status: "idle",
								title: opts?.title ?? null,
								titleSlug: storedTitleSlug(opts?.title),
								createdAt: now,
								updatedAt: now,
							})
							.run();
						insertNarratorContextBlobsSync(tx, id, { systemPrompt, contextSummary });

						// Resolve and copy refs in one synchronous transaction. This closes the
						// finalize window: either the finalizer commits first (so its stable marker
						// is copied) or the fork commits first (so an active marker is omitted).
						//
						// The in-flight compact markers are resolved once, up front, through the
						// partial index — so none of the queries below has to join message bodies.
						pendingCompactIds = selectPendingCompactMessageIds(tx);
						const excludePending = excludePendingCompactCondition(pendingCompactIds);
						if (requestedForkCoordinate) {
							const forkRef = resolveForkRefTx(
								tx,
								parentNarratorId,
								requestedForkCoordinate,
								!opts?.forkMessageId,
							);
							if (!forkRef) {
								throw new ValidationError("Fork message not found in parent narrator's refs");
							}
							forkUpperSeq = forkRef.seq;
							// Only the history the model still sees is materialized: everything up to
							// and including the last stable compact at or before the fork point is
							// left in the parent and backfilled on demand (see narrator-refs-backfill).
							const lastCompact = tx
								.select({ seq: narratorMessageRefs.seq })
								.from(narratorMessageRefs)
								.where(
									and(
										eq(narratorMessageRefs.narratorId, parentNarratorId),
										eq(narratorMessageRefs.isCompact, 1),
										sql`${narratorMessageRefs.seq} <= ${forkRef.seq}`,
										excludePending,
									),
								)
								.orderBy(sql`${narratorMessageRefs.seq} DESC`)
								.limit(1)
								.all();
							forkCompactSeq = lastCompact[0]?.seq;
							prefixRows = tx
								.select({
									messageId: narratorMessageRefs.messageId,
									seq: narratorMessageRefs.seq,
									isCompact: narratorMessageRefs.isCompact,
									segmentCompactId: narratorMessageRefs.segmentCompactId,
								})
								.from(narratorMessageRefs)
								.where(
									and(
										eq(narratorMessageRefs.narratorId, parentNarratorId),
										forkCompactSeq != null
											? sql`${narratorMessageRefs.seq} > ${forkCompactSeq}`
											: undefined,
										sql`${narratorMessageRefs.seq} <= ${forkRef.seq}`,
										sql`${narratorMessageRefs.segmentCompactId} IS NULL`,
										excludePending,
									),
								)
								.orderBy(narratorMessageRefs.seq)
								.all();
							resolvedForkMessageId = prefixRows.at(-1)?.messageId ?? null;
						} else if (inheritMode === "full") {
							const lastCompact = tx
								.select({ seq: narratorMessageRefs.seq })
								.from(narratorMessageRefs)
								.where(
									and(
										eq(narratorMessageRefs.narratorId, parentNarratorId),
										eq(narratorMessageRefs.isCompact, 1),
										excludePending,
									),
								)
								.orderBy(sql`${narratorMessageRefs.seq} DESC`)
								.limit(1)
								.all();
							forkCompactSeq = lastCompact[0]?.seq;
							const rows = tx
								.select({
									messageId: narratorMessageRefs.messageId,
									seq: narratorMessageRefs.seq,
									isCompact: narratorMessageRefs.isCompact,
									segmentCompactId: narratorMessageRefs.segmentCompactId,
								})
								.from(narratorMessageRefs)
								.where(
									and(
										eq(narratorMessageRefs.narratorId, parentNarratorId),
										forkCompactSeq != null
											? sql`${narratorMessageRefs.seq} > ${forkCompactSeq}`
											: undefined,
										sql`${narratorMessageRefs.segmentCompactId} IS NULL`,
										excludePending,
									),
								)
								.orderBy(sql`${narratorMessageRefs.seq} DESC`)
								.limit(MAX_INHERITED_FULL_FORK_REFS + 1)
								.all();

							if (rows.length > MAX_INHERITED_FULL_FORK_REFS) {
								prefixRows = rows.slice(0, MAX_INHERITED_FULL_FORK_REFS).reverse();
								logger.warn("Full narrator fork context truncated to safe ref limit", {
									parentNarratorId,
									newNarratorId: id,
									limit: MAX_INHERITED_FULL_FORK_REFS,
									copiedRefs: prefixRows.length,
									hasCompactSummary: Boolean(parent.contextSummary),
								});
							} else {
								prefixRows = rows.reverse();
							}
							resolvedForkMessageId = prefixRows.at(-1)?.messageId ?? null;
						}

						if (inheritMode === "full") {
							const originalRows = prefixRows;
							prefixRows = extendMutableForkPrefixTx(
								tx,
								parentNarratorId,
								prefixRows,
								forkUpperSeq ?? prefixRows.at(-1)?.seq,
								activePartialMessageIds(),
								pendingCompactIds,
								MAX_INHERITED_FULL_FORK_REFS,
							);
							expandedLivePrefix = prefixRows !== originalRows;
							resolvedForkMessageId = prefixRows.at(-1)?.messageId ?? null;
						}

						if (inheritMode === "full" && prefixRows.length === 0 && parent.apiConversationId) {
							apiConversationId = null;
							logger.warn(
								"Full narrator fork has no local refs; remote conversation id not inherited",
								{
									parentNarratorId,
									newNarratorId: id,
								},
							);
						}

						tx.update(narrators)
							.set({ forkMessageId: resolvedForkMessageId, apiConversationId })
							.where(eq(narrators.id, id))
							.run();

						if (prefixRows.length > 0) {
							// 单条 INSERT...SELECT 复制 refs（替代应用层批量循环 + 逐行 nanoid）。
							// id 用 hex(randomblob(16)) 生成 (32 字符十六进制), 与 nanoid 同样全局唯一。
							//
							// seq 刻意**沿用父叙述者的原值**，不再重编号为 0 起。惰性 fork 之后要能按 seq
							// 区间从父叙述者补齐更早的历史；一旦重编号，父子 seq 就失去对应关系，补齐
							// 只能插负数或整体位移。保留原值后，补齐就只是插入更多行（见
							// narrator-refs-backfill.ts）。seq 因此从 forkCompactSeq+1 开始而非 0，
							// 中间留有空洞——所有消费者都是游标/排序语义，不依赖 seq 密集。
							//
							// 注意: SQL 必须复现 prefixRows 的完整过滤条件（compact 边界、segment 排除、
							// 进行中 compact 标记排除、上限截断），不能简化为 seq <= lastSeq，否则会错误
							// 复制已 compact 掉的历史 refs。
							//
							// 这里刻意不 join narrator_messages: 进行中的 compact 标记已经在上面通过
							// 部分索引解析成一个通常为空的 id 列表，join 消息表只会把整段历史的
							// contentJson 拖进来（3 万条消息约 149 MB）。
							const lastSeq = prefixRows[prefixRows.length - 1].seq;
							const firstSeq = prefixRows[0].seq;
							const excludePendingRaw = excludePendingCompactRawCondition(pendingCompactIds);
							if (expandedLivePrefix) {
								// The bounded continuous window may include refs still held only by an
								// ancestor. Do not backfill/mutate the parent just to create this child.
								insertRefsBatched(
									tx,
									prefixRows.map((ref) => ({
										...ref,
										id: generateId(),
										narratorId: id,
									})),
								);
							} else
								tx.run(sql`
					INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq, is_compact, segment_compact_id)
					SELECT
						lower(hex(randomblob(16))),
						${id},
						refs.message_id,
						refs.seq,
						refs.is_compact,
						refs.segment_compact_id
					FROM narrator_message_refs AS refs
					WHERE refs.narrator_id = ${parentNarratorId}
						AND refs.seq >= ${firstSeq}
						AND refs.seq <= ${lastSeq}
						AND refs.segment_compact_id IS NULL
						${excludePendingRaw}
					ORDER BY refs.seq
				`);

							snapshotMutableForkMessagesTx(tx, id, activePartialMessageIds());

							// Reserve copied seqs in the child's monotone counter in this transaction.
							// Subsequent lazy backfills can only raise, never lower, this floor.
							initializeRefSeqFloor(tx, id);

							// Record the lazy-fork boundary whenever the parent still holds refs below
							// the window we copied — whether they were skipped by the compact boundary
							// or dropped by the MAX_INHERITED_FULL_FORK_REFS cap. Previously the capped
							// history was simply unreachable; now it can be backfilled.
							const parentHasOlder = tx
								.select({ seq: narratorMessageRefs.seq })
								.from(narratorMessageRefs)
								.where(
									and(
										eq(narratorMessageRefs.narratorId, parentNarratorId),
										sql`${narratorMessageRefs.seq} < ${firstSeq}`,
									),
								)
								.limit(1)
								.all();
							if (
								parentHasOlder.length > 0 ||
								(parent.refsInheritedFrom && parent.refsBackfillCursor != null)
							) {
								tx.update(narrators)
									.set({
										refsInheritedFrom: parentNarratorId,
										refsBackfillCursor: firstSeq,
									})
									.where(eq(narrators.id, id))
									.run();
							}
						}

						if (inheritMode === "compressed" && contextSummary) {
							const compactMsgId = generateId();
							const compactNow = new Date().toISOString();
							insertEnvelope(tx, {
								id: compactMsgId,
								narratorId: id,
								role: "system",
								...newEnvelopeColumns(id),
								contentJson: [{ type: "compact", status: "compacted", summary: contextSummary }],
								contextCharsJson: { segments: [] },
								contentText: `[Compressed context from parent conversation]`,
								createdAt: compactNow,
							});
							// Same single seq authority as every other refs writer — the child's
							// copied prefix is already in place, so this claims max(prefix)+1.
							const compactSeq = claimNextRefSeq(tx, id);
							tx.insert(narratorMessageRefs)
								.values({
									id: generateId(),
									narratorId: id,
									messageId: compactMsgId,
									seq: compactSeq,
									isCompact: 1,
								})
								.run();
						}

						ensureCommunicationNodeTx(tx, id, null);
						copyForkAccessAndRules(tx, origin, id);

						const finalNarrator = tx.query.narrators
							.findFirst({ ...narratorRecordQueryOptions(), where: eq(narrators.id, id) })
							.sync();
						if (!finalNarrator) throw new NotFoundError("Narrator", id);
						return decodeNarratorBlobJson(finalNarrator);
					}),
				);
			});

			queueContextCharacterRefresh(id);
			// fire-and-forget: spec fork 和 carryover 不阻塞 fork 响应
			// fork 的成功不依赖这些副作用, 失败时记录到 narrators 表便于后续补偿
			void (async () => {
				const maxRetries = 3;
				for (let attempt = 1; attempt <= maxRetries; attempt++) {
					try {
						await specVfsService.forkSpecNamespace(parentNarratorId, id);
						break;
					} catch (err) {
						const isLast = attempt === maxRetries;
						if (isLast) {
							logger.error("forkSpecNamespace failed after retries", {
								parentNarratorId,
								newNarratorId: id,
								attempt,
								error: String(err),
							});
						} else {
							logger.warn("forkSpecNamespace attempt failed, retrying", {
								parentNarratorId,
								newNarratorId: id,
								attempt,
								error: String(err),
							});
							await new Promise((r) => setTimeout(r, 500 * attempt));
						}
					}
				}
				for (let attempt = 1; attempt <= maxRetries; attempt++) {
					try {
						await applySpecForkCarryover(parentNarratorId, id, opts?.specCarryover ?? "card");
						break;
					} catch (err) {
						const isLast = attempt === maxRetries;
						if (isLast) {
							logger.error("applySpecForkCarryover failed after retries", {
								parentNarratorId,
								newNarratorId: id,
								attempt,
								error: String(err),
							});
						} else {
							logger.warn("applySpecForkCarryover attempt failed, retrying", {
								parentNarratorId,
								newNarratorId: id,
								attempt,
								error: String(err),
							});
							await new Promise((r) => setTimeout(r, 500 * attempt));
						}
					}
				}
			})();
			// An outline fork gets its parent's behavior page before its first run can read it
			// (outline plan PR 4): one bounded commit; never rejects.
			const { copyOutlineBehaviorPage } = await import("./task-source/outline-behavior");
			await copyOutlineBehaviorPage(parentNarratorId, id);
			eventBus.emit({ type: "narrator:forked", narratorId: id, parentNarratorId });
			broadcastToNarrator(parentNarratorId, {
				type: "narrator_forked",
				narratorId: id,
				parentNarratorId,
			});
			logger.info("Narrator forked", { parentNarratorId, newNarratorId: id, forkMessageUuid });
			return newNarrator;
		});
	},

	/**
	 * The message right before the step holding a tool call, in this narrator's refs.
	 * Undefined when the call's step is not referenced here or nothing precedes it.
	 */
	async getMessageIdBeforeToolCallStep(
		narratorId: string,
		toolCallId: string,
	): Promise<string | undefined> {
		const call = await readQueryFirst(
			db.query.narratorToolCalls.findMany({
				limit: 1,
				where: eq(narratorToolCalls.id, toolCallId),
				columns: { messageId: true },
			}),
			narratorSurfaceReadOptions({}),
		);
		if (!call) return undefined;
		const stepRef = await readQueryFirst(
			db.query.narratorMessageRefs.findMany({
				limit: 1,
				where: and(
					eq(narratorMessageRefs.narratorId, narratorId),
					eq(narratorMessageRefs.messageId, call.messageId),
				),
				columns: { seq: true },
			}),
			narratorSurfaceReadOptions({}),
		);
		if (!stepRef) return undefined;
		const previous = await readQuery(
			db
				.select({ messageId: narratorMessageRefs.messageId })
				.from(narratorMessageRefs)
				.where(
					and(
						eq(narratorMessageRefs.narratorId, narratorId),
						sql`${narratorMessageRefs.seq} < ${stepRef.seq}`,
					),
				)
				.orderBy(sql`${narratorMessageRefs.seq} DESC`)
				.limit(1),
			narratorSurfaceReadOptions({}),
		);
		return previous[0]?.messageId;
	},

	async getLatestMessageUuid(narratorId: string): Promise<string | null> {
		const latestRef = await readQuery(
			db
				.select({ messageId: narratorMessageRefs.messageId })
				.from(narratorMessageRefs)
				.where(eq(narratorMessageRefs.narratorId, narratorId))
				.orderBy(sql`${narratorMessageRefs.seq} DESC`)
				.limit(1),
			narratorSurfaceReadOptions({}),
		);

		if (!latestRef.length) return null;

		const msg = await readQueryFirst(
			db.query.narratorMessages.findMany({
				limit: 1,
				where: eq(narratorMessages.id, latestRef[0].messageId),
				columns: { messageUuid: true },
			}),
			narratorSurfaceReadOptions({}),
		);
		return msg?.messageUuid ?? null;
	},

	/**
	 * Extract a subagent into an independent primary narrator.
	 * A person can also fork one (`forkNarrator`), which shares its history and keeps the main
	 * session's rules; this copies the whole conversation into a session with neither.
	 */
	async extractSubagentToPrimary(
		sourceNarratorId: string,
		opts?: import("./subagent-extract").ExtractSubagentToPrimaryOpts,
	) {
		const { extractSubagentToPrimary } = await import("./subagent-extract");
		return extractSubagentToPrimary(sourceNarratorId, opts);
	},

	async forkStandaloneFromTool(
		parentNarratorId: string,
		mode: "fresh" | "fork",
		opts?: {
			title?: string;
			inheritMode?: "full" | "compressed";
			userId?: string | null;
			model?: string;
			locale?: string;
			/**
			 * The ForkNarrator call's own tool-call row. The child inherits history up to,
			 * not including, the response that made the call: that response may still be
			 * streaming (tools start as soon as their input is complete), and its row is
			 * shared and appended in place, so including it would hand the child a step
			 * that keeps changing under it.
			 */
			callingToolCallId?: string;
		},
	) {
		return withNarratorWorkAdmission(parentNarratorId, async () => {
			const parent = await this.getById(parentNarratorId);

			// People may fork a subagent; the tool may not. A subagent works for its delegator, and a
			// session it forked would leave that session's team, capability ceiling and stop button.
			if (isSubagentVariant(parent.variant)) {
				throw new ValidationError("Cannot fork from a subagent narrator");
			}
			if (mode === "fresh") {
				return this.forkNarrator(parentNarratorId, null, {
					title: opts?.title,
					model: opts?.model,
					inheritMode: "fresh",
					userId: opts?.userId,
					locale: opts?.locale,
				});
			}

			const forkMessageId = opts?.callingToolCallId
				? await this.getMessageIdBeforeToolCallStep(parentNarratorId, opts.callingToolCallId)
				: undefined;
			const latestMsgUuid = forkMessageId
				? null
				: await this.getLatestMessageUuid(parentNarratorId);

			return this.forkNarrator(parentNarratorId, latestMsgUuid, {
				title: opts?.title,
				model: opts?.model,
				inheritMode: opts?.inheritMode ?? "full",
				userId: opts?.userId ?? null,
				locale: opts?.locale,
				...(forkMessageId ? { forkMessageId } : {}),
			});
		});
	},

	// ── Delegated methods (from narratorMessages) ─────────────────────────────

	getMessages: narratorMessageQueries.getMessages.bind(narratorMessageQueries),
	getMessagesSinceLastCompact:
		narratorMessageQueries.getMessagesSinceLastCompact.bind(narratorMessageQueries),
	getContextAskHistorySnapshot:
		narratorMessageQueries.getContextAskHistorySnapshot.bind(narratorMessageQueries),
	getModelHistorySinceLastCompact:
		narratorMessageQueries.getModelHistorySinceLastCompact.bind(narratorMessageQueries),
	getLatestCompactSeq: narratorMessageQueries.getLatestCompactSeq.bind(narratorMessageQueries),
	getLatestCompactCreatedAt:
		narratorMessageQueries.getLatestCompactCreatedAt.bind(narratorMessageQueries),
	getMessagesBefore: narratorMessageQueries.getMessagesBefore.bind(narratorMessageQueries),
	getEarliestMessages: narratorMessageQueries.getEarliestMessages.bind(narratorMessageQueries),
	_getPostCompactTopLevelRefs:
		narratorMessageQueries._getPostCompactTopLevelRefs.bind(narratorMessageQueries),
	getCompactBoundaryMessage:
		narratorMessageQueries.getCompactBoundaryMessage.bind(narratorMessageQueries),
	getEmergencyCompactBoundaryMessage:
		narratorMessageQueries.getEmergencyCompactBoundaryMessage.bind(narratorMessageQueries),
	getRecentMessages: narratorMessageQueries.getRecentMessages.bind(narratorMessageQueries),
	getLatestAssistantTextAndId:
		narratorMessageQueries.getLatestAssistantTextAndId.bind(narratorMessageQueries),
	getLatestSuccessfulCompactSummary:
		narratorMessageQueries.getLatestSuccessfulCompactSummary.bind(narratorMessageQueries),
	ownTurnPlacement: narratorMessageQueries.ownTurnPlacement.bind(narratorMessageQueries),
	getPretextDocumentPage:
		narratorMessageQueries.getPretextDocumentPage.bind(narratorMessageQueries),
	getPretextWindowManifest:
		narratorMessageQueries.getPretextWindowManifest.bind(narratorMessageQueries),
	getMessageVersion: narratorMessageQueries.getMessageVersion.bind(narratorMessageQueries),
	getMessageLocation: narratorMessageQueries.getMessageLocation.bind(narratorMessageQueries),
	getMessagesAfter: narratorMessageQueries.getMessagesAfter.bind(narratorMessageQueries),
	getHistoryRecovery: narratorMessageQueries.getHistoryRecovery.bind(narratorMessageQueries),
	getToolCallDetail: narratorMessageQueries.getToolCallDetail.bind(narratorMessageQueries),
	getToolCallPreviewMetadata:
		narratorMessageQueries.getToolCallPreviewMetadata.bind(narratorMessageQueries),
	getCompactSummary: narratorMessageQueries.getCompactSummary.bind(narratorMessageQueries),
	readCompactSummaryDetail:
		narratorMessageQueries.readCompactSummaryDetail.bind(narratorMessageQueries),
	readSegmentCompactSummaryDetail:
		narratorMessageQueries.readSegmentCompactSummaryDetail.bind(narratorMessageQueries),
	deleteCompactMessage: narratorMessageQueries.deleteCompactMessage.bind(narratorMessageQueries),
	deleteMessage: narratorMessageQueries.deleteMessage.bind(narratorMessageQueries),
	deleteEmptyRetryPlaceholder:
		narratorMessageQueries.deleteEmptyRetryPlaceholder.bind(narratorMessageQueries),
	deleteDanglingReasoningMessage:
		narratorMessageQueries.deleteDanglingReasoningMessage.bind(narratorMessageQueries),
	dismissSpecCarryoverMessage:
		narratorMessageQueries.dismissSpecCarryoverMessage.bind(narratorMessageQueries),
	dismissCwdRecoveryMessage:
		narratorMessageQueries.dismissCwdRecoveryMessage.bind(narratorMessageQueries),
	dismissSubagentRecoveryMessage:
		narratorMessageQueries.dismissSubagentRecoveryMessage.bind(narratorMessageQueries),
	dismissErrorMessage: narratorMessageQueries.dismissErrorMessage.bind(narratorMessageQueries),
	dismissInterruptTaskGuardMessage:
		narratorMessageQueries.dismissInterruptTaskGuardMessage.bind(narratorMessageQueries),
	deleteMessagesAfter: narratorMessageQueries.deleteMessagesAfter.bind(narratorMessageQueries),
	deleteMessageBlock: narratorMessageQueries.deleteMessageBlock.bind(narratorMessageQueries),
	deleteMessageBlocks: narratorMessageQueries.deleteMessageBlocks.bind(narratorMessageQueries),
	deleteBlocks: narratorMessageQueries.deleteBlocks.bind(narratorMessageQueries),
	updateCompactSummary: narratorMessageQueries.updateCompactSummary.bind(narratorMessageQueries),
	isCompactAfterRemeasurable:
		narratorMessageQueries.isCompactAfterRemeasurable.bind(narratorMessageQueries),
	getPendingPermissions: narratorMessageQueries.getPendingPermissions.bind(narratorMessageQueries),

	// ── Delegated methods (from narratorPersistence) ───────────────────────────

	persistUserMessage: narratorPersistence.persistUserMessage.bind(narratorPersistence),
	persistSystemMessage: narratorPersistence.persistSystemMessage.bind(narratorPersistence),
	persistDisplayMessage: narratorPersistence.persistDisplayMessage.bind(narratorPersistence),
	persistCompactingMessage: narratorPersistence.persistCompactingMessage.bind(narratorPersistence),
	setCompactContextPercent: narratorPersistence.setCompactContextPercent.bind(narratorPersistence),
	prepareFailedCompactRetry:
		narratorPersistence.prepareFailedCompactRetry.bind(narratorPersistence),
	persistPlanMessage: narratorPersistence.persistPlanMessage.bind(narratorPersistence),
	clearContext: narratorPersistence.clearContext.bind(narratorPersistence),
	clearContextBefore: narratorPersistence.clearContextBefore.bind(narratorPersistence),
	insertSpecClearedCarryoverCard,
	finalizeCompactingMessage:
		narratorPersistence.finalizeCompactingMessage.bind(narratorPersistence),
	persistAssistantMessage: narratorPersistence.persistAssistantMessage.bind(narratorPersistence),
	createPartialAssistantMessage:
		narratorPersistence.createPartialAssistantMessage.bind(narratorPersistence),
	appendBlockToMessage: narratorPersistence.appendBlockToMessage.bind(narratorPersistence),
	patchReasoningTranslation:
		narratorPersistence.patchReasoningTranslation.bind(narratorPersistence),
	patchReasoningTranslationRange:
		narratorPersistence.patchReasoningTranslationRange.bind(narratorPersistence),
	updateConversationId: narratorPersistence.updateConversationId.bind(narratorPersistence),
	updateStats: narratorPersistence.updateStats.bind(narratorPersistence),
	updateMessageHistoryTokenEstimate:
		narratorPersistence.updateMessageHistoryTokenEstimate.bind(narratorPersistence),
	updateTitle: narratorPersistence.updateTitle.bind(narratorPersistence),
	updateCwd: narratorPersistence.updateCwd.bind(narratorPersistence),
	updateModel: narratorPersistence.updateModel.bind(narratorPersistence),
	clearProviderUnavailableError:
		narratorPersistence.clearProviderUnavailableError.bind(narratorPersistence),
	updatePermissionMode: narratorPersistence.updatePermissionMode.bind(narratorPersistence),
	updateReasoningEffort: narratorPersistence.updateReasoningEffort.bind(narratorPersistence),
	updateFastModeOverride: narratorPersistence.updateFastModeOverride.bind(narratorPersistence),
	updateRelaxedPlan: narratorPersistence.updateRelaxedPlan.bind(narratorPersistence),
	updateReflectionOverrides:
		narratorPersistence.updateReflectionOverrides.bind(narratorPersistence),
	updateBehaviorFenceSettings:
		narratorPersistence.updateBehaviorFenceSettings.bind(narratorPersistence),
	updateStatus: narratorPersistence.updateStatus.bind(narratorPersistence),
	compareAndSetStatus: narratorPersistence.compareAndSetStatus.bind(narratorPersistence),
	updateSubstatus: narratorPersistence.updateSubstatus.bind(narratorPersistence),
	addSubstatus: narratorPersistence.addSubstatus.bind(narratorPersistence),
	removeSubstatus: narratorPersistence.removeSubstatus.bind(narratorPersistence),
	updateToolCallExecutionTarget:
		narratorPersistence.updateToolCallExecutionTarget.bind(narratorPersistence),
	updateToolCallExecutionPlan:
		narratorPersistence.updateToolCallExecutionPlan.bind(narratorPersistence),
	updateToolCallResult: narratorPersistence.updateToolCallResult.bind(narratorPersistence),
	isMessageSharedByMultipleNarrators:
		narratorPersistence.isMessageSharedByMultipleNarrators.bind(narratorPersistence),
	getToolCallByToolUseId: narratorPersistence.getToolCallByToolUseId.bind(narratorPersistence),
	copyOnWriteMessage: narratorPersistence.copyOnWriteMessage.bind(narratorPersistence),
	copyOnWriteToolCallMessage:
		narratorPersistence.copyOnWriteToolCallMessage.bind(narratorPersistence),
	getToolCallPlanText: narratorPersistence.getToolCallPlanText.bind(narratorPersistence),
	persistSegmentCompactMarker:
		narratorPersistence.persistSegmentCompactMarker.bind(narratorPersistence),
	getMessagesForSegmentCompact:
		narratorPersistence.getMessagesForSegmentCompact.bind(narratorPersistence),
	finalizeSegmentCompact: narratorPersistence.finalizeSegmentCompact.bind(narratorPersistence),
	getSegmentCompactHiddenMessages:
		narratorPersistence.getSegmentCompactHiddenMessages.bind(narratorPersistence),
	deleteSegmentCompact: narratorPersistence.deleteSegmentCompact.bind(narratorPersistence),
	getSegmentCompactSummary: narratorPersistence.getSegmentCompactSummary.bind(narratorPersistence),
	updateSegmentCompactSummary:
		narratorPersistence.updateSegmentCompactSummary.bind(narratorPersistence),
};
