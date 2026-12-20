import { dirname, join } from "node:path";
import type { WorktreeRemovalPlan } from "@shared/narrator-worktrees";
import { localPathSemantics as paths } from "../lib/agent/execution/path-semantics";
import { AppError } from "../lib/errors";
import { automaticRemovalEligible, removalChanged } from "./worktree-removal-plan";

/** Only the server may turn an opaque team item into the concrete resource being authorized. */
export async function prepareWorktreeRemovalDecision({
	narratorId,
	userId,
	toolName,
	input,
	locale,
	signal = new AbortController().signal,
}: {
	narratorId: string;
	userId: string;
	toolName: string;
	input: Record<string, unknown>;
	locale?: "zh-CN" | "en";
	signal?: AbortSignal;
}) {
	const team = toolName === "Team" && input.action === "cleanup";
	if (!team && (toolName !== "RemoveWorktree" || input.preview === true)) removalChanged();
	const { workspaceContextService } = await import("./workspace-context-service");
	const workspace = await workspaceContextService.get(narratorId);
	if (
		!userId ||
		workspace.deviceId !== "local" ||
		!workspace.git?.workspaceKey ||
		!workspace.git.rootPath
	)
		throw new AppError(
			"A local Git workspace and authenticated actor are required",
			403,
			"WORKTREE_REMOVAL_UNSUPPORTED",
		);
	const binding = team
		? (await import("./teams/work-items")).resolveTeamCleanupTarget(
				narratorId,
				String(input.item ?? ""),
			)
		: undefined;
	const path = binding?.path ?? input.path;
	if (
		typeof path !== "string" ||
		!paths.isAbsolute(path) ||
		paths.normalize(path) !== path ||
		!paths.contains(workspace.git.rootPath, path) ||
		paths.contains(path, workspace.cwd)
	)
		throw new AppError(
			"Switch to the main checkout and select a linked worktree",
			409,
			"WORKTREE_REMOVAL_BUSY",
		);
	const { isAdminUser } = await import("../lib/agent/tools/admin-common");
	const { narratorWorktreeService } = await import("./narrator-worktree-runtime");
	const plan = await narratorWorktreeService.planRemoval(
		{ userId, isAdmin: await isAdminUser(userId) },
		narratorId,
		{ workspaceKey: workspace.git.workspaceKey, path },
		signal,
	);
	if (!plan.digest || plan.expectedRevision !== workspace.revision || path !== plan.worktree.path)
		removalChanged();
	if (binding) {
		const { assertTeamCleanupTarget, matchesCleanupTarget } = await import("./teams/work-items");
		assertTeamCleanupTarget(binding);
		if (
			!matchesCleanupTarget(plan, binding) ||
			binding.repositoryKey !== workspace.git.repositoryKey
		)
			removalChanged();
	}
	const tree = plan.worktree;
	const refusal = agentRemovalRefusal(plan, team);
	const force = plan.confirmations.includes("force");
	if (refusal) throw refusal;
	if (team && force) {
		const loss = {
			head: tree.head,
			dirtyFileCount: tree.dirtyFileCount,
			unreachableCommits: tree.unreachableCommits,
			digest: plan.digest,
		};
		const confirmed = input.confirmedLoss as Record<string, unknown> | undefined;
		if (
			input.force !== true ||
			!confirmed ||
			Object.entries(loss).some(([key, value]) => confirmed[key] !== value)
		)
			throw new AppError(
				`Confirm the exact loss with the user before retrying Team cleanup. loss=${JSON.stringify(loss)}`,
				409,
				"WORKTREE_REMOVAL_FORCE_REQUIRED",
				undefined,
				{ loss },
			);
	} else if (input.force || input.confirmedLoss) removalChanged();
	const managedRoot = join(workspace.git.rootPath, ".worktrees");
	return {
		path,
		digest: plan.digest,
		autoEligible: automaticRemovalEligible(plan, team ? "team" : "standalone"),
		managedRoot: paths.equals(dirname(path), managedRoot) ? managedRoot : undefined,
		reason:
			locale === "zh-CN"
				? `删除工作树 ${JSON.stringify(path)}：未提交 ${tree.dirtyFileCount} 项，游离提交 ${tree.unreachableCommits} 个，迁移 ${plan.dependents.length} 个会话；保留分支。`
				: `${JSON.stringify(path)} · ${tree.dirtyFileCount} uncommitted, ${tree.unreachableCommits} unreachable commits, ${plan.dependents.length} sessions to relocate; branch kept`,
	};
}
/** The tool can only narrow the UI's policy. Rechecked on the service's locked plan. */
export function agentRemovalRefusal(plan: WorktreeRemovalPlan, team = false): AppError | undefined {
	const { worktree, inventory } = plan;
	const blocker = plan.blockers[0];
	if (blocker)
		return new AppError(
			`Removal blocked (${blocker.code}); inspect the worktree dialog.`,
			409,
			blocker.code,
		);
	if (worktree.unfinishedTeamItem)
		return new AppError(
			"An unfinished team work item owns this checkout. Finish or cancel it before using Team cleanup.",
			409,
			"TEAM_WORK_ITEM_NOT_FINISHED",
		);
	if (plan.confirmations.includes("ignored"))
		return new AppError(
			"Ignored or hidden files require confirmation in the worktree dialog",
			409,
			"WORKTREE_REMOVAL_IGNORED_CONFIRMATION_REQUIRED",
		);
	if (!team && plan.confirmations.includes("force"))
		return new AppError(
			"Save uncommitted files or unreachable commits before removal.",
			409,
			"WORKTREE_REMOVAL_FORCE_REQUIRED",
		);
	if (
		!worktree.registered ||
		worktree.state !== "ready" ||
		worktree.mode === "rows" ||
		plan.confirmations.some((c) => !team || c !== "force")
	)
		return new AppError(
			"Only a ready, registered Git worktree can be retired here. Inspect this entry in the worktree dialog.",
			409,
			"WORKTREE_REMOVAL_REVIEW_REQUIRED",
		);
	if (
		inventory.backgroundTasks ||
		inventory.terminals ||
		inventory.browserSessions ||
		plan.dependents.some((d) => d.kind === "self")
	)
		return new AppError(
			"Switch out of the checkout and close its running tasks, terminals and browsers before removal.",
			409,
			"WORKTREE_REMOVAL_BUSY",
		);
}
