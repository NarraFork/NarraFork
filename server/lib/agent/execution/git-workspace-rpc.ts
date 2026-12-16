/**
 * Shell-free Git management (`git.workspace`). Its request, result and feature
 * names are defined once in shared/executor-protocol, which also generates the
 * executor's Go types; the limits below are NarraFork's own call settings.
 */
export {
	FEATURE_GIT_BRANCH_SWITCH_V1,
	FEATURE_GIT_BRANCHES_V1,
	FEATURE_GIT_COMMIT_PREVIEW_V1,
	FEATURE_GIT_LINE_STATS_V1,
	FEATURE_GIT_REMOTE_SYNC_V1,
	FEATURE_GIT_WORKSPACE_STATUS_V1,
	FEATURE_GIT_WORKSPACE_V1,
	FEATURE_GIT_WORKSPACE_WATCH_V1,
	type GitWorkspaceOperation,
	type GitWorkspaceRequest,
	type GitWorkspaceResult,
} from "@shared/executor-protocol";

export const GIT_WORKSPACE_TIMEOUT_MS = 30_000;
export const GIT_WORKSPACE_WRITE_TIMEOUT_MS = 120_000;
export const GIT_WORKSPACE_MAX_BYTES = 2 * 1024 * 1024;
export const GIT_WORKSPACE_AI_DIFF_BYTES = 100_000;
