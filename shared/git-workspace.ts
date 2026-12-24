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
 * `code` selects the explanation the UI shows. Everything else says which rule it is and where
 * it is set, and is present only for the narrator's owner or an administrator: the rule's path
 * gives away the working tree's own path, which is withheld from every other caller.
 */
export interface GitWorkspaceDenial {
	code: "directory_rule";
	rulePath?: string;
	/** `narrator` is this narrator's own rule; `parent` one it inherits from its policy source. */
	source?: "narrator" | "parent" | "project" | "global";
	/** The project holding the rule, when `source` is `project`. */
	projectId?: string;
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
