import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { WorktreeEntry, WorktreeRemovalPlan } from "@shared/narrator-worktrees";
import { localPathSemantics as paths } from "../lib/agent/execution/path-semantics";
import { AppError } from "../lib/errors";
import type { WorktreeRetirementInspection } from "./narrator-worktree-service";
import type { LifecycleTarget } from "./worktree-lifecycle-guard";

export function removalFingerprint(value: unknown) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function removalChanged(plan?: WorktreeRemovalPlan): never {
	throw new AppError(
		"Worktree or expected loss changed; refresh the removal plan",
		409,
		"WORKTREE_REMOVAL_CHANGED",
		undefined,
		plan ? { plan } : undefined,
	);
}

/** ENOENT alone proves absence. A link, an inaccessible path or a regular file is not a missing checkout. */
export async function removalDirectory(path: string) {
	const node = await lstat(path, { bigint: true }).catch((cause) => {
		if (cause.code === "ENOENT") return null;
		throw new AppError(
			`Cannot verify worktree directory (${cause.code ?? "stat"})`,
			409,
			"WORKTREE_REMOVAL_STATUS_UNAVAILABLE",
		);
	});
	if (node && !node.isDirectory()) removalChanged();
	return node;
}

/** Stable checkout evidence is independent of what a person agreed to discard. */
export async function removalIdentity(path: string, entry: WorktreeEntry | null) {
	const root = await removalDirectory(path);
	let existing = path;
	let parent = root;
	for (let depth = 0; !parent && depth < 64; depth++) {
		existing = dirname(existing);
		parent = await removalDirectory(existing);
	}
	if (!parent || !paths.equals(await realpath(existing), existing)) removalChanged();
	const admin = root && entry ? await lstat(join(path, ".git"), { bigint: true }) : null;
	if (admin && !admin.isFile()) removalChanged();
	return {
		mode: !entry ? "rows" : root ? "remove" : "prune",
		identity: removalFingerprint([
			path,
			existing,
			`${parent.dev}:${parent.ino}:${parent.birthtimeNs}`,
			admin && `${admin.dev}:${admin.ino}:${admin.birthtimeNs}`,
			entry?.head,
			entry?.branch,
			entry?.detached,
			entry?.locked,
			entry?.prunable,
		]),
	};
}

/** Persist compact identity and loss evidence, never file contents or a permission ticket. */
export async function removalEvidence(
	path: string,
	entry: WorktreeEntry | null,
	lossDigest?: string,
) {
	return JSON.stringify({ ...(await removalIdentity(path, entry)), lossDigest });
}

/** Only a verified linked checkout gets the narrower, directional cwd test. */
export function removalTargetClaims(
	plan: WorktreeRemovalPlan,
	inspection: WorktreeRetirementInspection,
): LifecycleTarget {
	const { registration, dependentPaths } = inspection;
	const moving = plan.dependents.flatMap(({ id, workspaceRevision }) =>
		workspaceRevision === undefined
			? []
			: (dependentPaths?.get(id) ?? []).map((path) => ({ id, revision: workspaceRevision, path })),
	);
	return {
		deviceId: "local",
		path: plan.worktree.path,
		retiringCreateRequestId: registration?.createRequestId,
		retirement: {
			linkedCheckout: plan.worktree.mode !== "rows",
			owner: registration?.repositoryKey
				? {
						id: registration.id,
						repositoryKey: registration.repositoryKey,
						state: registration.state,
					}
				: undefined,
			moving,
		},
	};
}

export function automaticRemovalEligible(
	plan: WorktreeRemovalPlan,
	kind: "standalone" | "team" | "settle",
) {
	const { worktree, inventory } = plan;
	return (
		plan.status === "ready" &&
		worktree.registered &&
		worktree.state === "ready" &&
		worktree.mode !== "rows" &&
		!worktree.unfinishedTeamItem &&
		(kind !== "standalone" || worktree.ownedByRequester === true) &&
		!plan.confirmations.length &&
		!worktree.dirty &&
		worktree.dirtyExact &&
		worktree.unreachableCommits === 0 &&
		!worktree.ignoredCount &&
		!worktree.hiddenCount &&
		!inventory.terminals &&
		!inventory.backgroundTasks &&
		!inventory.browserSessions &&
		!inventory.containers &&
		!inventory.volumeSnapshots &&
		!plan.dependents.some((d) => kind !== "settle" || d.kind !== "subagent" || d.running)
	);
}
