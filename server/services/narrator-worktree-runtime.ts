import { join } from "node:path";
import { eq } from "drizzle-orm";
import { activeDatabaseBackend } from "../db";
import { readQuery } from "../db/worker-read";
import { isAdminUser } from "../lib/agent/tools/admin-common";
import type { ToolContext } from "../lib/agent/types";
import { AppError } from "../lib/errors";
import { narraforkDir, settings } from "../lib/settings";
import {
	authorizeGitDestinationForPrincipal,
	authorizeGitTargetForPrincipal,
	authorizeGitWorktreeRemovalForPrincipal,
} from "./git-workspace-access";
import type { NarratorPrincipal } from "./narrator-acl";
import { loadNarratorForAccess, resolveAclRootId } from "./narrator-acl";
import { FileWorktreeJournal } from "./narrator-worktree-journal";
import { unknownWorktreeScope } from "./narrator-worktree-resource-store";
import { narratorWorktreeResourceRegistry } from "./narrator-worktree-resources";
import { createWorktreeRetirementPorts } from "./narrator-worktree-retirement";
import { NarratorWorktreeService } from "./narrator-worktree-service";
import { withWorkspaceRepositoryLock, workspaceContextService } from "./workspace-context-service";

/**
 * Authorized worktree target for one narrator.
 *
 * Always require a live checkout, never `authorizeList`'s metadata-only recovery.
 * Only the retirement port may request a grant bound to one linked worktree.
 */
async function resolveWorktreeAuthorization(
	principal: NarratorPrincipal,
	narratorId: string,
	need: "read" | "write" | { removalPath: string },
	signal: AbortSignal,
) {
	if (activeDatabaseBackend !== "sqlite")
		throw new AppError(
			"Worktree resource adapter unavailable",
			503,
			"WORKTREE_RESOURCE_BACKEND_UNAVAILABLE",
		);
	const target =
		typeof need === "string"
			? await authorizeGitTargetForPrincipal(principal, { narratorId }, need, signal)
			: await authorizeGitWorktreeRemovalForPrincipal(
					principal,
					narratorId,
					need.removalPath,
					signal,
				);
	const source = await loadNarratorForAccess(narratorId, principal, "read");
	const rootId = await resolveAclRootId(source);
	if (!rootId) return { ...target, resourceScope: unknownWorktreeScope };
	const root = await loadNarratorForAccess(rootId, principal, "read");
	signal.throwIfAborted();
	// Resolver contextProjectId is explicit provenance, not cwd/repository proximity.
	return {
		...target,
		resourceScope: root.ownerUserId
			? {
					scopeKind: target.contextProjectId ? ("project" as const) : ("standalone" as const),
					scopeProjectId: target.contextProjectId ?? null,
					scopeOwnerUserId: root.ownerUserId,
				}
			: unknownWorktreeScope,
	};
}

/** Real production adapters; fixture tests deliberately import only the pure service. */
export const narratorWorktreeService = new NarratorWorktreeService<NarratorPrincipal>({
	authorizeList: (principal, narratorId, _need, signal) =>
		authorizeGitTargetForPrincipal(principal, { narratorId }, "read", signal, false, true),
	authorize: (principal, narratorId, need, signal) =>
		resolveWorktreeAuthorization(principal, narratorId, need, signal),
	authorizeRemoval: (principal, narratorId, removalPath, signal) =>
		resolveWorktreeAuthorization(principal, narratorId, { removalPath }, signal),
	retirement: createWorktreeRetirementPorts(),
	trustedArtifacts(repositoryKey) {
		const paths = settings.workspace.worktreeDisposableFiles?.[repositoryKey];
		// Operator config only. A typo never relaxes the removal policy.
		if (!Array.isArray(paths) || paths.length > 1024) return;
		let bytes = 0;
		for (const path of paths) {
			if (typeof path !== "string" || !path || path.length > 4096) return;
			bytes += Buffer.byteLength(path);
			if (bytes > 64 * 1024) return;
		}
		return new Set(paths);
	},
	authorizeDestination: async (principal, narratorId, source, destination, need, signal) => {
		const target = await authorizeGitDestinationForPrincipal(
			principal,
			narratorId,
			destination,
			need,
			signal,
		);
		if (
			target.workspace.repositoryKey !== source.workspace.repositoryKey ||
			target.workspace.deviceId !== source.workspace.deviceId ||
			target.backend?.runtimeGeneration !== source.backend?.runtimeGeneration
		)
			throw new AppError(
				"Destination authorization identity changed",
				409,
				"GIT_WORKSPACE_CHANGED",
			);
	},
	withRevision: (narratorId, revision, action) =>
		workspaceContextService.withRevision(narratorId, revision, undefined, async (context) => {
			if (context.deviceId !== "local" || !context.capabilities.switchDirectory)
				throw new AppError(
					"Only ordinary local primary narrators support worktree creation",
					409,
					"WORKTREE_UNSUPPORTED",
				);
			return action();
		}),
	principalKey: (principal) => principal.userId,
	withRepositoryLock: withWorkspaceRepositoryLock,
	// Keep the legacy namespace immutable for its one-time protection import.
	journal: new FileWorktreeJournal(
		join(narraforkDir, "worktree-requests-v2"),
		join(narraforkDir, "worktree-requests"),
	),
	resources: narratorWorktreeResourceRegistry,
	generateBranchName: async (principal, narratorId, requirement, signal) => {
		const [{ summaryGenerate }, { db }, { narrators }] = await Promise.all([
			import("../lib/agent"),
			import("../db"),
			import("../db/schema"),
		]);
		const row = await readQuery(
			db.query.narrators.findFirst({
				where: eq(narrators.id, narratorId),
				columns: { title: true },
			}),
			{ executionPolicy: "worker-required", maxRows: 1, signal },
		);
		const result = await summaryGenerate(
			(requirement ?? row?.title ?? "new worktree task").slice(0, 2000),
			"Return only one short lowercase ASCII kebab-case Git branch slug (1-48 characters, letters/digits/hyphens), describing this task. No prefix, quotes, markdown or explanation.",
			{ narratorId, userId: principal.userId, kind: "internal" },
			signal,
			undefined,
			undefined,
			64,
			false,
		);
		if (result.outputTruncated) throw new Error("Branch-name output was truncated");
		return result.text;
	},
});

/** Actor is supplied by the authenticated loop, never by tool input. */
export async function narratorWorktreePrincipalForTool(
	ctx: ToolContext,
): Promise<NarratorPrincipal> {
	if (!ctx.userId)
		throw new AppError("An authenticated actor is required", 403, "WORKTREE_ACTOR_REQUIRED");
	return { userId: ctx.userId, isAdmin: await isAdminUser(ctx.userId) };
}
