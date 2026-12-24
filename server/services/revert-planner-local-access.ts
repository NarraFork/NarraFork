import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
// A zero-delay timer, not setImmediate: Bun can leave a queued immediate waiting on its next
// long poll (up to ~1s), the same stall revert-selection-service.ts avoids.
import { setTimeout as yieldToEventLoop } from "node:timers/promises";
import {
	FILE_CHANGE_LIMITS,
	type FileChangeRevertAction,
	type FileChangeState,
} from "@shared/file-change-protocol";
import { and, eq, gte, inArray } from "drizzle-orm";
import { db } from "../db";
import {
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	projects,
	users,
} from "../db/schema";
import { LOCAL_DEVICE_ID } from "../lib/agent/execution/backend";
import { localBackend } from "../lib/agent/execution/local-backend";
import { AppError, NotFoundError, ValidationError } from "../lib/errors";
import { checkWriteBoundary } from "../lib/fs-write-boundary";
import { logger } from "../lib/logger";
import { settings } from "../lib/settings";
import { broadcastToNarrator } from "../websocket/narrator-ws";
import { createFileChangeIdentity, fileChangeIdentityKey } from "./file-change-identity";
import { fileChangeLocalIo } from "./file-change-local-io";
import { fileChangePlatformCapability } from "./file-change-platform-capability";
import {
	getDefaultLocalFileChangeRuntime,
	type LocalFileChangeRuntime,
} from "./file-change-runtime";
import { assertFileHistoryEnabledForDevice } from "./file-history-policy";
import { notifyHumanAttentionChanged } from "./human-attention-events";
import { assertNarratorAccess, type NarratorAclRow, type NarratorPrincipal } from "./narrator-acl";
import { boundedStoredBody } from "./narrator-body-reads";
import { resolveNarratorProjectId } from "./narrator-project";
import {
	ensureRefsCoverMessage,
	prepareLazyChildrenForHistoryRewrite,
	prepareRevertRefs,
} from "./narrator-refs-backfill";
import { messageVersionOf } from "./narrator-runtime-counters";
import type { ScopedRevertUnavailableReason } from "./narrator-scoped-revert";
import {
	invalidateWorkspaceTreeCache,
	resetActiveUpstreamSession,
	resolveNarratorAdmissionRoot,
} from "./narrator-session-state";
import { assertProjectAccess } from "./project-acl";
import { boundedDetail, collectRevertBlockers } from "./revert-blockers";
import {
	type RevertPlanFileCursor,
	type RevertPlanOwner,
	RevertPlanService,
} from "./revert-plan-service";
import {
	type RevertPlannerAccess,
	RevertPlannerError,
	type RevertPlannerFileAccess,
	type RevertPlannerFileTarget,
	type RevertPlannerRequest,
	RevertPlannerService,
} from "./revert-planner-service";
import { readCommittedRevertSelectionBody } from "./revert-selection-service";
import {
	type RevertTransactionRequest,
	RevertTransactionService,
} from "./revert-transaction-service";

/** Production ACL and read-only local backend adapter. No test/HTTP allow callbacks,
 * cwd confirmation, default-device guessing, legacy replay or remote fallback. */
export class RevertPlannerLocalAccess implements RevertPlannerAccess {
	async authenticate(principal: NarratorPrincipal, signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();
		const user = db
			.select({ id: users.id, role: users.role })
			.from(users)
			.where(eq(users.id, principal.userId))
			.get();
		// The session gate read the role when the request arrived; this re-reads it at the
		// point of use, so a role change during a long preview cannot ride along.
		if (
			!user ||
			!["user", "admin"].includes(user.role) ||
			principal.isAdmin !== (user.role === "admin")
		)
			throw new AppError(
				"Authenticated user no longer exists or its role changed",
				401,
				"REVERT_PREVIEW_AUTHENTICATION_CHANGED",
			);
	}

	async authorizeNarrator(
		principal: NarratorPrincipal,
		row: NarratorAclRow,
		need: "write",
		signal: AbortSignal,
	) {
		await this.authenticate(principal, signal);
		await assertNarratorAccess(row, principal, need);
		signal.throwIfAborted();
	}

	async resolveContext(input: {
		principal: NarratorPrincipal;
		narratorId: string;
		signal: AbortSignal;
	}) {
		const context = await this.narrator(input.principal, input.narratorId, input.signal);
		assertFileHistoryEnabledForDevice(LOCAL_DEVICE_ID);
		// Also reverify for a zero-file plan. Its no_dispatch history is not a reason to
		// skip the source/namespace checks needed before publishing complete manifests.
		await verifiedNamespace(input.signal);
		return { projectId: context.projectId };
	}

	private async narrator(principal: NarratorPrincipal, narratorId: string, signal: AbortSignal) {
		await this.authenticate(principal, signal);
		const row = db
			.select({
				id: narrators.id,
				ownerUserId: narrators.ownerUserId,
				visibility: narrators.visibility,
				writeAudience: narrators.writeAudience,
				type: narrators.type,
				aclRootNarratorId: narrators.aclRootNarratorId,
				contextProjectId: narrators.contextProjectId,
				cwd: narrators.cwd,
			})
			.from(narrators)
			.where(eq(narrators.id, narratorId))
			.get();
		if (!row) throw new NotFoundError("Narrator", narratorId);
		await assertNarratorAccess(row, principal, "write");
		// A subagent row carries no project of its own; its project is the
		// delegation root's. Without this, reverting inside a subagent would skip the
		// project write gate its parent is held to.
		const projectRow =
			row.type === "subagent"
				? await (async () => {
						const rootId = await resolveNarratorAdmissionRoot(narratorId);
						const root = db
							.select({ id: narrators.id, contextProjectId: narrators.contextProjectId })
							.from(narrators)
							.where(eq(narrators.id, rootId))
							.get();
						if (!root) throw new NotFoundError("Narrator", rootId);
						return root;
					})()
				: row;
		const projectId = await resolveNarratorProjectId(projectRow);
		if (projectId) {
			const project = db
				.select({
					id: projects.id,
					ownerUserId: projects.ownerUserId,
					visibility: projects.visibility,
				})
				.from(projects)
				.where(eq(projects.id, projectId))
				.get();
			if (!project) throw new NotFoundError("Project", projectId);
			await assertProjectAccess(project, principal, "write");
		}
		signal.throwIfAborted();
		return { row, projectId };
	}

	private async fileContext(input: RevertPlannerFileAccess) {
		const { principal, owner, identity, signal } = input;
		if (!owner.narratorId || owner.subjectKey !== `human:${principal.userId}`)
			throw new NotFoundError("Revert plan", "owner");
		const context = await this.narrator(principal, owner.narratorId, signal);
		if (context.projectId !== owner.projectId) throw stale("Narrator project changed");
		// The recorded actual target, not the narrator's current default device, owns
		// this evidence. Current cwd/write-boundary and live scope checks still apply.
		if (identity.deviceId !== LOCAL_DEVICE_ID || identity.pathFlavor !== localBackend.pathFlavor)
			throw new RevertPlannerError(
				"UNSUPPORTED_BACKEND",
				"Only the verified local backend supports this preview",
			);
		assertFileHistoryEnabledForDevice(identity.deviceId);
		if (identity.objectRole !== "referent")
			throw new RevertPlannerError(
				"UNSUPPORTED_OBJECT",
				"Local preview currently supports regular referents or known absence only",
			);
		const cwd = context.row.cwd?.trim();
		if (!cwd || !isAbsolute(cwd))
			throw new RevertPlannerError(
				"WORKSPACE_UNAVAILABLE",
				"Narrator has no verified absolute workspace",
			);
		// A confirmable outside-root verdict remains a REFUSAL. This endpoint cannot
		// create a new writable directory or accept confirmOutsideRoots from a client.
		const decision = checkWriteBoundary(identity.lexicalPath, [
			cwd,
			...(settings.paths.extraWritableDirs ?? []),
		]);
		if (!decision.allowed || !decision.physicalPath)
			throw new AppError(
				"File is outside the current allowed write boundary",
				403,
				"REVERT_PREVIEW_FILE_ACCESS_DENIED",
			);
		if (!localBackend.paths.equals(decision.physicalPath, identity.canonicalPath))
			throw stale("Authorized file target changed");
		signal.throwIfAborted();
		return { cwd, projectId: context.projectId };
	}

	async authorizeFile(input: RevertPlannerFileAccess) {
		await this.fileContext(input);
	}

	async resolveFile(input: RevertPlannerFileAccess): Promise<RevertPlannerFileTarget> {
		const initialContext = await this.fileContext(input);
		const { runtime, namespace } = await verifiedNamespace(input.signal);
		const identity = Object.freeze({ ...input.identity });
		const scope = await runtime.evidence.getScope(identity.scopeId, { signal: input.signal });
		if (!scope) throw stale("Recorded scope is unavailable");
		const assertCurrent = async ({ signal }: { signal: AbortSignal }) => {
			const context = await this.fileContext({ ...input, identity, signal });
			if (context.cwd !== initialContext.cwd || context.projectId !== initialContext.projectId)
				throw stale("Narrator workspace/context changed during preview");
			const liveNamespace = await verifiedNamespace(signal);
			if (liveNamespace.namespace.sourceInstanceId !== namespace.sourceInstanceId)
				throw stale("Recorded history source changed");
			const live = await runtime.evidence.getScope(identity.scopeId, { signal });
			if (
				!live ||
				live.sourceInstanceId !== namespace.sourceInstanceId ||
				live.sourceInstanceId !== identity.sourceInstanceId ||
				live.deviceId !== LOCAL_DEVICE_ID ||
				live.pathFlavor !== localBackend.pathFlavor ||
				live.workspaceInstanceId !== identity.workspaceInstanceId ||
				live.canonicalRoot !== scope.canonicalRoot
			)
				throw stale("Recorded scope identity no longer matches this installation");
			const rebuilt = createFileChangeIdentity(live, identity);
			if (
				fileChangeIdentityKey(rebuilt) !== fileChangeIdentityKey(identity) ||
				rebuilt.scopeId !== identity.scopeId
			)
				throw stale("File identity no longer matches the recorded scope");

			const canonical = await localBackend.resolvePathIdentity(identity.lexicalPath);
			if (!localBackend.paths.equals(canonical.canonicalPath, identity.canonicalPath))
				throw stale("Canonical referent changed");

			signal.throwIfAborted();
		};
		await assertCurrent({ signal: input.signal });
		return {
			identity,
			assertCurrent,
			async readCurrent({ signal, maxBytes }) {
				if (
					!Number.isSafeInteger(maxBytes) ||
					maxBytes < 0 ||
					maxBytes > FILE_CHANGE_LIMITS.blobBytes
				)
					throw new RevertPlannerError("BUDGET_EXCEEDED", "Invalid current-file read limit");
				await assertCurrent({ signal });
				try {
					const entry = await lstat(identity.canonicalPath);
					if (entry.size > maxBytes)
						throw new RevertPlannerError(
							"BUDGET_EXCEEDED",
							"Current file exceeds the remaining preview budget",
						);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
				const observed = await fileChangeLocalIo.read(identity.canonicalPath, signal);
				let state: FileChangeState;
				if (observed.bytes === null) state = { kind: "absent" };
				else {
					if (observed.bytes.byteLength > maxBytes || observed.mode === null)
						throw new RevertPlannerError(
							"BUDGET_EXCEEDED",
							"Current object grew or its mode was not measured",
						);
					const hash = createHash("sha256");
					for (
						let offset = 0;
						offset < observed.bytes.byteLength;
						offset += FILE_CHANGE_LIMITS.streamChunkBytes
					) {
						signal.throwIfAborted();
						hash.update(
							observed.bytes.subarray(offset, offset + FILE_CHANGE_LIMITS.streamChunkBytes),
						);
						await yieldToEventLoop(0);
					}
					state = {
						kind: "regular",
						mode: observed.mode,
						blob: {
							algorithm: "sha256",
							digest: hash.digest("hex"),
							sizeBytes: observed.bytes.byteLength,
						},
					};
				}
				await assertCurrent({ signal });
				return { state, raw: observed.bytes };
			},
		};
	}

	async owner(
		principal: NarratorPrincipal,
		narratorId: string,
		signal: AbortSignal,
	): Promise<RevertPlanOwner> {
		const { projectId } = await this.narrator(principal, narratorId, signal);
		return { subjectKey: `human:${principal.userId}`, narratorId, projectId };
	}
}

function stale(message: string) {
	return new RevertPlannerError("STALE", message);
}
/** Volume-level admission (e.g. FAT/exFAT on Windows) before any history is read. */
async function assertLocalRevertPlatform() {
	const capability = await fileChangePlatformCapability();
	if (!capability.supported)
		throw new RevertPlannerError(
			"PLATFORM_UNSUPPORTED",
			`Local filesystem cannot provide verified rollback identities (${capability.reason})`,
		);
}
async function verifiedNamespace(signal: AbortSignal) {
	signal.throwIfAborted();
	const runtime = await getDefaultLocalFileChangeRuntime();
	try {
		return { runtime, namespace: await runtime.verifyNamespace(signal) };
	} catch (error) {
		signal.throwIfAborted();
		if (error instanceof AppError) throw error;
		throw new RevertPlannerError(
			"NAMESPACE_UNAVAILABLE",
			"Existing local evidence source or private storage needs verification",
		);
	}
}

// Module-generation singleton: keep the shared calculator/namespace but never retain
// an old implementation via hotSafe, and never borrow the test ALS runtime override.
const access = new RevertPlannerLocalAccess();
let cached:
	| {
			runtime: LocalFileChangeRuntime;
			namespace: Awaited<ReturnType<LocalFileChangeRuntime["verifyNamespace"]>>;
			planner: RevertPlannerService;
			plans: RevertPlanService;
			transactions: RevertTransactionService;
	  }
	| undefined;
async function services(signal: AbortSignal) {
	// This adapter always executes on the trusted local backend, even when the
	// narrator's default device is remote or an old plan contains mixed targets.
	assertFileHistoryEnabledForDevice(LOCAL_DEVICE_ID);
	const { runtime, namespace } = await verifiedNamespace(signal);
	if (!cached || cached.runtime !== runtime || cached.namespace !== namespace) {
		const namespaceKey = (await namespace.catalog.readBudget({ signal }))?.namespaceKey;
		if (!namespaceKey) throw stale("Evidence namespace metadata is missing");
		cached = {
			runtime,
			namespace,
			planner: new RevertPlannerService(db, {
				access,
				readInspectionBody: readCommittedRevertSelectionBody,
				blobStore: namespace.store,
				blobCatalog: namespace.catalog,
				generation: namespace.generation,
				planOptions: { namespaceKey },
			}),
			plans: new RevertPlanService(db, { namespaceKey }),
			transactions: new RevertTransactionService(db, {
				access,
				runtime,
				namespace,
				planOptions: { namespaceKey },
			}),
		};
	}
	return cached;
}

async function prepareLocalRevertHistory(
	request: Pick<RevertPlannerRequest, "narratorId" | "selector" | "kind"> & { signal: AbortSignal },
) {
	const { narratorId, selector, signal } = request;
	const options = { signal, deadlineAt: Date.now() + FILE_CHANGE_LIMITS.planLifetimeMs };
	await prepareRevertRefs(narratorId, selector, options);
	if (request.kind === "revert") return;
	let boundary: number | undefined;
	if (selector.kind === "after_block") {
		boundary = db
			.select({ seq: narratorMessageRefs.seq })
			.from(narratorMessageRefs)
			.where(
				and(
					eq(narratorMessageRefs.narratorId, narratorId),
					eq(narratorMessageRefs.messageId, selector.messageId),
				),
			)
			.get()?.seq;
	}
	const refs = db
		.select({ seq: narratorMessageRefs.seq })
		.from(narratorMessageRefs)
		.where(
			and(
				eq(narratorMessageRefs.narratorId, narratorId),
				selector.kind === "from_seq" ? gte(narratorMessageRefs.seq, selector.minSeq) : undefined,
				selector.kind === "after_block"
					? boundary === undefined
						? inArray(narratorMessageRefs.messageId, [])
						: gte(narratorMessageRefs.seq, boundary)
					: undefined,
				selector.kind === "messages"
					? inArray(narratorMessageRefs.messageId, selector.messageIds)
					: undefined,
				selector.kind === "tool_calls"
					? inArray(
							narratorMessageRefs.messageId,
							db
								.select({ messageId: narratorToolCalls.messageId })
								.from(narratorToolCalls)
								.where(inArray(narratorToolCalls.id, selector.toolCallIds)),
						)
					: undefined,
			),
		)
		.orderBy(narratorMessageRefs.seq)
		.limit(1)
		.get();
	if (refs) await prepareLazyChildrenForHistoryRewrite(narratorId, refs.seq, options);
	signal.throwIfAborted();
}

async function prepareLocalRevertPlanCore(request: RevertPlannerRequest & { signal: AbortSignal }) {
	const { planner } = await services(request.signal);
	const deadlineAt = Date.now() + FILE_CHANGE_LIMITS.planLifetimeMs;
	for (let attempt = 0; ; attempt++) {
		try {
			return await planner.prepare(request);
		} catch (error) {
			if (
				!(error instanceof AppError) ||
				error.code !== "HISTORY_LAZY_DEPENDENCY_CHANGED" ||
				attempt >= 3
			)
				throw error;
			const dependencies = (
				error.details as
					{ lazyDependencies?: Array<{ narratorId: string; minSeq: number }> } | undefined
			)?.lazyDependencies;
			if (!Array.isArray(dependencies) || dependencies.length === 0 || dependencies.length > 1000)
				throw error;
			// The read-only collector discovered exact delegated sources. Its incomplete
			// selection was never published; prepare outside transactions, then collect anew.
			for (const dependency of dependencies) {
				if (
					typeof dependency.narratorId !== "string" ||
					!Number.isSafeInteger(dependency.minSeq) ||
					dependency.minSeq < 0
				)
					throw error;
				await access.owner(request.principal, dependency.narratorId, request.signal);
				await prepareLazyChildrenForHistoryRewrite(dependency.narratorId, dependency.minSeq, {
					signal: request.signal,
					deadlineAt,
				});
			}
		}
	}
}

export async function prepareLocalRevertPlan(request: RevertPlannerRequest) {
	const signal = request.signal ?? AbortSignal.timeout(FILE_CHANGE_LIMITS.planLifetimeMs);
	try {
		await access.owner(request.principal, request.narratorId, signal);
		assertFileHistoryEnabledForDevice(LOCAL_DEVICE_ID);
		const current = db
			.select({ messageVersion: messageVersionOf(narrators) })
			.from(narrators)
			.where(eq(narrators.id, request.narratorId))
			.get();
		if (!current || current.messageVersion !== request.expectedMessageVersion)
			throw new AppError(
				"Narrator history changed before preview preparation",
				409,
				"REVERT_SELECTION_STALE",
			);
		await prepareLocalRevertHistory({ ...request, signal });
		return await prepareLocalRevertPlanCore({ ...request, signal });
	} catch (error) {
		if (signal.aborted)
			throw new AppError(
				"Preview preparation was cancelled or timed out",
				409,
				"REVERT_PREVIEW_CANCELLED",
			);
		throw error;
	}
}
export async function getLocalRevertPlan(
	principal: NarratorPrincipal,
	narratorId: string,
	planId: string,
	signal: AbortSignal,
) {
	const owner = await access.owner(principal, narratorId, signal);
	const { plans } = await services(signal);
	const plan = await plans.getSummary(owner, planId, { signal });
	signal.throwIfAborted();
	return { plan, executable: false as const };
}
export async function listLocalRevertPlanFiles(
	principal: NarratorPrincipal,
	narratorId: string,
	planId: string,
	options: { cursor?: RevertPlanFileCursor; limit?: number; signal: AbortSignal },
) {
	const owner = await access.owner(principal, narratorId, options.signal);
	const { plans } = await services(options.signal);
	const page = await plans.readFilePage(owner, planId, options);
	// Stored paths are sensitive too. A preview created before file permission revocation
	// must not leak target identities under the weaker GET/read-only narrator gate.
	for (const item of page.items) {
		await access.authorizeFile({
			principal,
			owner,
			identity: item.identityJson,
			signal: options.signal,
		});
	}
	const currentOwner = await access.owner(principal, narratorId, options.signal);
	if (currentOwner.projectId !== owner.projectId) throw stale("Plan project changed");
	options.signal.throwIfAborted();
	return { ...page, executable: false as const };
}

export interface LocalRevertActionPreviewRequest {
	action: FileChangeRevertAction;
	messageId: string;
	blockIndex?: number;
	idempotencyKey: string;
	recoveryMode?: "snapshot";
}

/** Resolve UI indices only at preview time; the resulting manifest freezes actual identities. */
export async function prepareLocalRevertAction(
	principal: NarratorPrincipal,
	narratorId: string,
	input: LocalRevertActionPreviewRequest,
	signal: AbortSignal,
) {
	await access.owner(principal, narratorId, signal);
	assertFileHistoryEnabledForDevice(LOCAL_DEVICE_ID);
	try {
		// Subagents are revert roots too: users work in them directly. Their selection
		// covers only their own history (plus anything they delegated), and admission
		// reserves only the subagent, never its parent's live turn.
		if (localBackend.pathFlavor !== "posix" && localBackend.pathFlavor !== "windows")
			throw new RevertPlannerError(
				"UNSUPPORTED_TARGET",
				"This action requires a local filesystem narrator",
			);
		await assertLocalRevertPlatform();
		if (input.messageId !== "__all__")
			await ensureRefsCoverMessage(narratorId, input.messageId, { signal });
		let selector: RevertPlannerRequest["selector"];
		let kind: RevertPlannerRequest["kind"];
		if (input.action === "revert_files") {
			kind = "revert";
			if (input.messageId === "__all__") selector = { kind: "all" };
			else {
				const ref = db
					.select({ seq: narratorMessageRefs.seq })
					.from(narratorMessageRefs)
					.where(
						and(
							eq(narratorMessageRefs.narratorId, narratorId),
							eq(narratorMessageRefs.messageId, input.messageId),
						),
					)
					.get();
				if (!ref) throw new NotFoundError("Message", input.messageId);
				selector = { kind: "from_seq", minSeq: ref.seq };
			}
		} else {
			const editing = input.action === "edit_and_regenerate";
			const index = editing ? 0 : input.blockIndex;
			if (editing && input.blockIndex !== undefined)
				throw new ValidationError("An edit preview keeps the complete user message");
			if (index === undefined || !Number.isSafeInteger(index) || index < 0)
				throw new ValidationError("A valid block index is required");
			const found = db
				.select({ role: narratorMessages.role })
				.from(narratorMessageRefs)
				.innerJoin(narratorMessages, eq(narratorMessages.id, narratorMessageRefs.messageId))
				.where(
					and(
						eq(narratorMessageRefs.narratorId, narratorId),
						eq(narratorMessageRefs.messageId, input.messageId),
					),
				)
				.get();
			if (!found) throw new NotFoundError("Message", input.messageId);
			const message = { role: found.role, ...boundaryElement(input.messageId, index) };
			if (message.blockCount === null)
				throw new RevertPlannerError(
					"BUDGET_EXCEEDED",
					"Message boundary metadata exceeds its verification budget",
				);
			if (editing && message.role !== "user")
				throw new ValidationError("Can only edit user messages");
			if (!editing && index >= message.blockCount)
				throw new ValidationError("Block index is outside the message");
			if (input.action === "rollback_to_block" || editing) {
				kind = "rollback_to_block";
				selector = {
					kind: "after_block",
					messageId: input.messageId,
					keepThroughBlockIndex: message.role === "user" ? message.blockCount - 1 : index,
				};
			} else {
				if (message.blockType !== "tool_use" || typeof message.toolUseId !== "string")
					throw new ValidationError("The selected block is not a tool call");
				// Every execution attempt of the call (docs/BLOCK_STORAGE-DESIGN.md §5.5): a re-run
				// tool has one ledger row per attempt, and each one's file changes belong to the
				// tool block being deleted.
				const tools = db
					.select({ id: narratorToolCalls.id })
					.from(narratorToolCalls)
					.where(
						and(
							eq(narratorToolCalls.messageId, input.messageId),
							eq(narratorToolCalls.toolUseId, message.toolUseId),
						),
					)
					.orderBy(narratorToolCalls.id)
					.limit(FILE_CHANGE_LIMITS.historyToolRelatedChanges + 1)
					.all();
				if (tools.length === 0)
					throw new RevertPlannerError(
						"EVIDENCE_INCOMPLETE",
						"The selected tool has no execution record",
					);
				if (tools.length > FILE_CHANGE_LIMITS.historyToolRelatedChanges)
					throw new RevertPlannerError(
						"BUDGET_EXCEEDED",
						"The selected tool has more execution attempts than one rollback covers",
					);
				kind = "history_delete";
				selector = { kind: "tool_calls", toolCallIds: tools.map((tool) => tool.id) };
			}
		}
		await prepareLocalRevertHistory({ narratorId, selector, kind, signal });
		const narrator = db
			.select({ messageVersion: messageVersionOf(narrators) })
			.from(narrators)
			.where(eq(narrators.id, narratorId))
			.get();
		if (!narrator) throw new NotFoundError("Narrator", narratorId);
		const result = await prepareLocalRevertPlanCore({
			principal,
			narratorId,
			expectedMessageVersion: narrator.messageVersion,
			idempotencyKey: input.idempotencyKey,
			kind,
			revertScope: "narrator",
			selector,
			uiAction: input.action,
			...(input.recoveryMode ? { recoveryMode: input.recoveryMode } : {}),
			signal,
		});
		return { ...result, action: input.action };
	} catch (error) {
		if (!(error instanceof AppError) || error.statusCode !== 409) throw error;
		const code = error.code;
		if (/IDEMPOTENCY|ACTION_MISMATCH|REQUEST_CONFLICT/.test(code)) throw error;
		// Always return the precise code. Calculated failures additionally name the
		// authorized display path and safe reason enum; never echo arbitrary messages.
		const diagnostics =
			error instanceof RevertPlannerError && error.diagnostics.length
				? error.diagnostics.slice(0, 8)
				: [{ code, ...(/STALE/.test(code) ? { reason: "history_changed" } : {}) }];
		logger.warn("Revert preview refused", { narratorId, action: input.action, code, diagnostics });
		let unavailable: ScopedRevertUnavailableReason = "incomplete_coverage";
		if (
			diagnostics.some(
				(item) => item.reason === "merge_conflict" || item.reason === "state_conflict",
			)
		)
			unavailable = "file_conflict";
		else if (diagnostics.some((item) => item.reason === "current_file_changed"))
			unavailable = "file_conflict";
		else if (diagnostics.some((item) => item.reason === "target_changed"))
			unavailable = "unsupported_target";
		else if (/STALE/.test(code)) unavailable = "history_changed";
		else if (
			diagnostics.some((item) => item.reason === "budget_exceeded" || item.reason === "timeout")
		)
			unavailable = "window_too_large";
		else if (
			diagnostics.some(
				(item) => item.reason === "blob_unavailable" || item.reason === "blob_integrity",
			)
		)
			unavailable = "snapshot_missing";
		else if (code === "REVERT_RUNTIME_RELOAD_REQUIRED") unavailable = "runtime_reload_required";
		else if (code === "REVERT_PLANNER_PLATFORM_UNSUPPORTED") unavailable = "platform_unsupported";
		else if (/UNSUPPORTED|WORKSPACE_UNAVAILABLE|TARGET_UNVERIFIED/.test(code))
			unavailable = "unsupported_target";
		else if (/BUDGET|TOO_LARGE/.test(code)) unavailable = "window_too_large";
		else if (/ACTIVE_WRITER|BUSY/.test(code)) unavailable = "pending_operations";
		else if (/NAMESPACE|BLOB|CATALOG|MANIFEST/.test(code)) unavailable = "snapshot_missing";
		// Name the actual holders instead of only the coarse reason. Diagnostics are
		// advisory: they never widen the refused plan or soften the safety gate.
		let blockers =
			unavailable === "pending_operations" || unavailable === "incomplete_coverage"
				? await collectRevertBlockers(narratorId, code)
				: undefined;
		if (unavailable === "pending_operations" && (!blockers || blockers.length === 0)) {
			// Name live narrator activity without exposing arbitrary error paths.
			const busy = /BUSY/.test(code);
			blockers = [
				{
					kind: "narrator_busy",
					detail: boundedDetail(
						busy ? "Narrator runtime is busy" : "Workspace write activity is still open",
					),
				},
			];
		}
		return {
			action: input.action,
			plan: null,
			executable: false as const,
			unavailable,
			diagnostics,
			...(input.recoveryMode ? { recoveryMode: input.recoveryMode } : {}),
			historySummary: null,
			...(blockers && blockers.length > 0 ? { blockers } : {}),
		};
	}
}

/** Internal fixed-plan consumer. Caller owns narrator admission and post-result refresh. */
export async function executeLocalRevertPlan(request: RevertTransactionRequest) {
	const signal = request.signal ?? AbortSignal.timeout(FILE_CHANGE_LIMITS.planLifetimeMs);
	await access.owner(request.principal, request.narratorId, signal);
	const { transactions } = await services(signal);
	return transactions.execute({ ...request, signal });
}

/** Own the real transaction lifetime, not merely the HTTP response deadline. */
export async function applyLocalRevertPlan(
	principal: NarratorPrincipal,
	narratorId: string,
	planId: string,
	input: { planHash: string; action: FileChangeRevertAction; acceptSnapshotRestore?: true },
	signal: AbortSignal,
) {
	const owner = await access.owner(principal, narratorId, signal);
	assertFileHistoryEnabledForDevice(LOCAL_DEVICE_ID);
	await assertLocalRevertPlatform();
	const { plans, transactions } = await services(signal);
	const plan = await plans.getSummary(owner, planId, { signal });
	if (plan.planHash !== input.planHash)
		throw new RevertPlannerError("ACTION_MISMATCH", "Confirmed plan changed");
	if (plan.status === "prepared" && plan.expired)
		throw new RevertPlannerError("EXPIRED", "Confirmed plan expired; load a fresh preview");
	const expectedKind = {
		revert_files: "revert",
		rollback_to_block: "rollback_to_block",
		edit_and_regenerate: "rollback_to_block",
		delete_tool_block: "history_delete",
	}[input.action];
	if (plan.kind !== expectedKind)
		throw new RevertPlannerError(
			"ACTION_MISMATCH",
			"Confirmed action does not match the prepared plan",
		);
	// Consent and immutable entrypoint validation precede any interruption.
	await transactions.validateHttpAction({ principal, narratorId, planId, ...input, signal });
	const { acquireNarratorRevertAdmission } = await import("./narrator-session");
	const release =
		plan.status === "prepared"
			? await acquireNarratorRevertAdmission(narratorId, { signal, interrupt: true })
			: () => {};
	let execution: ReturnType<RevertTransactionService["execute"]>;
	try {
		const admissionPlan = await plans.getSummary(owner, planId, { signal });
		if (admissionPlan.status === "prepared" && admissionPlan.expired)
			throw new RevertPlannerError("EXPIRED", "Confirmed plan expired; load a fresh preview");
		execution = transactions.execute({ principal, narratorId, planId, ...input, signal });
	} catch (error) {
		release();
		throw error;
	}
	let refreshFailed = false;
	const refresh = (work: () => void) => {
		try {
			work();
		} catch (error) {
			refreshFailed = true;
			logger.error("Committed revert notification failed", { error: String(error) });
		}
	};
	const settled = execution.whenSettled
		.then(async (outcome) => {
			if (
				outcome.status !== "committed" &&
				!outcome.files.some((file) => file.status === "applied" || file.status === "unknown")
			)
				return;
			if (outcome.historyResult?.canvasRequestsChanged) refresh(notifyHumanAttentionChanged);
			if (outcome.historyResult?.affectedQuestionIds?.length) {
				try {
					const { notifyQuestionHistoryChanged } = await import("./narrator-question-service");
					await notifyQuestionHistoryChanged(narratorId, outcome.historyResult.affectedQuestionIds);
				} catch (error) {
					refreshFailed = true;
					logger.error("Committed question history refresh failed", { error: String(error) });
				}
			}
			for (const path of outcome.worktreePaths ?? [])
				refresh(() => invalidateWorkspaceTreeCache(path));
			const affected = new Set(outcome.historyResult?.affectedNarratorIds ?? []);
			for (const id of affected)
				refresh(() => resetActiveUpstreamSession(id, { persistedIdentityCleared: true }));
			// The fixed root also refreshes for file-only operations and terminal retries.
			affected.add(narratorId);
			// Senders of removed deliveries only gain a message version; their upstream
			// conversation is untouched, so they reload without a session reset.
			for (const id of outcome.historyResult?.refreshedNarratorIds ?? []) affected.add(id);
			for (const id of affected)
				refresh(() => broadcastToNarrator(id, { type: "full_reload", narratorId: id }));
		})
		.finally(release);
	void settled.catch((error) =>
		logger.error("Revert settlement or post-commit refresh failed", { error: String(error) }),
	);
	const outcome = await execution.result;
	if (!outcome.settling) await settled;
	const { historyResult: _historyResult, worktreePaths: _worktreePaths, ...response } = outcome;
	return refreshFailed && response.status === "committed"
		? { ...response, reason: response.reason ?? "POST_COMMIT_REFRESH_FAILED" }
		: response;
}

/**
 * How many elements a message's body has, and the type and id of element `index`: the body
 * as readers read it (`narrator-bodies.ts`), measured before it is read and parsed only
 * within the HTTP thread's budget. A null count when it exceeds the budget or is no JSON.
 */
function boundaryElement(
	messageId: string,
	index: number,
): { blockCount: number | null; blockType: string | null; toolUseId: string | null } {
	const text = boundedStoredBody(messageId, FILE_CHANGE_LIMITS.summaryBytes);
	let body: unknown;
	try {
		body = text === undefined ? undefined : JSON.parse(text);
	} catch {
		body = undefined;
	}
	if (body === undefined) return { blockCount: null, blockType: null, toolUseId: null };
	const elements = Array.isArray(body) ? body : [];
	const element = elements[index] as { type?: unknown; id?: unknown } | null | undefined;
	return {
		blockCount: elements.length,
		blockType: typeof element?.type === "string" ? element.type : null,
		toolUseId: typeof element?.id === "string" ? element.id : null,
	};
}
