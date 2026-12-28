/**
 * Execution backend abstraction.
 *
 * Tools (Read/Write/Edit/Glob/Grep/Bash) historically operated directly on the
 * server's local filesystem via Bun/Node `fs`/`spawn`. To support routing those
 * operations to a *remote executor device*, we introduce an `ExecutionBackend`
 * seam: a small set of **atomic primitives** (file IO, glob, grep, process
 * execution, git diagnostics) that a backend implements.
 *
 * Design principle: keep complex, provider-agnostic logic (Edit's replacer
 * chain, Read's line-streaming/caps, Bash's watchdog/live-output/timeout
 * orchestration, snapshots, encoding detection) in the TypeScript tool layer.
 * The backend only exposes the raw IO seams those tools sit on top of. This
 * keeps the remote executor (Go) minimal — it just does IO + exec.
 *
 * `LocalBackend` is the default; it wraps the exact same Bun/Node calls the
 * tools used before, so behaviour on the local machine is unchanged.
 */

import type { GitWorkspaceRequest, GitWorkspaceResult } from "./git-workspace-rpc";
import type { PathFlavor, TargetPathSemantics } from "./path-semantics";

export type { PathFlavor, TargetPathSemantics } from "./path-semantics";

/** Identifier for the local (server) execution target. */
export const LOCAL_DEVICE_ID = "local";

/**
 * Lightweight, session-facing summary of a device that a narrator may route
 * tool calls to. Built by the session assembly layer from the DB row + live
 * connection state. Used for dynamic tool schemas (the `device` enum) and for
 * the "Execution Devices" system-prompt section.
 */
export interface DeviceSummary {
	/** Stable device id (also the value passed as the tool `device` parameter). */
	id: string;
	/** Human-friendly name shown to the model. */
	name: string;
	/** Short slug the model can also use to reference the device. */
	slug: string;
	/** Optional usage description injected into the prompt. */
	description?: string | null;
	/** Whether the device currently has a live connection. */
	online: boolean;
	/** Platform descriptor reported at handshake, when known. */
	platform?: DevicePlatform;
	/** Default working directory on the device, when known. */
	defaultCwd?: string | null;
	/**
	 * True when the device is private to the acting user. Drives the default
	 * injection mode ("my own machine should just be there") without granting any
	 * additional access — authorization already happened upstream.
	 */
	ownedByActingUser?: boolean;
	/**
	 * Project axis of the device record. Drives the default injection tier: only an
	 * administrator can register a `"global"` device, which is what makes "present
	 * in every session without being asked for" an administrative decision.
	 *
	 * Required rather than optional on purpose. An optional field would silently
	 * read as `undefined` at any construction site that forgot it, and since
	 * `undefined` is treated as project-scoped, the device would quietly stop being
	 * injected with no type error to point at the omission.
	 */
	scope: "global" | "project";
}

/** Platform descriptor a backend reports (used for prompt injection + path handling). */
export interface DevicePlatform {
	/** "linux" | "darwin" | "windows" */
	os: string;
	/** "x64" | "arm64" | ... */
	arch: string;
	/** Absolute path to the shell used for command execution. */
	shellPath?: string;
	/** Whether this shell wraps commands as a login shell (Git Bash on Windows). */
	shellLoginWrap?: boolean;
	/** "bash" | "powershell" | "cmd" */
	shellType?: string;
}

/** Minimal file stat used by tools to distinguish files/dirs and size. */
export interface FileStat {
	isDirectory: boolean;
	isFile: boolean;
	/** Size in bytes (0 for directories). */
	size: number;
	/** Canonical path after resolving parent symlinks/junctions and the final entry. */
	resolvedPath?: string;
}

/** Stable identity for one target path at a specific backend runtime generation. */
export interface PathIdentity {
	/** Absolute path after target-grammar lexical normalization. */
	lexicalPath: string;
	/** Canonical path after resolving existing ancestors and symlinks/junctions. */
	canonicalPath: string;
	/** Whether the final path existed when the identity was resolved. */
	exists: boolean;
	/** Backend runtime generation that produced this identity. */
	runtimeGeneration: number;
	/** File metadata the lookup already read, when it did; null means the path is missing. */
	stat?: FileStat | null;
}

/** A directory entry returned by listDir. */
export interface DirEntry {
	name: string;
	/**
	 * True for a real directory AND for a symlink whose target is a directory.
	 * Raw `readdir`/`ReadDir` types come from lstat, where a symlinked directory
	 * reports false; backends resolve the link so callers see the effective type.
	 */
	isDirectory: boolean;
	/**
	 * The entry is a symbolic link. Optional because older remote executors do not
	 * report it; absent means "unknown", not "not a link".
	 */
	isSymlink?: boolean;
}

/** Options for reading raw file bytes. */
export interface ReadBytesOptions {
	/** Byte offset; remote executors must negotiate fs.read.offset.v1. */
	offset?: number;
	/** Maximum number of bytes to return. Backend truncates beyond this. */
	maxBytes?: number;
	/**
	 * Canonical path identity previously returned by statFile. Backends must verify
	 * the opened file still has this identity before returning any bytes. Remote
	 * backends may require a negotiated atomic-read capability.
	 */
	expectedResolvedPath?: string;
	/** Abort signal to cancel a long read. */
	signal?: AbortSignal;
	/** Require a bounded cancellable read on remote executors (fs.read.bounded.v1). */
	timeoutMs?: number;
}

/** Options for writing raw file bytes. */
export interface WriteBytesOptions {
	/** Create only a new leaf via a bound parent directory; never follow a replaced parent. */
	exclusive?: boolean;
	/** Canonical create/existing path authorized before the write. Required for exclusive writes. */
	expectedResolvedPath?: string;
	/** Exclusive creates enforce a single bounded deadline, including parent binding. */
	signal?: AbortSignal;
	timeoutMs?: number;
}

export interface ConditionalWriteBytesOptions {
	expectedBytes: Uint8Array | null;
	expectedResolvedPath: string;
	signal?: AbortSignal;
	timeoutMs?: number;
}

export interface ReadBytesResult {
	bytes: Uint8Array;
	/** True when the read was cut off at maxBytes. */
	truncated: boolean;
	/** Total file size in bytes (may exceed bytes.length when truncated). */
	totalSize: number;
	/** Canonical path identity verified for the opened file, when available. */
	resolvedPath?: string;
}

/** Read a requested line range of a UTF-8 text file over one RPC. */
export interface ReadTextOptions {
	/** 1-based first line to return; absent means 1. */
	offsetLine?: number;
	/** Number of lines to return; absent means to the end of the scanned bytes. */
	limit?: number;
	/** Upper bound on bytes scanned from the start of the file. */
	maxBytes?: number;
	/** Canonical path identity the opened file must still have. */
	expectedResolvedPath?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
}

export interface ReadTextResult {
	lines: string[];
	/** Lines in the scanned bytes. */
	totalLines: number;
	/** The scanned bytes are a prefix of a larger file. */
	truncated: boolean;
	/** The scanned bytes are not valid UTF-8; the caller must fall back to readFileBytes. */
	encodingUnsupported: boolean;
	/** Canonical path identity verified for the opened file, when available. */
	resolvedPath?: string;
}

/** Read a complete file or fail closed when the backend only returned a prefix. */
export async function readCompleteFileBytes(
	backend: Pick<ExecutionBackend, "deviceId" | "readFileBytes">,
	filePath: string,
	opts?: ReadBytesOptions,
): Promise<ReadBytesResult> {
	const result = await backend.readFileBytes(filePath, opts);
	if (result.truncated) {
		throw new Error(
			`Complete file read required, but device ${backend.deviceId} truncated ${filePath} ` +
				`at ${result.bytes.byteLength} of ${result.totalSize} bytes.`,
		);
	}
	return result;
}

/** Cancellation/deadline for metadata RPCs used by interactive file navigation. */
export interface FileMetadataOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
}

/** Array-compatible search results; old tool callers may ignore the optional marker. */
export interface GlobMatches extends Array<string> {
	truncated?: boolean;
}

/** Options for glob scanning. */
export interface GlobOptions {
	/** Base directory to scan from. */
	cwd: string;
	/** Match dotfiles/dot-directories. */
	dot?: boolean;
	/** Maximum results to return. */
	maxResults?: number;
	/** Maximum JSON-encoded result bytes; limits collection, not just the response. */
	maxBytes?: number;
	/** Hard scan deadline, including scans with no matching entries. */
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Include directory candidates for navigation, never recursive attachment. */
	includeDirectories?: boolean;
	/** Optional literal, case-insensitive relative-path filter (not glob syntax). */
	query?: string;
}

/** Parameters for a grep (ripgrep) search. Mirrors the Grep tool surface. */
export interface GrepParams {
	pattern: string;
	/** Absolute path to search (file or directory). */
	searchPath: string;
	/** Working directory for the search process. */
	cwd: string;
	glob?: string;
	outputMode: "content" | "files_with_matches" | "count";
	beforeContext?: number;
	afterContext?: number;
	contextLines?: number;
	showLineNumbers: boolean;
	caseInsensitive?: boolean;
	fileType?: string;
	multiline?: boolean;
	/** When true, search raw bytes (--encoding none) for legacy-encoding files. */
	rawBytes?: boolean;
	/** Max stdout bytes before the search process is killed + result truncated. */
	maxBytes: number;
	/** Hard timeout in ms. */
	timeoutMs: number;
	signal?: AbortSignal;
}

/** Result of a grep search — raw stdout bytes + process status. */
export interface GrepResult {
	/** Raw stdout bytes (undecoded, so callers can charset-detect). */
	stdoutBytes: Uint8Array;
	stderr: string;
	exitCode: number;
	/** stdout was cut off at maxBytes. */
	truncatedByBytes: boolean;
	/** Process was killed by the timeout. */
	timedOut: boolean;
	/** ripgrep binary was unavailable on this backend. */
	unavailable?: boolean;
	/** ripgrep was missing so the search fell back to the system `grep` (degraded capability). */
	usedFallback?: boolean;
}

/** Parameters for starting a command process. */
export interface ExecParams {
	command: string;
	cwd: string;
	/** Whether to source shell profile (fresh-env / login shell). */
	freshEnv?: boolean;
	/** Environment overrides merged over the backend's base env. */
	env?: Record<string, string | undefined>;
	signal?: AbortSignal;
	/**
	 * Longest wall-clock budget a foreground command can reach, which the caller
	 * enforces itself (including any extension while it runs). A remote backend
	 * sizes its one-shot executor deadline to it (never below `devices.rpcTimeoutMs`),
	 * so the executor does not kill the command first.
	 * Background commands give theirs in `backgroundSession.timeoutMs` instead.
	 */
	timeoutMs?: number;
	/**
	 * Run as a durable background service that may outlive this server process: output goes
	 * to a log file instead of pipes and a manifest allows a restarted server to re-attach.
	 * Only the local Unix backend honours it; other backends ignore it and run normally.
	 */
	durableService?: { taskId: string; timeoutMs?: number };
	/**
	 * A background command. A remote backend whose executor offers durable exec sessions
	 * runs it in one, so losing the device connection or restarting NarraFork only
	 * detaches; `bind` persists the session before it is opened. Other backends ignore it.
	 */
	backgroundSession?: {
		taskId: string;
		/** Wall-clock budget; absent means none. */
		timeoutMs?: number;
		bind(binding: ExecutorSessionBinding): Promise<void>;
		/**
		 * Undo `bind` after the executor definitely refused the session (nothing runs),
		 * so the backend may run the command another way.
		 */
		unbind?(): Promise<void>;
	};
}

/** Where a background command's durable executor session lives. */
export interface ExecutorSessionBinding {
	deviceId: string;
	sessionId: string;
	timeoutMs?: number;
	startedAt: string;
}

/**
 * A running command process. Orchestration (watchdog, timeout, live-output
 * throttling, kill-tree) is handled by the Bash tool on top of this handle.
 * The handle only exposes streaming output + lifecycle control.
 */
export interface ExecHandle {
	/** OS pid, when available (local backend). Remote backends may omit it. */
	readonly pid?: number;
	/** Called for every stdout/stderr chunk (raw bytes). */
	onData(cb: (chunk: Uint8Array) => void): void;
	/** Resolves with the exit code when the process exits. */
	readonly exited: Promise<number | null>;
	/** Authoritative local lifetime barrier: process exit (or proven spawn failure)
	 * AND closed stdio. Unlike an error/abort/kill acknowledgement, resolution means
	 * execution is finished. Rejects if final termination cannot be confirmed.
	 * Backends without this barrier must make `exited` authoritative instead. */
	readonly whenSettled?: Promise<void>;
	/** True once the process has exited. */
	isExited(): boolean;
	/**
	 * After `exited` resolves: true when the backend knows the delivered output is
	 * incomplete (byte cap reached, inherited pipes force-closed, queued output
	 * abandoned). Optional — backends that cannot tell simply omit it.
	 */
	outputIncomplete?(): boolean;
	/** Terminate the process (and its process group, when supported). */
	kill(): Promise<void>;
	/**
	 * Called once the owner has committed the command's terminal state; a handle that
	 * keeps output elsewhere (an executor session) releases it here, not before.
	 */
	afterTerminalCommitted?(): Promise<void>;
	/**
	 * Present when the process enforces the timeout itself (an executor session): after
	 * `exited`, true when that deadline stopped it. The owner then waits a grace period
	 * past its own deadline so the process's verdict, and its final output, wins.
	 */
	timedOut?(): boolean;
	/**
	 * Present when the process outlives this server (an executor session): stop
	 * observing on shutdown without stopping it, so a restarted server re-attaches.
	 */
	detachForShutdown?(): void;
}

/** Parameters for git diff. */
export interface GitDiffParams {
	cwd: string;
	/** Extra args (e.g. ["--staged"], ["HEAD~1"]). */
	args?: string[];
	/** Max stdout bytes. */
	maxBytes?: number;
	signal?: AbortSignal;
}

/**
 * The execution backend contract. `LocalBackend` runs on the server;
 * `ExecutorBackend` forwards each call to a remote executor via RPC.
 */
export interface ExecutionBackend {
	/** Feature-negotiated structured remote Git; absent on local/legacy backends. */
	readonly supportsGitWorkspace?: boolean;
	readonly supportsGitWorkspaceWatch?: boolean;
	/** Status-only bounded scan. Legacy executors may still compute costly numstat. */
	readonly supportsGitWorkspaceStatus?: boolean;
	/** Independent bounded line-statistics read; never use status as a fallback. */
	readonly supportsGitLineStats?: boolean;
	/** Executor advertises the read-only commit preview operations. */
	readonly supportsGitCommitPreview?: boolean;
	/** Executor advertises the read-only branch listing. */
	readonly supportsGitBranches?: boolean;
	/** Executor advertises the `checkout` write operation. */
	readonly supportsGitBranchSwitch?: boolean;
	/** Executor advertises the `push`/`fetch` write operations. */
	readonly supportsGitRemoteSync?: boolean;
	gitWorkspace?(request: GitWorkspaceRequest, signal?: AbortSignal): Promise<GitWorkspaceResult>;
	/** Canonical fs.stat path identity capability. */
	readonly supportsFsStatResolvedPath?: boolean;
	readonly deviceId: string;
	readonly kind: "local" | "remote";
	/** Pure lexical path operations for this target. */
	readonly paths: TargetPathSemantics;
	/** Shorthand for paths.flavor, persisted with frozen execution targets. */
	readonly pathFlavor: PathFlavor;
	/** Runtime/connection generation that invalidates identities after replacement or reconnect. */
	readonly runtimeGeneration: number;
	/** Platform descriptor (may be undefined until a remote handshake completes). */
	readonly platform?: DevicePlatform;
	/**
	 * Default working directory on the backend, when known. Remote backends report
	 * the value from the device handshake; the local backend leaves it undefined so
	 * tools fall back to the narrator's cwd. Used to resolve relative tool paths and
	 * the default cwd for command execution on the correct machine.
	 */
	readonly defaultCwd?: string | null;

	/**
	 * Resolve a lexical target path to a canonical identity. Missing final paths
	 * are supported by canonicalizing the nearest existing ancestor and rebuilding
	 * the missing suffix, so create operations can be frozen safely.
	 */
	resolvePathIdentity(path: string, opts?: FileMetadataOptions): Promise<PathIdentity>;

	// ── File primitives ──────────────────────────────────────────────
	statFile(path: string, opts?: FileMetadataOptions): Promise<FileStat | null>;
	readFileBytes(path: string, opts?: ReadBytesOptions): Promise<ReadBytesResult>;
	/** Executor advertises fs.readText (a bounded UTF-8 line range in one RPC). */
	readonly supportsFsReadText?: boolean;
	/** Returns the requested lines; encodingUnsupported asks the caller to use readFileBytes. */
	readTextFile?(path: string, opts?: ReadTextOptions): Promise<ReadTextResult>;
	writeFileBytes(path: string, bytes: Uint8Array, opts?: WriteBytesOptions): Promise<void>;
	/** Executor-serialized check-and-replace, not an OS-level CAS against external writers. */
	conditionalWriteFileBytes?(
		path: string,
		bytes: Uint8Array,
		opts: ConditionalWriteBytesOptions,
	): Promise<void>;
	/** Remove one file. Must be idempotent for a missing path and must not remove directories. */
	removeFile(path: string): Promise<void>;
	mkdirp(path: string): Promise<void>;
	/** Atomically create only the final directory. False means EEXIST, never success. */
	mkdirExclusive?(
		path: string,
		opts: FileMetadataOptions & { expectedResolvedPath: string },
	): Promise<boolean>;
	listDir(path: string): Promise<DirEntry[]>;
	fileExists(path: string): Promise<boolean>;

	// ── Search ───────────────────────────────────────────────────────
	glob(pattern: string, opts: GlobOptions): Promise<GlobMatches>;
	grep(params: GrepParams): Promise<GrepResult>;

	// ── Command execution ────────────────────────────────────────────
	/** Local dispatch rejection proves no spawn. Once spawned, local execution
	 * returns a handle even on asynchronous errors, retaining its lifetime barrier. */
	execCommand(params: ExecParams): Promise<ExecHandle>;

	// ── Git diagnostics (read-only) ──────────────────────────────────
	gitStatus(cwd: string, signal?: AbortSignal): Promise<string>;
	gitDiff(params: GitDiffParams): Promise<string>;
}
