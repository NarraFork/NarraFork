/** Git facts belong to a device/worktree, not a narrator. */
export type GitWorkspaceState =
	| "ready"
	| "not_git"
	| "missing_directory"
	| "git_unavailable"
	| "access_denied"
	| "device_offline"
	| "unsupported";

/**
 * A refusal the server can name, so a client need not guess why management is blocked.
 *
 * `code` selects the explanation the UI shows. `rulePath` is present only when the caller may
 * see it (the rule lives inside the working tree, so it is withheld exactly like the path of a
 * working tree this caller must not learn).
 */
export interface GitWorkspaceDenial {
	code: "directory_rule";
	rulePath?: string;
}

export interface GitWorkspace {
	workspaceKey: string | null;
	repositoryKey: string | null;
	deviceId: string;
	cwd: string;
	rootPath: string | null;
	state: GitWorkspaceState;
	/** Lightweight cached HEAD label; never used to authorize Git operations. */
	branch?: string | null;
	capabilities: { read: boolean; write: boolean };
	reason?: string;
	denial?: GitWorkspaceDenial;
	narratorId?: string;
	projectId?: string;
}

/** Authorized display snapshot delivered together with narrator detail. */
export interface GitWorkspaceSummary {
	workspace: GitWorkspace;
	branch: string | null;
	revision: number;
}
