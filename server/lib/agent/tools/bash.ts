import { backgroundTaskService } from "@server/services/background-task-service";
import { z } from "zod/v4";
import { AppError } from "../../errors";
import { resolveNarratorGitIdentityEnv } from "../../git-identity";
import { hotSafe } from "../../hot-safe";
import { generateShortId } from "../../id";
import { logger } from "../../logger";
import { getHome } from "../../platform";
import type { ExecHandle, ExecParams, ExecutionBackend } from "../execution/backend";
import { withDeviceParam } from "../execution/device-schema";
import { DurableServiceHandle, removeServiceArtifacts } from "../execution/durable-service";
import { resolveBackendPath, toolBaseCwd } from "../execution/path-resolve";
import { getToolBackend } from "../execution/tool-backend";
import {
	createOptionalExecutionTimeout,
	resolveOptionalExecutionTimeout,
} from "../execution-timeout";
import { BASH_TOOL_NAME } from "../tool-name";
import { truncateOutput } from "../truncate";
import type { ToolDefinition, ToolResult } from "../types";
import { createStreamDecoder } from "./encoding";
import {
	createInvalidWorkdirArgumentResult,
	createMissingWorkingDirectoryResult,
} from "./working-directory-recovery";

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_BACKGROUND_TIMEOUT_MS = 5 * 60 * 60 * 1000;
const MAX_TIMEOUT_MS = 86_400_000;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024; // 10 MB max in-memory output (foreground & background)
const LIVE_OUTPUT_INTERVAL_MS = 250;
const LIVE_OUTPUT_MAX_CHARS = 100_000;
const WATCHDOG_INTERVAL_MS = 15_000;
const LONG_RUNNING_THRESHOLD_MS = 60_000;

async function isExistingDirectory(
	backend: ExecutionBackend,
	candidate: string | null | undefined,
): Promise<boolean> {
	if (!candidate) return false;
	return (await backend.statFile(candidate))?.isDirectory === true;
}

async function firstExistingRecoveryCwd(
	backend: ExecutionBackend,
	candidates: Array<string | null | undefined>,
): Promise<string> {
	for (const candidate of candidates) {
		if (candidate && (await isExistingDirectory(backend, candidate))) return candidate;
	}
	return getHome();
}

export type { MissingWorkingDirectoryRecovery } from "./working-directory-recovery";
export {
	getMissingWorkingDirectoryRecovery,
	MISSING_WORKING_DIRECTORY_RECOVERY_KIND,
} from "./working-directory-recovery";
export { DEFAULT_BACKGROUND_TIMEOUT_MS, DEFAULT_TIMEOUT_MS };

/** Resolve the execution deadline for foreground/background Bash modes. */
export function resolveBashTimeoutMs(
	runInBackground: boolean | undefined,
	timeout?: number,
): number | undefined {
	if (runInBackground) {
		return resolveOptionalExecutionTimeout(timeout, DEFAULT_BACKGROUND_TIMEOUT_MS);
	}
	return Math.min(Math.max(timeout ?? DEFAULT_TIMEOUT_MS, 0), MAX_TIMEOUT_MS);
}

// --- Live timeout management ---
// Tracks running bash processes so the UI can update their timeout mid-execution.
// Pinned to globalThis via hotSafe so hot reloads don't lose references to
// running child processes (which would leave them as unkillable ghosts).

interface RunningBashEntry {
	timer: ReturnType<typeof setTimeout>;
	startedAt: number;
	timeoutMs: number;
	kill: () => void;
	setTimedOut: () => void;
	narratorId: string;
	detach?: () => Promise<DetachedBashProcess>;
}

export interface DetachedBashProcess {
	taskId: string;
	alias: string;
}

/** Adopt the existing execution; never dispatch the command a second time. */
export async function detachBashProcess(
	toolUseId: string,
	narratorId: string,
): Promise<DetachedBashProcess | null> {
	const entry = runningBashProcesses.get(toolUseId);
	if (!entry || entry.narratorId !== narratorId || !entry.detach) return null;
	return entry.detach();
}

/**
 * How long a foreground Bash waits for its process to exit after killing it. A
 * process that survives the kill (uninterruptible I/O, a lost exit event, a remote
 * device that stopped answering) must not hold the turn forever.
 */
let killSettleGraceMs = 15_000;

/** Test hook: shorten the post-kill grace period. */
export function setBashKillSettleGraceMsForTests(ms: number | undefined): void {
	killSettleGraceMs = ms ?? 15_000;
}

const runningBashProcesses = hotSafe(
	"narrafork:runningBashProcesses",
	() => new Map<string, RunningBashEntry>(),
);

/**
 * Kill all running bash processes spawned by the Bash tool.
 * Called during graceful shutdown to prevent ghost processes holding ports
 * (especially on Windows where child processes can outlive the parent).
 */
export async function killAllBashProcesses(
	options: { preserveAgents?: boolean } = {},
): Promise<void> {
	// Kill foreground bash processes
	const entries = [...runningBashProcesses.entries()];
	for (const [id, entry] of entries) {
		try {
			clearTimeout(entry.timer);
			entry.setTimedOut();
			entry.kill();
		} catch {
			// best effort — process may already be gone
		}
		runningBashProcesses.delete(id);
	}
	// A signal restart still owns its Agent runs; only shell processes need termination.
	await backgroundTaskService.killAll(options);
}

/**
 * Update the timeout of a running bash process.
 * Returns the new effective timeoutMs, or null if the toolUseId is not found.
 */
export function updateBashTimeout(toolUseId: string, newTimeoutMs: number): number | null {
	const entry = runningBashProcesses.get(toolUseId);
	if (!entry) return null;

	const clamped = Math.min(Math.max(newTimeoutMs, 1000), MAX_TIMEOUT_MS);
	clearTimeout(entry.timer);

	const elapsed = Date.now() - entry.startedAt;
	const remaining = Math.max(clamped - elapsed, 0);

	entry.timeoutMs = clamped;
	entry.timer = setTimeout(() => {
		entry.setTimedOut();
		entry.kill();
	}, remaining);

	return clamped;
}

/**
 * Tool name for shell execution — always "Bash", on every platform and shell
 * flavour. See `BASH_TOOL_NAME` in `../tool-name` for why the old
 * bash-vs-Shell rename was removed.
 *
 * Kept as a named export because most call sites read as shell-permission /
 * shell-analysis code; it is an alias of `BASH_TOOL_NAME`, not a second name.
 */
export const SHELL_TOOL_NAME = BASH_TOOL_NAME;

export const REVIEW_READ_ONLY_BASH_DESCRIPTION =
	"Review-only Bash: use synchronous commands only for local Git inspection. " +
	"The command must be a single local read-only git invocation (for example git status, git log, " +
	"git diff, git show, or git ls-files) — exactly one git command per call; chaining multiple " +
	"commands with &&, ;, or || is not allowed. You may pipe that git command's output through a " +
	"bounded read-only formatter such as head, tail, grep, rg, cat, wc, cut, sort, uniq, tr, " +
	"column, or nl. " +
	"Do not write files, change Git state, access remotes, use redirection, prefix the command " +
	"with environment variable assignments, run background/control operations, or invoke other " +
	"commands.";

interface BashExecution {
	start(
		signal: AbortSignal,
		options?: Pick<ExecParams, "durableService" | "backgroundSession" | "timeoutMs">,
	): Promise<ExecHandle>;
	cancelUndispatched(): void;
}

type BashStartContext = Pick<
	ToolContext,
	| "narratorId"
	| "signal"
	| "executionTarget"
	| "currentToolUseId"
	| "toolCallBinding"
	| "updateExecutionLease"
>;

/** Admission and lifetime are independent of the legacy attribution mutex and
 * tool/HTTP return. Even an unrecognized/read-only-looking command participates. */
async function prepareBashExecution(
	backend: ExecutionBackend,
	command: string,
	cwd: string,
	ctx: BashStartContext,
	env?: Record<string, string> | null,
): Promise<BashExecution> {
	const target = ctx.executionTarget;
	if (
		target &&
		(target.backendKind !== backend.kind ||
			target.deviceId !== backend.deviceId ||
			target.pathFlavor !== backend.pathFlavor ||
			target.runtimeGeneration !== backend.runtimeGeneration ||
			!backend.paths.equals(target.cwd, cwd))
	)
		throw new Error("Bash execution target does not match its frozen backend/cwd");
	ctx.signal.throwIfAborted();
	let started = false;
	return {
		async start(signal, options) {
			if (started) throw new Error("Bash execution was already dispatched");
			started = true;
			signal.throwIfAborted();
			// Execution admission remains independent of file history. Local Bash,
			// including background commands, does not open tree-capture windows.
			return backend.execCommand({
				command,
				cwd,
				signal,
				env: env ?? undefined,
				...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
				...(options?.durableService ? { durableService: options.durableService } : {}),
				...(options?.backgroundSession ? { backgroundSession: options.backgroundSession } : {}),
			});
		},
		cancelUndispatched() {
			// No observation resources are allocated before dispatch.
		},
	};
}

export const bashTool: ToolDefinition = {
	name: SHELL_TOOL_NAME,
	executionRouting: {
		kind: "single",
		resolve(input) {
			return {
				key: "primary",
				operation: typeof input.command === "string" ? "execute" : "control",
				...(typeof input.device === "string" ? { deviceId: input.device } : {}),
				...(typeof input.workdir === "string" ? { workdir: input.workdir } : {}),
			};
		},
	},
	description: `Executes a given bash command and returns its output.\n\nFor background commands, use background_kind:"service" with run_in_background:true for dev/preview/watch servers; use background_kind:"task" (the default) for builds/tests. Services keep the normal timeout unless explicitly overridden, and an unrequested exit (even exit 0) is reported as failure. To cancel an existing background task, use Stop({ type: "bash", id }); Bash only launches commands.\n\nThe working directory persists between commands, but shell state does not. The shell environment is initialized from the user's profile (bash or zsh).\n\nIMPORTANT: Avoid using this tool to run \`find\`, \`grep\`, \`cat\`, \`head\`, \`tail\`, \`sed\`, \`awk\`, or \`echo\` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user:\n\n - File search: Use Glob (NOT find or ls)\n - Content search: Use Grep (NOT grep or rg)\n - Read files: Use Read (NOT cat/head/tail)\n - Edit files: Use Edit (NOT sed/awk)\n - Write files: Use Write (NOT echo >/cat <<EOF)\n - Communication: Output text directly (NOT echo/printf)\n - Locate a symbol's definition: Use StructView mode=find (NOT grepping for \`function name\`, which also matches call sites, comments and strings)\n - Understand or read part of a LARGE file: Use StructView mode=report/outline, then mode=extract for the one symbol you need (NOT reading the whole file, and NOT sed/awk line slicing)\n - Rewrite a whole function/class or a line range: Use StructSed (NOT sed/awk, and NOT a Read-then-Write round trip)\nWhile the Bash tool can do similar things, it's better to use the built-in tools as they provide a better user experience and make it easier to review tool calls and give permission.\n\n# Instructions\n - If your command will create new directories or files, first use this tool to run \`ls\` to verify the parent directory exists and is the correct location.\n - Always quote file paths that contain spaces with double quotes in your command (e.g., cd "path with spaces/file.txt")\n - Try to maintain your current working directory throughout the session by using absolute paths and avoiding usage of \`cd\`. You may use \`cd\` if the User explicitly requests it.\n - You may specify an optional timeout in milliseconds (up to 600000ms / 10 minutes). By default, your command will timeout after 120000ms (2 minutes).\n - Write a clear, concise description of what your command does. For simple commands, keep it brief (5-10 words). For complex commands (piped commands, obscure flags, or anything hard to understand at a glance), include enough context so that the user can understand what your command will do.\n - When issuing multiple commands:\n  - Bash calls in the same turn run **sequentially by default**. Dependent commands (build → push → verify) must stay sequential: wait for the previous Bash result in a later turn, or chain them in one call with '&&'.\n  - Only when commands are truly independent may you set \`parallel: true\` on each Bash call so they can run in the same turn concurrently. Example: independent \`git status\` and \`git log\` may both set parallel:true. Never mark dependent commands parallel.\n  - Use ';' only when you need to run commands sequentially but don't care if earlier commands fail.\n  - DO NOT use newlines to separate commands (newlines are ok in quoted strings).\n - For git commands:\n  - Prefer to create a new commit rather than amending an existing commit.\n  - Before running destructive operations (e.g., git reset --hard, git push --force, git checkout --), consider whether there is a safer alternative that achieves the same goal. Only use destructive operations when they are truly the best approach.\n  - Never skip hooks (--no-verify) or bypass signing (--no-gpg-sign, -c commit.gpgsign=false) unless the user has explicitly asked for it. If a hook fails, investigate and fix the underlying issue.\n - Avoid unnecessary \`sleep\` commands:\n  - Do not sleep between commands that can run immediately — just run them.\n  - Do not retry failing commands in a sleep loop — diagnose the root cause or consider an alternative approach.\n  - If you must poll an external process, use a check command (e.g. \`gh run view\`) rather than sleeping first.\n  - If you must sleep, keep the duration short (1-5 seconds) to avoid blocking the user.\n\n\n# Committing changes with git\n\nOnly create commits when requested by the user. If unclear, ask first. When the user asks you to create a new git commit, follow these steps carefully:\n\nGit Safety Protocol:\n- NEVER update the git config\n- NEVER run destructive git commands (push --force, reset --hard, checkout ., restore ., clean -f, branch -D) unless the user explicitly requests these actions. Taking unauthorized destructive actions is unhelpful and can result in lost work, so it's best to ONLY run these commands when given direct instructions \n- NEVER skip hooks (--no-verify, --no-gpg-sign, etc) unless the user explicitly requests it\n- NEVER run force push to main/master, warn the user if they request it\n- CRITICAL: Always create NEW commits rather than amending, unless the user explicitly requests a git amend. When a pre-commit hook fails, the commit did NOT happen — so --amend would modify the PREVIOUS commit, which may result in destroying work or losing previous changes. Instead, after hook failure, fix the issue, re-stage, and create a NEW commit\n- When staging files, prefer adding specific files by name rather than using "git add -A" or "git add .", which can accidentally include sensitive files (.env, credentials) or large binaries\n- NEVER commit changes unless the user explicitly asks you to. It is VERY IMPORTANT to only commit when explicitly asked, otherwise the user will feel that you are being too proactive\n\n1. Gather context before drafting a message. The following checks are independent read-only git commands. Bash defaults to serial — run them in separate sequential calls, or set \`parallel: true\` on each only if you issue them in the same turn:\n  - Run a git status command to see all untracked files. IMPORTANT: Never use the -uall flag as it can cause memory issues on large repos.\n  - Run a git diff command to see both staged and unstaged changes that will be committed.\n  - Run a git log command to see recent commit messages, so that you can follow this repository's commit message style.\n2. Analyze all staged changes (both previously staged and newly added) and draft a commit message:\n  - Summarize the nature of the changes (eg. new feature, enhancement to an existing feature, bug fix, refactoring, test, docs, etc.). Ensure the message accurately reflects the changes and their purpose (i.e. "add" means a wholly new feature, "update" means an enhancement to an existing feature, "fix" means a bug fix, etc.).\n  - Do not commit files that likely contain secrets (.env, credentials.json, etc). Warn the user if they specifically request to commit those files\n  - Draft a concise (1-2 sentences) commit message that focuses on the "why" rather than the "what"\n  - Ensure it accurately reflects the changes and their purpose\n3. Run the following dependent steps sequentially, proceeding only after the previous step succeeds:\n   - Stage only the relevant files, including intended modifications and untracked files.\n   - Create the commit with the drafted message.\n   - Run git status after the commit completes to verify success.\n   Note: git status depends on the commit completing, so run it sequentially after the commit.\n4. If the commit fails due to pre-commit hook: fix the issue and create a NEW commit\n\nImportant notes:\n- You may use tools and subagents to understand, review, or edit code and run relevant tests before committing. Subagents may modify files; coordinate their editing scopes to avoid conflicting edits.\n- When agents share a working directory, reserve Git state-changing operations (including staging, committing, switching branches, stash, reset, rebase, merge, restore, and checkout) for the primary agent to execute serially with the required user authorization. Subagents must not perform these operations in the shared working directory; this does not prohibit them from editing code or running tests. Confirm relevant editing tasks have finished before staging and committing.\n- DO NOT push to the remote repository unless the user explicitly asks you to do so\n- IMPORTANT: Never use git commands with the -i flag (like git rebase -i or git add -i) since they require interactive input which is not supported.\n- IMPORTANT: Do not use --no-edit with git rebase commands, as the --no-edit flag is not a valid option for git rebase.\n- If there are no changes to commit (i.e., no untracked files and no modifications), do not create an empty commit\n- In order to ensure good formatting, ALWAYS pass the commit message via a HEREDOC, a la this example:\n<example>\ngit commit -m "$(cat <<'EOF'\n   Commit message here.\n   EOF\n   )"\n</example>\n\n# Creating pull requests\nUse the gh command via the Bash tool for ALL GitHub-related tasks including working with issues, pull requests, checks, and releases. If given a Github URL use the gh command to get the information needed.\n\nIMPORTANT: When the user asks you to create a pull request, follow these steps carefully:\n\n1. Understand the current state of the branch since it diverged from the main branch. The following checks are independent read-only git commands. Bash defaults to serial — run them in separate sequential calls, or set \`parallel: true\` on each only if you issue them in the same turn:\n   - Run a git status command to see all untracked files (never use -uall flag)\n   - Run a git diff command to see both staged and unstaged changes that will be committed\n   - Check if the current branch tracks a remote branch and is up to date with the remote, so you know if you need to push to the remote\n   - Run a git log command and \`git diff [base-branch]...HEAD\` to understand the full commit history for the current branch (from the time it diverged from the base branch)\n2. Analyze all changes that will be included in the pull request, making sure to look at all relevant commits (NOT just the latest commit, but ALL commits that will be included in the pull request!!!), and draft a pull request title and summary:\n   - Keep the PR title short (under 70 characters)\n   - Use the description/body for details, not the title\n3. Run the following dependent steps sequentially, proceeding only after the previous step succeeds:\n - Create new branch if needed\n   - Push to remote with -u flag if needed\n   - Create PR using gh pr create with the format below. Use a HEREDOC to pass the body to ensure correct formatting.\n<example>\ngh pr create --title "the pr title" --body "$(cat <<'EOF'\n## Summary\n<1-3 bullet points>\n\n## Test plan\n[Bulleted markdown checklist of TODOs for testing the pull request...]\nEOF\n)"\n</example>\n\nImportant:\n- You may use tools and subagents to understand, review, or edit the pull request changes and run relevant tests. Subagents may edit code in coordinated, non-conflicting scopes. Follow the shared-working-directory Git state coordination rules above; independent checks and non-conflicting editing tasks may run in parallel, but dependent Git and pull request steps must run sequentially.\n- Return the PR URL when you're done, so the user can see it\n\n# Other common operations\n- View comments on a Github PR: gh api repos/foo/bar/pulls/123/comments`,
	rawJsonSchema: withDeviceParam({
		type: "object",
		properties: {
			command: {
				description:
					"The non-empty command to execute. To cancel a background task, use Stop instead.",
				type: "string",
				minLength: 1,
			},
			timeout: {
				description:
					"Optional timeout in milliseconds. Foreground commands default to 120000ms and retain their foreground safety cap; background commands default to 5 hours when omitted, use 0 for no wall-clock limit, or accept any positive safe integer.",
				type: "number",
			},
			workdir: {
				description:
					"Working directory for the command. Defaults to the Current Working Directory from the system prompt — " +
					"do NOT cd to it manually. Use this parameter only when you need a *different* directory.",
				type: "string",
			},
			description: {
				description:
					'Clear, concise description of what this command does in active voice. Never use words like "complex" or "risk" in the description - just describe what it does.\n\nFor simple commands (git, npm, standard CLI tools), keep it brief (5-10 words):\n- ls → "List files in current directory"\n- git status → "Show working tree status"\n- npm install → "Install package dependencies"\n\nFor commands that are harder to parse at a glance (piped commands, obscure flags, etc.), add enough context to clarify what it does:\n- find . -name "*.tmp" -exec rm {} \\; → "Find and delete all .tmp files recursively"\n- git reset --hard origin/main → "Discard all local changes and match remote main"\n- curl -s url | jq \'.data[]\' → "Fetch JSON from URL and extract data array elements"',
				type: "string",
			},
			background_kind: {
				type: "string",
				enum: ["task", "service"],
				default: "task",
				description:
					"Background kind (default task). Use service for dev/preview/watch servers and task for build/test commands. Service requires run_in_background:true. Services keep the normal background timeout unless explicitly overridden; any unrequested exit is a failure.",
			},
			run_in_background: {
				description:
					'Set to true to run this command in the background. Returns immediately with a task ID. Completion notifies automatically. Watch({ type: "bash", id }) registers a non-blocking observation or retrieves a saved result.',
				type: "boolean",
			},
			strict_serial: {
				description:
					"Force this command to wait for every previous tool in the turn, even if parallel:true is set. Bash is already serial by default; prefer omitting parallel over setting this.",
				type: "boolean",
			},
			parallel: {
				description:
					"Opt in to parallel execution for this command. Default is false — consecutive Bash calls run sequentially. Set true only when this command is independent of every other tool call in the same turn (e.g. independent git status/log checks). Dependent commands must not set this; chain them with && or wait across turns instead.",
				type: "boolean",
			},
		},
		required: ["command"],
		additionalProperties: false,
	}),
	parameters: z.preprocess(
		(input, ctx) => {
			// Reject before object parsing strips unknown fields, even without command.
			if (input && typeof input === "object" && Object.hasOwn(input, "stop")) {
				ctx.addIssue({
					code: "custom",
					path: ["stop"],
					message: 'Bash no longer accepts stop. Use Stop({ type: "bash", id }) instead.',
				});
			}
			return input;
		},
		z
			.object({
				command: z
					.string()
					.refine((command) => command.trim().length > 0, "command must not be empty.")
					.describe(
						"The non-empty command to execute. To cancel a background task, use Stop instead.",
					),
				timeout: z
					.number()
					.optional()
					.describe(
						"Optional timeout in milliseconds. Foreground commands default to 120000ms; background commands default to 5 hours when omitted, use 0 for no wall-clock limit, or accept any positive safe integer.",
					),
				workdir: z
					.string()
					.optional()
					.describe(
						"Working directory for the command. Defaults to the Current Working Directory from the system prompt — " +
							"do NOT cd to it manually. Use this parameter only when you need a *different* directory.",
					),
				description: z
					.string()
					.optional()
					.describe(
						'Clear, concise description of what this command does in active voice. Never use words like "complex" or "risk" in the description - just describe what it does.',
					),
				background_kind: z
					.enum(["task", "service"])
					.optional()
					.describe(
						"Background kind (default task). Use service for dev/preview/watch, task for build/test. Service requires run_in_background:true; service does not disable the timeout.",
					),
				run_in_background: z
					.boolean()
					.optional()
					.describe(
						'Set to true to run this command in the background. Returns immediately with a task ID. Completion notifies automatically. Watch({ type: "bash", id }) registers a non-blocking observation or retrieves a saved result.',
					),
				strict_serial: z
					.boolean()
					.optional()
					.describe(
						"Force this command to wait for every previous tool in the turn, even if parallel:true is set. Bash is already serial by default; prefer omitting parallel over setting this.",
					),
				parallel: z
					.boolean()
					.optional()
					.describe(
						"Opt in to parallel execution for this command. Default is false — consecutive Bash calls run sequentially. Set true only when this command is independent of every other tool call in the same turn.",
					),
			})
			.superRefine((input, ctx) => {
				if (input.background_kind === "service" && input.run_in_background !== true) {
					ctx.addIssue({
						code: "custom",
						path: ["background_kind"],
						message: "service requires run_in_background:true.",
					});
				}
			})
			.overwrite((input) => ({ ...input, background_kind: input.background_kind ?? "task" })),
	),
	async execute(args, ctx): Promise<ToolResult> {
		ctx = {
			...ctx,
			executionTarget: ctx.executionTarget && Object.freeze({ ...ctx.executionTarget }),
		};
		const { command, timeout, workdir, description, run_in_background, background_kind, device } =
			args as {
				command?: string;
				timeout?: number;
				workdir?: string;
				description?: string;
				run_in_background?: boolean;
				background_kind?: "task" | "service";
				strict_serial?: boolean;
				parallel?: boolean;
				device?: string;
			};

		if (
			background_kind !== undefined &&
			background_kind !== "task" &&
			background_kind !== "service"
		) {
			return { output: "Invalid background_kind: expected task or service.", isError: true };
		}
		if (args && typeof args === "object" && Object.hasOwn(args, "stop")) {
			return {
				output: 'Bash no longer accepts stop. Use Stop({ type: "bash", id }) instead.',
				isError: true,
			};
		}
		if (background_kind === "service" && run_in_background !== true) {
			return { output: "background_kind service requires run_in_background:true.", isError: true };
		}

		if (typeof command !== "string" || !command.trim()) {
			return {
				output:
					"Provide a non-empty command to run. To cancel a background task, use Stop instead.",
				isError: true,
			};
		}

		let timeoutMs: number | undefined;
		try {
			timeoutMs = resolveBashTimeoutMs(run_in_background, timeout);
		} catch (error) {
			return {
				output: `Invalid timeout: ${error instanceof Error ? error.message : String(error)}`,
				isError: true,
			};
		}
		const backend = getToolBackend(ctx, device);
		// Resolve the working directory against the backend's base cwd (device
		// default cwd for remote, narrator cwd for local) using the backend's
		// path grammar.
		const base = toolBaseCwd(backend, ctx.cwd);
		const cwd = workdir ? resolveBackendPath(backend, base, workdir) : base;
		const title = description || command.slice(0, 80);

		// Only the local backend's cwd lives on this server's filesystem; a remote
		// device's cwd cannot be checked with the local fs (the executor validates
		// it and surfaces a clear error instead).
		if (backend.kind === "local" && !(await isExistingDirectory(backend, cwd))) {
			// A bad `workdir` argument only invalidates this one call. Report a plain
			// retryable error so the loop keeps running and the model can fix the path;
			// killing the narrator over the model's own typo (or a leaked-XML parse
			// artifact) loses the whole session for no reason.
			if (workdir && (await isExistingDirectory(backend, base))) {
				return createInvalidWorkdirArgumentResult({ missingCwd: cwd, baseCwd: base, title });
			}
			// The session's own working directory is gone (deleted worktree, unmounted
			// drive). Stop the loop rather than letting the model continue from an unknown
			// filesystem state; the structured metadata lets the session layer offer a
			// user-only recovery action afterward.
			return createMissingWorkingDirectoryResult({
				missingCwd: cwd,
				suggestedCwd: await firstExistingRecoveryCwd(backend, [
					base,
					ctx.projectGitPath,
					getHome(),
				]),
				title,
			});
		}

		// Attribute any commit this command makes to the person driving the turn
		// rather than to the host machine's global git config. Applied to EVERY
		// command, not just ones that look like `git commit`: the commit may happen
		// inside a shell pipeline, a build script or a `gh` invocation, and `GIT_*`
		// is inert for anything that is not git. A user's own inline assignment
		// (`GIT_AUTHOR_NAME=x git commit`) still wins, since shell assignments are
		// applied after the spawn environment.
		const gitIdentityEnv = await resolveNarratorGitIdentityEnv({
			turnUserId: ctx.userId,
			narratorId: ctx.narratorId,
		});

		let execution: BashExecution;
		try {
			execution = await prepareBashExecution(backend, command, cwd, ctx, gitIdentityEnv);
		} catch (error) {
			if (run_in_background) throw error;
			return {
				output: `Bash admission error: ${error instanceof Error ? error.message : String(error)}`,
				isError: true,
			};
		}

		// Preserve background pre-spawn failures as rejected tool executions, while
		// releasing only activity that was never handed to a process.
		if (run_in_background) {
			try {
				return await _runInBackground(
					command,
					timeoutMs,
					title,
					ctx,
					execution,
					background_kind ?? "task",
				);
			} finally {
				execution.cancelUndispatched();
			}
		}

		try {
			let releaseDetachedLease: (() => Promise<void>) | undefined;
			let resolveDetached!: (result: ToolResult) => void;
			const detachedResult = new Promise<ToolResult>((resolve) => {
				resolveDetached = resolve;
			});
			const runForeground = async (): Promise<ToolResult> => {
				// Backends may retain start(signal) until actual process settlement.
				// Give them an execution-owned signal and only forward foreground aborts
				// while this execution still belongs to the foreground tool.
				const processAbort = new AbortController();
				const forwardAbort = () => processAbort.abort(ctx.signal.reason);
				ctx.signal.addEventListener("abort", forwardAbort, { once: true });
				if (ctx.signal.aborted) forwardAbort();
				let handle: ExecHandle;
				try {
					// The tool's own timer below enforces the deadline. It can be extended up to
					// MAX_TIMEOUT_MS while the command runs (also after a move to the background),
					// and a remote one-shot executor deadline cannot change once started, so the
					// backend gets that cap as its backstop rather than the current timeout.
					handle = await execution.start(processAbort.signal, { timeoutMs: MAX_TIMEOUT_MS });
				} catch (error) {
					ctx.signal.removeEventListener("abort", forwardAbort);
					throw error;
				}
				let detached: DetachedBashProcess | undefined;
				let detachPending: Promise<DetachedBashProcess> | undefined;
				let output = "";
				let timedOut = false;
				let aborted = false;
				let exited = false;
				let abandoned = false;
				let abandonTimer: ReturnType<typeof setTimeout> | undefined;
				const abandonWait = Promise.withResolvers<null>();

				const kill = () => handle.kill();
				// A kill that ends the foreground wait is bounded: stop waiting for an exit
				// that never comes, so the turn ends with a result instead of hanging.
				const stopAndBound = () => {
					if (!abandonTimer && !detached) {
						abandonTimer = setTimeout(() => {
							if (exited || detached) return;
							abandoned = true;
							abandonWait.resolve(null);
						}, killSettleGraceMs);
					}
					return kill();
				};

				// Collect stdout + stderr into a single buffer with size limit.
				// Use StringDecoder to handle multi-byte UTF-8 characters split across chunks.
				let outputBytes = 0;
				let outputTruncated = false;
				let lastLiveEmitAt = 0;
				let pendingLiveEmit = false;
				let liveEmitTimer: ReturnType<typeof setTimeout> | null = null;
				const decoder = createStreamDecoder();
				const getLiveOutputPreview = () =>
					output.length > LIVE_OUTPUT_MAX_CHARS
						? `...${output.length - LIVE_OUTPUT_MAX_CHARS} chars omitted...\n${output.slice(-LIVE_OUTPUT_MAX_CHARS)}`
						: output;
				const flushLiveOutput = () => {
					if (liveEmitTimer) {
						clearTimeout(liveEmitTimer);
						liveEmitTimer = null;
					}
					pendingLiveEmit = false;
					lastLiveEmitAt = Date.now();
					ctx.emitOutput?.(getLiveOutputPreview());
				};
				const scheduleLiveOutput = (force = false) => {
					if (detached || !ctx.emitOutput) return;
					if (force || Date.now() - lastLiveEmitAt >= LIVE_OUTPUT_INTERVAL_MS) {
						flushLiveOutput();
						return;
					}
					if (pendingLiveEmit) return;
					pendingLiveEmit = true;
					liveEmitTimer = setTimeout(flushLiveOutput, LIVE_OUTPUT_INTERVAL_MS);
				};
				const appendText = (text: string) => {
					output += text;
					if (detached && text && !processAbort.signal.aborted)
						backgroundTaskService.appendOutput(detached.taskId, text);
				};
				const append = (raw: Uint8Array) => {
					if (outputTruncated) return;
					const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
					outputBytes += chunk.byteLength;
					if (outputBytes > MAX_OUTPUT_BYTES) {
						appendText(
							decoder.write(chunk).slice(0, 200) +
								"\n\n<bash_metadata>\nOutput truncated at 10MB in-memory limit\n</bash_metadata>",
						);
						outputTruncated = true;
						scheduleLiveOutput(true);
						return;
					}
					appendText(decoder.write(chunk));
					scheduleLiveOutput();
				};
				handle.onData(append);

				// Set up the exit promise FIRST, before any kill calls,
				// so we never miss the exit event.
				// Mark `exited` as a side-effect for the watchdog; the exit code itself
				// is captured by awaiting handle.exited at the wait point below.
				handle.exited.then(
					() => {
						exited = true;
					},
					() => {
						exited = true;
					},
				);

				// Abort: if already aborted, kill immediately
				if (ctx.signal.aborted) {
					aborted = true;
					await stopAndBound();
				}

				const abortHandler = () => {
					aborted = true;
					void stopAndBound();
				};
				ctx.signal.addEventListener("abort", abortHandler, { once: true });

				// Timeout
				const timer = setTimeout(() => {
					timedOut = true;
					void stopAndBound();
				}, timeoutMs);

				// Serialize concurrent detach requests. Output stays in this collector
				// during durable task creation, including a process exit in that window.
				const detach = (): Promise<DetachedBashProcess> => {
					if (detachPending) return detachPending;
					if (exited || handle.isExited() || timedOut || aborted || ctx.signal.aborted)
						return Promise.reject(new AppError("Bash is no longer running in foreground", 409));
					detachPending = backgroundTaskService.runBashStartup(async () => {
						const { registerTaskAlias, unregisterTaskAlias } = await import(
							"@server/services/subagent-alias"
						);
						if (exited || handle.isExited() || timedOut || aborted || ctx.signal.aborted)
							throw new AppError("Bash is no longer running in foreground", 409);
						const taskId = `bash_${generateShortId()}`;
						const { alias } = registerTaskAlias(ctx.narratorId, taskId, title);
						try {
							await backgroundTaskService.createBashTask({
								id: taskId,
								parentNarratorId: ctx.narratorId,
								command,
								backgroundKind: "task",
								toolUseId: ctx.currentToolUseId ?? undefined,
								toolCallBinding: ctx.toolCallBinding,
								executionTarget: ctx.executionTarget,
								alias,
								title,
							});
						} catch (error) {
							unregisterTaskAlias(ctx.narratorId, taskId);
							throw error;
						}
						if (timedOut || aborted || ctx.signal.aborted) {
							await backgroundTaskService.markFailed(
								taskId,
								"Foreground Bash stopped during detach",
							);
							unregisterTaskAlias(ctx.narratorId, taskId);
							throw new AppError("Bash is no longer running in foreground", 409);
						}
						const updateLeaseTransferred = ctx.updateExecutionLease?.transfer() ?? false;
						if (ctx.updateExecutionLease && !updateLeaseTransferred) {
							await backgroundTaskService.markFailed(taskId, "Could not transfer execution lease");
							unregisterTaskAlias(ctx.narratorId, taskId);
							throw new Error("Background Bash could not transfer its update execution lease");
						}
						if (updateLeaseTransferred) {
							releaseDetachedLease = async () => {
								try {
									await (handle.whenSettled ?? handle.exited);
								} catch {
									// Coordinator independently retains unknown-outcome holds.
								} finally {
									ctx.updateExecutionLease?.release();
								}
							};
						}
						detached = { taskId, alias };
						ctx.signal.removeEventListener("abort", forwardAbort);
						ctx.signal.removeEventListener("abort", abortHandler);
						if (liveEmitTimer) clearTimeout(liveEmitTimer);
						liveEmitTimer = null;
						pendingLiveEmit = false;
						backgroundTaskService.registerAbortController(taskId, processAbort);
						backgroundTaskService.registerKillHandler(taskId, () => void kill());
						if (output) backgroundTaskService.appendOutput(taskId, output);
						backgroundTaskService.trackBashCollector(taskId, processAbort, lifecycle);
						resolveDetached({
							output:
								`<background_task_id>${alias}</background_task_id>\n\n` +
								`Bash moved to background: ${title}\nWatch({ type: "bash", id: "${alias}" })`,
							title,
							metadata: {
								background_task_id: taskId,
								background_task_alias: alias,
								detached: true,
							},
						});
						return detached;
					});
					void detachPending.catch(() => {
						detachPending = undefined;
					});
					return detachPending;
				};

				// Register in the running map so the UI can update timeout mid-execution
				const toolUseId = ctx.currentToolUseId;
				if (toolUseId) {
					runningBashProcesses.set(toolUseId, {
						timer,
						startedAt: Date.now(),
						timeoutMs: timeoutMs ?? DEFAULT_TIMEOUT_MS,
						narratorId: ctx.narratorId,
						detach,
						kill: () => void stopAndBound(),
						setTimedOut: () => {
							timedOut = true;
						},
					});
				}

				// Watchdog: periodically check process health (Redisson-style renew/kill).
				// If the process has been running ≥60s, emit a long-running notification
				// so the UI can show a terminate button.
				// 看门狗状态：输出增量检测、长时间运行通知去重、异常终止标记
				let lastOutputLen = 0;
				let longRunningFired = false;
				let watchdogKilled = false;
				const watchdogStart = Date.now();
				const watchdogTimer = setInterval(() => {
					if (exited) return;

					const elapsed = Date.now() - watchdogStart;
					const currentLen = output.length;
					const hadOutput = currentLen > lastOutputLen;
					lastOutputLen = currentLen;

					// Check if PID is still alive. Only the local backend exposes a pid;
					// remote backends report liveness solely via handle.isExited().
					let pidAlive = true;
					const pid = handle.pid;
					if (pid) {
						try {
							process.kill(pid, 0);
							pidAlive = true;
						} catch {
							pidAlive = false;
						}
					}

					// Kill if process is dead and no recent output (zombie/leaked)
					if (!pidAlive && !hadOutput && !exited) {
						watchdogKilled = true;
						void stopAndBound();
						return;
					}

					// Notify UI once when process exceeds long-running threshold.
					// ctx.emitLongRunning 由 loop.ts 注入，触发链路：
					// tool_long_running AgentEvent → narrator-event-handler → WS → 前端终止按钮
					if (!detached && !longRunningFired && elapsed >= LONG_RUNNING_THRESHOLD_MS) {
						longRunningFired = true;
						const toolUseId = ctx.currentToolUseId;
						if (toolUseId) {
							ctx.emitLongRunning?.(toolUseId, elapsed);
						}
					}
				}, WATCHDOG_INTERVAL_MS);

				// Wait for process to finish
				let exitCodeValue: number | null = null;
				try {
					exitCodeValue = await Promise.race([handle.exited, abandonWait.promise]);
					await detachPending?.catch(() => undefined);
				} catch (error) {
					await detachPending?.catch(() => undefined);
					if (toolUseId) {
						clearTimeout(runningBashProcesses.get(toolUseId)?.timer);
						runningBashProcesses.delete(toolUseId);
					}
					if (liveEmitTimer) clearTimeout(liveEmitTimer);
					if (detached) {
						await backgroundTaskService.markFailed(
							detached.taskId,
							`${output}\nError: ${error instanceof Error ? error.message : String(error)}`,
							undefined,
							processAbort,
						);
					}
					throw error;
				} finally {
					clearTimeout(timer);
					clearTimeout(abandonTimer);
					if (toolUseId) clearTimeout(runningBashProcesses.get(toolUseId)?.timer);
					clearInterval(watchdogTimer);
					ctx.signal.removeEventListener("abort", abortHandler);
					ctx.signal.removeEventListener("abort", forwardAbort);
					if (detached) {
						// Tool return is not process settlement: retain the legacy write
						// lock and transferred lease until the backend's real barrier.
						try {
							await (handle.whenSettled ?? handle.exited);
						} catch {
							// Coordinator retains its unknown-outcome recovery hold.
						}
					}
				}

				// Flush any bytes buffered inside the decoder (the legacy-encoding decoder
				// holds back the first chunks until it can detect the charset, so short
				// outputs may still be fully buffered at this point).
				if (!outputTruncated) {
					const tail = decoder.end();
					if (tail) output += tail;
				}

				// Flush any pending live output before sending the final tool result.
				if (!detached && (pendingLiveEmit || output)) flushLiveOutput();

				// Capture the effective timeout (may have been updated mid-execution)
				const effectiveTimeout = toolUseId
					? (runningBashProcesses.get(toolUseId)?.timeoutMs ?? timeoutMs)
					: timeoutMs;
				if (toolUseId) runningBashProcesses.delete(toolUseId);

				// Append metadata about abnormal termination so the LLM knows what happened
				const meta: string[] = [];
				if (timedOut) meta.push(`Command timed out after ${effectiveTimeout}ms`);
				if (watchdogKilled)
					meta.push("Process was terminated by watchdog (process exited unexpectedly)");
				if (aborted) meta.push("Command was aborted by user");
				if (abandoned) {
					meta.push(
						`Process did not exit within ${killSettleGraceMs}ms after being killed` +
							(handle.pid ? ` (pid ${handle.pid})` : "") +
							"; stopped waiting for it, it may still be running",
					);
				}
				if (!timedOut && !aborted && handle.outputIncomplete?.()) {
					meta.push(
						"Output is incomplete: the device reached its output limit or a background " +
							"process kept the output pipes open after the command exited",
					);
				}
				if (meta.length > 0) {
					output += `\n\n<bash_metadata>\n${meta.join("\n")}\n</bash_metadata>`;
				}

				const exitCode =
					exitCodeValue ?? (timedOut || aborted || watchdogKilled || abandoned ? 1 : 0);
				if (exitCode !== 0) output += `\n[exit code: ${exitCode}]`;

				if (detached) {
					if (processAbort.signal.aborted) {
						await backgroundTaskService.markCancelled(detached.taskId, processAbort);
					} else if (timedOut) {
						await backgroundTaskService.markTimedOut(
							detached.taskId,
							output,
							exitCode,
							processAbort,
						);
					} else if (exitCode === 0) {
						await backgroundTaskService.markCompleted(
							detached.taskId,
							output,
							exitCode,
							processAbort,
						);
					} else {
						await backgroundTaskService.markFailed(detached.taskId, output, exitCode, processAbort);
					}
					// The foreground already received its adoption result. The service
					// owns output spillage now; do not create a second foreground dump.
					return { output: "", title };
				}

				const truncated = truncateOutput(output || "(no output)");

				return {
					output: truncated.content,
					isError: exitCode !== 0,
					title,
					metadata: truncated.outputPath ? { fullOutputPath: truncated.outputPath } : undefined,
					truncated: truncated.truncated,
				};
			};

			// Detaching the HTTP/tool result leaves the process collector running until settlement.
			const lifecycle = runForeground()
				// Release after terminal output/status publication, just like Bash
				// started in background mode, not immediately upon process exit.
				.finally(() => releaseDetachedLease?.());
			return await Promise.race([lifecycle, detachedResult]);
		} catch (err) {
			return {
				output: `Error: ${err instanceof Error ? err.message : String(err)}`,
				isError: true,
			};
		} finally {
			// Background start() owns lifetime before returning; only pre-spawn
			// admission/task/serialization failures are cleaned up here.
			execution.cancelUndispatched();
		}
	},
};

// --- Background execution helper ---

import type { ToolContext } from "../types";

/**
 * A shell that cannot be spawned (EACCES on the cwd, a missing shell) still yields a handle:
 * the error arrives on the next tick, with no pid. Catch it before telling a caller that
 * the task started. A handle with a pid is a running process.
 */
async function asyncSpawnFailure(handle: ExecHandle): Promise<{ error: unknown } | null> {
	if (handle.pid !== undefined) return null;
	return Promise.race([
		handle.exited.then(
			() => null,
			(error: unknown) => ({ error }),
		),
		new Promise<null>((resolve) => setTimeout(() => resolve(null), 0)),
	]);
}

export async function startManualBackgroundBash(input: {
	backend: ExecutionBackend;
	target: NonNullable<ToolContext["executionTarget"]>;
	narratorId: string;
	userId: string;
	command: string;
	title?: string;
	timeoutMs?: number;
	kind: "task" | "service";
	signal: AbortSignal;
	proxyEnv: Record<string, string>;
	updateExecutionLease: NonNullable<ToolContext["updateExecutionLease"]>;
	authorizeDispatch: () => Promise<void>;
}): Promise<{ id: string; alias: string }> {
	const { backend, target, narratorId, command, signal, updateExecutionLease } = input;
	if (!(await isExistingDirectory(backend, target.cwd))) {
		throw new AppError(
			"The narrator working directory is not available",
			409,
			"WORKSPACE_DIRECTORY_REQUIRED",
		);
	}
	const env = await resolveNarratorGitIdentityEnv({ turnUserId: input.userId, narratorId });
	const context = { narratorId, signal, executionTarget: target, updateExecutionLease };
	const taskId = `bash_${generateShortId()}`;
	const execution = await prepareBashExecution(backend, command, target.cwd, context, {
		...env,
		...input.proxyEnv,
	});
	try {
		const task = await launchBackgroundBash(
			command,
			resolveBashTimeoutMs(true, input.timeoutMs),
			input.title ?? command.trim().slice(0, 80),
			context,
			{
				start: async (taskSignal, options) => {
					await input.authorizeDispatch();
					return execution.start(taskSignal, options);
				},
			},
			input.kind,
			taskId,
		);
		// Hold workspace admission through dispatch, not through the process lifetime.
		const failure = await task.dispatched;
		if (failure) {
			// The failed row stays in the task list; the caller still has to hear that
			// nothing is running rather than receive a task id as if it had started.
			if (failure.error instanceof AppError) throw failure.error;
			const reason = failure.error instanceof Error ? failure.error.message : String(failure.error);
			throw new AppError(`The task did not start: ${reason}`, 422, "TASK_START_FAILED");
		}
		return { id: task.id, alias: task.alias };
	} finally {
		execution.cancelUndispatched();
	}
}
async function _runInBackground(
	command: string,
	timeoutMs: number | undefined,
	title: string,
	ctx: ToolContext,
	execution: BashExecution,
	backgroundKind: "task" | "service",
): Promise<ToolResult> {
	const { alias, conflicted } = await launchBackgroundBash(
		command,
		timeoutMs,
		title,
		ctx,
		execution,
		backgroundKind,
	);
	let output =
		`<background_task_id>${alias}</background_task_id>\n\n` +
		`Background bash ${backgroundKind} started: ${title}\n` +
		`Watch({ type: "bash", id: "${alias}" })`;
	if (conflicted) {
		output += `\n\nNote: A similar alias was already taken. This task was assigned "${alias}" instead.`;
	}
	return { output, title };
}

async function launchBackgroundBash(
	command: string,
	timeoutMs: number | undefined,
	title: string,
	ctx: BashStartContext,
	execution: Pick<BashExecution, "start">,
	backgroundKind: "task" | "service",
	taskId = `bash_${generateShortId()}`,
) {
	return backgroundTaskService.runBashStartup(() =>
		startBackgroundBash(command, timeoutMs, title, ctx, execution, backgroundKind, taskId),
	);
}

async function startBackgroundBash(
	command: string,
	timeoutMs: number | undefined,
	title: string,
	ctx: BashStartContext,
	execution: Pick<BashExecution, "start">,
	backgroundKind: "task" | "service",
	taskId = `bash_${generateShortId()}`,
) {
	const bgAbort = new AbortController();
	// Settles once the process has started (`null`) or once starting it failed (the error),
	// so a caller that waits on dispatch can tell the two apart.
	const { promise: dispatched, resolve: settleDispatch } = Promise.withResolvers<{
		error: unknown;
	} | null>();
	let dispatchFailure: { error: unknown } | null = null;

	// Register a human-readable alias for this background task
	const { registerTaskAlias, unregisterTaskAlias } = await import(
		"@server/services/subagent-alias"
	);
	const { alias, conflicted } = registerTaskAlias(ctx.narratorId, taskId, title);

	try {
		await backgroundTaskService.createBashTask({
			id: taskId,
			parentNarratorId: ctx.narratorId,
			command,
			backgroundKind,
			toolUseId: ctx.currentToolUseId ?? undefined,
			toolCallBinding: ctx.toolCallBinding,
			executionTarget: ctx.executionTarget,
			alias,
			title,
		});
	} catch (error) {
		unregisterTaskAlias(ctx.narratorId, taskId);
		throw error;
	}
	backgroundTaskService.registerAbortController(taskId, bgAbort);

	// The executor owns the lease until the durable task record exists. Transfer it only
	// when the fire-and-forget lifecycle is ready to assume release responsibility.
	const updateLeaseTransferred = ctx.updateExecutionLease?.transfer() ?? false;
	if (ctx.updateExecutionLease && !updateLeaseTransferred) {
		throw new Error("Background Bash could not transfer its update execution lease");
	}
	let updateLeaseReleased = false;
	const releaseUpdateLease = () => {
		if (!updateLeaseTransferred || updateLeaseReleased) return;
		updateLeaseReleased = true;
		ctx.updateExecutionLease?.release();
	};

	// Register before dispatch; ownership continues through output, persistence and lease release.
	const lifecycle = Promise.resolve().then(async () => {
		let monitoringStarted = false;
		try {
			// Frozen backend/cwd/env and activity were captured before task creation.
			// Do not resolve a second backend after the tool/HTTP request has returned.
			ctx.signal.throwIfAborted();
			bgAbort.signal.throwIfAborted();
			// A service may outlive this server process (planned restart). Where the backend
			// supports it, it writes to a log file and leaves a manifest so a restarted server
			// can re-attach instead of reporting it failed.
			const handle = await backgroundTaskService.runBashStartup(() =>
				execution.start(bgAbort.signal, {
					...(backgroundKind === "service" ? { durableService: { taskId, timeoutMs } } : {}),
					// In a session of an executor (a remote device's, or the local one), the command
					// outlives a lost connection or a restart of this server either way.
					backgroundSession: {
						taskId,
						...(timeoutMs !== undefined ? { timeoutMs } : {}),
						bind: (binding) => backgroundTaskService.bindExecutorSession(taskId, binding),
						unbind: () => backgroundTaskService.unbindExecutorSession(taskId),
					},
				}),
			);
			monitoringStarted = true;
			// Settled beside monitoring, not before it: output must not wait for the check.
			void asyncSpawnFailure(handle).then(settleDispatch);
			await monitorBackgroundBash({
				taskId,
				handle,
				bgAbort,
				backgroundKind,
				timeoutMs,
				// Services are intentionally long-lived: drain their startup handoff, not their
				// entire lifetime. The durable task and cancellation/output/exit monitoring now
				// exist, so maintenance may proceed without marking the service completed or
				// stopping it. Finite tasks still hold the lease through result persistence.
				onMonitoring: backgroundKind === "service" ? releaseUpdateLease : undefined,
				callerSignal: ctx.signal,
			});
		} catch (err) {
			dispatchFailure = { error: err };
			// The shared monitor owns terminal persistence; do not retry its lifecycle failure.
			if (monitoringStarted) throw err;
			const output = backgroundTaskService.getOutputBuffer(taskId) ?? "";
			const error = `${output}\nError: ${err instanceof Error ? err.message : String(err)}`;
			if (
				bgAbort.signal.aborted ||
				ctx.signal.aborted ||
				backgroundTaskService.isCancellationRequested(taskId)
			) {
				await backgroundTaskService.markCancelled(taskId, bgAbort);
			} else {
				await backgroundTaskService.markFailed(taskId, error, undefined, bgAbort);
			}
			// Dispatch failed before any process existed; drop a possibly created directory
			// without holding the lease on filesystem cleanup.
			if (backgroundKind === "service") void removeServiceArtifacts(taskId);
		} finally {
			settleDispatch(dispatchFailure);
			releaseUpdateLease();
		}
	});
	backgroundTaskService.trackBashCollector(taskId, bgAbort, lifecycle, false);

	return { id: taskId, alias, conflicted, dispatched };
}

export interface MonitorBackgroundBashOptions {
	taskId: string;
	handle: ExecHandle;
	bgAbort: AbortController;
	backgroundKind: "task" | "service";
	/** Remaining wall-clock budget; undefined means unlimited. */
	timeoutMs: number | undefined;
	/** Called once output/exit/cancellation monitoring is in place. */
	onMonitoring?: () => void;
	/** The launching tool call's signal; absent for a service adopted after restart. */
	callerSignal?: AbortSignal;
}

/**
 * Collect a running background command's output and settle its task row when it ends.
 * Shared by fresh launches and by services a restarted server re-attached to.
 */
export async function monitorBackgroundBash(opts: MonitorBackgroundBashOptions): Promise<void> {
	const { taskId, handle, bgAbort, backgroundKind } = opts;
	// A process that enforces the deadline itself (an executor session) reports whether it
	// hit it; this side only steps in after a grace period, e.g. when the device is away.
	const timeoutMs =
		opts.timeoutMs !== undefined && handle.timedOut
			? Math.max(opts.timeoutMs, 0) + EXECUTOR_DEADLINE_GRACE_MS
			: opts.timeoutMs;
	let timedOut = false;
	let terminalStarted = false;
	try {
		let outputBytes = 0;
		let outputTruncated = false;
		const killFn = () => handle.kill();
		backgroundTaskService.registerKillHandler(taskId, () => void killFn());
		if (handle.detachForShutdown) {
			const detach = handle.detachForShutdown.bind(handle);
			backgroundTaskService.registerShutdownDetach(taskId, detach);
		}

		const bgDecoder = createStreamDecoder();
		const appendOutput = (raw: Uint8Array) => {
			if (outputTruncated) return;
			const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
			const str = bgDecoder.write(chunk);
			outputBytes += chunk.byteLength;
			if (outputBytes > MAX_OUTPUT_BYTES) {
				backgroundTaskService.appendOutput(
					taskId,
					`${str.slice(0, 200)}\n\n<bash_metadata>\nOutput truncated at ${(MAX_OUTPUT_BYTES / 1024 / 1024).toFixed(0)}MB limit\n</bash_metadata>`,
				);
				outputTruncated = true;
				return;
			}
			if (str) backgroundTaskService.appendOutput(taskId, str);
		};
		handle.onData(appendOutput);

		let watchdogKilled = false;
		let exited = false;
		void handle.exited.then(
			() => {
				exited = true;
			},
			() => {
				exited = true;
			},
		);

		// An adopted service may already be past its budget: stop it right away.
		const executionTimeout =
			timeoutMs !== undefined && timeoutMs <= 0
				? null
				: createOptionalExecutionTimeout(timeoutMs, "Background command timeout");
		const onTimeout = () => {
			if (timedOut) return;
			timedOut = true;
			backgroundTaskService.appendOutput(
				taskId,
				"\n\n<bash_metadata>\nBackground command timed out\n</bash_metadata>",
			);
			void killFn();
		};
		executionTimeout?.signal.addEventListener("abort", onTimeout, { once: true });
		if (executionTimeout?.signal.aborted || (timeoutMs !== undefined && timeoutMs <= 0))
			onTimeout();

		// Health watchdog: do not kill a quiet but healthy long-running command.
		// Only terminate a local process whose PID disappeared while the handle
		// still claims it has not exited. Remote handles rely on RPC liveness.
		// A durable service handle checks its own liveness (pid + start token).
		const watchdogTimer =
			handle instanceof DurableServiceHandle
				? null
				: setInterval(() => {
						if (exited || handle.isExited()) return;
						const pid = handle.pid;
						if (pid == null) return;
						try {
							process.kill(pid, 0);
						} catch (error) {
							const code =
								error && typeof error === "object" && "code" in error ? error.code : undefined;
							if (code !== "ESRCH") return;
							watchdogKilled = true;
							void killFn();
						}
					}, WATCHDOG_INTERVAL_MS);

		opts.onMonitoring?.();
		backgroundTaskService.markBashCollectorStarted(taskId);

		let resolvedExitCode: number | null;
		try {
			resolvedExitCode = await handle.exited;
		} finally {
			if (watchdogTimer) clearInterval(watchdogTimer);
			executionTimeout?.signal.removeEventListener("abort", onTimeout);
			executionTimeout?.dispose();
		}

		// Flush bytes buffered inside the decoder (see foreground path).
		if (!outputTruncated) {
			const tail = bgDecoder.end();
			if (tail) backgroundTaskService.appendOutput(taskId, tail);
		}

		const exitCode = resolvedExitCode ?? 1;
		if (!timedOut && (handle as ExecHandle).timedOut?.()) {
			timedOut = true;
			backgroundTaskService.appendOutput(
				taskId,
				"\n\n<bash_metadata>\nBackground command timed out\n</bash_metadata>",
			);
		}
		if (watchdogKilled) {
			backgroundTaskService.appendOutput(
				taskId,
				"\n\n<bash_metadata>\nBackground command terminated by health watchdog\n</bash_metadata>",
			);
		} else if (!timedOut && (handle as ExecHandle).outputIncomplete?.()) {
			backgroundTaskService.appendOutput(
				taskId,
				"\n\n<bash_metadata>\nOutput is incomplete: the device reached its output limit or a " +
					"background process kept the output pipes open after the command exited\n</bash_metadata>",
			);
		}
		const output = backgroundTaskService.getOutputBuffer(taskId) ?? "";
		const finalOutput = exitCode !== 0 ? `${output}\n[exit code: ${exitCode}]` : output;

		terminalStarted = true;
		let terminalCommitted: boolean;
		if (bgAbort.signal.aborted || backgroundTaskService.isCancellationRequested(taskId)) {
			terminalCommitted = await backgroundTaskService.markCancelled(taskId, bgAbort);
		} else if (timedOut) {
			terminalCommitted = await backgroundTaskService.markTimedOut(
				taskId,
				finalOutput,
				exitCode,
				bgAbort,
			);
		} else if (backgroundKind === "service") {
			terminalCommitted = await backgroundTaskService.markFailed(
				taskId,
				`${finalOutput}\nBackground service exited unexpectedly (exit code: ${exitCode}).`,
				exitCode,
				bgAbort,
			);
		} else if (exitCode === 0) {
			terminalCommitted = await backgroundTaskService.markCompleted(
				taskId,
				finalOutput,
				exitCode,
				bgAbort,
			);
		} else {
			terminalCommitted = await backgroundTaskService.markFailed(
				taskId,
				finalOutput,
				exitCode,
				bgAbort,
			);
		}
		// Preserved collectors leave their task and manifest for the next server to recover.
		if (terminalCommitted && handle instanceof DurableServiceHandle)
			await removeServiceArtifacts(taskId);
		if (terminalCommitted) await releaseAfterTerminal(taskId, handle);
	} catch (err) {
		// Persistence failure is a lifecycle failure, not a second terminal outcome to retry.
		if (terminalStarted) throw err;
		const output = backgroundTaskService.getOutputBuffer(taskId) ?? "";
		const error = `${output}\nError: ${err instanceof Error ? err.message : String(err)}`;
		let terminalCommitted: boolean;
		if (
			bgAbort.signal.aborted ||
			opts.callerSignal?.aborted ||
			backgroundTaskService.isCancellationRequested(taskId)
		) {
			terminalCommitted = await backgroundTaskService.markCancelled(taskId, bgAbort);
		} else if (timedOut) {
			terminalCommitted = await backgroundTaskService.markTimedOut(
				taskId,
				error,
				undefined,
				bgAbort,
			);
		} else {
			terminalCommitted = await backgroundTaskService.markFailed(taskId, error, undefined, bgAbort);
		}
		if (terminalCommitted && handle instanceof DurableServiceHandle)
			await removeServiceArtifacts(taskId);
		if (terminalCommitted) await releaseAfterTerminal(taskId, handle);
	}
}

/** How long past the deadline this server waits for an executor's own timeout verdict. */
export const EXECUTOR_DEADLINE_GRACE_MS = 30_000;

/** Let a handle that keeps output outside this process release it; never fails the task. */
async function releaseAfterTerminal(taskId: string, handle: ExecHandle): Promise<void> {
	try {
		await handle.afterTerminalCommitted?.();
	} catch (error) {
		logger.warn("Background command release failed", { taskId, error: String(error) });
	}
}
