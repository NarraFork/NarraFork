/**
 * LocalBackend — the default execution backend that operates on the server's
 * own filesystem and spawns processes locally.
 *
 * This is a faithful extraction of the raw IO the tools previously performed
 * inline (Bun.file / node:fs / Bun.spawn / node:child_process). Behaviour is
 * intentionally identical so the abstraction refactor changes nothing for the
 * local target.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, constants as fsConstants, mkdirSync, type Stats } from "node:fs";
import {
	type FileHandle,
	lstat,
	open,
	readdir,
	readlink,
	realpath,
	stat,
	unlink,
} from "node:fs/promises";
import { isAbsolute, join as joinPath, posix as posixPath, resolve } from "node:path";
import { guardDiskWrite } from "../../disk-safety";
import { hotSafe } from "../../hot-safe";
import { envWithAmbientProxy } from "../../net/proxy-env";
import { getHome, IS_WINDOWS } from "../../platform";
import { normalizeRealpathResult, pathsEqualForOS } from "../../platform-path";
import { resolveRgPath } from "../../ripgrep";
import { loadSettings } from "../../settings";
import { windowsSpawnEnvironment } from "../../win-env";
import { clearInheritableHandlesBeforeSpawn } from "../../win-handle-guard";
import { WorkerHandle } from "../../worker-runtime/lifecycle";
import { type PoolWorker, WorkerPool, type WorkerTaskContext } from "../../worker-runtime/pool";
import { buildMinimalEnv, detectShell, killTree, type ShellInfo } from "../shell";
import type {
	DevicePlatform,
	DirEntry,
	ExecHandle,
	ExecParams,
	ExecutionBackend,
	FileMetadataOptions,
	FileStat,
	GitDiffParams,
	GlobMatches,
	GlobOptions,
	GrepParams,
	GrepResult,
	PathIdentity,
	ReadBytesOptions,
	ReadBytesResult,
	WriteBytesOptions,
} from "./backend";
import { LOCAL_DEVICE_ID } from "./backend";
import { isDurableServiceSupported, spawnDurableService } from "./durable-service";
import {
	exclusiveCreateOptions,
	exclusiveLocalIo,
	validateExclusiveCreateInput,
} from "./exclusive-create";
import { localPathSemantics } from "./path-semantics";

// Inline source works in both development and compiled Bun binaries without a filesystem worker.
const BOUNDED_GLOB_WORKER = `
self.onmessage = async ({ data }) => {
	try {
		const matches = [];
		let bytes = 2;
		let truncated = false;
		const query = data.query.toLowerCase();
		for await (const raw of new Bun.Glob(data.pattern).scan({ cwd: data.cwd, dot: data.dot, onlyFiles: !data.includeDirectories, followSymlinks: false })) {
			const entry = process.platform === "win32" ? raw.replaceAll(String.fromCharCode(92), "/") : raw;
			if (query && !entry.toLowerCase().includes(query)) continue;
			const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
			if (matches.length >= data.maxResults || bytes + size > data.maxBytes) { truncated = true; break; }
			matches.push(entry);
			bytes += size;
		}
		self.postMessage({ matches, truncated });
	} catch (error) { self.postMessage({ error: String(error).slice(0, 4096) }); }
};
`;

interface GlobRequest {
	pattern: string;
	cwd: string;
	dot: boolean;
	includeDirectories: boolean;
	query: string;
	maxResults: number;
	maxBytes: number;
	timeoutMs: number;
}

async function globWorker(
	context: WorkerTaskContext,
): Promise<PoolWorker<GlobRequest, GlobMatches>> {
	context.signal.throwIfAborted();
	const url = URL.createObjectURL(new Blob([BOUNDED_GLOB_WORKER], { type: "text/javascript" }));
	let handle: WorkerHandle<Worker>;
	try {
		handle = WorkerHandle.bunThread(url);
	} catch (error) {
		URL.revokeObjectURL(url);
		throw error;
	}
	const worker = handle.resource;
	// An idle pooled thread must not keep the process alive; a running scan holds a ref.
	// Bun Workers support ref/unref; the DOM Worker type does not declare them.
	const refs = worker as unknown as { ref(): void; unref(): void };
	refs.unref();
	// Only a scan that answered with matches returns this thread to the pool.
	let failed = false;
	return {
		get closed() {
			return failed || handle.closed;
		},
		async close() {
			await handle.close();
			URL.revokeObjectURL(url);
		},
		run(request, { signal }) {
			refs.ref();
			return new Promise<GlobMatches>((resolveResult, reject) => {
				const finish = (result?: GlobMatches, error?: unknown) => {
					clearTimeout(timer);
					signal.removeEventListener("abort", abort);
					worker.onmessage = null;
					worker.onerror = null;
					worker.removeEventListener("close", exited);
					refs.unref();
					if (result) resolveResult(result);
					else {
						failed = true;
						reject(error);
					}
				};
				const abort = () => finish(undefined, signal.reason ?? new Error("Glob scan aborted"));
				const exited = () => finish(undefined, new Error("Glob worker exited"));
				const timer = setTimeout(() => {
					void handle.close().catch(() => {});
					finish(undefined, new Error(`Glob scan timed out after ${request.timeoutMs}ms`));
				}, request.timeoutMs);
				worker.onmessage = (
					event: MessageEvent<{ matches?: string[]; truncated?: boolean; error?: string }>,
				) => {
					const data = event.data;
					if (typeof data?.error === "string") finish(undefined, new Error(data.error));
					else if (
						!Array.isArray(data?.matches) ||
						!data.matches.every((entry) => typeof entry === "string") ||
						typeof data.truncated !== "boolean" ||
						data.matches.length > request.maxResults
					)
						finish(undefined, new Error("Invalid glob worker response"));
					else finish(Object.assign(data.matches, { truncated: data.truncated }));
				};
				worker.onerror = (event) =>
					finish(undefined, new Error(event.message || "Glob worker failed"));
				worker.addEventListener("close", exited, { once: true });
				signal.addEventListener("abort", abort, { once: true });
				if (signal.aborted) abort();
				else
					try {
						worker.postMessage(request);
					} catch (error) {
						finish(undefined, error);
					}
			});
		},
	};
}

const globOwner = hotSafe(
	"narrafork.localBackend.globWorkers.v1",
	() =>
		new WorkerPool<GlobRequest, GlobMatches>({
			concurrency: 4,
			maxQueued: 32,
			maxQueuedBytes: 1024 * 1024,
			// The @-file popover scans on every debounced keystroke: a warm thread serves them.
			// The inline scanner keeps no state between requests; a failed or timed-out scan
			// retires its thread.
			reuse: true,
			idleTimeoutMs: 30_000,
			create: globWorker,
		}),
);

/** Stops admission synchronously and waits for pending startup and actual Worker exits. */
export function closeLocalGlobWorkers(): Promise<void> {
	return globOwner.close(new Error("Local glob workers are closed"));
}
/** Test isolation: the next scan starts a fresh thread; admission stays open. */
export function retireIdleLocalGlobWorkersForTests(): Promise<void> {
	return globOwner.retireIdle();
}

const FILE_READ_CHUNK_BYTES = 64 * 1024;
const MAX_POSIX_SYMLINKS = 40;
/**
 * Ceiling on the extra `stat` calls one `listDir` spends classifying symlinks.
 * Beyond this the remaining links are reported as non-directories rather than
 * turning a single listing into an unbounded number of syscalls.
 */
const MAX_LISTDIR_SYMLINK_PROBES = 1000;

/**
 * Bun's POSIX realpath compatibility layer currently mishandles `\\` in pathnames.
 * Resolve paths component-by-component only for that edge case so a literal
 * backslash filename still gets a canonical identity.
 */
async function resolvePosixCanonicalPath(inputPath: string): Promise<string> {
	let pending = posixPath.isAbsolute(inputPath)
		? posixPath.normalize(inputPath)
		: posixPath.resolve(inputPath);
	let symlinkCount = 0;

	while (true) {
		const parts = posixPath.normalize(pending).split("/");
		let resolved = "/";
		let restarted = false;

		for (let index = 0; index < parts.length; index++) {
			const part = parts[index];
			if (!part || part === ".") continue;
			if (part === "..") {
				resolved = posixPath.dirname(resolved);
				continue;
			}

			const candidate = posixPath.join(resolved, part);
			const entry = await lstat(candidate);
			if (entry.isSymbolicLink()) {
				if (++symlinkCount > MAX_POSIX_SYMLINKS) {
					throw new Error(`Too many symbolic links while resolving ${inputPath}`);
				}
				const target = await readlink(candidate);
				const remainder = parts.slice(index + 1).join("/");
				pending = posixPath.isAbsolute(target)
					? posixPath.join(target, remainder)
					: posixPath.join(posixPath.dirname(candidate), target, remainder);
				restarted = true;
				break;
			}
			resolved = candidate;
		}

		if (!restarted) return resolved;
	}
}

async function resolveCanonicalPath(inputPath: string): Promise<string> {
	if (IS_WINDOWS || !inputPath.includes("\\"))
		return normalizeRealpathResult(await realpath(inputPath));
	try {
		return await realpath(inputPath);
	} catch {
		return resolvePosixCanonicalPath(inputPath);
	}
}

function isMissingPathError(error: unknown): boolean {
	return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

async function resolveLocalPathIdentity(inputPath: string): Promise<PathIdentity> {
	const lexicalPath = localPathSemantics.resolve(process.cwd(), inputPath);
	try {
		return {
			lexicalPath,
			canonicalPath: await resolveCanonicalPath(lexicalPath),
			exists: true,
			runtimeGeneration: 0,
		};
	} catch (error) {
		if (!isMissingPathError(error)) throw error;
	}

	let ancestor = lexicalPath;
	const missingSegments: string[] = [];
	while (true) {
		try {
			const canonicalAncestor = await resolveCanonicalPath(ancestor);
			let canonicalPath = canonicalAncestor;
			for (let index = missingSegments.length - 1; index >= 0; index--) {
				canonicalPath = localPathSemantics.resolve(canonicalPath, missingSegments[index]);
			}
			return { lexicalPath, canonicalPath, exists: false, runtimeGeneration: 0 };
		} catch (error) {
			if (!isMissingPathError(error)) throw error;
		}

		const parent = localPathSemantics.dirname(ancestor);
		if (parent === ancestor) {
			throw new Error(`Path has no existing ancestor: ${lexicalPath}`);
		}
		const segment = ancestor.slice(parent.length).replace(/^[/\\]+/, "");
		missingSegments.push(segment);
		ancestor = parent;
	}
}

function throwIfReadAborted(signal?: AbortSignal): void {
	if (!signal?.aborted) return;
	throw signal.reason instanceof Error ? signal.reason : new Error("File read aborted");
}

function normalizeMaxBytes(maxBytes: number | undefined): number | undefined {
	if (maxBytes === undefined) return undefined;
	if (!Number.isFinite(maxBytes) || maxBytes < 0 || maxBytes >= Number.MAX_SAFE_INTEGER) {
		throw new RangeError(`Invalid maxBytes: ${maxBytes}`);
	}
	return Math.floor(maxBytes);
}

function sameFileIdentity(opened: Stats, current: Stats): boolean {
	const identityAvailable =
		opened.dev !== 0 || current.dev !== 0 || opened.ino !== 0 || current.ino !== 0;
	return !identityAvailable || (opened.dev === current.dev && opened.ino === current.ino);
}

async function openedFileResolvedPath(file: FileHandle): Promise<string | null> {
	if (process.platform !== "linux") return null;
	try {
		return await realpath(`/proc/self/fd/${file.fd}`);
	} catch {
		// /proc may be unavailable (for example in a restricted container). The
		// fstat/stat identity comparison below remains the portable fallback.
		return null;
	}
}

async function verifyOpenedFileIdentity(
	file: FileHandle,
	requestedPath: string,
	expectedResolvedPath: string,
): Promise<Stats> {
	const [openedStat, currentResolvedPath, fdResolvedPath] = await Promise.all([
		file.stat(),
		resolveCanonicalPath(requestedPath),
		openedFileResolvedPath(file),
	]);
	if (!openedStat.isFile()) {
		throw new Error(`Refusing to read non-file path: ${requestedPath}`);
	}
	if (!pathsEqualForOS(currentResolvedPath, expectedResolvedPath, process.platform)) {
		throw new Error(
			`Resolved path identity mismatch: expected ${expectedResolvedPath}, got ${currentResolvedPath}`,
		);
	}
	if (fdResolvedPath && !pathsEqualForOS(fdResolvedPath, expectedResolvedPath, process.platform)) {
		throw new Error(
			`Opened file canonical path mismatch: expected ${expectedResolvedPath}, got ${fdResolvedPath}`,
		);
	}
	const currentStat = await stat(currentResolvedPath);
	if (!sameFileIdentity(openedStat, currentStat)) {
		throw new Error(`Opened file identity no longer matches ${expectedResolvedPath}`);
	}
	return openedStat;
}

async function readOpenedFileWithLimit(
	file: FileHandle,
	maxBytes: number | undefined,
	signal?: AbortSignal,
	startOffset = 0,
): Promise<{ bytes: Uint8Array; probeTruncated: boolean }> {
	if (maxBytes !== undefined) {
		// Keep one probe byte beyond the caller-visible cap. This detects growth and
		// truncation without ever allocating or collecting the whole file.
		const buffer = new Uint8Array(maxBytes + 1);
		let offset = 0;
		while (offset < buffer.byteLength) {
			throwIfReadAborted(signal);
			const length = Math.min(FILE_READ_CHUNK_BYTES, buffer.byteLength - offset);
			const { bytesRead } = await file.read(buffer, offset, length, startOffset + offset);
			if (bytesRead === 0) break;
			offset += bytesRead;
		}
		return {
			bytes: buffer.subarray(0, Math.min(offset, maxBytes)),
			probeTruncated: offset > maxBytes,
		};
	}

	const chunks: Uint8Array[] = [];
	let total = 0;
	while (true) {
		throwIfReadAborted(signal);
		const chunk = new Uint8Array(FILE_READ_CHUNK_BYTES);
		const { bytesRead } = await file.read(chunk, 0, chunk.byteLength, startOffset + total);
		if (bytesRead === 0) break;
		chunks.push(bytesRead === chunk.byteLength ? chunk : chunk.subarray(0, bytesRead));
		total += bytesRead;
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { bytes, probeTruncated: false };
}

/** Drain a byte stream up to `maxBytes`, killing the producer once exceeded. */
async function drainBytesWithLimit(
	stream: ReadableStream<Uint8Array>,
	maxBytes: number,
	onLimit: () => void,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	let truncated = false;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			if (truncated) continue;
			if (total + value.byteLength <= maxBytes) {
				chunks.push(value);
				total += value.byteLength;
			} else {
				const remaining = maxBytes - total;
				if (remaining > 0) {
					chunks.push(value.subarray(0, remaining));
					total += remaining;
				}
				truncated = true;
				onLimit();
			}
		}
	} catch {
		// Reader released (e.g. process killed) — return what we have.
	} finally {
		reader.releaseLock();
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { bytes, truncated };
}

/** PowerShell's arguments: a fresh environment loads the profile, like a login shell. */
function powershellArgs(command: string, freshEnv: boolean): string[] {
	return freshEnv
		? ["-NonInteractive", "-Command", command]
		: ["-NoProfile", "-NonInteractive", "-Command", command];
}

/**
 * The argv `execCommand` runs `command` with, for a session of the local executor;
 * null for cmd.exe, whose command line Node passes verbatim (`/d /s /c "<command>"`)
 * and the executor would quote argument by argument, so it would not be the same
 * command line.
 */
export function executorShellArgv(
	shell: Pick<ShellInfo, "path" | "type" | "loginWrap">,
	command: string,
	freshEnv: boolean,
): string[] | null {
	if (shell.loginWrap) return [shell.path, "--login", "-c", command];
	if (shell.type === "powershell") return [shell.path, ...powershellArgs(command, freshEnv)];
	if (shell.type === "cmd") return null;
	return freshEnv ? [shell.path, "-l", "-c", command] : [shell.path, "-c", command];
}

/**
 * Start a background command in a session of the local executor, running `argv`
 * (the shell exactly as this process would run it) with the whole environment.
 * Null when the executor cannot take it now, or definitely refused it (its binding
 * is then undone): the caller runs the command its own way. A start whose outcome
 * is unknown is not retried another way, since the command may be running.
 */
async function startLocalBackgroundSession(
	params: ExecParams,
	background: NonNullable<ExecParams["backgroundSession"]>,
	env: Record<string, string | undefined>,
	argv: string[],
): Promise<ExecHandle | null> {
	const [
		{ localExecutorEndpointWithin },
		{ SESSION_DURABLE_FEATURE, SESSION_EXEC_FEATURE, SESSION_EXEC_EXACT_FEATURE },
	] = await Promise.all([
		import("../../local-executor/availability"),
		import("../../../../shared/executor-protocol"),
	]);
	// An executor without the exact feature (one started by an older NarraFork, not
	// yet upgraded) would run the command through its own login shell and environment.
	const endpoint = await localExecutorEndpointWithin([
		SESSION_DURABLE_FEATURE,
		SESSION_EXEC_FEATURE,
		SESSION_EXEC_EXACT_FEATURE,
	]);
	if (!endpoint) return null;
	const [{ startBackgroundExecSession }, { isDefiniteRefusal }] = await Promise.all([
		import("../../../services/remote-session-exec"),
		import("../../../terminal/remote-session"),
	]);
	try {
		return await startBackgroundExecSession({
			endpoint,
			command: params.command,
			exact: { cmd: argv },
			cwd: params.cwd,
			env,
			...(params.signal ? { signal: params.signal } : {}),
			background,
		});
	} catch (error) {
		// Only a start known not to have happened runs here instead: anything else (a
		// timeout, a lost answer) may have started the command in the executor already.
		if (!isDefiniteRefusal(error) || params.signal?.aborted || !background.unbind) throw error;
		await background.unbind();
		const { logger } = await import("../../logger");
		logger.warn("The local executor refused a background command; running it directly", {
			taskId: background.taskId,
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

/** Wrap a node ChildProcess into the ExecHandle contract. */
class LocalExecHandle implements ExecHandle {
	readonly pid?: number;
	private proc: ChildProcess;
	private exitedFlag = false;
	readonly exited: Promise<number | null>;
	readonly whenSettled: Promise<void>;

	constructor(proc: ChildProcess) {
		this.proc = proc;
		this.pid = proc.pid ?? undefined;
		this.exited = new Promise<number | null>((resolvePromise, reject) => {
			if (proc.exitCode !== null) {
				this.exitedFlag = true;
				resolvePromise(proc.exitCode);
				return;
			}
			proc.once("exit", (code) => {
				this.exitedFlag = true;
				resolvePromise(code ?? null);
			});
			proc.once("error", (err) => {
				// A failed kill/send is also an `error`: it says nothing about whether
				// an already-spawned process has stopped. Only absent pid proves no spawn.
				if (proc.pid === undefined) this.exitedFlag = true;
				reject(err);
			});
		});
		this.whenSettled = new Promise<void>((resolvePromise, reject) => {
			proc.once("close", () => {
				if (this.exitedFlag || proc.pid === undefined) resolvePromise();
				else reject(new Error("Local process closed without a confirmed exit"));
			});
		});
		// Other ExecHandle consumers may only await exited. Keep the independent
		// barrier observable without introducing an unhandled rejection for them.
		void this.whenSettled.catch(() => {});
	}

	onData(cb: (chunk: Uint8Array) => void): void {
		this.proc.stdout?.on("data", (c: Buffer) => cb(c));
		this.proc.stderr?.on("data", (c: Buffer) => cb(c));
	}

	isExited(): boolean {
		return this.exitedFlag;
	}

	async kill(): Promise<void> {
		await killTree(this.proc, { exited: () => this.exitedFlag });
	}
}

export class LocalBackend implements ExecutionBackend {
	readonly deviceId = LOCAL_DEVICE_ID;
	readonly kind = "local" as const;
	readonly paths = localPathSemantics;
	readonly pathFlavor = localPathSemantics.flavor;
	readonly runtimeGeneration = 0;

	get platform(): DevicePlatform {
		const shell = detectShell();
		return {
			os: process.platform,
			arch: process.arch,
			shellPath: shell.path,
			shellLoginWrap: shell.loginWrap,
			shellType: shell.type,
		};
	}

	async resolvePathIdentity(path: string, opts?: FileMetadataOptions): Promise<PathIdentity> {
		throwIfReadAborted(opts?.signal);
		const identity = await resolveLocalPathIdentity(path);
		throwIfReadAborted(opts?.signal);
		return identity;
	}

	async statFile(path: string, opts?: FileMetadataOptions): Promise<FileStat | null> {
		throwIfReadAborted(opts?.signal);
		try {
			const resolvedPath = await resolveCanonicalPath(path);
			const st = await stat(resolvedPath);
			throwIfReadAborted(opts?.signal);
			return {
				isDirectory: st.isDirectory(),
				isFile: st.isFile(),
				size: st.size,
				resolvedPath,
			};
		} catch {
			throwIfReadAborted(opts?.signal);
			return null;
		}
	}

	async fileExists(path: string): Promise<boolean> {
		return existsSync(path);
	}

	async readFileBytes(path: string, opts?: ReadBytesOptions): Promise<ReadBytesResult> {
		throwIfReadAborted(opts?.signal);
		const maxBytes = normalizeMaxBytes(opts?.maxBytes);
		const offset = opts?.offset ?? 0;
		if (
			!Number.isSafeInteger(offset) ||
			offset < 0 ||
			(opts?.offset !== undefined && maxBytes === undefined)
		)
			throw new RangeError("Positional reads require a nonnegative safe offset and maxBytes");
		const resolvedPath = await resolveCanonicalPath(path);
		const expectedResolvedPath = opts?.expectedResolvedPath ?? resolvedPath;
		if (!pathsEqualForOS(resolvedPath, expectedResolvedPath, process.platform)) {
			throw new Error(
				`Resolved path identity mismatch: expected ${expectedResolvedPath}, got ${resolvedPath}`,
			);
		}

		const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
		// Non-blocking open prevents a raced-in FIFO from hanging before fstat rejects it.
		const flags = IS_WINDOWS ? "r" : fsConstants.O_RDONLY | noFollow | fsConstants.O_NONBLOCK;
		const file = await open(resolvedPath, flags);
		try {
			const openedStat = await verifyOpenedFileIdentity(file, path, expectedResolvedPath);
			const read = await readOpenedFileWithLimit(file, maxBytes, opts?.signal, offset);
			// Revalidate after the read so a final-entry or parent-directory swap that
			// happened while bytes were in flight cannot be returned to the caller.
			const finalStat = await verifyOpenedFileIdentity(file, path, expectedResolvedPath);
			const totalSize = Math.max(openedStat.size, finalStat.size, read.bytes.byteLength);
			return {
				bytes: read.bytes,
				truncated: read.probeTruncated || (maxBytes !== undefined && totalSize > offset + maxBytes),
				totalSize,
				resolvedPath: expectedResolvedPath,
			};
		} finally {
			await file.close();
		}
	}

	async writeFileBytes(path: string, bytes: Uint8Array, opts?: WriteBytesOptions): Promise<void> {
		const expectedResolvedPath = opts?.expectedResolvedPath;
		if (opts?.exclusive) {
			validateExclusiveCreateInput(path, bytes);
			validateExclusiveCreateInput(expectedResolvedPath);
			const budget = exclusiveCreateOptions(opts);
			const identity = await this.resolvePathIdentity(path, budget);
			if (!this.paths.equals(identity.canonicalPath, expectedResolvedPath))
				throw new Error("File canonical identity changed before exclusive creation");
			await guardDiskWrite(expectedResolvedPath, bytes.byteLength);
			await exclusiveLocalIo.write(expectedResolvedPath, bytes, budget.signal);
			return;
		}
		// Preserve ordinary Write semantics; only exclusive creates use the stricter primitive.
		await guardDiskWrite(expectedResolvedPath ?? path, bytes.byteLength);
		if (!expectedResolvedPath) {
			await Bun.write(path, bytes);
			return;
		}
		const identity = await resolveLocalPathIdentity(path);
		if (!pathsEqualForOS(identity.canonicalPath, expectedResolvedPath, process.platform)) {
			throw new Error(
				`Resolved path identity mismatch before write: expected ${expectedResolvedPath}, ` +
					`got ${identity.canonicalPath}`,
			);
		}
		// Write the already-authorized canonical path rather than re-traversing the lexical alias.
		await Bun.write(expectedResolvedPath, bytes);
	}

	async removeFile(path: string): Promise<void> {
		try {
			const stat = await lstat(path);
			if (stat.isDirectory()) throw new Error(`Refusing to remove directory: ${path}`);
			await unlink(path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
	}

	async mkdirp(path: string): Promise<void> {
		mkdirSync(path, { recursive: true });
	}

	async mkdirExclusive(
		path: string,
		opts: FileMetadataOptions & { expectedResolvedPath: string },
	): Promise<boolean> {
		validateExclusiveCreateInput(path);
		validateExclusiveCreateInput(opts.expectedResolvedPath);
		const budget = exclusiveCreateOptions(opts);
		const identity = await this.resolvePathIdentity(path, budget);
		if (!this.paths.equals(identity.canonicalPath, opts.expectedResolvedPath))
			throw new Error("Directory canonical identity changed before exclusive creation");
		return exclusiveLocalIo.mkdir(opts.expectedResolvedPath, budget.signal);
	}

	/**
	 * List one directory level, resolving symlinks to their effective type.
	 *
	 * `withFileTypes` reports lstat flags, so a symlink pointing at a directory
	 * answers `isDirectory() === false`; without the extra stat, Read's listing
	 * renders symlinked directories as plain files (no trailing `/`).
	 *
	 * Only symlinks are probed, and the probe budget is capped: a directory holding
	 * a huge number of links must not turn one listing into thousands of syscalls.
	 * A link that dangles or cycles is reported as a non-directory rather than
	 * failing the listing.
	 */
	async listDir(path: string): Promise<DirEntry[]> {
		const entries = await readdir(path, { withFileTypes: true });
		let probesLeft = MAX_LISTDIR_SYMLINK_PROBES;
		const out: DirEntry[] = [];
		for (const e of entries) {
			if (!e.isSymbolicLink()) {
				out.push({ name: e.name, isDirectory: e.isDirectory(), isSymlink: false });
				continue;
			}
			let isDirectory = false;
			if (probesLeft > 0) {
				probesLeft--;
				try {
					isDirectory = (await stat(joinPath(path, e.name))).isDirectory();
				} catch {
					// Dangling or cyclic link — not a directory.
				}
			}
			out.push({ name: e.name, isDirectory, isSymlink: true });
		}
		return out;
	}

	async glob(pattern: string, opts: GlobOptions): Promise<GlobMatches> {
		throwIfReadAborted(opts.signal);
		const maxResults = opts.maxResults ?? 500;
		const maxBytes = opts.maxBytes ?? 256 * 1024;
		const timeoutMs = opts.timeoutMs ?? 10_000;
		if (![maxResults, maxBytes, timeoutMs].every((n) => Number.isSafeInteger(n) && n > 0)) {
			throw new RangeError("Glob limits must be positive safe integers");
		}
		// Bun's glob can scan without yielding: it runs in an isolated pooled Worker, retired on timeout.
		// Account only field lengths, never serialize a path/query merely for admission.
		return globOwner.run(
			{
				pattern,
				cwd: opts.cwd,
				dot: opts.dot ?? false,
				maxResults,
				maxBytes,
				timeoutMs,
				includeDirectories: opts.includeDirectories ?? false,
				query: opts.query ?? "",
			},
			{
				signal: opts.signal,
				bytes: (pattern.length + opts.cwd.length + (opts.query?.length ?? 0)) * 2 + 128,
				// Keep the existing execution budget separate from bounded admission waiting.
				deadlineAt: Infinity,
			},
		);
	}

	async grep(params: GrepParams): Promise<GrepResult> {
		params.signal?.throwIfAborted();
		const rgPath = await resolveRgPath(params.signal);
		params.signal?.throwIfAborted();
		if (rgPath) {
			const rgArgs = buildRipgrepArgv(rgPath, params);
			return this.runSearchProcess(rgArgs, params, { usedFallback: false });
		}

		// ripgrep unavailable — fall back to the system `grep` when present so the
		// search still returns a best-effort result instead of hard-failing.
		const grepPath = Bun.which("grep");
		if (!grepPath) {
			return {
				stdoutBytes: new Uint8Array(0),
				stderr: "",
				exitCode: 2,
				truncatedByBytes: false,
				timedOut: false,
				unavailable: true,
			};
		}

		const isDir = (await this.statFile(params.searchPath))?.isDirectory ?? true;
		const grepArgs = buildGrepFallbackArgv(grepPath, params, isDir);
		const result = await this.runSearchProcess(grepArgs, params, { usedFallback: true });
		// GNU grep -c prints a `path:0` line for every scanned file, whereas rg -c
		// only lists files with matches. Strip zero-count lines to align output.
		if (params.outputMode === "count") {
			result.stdoutBytes = stripZeroCountLines(result.stdoutBytes);
		}
		return result;
	}

	/**
	 * Spawn a ripgrep/grep-compatible search process, draining stdout up to the
	 * byte cap and enforcing a hard timeout. Shared by the rg and grep-fallback
	 * paths since both share the same exit-code + output conventions.
	 */
	private async runSearchProcess(
		argv: string[],
		params: GrepParams,
		opts: { usedFallback: boolean },
	): Promise<GrepResult> {
		const proc = Bun.spawn(argv, {
			cwd: params.cwd,
			stdout: "pipe",
			stderr: "pipe",
			signal: params.signal,
			windowsHide: true,
		});

		let timedOut = false;
		const killProc = () => {
			try {
				proc.kill();
			} catch {
				// already exited
			}
		};
		const timeoutTimer = setTimeout(() => {
			timedOut = true;
			killProc();
		}, params.timeoutMs);

		try {
			const [stdoutResult, stderrResult] = await Promise.all([
				drainBytesWithLimit(proc.stdout as ReadableStream<Uint8Array>, params.maxBytes, killProc),
				new Response(proc.stderr).text(),
			]);
			const exitCode = await proc.exited;
			return {
				stdoutBytes: stdoutResult.bytes,
				stderr: stderrResult,
				exitCode,
				truncatedByBytes: stdoutResult.truncated,
				timedOut,
				usedFallback: opts.usedFallback,
			};
		} finally {
			clearTimeout(timeoutTimer);
		}
	}

	async execCommand(params: ExecParams): Promise<ExecHandle> {
		const shellInfo = detectShell();
		const isWin = IS_WINDOWS;
		const freshEnv = params.freshEnv ?? loadSettings().agent.freshShellEnv;

		let env: Record<string, string | undefined>;
		if (freshEnv) {
			env = buildMinimalEnv(shellInfo.extraEnv);
		} else {
			// Agent-run commands are the user's tooling (curl, git, package managers),
			// so restore the ambient proxy variables NarraFork blanks for its own
			// outbound fetch.
			env = envWithAmbientProxy({
				HOME: getHome(),
				...shellInfo.extraEnv,
			});
			if (isWin && !env.PATH && process.env.PATH) {
				env.PATH = process.env.PATH;
			}
		}
		if (params.env) env = { ...env, ...params.env };

		// A background command prefers a session of the local executor: it outlives this
		// process and is re-attached after a restart, whatever its kind. It runs the
		// argv the direct spawn below would.
		const sessionArgv = params.backgroundSession
			? executorShellArgv(shellInfo, params.command, freshEnv)
			: null;
		if (params.backgroundSession && sessionArgv) {
			const session = await startLocalBackgroundSession(
				params,
				params.backgroundSession,
				// Windows names are case-insensitive: one entry each, as spawn would pick.
				isWin ? windowsSpawnEnvironment(env) : env,
				sessionArgv,
			);
			if (session) return session;
		}

		if (params.durableService && !shellInfo.loginWrap && isDurableServiceSupported()) {
			return spawnDurableService({
				taskId: params.durableService.taskId,
				timeoutMs: params.durableService.timeoutMs,
				command: params.command,
				cwd: params.cwd,
				env,
				shellPath: shellInfo.path,
				login: freshEnv,
				signal: params.signal,
			});
		}

		let spawnArgs: [string, string[], object];
		// windowsHide：Windows 上不隐藏会让每次 Bash 工具调用都弹出控制台窗口。
		if (shellInfo.loginWrap) {
			spawnArgs = [
				shellInfo.path,
				["--login", "-c", params.command],
				{
					cwd: params.cwd,
					env,
					stdio: ["ignore", "pipe", "pipe"],
					detached: false,
					windowsHide: true,
				},
			];
		} else if (shellInfo.type === "powershell") {
			spawnArgs = [
				shellInfo.path,
				powershellArgs(params.command, freshEnv),
				{
					cwd: params.cwd,
					env,
					stdio: ["ignore", "pipe", "pipe"],
					detached: false,
					windowsHide: true,
				},
			];
		} else if (freshEnv) {
			spawnArgs = [
				shellInfo.path,
				["-l", "-c", params.command],
				{
					cwd: params.cwd,
					env,
					stdio: ["ignore", "pipe", "pipe"],
					detached: true,
					windowsHide: true,
				},
			];
		} else {
			spawnArgs = [
				params.command,
				[],
				{
					shell: shellInfo.path,
					cwd: params.cwd,
					env,
					stdio: ["ignore", "pipe", "pipe"],
					detached: !isWin,
					windowsHide: true,
				},
			];
		}

		// Cancellation before dispatch is a proven no-process outcome. Once spawn
		// succeeds we always return its handle, including asynchronous spawn errors.
		params.signal?.throwIfAborted();
		clearInheritableHandlesBeforeSpawn();
		const proc = spawn(...spawnArgs);
		const handle = new LocalExecHandle(proc);

		// Honour an abort signal by killing the process tree. The Bash tool also
		// adds its own abort listener for the foreground path; both are idempotent.
		if (params.signal) {
			if (params.signal.aborted) {
				void handle.kill();
			} else {
				const onAbort = () => void handle.kill();
				params.signal.addEventListener("abort", onAbort, { once: true });
				const cleanup = () => params.signal?.removeEventListener("abort", onAbort);
				void handle.whenSettled.then(cleanup, cleanup);
			}
		}

		return handle;
	}

	async gitStatus(cwd: string, signal?: AbortSignal): Promise<string> {
		const proc = Bun.spawn(["git", "status", "--porcelain"], {
			cwd,
			stdout: "pipe",
			stderr: "pipe",
			signal,
			windowsHide: true,
		});
		const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		return stdout;
	}

	async gitDiff(params: GitDiffParams): Promise<string> {
		const maxBytes = params.maxBytes ?? 2 * 1024 * 1024;
		const proc = Bun.spawn(["git", "diff", ...(params.args ?? [])], {
			cwd: params.cwd,
			stdout: "pipe",
			stderr: "pipe",
			signal: params.signal,
			windowsHide: true,
		});
		const killProc = () => {
			try {
				proc.kill();
			} catch {
				// already exited
			}
		};
		const [stdoutResult] = await Promise.all([
			drainBytesWithLimit(proc.stdout as ReadableStream<Uint8Array>, maxBytes, killProc),
			proc.exited,
		]);
		return new TextDecoder().decode(stdoutResult.bytes);
	}
}

/** Build the ripgrep argv for a grep request. Exported for testing. */
export function buildRipgrepArgv(rgPath: string, params: GrepParams): string[] {
	const rgArgs: string[] = [rgPath, "--hidden", "--no-messages"];
	if (params.rawBytes) rgArgs.push("--encoding", "none");

	if (params.outputMode === "files_with_matches") {
		rgArgs.push("-l");
	} else if (params.outputMode === "count") {
		rgArgs.push("-c");
	} else {
		if (params.showLineNumbers) rgArgs.push("-n");
		const effectiveC = params.contextLines;
		if (effectiveC != null) {
			rgArgs.push("-C", String(effectiveC));
		} else {
			if (params.beforeContext != null) rgArgs.push("-B", String(params.beforeContext));
			if (params.afterContext != null) rgArgs.push("-A", String(params.afterContext));
		}
	}
	if (params.caseInsensitive) rgArgs.push("-i");
	if (params.multiline) rgArgs.push("-U", "--multiline-dotall");
	if (params.fileType) rgArgs.push("--type", params.fileType);
	if (params.glob) rgArgs.push("--glob", params.glob);
	rgArgs.push("--regexp", params.pattern, params.searchPath);
	return rgArgs;
}

/**
 * Build a best-effort system-`grep` argv that mirrors the ripgrep request as
 * closely as POSIX grep allows. Exported for testing.
 *
 * Fidelity notes (documented in RG_FALLBACK_NOTE for the model):
 * - `-E` treats the pattern as POSIX extended regex — the closest match to rg's
 *   default syntax; rg-only escapes (\d, \b) may not behave identically.
 * - `-s` suppresses error messages (≈ rg --no-messages); `-I` skips binary files
 *   (≈ rg's default binary skipping).
 * - Directory searches add `-r` (recursive). Single-file searches omit both `-r`
 *   and the filename prefix, matching rg's single-file behavior.
 * - `multiline`, `fileType`, and `rawBytes` have no grep equivalent and are dropped.
 * - `-e <pattern>` and `--` guard against patterns/paths beginning with `-`,
 *   preserving the injection-safety of the rg path.
 */
export function buildGrepFallbackArgv(
	grepPath: string,
	params: GrepParams,
	isDir: boolean,
): string[] {
	const args: string[] = [grepPath, "-E", "-s", "-I"];
	if (isDir) args.push("-r");

	if (params.outputMode === "files_with_matches") {
		args.push("-l");
	} else if (params.outputMode === "count") {
		args.push("-c");
	} else {
		if (params.showLineNumbers) args.push("-n");
		const effectiveC = params.contextLines;
		if (effectiveC != null) {
			args.push("-C", String(effectiveC));
		} else {
			if (params.beforeContext != null) args.push("-B", String(params.beforeContext));
			if (params.afterContext != null) args.push("-A", String(params.afterContext));
		}
	}
	if (params.caseInsensitive) args.push("-i");
	// grep's --include only applies to recursive directory searches.
	if (params.glob && isDir) args.push(`--include=${params.glob}`);

	args.push("-e", params.pattern, "--", params.searchPath);
	return args;
}

/**
 * Remove zero-count lines from `grep -c` output so it matches `rg -c`, which
 * only lists files that actually contain matches. Operates on raw bytes to avoid
 * corrupting non-UTF-8 path bytes. Exported for testing.
 *
 * Handles both `path:0` (recursive/multi-file) and a bare `0` (single file).
 */
export function stripZeroCountLines(bytes: Uint8Array): Uint8Array {
	const NEWLINE = 0x0a;
	const COLON = 0x3a;
	const ZERO = 0x30;
	const kept: Uint8Array[] = [];
	let start = 0;
	for (let i = 0; i <= bytes.length; i++) {
		if (i === bytes.length || bytes[i] === NEWLINE) {
			if (i > start) {
				const line = bytes.subarray(start, i);
				// A zero-count line ends in either `:0` or is exactly `0`.
				const isBareZero = line.length === 1 && line[0] === ZERO;
				const isPathZero =
					line.length >= 2 && line[line.length - 1] === ZERO && line[line.length - 2] === COLON;
				if (!isBareZero && !isPathZero) {
					// Re-include the trailing newline when the source had one.
					kept.push(i < bytes.length ? bytes.subarray(start, i + 1) : bytes.subarray(start, i));
				}
			}
			start = i + 1;
		}
	}
	const total = kept.reduce((n, c) => n + c.byteLength, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of kept) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

// Re-export for callers that resolve paths against a base.
export { isAbsolute, resolve };

/** Singleton local backend — stateless, safe to share. */
export const localBackend = new LocalBackend();
