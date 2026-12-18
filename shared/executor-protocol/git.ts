/**
 * Git (`git.status`, `git.diff`, `git.workspace`), defined once for NarraFork and
 * the executor.
 *
 * `git.workspace` is the structured, shell-free Git management call: one method,
 * many operations, each gated by the feature that introduced it. The executor
 * checks `expectedRoot` on every operation except probe and refuses operations an
 * older build does not know, per operation rather than per workspace.
 */
import { z } from "zod";
import { protocolType } from "./registry";

/** Structured, bounded, cancellable Git management (`git.workspace`). */
export const FEATURE_GIT_WORKSPACE_V1 = "git.workspace.v1";
/** The `watch` operation: bounded, metadata-only workspace fingerprints. */
export const FEATURE_GIT_WORKSPACE_WATCH_V1 = "git.workspace.watch.v1";
/**
 * `status` scans status only (no line statistics) and stops early at the byte
 * budget or 10,000 complete records; older executors may compute numstat.
 */
export const FEATURE_GIT_WORKSPACE_STATUS_V1 = "git.workspace.status.v1";
/** The independent, bounded `lineStats` read operation. */
export const FEATURE_GIT_LINE_STATS_V1 = "git.workspace.line-stats.v1";
/**
 * Read-only `commitDetail` and `commitDiff`: they read only the object database,
 * never the working tree. maxBytes includes metadata and JSON escaping; commitDiff
 * reports outputs.fileStatus = ok / not_found / too_large / invalid, and
 * outputs.found = 0 only for a missing commit. Historical file names must be UTF-8.
 */
export const FEATURE_GIT_COMMIT_PREVIEW_V1 = "git.workspace.commit-preview.v1";
/**
 * The read-only `branches` operation: raw `for-each-ref` and `worktree list`
 * output in `outputs`, parsed by NarraFork, so it stays a pure read.
 */
export const FEATURE_GIT_BRANCHES_V1 = "git.workspace.branches.v1";
/**
 * The `checkout` write operation: switch to a local branch, create one from a start
 * point, or track a remote branch. Runs under the repository write lock.
 */
export const FEATURE_GIT_BRANCH_SWITCH_V1 = "git.workspace.branch-switch.v1";
/**
 * The `push` and `fetch` write operations. Both run external programs (credential
 * helpers, hooks), so an executor started with --disable-shell refuses them. There
 * is no force push: a non-fast-forward is reported, never overridden.
 */
export const FEATURE_GIT_REMOTE_SYNC_V1 = "git.workspace.remote-sync.v1";

export const GIT_FEATURES = {
	FeatureGitWorkspaceV1: FEATURE_GIT_WORKSPACE_V1,
	FeatureGitWorkspaceWatchV1: FEATURE_GIT_WORKSPACE_WATCH_V1,
	FeatureGitWorkspaceStatusV1: FEATURE_GIT_WORKSPACE_STATUS_V1,
	FeatureGitLineStatsV1: FEATURE_GIT_LINE_STATS_V1,
	FeatureGitCommitPreviewV1: FEATURE_GIT_COMMIT_PREVIEW_V1,
	FeatureGitBranchesV1: FEATURE_GIT_BRANCHES_V1,
	FeatureGitBranchSwitchV1: FEATURE_GIT_BRANCH_SWITCH_V1,
	FeatureGitRemoteSyncV1: FEATURE_GIT_REMOTE_SYNC_V1,
} as const;

export const GitCwdParams = protocolType(
	"GitCwdParams",
	z.object({ cwd: z.string() }).describe("Parameters of git.status."),
);

export const GitStatusResult = protocolType(
	"GitStatusResult",
	z.object({ stdout: z.string().describe("`git status --porcelain` output.") }),
);

export const GitDiffParams = protocolType(
	"GitDiffParams",
	z.object({
		cwd: z.string(),
		args: z
			.array(z.string())
			.optional()
			.describe("Extra `git diff` arguments, checked by the executor."),
		maxBytes: z.number().int().optional().describe("Absent means 2 MiB."),
	}),
);

export const GitDiffResult = protocolType(
	"GitDiffResult",
	z.object({ stdout: z.string(), truncated: z.boolean() }),
);

export const GitWorkspaceRequest = protocolType(
	"GitWorkspaceRequest",
	z.object({
		cwd: z.string(),
		operation: z.enum([
			"probe",
			"watch",
			"status",
			"lineStats",
			"diff",
			"fullDiff",
			"stage",
			"unstage",
			"commit",
			"discard",
			"log",
			"stashList",
			"stashPush",
			"stashPop",
			"stashDrop",
			"reset",
			"commitDetail",
			"commitDiff",
			"branches",
			"checkout",
			"push",
			"fetch",
		]),
		expectedRoot: z
			.string()
			.optional()
			.describe("Required on every operation but probe; checked again on the executor's machine."),
		files: z.array(z.string()).optional(),
		all: z.boolean().optional(),
		staged: z.boolean().optional(),
		message: z.string().optional(),
		identity: z.record(z.string(), z.string()).optional(),
		limit: z.number().int().optional(),
		skip: z.number().int().optional(),
		branch: z
			.string()
			.optional()
			.describe("log: revision to walk. checkout: existing local branch, or the ref to track."),
		create: z
			.boolean()
			.optional()
			.describe("checkout: create branch instead of switching to an existing one."),
		startPoint: z
			.string()
			.optional()
			.describe("checkout with create: revision the new branch starts from; defaults to HEAD."),
		remote: z
			.string()
			.optional()
			.describe("push/fetch: configured remote name; an unknown one is rejected."),
		setUpstream: z
			.boolean()
			.optional()
			.describe("push: pass --set-upstream for a branch without an upstream."),
		prune: z
			.boolean()
			.optional()
			.describe("fetch: pass --prune to drop remote-tracking refs the remote no longer has."),
		index: z.number().int().optional(),
		target: z.string().optional(),
		mode: z.enum(["soft", "hard"]).optional(),
		commit: z.string().optional().describe("commitDetail/commitDiff: full commit SHA."),
		path: z
			.string()
			.optional()
			.describe(
				"commitDiff: historical repo-relative path. Not files, which are checked against the current filesystem.",
			),
		oldPath: z.string().optional(),
		maxBytes: z.number().int().optional(),
		timeoutMs: z.number().int().optional(),
	}),
);

export const GitLineStatsFile = protocolType(
	"GitLineStatsFile",
	z.object({
		path: z.string(),
		stagedLinesAdded: z.number().int().optional(),
		stagedLinesRemoved: z.number().int().optional(),
		unstagedLinesAdded: z.number().int().optional(),
		unstagedLinesRemoved: z.number().int().optional(),
		complete: z.boolean().describe("False when this file could not be measured completely."),
	}),
);

export const GitLineStats = protocolType(
	"GitLineStats",
	z
		.object({
			files: z.array(GitLineStatsFile),
			linesAdded: z
				.number()
				.int()
				.describe(
					"Sum of measured staged, unstaged and untracked changes, not the net diff against HEAD.",
				),
			linesRemoved: z.number().int(),
			complete: z
				.boolean()
				.describe("False means the totals are partial, not a complete measurement of zero."),
		})
		.describe("Working-tree line statistics; never part of the lightweight status scan."),
);

export const GitWorkspaceResult = protocolType(
	"GitWorkspaceResult",
	z.object({
		state: z
			.enum([
				"ready",
				"not_git",
				"missing_directory",
				"git_unavailable",
				"access_denied",
				"unsupported",
			])
			.optional(),
		rootPath: z.string().optional(),
		repositoryPath: z.string().optional(),
		branch: z
			.string()
			.nullable()
			.optional()
			.describe("probe: HEAD label; older executors may omit it."),
		reason: z.string().optional(),
		stdout: z.string().optional(),
		outputs: z
			.record(z.string(), z.string())
			.optional()
			.describe(
				'Named bounded raw Git outputs (porcelain and numstat are NUL-delimited). watch returns SHA-256 worktree/index/head/stash fingerprints; uncertainWorktree="true" means the worktree data must be invalidated on every poll, and a truncated watch result invalidates every category.',
			),
		truncated: z.boolean().optional(),
		lineStats: GitLineStats.optional(),
		totalFilesExact: z
			.boolean()
			.optional()
			.describe("Status counts are exact only when the whole porcelain stream was scanned."),
		hasConflicts: z.boolean().optional(),
	}),
);

export const GIT_METHODS = {
	"git.status": { goName: "MethodGitStatus", params: GitCwdParams, result: GitStatusResult },
	"git.diff": { goName: "MethodGitDiff", params: GitDiffParams, result: GitDiffResult },
	"git.workspace": {
		goName: "MethodGitWorkspace",
		params: GitWorkspaceRequest,
		result: GitWorkspaceResult,
	},
} as const;

export const GIT_TYPES = [
	GitCwdParams,
	GitStatusResult,
	GitDiffParams,
	GitDiffResult,
	GitWorkspaceRequest,
	GitLineStatsFile,
	GitLineStats,
	GitWorkspaceResult,
] as const;

export type GitCwdParams = z.infer<typeof GitCwdParams>;
export type GitStatusResult = z.infer<typeof GitStatusResult>;
export type GitDiffParams = z.infer<typeof GitDiffParams>;
export type GitDiffResult = z.infer<typeof GitDiffResult>;
export type GitWorkspaceRequest = z.infer<typeof GitWorkspaceRequest>;
export type GitWorkspaceOperation = GitWorkspaceRequest["operation"];
export type GitLineStatsFile = z.infer<typeof GitLineStatsFile>;
export type GitLineStats = z.infer<typeof GitLineStats>;
export type GitWorkspaceResult = z.infer<typeof GitWorkspaceResult>;
