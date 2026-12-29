/**
 * Extract a subagent session into an independent primary narrator.
 *
 * This is NOT the removed `forkSubagent` (clone another delegated worker) and NOT
 * ordinary narrator fork (`subagent-fork.ts`: shared history up to a chosen message, under
 * the main session's rules). The product intent is:
 *
 *   freeze this exploration's context into a session the human owns, under the
 *   full primary control plane (AskUserQuestion, Agent, plan mode, …).
 *
 * Fixed v1 semantics (see plan):
 * - History is a materialized copy: new message rows + own refs, `parentToolUseId` cleared.
 * - Source subagent is never mutated; parent tool-call binding is untouched.
 * - `parentNarratorId = null` so parent/source deletion cannot cascade onto the extract.
 * - `narrator_tool_calls` are intentionally not copied (tool_use blocks remain in contentJson).
 * - `aclRootNarratorId = null` — primary narrators are judged on their own columns.
 */

import { normalizeFastModeOverride } from "@shared/fast-mode";
import { FOLLOW_PARENT_MODEL } from "@shared/model-inheritance";
import { asc, eq, inArray } from "drizzle-orm";
import { db } from "../db";
import { narratorMessageRefs, narratorMessages, narrators } from "../db/schema";
import { readQuery, readQueryFirst, type ReadQueryOptions } from "../db/worker-read";
import { measureSummaryCharacters, queueContextCharacterRefresh } from "../lib/context-characters";
import { ValidationError } from "../lib/errors";
import { eventBus } from "../lib/event-bus";
import { legacyFastModeMirror } from "../lib/fast-mode";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import { isSubagentVariant, parseTraits } from "../lib/narrator-utils";
import { resolveInitialRelaxedPlan } from "../lib/permission-modes";
import type { Locale } from "../lib/prompt-i18n";
import { FOLLOW_DEFAULT_MODEL } from "../lib/settings";
import { broadcastToNarrator } from "../websocket/narrator-ws";
import { RuntimeReadConflictError } from "./agent-runtime/read-conflict";
import {
	flushQueuedSince,
	newEnvelopeColumns,
	newEnvelopeFormat,
	syncQueueMark,
} from "./narrator-block-sync";
import { bodyColumns, fillBodies } from "./narrator-body-reads";
import { insertEnvelope, insertEnvelopeQueued } from "./narrator-body-writes";
import { ensureCommunicationNodeTx } from "./narrator-communication/store";
import { insertNarratorContextBlobsSync, narratorRecordFromRow } from "./narrator-context-blobs";
import {
	claimNextRefSeq,
	initializeRefSeqFloor,
	withSeqFloorRaiseScope,
} from "./narrator-refs/seq-store";
import { narratorCreationWorkspaceTarget } from "./narrator-service";
import { storedTitleSlug } from "./subagent-alias";
import { resolveSubagentModelForRun } from "./subagent-model";
import { withWorkspaceAdmission } from "./worktree-lifecycle-guard";

/** Soft cap: above this, full materialization falls back to compressed context. */
export const EXTRACT_FULL_MAX_MESSAGES = 2000;

export interface ExtractSubagentToPrimaryOpts {
	signal?: ReadQueryOptions["signal"];
	deadlineAt?: number;
	timeoutMs?: number;
	title?: string;
	/** Defaults to `"full"`. Overridden to `"compressed"` when history exceeds the soft cap. */
	inheritMode?: "full" | "compressed";
	locale?: Locale;
	/** Test seam: lower the full-copy soft cap. */
	maxFullMessages?: number;
}

type Visibility = "private" | "project" | "public";
type WriteAudience = "owner" | "project" | "public";

/**
 * Resolve visibility/writeAudience for the extract.
 * Prefer the parent primary's audiences; clamp standalone extracts away from
 * "project" visibility (an extract carries no project, so project resolution has
 * nothing to read). Missing parent → private/owner.
 */
async function resolveExtractAudiences(
	source: {
		parentNarratorId: string | null;
	},
	options: ReadQueryOptions,
) {
	let visibility: Visibility = "private";
	let writeAudience: WriteAudience = "owner";
	const parent = source.parentNarratorId
		? await readQueryFirst(
				db
					.select({ visibility: narrators.visibility, writeAudience: narrators.writeAudience })
					.from(narrators)
					.where(eq(narrators.id, source.parentNarratorId))
					.limit(1),
				options,
			)
		: undefined;
	if (parent) {
		if (parent?.visibility) visibility = parent.visibility as Visibility;
		if (parent?.writeAudience) writeAudience = parent.writeAudience as WriteAudience;
	}
	// Extract is always standalone in v1; project-visible without a project is a trap.
	if (visibility === "project") visibility = "private";
	if (writeAudience === "project") writeAudience = "owner";
	return { visibility, writeAudience, parent };
}

const EXTRACT_SOURCE_COLUMNS = {
	id: narrators.id,
	variant: narrators.variant,
	status: narrators.status,
	subagentType: narrators.subagentType,
	model: narrators.model,
	ownerUserId: narrators.ownerUserId,
	policySourceNarratorId: narrators.policySourceNarratorId,
	runtimeRegistrationJson: narrators.runtimeRegistrationJson,
	parentNarratorId: narrators.parentNarratorId,
	title: narrators.title,
	cwd: narrators.cwd,
	defaultDeviceId: narrators.defaultDeviceId,
	workspaceDirectories: narrators.workspaceDirectories,
	reasoningEffort: narrators.reasoningEffort,
	fastModeOverride: narrators.fastModeOverride,
	relaxedPlan: narrators.relaxedPlan,
	planReflectionAutoApproveOverride: narrators.planReflectionAutoApproveOverride,
	dangerReflectionOverride: narrators.dangerReflectionOverride,
	questionReflectionOverride: narrators.questionReflectionOverride,
	compactUsePrimaryModelOverride: narrators.compactUsePrimaryModelOverride,
	codeModeOverride: narrators.codeModeOverride,
	autoContinuationOverride: narrators.autoContinuationOverride,
	behaviorFenceIntervalOverride: narrators.behaviorFenceIntervalOverride,
	behaviorFenceAttachOverride: narrators.behaviorFenceAttachOverride,
	taskBackend: narrators.taskBackend,
};

function defaultExtractTitle(
	sourceTitle: string | null,
	subagentType: string | null,
	locale: Locale,
) {
	const base = sourceTitle?.trim() || subagentType || "Subagent";
	return locale === "zh-CN" ? `${base} — 主会话` : `${base} — primary`;
}

export async function extractSubagentToPrimary(
	sourceId: string,
	opts?: ExtractSubagentToPrimaryOpts,
) {
	const readOptions: ReadQueryOptions = {
		signal: opts?.signal,
		deadlineAt: opts?.deadlineAt,
		timeoutMs: opts?.timeoutMs,
		executionPolicy: "worker-required",
	};
	const source = await readQueryFirst(
		db.select(EXTRACT_SOURCE_COLUMNS).from(narrators).where(eq(narrators.id, sourceId)).limit(1),
		readOptions,
	);

	if (!source) {
		throw new ValidationError("Subagent not found");
	}
	if (!isSubagentVariant(source.variant)) {
		throw new ValidationError("Only subagent narrators can be extracted to a primary narrator");
	}
	if (source.status === "archived") {
		throw new ValidationError("Archived subagents cannot be extracted");
	}

	const locale = (opts?.locale ?? "en") as Locale;
	const subagentType = source.subagentType ?? null;
	const maxFull = Math.min(
		EXTRACT_FULL_MAX_MESSAGES,
		Math.max(0, Math.trunc(opts?.maxFullMessages ?? EXTRACT_FULL_MAX_MESSAGES)),
	);
	const refColumns = { messageId: narratorMessageRefs.messageId, seq: narratorMessageRefs.seq };

	const sourceRefs = await readQuery(
		db
			.select(refColumns)
			.from(narratorMessageRefs)
			.where(eq(narratorMessageRefs.narratorId, sourceId))
			.orderBy(asc(narratorMessageRefs.seq))
			.limit(maxFull + 1),
		{ ...readOptions, maxRows: maxFull + 1 },
	);

	let inheritMode = opts?.inheritMode ?? "full";
	if (inheritMode === "full" && sourceRefs.length > maxFull) {
		logger.warn("Extract full history exceeds soft cap; falling back to compressed", {
			sourceId,
			messageCount: sourceRefs.length,
			maxFull,
		});
		inheritMode = "compressed";
	}

	let contextSummary: string | null = null;
	if (inheritMode === "compressed") {
		const { narratorContext } = await import("./narrator-context");
		contextSummary = await narratorContext.generateContextSummary(sourceId, locale);
	}

	// Load source messages in ref-seq order for full materialization.
	// Batched by id — never per-ref findFirst (N+1 on soft-cap histories).
	const orderedSourceMessages: Array<typeof narratorMessages.$inferSelect> = [];
	if (inheritMode === "full" && sourceRefs.length > 0) {
		const CHUNK = 500;
		const byId = new Map<string, typeof narratorMessages.$inferSelect>();
		for (let i = 0; i < sourceRefs.length; i += CHUNK) {
			const chunk = sourceRefs.slice(i, i + CHUNK).map((row) => row.messageId);
			const rows = fillBodies(
				await db.query.narratorMessages.findMany({
					...bodyColumns(),
					where: inArray(narratorMessages.id, chunk),
				}),
			);
			for (const msg of rows) byId.set(msg.id, msg);
		}
		for (const row of sourceRefs) {
			const msg = byId.get(row.messageId);
			if (msg) orderedSourceMessages.push(msg);
		}
	}

	// The extracted primary has no parent: materialize its current effective model.
	const storedModel =
		source.model === FOLLOW_PARENT_MODEL
			? (await resolveSubagentModelForRun(source, source.ownerUserId, undefined, readOptions)).model
			: (source.model ?? FOLLOW_DEFAULT_MODEL);
	const audiences = await resolveExtractAudiences(source, readOptions);
	const { ensureReplyContext } = await import("./narrator-reply-context");
	const now = new Date().toISOString();
	const id = generateId();
	const title = opts?.title?.trim() || defaultExtractTitle(source.title, subagentType, locale);

	// The per-device map carries a remote subagent's directory on its device; without it
	// the extracted session would run in the device default.
	const workspace = {
		cwd: source.cwd ?? null,
		defaultDeviceId: source.defaultDeviceId ?? null,
		workspaceDirectories: source.workspaceDirectories ?? {},
	};
	const admissionTargets = await narratorCreationWorkspaceTarget(workspace);
	const newNarrator = await withWorkspaceAdmission(admissionTargets, async () => {
		// Reject retired/reserved workspaces before legacy reply policy initialization writes.
		const replyContext = await ensureReplyContext(source.id);
		return withSeqFloorRaiseScope(() =>
			db.transaction(
				(tx) => {
					const current = tx
						.select(EXTRACT_SOURCE_COLUMNS)
						.from(narrators)
						.where(eq(narrators.id, sourceId))
						.limit(1)
						.get();
					if (
						!current ||
						(Object.keys(EXTRACT_SOURCE_COLUMNS) as Array<keyof typeof source>).some((key) =>
							key === "status"
								? (current.status === "archived") !== (source.status === "archived")
								: JSON.stringify(current[key]) !== JSON.stringify(source[key]),
						)
					)
						throw new RuntimeReadConflictError();
					if (source.parentNarratorId) {
						const parent = tx
							.select({ visibility: narrators.visibility, writeAudience: narrators.writeAudience })
							.from(narrators)
							.where(eq(narrators.id, source.parentNarratorId))
							.limit(1)
							.get();
						if (JSON.stringify(parent) !== JSON.stringify(audiences.parent))
							throw new RuntimeReadConflictError();
					}
					if ((opts?.inheritMode ?? "full") === "full") {
						const refs = tx
							.select(refColumns)
							.from(narratorMessageRefs)
							.where(eq(narratorMessageRefs.narratorId, sourceId))
							.orderBy(asc(narratorMessageRefs.seq))
							.limit(maxFull + 1)
							.all();
						if (
							inheritMode === "full"
								? JSON.stringify(refs) !== JSON.stringify(sourceRefs)
								: refs.length <= maxFull
						)
							throw new RuntimeReadConflictError();
					}
					const queueMark = syncQueueMark();
					const created = tx
						.insert(narrators)
						.values({
							id,
							type: "primary",
							variant: "primary",
							subagentType: null,
							traits: ["standalone", "extracted-from-subagent"],
							model: storedModel,
							replyContext,
							// Do not inherit explore/plan readOnly lockdown.
							permissionMode: "default",
							reasoningEffort: source.reasoningEffort ?? null,
							fastModeOverride: normalizeFastModeOverride(source.fastModeOverride),
							fastMode: legacyFastModeMirror(source.fastModeOverride),
							relaxedPlan: resolveInitialRelaxedPlan({
								permissionMode: "default",
								explicit: source.relaxedPlan ?? undefined,
								defaultRelaxedPlan: false,
							}),
							planReflectionAutoApproveOverride:
								source.planReflectionAutoApproveOverride ?? "inherit",
							dangerReflectionOverride: source.dangerReflectionOverride ?? "inherit",
							questionReflectionOverride: source.questionReflectionOverride ?? "inherit",
							compactUsePrimaryModelOverride: source.compactUsePrimaryModelOverride ?? "inherit",
							codeModeOverride: source.codeModeOverride ?? "inherit",
							autoContinuationOverride: source.autoContinuationOverride ?? "inherit",
							behaviorFenceIntervalOverride: source.behaviorFenceIntervalOverride ?? null,
							behaviorFenceAttachOverride: source.behaviorFenceAttachOverride ?? "inherit",
							// The work it carries on is its session's: same task backend (D31).
							taskBackend: source.taskBackend,
							// Independence: never join the source/parent deletion cascade.
							parentNarratorId: null,
							refsInheritedFrom: null,
							refsBackfillCursor: null,
							originToolCallId: null,
							subagentOriginKind: null,
							// Primary convention: judged on its own columns, not a delegation root.
							aclRootNarratorId: null,
							ownerUserId: source.ownerUserId,
							visibility: audiences.visibility,
							writeAudience: audiences.writeAudience,
							inheritMode,
							apiConversationId: null,
							contextSummaryChars: measureSummaryCharacters(contextSummary),
							contextSystemChars: 0,
							contextToolsChars: 0,
							status: "idle",
							title,
							titleSlug: storedTitleSlug(title),
							cwd: workspace.cwd,
							defaultDeviceId: source.defaultDeviceId ?? null,
							workspaceDirectories: workspace.workspaceDirectories,
							createdAt: now,
							updatedAt: now,
						})
						.returning()
						.get();
					// Never inherit the subagent system prompt — primary control plane.
					const blobs = insertNarratorContextBlobsSync(tx, id, {
						systemPrompt: null,
						contextSummary,
					});
					ensureCommunicationNodeTx(tx, id, null);

					if (inheritMode === "full") {
						for (const msg of orderedSourceMessages) {
							const newMessageId = generateId();
							// Up to EXTRACT_FULL_MAX_MESSAGES copies: their rows are built by the sweep.
							insertEnvelopeQueued(tx, {
								id: newMessageId,
								narratorId: id,
								// Detach from the parent Agent tool-call tree so primary history
								// builders that filter top-level messages keep this exploration.
								parentToolUseId: null,
								// New identity: never reuse the source SDK uuid.
								messageUuid: null,
								role: msg.role,
								bodyFormat: newEnvelopeFormat(),
								// A copy stays in the run that produced it.
								turnId: msg.turnId,
								// The subagent still authored what the new narrator holds (§6.3).
								authorNarratorId: msg.authorNarratorId ?? msg.narratorId,
								contentJson: msg.contentJson,
								contextCharsJson: msg.contextCharsJson,
								contentText: msg.contentText,
								tokensIn: msg.tokensIn,
								costUsd: msg.costUsd,
								costStatus: msg.costStatus,
								costMissingFields: msg.costMissingFields,
								turnUsageJson: msg.turnUsageJson,
								provider: msg.provider,
								credentialId: msg.credentialId,
								model: msg.model,
								outputTokens: msg.outputTokens,
								cachedInputTokens: msg.cachedInputTokens,
								cacheCreationInputTokens: msg.cacheCreationInputTokens,
								cacheCreation5mTokens: msg.cacheCreation5mTokens,
								cacheCreation1hTokens: msg.cacheCreation1hTokens,
								reasoningTokens: msg.reasoningTokens,
								ttftMs: msg.ttftMs,
								durationMs: msg.durationMs,
								contextPercent: msg.contextPercent,
								meterUsage: msg.meterUsage,
								meterUnit: msg.meterUnit,
								commitSha: msg.commitSha,
								treeHashAfter: msg.treeHashAfter,
								snapshotCommitSha: msg.snapshotCommitSha,
								commandText: msg.commandText,
								createdBy: msg.createdBy,
								origin: msg.origin,
								originLabel: msg.originLabel,
								editedAt: msg.editedAt,
								editedBy: msg.editedBy,
								originalContentJson: msg.originalContentJson,
								createdAt: msg.createdAt,
							});

							const seq = claimNextRefSeq(tx, id);
							tx.insert(narratorMessageRefs)
								.values({
									id: generateId(),
									narratorId: id,
									messageId: newMessageId,
									seq,
									isCompact: 0,
									segmentCompactId: null,
								})
								.run();
						}
					} else if (contextSummary) {
						const compactMsgId = generateId();
						insertEnvelope(tx, {
							id: compactMsgId,
							narratorId: id,
							parentToolUseId: null,
							role: "system",
							...newEnvelopeColumns(id),
							contentJson: [{ type: "compact", status: "compacted", summary: contextSummary }],
							contextCharsJson: { segments: [] },
							contentText:
								locale === "zh-CN"
									? `[来自子代理的压缩上下文：${source.title ?? sourceId}]`
									: `[Compressed context extracted from subagent ${source.title ?? sourceId}]`,
							origin: "system",
							originLabel: `extractFromSubagent:${sourceId}`,
							createdAt: now,
						});
						const seq = claimNextRefSeq(tx, id);
						tx.insert(narratorMessageRefs)
							.values({
								id: generateId(),
								narratorId: id,
								messageId: compactMsgId,
								seq,
								isCompact: 1,
							})
							.run();
					}

					initializeRefSeqFloor(tx, id);
					flushQueuedSince(queueMark);
					return narratorRecordFromRow(created, blobs);
				},
				{ behavior: "immediate" },
			),
		);
	});

	queueContextCharacterRefresh(id);
	// Spec namespace fork is best-effort; extract must not fail on it.
	const { specVfsService } = await import("./spec-vfs-service");
	try {
		await specVfsService.forkSpecNamespace(sourceId, id);
		const { readTaskBackend } = await import("./task-source/backend");
		if ((await readTaskBackend(id)) === "steps") {
			const { forkAgentSteps } = await import("./agent-steps");
			await forkAgentSteps(sourceId, id, false);
		}
	} catch (err) {
		logger.warn("extract: forkSpecNamespace failed (non-fatal)", {
			sourceId,
			newNarratorId: id,
			error: err instanceof Error ? err.message : String(err),
		});
	}

	// An outline session extracted from a subagent gets its root's behavior page (outline plan
	// PR 4), as a fork does; never rejects.
	const { copyOutlineBehaviorPage } = await import("./task-source/outline-behavior");
	await copyOutlineBehaviorPage(sourceId, id);

	// Keep `narrator:forked` so project-db-sync / WS refresh still fire. The DB
	// parent is null (independence); `parentNarratorId` on the event is the SOURCE
	// subagent for provenance, and `extracted: true` marks that distinction.
	eventBus.emit({
		type: "narrator:forked",
		narratorId: id,
		parentNarratorId: sourceId,
		extracted: true,
	});
	broadcastToNarrator(sourceId, {
		type: "narrator_forked",
		narratorId: id,
		parentNarratorId: sourceId,
		extracted: true,
	});
	broadcastToNarrator(id, {
		type: "narrator_forked",
		narratorId: id,
		parentNarratorId: sourceId,
		extracted: true,
	});

	logger.info("Subagent extracted to primary narrator", {
		sourceId,
		newNarratorId: id,
		inheritMode,
		sourceMessageCount: sourceRefs.length,
		traits: parseTraits(newNarrator.traits),
	});

	return newNarrator;
}
