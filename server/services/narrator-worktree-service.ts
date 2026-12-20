import { createHash, createHmac, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { access, lstat, open, opendir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import type { GitWorkspace } from "@shared/git-workspace";
import type {
	WorktreeDependent,
	WorktreeListResult,
	WorktreePrepareResult,
	WorktreeRemovalBlocker,
	WorktreeRemovalConfirmation,
	WorktreeRemovalEffects,
	WorktreeRemovalInventory,
	WorktreeRemovalPlan,
	WorktreeRemovalReconcileResult,
	WorktreeRemovalRequest,
	WorktreeRemovalResult,
} from "@shared/narrator-worktrees";
import { z } from "zod/v4";
import type { ExecutionBackend } from "../lib/agent/execution/backend";
import { localPathSemantics } from "../lib/agent/execution/path-semantics";
import { AppError } from "../lib/errors";
import {
	cleanGitEnv,
	ensureConfigOverridesHonored,
	ensureNoUnguardedLazyFetch,
	GIT_NO_EXEC_CONFIG,
	type GitConfiguredPrograms,
	gitConfigEnv,
	noTransportEnv,
	PROGRAM_CONFIG_QUERY,
	parseProgramConfig,
	TRUE_HISTORY_ENV,
	untrustedProgramOverrides,
} from "../lib/git-exec-hardening";
import { logger } from "../lib/logger";
import { type SafeSpawnOptions, type SafeSpawnResult, safeSpawn } from "../lib/spawn";
import {
	type WorktreeCreateRequest,
	worktreeCreateSchema,
	worktreeListSchema,
	worktreePrepareSchema,
	worktreeRemovalPlanSchema,
	worktreeRemovalReconcileSchema,
	worktreeRemovalRequestSchema,
} from "../lib/validators/narrator-worktrees";
import { countCommitsOnlyReachableFrom, type GitQueryRunner } from "./git-ref-queries";
import {
	type WorktreeCreateResult,
	type WorktreeEntry,
	type WorktreeJournal,
	type WorktreeJournalRecord,
	worktreeProposalHash,
} from "./narrator-worktree-journal";
import type {
	VerifiedWorktreeScope,
	WorktreeResourceRegistration,
	WorktreeResourceRegistry,
} from "./narrator-worktree-resources";
import {
	confirmLifecyclePathRemoved,
	inspect as inspectProtection,
	ResourceProtectionError,
	withProtectionReservation,
} from "./worktree-lifecycle-guard";
import { auditWorktreeRemovalLoss } from "./worktree-removal-loss";
import {
	automaticRemovalEligible,
	removalChanged,
	removalDirectory,
	removalEvidence,
	removalFingerprint,
	removalIdentity,
	removalTargetClaims,
} from "./worktree-removal-plan";

export type { WorktreeCreateResult, WorktreeEntry } from "./narrator-worktree-journal";

/**
 * The only commands the service runs without the partial-clone gate, because they read no
 * object: repository and checkout discovery (`rev-parse` of paths), branch-name syntax, and the
 * worktree listing (refs and administrative files; the commit metadata a listing shows is a
 * separate, gated `show`). Audited; keep it this short — anything that resolves a revision,
 * checks a ref's object, lists a tree or walks history goes through the gate.
 */
const METADATA_ONLY_WORKTREE_COMMANDS: ReadonlyArray<readonly string[]> = [
	["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
	["rev-parse", "--path-format=absolute", "--git-common-dir"],
	["worktree", "list", "--porcelain", "-z"],
	["worktree", "list", "--porcelain"],
];

function isMetadataOnlyWorktreeCommand(args: readonly string[]): boolean {
	if (args[0] === "check-ref-format" && args.length === 2) return true;
	return METADATA_ONLY_WORKTREE_COMMANDS.some(
		(command) => command.length === args.length && command.every((arg, i) => arg === args[i]),
	);
}

/**
 * Failures of a command before git was spawned (its hardening or partial-clone gate refused):
 * nothing ran, so a creation that fails this way was never dispatched.
 */
const failedBeforeSpawn = new WeakSet<object>();
const markFailedBeforeSpawn = (cause: unknown): never => {
	if (typeof cause === "object" && cause !== null) failedBeforeSpawn.add(cause);
	throw cause;
};
const isPartialCloneRefusal = (cause: unknown): cause is AppError =>
	cause instanceof AppError && cause.code === "GIT_TOO_OLD_FOR_PARTIAL_CLONE";

/** ASCII filesystem leaf with an exact-ref hash; Git branch names remain unchanged. */
export function worktreeDirectoryName(branchName: string): string {
	const slug =
		branchName
			.toLowerCase()
			.replace(/[^a-z0-9_-]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 64) || "worktree";
	return `${slug}-${createHash("sha256").update(branchName).digest("hex").slice(0, 12)}`;
}
export const WORKTREE_MAX_OUTPUT_BYTES = 128 * 1024;
export const WORKTREE_MAX_ENTRIES = 128;
export const WORKTREE_READ_TIMEOUT_MS = 10_000;
export const WORKTREE_CREATE_TIMEOUT_MS = 120_000;
export const WORKTREE_NAME_TIMEOUT_MS = 5000;
/** Shared bound for read-only listings and the fail-closed inventory used by mutations. */
export const WORKTREE_LIST_MAX_ENTRIES = 4096;
export const WORKTREE_LIST_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
export const WORKTREE_LIST_CACHE_TTL_MS = 60_000;
export const WORKTREE_LIST_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const WORKTREE_LIST_CACHE_MAX_SNAPSHOTS = 16;

type ListSnapshot = {
	binding: string;
	entries: WorktreeEntry[];
	truncated: boolean;
	expiresAt: number;
	bytes: number;
};

type ResolvedWorktreeRequest = Omit<WorktreeCreateRequest, "branch"> & {
	branch: { kind: "new" | "existing"; name: string };
};

export type { WorktreeListResult, WorktreePrepareResult } from "@shared/narrator-worktrees";

/** safeSpawn may append a truncation explanation; structured porcelain must stay byte bounded. */
export function boundWorktreeGitResult(
	result: SafeSpawnResult,
	maxBytes = WORKTREE_MAX_OUTPUT_BYTES,
): SafeSpawnResult {
	const bound = (text: string) => {
		const bytes = Buffer.from(text);
		return bytes.byteLength <= maxBytes
			? text
			: new TextDecoder().decode(bytes.subarray(0, maxBytes), { stream: true });
	};
	return {
		...result,
		stdout: bound(result.stdout),
		stderr: bound(result.stderr),
		stdoutTruncated: result.stdoutTruncated || Buffer.byteLength(result.stdout) > maxBytes,
		stderrTruncated: result.stderrTruncated || Buffer.byteLength(result.stderr) > maxBytes,
	};
}

export interface WorktreeTarget {
	/** A narrow full grant usable only for this registered linked checkout. */
	removalOnlyPath?: string;
	/** Resolved at the removal boundary, never read from a client proposal. */
	removalActor?: string;
	workspace: GitWorkspace;
	backend?: ExecutionBackend;
	repositoryPath?: string;
	/** Verified server-side evidence; omitted fixture/legacy registrations stay unknown. */
	resourceScope?: VerifiedWorktreeScope;
	/** Authorized missing-checkout recovery, admitted by list() only. */
	worktreeListOnly?: boolean;
}
/**
 * Where a Git command runs.
 *
 * `workspace` is the session's checkout and is what every ordinary command means.
 * `repository` addresses the repository itself through `--git-dir`, which is the only
 * form that still works once a checkout has been deleted externally. `directory` names
 * one specific checkout (dirty-state inspection of a worktree the caller is not in).
 */
export type WorktreeGitScope =
	| { kind: "workspace" }
	| { kind: "repository" }
	| { kind: "directory"; path: string };
export interface WorktreeServicePorts<Principal> {
	authorizeRemoval?(
		principal: Principal,
		narratorId: string,
		path: string,
		signal: AbortSignal,
	): Promise<WorktreeTarget>;
	/** Exact disposable file paths from trusted server settings, scoped to a single repository. */
	trustedArtifacts?(repositoryKey: string): ReadonlySet<string> | undefined;
	/** Must be the existing Git ACL/policy authorization, not a client-path resolver. */
	authorize(
		principal: Principal,
		narratorId: string,
		need: "read" | "write",
		signal: AbortSignal,
	): Promise<WorktreeTarget>;
	/** Dedicated read-only recovery; ordinary read/create never receive this target. */
	authorizeList?: WorktreeServicePorts<Principal>["authorize"];
	/** Explicit path-scope authorization; repository identity alone never grants sibling access. */
	authorizeDestination?(
		principal: Principal,
		narratorId: string,
		target: WorktreeTarget,
		destination: string,
		need: "read" | "write",
		signal: AbortSignal,
	): Promise<void>;
	/** Shared with directory switching; holds revision admission for the entire mutation. */
	withRevision<T>(narratorId: string, expectedRevision: number, fn: () => Promise<T>): Promise<T>;
	/** Shared with ALL existing Git writes, fail-fast rather than an unbounded queue. */
	withRepositoryLock<T>(repositoryKey: string, fn: () => Promise<T>): Promise<T>;
	journal: WorktreeJournal;
	/** Production inventory, independent of narrator lifetime and receipt retention. */
	resources?: WorktreeResourceRegistry;
	/** Stable authenticated actor identifier; production never derives this from request input. */
	principalKey?: (principal: Principal) => string;
	/** Existing summary-model adapter; no model fallback is silently reported as success. */
	generateBranchName?: (
		principal: Principal,
		narratorId: string,
		requirement: string | undefined,
		signal: AbortSignal,
	) => Promise<string>;
	/** Tests may shorten (never increase) the naming deadline. */
	nameTimeoutMs?: number;
	/** Tests may shorten (never increase) the best-effort listing metadata deadline. */
	metadataTimeoutMs?: number;
	/** Test seam for directory birthtime; production uses asynchronous lstat, never mtime/ctime. */
	statDirectory?: (path: string) => Promise<Pick<Stats, "birthtimeMs" | "isDirectory">>;
	/** Test seam. Production defaults to local-only argv execution with hard bounds. */
	runGit?: (
		target: WorktreeTarget,
		args: string[],
		signal: AbortSignal,
		writing: boolean,
		scope?: WorktreeGitScope,
		env?: Readonly<Record<string, string | undefined>>,
		stdoutStream?: SafeSpawnOptions["stdoutStream"],
	) => Promise<SafeSpawnResult>;
	/**
	 * Removal side effects: the sessions, runtime objects and durable rows a worktree
	 * owns. Absent means this host cannot remove worktrees at all, and `delete`
	 * capability stays false — the same degradation rule as `runGit`/`resources`.
	 */
	retirement?: WorktreeRetirementPorts;
}

/** A durable owner row captured immediately before it is deleted, for failure recovery. */
export interface WorktreeRegistrationSnapshot {
	id: string;
	ownerNarratorId: string | null;
	deviceId: string;
	repositoryKey: string;
	worktreePath: string;
	createRequestId: string;
	scopeKind: VerifiedWorktreeScope["scopeKind"];
	scopeProjectId: string | null;
	scopeOwnerUserId: string | null;
	ownershipRevision: number;
	state: "preparing" | "ready" | "unknown";
	containerConfig: { composeFile: string; projectName?: string; proxyDomain?: string } | null;
	createdAt: string;
}

export interface WorktreeRemovalAuthority {
	kind: "team" | "settle" | "standalone";
	mode: "auto" | "user";
	path: string;
	digest: string;
	itemId?: string;
	assertCurrent(retired?: boolean): void;
}

export interface PendingRetirement {
	operationId: string;
	repositoryKey: string;
	phase: "prepared" | "dispatching" | "git_removed";
	evidence: string;
	registration: WorktreeRegistrationSnapshot | null;
}

export interface WorktreeRetirementKey {
	worktreePath: string;
	repositoryKey: string;
	operationId: string;
	evidence: string;
}
export interface WorktreeRetirementInspection {
	pending?: boolean;
	dependentPaths?: Map<string, string[]>;
	registration:
		| (Partial<WorktreeRegistrationSnapshot> & {
				id: string;
				recoveryDigest?: string;
				state: "preparing" | "ready" | "unknown";
				unfinishedTeamItem?: boolean;
		  })
		| null;
	dependents: WorktreeDependent[];
	inventory: WorktreeRemovalInventory;
	/** The dependent scan hit its row budget; the caller refuses rather than under-reports. */
	truncated: boolean;
	/** The requesting narrator's committed `workspaceRevision`, echoed back as the removal guard. */
	revision: number;
}

/**
 * Side effects of retiring one worktree, injected so the service keeps no database,
 * terminal or session dependency of its own.
 *
 * Ordering is the service's concern: every method here is called only after the
 * previous one succeeded, and `releaseRegistration` must follow `releaseAttachments`
 * because terminals reference the owner row with `onDelete: restrict`.
 */
export interface WorktreeRetirementPorts {
	assertRetirementReady(input: {
		worktreePath: string;
		registrationId: string | null;
		recoveryDigest?: string;
		settlingItemId?: string;
	}): void;
	inspect(input: {
		target: WorktreeTarget;
		worktreePath: string;
		requestorId: string;
		settlingItemId?: string;
		signal: AbortSignal;
	}): Promise<WorktreeRetirementInspection>;
	/**
	 * Move one dependent out of the doomed directory.
	 *
	 * `switch` is the user-visible directory change of the requesting session (it writes
	 * the history reminder and broadcasts). `repair` is the silent relocation of an
	 * agent nobody is looking at — archived roots and subagents, which a real switch
	 * would refuse and which must still release their protection claim.
	 *
	 * `relocated` is false when the session had already left the directory, so the
	 * reported effect count stays truthful across retries.
	 */
	relocate(input: {
		dependent: WorktreeDependent;
		mode: "switch" | "repair";
		rootPath: string;
		worktreePath: string;
		signal: AbortSignal;
	}): Promise<{ relocated: boolean }>;
	/** Cancel background tasks, close browser sessions and the session run itself. */
	stopRuntime(input: {
		dependent: WorktreeDependent;
		worktreePath: string;
		signal: AbortSignal;
	}): Promise<{ cancelledTasks: number; closedBrowsers: number }>;
	/** Retire a subagent that lived in the worktree (its parent may be gone). */
	archiveSubagent(dependent: WorktreeDependent): Promise<void>;
	/** Stop and delete terminals bound to the resource row or living inside the path. */
	releaseAttachments(input: {
		expectedTerminals?: number;
		registrationId: string | null;
		worktreePath: string;
	}): Promise<{ closedTerminals: number }>;
	releaseRegistration(
		input: WorktreeRetirementKey & {
			registrationId: string;
			recoveryDigest?: string;
			settlingItemId?: string;
		},
	): Promise<WorktreeRegistrationSnapshot | null>;
	prepareUnregistered(input: WorktreeRetirementKey): Promise<void>;
	markDispatching(operationId: string): Promise<void>;
	markGitRemoved(operationId: string): Promise<void>;
	finishRetirement(operationId: string): Promise<void>;
	restoreRetirement(operationId: string): Promise<void>;
	pendingRetirement(worktreePath: string): Promise<PendingRetirement | null>;
	markVerifiedReady(snapshot: WorktreeRegistrationSnapshot): Promise<void>;
	/** Drop rows keyed by the path itself (tree snapshots); never scans the database. */
	releasePathRows(worktreePath: string): Promise<number>;
}

/** -z porcelain uses empty fields as record boundaries, avoiding newline/path quoting ambiguity. */
export function parseWorktreePorcelain(
	output: string,
	truncated = false,
	maxEntries = WORKTREE_MAX_ENTRIES,
): {
	entries: WorktreeEntry[];
	truncated: boolean;
} {
	const entries: WorktreeEntry[] = [];
	let entry: WorktreeEntry | null = null;
	for (const field of output.split("\0")) {
		if (field === "") {
			if (entry) {
				if (entries.length === maxEntries) return { entries, truncated: true };
				entries.push(entry);
				entry = null;
			}
			continue;
		}
		if (field.startsWith("worktree ")) {
			const path = field.slice(9);
			if (!path || path.length > 4096 || entry) return { entries, truncated: true };
			entry = { path, head: null, branch: null, detached: false, locked: false, prunable: false };
		} else if (entry) {
			if (field.startsWith("HEAD ")) entry.head = field.slice(5, 133);
			else if (field.startsWith("branch ")) {
				if (field.length > 512) return { entries, truncated: true };
				entry.branch = field.slice(7);
			} else if (field === "detached") entry.detached = true;
			else if (field === "locked" || field.startsWith("locked ")) entry.locked = true;
			else if (field === "prunable" || field.startsWith("prunable ")) entry.prunable = true;
		}
	}
	return { entries, truncated: truncated || entry !== null };
}

/** Old Git prints paths verbatim. Grammar alone cannot distinguish embedded fake records.
 * Only an exact match to independently read registration paths can certify completeness. */
export function parseLegacyWorktreePorcelain(
	output: string,
	truncated = false,
	registeredPaths?: readonly string[],
	pathKey: (path: string) => string = (path) => path,
	maxEntries = WORKTREE_MAX_ENTRIES,
): ReturnType<typeof parseWorktreePorcelain> {
	const entries: WorktreeEntry[] = [];
	const incomplete = { entries: [] as WorktreeEntry[], truncated: true };
	let entry: WorktreeEntry | null = null;
	let hasHead = false;
	let bare = false;
	let hasBranch = false;
	const fields = output.split("\n");
	// The final split token is an end-of-line terminator, not a record separator.
	if (fields.at(-1) === "") fields.pop();
	for (const field of fields) {
		if (field === "") {
			if (entry) {
				if ((!hasHead && !bare) || entries.length === maxEntries) return incomplete;
				entries.push(entry);
				entry = null;
			}
			continue;
		}
		if (field.startsWith("worktree ")) {
			const path = field.slice(9);
			if (entry || !path || path.length > 4096 || path.includes("\0") || path.includes("\r"))
				return incomplete;
			entry = { path, head: null, branch: null, detached: false, locked: false, prunable: false };
			hasHead = false;
			bare = false;
			hasBranch = false;
		} else if (!entry || field.includes("\0")) {
			return incomplete;
		} else if (/^HEAD (?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/.test(field) && !hasHead && !bare) {
			entry.head = field.slice(5);
			hasHead = true;
		} else if (
			field.startsWith("branch refs/") &&
			field.length <= 512 &&
			!/\s/.test(field.slice(7)) &&
			!hasControlCharacters(field.slice(7)) &&
			hasHead &&
			!hasBranch &&
			!entry.detached
		) {
			entry.branch = field.slice(7);
			hasBranch = true;
		} else if (field === "detached" && hasHead && !hasBranch && !entry.detached) {
			entry.detached = true;
		} else if (field === "bare" && !hasHead && !bare) {
			bare = true;
		} else if (
			(field === "locked" || field.startsWith("locked ")) &&
			(hasHead || bare) &&
			!entry.locked
		) {
			entry.locked = true;
		} else if (
			(field === "prunable" || field.startsWith("prunable ")) &&
			(hasHead || bare) &&
			!entry.prunable
		) {
			entry.prunable = true;
		} else {
			return incomplete;
		}
	}
	if (truncated || entry !== null || !output.endsWith("\n\n") || !registeredPaths)
		return incomplete;
	// Reject newlines in raw registrations before comparing platform-specific path identities.
	const registered = new Set(registeredPaths.map(pathKey));
	if (
		registered.size !== registeredPaths.length ||
		entries.length !== registered.size ||
		registeredPaths.some((path) => /[\r\n]/.test(path) || path.includes("\0"))
	)
		return incomplete;
	for (const entry of entries) {
		if (!registered.delete(pathKey(entry.path))) return incomplete;
	}
	return { entries, truncated: false };
}

function worktreeListError(result: SafeSpawnResult): never {
	const detail = result.stderr
		.slice(0, 512)
		.replace(/\p{Cc}/gu, " ")
		.trim();
	error("WORKTREE_LIST_FAILED", `Unable to list Git worktrees${detail ? `: ${detail}` : ""}`, 409);
}

/** Sanitized one-line Git diagnostic; never the raw, possibly multi-line/control-char output. */
function gitFailureDetail(result: SafeSpawnResult): string {
	const detail = result.stderr
		.slice(0, 512)
		.replace(/\p{Cc}/gu, " ")
		.trim();
	return detail || `exit code ${result.exitCode}`;
}

/** Read only the already-authorized common Git directory, never the worktrees themselves.
 * Git 2.34's main path is the common directory with a trailing /.git removed; linked
 * paths are recorded verbatim in worktrees/<id>/gitdir (including prunable targets). */
async function readLegacyRegisteredPaths(
	target: WorktreeTarget,
	signal: AbortSignal,
	maxEntries = WORKTREE_MAX_ENTRIES,
	maxBytes = WORKTREE_MAX_OUTPUT_BYTES,
): Promise<string[]> {
	const paths = target.backend?.paths;
	const common = target.repositoryPath;
	if (!paths || !common || /[\r\n]/.test(common) || common.includes("\0"))
		throw new Error("Invalid legacy Git common directory");
	const registered = [paths.basename(common) === ".git" ? paths.dirname(common) : common];
	const directoryPath = paths.resolve(common, "worktrees");
	signal.throwIfAborted();
	const info = await lstat(directoryPath).catch((cause) => {
		if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw cause;
	});
	signal.throwIfAborted();
	if (!info) return registered;
	if (
		!info.isDirectory() ||
		info.isSymbolicLink() ||
		!paths.equals(await realpath(directoryPath), directoryPath)
	)
		throw new Error("Unsafe legacy Git registration directory");
	signal.throwIfAborted();
	const directory = await opendir(directoryPath);
	try {
		let count = 0;
		let totalBytes = 0;
		while (true) {
			signal.throwIfAborted();
			const item = await directory.read();
			signal.throwIfAborted();
			if (!item) break;
			if (++count >= maxEntries || !item.isDirectory() || item.isSymbolicLink())
				throw new Error("Incomplete legacy Git registration inventory");
			const adminPath = paths.resolve(directoryPath, item.name);
			if (!paths.equals(await realpath(adminPath), adminPath))
				throw new Error("Unsafe legacy Git registration entry");
			signal.throwIfAborted();
			const pointerPath = paths.resolve(adminPath, "gitdir");
			const pointerInfo = await lstat(pointerPath);
			signal.throwIfAborted();
			if (!pointerInfo.isFile() || pointerInfo.isSymbolicLink())
				throw new Error("Unsafe legacy Git registration file");
			// Bound reads; the lstat check also rejects symlinks on platforms without NOFOLLOW.
			const file = await open(
				pointerPath,
				constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
			);
			try {
				signal.throwIfAborted();
				const stat = await file.stat();
				signal.throwIfAborted();
				if (
					!stat.isFile() ||
					stat.dev !== pointerInfo.dev ||
					stat.ino !== pointerInfo.ino ||
					stat.size <= 0 ||
					stat.size > 16 * 1024 ||
					totalBytes + stat.size > maxBytes
				)
					throw new Error("Oversized or invalid legacy Git registration file");
				const bytes = new Uint8Array(stat.size + 1);
				const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
				signal.throwIfAborted();
				if (bytesRead !== stat.size) throw new Error("Legacy Git registration changed during read");
				totalBytes += bytesRead;
				// Remove only the file terminator, NOT embedded newlines in the pathname.
				const pointer = new TextDecoder("utf-8", { fatal: true })
					.decode(bytes.subarray(0, bytesRead))
					.replace(/\r?\n$/, "");
				if (
					!paths.isAbsolute(pointer) ||
					paths.basename(pointer) !== ".git" ||
					/[\r\n]/.test(pointer) ||
					pointer.includes("\0")
				)
					throw new Error("Ambiguous legacy Git worktree registration path");
				registered.push(paths.dirname(pointer));
			} finally {
				await file.close();
			}
		}
		return registered;
	} finally {
		await directory.close();
	}
}

/** Bound waiting even when an async filesystem/test adapter cannot cancel its pending IO. */
async function abortableRead<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
	let onAbort: (() => void) | undefined;
	try {
		return await Promise.race([
			operation,
			new Promise<never>((_resolve, reject) => {
				onAbort = () => reject(signal.reason);
				signal.addEventListener("abort", onAbort, { once: true });
				if (signal.aborted) onAbort();
			}),
		]);
	} finally {
		if (onAbort) signal.removeEventListener("abort", onAbort);
	}
}

function error(code: string, message: string, status = 400): never {
	throw new AppError(message, status, code);
}
function hasControlCharacters(value: string): boolean {
	return [...value].some(
		(character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
	);
}
function validateRef(ref: string) {
	if (ref.startsWith("-") || /\s/.test(ref) || hasControlCharacters(ref))
		error("WORKTREE_INVALID_REF", "Ref must be a bounded non-option Git revision");
}
function assertReady(target: WorktreeTarget, need: "read" | "write", workspaceKey: string) {
	const { workspace, backend } = target;
	if (workspace.workspaceKey !== workspaceKey)
		error("GIT_WORKSPACE_CHANGED", "Git workspace changed; refresh before retrying", 409);
	if (workspace.state !== "ready" || !workspace.capabilities[need])
		error("GIT_WORKSPACE_UNAVAILABLE", "Git workspace unavailable or access denied", 403);
	if (!backend || backend.kind !== "local" || workspace.deviceId !== "local")
		error("WORKTREE_UNSUPPORTED", "Remote worktree operations are not supported", 409);
	if (!workspace.rootPath || !workspace.repositoryKey || !target.repositoryPath)
		error("GIT_WORKSPACE_UNAVAILABLE", "Canonical Git identity unavailable", 409);
}
/**
 * Removal needs a healthy local checkout, and deliberately nothing less.
 *
 * The recovery target that `list()` receives exists to *show* a worktree whose directory
 * has been deleted; it carries no write capability and its repository identity comes from
 * persisted evidence rather than from a live checkout. Removal must not run on it: a
 * session sitting in an already-deleted directory has to be repaired from another session
 * of the same repository (see `capabilities.delete` in `list()`, which is false for it).
 */
function assertRemovalReady(target: WorktreeTarget, workspaceKey: string) {
	const { workspace, backend } = target;
	if (workspace.workspaceKey !== workspaceKey)
		error("GIT_WORKSPACE_CHANGED", "Git workspace changed; refresh before retrying", 409);
	if (!backend || backend.kind !== "local" || workspace.deviceId !== "local")
		error("WORKTREE_UNSUPPORTED", "Remote worktree removal is not supported", 409);
	if (!workspace.repositoryKey || !target.repositoryPath)
		error("GIT_WORKSPACE_UNAVAILABLE", "Canonical Git identity unavailable", 409);
	if (workspace.state !== "ready")
		error(
			"GIT_WORKSPACE_UNAVAILABLE",
			"Worktree removal needs a healthy working directory; start it from another session of this repository",
			409,
		);
	if (!workspace.capabilities.write)
		error("GIT_WORKSPACE_UNAVAILABLE", "Worktree retirement requires write access", 403);
}
function removalBlocker(
	code: string,
	params?: Record<string, string | number>,
	dependents?: WorktreeDependent[],
): WorktreeRemovalBlocker {
	return { code, ...(params ? { params } : {}), ...(dependents?.length ? { dependents } : {}) };
}
function samePath(left: string, right: string): boolean {
	return localPathSemantics.identityKey(left) === localPathSemantics.identityKey(right);
}
/**
 * Local Windows Git prints worktree paths with forward slashes while the registered destination
 * and every database row use the native spelling. Normalize only those entries, preserving their
 * case; POSIX paths (including literal backslashes in file names) stay untouched.
 */
function normalizeListedWorktreePaths(
	target: WorktreeTarget,
	result: ReturnType<typeof parseWorktreePorcelain>,
): ReturnType<typeof parseWorktreePorcelain> {
	const backend = target.backend;
	if (!backend || backend.kind !== "local" || backend.paths.flavor !== "windows") return result;
	for (const entry of result.entries) entry.path = backend.paths.normalize(entry.path);
	return result;
}

// Receipts are untrusted filesystem data, not typed service responses. Parse into fresh,
// bounded objects before using them for recovery or exposing a stored result.
const receiptIdentity = z
	.string()
	.min(1)
	.max(256)
	.refine((value) => !hasControlCharacters(value));
const receiptPath = z
	.string()
	.min(1)
	.max(4096)
	.refine(
		(value) => isAbsolute(value) && normalize(value) === value && !hasControlCharacters(value),
	);
const receiptHead = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const receiptBranch = z
	.string()
	.min(1)
	.max(256)
	.refine(
		(value) =>
			!value.startsWith("-") &&
			!/[\s\\~^:?*[]/.test(value) &&
			!hasControlCharacters(value) &&
			!value.includes("..") &&
			!value.includes("@{") &&
			value !== "@" &&
			!value.endsWith(".") &&
			value
				.split("/")
				.every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock")),
	);
const receiptResultSchema = z
	.object({
		outcome: z.enum(["created", "failed", "unknown"]),
		worktree: z
			.object({
				path: receiptPath,
				head: receiptHead.nullable(),
				branch: z
					.string()
					.max(267)
					.refine(
						(value) =>
							value.startsWith("refs/heads/") &&
							receiptBranch.safeParse(value.slice("refs/heads/".length)).success,
					)
					.nullable(),
				detached: z.boolean(),
				locked: z.boolean(),
				prunable: z.boolean(),
				createdAt: z.number().finite().nonnegative().nullable().optional(),
				lastCommitAt: z.number().finite().nonnegative().nullable().optional(),
			})
			.strict()
			.nullable(),
		residuals: z
			.object({ destinationExists: z.boolean().nullable(), branchExists: z.boolean().nullable() })
			.strict(),
		error: z
			.object({ code: receiptIdentity, message: z.string().max(1024) })
			.strict()
			.optional(),
	})
	.strict();
const removalEvidenceSchema = z.strictObject({
	mode: z.enum(["rows", "prune", "remove"]),
	identity: z.string().regex(/^[0-9a-f]{64}$/),
	lossDigest: z
		.string()
		.regex(/^[0-9a-f]{64}$/)
		.optional(),
});
const receiptSchema = z
	.object({
		proposalHash: z.string().regex(/^[a-f0-9]{64}$/),
		request: z.unknown(),
		repositoryKey: receiptIdentity,
		actorKey: receiptIdentity,
		deviceId: receiptIdentity,
		destination: z.string().min(1).max(4096),
		// A claimed receipt can fail validation before resolving either HEAD or branch.
		expectedHead: z.union([z.literal(""), receiptHead]),
		branchName: z.string().min(1).max(256).optional(),
		dispatchState: z.enum(["not_started", "started"]).optional(),
		commandSucceeded: z.boolean().optional(),
		result: receiptResultSchema.optional(),
	})
	.strict();
function validateReceipt(input: unknown, requestId: string): WorktreeJournalRecord {
	const parsed = receiptSchema.safeParse(input);
	if (!parsed.success) error("WORKTREE_RECEIPT_INVALID", "Invalid worktree request receipt", 409);
	const request = worktreeCreateSchema.safeParse(parsed.data.request);
	if (!request.success)
		error("WORKTREE_RECEIPT_INVALID", "Invalid original worktree proposal", 409);
	const record = { ...parsed.data, request: request.data };
	const branchName = record.branchName ?? record.request.branch.name;
	// HEAD is persisted only after all Git/path validation succeeds and before dispatch.
	// An empty HEAD therefore proves this terminal validation failure never ran worktree add.
	// Keep its original typed proposal queryable, but never use it as reconciliation evidence.
	const validationFailure =
		record.result?.outcome === "failed" &&
		record.dispatchState !== "started" &&
		record.expectedHead === "" &&
		record.commandSucceeded === undefined &&
		record.result.error !== undefined &&
		record.result.residuals.destinationExists === null &&
		record.result.residuals.branchExists === null;
	if (
		record.request.requestId !== requestId ||
		record.proposalHash !== worktreeProposalHash(record.request) ||
		record.destination !== record.request.destinationPath ||
		(record.branchName !== undefined &&
			record.request.branch.name !== undefined &&
			record.branchName !== record.request.branch.name) ||
		(!validationFailure &&
			(!receiptPath.safeParse(record.destination).success ||
				(record.branchName !== undefined && !receiptBranch.safeParse(record.branchName).success) ||
				(record.request.branch.name !== undefined &&
					!receiptBranch.safeParse(record.request.branch.name).success) ||
				(record.request.baseRef !== undefined &&
					(hasControlCharacters(record.request.baseRef) ||
						/\s/.test(record.request.baseRef) ||
						record.request.baseRef.startsWith("-"))))) ||
		(record.commandSucceeded === true && (!branchName || !record.expectedHead)) ||
		(record.dispatchState === "started" && (!branchName || !record.expectedHead)) ||
		(record.dispatchState === "not_started" &&
			(record.commandSucceeded !== undefined ||
				(record.result !== undefined &&
					(record.result.outcome !== "failed" ||
						record.result.error === undefined ||
						record.result.residuals.destinationExists !== null ||
						record.result.residuals.branchExists !== null))))
	)
		error("WORKTREE_RECEIPT_INVALID", "Inconsistent worktree request receipt", 409);
	const result = record.result;
	if (
		result &&
		(result.outcome === "created"
			? !result.worktree ||
				!branchName ||
				!record.expectedHead ||
				result.worktree.path !== record.destination ||
				result.worktree.head !== record.expectedHead ||
				result.worktree.branch !== `refs/heads/${branchName}` ||
				result.worktree.detached ||
				result.worktree.prunable ||
				result.residuals.destinationExists !== true
			: result.worktree !== null)
	)
		error("WORKTREE_RECEIPT_INVALID", "Inconsistent stored worktree result", 409);
	return record;
}

export class NarratorWorktreeService<Principal> {
	private readonly listCursorSecret = randomUUID();
	private readonly listSnapshots = new Map<string, ListSnapshot>();
	private listCacheBytes = 0;

	constructor(private readonly ports: WorktreeServicePorts<Principal>) {}

	private listCursor(id: string, offset: number): string {
		const token = `${id}:${offset}`;
		const signature = createHmac("sha256", this.listCursorSecret)
			.update(token)
			.digest("hex")
			.slice(0, 32);
		return `${token}:${signature}`;
	}

	private pruneListSnapshots(now: number) {
		for (const [id, snapshot] of this.listSnapshots) {
			if (snapshot.expiresAt <= now) {
				this.listSnapshots.delete(id);
				this.listCacheBytes -= snapshot.bytes;
			}
		}
	}

	private rememberListSnapshot(snapshot: ListSnapshot): string {
		this.pruneListSnapshots(Date.now());
		while (
			this.listSnapshots.size >= WORKTREE_LIST_CACHE_MAX_SNAPSHOTS ||
			this.listCacheBytes + snapshot.bytes > WORKTREE_LIST_CACHE_MAX_BYTES
		) {
			const oldest = this.listSnapshots.entries().next().value;
			if (!oldest) error("WORKTREE_LIST_TOO_LARGE", "List snapshot exceeds cache budget", 413);
			this.listSnapshots.delete(oldest[0]);
			this.listCacheBytes -= oldest[1].bytes;
		}
		const id = randomUUID();
		this.listSnapshots.set(id, snapshot);
		this.listCacheBytes += snapshot.bytes;
		return id;
	}

	private actorKey(principal: Principal): string {
		const key =
			this.ports.principalKey?.(principal) ?? (typeof principal === "string" ? principal : "");
		if (!key || key.length > 256 || hasControlCharacters(key))
			error("WORKTREE_ACTOR_REQUIRED", "A stable authenticated actor is required", 403);
		return key;
	}

	private async run(
		target: WorktreeTarget,
		args: string[],
		signal: AbortSignal,
		writing = false,
		maxBytes = WORKTREE_MAX_OUTPUT_BYTES,
		scope: WorktreeGitScope = { kind: "workspace" },
		/** Extra environment (`measureLoss` reads history without replacements or grafts). */
		env?: Readonly<Record<string, string | undefined>>,
		stdoutStream?: SafeSpawnOptions["stdoutStream"],
		beforeSpawn?: () => void,
	) {
		if (!target.backend || target.backend.kind !== "local")
			error(
				"WORKTREE_UNSUPPORTED",
				"Only the authorized local backend supports worktree argv",
				409,
			);
		signal.throwIfAborted();
		if (this.ports.runGit) beforeSpawn?.();
		const operation = this.ports.runGit
			? this.ports.runGit(target, args, signal, writing, scope, env, stdoutStream)
			: this.hardenedConfig(target, args, scope, writing, signal, markFailedBeforeSpawn).then(
					(config) => {
						beforeSpawn?.();
						return safeSpawn({
							cmd: [
								"git",
								"--no-optional-locks",
								...this.scopeArgv(target, scope, writing),
								...args,
							],
							timeout: writing ? WORKTREE_CREATE_TIMEOUT_MS : WORKTREE_READ_TIMEOUT_MS,
							maxOutputBytes: maxBytes,
							stdoutStream,
							killProcessTree: true,
							env: {
								...cleanGitEnv(),
								// Keep the unsupported-option diagnostic stable across server locales.
								LC_ALL: "C",
								...(config ? gitConfigEnv(config) : {}),
								// While lazy fetching is not prevented, a hardened command (never
								// `worktree add`) can use no transport at all: a promisor remote added
								// after the gate read the configuration still cannot be fetched from.
								...(config ? noTransportEnv() : {}),
								...env,
							},
							signal,
						});
					},
				);
		const result = writing ? await operation : await abortableRead(operation, signal);
		signal.throwIfAborted();
		return boundWorktreeGitResult(result, maxBytes);
	}

	/**
	 * Configuration overrides of one command (`git-exec-hardening.ts`).
	 *
	 * A worktree's configuration is untrusted: the directory may be one an agent wrote to. Every
	 * command except creation runs with hooks (directory and configuration-defined), fsmonitor
	 * and external diff disabled and without optional index writes; the commands that read the
	 * work tree (`status`, and `worktree remove`, which runs `git status` itself) also empty every
	 * configured filter and disable every configuration-defined hook by name. A git that ignores
	 * environment overrides (older than 2.31) is refused. Creation keeps the repository's own
	 * behavior (its checkout hooks and filters are what a person creating it expects).
	 *
	 * Every command that may read an object — creation included — first passes the partial-clone
	 * gate (`ensureNoUnguardedLazyFetch`): where this git is not known to honour
	 * `GIT_NO_LAZY_FETCH`, a partial clone or promisor repository is refused
	 * (`GIT_TOO_OLD_FOR_PARTIAL_CLONE`) before a missing object could be fetched lazily through
	 * the repository-configured remote. Only {@link METADATA_ONLY_WORKTREE_COMMANDS} skip it; on a
	 * git that honours the variable the gate reads nothing.
	 */
	private async hardenedConfig(
		target: WorktreeTarget,
		args: string[],
		scope: WorktreeGitScope,
		writing: boolean,
		signal: AbortSignal,
		/** Every refusal goes through it (`run` marks it as "nothing was spawned"). */
		refuse: (cause: unknown) => never = (cause) => {
			throw cause;
		},
	): Promise<Array<readonly [string, string]> | null> {
		try {
			if (args[0] === "worktree" && args[1] === "add") {
				await this.lazyFetchGate(target, scope, writing, signal);
				return null;
			}
			// Fail closed: a git that ignores the overrides would run everything they disable.
			await ensureConfigOverridesHonored();
			const config: Array<readonly [string, string]> = [...GIT_NO_EXEC_CONFIG];
			if (args[0] !== "status" && !(args[0] === "worktree" && args[1] === "remove")) {
				if (!isMetadataOnlyWorktreeCommand(args))
					await this.lazyFetchGate(target, scope, writing, signal);
				return config;
			}
			// Refuses a partial clone itself where lazy fetching is not prevented.
			const programs = await this.configuredPrograms(target, scope, writing, config, signal);
			// Git can otherwise omit an untracked case-only sibling on a case-sensitive volume.
			if (args[0] === "status" && process.platform === "linux")
				config.push(["core.ignoreCase", "false"]);
			return [...config, ...untrustedProgramOverrides(programs)];
		} catch (cause) {
			return refuse(cause);
		}
	}

	/**
	 * The partial-clone gate alone (`ensureNoUnguardedLazyFetch`), where a command of `scope`
	 * would run. A `runGit` fixture has no hardening, so it has no gate either.
	 */
	private async lazyFetchGate(
		target: WorktreeTarget,
		scope: WorktreeGitScope,
		writing: boolean,
		signal: AbortSignal,
	): Promise<void> {
		if (this.ports.runGit) return;
		await ensureNoUnguardedLazyFetch(() =>
			this.configuredPrograms(target, scope, writing, [...GIT_NO_EXEC_CONFIG], signal),
		);
	}

	/** {@link PROGRAM_CONFIG_QUERY} where the command runs: configuration only, never an object. */
	private async configuredPrograms(
		target: WorktreeTarget,
		scope: WorktreeGitScope,
		writing: boolean,
		config: ReadonlyArray<readonly [string, string]>,
		signal: AbortSignal,
	): Promise<GitConfiguredPrograms> {
		const programs = await safeSpawn({
			cmd: [
				"git",
				"--no-optional-locks",
				...this.scopeArgv(target, scope, writing),
				...PROGRAM_CONFIG_QUERY,
			],
			timeout: WORKTREE_READ_TIMEOUT_MS,
			maxOutputBytes: 64 * 1024,
			killProcessTree: true,
			env: {
				...cleanGitEnv(),
				LC_ALL: "C",
				...gitConfigEnv(config),
				...noTransportEnv(),
			},
			signal,
		});
		if (programs.exitCode === 1 && !programs.stdout) return { filters: [], hooks: [] };
		if (programs.exitCode !== 0 || programs.stdoutTruncated)
			error(
				"WORKTREE_GIT_CONFIG_UNREADABLE",
				"Cannot read the checkout's filter and hook configuration",
				409,
			);
		return parseProgramConfig(programs.stdout);
	}

	/**
	 * Addressing prefix for one command.
	 *
	 * A read-only listing may already be the recovery case where the checkout is gone,
	 * so it addresses the repository by `--git-dir`. Removal always does — the whole
	 * point is that the directory may no longer exist.
	 */
	private scopeArgv(target: WorktreeTarget, scope: WorktreeGitScope, writing: boolean): string[] {
		if (scope.kind === "repository" || (target.worktreeListOnly && !writing)) {
			if (!target.repositoryPath)
				error("GIT_WORKSPACE_UNAVAILABLE", "Canonical Git identity unavailable", 409);
			return [`--git-dir=${target.repositoryPath}`];
		}
		if (scope.kind === "directory") return ["-C", scope.path];
		return ["-C", target.workspace.rootPath ?? ""];
	}

	private async legacyEntries(
		target: WorktreeTarget,
		result: SafeSpawnResult,
		signal: AbortSignal,
	): Promise<ReturnType<typeof parseWorktreePorcelain>> {
		const incomplete = { entries: [] as WorktreeEntry[], truncated: true };
		if (result.stdoutTruncated || result.stderrTruncated) return incomplete;
		const limited = AbortSignal.any([signal, AbortSignal.timeout(WORKTREE_READ_TIMEOUT_MS)]);
		const started = performance.now();
		let abort: (() => void) | undefined;
		try {
			limited.throwIfAborted();
			const cancelled = new Promise<never>((_resolve, reject) => {
				abort = () => reject(limited.reason);
				limited.addEventListener("abort", abort, { once: true });
				if (limited.aborted) abort();
			});
			// Cancellation bounds the caller's wait. Pending async FS calls drain and close their
			// handles in finally; the scan checks limited before launching each subsequent read.
			const registered = await Promise.race([
				readLegacyRegisteredPaths(
					target,
					limited,
					WORKTREE_LIST_MAX_ENTRIES,
					WORKTREE_LIST_MAX_OUTPUT_BYTES,
				),
				cancelled,
			]);
			limited.throwIfAborted();
			return parseLegacyWorktreePorcelain(
				result.stdout,
				false,
				registered,
				target.backend?.paths.identityKey,
				WORKTREE_LIST_MAX_ENTRIES,
			);
		} catch (cause) {
			signal.throwIfAborted();
			logger.warn("Unable to verify legacy Git worktree registrations", {
				reason: String(cause).slice(0, 256),
			});
			return incomplete;
		} finally {
			if (abort) limited.removeEventListener("abort", abort);
			const elapsedMs = Math.round(performance.now() - started);
			if (elapsedMs >= 1000)
				logger.warn("Slow legacy Git registration verification", { elapsedMs });
		}
	}
	private async entries(
		target: WorktreeTarget,
		signal: AbortSignal,
		scope: WorktreeGitScope = { kind: "workspace" },
	) {
		const maxBytes = WORKTREE_LIST_MAX_OUTPUT_BYTES;
		let result = await this.run(
			target,
			["worktree", "list", "--porcelain", "-z"],
			signal,
			false,
			maxBytes,
			scope,
		);
		let legacy = false;
		// Retry only an explicit unsupported -z diagnostic, never an ordinary Git failure.
		// No capability cache: a server can change/upgrade its Git executable while running.
		if (
			result.exitCode !== 0 &&
			!result.stderrTruncated &&
			/^error: unknown (?:switch|option) [`'"]z['"`]\r?$/m.test(result.stderr)
		) {
			legacy = true;
			result = await this.run(
				target,
				["worktree", "list", "--porcelain"],
				signal,
				false,
				maxBytes,
				scope,
			);
		}
		if (result.exitCode !== 0) worktreeListError(result);
		if (legacy)
			return normalizeListedWorktreePaths(target, await this.legacyEntries(target, result, signal));
		return normalizeListedWorktreePaths(
			target,
			parseWorktreePorcelain(
				result.stdout,
				!!(result.stdoutTruncated || result.stderrTruncated),
				WORKTREE_LIST_MAX_ENTRIES,
			),
		);
	}

	/** Best-effort list metadata only; raw entries remain unchanged for creation/reconciliation. */
	private async enrichListEntries(
		target: WorktreeTarget,
		entries: WorktreeEntry[],
		signal: AbortSignal,
	): Promise<void> {
		const metadataTimeout = Math.max(
			1,
			Math.min(this.ports.metadataTimeoutMs ?? WORKTREE_READ_TIMEOUT_MS, WORKTREE_READ_TIMEOUT_MS),
		);
		const metadataSignal = AbortSignal.any([signal, AbortSignal.timeout(metadataTimeout)]);
		for (const entry of entries) {
			entry.createdAt = null;
			entry.lastCommitAt = null;
		}
		const heads = [...new Set(entries.map((entry) => entry.head))].filter(
			(head): head is string =>
				!!head && /^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/.test(head) && !/^0+$/.test(head),
		);
		const started = performance.now();
		const times = new Map<string, number>();
		const commits = async () => {
			// Bound argv size and source output; one Git child at a time, at most 128 heads per batch.
			for (let offset = 0; offset < heads.length && !metadataSignal.aborted; offset += 128) {
				try {
					const result = await this.run(
						target,
						[
							"show",
							"--no-walk",
							"--no-patch",
							"--format=%H %ct",
							...heads.slice(offset, offset + 128),
							"--",
						],
						metadataSignal,
					);
					if (result.exitCode !== 0 || result.stdoutTruncated || result.stderrTruncated) continue;
					for (const line of result.stdout.split("\n")) {
						const match = /^(\S+) (\d+)$/.exec(line);
						if (!match) continue;
						const time = Number(match[2]) * 1000;
						if (Number.isSafeInteger(time)) times.set(match[1]?.toLowerCase() ?? "", time);
					}
				} catch {
					// Missing objects or deadline leave only this batch's metadata unknown.
				}
			}
			for (const entry of entries)
				entry.lastCommitAt = times.get(entry.head?.toLowerCase() ?? "") ?? null;
		};
		let next = 0;
		const directories = async () => {
			while (next < entries.length && !metadataSignal.aborted) {
				const entry = entries[next++];
				if (!entry) return;
				let onAbort: (() => void) | undefined;
				try {
					const aborted = new Promise<never>((_resolve, reject) => {
						onAbort = () => reject(metadataSignal.reason);
						metadataSignal.addEventListener("abort", onAbort, { once: true });
						if (metadataSignal.aborted) onAbort();
					});
					const stat = await Promise.race([
						(this.ports.statDirectory ?? lstat)(entry.path),
						aborted,
					]);
					// birthtime approximates directory creation, NOT when Git registered the worktree.
					// Unsupported/zero birthtimes and non-directories are unknown; no mtime/ctime fallback.
					if (stat.isDirectory() && Number.isFinite(stat.birthtimeMs) && stat.birthtimeMs > 0)
						entry.createdAt = stat.birthtimeMs;
				} catch {
					// Prunable/missing paths and unsupported filesystem metadata stay usable.
				} finally {
					if (onAbort) metadataSignal.removeEventListener("abort", onAbort);
				}
			}
		};
		// At most four filesystem reads; after cancellation no replacement reads are launched.
		try {
			await Promise.all([commits(), ...Array.from({ length: 4 }, directories)]);
			signal.throwIfAborted();
		} finally {
			const elapsedMs = Math.round(performance.now() - started);
			if (elapsedMs >= 1000)
				logger.warn("Slow worktree list metadata", {
					elapsedMs,
					entries: entries.length,
					incomplete: metadataSignal.aborted,
				});
		}
	}

	async list(
		principal: Principal,
		narratorId: string,
		input: unknown,
		signal: AbortSignal,
	): Promise<WorktreeListResult> {
		const started = performance.now();
		const timings = {
			authorizationMs: 0,
			enumerationMs: 0,
			metadataMs: 0,
			snapshotMs: 0,
			pageMs: 0,
		};
		let stage: keyof typeof timings = "authorizationMs";
		let stageStarted = started;
		let cursorPage: boolean | null = null;
		let completed = false;
		const recordStage = (now: number) => {
			timings[stage] += Math.round(now - stageStarted);
			stageStarted = now;
		};
		const startStage = (next: keyof typeof timings) => {
			recordStage(performance.now());
			stage = next;
		};
		try {
			const { workspaceKey, limit, cursor, sort, order, search } = worktreeListSchema.parse(input);
			cursorPage = !!cursor;
			signal.throwIfAborted();
			const target = await (this.ports.authorizeList ?? this.ports.authorize)(
				principal,
				narratorId,
				"read",
				signal,
			);
			if (target.worktreeListOnly && target.workspace.state === "missing_directory") {
				if (target.workspace.workspaceKey !== workspaceKey)
					error("GIT_WORKSPACE_CHANGED", "Git workspace changed; refresh before retrying", 409);
				if (
					!target.repositoryPath ||
					!target.workspace.repositoryKey ||
					!target.backend ||
					target.backend.kind !== "local"
				)
					error("GIT_WORKSPACE_UNAVAILABLE", "Canonical repository unavailable", 409);
			} else assertReady(target, "read", workspaceKey);
			const binding = JSON.stringify([
				this.actorKey(principal),
				narratorId,
				target.workspace.repositoryKey,
				target.workspace.deviceId,
				target.repositoryPath,
				target.workspace.rootPath,
				workspaceKey,
				sort,
				order,
				search,
			]);
			startStage("snapshotMs");
			this.pruneListSnapshots(Date.now());
			let snapshot: ListSnapshot;
			let id: string | undefined;
			let offset = 0;
			if (cursor) {
				const match = /^([a-f0-9-]{36}):([1-9]\d{0,4}):([a-f0-9]{32})$/.exec(cursor);
				if (!match) error("WORKTREE_CURSOR_INVALID", "Invalid worktree cursor");
				id = match[1] ?? "";
				offset = Number(match[2]);
				const cached = this.listSnapshots.get(id);
				if (!cached)
					error("WORKTREE_CURSOR_EXPIRED", "Worktree cursor expired; reload the first page", 410);
				if (cursor !== this.listCursor(id, offset))
					error("WORKTREE_CURSOR_INVALID", "Cursor signature is invalid");
				if (cached.binding !== binding)
					error(
						"WORKTREE_CURSOR_MISMATCH",
						"Cursor does not match actor, workspace or list query",
						409,
					);
				if (offset >= cached.entries.length)
					error("WORKTREE_CURSOR_INVALID", "Cursor offset is invalid");
				snapshot = cached;
			} else {
				startStage("enumerationMs");
				const listSignal = AbortSignal.any([
					signal,
					AbortSignal.timeout(WORKTREE_READ_TIMEOUT_MS * 2),
				]);
				const result = await this.entries(target, listSignal);
				startStage("metadataMs");
				await this.enrichListEntries(target, result.entries, listSignal);
				startStage("snapshotMs");
				const needle = search.toLowerCase();
				// Local Windows entries use native separators; a path search still matches either
				// separator without making branch or POSIX file-name searches separator-insensitive.
				const windowsPaths =
					target.backend?.kind === "local" && target.backend.paths.flavor === "windows";
				const pathNeedle = windowsPaths ? needle.replaceAll("\\", "/") : needle;
				const name = (entry: WorktreeEntry) =>
					entry.branch?.replace(/^refs\/heads\//, "") ??
					entry.path.split(/[\\/]/).at(-1) ??
					entry.path;
				const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
				const entries = result.entries
					.filter(
						(entry) =>
							!needle ||
							`${name(entry)}\n${entry.branch ?? ""}\n${entry.path}`
								.toLowerCase()
								.includes(needle) ||
							(windowsPaths && entry.path.toLowerCase().replaceAll("\\", "/").includes(pathNeedle)),
					)
					.sort((a, b) => {
						const tie = compareText(name(a), name(b)) || compareText(a.path, b.path);
						if (sort === "name")
							return (
								(order === "asc" ? 1 : -1) * compareText(name(a), name(b)) ||
								compareText(a.path, b.path)
							);
						const left = a[sort] ?? null;
						const right = b[sort] ?? null;
						if (left === null || right === null)
							return left === right ? tie : left === null ? 1 : -1;
						return (order === "asc" ? 1 : -1) * (left - right) || tie;
					});
				listSignal.throwIfAborted();
				snapshot = {
					binding,
					entries,
					truncated: result.truncated,
					expiresAt: Date.now() + WORKTREE_LIST_CACHE_TTL_MS,
					bytes: Buffer.byteLength(JSON.stringify(entries)) + Buffer.byteLength(binding) + 256,
				};
				if (entries.length > limit) id = this.rememberListSnapshot(snapshot);
			}
			signal.throwIfAborted();
			startStage("pageMs");
			const entries = snapshot.entries.slice(offset, offset + limit).map((entry) => ({ ...entry }));
			const hasMore = offset + entries.length < snapshot.entries.length;
			// Removal needs both a wired retirement adapter and a healthy local checkout to
			// inspect; the write ACL itself is enforced on the removal call, not claimed here.
			const canRemove =
				!!this.ports.retirement &&
				target.workspace.state === "ready" &&
				target.workspace.deviceId === "local" &&
				target.backend?.kind === "local";
			const page: WorktreeListResult = {
				repositoryKey: target.workspace.repositoryKey,
				hasMore,
				nextCursor: hasMore && id ? this.listCursor(id, offset + entries.length) : null,
				truncated: snapshot.truncated,
				entries,
				capabilities: {
					list: true,
					create: target.workspace.capabilities.write,
					switch: false,
					delete: canRemove,
					prune: false,
					remote: false,
					reason: canRemove
						? "Create supports only existing, non-symlink parents inside the authorized repository root; removal is an explicit per-worktree retirement"
						: "Create supports only existing, non-symlink parents inside the authorized repository root; removal needs a local checkout and a wired retirement adapter",
				},
			};
			completed = true;
			return page;
		} finally {
			const now = performance.now();
			const elapsedMs = Math.round(now - started);
			if (elapsedMs >= 1000) {
				recordStage(now);
				try {
					logger.warn("Slow worktree listing", {
						elapsedMs,
						...timings,
						cursorPage,
						outcome: completed ? "complete" : signal.aborted ? "cancelled" : "error",
					});
				} catch {
					// Diagnostics must not replace the result or original error.
				}
			}
		}
	}

	/**
	 * Read-only preflight for removing one worktree.
	 *
	 * It answers three questions at once: what Git/registry state the path is in, every
	 * session that still depends on it, and what the caller must confirm before the
	 * destructive step. Nothing is written here.
	 */
	async planRemoval(
		principal: Principal,
		narratorId: string,
		input: unknown,
		signal: AbortSignal,
		settlingItemId?: string,
	): Promise<WorktreeRemovalPlan> {
		const { workspaceKey, path } = worktreeRemovalPlanSchema.parse(input);
		signal.throwIfAborted();
		const target = await this.removalTarget(principal, narratorId, path, signal);
		assertRemovalReady(target, workspaceKey);
		return (
			await this.buildRemovalPlan(
				target,
				narratorId,
				path,
				this.requireRetirement(),
				signal,
				settlingItemId,
			)
		).plan;
	}

	/**
	 * Remove one worktree after retiring everything that depends on it.
	 *
	 * Idempotent: a path whose checkout, owner row and dependents are all gone reports
	 * `already_absent`, so a retried request can never be a second destructive action.
	 */
	async remove(
		principal: Principal,
		narratorId: string,
		input: unknown,
		signal: AbortSignal,
		/** Host-only restrictions on the locked plan, before any retirement side effect. */
		assertAgentRemovalPlan?: (plan: WorktreeRemovalPlan) => void,
		authority?: WorktreeRemovalAuthority,
	): Promise<WorktreeRemovalResult> {
		const request = worktreeRemovalRequestSchema.parse(input);
		signal.throwIfAborted();
		const target = await this.removalTarget(principal, narratorId, request.path, signal);
		assertRemovalReady(target, request.workspaceKey);
		const retirement = this.requireRetirement();
		const effects: WorktreeRemovalEffects = {
			relocated: 0,
			archivedSubagents: 0,
			cancelledTasks: 0,
			closedBrowsers: 0,
			closedTerminals: 0,
			prunedRegistrations: 0,
			removedTreeSnapshots: 0,
		};
		// The same lock every Git write in this repository takes, held for the whole
		// retirement: a creation must not register this path while it is being removed.
		return this.ports.withRepositoryLock(target.workspace.repositoryKey ?? "", () =>
			this.removeLocked(
				target,
				narratorId,
				request,
				retirement,
				effects,
				signal,
				assertAgentRemovalPlan,
				authority,
			),
		);
	}

	/**
	 * Use a write grant scoped to the retirement, never a metadata-only recovery grant.
	 *
	 * It deliberately does not reuse `authorizeList`'s recovery: that path exists to keep a
	 * deleted checkout *visible*, reports no capabilities, and takes the repository identity
	 * from persisted evidence. Deleting through it would mean destroying a checkout the
	 * caller was never granted write access to inspect.
	 */
	private async removalTarget(
		principal: Principal,
		narratorId: string,
		path: string,
		signal: AbortSignal,
	): Promise<WorktreeTarget> {
		const target = this.ports.authorizeRemoval
			? await this.ports.authorizeRemoval(principal, narratorId, path, signal)
			: await this.ports.authorize(principal, narratorId, "write", signal);
		return {
			...target,
			removalActor:
				this.ports.principalKey?.(principal) ??
				(typeof principal === "string" ? principal : undefined),
		};
	}

	private requireRetirement(): WorktreeRetirementPorts {
		const retirement = this.ports.retirement;
		if (!retirement)
			error("WORKTREE_REMOVAL_UNSUPPORTED", "Worktree removal is unavailable on this host", 409);
		return retirement;
	}

	private async removalEntry(target: WorktreeTarget, requestedPath: string, signal: AbortSignal) {
		if (!isAbsolute(requestedPath) || hasControlCharacters(requestedPath))
			error("INVALID_WORKTREE_PATH", "Expected an absolute worktree path", 400);
		// The requester's checkout may have just been relocated and removed.
		const listing = await this.entries(target, signal, { kind: "repository" });
		if (listing.truncated || !listing.entries.length)
			error(
				"WORKTREE_LIST_TRUNCATED",
				"Cannot prove worktree identity from an incomplete listing",
				409,
			);
		const entry = listing.entries.find((item) => samePath(item.path, requestedPath)) ?? null;
		return { listing, entry, worktreePath: entry?.path ?? normalize(requestedPath) };
	}

	private async verifyRemovalRoot(target: WorktreeTarget, path: string, signal: AbortSignal) {
		const result = await this.run(
			target,
			["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
			signal,
			false,
			8192,
			{ kind: "directory", path },
		);
		const [root, common, ...rest] = result.stdout.trimEnd().split(/\r?\n/);
		if (
			result.exitCode !== 0 ||
			result.stdoutTruncated ||
			result.stderrTruncated ||
			!root ||
			!common ||
			rest.length ||
			!samePath(root, path) ||
			!samePath(common, target.repositoryPath ?? "")
		)
			removalChanged();
	}
	/** A registration belongs to a path. The creation receipt also binds it to a branch and actor. */
	private async originalRemovalHead(
		target: WorktreeTarget,
		registration: NonNullable<WorktreeRetirementInspection["registration"]>,
		entry: WorktreeEntry,
	): Promise<string | null> {
		if (
			!registration.ownerNarratorId ||
			!registration.createRequestId ||
			!target.removalActor ||
			!entry.branch ||
			entry.detached
		)
			return null;
		const receipt = await this.ports.journal.read(
			registration.ownerNarratorId,
			registration.createRequestId,
		);
		if (!receipt) return null;
		const record = validateReceipt(receipt, registration.createRequestId);
		if (
			record.repositoryKey !== target.workspace.repositoryKey ||
			record.deviceId !== "local" ||
			record.actorKey !== target.removalActor ||
			!samePath(record.destination, entry.path) ||
			record.result?.outcome !== "created" ||
			record.result.worktree?.branch !== entry.branch ||
			!samePath(record.result.worktree.path, entry.path)
		)
			return null;
		return record.result.worktree.head;
	}
	private async buildRemovalPlan(
		target: WorktreeTarget,
		narratorId: string,
		requestedPath: string,
		retirement: WorktreeRetirementPorts,
		signal: AbortSignal,
		settlingItemId?: string,
	) {
		const repositoryPath = target.repositoryPath ?? "";
		const { listing, entry, worktreePath } = await this.removalEntry(target, requestedPath, signal);
		const present = !!(await removalDirectory(worktreePath));
		if (
			target.removalOnlyPath &&
			(!samePath(target.removalOnlyPath, worktreePath) || !entry || entry === listing.entries[0])
		)
			error(
				"WORKTREE_REMOVAL_UNKNOWN_PATH",
				"Access is limited to the authorized linked checkout",
				403,
			);
		const inspection = await retirement.inspect({
			target,
			worktreePath,
			requestorId: narratorId,
			settlingItemId,
			signal,
		});
		if (
			target.removalOnlyPath &&
			(!inspection.registration ||
				inspection.registration.state !== "ready" ||
				inspection.registration.repositoryKey !== target.workspace.repositoryKey)
		)
			error(
				"WORKTREE_REMOVAL_UNKNOWN_PATH",
				"Narrow deletion access requires a verified ready registration",
				403,
			);
		const { registration } = inspection;
		if (
			registration?.repositoryKey &&
			registration.repositoryKey !== target.workspace.repositoryKey
		)
			error(
				"WORKTREE_REMOVAL_UNKNOWN_PATH",
				"Worktree registration belongs to another repository",
				409,
			);
		// Remove and prune read objects (`status`, `rev-list`, `worktree remove`, which runs a
		// status): a partial clone this git cannot keep from fetching lazily is a blocker, found
		// here before any runtime is torn down — even when no measurement below reads an object.
		const gate = entry ? await this.removalLazyFetchGate(target, signal) : "passed";
		const loss =
			gate === "passed"
				? await this.measureLoss(target, entry, worktreePath, present, signal)
				: null;
		const dirtyFileCount = loss?.dirtyFileCount ?? 0;
		// Every dependent has to go somewhere. A linked checkout's `repositoryPath` is the
		// Git directory, never a usable working directory, so the target is derived from
		// the listing (the main worktree) and verified to exist.
		const relocateTo = await this.relocationRoot(listing.entries, worktreePath, repositoryPath);
		// `git worktree list` reports the main worktree first; it is the repository itself
		// and can never be a removal target, whatever Git would answer.
		const mainWorktree = listing.entries[0];
		const blockers: WorktreeRemovalBlocker[] = [];
		const confirmations: WorktreeRemovalConfirmation[] = [];
		if (
			inspection.pending ||
			registration?.state === "unknown" ||
			registration?.state === "preparing"
		)
			blockers.push(removalBlocker("WORKTREE_REMOVAL_RECOVERY_REQUIRED"));
		if (registration?.unfinishedTeamItem)
			blockers.push(removalBlocker("TEAM_WORK_ITEM_NOT_FINISHED"));
		if (
			samePath(worktreePath, repositoryPath) ||
			(mainWorktree && samePath(worktreePath, mainWorktree.path))
		)
			blockers.push(removalBlocker("WORKTREE_REMOVAL_MAIN_ROOT"));
		// A path Git does not list and NarraFork never registered is not a worktree of this
		// repository, whatever the caller sent. `rows` removal still closes terminals, moves
		// sessions and drops tree-snapshot rows, so an arbitrary directory must not reach it:
		// the only accepted answers are the managed namespace or a durable owner row.
		// A path with nothing left to act on stays the idempotent `already_absent` case
		// instead, so a retried removal never turns into a refusal.
		const namespaceRoot = mainWorktree?.path ?? (repositoryPath ? dirname(repositoryPath) : "");
		const hasRemovalEffects =
			present || inspection.dependents.length > 0 || inspection.inventory.terminals > 0;
		if (
			!entry &&
			!inspection.registration &&
			hasRemovalEffects &&
			!(
				namespaceRoot &&
				localPathSemantics.contains(join(namespaceRoot, ".worktrees"), worktreePath)
			)
		)
			blockers.push(removalBlocker("WORKTREE_REMOVAL_UNKNOWN_PATH"));
		if (!relocateTo && inspection.dependents.length > 0)
			blockers.push(removalBlocker("WORKTREE_REMOVAL_NO_RELOCATION_ROOT"));
		if (entry?.locked) blockers.push(removalBlocker("WORKTREE_REMOVAL_LOCKED"));
		if (inspection.truncated)
			blockers.push(removalBlocker("WORKTREE_REMOVAL_DEPENDENTS_UNBOUNDED"));
		const { containers, volumeSnapshots } = inspection.inventory;
		if (containers > 0 || volumeSnapshots > 0)
			blockers.push(
				removalBlocker("WORKTREE_REMOVAL_RESOURCE_IN_USE", { containers, volumeSnapshots }),
			);
		if (inspection.dependents.some((item) => item.kind === "self" && item.running))
			blockers.push(removalBlocker("WORKTREE_REMOVAL_BUSY"));
		const running = inspection.dependents.filter((item) => item.kind !== "self" && item.running);
		if (running.length)
			blockers.push(removalBlocker("WORKTREE_REMOVAL_DEPENDENT_RUNNING", undefined, running));
		// A root conversation that still records this directory must be archived by the
		// user first. Archiving alone releases no protection claim — the retirement
		// relocates it afterwards — but it is the explicit answer that this conversation
		// is finished here, and it is the only checkpoint a person can actually judge.
		const unarchived = inspection.dependents.filter(
			(item) => item.kind === "primary" && item.status !== "archived",
		);
		if (unarchived.length)
			blockers.push(
				removalBlocker(
					"WORKTREE_REMOVAL_DEPENDENT_NOT_ARCHIVED",
					{ count: unarchived.length },
					unarchived,
				),
			);
		// An unanswered loss question is a refusal, never "nothing to lose".
		if (gate === "partialClone") blockers.push(removalBlocker("GIT_TOO_OLD_FOR_PARTIAL_CLONE"));
		else if (!loss) blockers.push(removalBlocker("WORKTREE_REMOVAL_STATUS_UNAVAILABLE"));
		else if (loss.submodules) blockers.push(removalBlocker("WORKTREE_REMOVAL_SUBMODULES"));
		if (loss && (loss.dirtyFileCount > 0 || !loss.dirtyExact || loss.unreachableCommits > 0))
			confirmations.push("force");
		if (entry && !inspection.registration) confirmations.push("acknowledgeUnregistered");
		if (loss?.ignoredFileCount || loss?.hiddenFileCount) confirmations.push("ignored");
		const plan: WorktreeRemovalPlan = {
			...(inspection.pending
				? { recovery: "pending" as const }
				: registration?.state === "unknown"
					? { recovery: "unknown" as const }
					: {}),
			status: blockers.length ? "blocked" : "ready",
			expectedRevision: inspection.revision,
			worktree: {
				path: worktreePath,
				branch: entry?.branch ?? null,
				head: entry?.head ?? null,
				detached: entry?.detached ?? false,
				locked: entry?.locked ?? false,
				prunable: entry?.prunable ?? false,
				mode: !entry ? "rows" : present ? "remove" : "prune",
				// The deleted checkout's own entry is removed by path; nothing else is pruned.
				pruneSiblings: 0,
				present,
				registered: !!inspection.registration,
				registrationId: inspection.registration?.id ?? null,
				state: inspection.registration?.state ?? null,
				...(inspection.registration?.unfinishedTeamItem ? { unfinishedTeamItem: true } : {}),
				ownedByRequester: false,
				ignoredCount: loss?.ignoredFileCount,
				hiddenCount: loss?.hiddenFileCount,
				ignoredSamples: loss?.ignoredSamples,
				dirty: dirtyFileCount > 0 || loss?.dirtyExact === false,
				dirtyFileCount,
				dirtyExact: loss?.dirtyExact ?? false,
				unreachableCommits: loss?.unreachableCommits ?? 0,
			},
			dependents: inspection.dependents,
			inventory: inspection.inventory,
			blockers,
			confirmations,
			relocateTo,
		};
		const protection = removalTargetClaims(plan, inspection);
		let evidence = "";
		if (!blockers.length && entry) {
			try {
				evidence = await removalEvidence(worktreePath, entry, removalFingerprint(loss));
				if (present !== (JSON.parse(evidence).mode === "remove")) removalChanged();
				if (
					registration?.ownerNarratorId === narratorId &&
					registration.scopeKind &&
					registration.scopeKind !== "unknown" &&
					registration.repositoryKey &&
					(!registration.scopeOwnerUserId || registration.scopeOwnerUserId === target.removalActor)
				) {
					// Missing legacy evidence removes only the shortcut, not the human removal path.
					plan.worktree.ownedByRequester = !!(await this.originalRemovalHead(
						target,
						registration,
						entry,
					).catch(() => null));
				}
			} catch (cause) {
				signal.throwIfAborted();
				logger.warn("Cannot confirm worktree checkout identity", {
					worktreePath,
					reason: String(cause).slice(0, 256),
				});
				blockers.push(removalBlocker("WORKTREE_REMOVAL_STATUS_UNAVAILABLE"));
			}
		}
		if (!blockers.length && !entry) evidence = await removalEvidence(worktreePath, null);
		if (!blockers.length && (entry || registration || inspection.dependents.length)) {
			const checked = await inspectProtection([protection], "worktree removal preflight", signal);
			signal.throwIfAborted();
			if (checked.status !== "clear")
				blockers.push(
					removalBlocker(
						checked.status === "protected"
							? "WORKTREE_REMOVAL_PROTECTED"
							: "WORKTREE_REMOVAL_PROTECTION_UNAVAILABLE",
						{ kind: checked.claims[0]?.kind ?? "resource" },
					),
				);
		}
		plan.status = blockers.length ? "blocked" : "ready";
		plan.digest = removalFingerprint([
			target.workspace.repositoryKey,
			target.workspace.workspaceKey,
			narratorId,
			inspection.revision,
			registration?.createRequestId,
			registration?.ownershipRevision,
			registration?.recoveryDigest,
			plan.worktree,
			plan.confirmations,
			plan.inventory,
			plan.dependents.map(({ id, kind, running, status, workspaceRevision }) => [
				id,
				kind,
				running,
				status,
				workspaceRevision,
			]),
			relocateTo,
			evidence,
		]);
		return { plan, protection, evidence, registration };
	}

	/**
	 * The partial-clone gate of a removal preflight, as a plan answer: `partialClone` when it
	 * refuses the repository, `unmeasured` when it could not tell (the configuration read failed,
	 * timed out or was over its cap; the plan is then blocked as unmeasurable, never thrown, like
	 * a failed loss measurement). Cancellation still propagates.
	 */
	private async removalLazyFetchGate(
		target: WorktreeTarget,
		signal: AbortSignal,
	): Promise<"passed" | "partialClone" | "unmeasured"> {
		try {
			// Addressed by `--git-dir` when known: the checkout being removed may be gone.
			await this.lazyFetchGate(
				target,
				target.repositoryPath ? { kind: "repository" } : { kind: "workspace" },
				false,
				signal,
			);
			return "passed";
		} catch (cause) {
			signal.throwIfAborted();
			if (isPartialCloneRefusal(cause)) return "partialClone";
			logger.warn("Worktree removal could not check for a partial clone", {
				reason: String(cause).slice(0, 256),
			});
			return "unmeasured";
		}
	}

	private async removeLocked(
		target: WorktreeTarget,
		narratorId: string,
		request: WorktreeRemovalRequest,
		retirement: WorktreeRetirementPorts,
		effects: WorktreeRemovalEffects,
		signal: AbortSignal,
		assertAgentRemovalPlan?: (plan: WorktreeRemovalPlan) => void,
		authority?: WorktreeRemovalAuthority,
	): Promise<WorktreeRemovalResult> {
		// Reality is re-read under the lock: the plan the client saw was taken outside it.
		const { plan, protection, evidence, registration } = await this.buildRemovalPlan(
			target,
			narratorId,
			request.path,
			retirement,
			signal,
			authority?.kind === "settle" ? authority.itemId : undefined,
		);
		if (plan.expectedRevision !== request.expectedRevision)
			error("WORKTREE_REMOVAL_STALE", "Workspace identity changed; reload the removal plan", 409);
		const blocker = plan.blockers[0];
		if (blocker)
			throw new AppError(
				`Worktree removal is blocked (${blocker.code})`,
				409,
				blocker.code,
				undefined,
				{ plan },
			);
		const force = plan.confirmations.includes("force");
		if (force && !request.force)
			error(
				"WORKTREE_REMOVAL_FORCE_REQUIRED",
				"Uncommitted changes or unreachable commits require explicit confirmation",
				409,
			);
		const confirmed = request.confirmedLoss;
		if (
			force &&
			(!confirmed ||
				confirmed.head !== plan.worktree.head ||
				confirmed.dirtyFileCount !== plan.worktree.dirtyFileCount ||
				confirmed.unreachableCommits !== plan.worktree.unreachableCommits ||
				confirmed.digest !== plan.digest)
		)
			removalChanged(plan);
		if (plan.confirmations.includes("ignored") && !request.acknowledgeIgnored)
			error(
				"WORKTREE_REMOVAL_IGNORED_CONFIRMATION_REQUIRED",
				"Ignored or hidden files require explicit confirmation",
				409,
			);
		if (plan.confirmations.includes("acknowledgeUnregistered") && !request.acknowledgeUnregistered)
			error(
				"WORKTREE_REMOVAL_ACKNOWLEDGEMENT_REQUIRED",
				"An unregistered worktree requires explicit confirmation",
				409,
			);
		// Git's canonical spelling: the plan already resolved it, and every side effect
		// below must address exactly the checkout that was inspected.
		const worktreePath = plan.worktree.path;
		const alreadyAbsent = (): WorktreeRemovalResult => ({
			outcome: "already_absent",
			worktree: null,
			effects,
			relocatedTo: null,
		});
		if (
			plan.worktree.mode === "rows" &&
			!plan.worktree.present &&
			!plan.worktree.registered &&
			plan.dependents.length === 0
		)
			return alreadyAbsent();
		const relocateTo = plan.relocateTo;
		if (plan.dependents.length > 0 && !relocateTo)
			error(
				"WORKTREE_REMOVAL_NO_RELOCATION_ROOT",
				"No other worktree of this repository can host the dependent sessions",
				409,
			);
		if (
			authority &&
			(authority.path !== worktreePath ||
				authority.digest !== plan.digest ||
				(authority.mode === "auto" && !automaticRemovalEligible(plan, authority.kind)))
		)
			removalChanged(plan);
		if ((request.planDigest ?? authority?.digest) !== plan.digest) removalChanged(plan);
		const operationId = randomUUID();
		const key = {
			operationId,
			worktreePath,
			repositoryKey: target.workspace.repositoryKey ?? "",
			evidence,
		};
		try {
			return await withProtectionReservation<WorktreeRemovalResult>(
				[protection],
				"worktree removal",
				async () => {
					retirement.assertRetirementReady({
						worktreePath,
						registrationId: plan.worktree.registrationId,
						recoveryDigest: registration?.recoveryDigest,
						settlingItemId: authority?.kind === "settle" ? authority.itemId : undefined,
					});
					assertAgentRemovalPlan?.(plan);
					authority?.assertCurrent(false);
					signal.throwIfAborted();
					// 1. Runtime and sessions. Terminals must go before the owner row: their foreign
					//    key is `onDelete: restrict`, and a background task would keep writing into a
					//    directory that is about to disappear.
					for (const dependent of plan.dependents) {
						const stopped = await retirement.stopRuntime({ dependent, worktreePath, signal });
						effects.cancelledTasks += stopped.cancelledTasks;
						effects.closedBrowsers += stopped.closedBrowsers;
						if (dependent.kind === "subagent") {
							await retirement.archiveSubagent(dependent);
							effects.archivedSubagents += 1;
						}
						const moved = await retirement.relocate({
							dependent,
							mode: dependent.kind === "self" ? "switch" : "repair",
							rootPath: relocateTo ?? "",
							worktreePath,
							signal,
						});
						if (moved.relocated) effects.relocated += 1;
					}
					const attachments = await retirement.releaseAttachments({
						expectedTerminals: plan.inventory.terminals,
						registrationId: plan.worktree.registrationId,
						worktreePath,
					});
					effects.closedTerminals += attachments.closedTerminals;
					authority?.assertCurrent(false);
					signal.throwIfAborted();
					const snapshot = plan.worktree.registrationId
						? await retirement.releaseRegistration({
								...key,
								registrationId: plan.worktree.registrationId,
								recoveryDigest: registration?.recoveryDigest,
								settlingItemId: authority?.kind === "settle" ? authority.itemId : undefined,
							})
						: null;
					if (plan.worktree.registrationId && !snapshot) removalChanged();
					if (!snapshot) await retirement.prepareUnregistered(key);
					let dispatched = false;
					try {
						if (plan.worktree.mode !== "rows") {
							await this.applyGuardedRemoval(
								target,
								plan,
								force,
								snapshot,
								signal,
								key,
								retirement,
								() => {
									signal.throwIfAborted();
									authority?.assertCurrent(true);
									dispatched = true;
								},
							);
						} else {
							// No disk mutation, but a path that Git now lists must not lose its registration.
							await this.verifyRemovalEvidence(target, key, signal);
							dispatched = true;
						}
						await retirement.markGitRemoved(operationId);
						effects.removedTreeSnapshots += await retirement.releasePathRows(worktreePath);
						await retirement.finishRetirement(operationId);
					} catch (failure) {
						let restored = false;
						try {
							// A refused guard and a pre-spawn error are not unknown Git outcomes.
							if (!dispatched || (await this.sameRetirementEvidence(target, key))) {
								await retirement.restoreRetirement(operationId);
								restored = true;
							}
						} catch (restoreError) {
							logger.error("Failed to reconcile a worktree retirement", {
								operationId,
								worktreePath,
								error: String(restoreError),
							});
						}
						if (!restored) {
							logger.error("Worktree retirement needs reconciliation", {
								operationId,
								worktreePath,
								dispatched,
								error: String(failure),
							});
							throw new AppError(
								"Worktree retirement is incomplete; reconcile the registration before retrying",
								409,
								"WORKTREE_REMOVAL_RECOVERY_REQUIRED",
								undefined,
								{ effects },
							);
						}
						throw failure;
					}
					// Only the deleted checkout's own Git entry was removed.
					if (plan.worktree.mode === "prune") effects.prunedRegistrations += 1;
					return {
						outcome: "removed",
						worktree:
							plan.worktree.mode === "rows"
								? null
								: {
										path: plan.worktree.path,
										head: plan.worktree.head,
										branch: plan.worktree.branch,
										detached: plan.worktree.detached,
										locked: plan.worktree.locked,
										prunable: plan.worktree.prunable,
									},
						effects,
						relocatedTo: plan.dependents.length > 0 ? relocateTo : null,
					};
				},
				signal,
			);
		} catch (cause) {
			if (cause instanceof ResourceProtectionError)
				throw new AppError(cause.message, 409, cause.code, undefined, {
					effects,
					kind: cause.inspection.claims[0]?.kind ?? "resource",
				});
			if (cause instanceof AppError && Object.values(effects).some(Boolean))
				throw new AppError(cause.message, cause.statusCode, cause.code, cause, {
					...(cause.details as object),
					effects,
				});
			throw cause;
		}
	}

	private async verifyRemovalEvidence(
		target: WorktreeTarget,
		key: WorktreeRetirementKey,
		signal: AbortSignal,
	) {
		const { entry, worktreePath } = await this.removalEntry(target, key.worktreePath, signal);
		const present = !!(await removalDirectory(worktreePath));
		const loss = await this.measureLoss(target, entry, worktreePath, present, signal);
		if (
			!loss ||
			key.evidence !==
				(await removalEvidence(worktreePath, entry, entry ? removalFingerprint(loss) : undefined))
		)
			removalChanged();
	}

	private async sameRetirementEvidence(target: WorktreeTarget, key: WorktreeRetirementKey) {
		try {
			await this.verifyRemovalEvidence(target, key, AbortSignal.timeout(WORKTREE_READ_TIMEOUT_MS));
			return true;
		} catch {
			return false;
		}
	}

	/** Explicit, single-target reconciliation. Never dispatch a destructive Git command. */
	async reconcileRemoval(
		principal: Principal,
		narratorId: string,
		input: unknown,
		signal: AbortSignal,
	): Promise<WorktreeRemovalReconcileResult> {
		const { workspaceKey, path, expectedRevision } = worktreeRemovalReconcileSchema.parse(input);
		const target = await this.removalTarget(principal, narratorId, path, signal);
		assertRemovalReady(target, workspaceKey);
		const ports = this.requireRetirement();
		const repositoryKey = target.workspace.repositoryKey ?? "";
		const conflict = (): never =>
			error(
				"WORKTREE_REMOVAL_RECOVERY_CONFLICT",
				"Cannot prove that the registration and checkout still match; inspect the worktree",
				409,
			);
		return this.ports.withRepositoryLock(
			repositoryKey,
			async (): Promise<WorktreeRemovalReconcileResult> => {
				const { listing, entry, worktreePath } = await this.removalEntry(target, path, signal);
				if (entry === listing.entries[0] || samePath(worktreePath, target.repositoryPath ?? ""))
					return conflict();
				if (target.removalOnlyPath && !samePath(target.removalOnlyPath, worktreePath))
					return conflict();
				const pending = await ports.pendingRetirement(worktreePath);
				const inspection = await ports.inspect({
					target,
					worktreePath,
					requestorId: narratorId,
					signal,
				});
				if (inspection.revision !== expectedRevision)
					error("WORKTREE_REMOVAL_STALE", "Workspace changed; reload before reconciling", 409);
				const registration = inspection.registration;
				// A narrow path grant must still refer to the same registered checkout. During
				// retirement the durable snapshot replaces the detached owner, even after Git
				// has dropped the entry. This exception never authorizes a fresh removal.
				if (target.removalOnlyPath) {
					const owner = pending ? pending.registration : registration;
					if (
						(!pending && !entry) ||
						!owner ||
						owner.state !== "ready" ||
						owner.deviceId !== "local" ||
						owner.repositoryKey !== repositoryKey ||
						owner.worktreePath !== worktreePath ||
						!owner.createRequestId
					)
						return conflict();
				}
				const present = !!(await removalDirectory(worktreePath));
				if (pending) {
					if (pending.repositoryKey !== repositoryKey || registration) return conflict();
					const operationId = pending.operationId;
					let evidence: z.infer<typeof removalEvidenceSchema>;
					try {
						evidence = removalEvidenceSchema.parse(JSON.parse(pending.evidence));
					} catch {
						return conflict();
					}
					const rows = evidence.mode === "rows";
					if ((rows && target.removalOnlyPath) || (!rows && !evidence.lossDigest))
						return conflict();
					if (pending.phase === "prepared") {
						// No Git write was dispatched. Restore the original links without making
						// the user undo edits made since the interruption. No consent is reused.
						if (entry && present) await this.verifyRemovalRoot(target, worktreePath, signal);
						const current = await removalIdentity(worktreePath, entry);
						if (current.mode !== evidence.mode || current.identity !== evidence.identity)
							return conflict();
						signal.throwIfAborted();
						await ports.restoreRetirement(operationId);
						return { outcome: "restored" };
					}
					if (!entry && (!present || rows)) {
						if (rows && !(await this.sameRetirementEvidence(target, { ...pending, worktreePath })))
							return conflict();
						await ports.markGitRemoved(operationId);
						await ports.releasePathRows(worktreePath);
						await ports.finishRetirement(operationId);
						return { outcome: "finalized" };
					}
					if (
						pending.phase === "git_removed" ||
						!(await this.sameRetirementEvidence(target, { ...pending, worktreePath }))
					)
						return conflict();
					await ports.restoreRetirement(operationId);
					return { outcome: "restored" };
				}
				if (!registration || registration.repositoryKey !== repositoryKey || inspection.pending)
					return conflict();
				if (registration.state === "ready") return { outcome: "unchanged" };
				if (
					registration.state !== "unknown" ||
					!entry ||
					!present ||
					!registration.ownerNarratorId ||
					!registration.createRequestId
				)
					return conflict();
				await this.verifyRemovalRoot(target, worktreePath, signal);
				// Normal commits can advance HEAD. Require the original tip in the current history.
				const original = await this.originalRemovalHead(target, registration, entry);
				if (!original || !entry.head || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(entry.head))
					return conflict();
				if (original !== entry.head) {
					const relation = await this.run(
						target,
						["merge-base", "--is-ancestor", original, entry.head],
						signal,
						false,
						2048,
						{ kind: "repository" },
						TRUE_HISTORY_ENV,
					);
					if (relation.exitCode !== 0 || relation.stdoutTruncated || relation.stderrTruncated)
						return conflict();
				}
				await ports.markVerifiedReady(registration as WorktreeRegistrationSnapshot);
				return { outcome: "restored" };
			},
		);
	}
	/**
	 * The destructive step, inside the protected retirement channel.
	 *
	 * The reservation re-inspects every claim (sessions, owner rows, legacy receipts) at
	 * this exact instant, so a directory that was claimed again after the relocation is
	 * still refused rather than deleted underneath its new user.
	 */
	private async applyGuardedRemoval(
		target: WorktreeTarget,
		plan: WorktreeRemovalPlan,
		force: boolean,
		snapshot: WorktreeRegistrationSnapshot | null,
		signal: AbortSignal,
		key: WorktreeRetirementKey,
		retirement: WorktreeRetirementPorts,
		beforeSpawn: () => void,
	): Promise<void> {
		const worktreePath = plan.worktree.path;
		const prune = plan.worktree.mode === "prune";
		await withProtectionReservation(
			[
				{
					// Path only: a repository key would make every session of this repository
					// the path remain protected; the early owner and mover exceptions are gone.
					deviceId: "local",
					path: worktreePath,
					// Its own legacy creation receipt is inventory of this checkout, not a user.
					retirement: { linkedCheckout: true, operationId: key.operationId },
					...(snapshot ? { retiringCreateRequestId: snapshot.createRequestId } : {}),
				},
			],
			"worktree removal",
			async () => {
				signal.throwIfAborted();
				await this.verifyRemovalEvidence(target, key, signal);
				await retirement.markDispatching(key.operationId);
				// From here the removal is dispatched: a client disconnect must neither kill Git
				// half way through the directory nor restore a row for a checkout that is gone.
				// The write keeps its own bound instead of the request's cancellation.
				const settle = AbortSignal.timeout(WORKTREE_CREATE_TIMEOUT_MS);
				const result = await this.run(
					target,
					// `git worktree remove` also drops the entry of an already-deleted checkout,
					// aimed at this path; `git worktree prune` would clear every stale entry.
					["worktree", "remove", ...(force && !prune ? ["--force"] : []), "--", worktreePath],
					settle,
					true,
					WORKTREE_MAX_OUTPUT_BYTES,
					{ kind: "repository" },
					undefined,
					undefined,
					beforeSpawn,
				);
				if (result.exitCode !== 0)
					error(
						"WORKTREE_REMOVAL_FAILED",
						`Git rejected the removal: ${gitFailureDetail(result)}`,
						409,
					);
				if (
					(await removalDirectory(worktreePath)) ||
					(await this.removalEntry(target, worktreePath, settle)).entry
				)
					error(
						"WORKTREE_REMOVAL_INCOMPLETE",
						"Git reported success but the checkout is still present",
						409,
					);
				// Only now is absence proven; the guard records that evidence for the rest
				// of this reservation instead of inferring it from a successful spawn.
				await confirmLifecyclePathRemoved(worktreePath);
			},
			signal,
		);
	}

	private async directoryPresent(path: string): Promise<boolean> {
		const node = await lstat(path).catch(() => null);
		return node?.isDirectory() === true;
	}

	/**
	 * Where dependents move to: the repository's main working tree.
	 *
	 * `git worktree list` reports the main worktree first, and `repositoryPath` is the
	 * common Git directory (`<main>/.git`), so its parent is preferred but only when the
	 * listing agrees — a bare repository's common dir has no parent checkout at all.
	 * Returns null when no candidate exists, which the caller turns into a refusal.
	 */
	private async relocationRoot(
		entries: readonly WorktreeEntry[],
		worktreePath: string,
		repositoryPath: string,
	): Promise<string | null> {
		const candidates = entries.filter((item) => !samePath(item.path, worktreePath));
		if (!candidates.length) return null;
		const mainRoot = repositoryPath ? dirname(repositoryPath) : "";
		const preferred = mainRoot
			? candidates.find((item) => samePath(item.path, mainRoot))
			: undefined;
		if (preferred && (await this.directoryPresent(preferred.path))) return preferred.path;
		for (const candidate of candidates.slice(0, 8))
			if (await this.directoryPresent(candidate.path)) return candidate.path;
		return null;
	}

	/**
	 * What deleting this checkout would lose, or null when Git could not answer.
	 *
	 * The bounded audit separates ignored work and hidden-index edits from ordinary changes.
	 * Commits are lost only when nothing else reaches them: a branch keeps its own, so only
	 * a detached HEAD can hold commits no branch, remote-tracking ref or tag contains.
	 * A failed, killed or timed-out probe is null, never zero.
	 *
	 * Without a Git entry there is nothing to ask: `rows` mode deletes nothing on disk, and
	 * `git status` in a directory Git does not list either fails (outside a repository) or
	 * walks up and reports the enclosing checkout's changes as if they were this path's.
	 */
	private async measureLoss(
		target: WorktreeTarget,
		entry: WorktreeEntry | null,
		worktreePath: string,
		present: boolean,
		signal: AbortSignal,
	): Promise<{
		dirtyFileCount: number;
		dirtyExact: boolean;
		unreachableCommits: number;
		submodules?: boolean;
		ignoredFileCount?: number;
		hiddenFileCount?: number;
		ignoredSamples?: string[];
		lossDigest?: string;
	} | null> {
		const runner =
			(
				scope: WorktreeGitScope,
				env?: Readonly<Record<string, string | undefined>>,
			): GitQueryRunner =>
			async (args, options) => {
				const result = await this.run(
					target,
					args,
					signal,
					false,
					options?.maxOutputBytes ?? WORKTREE_MAX_OUTPUT_BYTES,
					scope,
					env,
				);
				return {
					stdout: result.stdout,
					stderr: result.stderr,
					exitCode: result.exitCode,
					truncated: !!(result.stdoutTruncated || result.stderrTruncated),
				};
			};
		if (!entry) return { dirtyFileCount: 0, dirtyExact: true, unreachableCommits: 0 };
		try {
			// Never enumerate loss in a checkout whose local .git file was replaced.
			if (present) await this.verifyRemovalRoot(target, worktreePath, signal);
			if (entry.detached && (!entry.head || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(entry.head)))
				throw new Error("Cannot verify the detached worktree HEAD");
			const changes = present
				? await auditWorktreeRemovalLoss(
						worktreePath,
						signal,
						(args, probeSignal, stdoutStream) =>
							this.run(
								target,
								args,
								probeSignal,
								false,
								WORKTREE_MAX_OUTPUT_BYTES,
								{ kind: "directory", path: worktreePath },
								undefined,
								stdoutStream,
							),
						this.ports.trustedArtifacts?.(target.workspace.repositoryKey ?? ""),
					)
				: { dirtyFileCount: 0, dirtyExact: true, submodules: false };
			const head = entry.detached ? entry.head : null;
			// What would really be lost: a replacement ref or graft (repository content) claiming a
			// branch reaches the detached commit must not skip the confirmation.
			const unreachableCommits = head
				? await countCommitsOnlyReachableFrom(
						runner({ kind: "repository" }, TRUE_HISTORY_ENV),
						head,
					)
				: 0;
			return {
				...changes,
				unreachableCommits,
				submodules: !changes.dirtyFileCount && !unreachableCommits && changes.submodules,
			};
		} catch (cause) {
			signal.throwIfAborted();
			logger.warn("Worktree removal could not measure what would be lost", {
				reason: String(cause).slice(0, 256),
			});
			return null;
		}
	}

	private async resolveBranchName(
		principal: Principal,
		narratorId: string,
		explicit: string | undefined,
		requirement: string | undefined,
		seed: string,
		signal: AbortSignal,
	): Promise<string> {
		if (explicit !== undefined) return explicit;
		const generate = this.ports.generateBranchName;
		if (!generate)
			error(
				"WORKTREE_NAME_GENERATION_FAILED",
				"Summary-model naming is unavailable; retry preparation or supply a name",
				503,
			);
		const controller = new AbortController();
		const combined = AbortSignal.any([signal, controller.signal]);
		let timer: ReturnType<typeof setTimeout> | undefined;
		let abort: (() => void) | undefined;
		try {
			signal.throwIfAborted();
			const cancelled = new Promise<never>((_resolve, reject) => {
				abort = () => reject(combined.reason);
				combined.addEventListener("abort", abort, { once: true });
				timer = setTimeout(
					() => controller.abort(new Error("Worktree naming deadline exceeded")),
					Math.max(
						1,
						Math.min(
							this.ports.nameTimeoutMs ?? WORKTREE_NAME_TIMEOUT_MS,
							WORKTREE_NAME_TIMEOUT_MS,
						),
					),
				);
			});
			const suggestion = await Promise.race([
				generate(principal, narratorId, requirement, combined),
				cancelled,
			]);
			const slug = suggestion.trim().toLowerCase();
			if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(slug)) throw new Error("Invalid generated branch slug");
			return `nf/${slug}-${seed}`;
		} catch {
			signal.throwIfAborted();
			throw new AppError(
				"Summary-model naming failed or timed out; retry preparation or supply a name",
				503,
				"WORKTREE_NAME_GENERATION_FAILED",
			);
		} finally {
			if (timer) clearTimeout(timer);
			if (abort) combined.removeEventListener("abort", abort);
			controller.abort();
		}
	}

	async prepare(
		principal: Principal,
		narratorId: string,
		input: unknown,
		signal: AbortSignal,
	): Promise<WorktreePrepareResult> {
		const request = worktreePrepareSchema.parse(input);
		const target = await this.ports.authorize(principal, narratorId, "read", signal);
		assertReady(target, "read", request.workspaceKey);
		return this.ports.withRevision(narratorId, request.expectedRevision, async () => {
			const branchName = await this.resolveBranchName(
				principal,
				narratorId,
				request.branchName ?? (request.name?.trim() ? request.name : undefined),
				request.requirement,
				randomUUID().replaceAll("-", "").slice(0, 10),
				signal,
			);
			validateRef(branchName);
			const valid = await this.run(
				target,
				["check-ref-format", `refs/heads/${branchName}`],
				signal,
			);
			if (valid.exitCode !== 0) error("WORKTREE_INVALID_BRANCH", "Invalid Git branch name");
			const exists = await this.run(
				target,
				["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`],
				signal,
			);
			if (exists.exitCode === 0) error("WORKTREE_BRANCH_EXISTS", "New branch already exists", 409);
			if (exists.exitCode !== 1) error("WORKTREE_REF_FAILED", "Cannot determine branch state", 409);
			const backend = target.backend;
			const root = target.workspace.rootPath;
			if (!backend || !root)
				error("GIT_WORKSPACE_UNAVAILABLE", "Workspace identity unavailable", 409);
			let worktreeName: string;
			let destinationPath: string;
			if (request.destinationPath !== undefined) {
				destinationPath = request.destinationPath;
				worktreeName = backend.paths.basename(destinationPath);
			} else {
				worktreeName = worktreeDirectoryName(branchName);
				const repositoryRoot = this.ports.authorizeDestination
					? await this.repositoryRoot(target, signal)
					: root;
				const parent = backend.paths.resolve(repositoryRoot, ".worktrees");
				const parentStat = await lstat(parent).catch((cause) => {
					if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
					throw cause;
				});
				if (parentStat?.isSymbolicLink())
					error("WORKTREE_SYMLINK_PATH", "Default worktree parent is a symlink");
				destinationPath = backend.paths.resolve(
					parentStat?.isDirectory() ? parent : repositoryRoot,
					parentStat?.isDirectory() ? worktreeName : `nf-worktree-${worktreeName}`,
				);
			}
			await this.requireDestination(principal, narratorId, target, destinationPath, signal);
			return { branchName, worktreeName, destinationPath };
		});
	}

	/** Discover the main checkout through Git, not by interpreting a .git path as a grant. */
	private async repositoryRoot(target: WorktreeTarget, signal: AbortSignal): Promise<string> {
		await this.verifyIdentity(target, signal);
		const backend = target.backend;
		if (!backend || !target.repositoryPath)
			error("GIT_WORKSPACE_CHANGED", "Repository identity unavailable", 409);
		const candidate = backend.paths.dirname(target.repositoryPath);
		const result = await this.run(
			{ ...target, workspace: { ...target.workspace, rootPath: candidate } },
			["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
			signal,
		);
		const lines = result.stdout.trim().split("\n");
		if (
			result.exitCode !== 0 ||
			result.stdoutTruncated ||
			result.stderrTruncated ||
			lines.length !== 2 ||
			!backend.paths.equals(lines[0], candidate) ||
			!backend.paths.equals(lines[1], target.repositoryPath)
		)
			error("GIT_WORKSPACE_CHANGED", "Cannot verify the main repository checkout", 409);
		const identity = await backend.resolvePathIdentity(candidate, {
			signal,
			timeoutMs: WORKTREE_READ_TIMEOUT_MS,
		});
		if (
			!backend.paths.equals(identity.canonicalPath, candidate) ||
			identity.runtimeGeneration !== backend.runtimeGeneration
		)
			error("WORKTREE_SYMLINK_PATH", "Main repository identity is not canonical");
		return candidate;
	}

	private async requireDestination(
		principal: Principal,
		narratorId: string,
		target: WorktreeTarget,
		destination: string,
		signal: AbortSignal,
		recovery = false,
	) {
		const backend = target.backend;
		let root = target.workspace.rootPath;
		if (!backend || !root)
			error("GIT_WORKSPACE_UNAVAILABLE", "Workspace identity unavailable", 409);
		const paths = backend.paths;
		if (
			!paths.isAbsolute(destination) ||
			hasControlCharacters(destination) ||
			paths.normalize(destination) !== destination
		)
			error("WORKTREE_INVALID_PATH", "Destination must be an absolute normalized path");
		// Sibling access requires both Git identity evidence and a fresh destination grant.
		const sibling = !paths.contains(root, destination);
		if (sibling && this.ports.authorizeDestination)
			root = await this.repositoryRoot(target, signal);
		if (
			!paths.contains(root, destination) ||
			(!recovery && paths.equals(root, destination)) ||
			(target.repositoryPath && paths.contains(target.repositoryPath, destination))
		)
			error(
				"WORKTREE_DESTINATION_DENIED",
				"Destination must be inside the authorized repository root",
				403,
			);
		const identity = await backend.resolvePathIdentity(destination, {
			signal,
			timeoutMs: WORKTREE_READ_TIMEOUT_MS,
		});
		if (
			!paths.equals(identity.canonicalPath, destination) ||
			identity.runtimeGeneration !== backend.runtimeGeneration
		)
			error("WORKTREE_SYMLINK_PATH", "Symlink/junction destination identities are not supported");
		await this.ports.authorizeDestination?.(
			principal,
			narratorId,
			target,
			identity.canonicalPath,
			recovery ? "read" : "write",
			signal,
		);
		let cursor = destination;
		let first = true;
		while (!paths.equals(cursor, root)) {
			signal.throwIfAborted();
			let entry: Stats | undefined;
			try {
				entry = await lstat(cursor);
			} catch (cause) {
				if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
				if (!first) error("WORKTREE_MISSING_PARENT", "Destination parent must already exist");
			}
			if (entry?.isSymbolicLink())
				error("WORKTREE_SYMLINK_PATH", "Symlink destinations are not supported");
			if (first && entry && !recovery)
				error("WORKTREE_DESTINATION_EXISTS", "Destination already exists", 409);
			if (first && entry && recovery && !entry.isDirectory())
				error("WORKTREE_INVALID_PATH", "Recovery destination is not a directory");
			if (!first && !entry?.isDirectory())
				error("WORKTREE_INVALID_PATH", "Destination parent is not a directory");
			first = false;
			cursor = paths.dirname(cursor);
		}
		if (sibling) {
			// A nested unrelated checkout under the main directory is not the same repository.
			const parent = paths.dirname(destination);
			const result = await this.run(
				{ ...target, workspace: { ...target.workspace, rootPath: parent } },
				["rev-parse", "--path-format=absolute", "--git-common-dir"],
				signal,
			);
			if (
				result.exitCode !== 0 ||
				result.stdoutTruncated ||
				result.stderrTruncated ||
				!paths.equals(result.stdout.trim(), target.repositoryPath ?? "")
			)
				error(
					"WORKTREE_DESTINATION_DENIED",
					"Destination parent belongs to a different repository",
					403,
				);
		}
		if (!recovery) await access(paths.dirname(destination), constants.W_OK | constants.X_OK);
		return identity.canonicalPath;
	}

	private async verifyIdentity(target: WorktreeTarget, signal: AbortSignal) {
		const result = await this.run(
			target,
			["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
			signal,
		);
		if (result.exitCode !== 0 || result.stdoutTruncated || result.stderrTruncated)
			error("GIT_WORKSPACE_CHANGED", "Cannot verify the source repository identity", 409);
		const [root, repository] = result.stdout.trim().split("\n");
		const backend = target.backend;
		if (!backend || !root || !repository)
			error("GIT_WORKSPACE_CHANGED", "Invalid repository identity", 409);
		const [rootIdentity, repoIdentity] = await Promise.all([
			backend.resolvePathIdentity(root, { signal, timeoutMs: WORKTREE_READ_TIMEOUT_MS }),
			backend.resolvePathIdentity(repository, { signal, timeoutMs: WORKTREE_READ_TIMEOUT_MS }),
		]);
		if (
			!backend.paths.equals(rootIdentity.canonicalPath, target.workspace.rootPath ?? "") ||
			!backend.paths.equals(repoIdentity.canonicalPath, target.repositoryPath ?? "")
		)
			error("GIT_WORKSPACE_CHANGED", "Source repository identity changed", 409);
	}

	private async verifyBranch(
		target: WorktreeTarget,
		request: ResolvedWorktreeRequest,
		signal: AbortSignal,
	) {
		validateRef(request.branch.name);
		const branch = `refs/heads/${request.branch.name}`;
		const valid = await this.run(target, ["check-ref-format", branch], signal);
		if (valid.exitCode !== 0) error("WORKTREE_INVALID_BRANCH", "Invalid Git branch name");
		const exists = await this.run(target, ["show-ref", "--verify", "--quiet", branch], signal);
		if (exists.exitCode !== 0 && exists.exitCode !== 1)
			error("WORKTREE_REF_FAILED", "Cannot determine branch state", 409);
		if (request.branch.kind === "new" && exists.exitCode === 0)
			error("WORKTREE_BRANCH_EXISTS", "New branch already exists", 409);
		if (request.branch.kind === "existing" && exists.exitCode !== 0)
			error("WORKTREE_BRANCH_MISSING", "Existing branch does not exist", 409);
		const list = await this.entries(target, signal);
		if (list.truncated)
			error(
				"WORKTREE_LIST_TRUNCATED",
				"Cannot safely create with an incomplete worktree list",
				409,
			);
		if (list.entries.some((entry) => entry.branch === branch))
			error("WORKTREE_BRANCH_CHECKED_OUT", "Branch is already checked out", 409);
		const base = request.branch.kind === "existing" ? branch : (request.baseRef ?? "HEAD");
		validateRef(base);
		const commit = await this.run(
			target,
			["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`],
			signal,
		);
		const head = commit.stdout.trim();
		if (commit.exitCode !== 0 || commit.stdoutTruncated || !/^[a-f0-9]{40,64}$/.test(head))
			error("WORKTREE_INVALID_BASE", "Base ref must resolve to a commit");
		return head;
	}

	private async reconcile(
		target: WorktreeTarget,
		record: WorktreeJournalRecord,
	): Promise<WorktreeCreateResult> {
		if (record.dispatchState === "not_started")
			return {
				outcome: "failed",
				worktree: null,
				residuals: { destinationExists: null, branchExists: null },
				error: {
					code: "WORKTREE_NOT_DISPATCHED",
					message: "Creation stopped before Git dispatch; no creation or cleanup was dispatched",
				},
			};
		// Verification has its own bounded deadline, independent of the disconnected request.
		const signal = AbortSignal.timeout(WORKTREE_READ_TIMEOUT_MS);
		let destinationExists: boolean | null = null;
		let branchExists: boolean | null = null;
		let refusal: AppError | undefined;
		try {
			const branchName = record.branchName ?? record.request.branch.name;
			if (!branchName) throw new Error("Pending receipt has no frozen branch name");
			destinationExists = await lstat(record.destination).then(
				() => true,
				(cause) => {
					if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false;
					throw cause;
				},
			);
			await this.verifyIdentity(target, signal);
			const branch = await this.run(
				target,
				["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`],
				signal,
			);
			if (branch.exitCode === 0 || branch.exitCode === 1) branchExists = branch.exitCode === 0;
			const list = await this.entries(target, signal);
			const found = list.entries.find((entry) =>
				target.backend?.paths.equals(entry.path, record.destination),
			);
			if (
				found &&
				!found.prunable &&
				found.branch === `refs/heads/${branchName}` &&
				found.head === record.expectedHead &&
				destinationExists
			) {
				const backend = target.backend;
				if (!backend) throw new Error("Backend unavailable");
				const identity = await backend.resolvePathIdentity(record.destination, {
					signal,
					timeoutMs: WORKTREE_READ_TIMEOUT_MS,
				});
				if (!backend.paths.equals(identity.canonicalPath, record.destination))
					throw new Error("Destination identity changed");
				const probe = await this.run(
					{ ...target, workspace: { ...target.workspace, rootPath: record.destination } },
					["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
					signal,
				);
				const [root, common] = probe.stdout.trim().split("\n");
				if (
					probe.exitCode !== 0 ||
					probe.stdoutTruncated ||
					probe.stderrTruncated ||
					!root ||
					!common ||
					!backend.paths.equals(
						(await backend.resolvePathIdentity(root, { signal })).canonicalPath,
						record.destination,
					) ||
					!backend.paths.equals(
						(await backend.resolvePathIdentity(common, { signal })).canonicalPath,
						target.repositoryPath ?? "",
					)
				)
					throw new Error("Created worktree repository identity unavailable");
				if (!record.commandSucceeded) {
					// Registration and HEAD alone can precede a checkout interrupted midway.
					const status = await this.run(
						{ ...target, workspace: { ...target.workspace, rootPath: record.destination } },
						["status", "--porcelain=v1", "-z", "--untracked-files=no"],
						signal,
					);
					if (
						status.exitCode !== 0 ||
						status.stdoutTruncated ||
						status.stderrTruncated ||
						status.stdout !== ""
					)
						throw new Error("Cannot prove that interrupted checkout completed");
				}
				return {
					outcome: "created",
					// The receipt, resource row and work-item queries compare this path exactly;
					// report the registered destination spelling, not Git's path alias.
					worktree: { ...found, path: record.destination },
					residuals: { destinationExists, branchExists },
				};
			}
			if (!list.truncated && !found && branchExists !== null)
				return {
					outcome: "failed",
					worktree: null,
					residuals: { destinationExists, branchExists },
					error: {
						code: "WORKTREE_CREATE_FAILED",
						message: "No matching registered worktree; residual files or branch are left untouched",
					},
				};
		} catch (cause) {
			// An inaccessible repository, truncated evidence or lost runtime is not proof of failure.
			// A partial clone this git cannot keep from fetching lazily is named, still unknown.
			if (isPartialCloneRefusal(cause)) refusal = cause;
		}
		const unverified =
			"Creation outcome could not be verified; reuse this requestId, do not blindly retry or clean up";
		return {
			outcome: "unknown",
			worktree: null,
			residuals: { destinationExists, branchExists },
			error: refusal
				? { code: refusal.code, message: `${refusal.message}. ${unverified}`.slice(0, 1024) }
				: { code: "WORKTREE_OUTCOME_UNKNOWN", message: unverified },
		};
	}

	/** Operation lookup accepts only the tool's stable internal request identifier. */
	async getOperation(
		principal: Principal,
		narratorId: string,
		operationId: string,
		signal: AbortSignal,
	): Promise<WorktreeCreateResult> {
		const target = await this.ports.authorize(principal, narratorId, "read", signal);
		assertReady(target, "read", target.workspace.workspaceKey ?? "");
		this.actorKey(principal);
		if (typeof operationId !== "string" || !/^wt1_[a-f0-9]{64}$/.test(operationId))
			error("WORKTREE_INVALID_OPERATION", "Invalid worktree operation identifier");
		signal.throwIfAborted();
		let record: WorktreeJournalRecord | null;
		try {
			record = await this.ports.journal.read(narratorId, operationId);
		} catch (cause) {
			if (cause instanceof AppError && cause.code === "WORKTREE_RECEIPT_INVALID") throw cause;
			error("WORKTREE_RECEIPT_UNAVAILABLE", "Cannot read the original worktree receipt", 409);
		}
		if (!record) error("WORKTREE_REQUEST_NOT_FOUND", "Worktree request receipt not found", 404);
		const receipt = validateReceipt(record, operationId);
		// Reuse recovery authorization, lock and path scope checks, with the frozen old revision.
		// Recovery validates its independent read again: receipt replacement cannot bypass parsing.
		return this.reconcileRequest(principal, narratorId, receipt.request, signal);
	}

	/** Read-only receipt recovery: old revisions/roots never admit another worktree add. */
	async reconcileRequest(
		principal: Principal,
		narratorId: string,
		input: unknown,
		signal: AbortSignal,
	): Promise<WorktreeCreateResult> {
		const request = worktreeCreateSchema.parse(input);
		const initial = await this.ports.authorize(principal, narratorId, "read", signal);
		assertReady(initial, "read", initial.workspace.workspaceKey ?? "");
		const actorKey = this.actorKey(principal);
		let record: WorktreeJournalRecord | null;
		try {
			record = await this.ports.journal.read(narratorId, request.requestId);
		} catch (cause) {
			if (cause instanceof AppError && cause.code === "WORKTREE_RECEIPT_INVALID") throw cause;
			return {
				outcome: "unknown",
				worktree: null,
				residuals: { destinationExists: null, branchExists: null },
				error: {
					code: "WORKTREE_RECEIPT_UNAVAILABLE",
					message: "Cannot read the original receipt; no creation or cleanup was dispatched",
				},
			};
		}
		if (!record)
			throw new AppError("Worktree request receipt not found", 404, "WORKTREE_REQUEST_NOT_FOUND");
		record = validateReceipt(record, request.requestId);
		if (
			record.actorKey !== actorKey ||
			record.deviceId !== initial.workspace.deviceId ||
			record.repositoryKey !== initial.workspace.repositoryKey
		)
			error(
				"WORKTREE_RECOVERY_DENIED",
				"Receipt recovery requires its original actor, device and repository",
				403,
			);
		if (record.proposalHash !== worktreeProposalHash(request))
			error(
				"WORKTREE_REQUEST_CONFLICT",
				"Recovery must use the exact original creation proposal",
				409,
			);
		const receipt = record;
		return this.ports.withRepositoryLock(receipt.repositoryKey, async () => {
			const target = await this.ports.authorize(principal, narratorId, "read", signal);
			assertReady(target, "read", target.workspace.workspaceKey ?? "");
			if (
				target.workspace.repositoryKey !== receipt.repositoryKey ||
				target.workspace.deviceId !== receipt.deviceId ||
				target.backend?.runtimeGeneration !== initial.backend?.runtimeGeneration
			)
				error("WORKTREE_RECOVERY_DENIED", "Recovery repository or execution device changed", 403);
			// Runtime supplies a separate destination grant; legacy ports remain current-tree-only.
			if (this.ports.authorizeDestination) {
				await this.requireDestination(
					principal,
					narratorId,
					target,
					receipt.destination,
					signal,
					true,
				);
			} else if (
				!target.backend ||
				!target.workspace.rootPath ||
				!target.backend.paths.isAbsolute(receipt.destination) ||
				!target.backend.paths.contains(target.workspace.rootPath, receipt.destination)
			)
				error(
					"WORKTREE_RECOVERY_DENIED",
					"Return to the original or created authorized worktree to recover this receipt",
					403,
				);
			signal.throwIfAborted();
			if (receipt.result && receipt.result.outcome !== "unknown") return receipt.result;
			return this.reconcile(target, receipt);
		});
	}

	async create(
		principal: Principal,
		narratorId: string,
		input: unknown,
		signal: AbortSignal,
	): Promise<WorktreeCreateResult> {
		const request = worktreeCreateSchema.parse(input);
		// Authorize before revision resolution: that runtime path may probe private filesystem state.
		const target = await this.ports.authorize(principal, narratorId, "write", signal);
		assertReady(target, "write", request.workspaceKey);
		const actorKey = this.actorKey(principal);
		return this.ports.withRevision(narratorId, request.expectedRevision, async () => {
			return this.ports.withRepositoryLock(target.workspace.repositoryKey ?? "", async () => {
				let claim: Awaited<ReturnType<WorktreeJournal["claim"]>>;
				try {
					claim = await this.ports.journal.claim(narratorId, request.requestId, {
						proposalHash: worktreeProposalHash(request),
						request,
						repositoryKey: target.workspace.repositoryKey ?? "",
						actorKey,
						deviceId: target.workspace.deviceId,
						destination: request.destinationPath,
						expectedHead: "",
						dispatchState: "not_started",
					});
				} catch (cause) {
					if (
						cause instanceof AppError &&
						["WORKTREE_REQUEST_CONFLICT", "WORKTREE_RECEIPT_INVALID"].includes(cause.code)
					)
						throw cause;
					return {
						outcome: "unknown",
						worktree: null,
						residuals: { destinationExists: null, branchExists: null },
						error: {
							code: "WORKTREE_RECEIPT_UNAVAILABLE",
							message:
								"Cannot establish a durable request receipt; no new creation was dispatched. Keep the same requestId",
						},
					};
				}
				const record = claim.fresh
					? claim.record
					: validateReceipt(claim.record, request.requestId);
				if (!claim.fresh && record.proposalHash !== worktreeProposalHash(request))
					error(
						"WORKTREE_REQUEST_CONFLICT",
						"Replay must use the exact original creation proposal",
						409,
					);
				if (record.actorKey !== actorKey || record.deviceId !== target.workspace.deviceId)
					error(
						"WORKTREE_RECOVERY_DENIED",
						"Request receipt belongs to another actor or device",
						403,
					);
				if (record.repositoryKey !== target.workspace.repositoryKey)
					error("WORKTREE_REQUEST_CONFLICT", "Request receipt belongs to another repository", 409);
				if (!claim.fresh) {
					if (
						!target.backend ||
						!target.workspace.rootPath ||
						!target.backend.paths.isAbsolute(record.destination) ||
						!target.backend.paths.contains(target.workspace.rootPath, record.destination)
					)
						error(
							"WORKTREE_RECOVERY_DENIED",
							"Receipt replay requires the original authorized directory scope",
							403,
						);
					if (record.result && record.result.outcome !== "unknown") return record.result;
					const result = await this.reconcile(target, record);
					await this.ports.journal
						.save(narratorId, request.requestId, { ...record, result })
						.catch(() => {
							logger.warn("Unable to persist reconciled worktree receipt", {
								narratorId,
								requestId: request.requestId,
								outcome: result.outcome,
							});
						});
					return result;
				}
				let dispatched = false;
				let registeredResource: WorktreeResourceRegistration | undefined;
				const started = performance.now();
				let result: WorktreeCreateResult;
				try {
					record.destination = await this.requireDestination(
						principal,
						narratorId,
						target,
						request.destinationPath,
						signal,
					);
					const branchName = await this.resolveBranchName(
						principal,
						narratorId,
						request.branch.name,
						undefined,
						createHash("sha256")
							.update(JSON.stringify([narratorId, request.requestId]))
							.digest("hex")
							.slice(0, 10),
						signal,
					);
					record.branchName = branchName;
					const resolved: ResolvedWorktreeRequest = {
						...request,
						branch: { ...request.branch, name: branchName },
					};
					record.expectedHead = await this.verifyBranch(target, resolved, signal);
					await this.ports.journal.save(narratorId, request.requestId, record);
					const fresh = await this.ports.authorize(principal, narratorId, "write", signal);
					assertReady(fresh, "write", request.workspaceKey);
					if (
						fresh.workspace.repositoryKey !== record.repositoryKey ||
						fresh.backend?.runtimeGeneration !== target.backend?.runtimeGeneration
					)
						error("GIT_WORKSPACE_CHANGED", "Repository or backend changed before write", 409);
					await this.verifyIdentity(fresh, signal);
					await this.requireDestination(principal, narratorId, fresh, record.destination, signal);
					// Refused before any durable "started" boundary or resource registration; the
					// add re-checks right before it spawns (`hardenedConfig`).
					await this.lazyFetchGate(fresh, { kind: "workspace" }, true, signal);
					// Durable protection is admitted under the same lock used by storage cleanup.
					// A fresh receipt may reuse historical inventory after receipt loss. Only this
					// register call's actual INSERT may be retracted before Git dispatch.
					if (this.ports.resources) {
						const resource: WorktreeResourceRegistration = {
							ownerNarratorId: narratorId,
							deviceId: record.deviceId ?? "local",
							repositoryKey: record.repositoryKey,
							worktreePath: record.destination,
							createRequestId: request.requestId,
							scope: fresh.resourceScope,
						};
						const registration = await this.ports.resources.register(resource);
						if (registration && registration.inserted === true) registeredResource = resource;
					}
					signal.throwIfAborted();
					const args =
						request.branch.kind === "new"
							? ["worktree", "add", "-b", branchName, "--", record.destination, record.expectedHead]
							: ["worktree", "add", "--", record.destination, branchName];
					// Crash/lost response after this durable boundary is potentially side-effectful.
					record.dispatchState = "started";
					await this.ports.journal.save(narratorId, request.requestId, record);
					signal.throwIfAborted();
					dispatched = true;
					const execution = await this.run(fresh, args, signal, true).catch((cause) => {
						// Refused before git was spawned (say, a promisor remote added since the
						// check above): nothing was dispatched after all.
						if (typeof cause === "object" && cause !== null && failedBeforeSpawn.has(cause))
							dispatched = false;
						throw cause;
					});
					record.commandSucceeded = execution.exitCode === 0;
					result = await this.reconcile(fresh, record);
				} catch (cause) {
					if (!dispatched) record.dispatchState = "not_started";
					result = dispatched
						? await this.reconcile(target, record)
						: {
								outcome: "failed",
								worktree: null,
								residuals: { destinationExists: null, branchExists: null },
								error: {
									code: cause instanceof AppError ? cause.code : "WORKTREE_VALIDATION_FAILED",
									message:
										cause instanceof AppError
											? cause.message.slice(0, 1024)
											: "Worktree validation failed before Git execution",
								},
							};
				}
				if (claim.fresh && registeredResource && !dispatched) {
					await this.ports.resources?.releaseUndispatched?.(registeredResource).catch(() => {
						logger.warn("Unable to release undispatched worktree registration", { narratorId });
					});
				}
				if (dispatched) {
					await this.ports.resources
						?.setState(
							{
								ownerNarratorId: narratorId,
								deviceId: record.deviceId ?? "local",
								repositoryKey: record.repositoryKey,
								worktreePath: record.destination,
								createRequestId: request.requestId,
							},
							result.outcome === "created" ? "ready" : "unknown",
						)
						.catch(() => {
							logger.warn("Worktree inventory state remains protected as preparing", {
								narratorId,
							});
						});
				}
				// A save failure must not turn an already-created worktree into a claimed failure.
				await this.ports.journal
					.save(narratorId, request.requestId, { ...record, result })
					.catch(() => {
						logger.warn("Unable to persist final worktree receipt", {
							narratorId,
							requestId: request.requestId,
							outcome: result.outcome,
						});
					});
				logger.info("Narrator worktree create", {
					narratorId,
					requestId: request.requestId,
					outcome: result.outcome,
					elapsedMs: Math.round(performance.now() - started),
				});
				return result;
			});
		});
	}
}
