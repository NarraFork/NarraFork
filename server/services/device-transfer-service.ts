/**
 * Device file transfer service — high-performance, resumable, binary-framed
 * file transfer between the server and remote executor devices.
 *
 * Control plane: transfer.* RPCs (device-connection-service.sendRpc).
 * Data plane: binary chunk frames (device-connection-service.sendChunkFrame /
 * setChunkFrameHandler).
 *
 * Direction semantics:
 *   - "download": remote → server. The executor sends chunk frames; the server
 *     writes them to a local .part file.
 *   - "upload":   server → remote. The server sends chunk frames; the executor
 *     writes them. The server reads its local source with ReadAt-style offsets.
 *
 * This module keeps everything streaming: chunks are read/written at byte
 * offsets, never buffering a whole file in memory.
 */
import { createHash } from "node:crypto";
import { constants as fsConstants, mkdirSync } from "node:fs";
import { appendFile, lstat, mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	posix,
	relative,
	resolve,
	sep,
	win32,
} from "node:path";
import { formatProgressBytes } from "@shared/tool-progress";
import { db } from "../db";
import { localBackend } from "../lib/agent/execution/local-backend";
import {
	type ChunkFrameHeader,
	createChunkFrame,
	decodeChunkFrame,
	FEATURE_FS_STAT_RESOLVED_PATH_V1,
	FEATURE_TRANSFER_UPLOAD_CONTENT_IDENTITY_V1,
	type FsStatResult,
	type TransferBeginResult,
	type TransferDirection,
	type TransferStatResult,
} from "../lib/agent/execution/rpc-types";
import { eventBus } from "../lib/event-bus";
import { hotSafe } from "../lib/hot-safe";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import { getNarraforkPath } from "../lib/narrafork-home";
import { settings } from "../lib/settings";
import {
	deviceBufferedAmount,
	getConnectedDeviceHello,
	hasDeviceProtocolFeature,
	isDeviceOnline,
	sendChunkFrame,
	sendRpc,
	setChunkFrameHandler,
} from "./device-connection-service";
import {
	type DeviceTransferTask,
	type DeviceTransferTaskStopIntent,
	DeviceTransferTaskStore,
} from "./device-transfer-task-store";
import { withFileWrite } from "./file-write-queue";

const ACK_FLUSH_INTERVAL_MS = 200;
const ACK_FLUSH_THRESHOLD = 16;

/**
 * Abort reason that distinguishes cancel from pause.
 *
 * Both stop a transfer through the same AbortSignal, but they have opposite
 * durability semantics: pause must keep the local `.nfpart`/`.nfmeta` checkpoint
 * and the remote partial so `resume` can continue, while cancel is terminal and
 * must leave nothing behind. The intent lives on the signal (rather than in an
 * extra parameter) because the abort travels through `downloadFile`/`uploadFile`
 * signatures that several callers share, including per-file calls inside a
 * directory transfer.
 *
 * Only `cancel` passes it; pause keeps the platform's default AbortError reason.
 */
export const TRANSFER_CANCELLED_ABORT_REASON = "narrafork:transfer-cancelled";

/** Whether this abort came from `cancel` rather than `pause` or a plain failure. */
export function isTransferCancelAbort(signal?: AbortSignal | null): boolean {
	return signal?.aborted === true && signal.reason === TRANSFER_CANCELLED_ABORT_REASON;
}
/** Pause sending when the device WS send buffer exceeds this (backpressure). */
const BACKPRESSURE_HIGH_WATER = 8 * 1024 * 1024;
const BACKPRESSURE_POLL_MS = 25;

function chunkSize(): number {
	return settings.devices?.transferChunkBytes ?? 1024 * 1024;
}

function transferConcurrency(): number {
	return Math.max(1, settings.devices?.transferConcurrency ?? 4);
}

function maxTransfersPerDevice(): number {
	return Math.max(1, settings.devices?.maxConcurrentTransfersPerDevice ?? 2);
}

function transferIdleTimeoutMs(): number {
	const configured = settings.devices?.rpcTimeoutMs;
	return typeof configured === "number" && Number.isFinite(configured) && configured > 0
		? Math.min(2_147_483_647, Math.max(1, Math.floor(configured)))
		: 120_000;
}

export type RemotePathSemantics = "windows" | "posix";

function remotePathSemantics(platformOs: string): RemotePathSemantics {
	return platformOs.toLowerCase() === "windows" ? "windows" : "posix";
}

function getRemotePlatformOs(deviceId: string, override?: string): string {
	const platformOs = override ?? getConnectedDeviceHello(deviceId)?.platform.os;
	if (!platformOs) {
		throw new Error(
			`Cannot validate remote path for device ${deviceId}: target platform is unavailable`,
		);
	}
	return platformOs;
}

export function validateLocalAbsolutePath(path: string, label = "Local path"): string {
	if (!path.trim()) throw new Error(`${label} is required`);
	if (path.includes("\0")) throw new Error(`${label} contains a NUL byte`);
	if (!isAbsolute(path)) {
		throw new Error(`${label} must be absolute on the NarraFork server: ${JSON.stringify(path)}`);
	}
	return resolve(path);
}

export function validateRemoteAbsolutePath(
	path: string,
	platformOs: string,
	label = "Remote path",
): string {
	if (!path.trim()) throw new Error(`${label} is required`);
	if (path.includes("\0")) throw new Error(`${label} contains a NUL byte`);
	const semantics = remotePathSemantics(platformOs);
	const pathApi = semantics === "windows" ? win32 : posix;
	const windowsRoot = semantics === "windows" ? win32.parse(path).root : "";
	const isFullyQualifiedWindowsPath =
		semantics !== "windows" ||
		windowsRoot.startsWith("\\\\") ||
		/^[A-Za-z]:[\\/]/.test(windowsRoot);
	if (!pathApi.isAbsolute(path) || !isFullyQualifiedWindowsPath) {
		throw new Error(
			`${label} must be an absolute ${semantics === "windows" ? "Windows drive or UNC" : "POSIX"} path: ` +
				JSON.stringify(path),
		);
	}
	return pathApi.normalize(path);
}

function validateTransferRelativePath(relPath: string, label: string): void {
	if (typeof relPath !== "string") throw new Error(`${label} must be a string`);
	if (!relPath.trim()) throw new Error(`${label} is empty`);
	if (relPath.includes("\0")) throw new Error(`${label} contains a NUL byte`);
	if (
		posix.isAbsolute(relPath) ||
		win32.isAbsolute(relPath) ||
		posix.parse(relPath).root !== "" ||
		win32.parse(relPath).root !== ""
	) {
		throw new Error(`${label} must be relative, got ${JSON.stringify(relPath)}`);
	}
	if (relPath.split(/[\\/]+/).some((segment) => segment === "..")) {
		throw new Error(`${label} contains path traversal: ${JSON.stringify(relPath)}`);
	}
}

export function joinRemotePath(remoteRoot: string, relPath: string, platformOs: string): string {
	const normalizedRoot = validateRemoteAbsolutePath(remoteRoot, platformOs, "Remote root path");
	validateTransferRelativePath(relPath, "Transfer relative path");
	const pathApi = remotePathSemantics(platformOs) === "windows" ? win32 : posix;
	return pathApi.join(normalizedRoot, ...relPath.split("/"));
}

export function resolveDownloadManifestPath(localRoot: string, relPath: string): string {
	const normalizedRoot = validateLocalAbsolutePath(localRoot, "Local download root");
	validateTransferRelativePath(relPath, "Remote manifest relPath");
	const destination = resolve(normalizedRoot, relPath);
	const relToRoot = relative(normalizedRoot, destination);
	if (relToRoot === ".." || relToRoot.startsWith(`..${sep}`) || isAbsolute(relToRoot)) {
		throw new Error(
			`Remote manifest relPath resolves outside local download root: ${JSON.stringify(relPath)}`,
		);
	}
	return destination;
}

// ── Per-device transfer concurrency gate ─────────────────────────────────────
//
// Caps how many top-level transfer operations (a single file, or a whole
// directory) may run against one device concurrently. Fail-fast on excess,
// mirroring the RPC concurrency cap in device-connection-service (rejects rather
// than queueing) so a caller gets immediate feedback instead of a silent stall.

/** deviceId → count of in-flight top-level transfers. */
const activeTransfers = hotSafe("deviceTransfer.activeTransfers", () => new Map<string, number>());

/**
 * Run `fn` while holding a transfer slot for the device, releasing it on
 * completion. Directory transfers pass `held=true` for the per-file calls they
 * make internally so a directory occupies exactly one slot, not one per file.
 */
async function withTransferSlot<T>(
	deviceId: string,
	held: boolean,
	fn: () => Promise<T>,
): Promise<T> {
	if (held) return fn();
	const current = activeTransfers.get(deviceId) ?? 0;
	const limit = maxTransfersPerDevice();
	if (current >= limit) {
		throw new Error(
			`Device ${deviceId} transfer concurrency limit reached (${limit}). Try again after in-flight transfers finish.`,
		);
	}
	activeTransfers.set(deviceId, current + 1);
	try {
		return await fn();
	} finally {
		const n = (activeTransfers.get(deviceId) ?? 1) - 1;
		if (n <= 0) activeTransfers.delete(deviceId);
		else activeTransfers.set(deviceId, n);
	}
}

// ── Active transfer state ────────────────────────────────────────────────────

interface ReceiveState {
	transferId: string;
	deviceId: string;
	direction: TransferDirection;
	fileHandle: Awaited<ReturnType<typeof open>>;
	partPath: string;
	finalPath: string;
	chunkSize: number;
	totalChunks: number;
	fileSize: number;
	mtimeMs: number;
	received: Set<number>;
	bytesWritten: number;
	pendingAckIndices: number[];
	ackTimer: ReturnType<typeof setInterval> | null;
	lastProgressAt: number;
	idleTimeoutMs: number;
	onFileDone: (ok: boolean, error?: string, discardPartial?: boolean) => void;
	pendingChunks: Set<Promise<void>>;
	manifestWrite: Promise<void>;
	abortSignal?: AbortSignal;
	abortHandler?: () => void;
	settled: boolean;
	cleaned: boolean;
	/**
	 * Progress reporting metadata for this receive, retained so EVERY written
	 * chunk can report — not just the `transfer.begin` reply.
	 *
	 * The upload path reports per chunk from its own loop; download had no
	 * equivalent because the chunks arrive through the frame handler, which has
	 * only the `ReceiveState`. Without this field the meta never reached
	 * `writeChunk`, so a download emitted exactly ONE progress event (at 0%,
	 * before any bytes) and then went silent until it finished — any consumer
	 * showing a progress bar sat at zero for the whole transfer.
	 */
	progress?: TransferProgressMeta;
}

/** transferId → receive state (server is the receiver, i.e. download). */
const receives = hotSafe("deviceTransfer.receives", () => new Map<string, ReceiveState>());

// ── Public API: single-file transfers ──────────────────────────────────────

export interface TransferProgressUpdate {
	bytesTransferred: number;
	totalBytes: number;
	filesDone: number;
	totalFiles: number;
	currentFile?: string;
}

export interface TransferProgressMeta {
	direction: TransferDirection;
	filesDone: number;
	totalFiles: number;
	currentFile?: string;
	/** Bytes completed in prior files (for directory-level aggregate progress). */
	baseBytes?: number;
	totalBytes?: number;
	onProgress?: (progress: TransferProgressUpdate) => void;
}

export interface RemoteBrowseEntry {
	name: string;
	path: string;
	isDirectory: boolean;
	/**
	 * The entry is a symbolic link resolving to a directory.
	 *
	 * Optional because executors older than the release that added symlink
	 * resolution do not report it — absent means "unknown", not "not a link". On
	 * those executors symlinked directories remain invisible here (their `fs.list`
	 * reports lstat types), which is why this is a plain additive field rather than
	 * a negotiated protocol feature: upgrading the executor restores them.
	 */
	isSymlink?: boolean;
}

export interface RemoteBrowseResult {
	/** Absolute directory that was listed, in the device's own path syntax. */
	path: string;
	entries: RemoteBrowseEntry[];
	/** Parent directory, or null at the filesystem root. */
	parent: string | null;
	/** Path separator for this device, so callers can build paths correctly. */
	sep: string;
	/** True when the listing was capped. */
	truncated: boolean;
}

export interface RemoteBrowseTarget {
	/** Absolute directory that would be listed, in the device's own path syntax. */
	path: string;
	/**
	 * The workspace root the device itself declared in its handshake, or null when
	 * it reported none. Callers that must bound a listing (see the narrator device
	 * browse route) use this rather than inventing a root of their own.
	 */
	defaultCwd: string | null;
	pathFlavor: RemotePathSemantics;
	sep: string;
}

/**
 * Resolve which absolute remote directory a browse request refers to, without
 * contacting the device beyond its cached handshake.
 *
 * Split out of {@link browseRemoteDirectory} so an authorization boundary can
 * decide whether a caller may see that directory *before* the `fs.list` RPC is
 * issued, using exactly the same path resolution the listing will use.
 */
export function resolveRemoteBrowseTarget(
	deviceId: string,
	path: string | undefined,
): RemoteBrowseTarget {
	if (!isDeviceOnline(deviceId)) throw new Error(`Device ${deviceId} is offline`);
	const hello = getConnectedDeviceHello(deviceId);
	const platformOs = getRemotePlatformOs(deviceId);
	const pathFlavor = remotePathSemantics(platformOs);
	const pathApi = pathFlavor === "windows" ? win32 : posix;

	const defaultCwd = hello?.defaultCwd?.trim() || null;
	const requested = path?.trim() || defaultCwd;
	if (!requested) {
		throw new Error(
			`Device ${deviceId} did not report a default working directory; specify a path to browse`,
		);
	}
	// normalize() preserves a trailing separator ("/work/src/"), which would
	// produce doubled separators when joining child names below. Strip it, but
	// never past the root itself ("/" or "C:\").
	const normalized = validateRemoteAbsolutePath(requested, platformOs, "Remote directory");
	const root = pathApi.parse(normalized).root;
	return {
		path:
			normalized.length > root.length && normalized.endsWith(pathApi.sep)
				? normalized.slice(0, -pathApi.sep.length)
				: normalized,
		defaultCwd,
		pathFlavor,
		sep: pathApi.sep,
	};
}

/**
 * Resolve an existing remote directory through the executor's own PathGuard.
 *
 * Authorization boundaries must require the canonical-stat capability: falling
 * back to the lexical path would make a symlink or Windows junction indistinguishable
 * from an ordinary child of an allowed root. The response comes directly from the
 * authenticated device RPC, never from caller-provided browse metadata.
 */
export async function resolveRemoteBrowsePath(
	deviceId: string,
	path: string,
	opts: { signal?: AbortSignal } = {},
): Promise<string> {
	const platformOs = getRemotePlatformOs(deviceId);
	const remotePath = validateRemoteAbsolutePath(path, platformOs, "Remote directory");
	const result = (await sendRpc(
		deviceId,
		"fs.stat",
		{ path: remotePath },
		{ signal: opts.signal, requiredFeatures: [FEATURE_FS_STAT_RESOLVED_PATH_V1] },
	)) as FsStatResult;
	if (
		result.exists !== true ||
		result.isDirectory !== true ||
		typeof result.resolvedPath !== "string" ||
		!result.resolvedPath.trim()
	) {
		throw new Error(`Device ${deviceId} could not canonically resolve the remote directory`);
	}
	return validateRemoteAbsolutePath(result.resolvedPath, platformOs, "Resolved remote directory");
}

/**
 * List one level of a remote directory for interactive browsing.
 *
 * Deliberately uses the `fs.list` RPC rather than `transfer.stat`'s recursive
 * mode: the latter walks the whole subtree to build a transfer manifest, which
 * would be pathological when a user is just drilling down a directory at a
 * time. Only directories are returned — callers pick directories, not files.
 *
 * When `path` is omitted, the device's reported default working directory is
 * used, matching how the local browser opens at the server's home directory.
 */
export async function browseRemoteDirectory(
	deviceId: string,
	path: string | undefined,
	opts: { showHidden?: boolean; maxEntries?: number; signal?: AbortSignal } = {},
): Promise<RemoteBrowseResult> {
	const target = resolveRemoteBrowseTarget(deviceId, path);
	const pathApi = target.pathFlavor === "windows" ? win32 : posix;
	const remotePath = target.path;

	const res = (await sendRpc(
		deviceId,
		"fs.list",
		{ path: remotePath },
		{ signal: opts.signal },
	)) as { entries?: { name?: unknown; isDirectory?: unknown; isSymlink?: unknown }[] };

	const maxEntries = opts.maxEntries ?? 2000;
	const dirs: RemoteBrowseEntry[] = [];
	let truncated = false;
	for (const entry of res.entries ?? []) {
		if (typeof entry?.name !== "string" || entry.isDirectory !== true) continue;
		if (!opts.showHidden && entry.name.startsWith(".")) continue;
		if (dirs.length >= maxEntries) {
			truncated = true;
			break;
		}
		dirs.push({
			name: entry.name,
			path: pathApi.join(remotePath, entry.name),
			isDirectory: true,
			isSymlink: entry.isSymlink === true,
		});
	}
	dirs.sort((a, b) => a.name.localeCompare(b.name));

	const parentPath = pathApi.dirname(remotePath);
	return {
		path: remotePath,
		entries: dirs,
		parent: parentPath === remotePath ? null : parentPath,
		sep: pathApi.sep,
		truncated,
	};
}

/** Remote file/dir metadata for planning transfers (uses transfer.stat RPC). */
export async function statRemote(
	deviceId: string,
	path: string,
	opts: {
		recursive?: boolean;
		maxEntries?: number;
		signal?: AbortSignal;
		remotePlatformOs?: string;
	} = {},
): Promise<TransferStatResult> {
	if (!isDeviceOnline(deviceId)) throw new Error(`Device ${deviceId} is offline`);
	const platformOs = getRemotePlatformOs(deviceId, opts.remotePlatformOs);
	const remotePath = validateRemoteAbsolutePath(path, platformOs);
	return (await sendRpc(
		deviceId,
		"transfer.stat",
		{
			path: remotePath,
			recursive: opts.recursive,
			maxEntries: opts.maxEntries,
		},
		{ signal: opts.signal },
	)) as TransferStatResult;
}

/**
 * Download a single remote file to a local destination. Resolves when the file
 * is fully received + verified.
 *
 * `_slotHeld` is set by directory transfers, which already hold a device
 * transfer slot for the whole directory — the per-file calls must not each
 * acquire (and possibly exhaust) another slot.
 */
export async function downloadFile(args: {
	deviceId: string;
	remotePath: string;
	localDest: string;
	remoteSize: number;
	remoteMtimeMs: number;
	remotePlatformOs?: string;
	progress?: TransferProgressMeta;
	signal?: AbortSignal;
	_slotHeld?: boolean;
}): Promise<{ transferId: string; bytes: number }> {
	return withTransferSlot(args.deviceId, args._slotHeld ?? false, () => downloadFileInner(args));
}

// Only a transfer's fixed checkpoint is occupied during network IO. Ordinary
// file writes still coordinate exclusively with the short final-commit queue.
const downloadCheckpoints = hotSafe<Set<string>>(
	"narrafork.download-checkpoints.v1",
	() => new Set(),
);

async function claimDownloadCheckpoint(partPath: string, signal?: AbortSignal) {
	const identity = await localBackend.resolvePathIdentity(partPath, { signal });
	const key = localBackend.paths.identityKey(identity.canonicalPath);
	if (downloadCheckpoints.has(key)) {
		throw new Error("Download checkpoint is busy for this local destination");
	}
	downloadCheckpoints.add(key);
	let released = false;
	return {
		canonicalPath: identity.canonicalPath,
		release() {
			if (released) return;
			released = true;
			downloadCheckpoints.delete(key);
		},
	};
}

async function downloadFileInner(args: {
	deviceId: string;
	remotePath: string;
	localDest: string;
	remoteSize: number;
	remoteMtimeMs: number;
	remotePlatformOs?: string;
	progress?: TransferProgressMeta;
	signal?: AbortSignal;
}): Promise<{ transferId: string; bytes: number }> {
	const { deviceId, localDest, remoteSize, remoteMtimeMs } = args;
	if (args.signal?.aborted) throw new Error("transfer cancelled");
	if (!isDeviceOnline(deviceId)) throw new Error(`Device ${deviceId} is offline`);
	const platformOs = getRemotePlatformOs(deviceId, args.remotePlatformOs);
	const remotePath = validateRemoteAbsolutePath(args.remotePath, platformOs);

	const cs = chunkSize();
	const totalChunks = remoteSize === 0 ? 0 : Math.ceil(remoteSize / cs);
	const transferId = `tx_${generateId()}`;
	const finalPath = validateLocalAbsolutePath(localDest, "Local download destination");
	const partPath = `${finalPath}.nfpart`;
	const checkpoint = await claimDownloadCheckpoint(partPath, args.signal);
	try {
		mkdirSync(dirname(finalPath), { recursive: true });
		const currentCheckpoint = await localBackend.resolvePathIdentity(partPath, {
			signal: args.signal,
		});
		if (!localBackend.paths.equals(currentCheckpoint.canonicalPath, checkpoint.canonicalPath)) {
			throw new Error("Download checkpoint path changed before opening");
		}

		// Open (or reopen) the .part file for random-access writes. Use O_RDWR|O_CREAT
		// (NOT "a+"): O_APPEND makes the kernel ignore the write offset and always
		// append to EOF, which silently corrupts the file if chunks ever arrive out of
		// order or in parallel. O_RDWR|O_CREAT preserves existing bytes (for resume),
		// creates the file when absent, and honours the positional writes in writeChunk.
		const fileHandle = await open(partPath, fsConstants.O_RDWR | fsConstants.O_CREAT);
		const pendingChunks = new Set<Promise<void>>();
		let completed = false;
		let discardPartial = false;
		try {
			// Aborts between opening the .nfpart and registering the receive state bypass
			// stopReceive, so they must apply the same cancel-vs-pause cleanup themselves —
			// the open above creates the file even when the transfer never sends a byte.
			const abandonBeforeStart = async (): Promise<never> => {
				await fileHandle.close().catch(() => {});
				if (isTransferCancelAbort(args.signal)) {
					await removeLocalPartial(partPath, finalPath);
					throw new Error("transfer cancelled");
				}
				throw new Error("transfer paused");
			};
			if (args.signal?.aborted) await abandonBeforeStart();

			// Resume: which chunks do we already have durably?
			const existing = await loadLocalManifest(finalPath, {
				chunkSize: cs,
				fileSize: remoteSize,
				mtimeMs: remoteMtimeMs,
			});

			// No valid resume manifest → start fresh. Because we no longer truncate on
			// open, a stale .part left over from a previous (larger) download would keep
			// its trailing bytes and fail the final size check. Truncate to 0 so the
			// positional writes below produce exactly `remoteSize` bytes.
			if (existing.length === 0) {
				await fileHandle.truncate(0);
			}

			const verify = settings.devices?.transferVerify ?? "crc32c";
			if (args.signal?.aborted) await abandonBeforeStart();

			return await new Promise((resolvePromise, reject) => {
				const state: ReceiveState = {
					transferId,
					deviceId,
					direction: "download",
					fileHandle,
					partPath,
					finalPath,
					chunkSize: cs,
					totalChunks,
					fileSize: remoteSize,
					mtimeMs: remoteMtimeMs,
					received: new Set(existing),
					bytesWritten: existing.reduce(
						(sum, index) => sum + Math.max(0, Math.min(cs, remoteSize - index * cs)),
						0,
					),
					pendingAckIndices: [],
					ackTimer: null,
					lastProgressAt: performance.now(),
					idleTimeoutMs: transferIdleTimeoutMs(),
					onFileDone: (ok, error, discard) => {
						completed = ok;
						discardPartial = discard === true;
						if (ok) resolvePromise({ transferId, bytes: remoteSize });
						else reject(new Error(error ?? "transfer failed"));
					},
					pendingChunks,
					manifestWrite: Promise.resolve(),
					abortSignal: args.signal,
					settled: false,
					cleaned: false,
					progress: args.progress,
				};
				receives.set(transferId, state);
				if (args.signal) {
					const signal = args.signal;
					state.abortHandler = () => {
						// Cancel is terminal, so drop both sides of the checkpoint. Pause keeps
						// them: `resume` reopens the same .nfpart and replays only the missing chunks.
						const cancelled = isTransferCancelAbort(signal);
						void stopReceive(state, cancelled ? "transfer cancelled" : "transfer paused", {
							preservePartial: !cancelled,
						});
					};
					signal.addEventListener("abort", state.abortHandler, { once: true });
					if (args.signal.aborted) {
						state.abortHandler();
						return;
					}
				}
				state.ackTimer = setInterval(() => {
					if (state.cleaned) return;
					// The sender's begin RPC has already returned, so open/read failures
					// can otherwise leave a receiver waiting forever. Use an idle budget,
					// not a total duration: every successfully written new chunk renews it.
					if (performance.now() - state.lastProgressAt >= state.idleTimeoutMs) {
						void failReceive(state, `Download made no progress for ${state.idleTimeoutMs}ms`);
						return;
					}
					flushAcks(state);
				}, ACK_FLUSH_INTERVAL_MS);

				// Begin the transfer; the executor will start sending chunk frames.
				sendRpc(
					deviceId,
					"transfer.begin",
					{
						transferId,
						direction: "download",
						remotePath,
						fileSize: remoteSize,
						chunkSize: cs,
						totalChunks,
						mtimeMs: remoteMtimeMs,
						completedChunks: existing,
						verify,
					},
					{ signal: args.signal },
				)
					.then((res) => {
						if (state.cleaned || receives.get(state.transferId) !== state) return;
						const begin = res as TransferBeginResult;
						// The executor may report additional already-sent chunks (unlikely
						// for download, but harmless): merge them.
						for (const idx of begin.completedChunks) state.received.add(idx);
						// Painted at 0% (when a progress consumer exists) so the card shows
						// something started before the first chunk lands.
						emitProgress(state, args.progress);
						if (state.received.size >= totalChunks) void finalizeReceive(state);
					})
					.catch((err) => {
						void failReceive(state, err instanceof Error ? err.message : String(err));
					});
			});
		} finally {
			// Also close failures before a ReceiveState is registered. Releasing the
			// checkpoint waits for actual handle IO, including an in-flight write.
			await fileHandle.close().catch(() => {});
			// Chunk handlers can still be finishing a manifest write after the FD
			// closes. Drain them before freeing this checkpoint for another receiver.
			await Promise.allSettled(pendingChunks);
			if (discardPartial) await removeLocalPartial(partPath, finalPath);
			else if (completed) await removeLocalManifest(finalPath);
		}
	} finally {
		checkpoint.release();
	}
}

/**
 * Upload a single local file to a remote destination. The server is the sender:
 * it reads local chunks and pushes chunk frames; the executor writes them.
 */
export async function uploadFile(args: {
	deviceId: string;
	localPath: string;
	remoteDest: string;
	remotePlatformOs?: string;
	progress?: TransferProgressMeta;
	signal?: AbortSignal;
	/**
	 * The transfer may be paused and resumed later. The receiver only keeps its
	 * resume checkpoint for an upload bound to the source digest at `begin`, so
	 * this computes the whole-file SHA-256 up front; a one-off upload skips that
	 * read and hashes the chunks it sends instead.
	 */
	resumable?: boolean;
	_slotHeld?: boolean;
}): Promise<{ transferId: string; bytes: number }> {
	return withTransferSlot(args.deviceId, args._slotHeld ?? false, () => uploadFileInner(args));
}

async function uploadFileInner(args: {
	deviceId: string;
	localPath: string;
	remoteDest: string;
	remotePlatformOs?: string;
	progress?: TransferProgressMeta;
	signal?: AbortSignal;
	resumable?: boolean;
}): Promise<{ transferId: string; bytes: number }> {
	const { deviceId, localPath } = args;
	if (!isDeviceOnline(deviceId)) throw new Error(`Device ${deviceId} is offline`);
	const platformOs = getRemotePlatformOs(deviceId, args.remotePlatformOs);
	const remoteDest = validateRemoteAbsolutePath(args.remoteDest, platformOs);

	const src = validateLocalAbsolutePath(localPath, "Local upload source");
	const info = await stat(src);
	const fileSize = info.size;
	const cs = chunkSize();
	const totalChunks = fileSize === 0 ? 0 : Math.ceil(fileSize / cs);
	const transferId = `tx_${generateId()}`;
	const verify = settings.devices?.transferVerify ?? "crc32c";
	const supportsContentIdentity = hasDeviceProtocolFeature(
		deviceId,
		FEATURE_TRANSFER_UPLOAD_CONTENT_IDENTITY_V1,
	);
	// An upload is bound to the source digest up front when it may be paused and
	// resumed (a task row), or when the receiver still holds a checkpoint from a
	// previous failed attempt: the identity is what lets that receiver trust and
	// continue its partial file. A first attempt has neither and skips the pre-pass,
	// hashing the chunks it reads instead. Single-chunk files gain nothing from a
	// resume, so they skip the checkpoint probe.
	const bindIdentity =
		supportsContentIdentity &&
		(args.resumable === true ||
			(totalChunks > 1 &&
				(await remoteUploadCheckpointExists(deviceId, remoteDest, platformOs, args.signal))));
	const contentIdentity = bindIdentity
		? { algorithm: "sha256" as const, digest: await hashFileSha256(src, args.signal) }
		: undefined;
	// Own the local handle before starting any remote receiver. Even a failed or
	// timed-out begin may have reached the executor, so it needs the same abort
	// cleanup as a transfer that already started sending.
	const fileHandle = await open(src, "r");
	let completed = false;
	try {
		if (!supportsContentIdentity) {
			for (const path of [
				`${remoteDest}.nfpart`,
				`${remoteDest}.nfmeta`,
				`${remoteDest}.nfmeta.tmp`,
			]) {
				await sendRpc(deviceId, "fs.remove", { path }, { signal: args.signal });
			}
		}
		const begin = (await sendRpc(
			deviceId,
			"transfer.begin",
			{
				transferId,
				direction: "upload",
				remotePath: remoteDest,
				fileSize,
				chunkSize: cs,
				totalChunks,
				mtimeMs: info.mtimeMs,
				verify,
				...(contentIdentity ? { contentIdentity } : {}),
			},
			{ signal: args.signal },
		)) as TransferBeginResult;
		const already = new Set(begin.completedChunks);
		let bytesSent = [...already].reduce(
			(sum, index) => sum + Math.max(0, Math.min(cs, fileSize - index * cs)),
			0,
		);

		// A resumable upload already knows its digest; a one-off hashes the chunks
		// as they are read (in order, see OrderedChunkHasher), so the source is
		// read once instead of twice. A receiver that resumed without an identity
		// is outside that contract and gets a plain separate pass.
		let digest = contentIdentity?.digest;
		let hasher: OrderedChunkHasher | null = null;
		if (!digest) {
			if (already.size > 0) digest = await hashFileSha256(src, args.signal);
			else hasher = new OrderedChunkHasher(totalChunks);
		}

		if (totalChunks === 0) {
			const complete = (await sendRpc(
				deviceId,
				"transfer.complete",
				{ transferId, sha256: digest ?? hasher?.digest() },
				{ signal: args.signal },
			)) as { ok: boolean; error?: string };
			if (!complete.ok) throw new Error(complete.error ?? "remote finalize failed");
			completed = true;
			return { transferId, bytes: 0 };
		}

		// Build the work list (skip already-received chunks for resume).
		const pending: number[] = [];
		for (let i = 0; i < totalChunks; i++) if (!already.has(i)) pending.push(i);

		const concurrency = transferConcurrency();
		let next = 0;
		let stopped = false;
		const stopWorkers = () => {
			stopped = true;
			hasher?.abort();
		};
		const sendOne = async (chunkIndex: number) => {
			const offset = chunkIndex * cs;
			const len = Math.min(cs, fileSize - offset);
			// Read the chunk straight into the frame's payload region: the disk read is
			// the only copy, and the frame goes to the socket as-is.
			const { frame, payload } = createChunkFrame({ transferId, chunkIndex }, len);
			let filled = 0;
			while (filled < len) {
				if (stopped) return;
				if (args.signal?.aborted) throw new Error("upload aborted");
				const { bytesRead } = await fileHandle.read(payload, filled, len - filled, offset + filled);
				if (bytesRead === 0) throw new Error("Upload source ended before the chunk was complete");
				filled += bytesRead;
			}
			if (args.signal?.aborted) throw new Error("upload aborted");
			if (stopped) return;
			if (hasher) {
				await hasher.add(chunkIndex, payload);
				if (args.signal?.aborted) throw new Error("upload aborted");
				if (stopped) return;
			}
			await waitForDrain(deviceId, args.signal);
			if (stopped) return;
			if (args.signal?.aborted) throw new Error("upload aborted");
			if (!sendChunkFrame(deviceId, frame)) {
				throw new Error(`Device ${deviceId} went offline mid-upload`);
			}
			bytesSent += len;
			// Progress goes through the caller's callback only. There used to be a
			// `transfer:progress` eventBus emit here too, but that event has never had
			// a listener in any release, so it was per-chunk work with no effect.
			if (args.progress) {
				const progress = {
					bytesTransferred: (args.progress.baseBytes ?? 0) + bytesSent,
					totalBytes: args.progress.totalBytes ?? fileSize,
					filesDone: args.progress.filesDone,
					totalFiles: args.progress.totalFiles,
					currentFile: args.progress.currentFile,
				};
				args.progress.onProgress?.(progress);
			}
		};

		const worker = async () => {
			try {
				while (!stopped) {
					if (args.signal?.aborted) throw new Error("upload aborted");
					const i = next++;
					if (i >= pending.length) break;
					await sendOne(pending[i]);
				}
			} catch (error) {
				stopWorkers();
				throw error;
			}
		};
		const onAbort = () => hasher?.abort();
		args.signal?.addEventListener("abort", onAbort, { once: true });
		if (args.signal?.aborted) onAbort();
		let results: PromiseSettledResult<void>[];
		try {
			// A failed worker stops its siblings, but cannot release their handle/slot
			// until all already-started reads have actually finished.
			results = await Promise.allSettled(
				Array.from({ length: Math.min(concurrency, pending.length) }, worker),
			);
		} finally {
			args.signal?.removeEventListener("abort", onAbort);
		}
		for (const result of results) {
			if (result.status === "rejected") throw result.reason;
		}
		if (hasher) digest = hasher.digest();

		// Signal completion with the SHA-256 digest: the identity bound at begin
		// when resumable (catching source changes mid-upload as well), or the digest
		// computed over the chunks actually sent (verifying wire + disk integrity on
		// the executor).
		const complete = (await sendRpc(
			deviceId,
			"transfer.complete",
			{
				transferId,
				sha256: digest,
			},
			{ signal: args.signal },
		)) as { ok: boolean; error?: string };
		if (!complete.ok) throw new Error(complete.error ?? "remote finalize failed");
		completed = true;
		return { transferId, bytes: fileSize };
	} finally {
		// Neither cleanup may prevent the other. Await the remote abort as well,
		// so a retry does not race the previous receiver's checkpoint release.
		// Only uploads bound to a contentIdentity can write a resumable manifest on
		// the executor; keeping `.nfpart` without one would only leave an orphan file.
		try {
			await fileHandle.close();
		} finally {
			if (!completed) {
				await sendRpc(deviceId, "transfer.abort", {
					transferId,
					preservePartial: Boolean(contentIdentity) && !isTransferCancelAbort(args.signal),
				}).catch(() => {});
			}
		}
	}
}

// ── Directory transfers (recursive) ─────────────────────────────────────────

export interface DirectoryTransferResult {
	filesTransferred: number;
	bytesTransferred: number;
}

/**
 * A file an earlier generation of the same directory task already completed.
 *
 * Directory transfers are resumed at the file level: a task paused mid-directory
 * must not re-transfer files that already landed. The fingerprint proves the file
 * is the one this task wrote, not merely a same-named file someone else left.
 */
export interface DirectoryCompletedFile {
	size: number;
	/** Source mtime: the remote file's for downloads, the local source's for uploads. */
	mtimeMs: number;
	/** Committed local destination mtime (downloads only). */
	localMtimeMs?: number;
}

/**
 * Directory-level resume state for one task generation.
 *
 * `record` persists a freshly completed file before the next one starts, so an
 * interruption at any point keeps everything finished so far.
 */
export interface DirectoryTransferResume {
	completed: Map<string, DirectoryCompletedFile>;
	record: (relPath: string, file: DirectoryCompletedFile) => Promise<void>;
}

/** Whether the local destination still holds the file recorded for this entry. */
async function downloadResumeMatches(
	resume: DirectoryTransferResume | undefined,
	entry: { relPath: string; size: number; mtimeMs: number },
	localFile: string,
): Promise<boolean> {
	const saved = resume?.completed.get(entry.relPath);
	if (!saved || saved.size !== entry.size || saved.mtimeMs !== entry.mtimeMs) return false;
	if (saved.localMtimeMs === undefined) return false;
	const local = await stat(localFile).catch(() => null);
	return (
		local?.isFile() === true && local.size === saved.size && local.mtimeMs === saved.localMtimeMs
	);
}

/** Whether the remote destination still holds the file an upload recorded as sent. */
async function uploadResumeMatches(
	deviceId: string,
	remoteFile: string,
	platformOs: string,
	file: { relPath: string; size: number; mtimeMs: number },
	resume: DirectoryTransferResume | undefined,
	signal?: AbortSignal,
): Promise<boolean> {
	const saved = resume?.completed.get(file.relPath);
	if (!saved || saved.size !== file.size || saved.mtimeMs !== file.mtimeMs) return false;
	try {
		const remote = await statRemote(deviceId, remoteFile, {
			signal,
			remotePlatformOs: platformOs,
		});
		return remote.exists && !remote.isDirectory && remote.size === file.size;
	} catch {
		// A failed check falls through to a real upload, which reports its own error.
		return false;
	}
}

/** How many files of one directory transfer may be in flight at once. */
const DIRECTORY_FILE_CONCURRENCY = 4;

/**
 * Run `worker` over `items` with at most `concurrency` in flight.
 *
 * The first failure aborts sibling transfers through `combined` (a child of the
 * caller's signal) and is rethrown once every worker has settled; a caller abort
 * stops scheduling further items and throws `abortedMessage`.
 */
async function runDirectoryWorkers<T>(
	items: readonly T[],
	concurrency: number,
	signal: AbortSignal | undefined,
	abortedMessage: string,
	worker: (item: T, signal: AbortSignal) => Promise<void>,
): Promise<void> {
	const controller = new AbortController();
	const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
	let next = 0;
	let failure: unknown;
	const run = async (): Promise<void> => {
		while (failure === undefined && !combined.aborted) {
			const index = next++;
			if (index >= items.length) return;
			try {
				await worker(items[index], combined);
			} catch (error) {
				if (failure === undefined) {
					failure = error;
					controller.abort();
				}
				return;
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => run()));
	if (failure !== undefined) throw failure;
	if (combined.aborted) throw new Error(abortedMessage);
}

/**
 * Directory-level progress: completed files plus whatever the in-flight files
 * report, so concurrent transfers sum into one monotonic byte count instead of
 * each file's snapshot overwriting the last.
 */
function createDirectoryProgress(
	totalFiles: number,
	totalBytes: number,
	onProgress: ((progress: TransferProgressUpdate) => void) | undefined,
) {
	let doneFiles = 0;
	let doneBytes = 0;
	const inFlight = new Map<string, number>();
	const emit = (currentFile?: string) => {
		if (!onProgress) return;
		let bytesTransferred = doneBytes;
		for (const fileBytes of inFlight.values()) bytesTransferred += fileBytes;
		onProgress({
			bytesTransferred,
			totalBytes,
			filesDone: doneFiles,
			totalFiles,
			...(currentFile ? { currentFile } : {}),
		});
	};
	return {
		update(currentFile: string, fileBytes: number) {
			inFlight.set(currentFile, fileBytes);
			emit(currentFile);
		},
		complete(currentFile: string, fileSize: number) {
			inFlight.delete(currentFile);
			doneBytes += fileSize;
			doneFiles++;
			emit(currentFile);
		},
		result(): DirectoryTransferResult {
			return { filesTransferred: doneFiles, bytesTransferred: doneBytes };
		},
	};
}

/**
 * Download a remote directory recursively to a local directory. Enumerates the
 * remote tree via transfer.stat, then transfers its files a bounded number at a
 * time. Per-file resume is inherited from downloadFile; files listed in `resume`
 * that are still intact at the destination are skipped.
 */
export async function downloadDirectory(args: {
	deviceId: string;
	remoteDir: string;
	localDir: string;
	remotePlatformOs?: string;
	signal?: AbortSignal;
	onProgress?: (progress: TransferProgressUpdate) => void;
	resume?: DirectoryTransferResume;
}): Promise<DirectoryTransferResult> {
	// A directory transfer holds a single device slot for its whole run; the
	// per-file downloads below pass _slotHeld so they don't each acquire one.
	return withTransferSlot(args.deviceId, false, async () => {
		const { deviceId } = args;
		const platformOs = getRemotePlatformOs(deviceId, args.remotePlatformOs);
		const remoteRoot = validateRemoteAbsolutePath(
			args.remoteDir,
			platformOs,
			"Remote download directory",
		);
		const localRoot = validateLocalAbsolutePath(args.localDir, "Local download directory");
		const remoteStat = await statRemote(deviceId, remoteRoot, {
			recursive: true,
			signal: args.signal,
			remotePlatformOs: platformOs,
		});
		if (!remoteStat.exists || !remoteStat.isDirectory) {
			throw new Error(`Remote path is not a directory: ${remoteRoot}`);
		}
		const entries = remoteStat.entries ?? [];
		const totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
		const progress = createDirectoryProgress(entries.length, totalBytes, args.onProgress);

		await runDirectoryWorkers(
			entries,
			DIRECTORY_FILE_CONCURRENCY,
			args.signal,
			"directory download aborted",
			async (entry, signal) => {
				const localFile = resolveDownloadManifestPath(localRoot, entry.relPath);
				if (await downloadResumeMatches(args.resume, entry, localFile)) {
					progress.complete(entry.relPath, entry.size);
					return;
				}
				await downloadFile({
					deviceId,
					remotePath: joinRemotePath(remoteRoot, entry.relPath, platformOs),
					localDest: localFile,
					remoteSize: entry.size,
					remoteMtimeMs: entry.mtimeMs,
					remotePlatformOs: platformOs,
					signal,
					_slotHeld: true,
					progress: {
						direction: "download",
						// The directory reporter owns the counts; this file only contributes
						// the bytes it has written so far.
						filesDone: 0,
						totalFiles: entries.length,
						currentFile: entry.relPath,
						baseBytes: 0,
						totalBytes,
						onProgress: (update) => progress.update(entry.relPath, update.bytesTransferred),
					},
				});
				progress.complete(entry.relPath, entry.size);
				if (args.resume) {
					const committed = await stat(localFile).catch(() => null);
					if (committed) {
						await args.resume.record(entry.relPath, {
							size: entry.size,
							mtimeMs: entry.mtimeMs,
							localMtimeMs: committed.mtimeMs,
						});
					}
				}
			},
		);
		return progress.result();
	});
}

/**
 * Upload a local directory recursively to a remote directory. Enumerates the
 * local tree, then transfers its files a bounded number at a time. Files listed
 * in `resume` that are unchanged locally and still present remotely are skipped.
 */
export async function uploadDirectory(args: {
	deviceId: string;
	localDir: string;
	remoteDir: string;
	remotePlatformOs?: string;
	signal?: AbortSignal;
	onProgress?: (progress: TransferProgressUpdate) => void;
	resume?: DirectoryTransferResume;
	/** Passed to every per-file upload; see {@link uploadFile}. */
	resumable?: boolean;
}): Promise<DirectoryTransferResult> {
	// A directory transfer holds a single device slot for its whole run; the
	// per-file uploads below pass _slotHeld so they don't each acquire one.
	return withTransferSlot(args.deviceId, false, async () => {
		const { deviceId } = args;
		const platformOs = getRemotePlatformOs(deviceId, args.remotePlatformOs);
		const root = validateLocalAbsolutePath(args.localDir, "Local upload directory");
		const remoteRoot = validateRemoteAbsolutePath(
			args.remoteDir,
			platformOs,
			"Remote upload directory",
		);
		const files = await enumerateLocalDir(root, 50_000, args.signal);
		const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
		const progress = createDirectoryProgress(files.length, totalBytes, args.onProgress);

		await runDirectoryWorkers(
			files,
			DIRECTORY_FILE_CONCURRENCY,
			args.signal,
			"directory upload aborted",
			async (file, signal) => {
				const remoteFile = joinRemotePath(remoteRoot, file.relPath, platformOs);
				if (
					await uploadResumeMatches(deviceId, remoteFile, platformOs, file, args.resume, signal)
				) {
					progress.complete(file.relPath, file.size);
					return;
				}
				await uploadFile({
					deviceId,
					localPath: file.absPath,
					remoteDest: remoteFile,
					remotePlatformOs: platformOs,
					signal,
					resumable: args.resumable,
					_slotHeld: true,
					progress: {
						direction: "upload",
						// The directory reporter owns the counts; this file only contributes
						// the bytes it has sent so far.
						filesDone: 0,
						totalFiles: files.length,
						currentFile: file.relPath,
						baseBytes: 0,
						totalBytes,
						onProgress: (update) => progress.update(file.relPath, update.bytesTransferred),
					},
				});
				progress.complete(file.relPath, file.size);
				if (args.resume) {
					await args.resume.record(file.relPath, { size: file.size, mtimeMs: file.mtimeMs });
				}
			},
		);
		return progress.result();
	});
}

interface LocalFileEntry {
	absPath: string;
	relPath: string;
	size: number;
	mtimeMs: number;
}

/** Recursively enumerate files under a local directory (bounded). */
async function enumerateLocalDir(
	root: string,
	maxEntries = 50_000,
	signal?: AbortSignal,
): Promise<LocalFileEntry[]> {
	const out: LocalFileEntry[] = [];
	const stack: string[] = [root];
	while (stack.length > 0) {
		if (signal?.aborted) throw new Error("directory enumeration aborted");
		const dir = stack.pop();
		if (!dir) break;
		const dirents = await readdir(dir, { withFileTypes: true });
		for (const dirent of dirents) {
			if (signal?.aborted) throw new Error("directory enumeration aborted");
			const abs = join(dir, dirent.name);
			if (dirent.isDirectory()) {
				stack.push(abs);
			} else if (dirent.isFile()) {
				const info = await stat(abs);
				out.push({
					absPath: abs,
					relPath: relative(root, abs).replaceAll("\\", "/"),
					size: info.size,
					mtimeMs: info.mtimeMs,
				});
				if (out.length >= maxEntries) return out;
			}
		}
	}
	return out;
}

// ── Receive path (download): binary chunk frame handling ────────────────────

async function handleChunkFrame(deviceId: string, bytes: Uint8Array): Promise<void> {
	const decoded = decodeChunkFrame(bytes);
	if (!decoded) return;
	const state = receives.get(decoded.header.transferId);
	if (!state || state.deviceId !== deviceId) return;
	const chunk = writeChunk(state, decoded.header, decoded.payload);
	state.pendingChunks.add(chunk);
	try {
		await chunk;
	} finally {
		state.pendingChunks.delete(chunk);
	}
	// Finalization may settle the outer download, which drains pending chunks.
	// Remove this chunk first so completion never joins its own finalizer.
	if (!state.cleaned && state.received.size >= state.totalChunks) {
		await finalizeReceive(state);
	}
}

async function writeChunk(
	state: ReceiveState,
	header: ChunkFrameHeader,
	payload: Uint8Array,
): Promise<void> {
	if (state.cleaned || state.received.has(header.chunkIndex)) return;
	if (
		!Number.isInteger(header.chunkIndex) ||
		header.chunkIndex < 0 ||
		header.chunkIndex >= state.totalChunks
	)
		return;
	const offset = header.chunkIndex * state.chunkSize;
	if (payload.byteLength !== Math.min(state.chunkSize, state.fileSize - offset)) return;
	try {
		await state.fileHandle.write(payload, 0, payload.length, offset);
		if (state.cleaned || state.received.has(header.chunkIndex)) return;
	} catch (err) {
		await failReceive(state, err instanceof Error ? err.message : String(err));
		return;
	}
	state.received.add(header.chunkIndex);
	state.lastProgressAt = performance.now();
	state.bytesWritten += payload.length;
	state.pendingAckIndices.push(header.chunkIndex);

	// Report AFTER the bytes are durable-ish (written to the .part handle) so the
	// number never overstates what has actually landed. The upload path reports
	// the same way from its own send loop.
	emitProgress(state, state.progress);

	if (state.pendingAckIndices.length >= ACK_FLUSH_THRESHOLD) flushAcks(state);

	// Persist the resume manifest periodically (fsync + write) so an interrupted
	// download can continue from the last durable checkpoint.
	if (state.received.size % 32 === 0) {
		try {
			await state.fileHandle.sync();
		} catch {
			// best effort
		}
		await saveLocalManifest(state, state.mtimeMs);
	}
}

/**
 * Tell the sender which chunks are durably on disk.
 *
 * The ack batch is the download's flow-control window: the executor keeps at most
 * a fixed number of unacknowledged chunks in flight (`sent - len(acked)`), and
 * only counts a chunk as acked once `writeChunk` has written it here. Without
 * this the sender streams at network speed while slow disk writes pile up as
 * pending promises in memory. The wire is integrity-protected by TCP + WebSocket
 * framing and finalizeReceive enforces the exact byte count. If an ack RPC fails
 * (e.g. transient RPC concurrency rejection), re-queue its indices while the
 * receive is still active so the sender's window never permanently shrinks; the
 * executor's ack handler is idempotent.
 */
function flushAcks(state: ReceiveState): void {
	if (state.pendingAckIndices.length === 0) return;
	const chunkIndices = state.pendingAckIndices;
	state.pendingAckIndices = [];
	sendRpc(state.deviceId, "transfer.ack", {
		transferId: state.transferId,
		chunkIndices,
	}).catch(() => {
		if (!state.cleaned) {
			state.pendingAckIndices = chunkIndices.concat(state.pendingAckIndices);
		}
	});
}

function cleanupReceiveState(state: ReceiveState): boolean {
	if (state.cleaned) return false;
	state.cleaned = true;
	if (receives.get(state.transferId) === state) receives.delete(state.transferId);
	if (state.ackTimer) {
		clearInterval(state.ackTimer);
		state.ackTimer = null;
	}
	if (state.abortSignal && state.abortHandler) {
		state.abortSignal.removeEventListener("abort", state.abortHandler);
		state.abortHandler = undefined;
	}
	return true;
}

function settleReceive(
	state: ReceiveState,
	ok: boolean,
	error?: string,
	discardPartial = false,
): void {
	if (state.settled) return;
	state.settled = true;
	state.onFileDone(ok, error, discardPartial);
}

async function resolveDownloadCommitTarget(finalPath: string, signal?: AbortSignal) {
	const path = validateLocalAbsolutePath(finalPath, "Local download destination");
	const parent = await localBackend.resolvePathIdentity(dirname(path), { signal });
	const entryPath = join(parent.canonicalPath, basename(path));
	const entry = await lstat(entryPath).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	// rename replaces a final symlink itself, rather than writing its referent.
	// Ordinary-file aliases still share the canonical queue used by local Write.
	const canonicalPath = entry?.isSymbolicLink()
		? entryPath
		: (await localBackend.resolvePathIdentity(entryPath, { signal })).canonicalPath;
	signal?.throwIfAborted();
	return { entryPath, canonicalPath };
}

async function finalizeReceive(state: ReceiveState): Promise<void> {
	if (!cleanupReceiveState(state)) return;
	flushAcks(state);
	try {
		await state.fileHandle.sync();
		await state.fileHandle.close();
		const finalInfo = await stat(state.partPath).catch(() => null);
		if (finalInfo && state.fileSize > 0 && finalInfo.size !== state.fileSize) {
			throw new Error(`size mismatch: got ${finalInfo.size}, expected ${state.fileSize}`);
		}
		let commitStarted = false;
		try {
			const target = await resolveDownloadCommitTarget(state.finalPath, state.abortSignal);
			await withFileWrite(
				{
					deviceId: localBackend.deviceId,
					pathFlavor: localBackend.pathFlavor as "posix" | "windows",
					canonicalPath: target.canonicalPath,
				},
				async () => {
					const current = await resolveDownloadCommitTarget(state.finalPath, state.abortSignal);
					if (
						!localBackend.paths.equals(current.canonicalPath, target.canonicalPath) ||
						!localBackend.paths.equals(current.entryPath, target.entryPath)
					)
						throw new Error("Local download destination changed while waiting for commit");
					state.abortSignal?.throwIfAborted();
					commitStarted = true;
					await rename(state.partPath, target.entryPath);
				},
				{ signal: state.abortSignal },
			);
		} catch (error) {
			if (commitStarted || !state.abortSignal?.aborted) throw error;
			// finalize detached the streaming abort handler. The part is already
			// synced/closed, so retain stopReceive's cancel-vs-pause semantics here.
			const cancelled = isTransferCancelAbort(state.abortSignal);
			if (cancelled) await removeLocalPartial(state.partPath, state.finalPath);
			else await saveLocalManifest(state, state.mtimeMs);
			void sendRpc(state.deviceId, "transfer.abort", {
				transferId: state.transferId,
				preservePartial: !cancelled,
			}).catch(() => {});
			settleReceive(state, false, cancelled ? "transfer cancelled" : "transfer paused", cancelled);
			return;
		}
		await removeLocalManifest(state.finalPath);
		eventBus.emit({
			type: "transfer:done",
			transferId: state.transferId,
			deviceId: state.deviceId,
			bytesTransferred: state.bytesWritten,
			filesDone: 1,
		});
		settleReceive(state, true);
	} catch (err) {
		const error = err instanceof Error ? err.message : String(err);
		logger.warn("Transfer receive failed", { transferId: state.transferId, error });
		eventBus.emit({
			type: "transfer:error",
			transferId: state.transferId,
			deviceId: state.deviceId,
			error,
		});
		settleReceive(state, false, error);
	}
}

/**
 * Stop an in-flight receive without treating it as a failure.
 *
 * `preservePartial` mirrors both sides of the checkpoint: on pause the local
 * `.nfpart` plus its `.nfmeta` manifest and the executor's partial are all kept
 * so a later `resume` continues from the same chunk set. On cancel nothing is
 * resumable, so the local checkpoint is deleted and the executor is told to drop
 * its own — otherwise a cancelled download leaks a `.nfpart`/`.nfmeta` pair on the
 * server and a partial file on the device that no code path ever cleans up.
 */
async function stopReceive(
	state: ReceiveState,
	error: string,
	opts: { preservePartial: boolean },
): Promise<void> {
	if (!cleanupReceiveState(state)) return;
	if (opts.preservePartial) {
		try {
			await state.fileHandle.sync();
			await saveLocalManifest(state, state.mtimeMs);
			await state.fileHandle.close();
		} catch {
			// Best effort: any previously persisted manifest remains resumable.
		}
	} else {
		try {
			await state.fileHandle.close();
		} catch {
			// Closing can only fail on an already-broken handle; removal below still runs.
		}
		await removeLocalPartial(state.partPath, state.finalPath);
	}
	void sendRpc(state.deviceId, "transfer.abort", {
		transferId: state.transferId,
		preservePartial: opts.preservePartial,
	}).catch(() => {});
	settleReceive(state, false, error, !opts.preservePartial);
}

async function failReceive(state: ReceiveState, error: string): Promise<void> {
	if (!cleanupReceiveState(state)) return;
	// Best effort, bounded, and independent of the caller's cancelled signal.
	// Remote acknowledgement must not hold our local checkpoint after IO drains.
	void sendRpc(
		state.deviceId,
		"transfer.abort",
		{
			transferId: state.transferId,
			preservePartial: true,
		},
		{ timeoutMs: Math.min(5_000, state.idleTimeoutMs) },
	).catch(() => {});
	try {
		await state.fileHandle.close();
	} catch {
		// ignore
	}
	logger.warn("Transfer receive failed", { transferId: state.transferId, error });
	eventBus.emit({
		type: "transfer:error",
		transferId: state.transferId,
		deviceId: state.deviceId,
		error,
	});
	settleReceive(state, false, error);
}

/**
 * Fail every in-flight download (receive) for a device. The download data plane
 * is binary chunk frames, so a disconnect produces no RPC rejection to unblock
 * the transfer — without this, `downloadFile` would hang forever and its ack
 * timer would keep firing. Invoked when the device goes offline. Upload
 * transfers self-terminate: their next `sendChunkFrame`/RPC fails once the
 * connection is gone.
 */
function failReceivesForDevice(deviceId: string, error: string): void {
	// Snapshot first — failReceive mutates the map during iteration.
	const affected = [...receives.values()].filter((s) => s.deviceId === deviceId);
	for (const state of affected) {
		void failReceive(state, error);
	}
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function emitProgress(state: ReceiveState, meta?: TransferProgressMeta): void {
	if (!meta) {
		// With no consumer there is nobody to measure against, so nothing to
		// report. An earlier version also emitted `transfer:progress` on the event
		// bus here, but that event never had a listener in any release, so the
		// emit was work with no effect — and `writeChunk` now reaches this
		// function once per chunk, which would have paid it for every megabyte.
		return;
	}
	const progress = {
		bytesTransferred: (meta?.baseBytes ?? 0) + state.bytesWritten,
		totalBytes: meta?.totalBytes ?? state.fileSize,
		filesDone: meta?.filesDone ?? 0,
		totalFiles: meta?.totalFiles ?? 1,
		currentFile: meta?.currentFile,
	};
	meta?.onProgress?.(progress);
}

/** Wait until the device's WS send buffer drains below the high-water mark. */
async function waitForDrain(deviceId: string, signal?: AbortSignal): Promise<void> {
	while (deviceBufferedAmount(deviceId) > BACKPRESSURE_HIGH_WATER) {
		if (signal?.aborted) throw new Error("aborted");
		await Bun.sleep(BACKPRESSURE_POLL_MS);
	}
}

async function hashFileSha256(path: string, signal?: AbortSignal): Promise<string> {
	const hash = createHash("sha256");
	const handle = await open(path, "r");
	try {
		const buf = Buffer.allocUnsafe(1024 * 1024);
		let offset = 0;
		while (true) {
			if (signal?.aborted) throw new Error("hashing aborted");
			const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
			if (bytesRead === 0) break;
			hash.update(buf.subarray(0, bytesRead));
			offset += bytesRead;
		}
	} finally {
		await handle.close();
	}
	return hash.digest("hex");
}

/**
 * Whether the receiver holds an upload checkpoint for `remoteDest`.
 *
 * Only a checkpoint with a written manifest can be resumed, and only an upload
 * that arrives with a content identity may resume it. Probing first keeps the
 * common first attempt on the single-read path.
 */
async function remoteUploadCheckpointExists(
	deviceId: string,
	remoteDest: string,
	platformOs: string,
	signal?: AbortSignal,
): Promise<boolean> {
	try {
		const manifest = await statRemote(deviceId, `${remoteDest}.nfmeta`, {
			signal,
			remotePlatformOs: platformOs,
		});
		return manifest.exists && !manifest.isDirectory && manifest.size > 0;
	} catch {
		// The check is an optimization: a failed probe means a plain fresh upload,
		// which reports its own error if the device is actually unreachable.
		return false;
	}
}

/**
 * SHA-256 over chunks that are read concurrently but hashed in file order.
 *
 * Upload workers read and send chunks in parallel, so chunk `i+1` can be ready
 * before `i`. `add` hashes what it can and parks a chunk that arrived too early
 * until the gap is filled; the worker awaits its own `add`, so at most one
 * buffer per worker is ever parked. Call `abort()` when the upload fails or
 * cancels so parked workers unblock instead of deadlocking `Promise.allSettled`.
 */
class OrderedChunkHasher {
	private readonly hash = createHash("sha256");
	private next = 0;
	private aborted = false;
	private readonly parked = new Map<number, { bytes: Uint8Array; release: () => void }>();

	constructor(private readonly totalChunks: number) {}

	async add(index: number, bytes: Uint8Array): Promise<void> {
		if (this.aborted) return;
		if (index !== this.next) {
			let release!: () => void;
			const done = new Promise<void>((resolve) => {
				release = resolve;
			});
			this.parked.set(index, { bytes, release });
			return done;
		}
		this.hash.update(bytes);
		this.next++;
		while (this.parked.has(this.next)) {
			const entry = this.parked.get(this.next)!;
			this.parked.delete(this.next);
			this.hash.update(entry.bytes);
			this.next++;
			entry.release();
		}
	}

	/** Release every parked worker so a failed or aborted upload cannot deadlock. */
	abort(): void {
		if (this.aborted) return;
		this.aborted = true;
		for (const entry of this.parked.values()) {
			entry.release();
		}
		this.parked.clear();
	}

	digest(): string {
		if (this.aborted) {
			throw new Error("Upload digest aborted");
		}
		if (this.next !== this.totalChunks) {
			throw new Error(`Upload digest is missing ${this.totalChunks - this.next} chunks`);
		}
		return this.hash.digest("hex");
	}
}

interface LocalManifest {
	chunkSize: number;
	fileSize: number;
	mtimeMs: number;
	completedChunks: number[];
}

function manifestPath(finalPath: string): string {
	return `${finalPath}.nfmeta`;
}

/**
 * Load which chunks of a local download destination are already durable. The
 * manifest is only honoured when its fingerprint (chunkSize/fileSize/mtimeMs)
 * matches the current source, otherwise the transfer restarts fresh.
 */
async function loadLocalManifest(
	finalPath: string,
	fingerprint: { chunkSize: number; fileSize: number; mtimeMs: number },
): Promise<number[]> {
	try {
		const raw = await Bun.file(manifestPath(finalPath)).text();
		const m = JSON.parse(raw) as LocalManifest;
		if (
			m.chunkSize !== fingerprint.chunkSize ||
			m.fileSize !== fingerprint.fileSize ||
			m.mtimeMs !== fingerprint.mtimeMs
		) {
			return [];
		}
		return Array.isArray(m.completedChunks) ? m.completedChunks : [];
	} catch {
		return [];
	}
}

async function saveLocalManifest(state: ReceiveState, mtimeMs: number): Promise<void> {
	// Serialize per receive so concurrent periodic saves (every 32 chunks) and
	// pause/stop saves never race on the shared `.nfmeta.tmp` file or rename an
	// older snapshot over a newer one.
	const write = state.manifestWrite.then(async () => {
		const manifest: LocalManifest = {
			chunkSize: state.chunkSize,
			fileSize: state.fileSize,
			mtimeMs,
			completedChunks: [...state.received].sort((a, b) => a - b),
		};
		const path = manifestPath(state.finalPath);
		const tmp = `${path}.tmp`;
		try {
			// Write then rename, like the executor's saveManifest: a crash mid-write
			// leaves the previous manifest intact instead of a torn file that resume
			// would parse as "nothing completed".
			await Bun.write(tmp, JSON.stringify(manifest));
			await rename(tmp, path);
		} catch {
			await rm(tmp, { force: true }).catch(() => {});
			// manifest persistence is best-effort
		}
	});
	state.manifestWrite = write;
	await write;
}

async function removeLocalManifest(finalPath: string): Promise<void> {
	try {
		await Bun.file(manifestPath(finalPath)).delete();
	} catch {
		// ignore
	}
	try {
		await Bun.file(`${manifestPath(finalPath)}.tmp`).delete();
	} catch {
		// ignore
	}
}

/**
 * Delete a download's resume checkpoint (`.nfpart` + `.nfmeta`).
 *
 * Used when a transfer is cancelled rather than paused: without this the partial
 * data stays on disk forever, and a stale `.nfmeta` could later be matched by
 * `loadLocalManifest` for a same-fingerprint download and resumed into.
 */
async function removeLocalPartial(partPath: string, finalPath: string): Promise<void> {
	try {
		await rm(partPath, { force: true });
	} catch (err) {
		logger.warn("Failed to remove cancelled transfer partial", {
			partPath,
			error: err instanceof Error ? err.message : String(err),
		});
	}
	await removeLocalManifest(finalPath);
}

// ── Persistent transfer task lifecycle ───────────────────────────────────────

export type DeviceTransferTaskStatus =
	"queued" | "running" | "paused" | "completed" | "failed" | "cancelled";

interface TransferTaskOperations {
	statRemote: typeof statRemote;
	downloadFile: typeof downloadFile;
	uploadFile: typeof uploadFile;
	downloadDirectory: typeof downloadDirectory;
	uploadDirectory: typeof uploadDirectory;
	statLocal: typeof stat;
	/**
	 * Narrator-facing projection hooks (`background_tasks`).
	 *
	 * Injected rather than imported so this module keeps its single concern — moving
	 * bytes — and so the task-manager tests can assert the projection contract
	 * without a narrator, a database row, or the whole task service. All optional:
	 * an admin transfer started from the devices page has no narrator to project to.
	 */
	onTransferClaimed?: (input: {
		parentNarratorId: string;
		transferTaskId: string;
		runGeneration: number;
		title: string;
		toolUseId?: string;
		/**
		 * The readable handle the tool already gave the model.
		 *
		 * Persisted on the projection so it still resolves after a restart, when the
		 * in-memory alias registry is gone: the model's transcript still says
		 * `Await({ type: "transfer", id: "<alias>" })`, and a resumed transfer is
		 * exactly the case where it will be retried.
		 */
		alias?: string;
	}) => Promise<unknown>;
	onTransferPaused?: (
		transferTaskId: string,
		reason: string | null,
		runGeneration?: number,
	) => Promise<unknown>;
	/**
	 * Live progress for the narrator-facing row.
	 *
	 * Driven by the SAME 500ms writer that persists progress, so no second timer
	 * exists and the broadcast rate cannot drift from the persistence rate.
	 */
	onTransferProgress?: (transferTaskId: string, progress: TransferProgressUpdate) => void;
	onTransferFinished?: (
		transferTaskId: string,
		outcome:
			| { status: "completed"; summary: string }
			| { status: "failed"; error: string }
			| { status: "cancelled" },
		runGeneration?: number,
	) => Promise<unknown>;
}

interface ActiveTransferTaskRun {
	generation: number;
	controller: AbortController;
	stopIntent?: DeviceTransferTaskStopIntent;
	done: Promise<void>;
}

const TASK_PROGRESS_WRITE_INTERVAL_MS = 500;

/** Readable drawer/Await label for a transfer task. */
function transferTaskTitle(task: DeviceTransferTask): string {
	const arrow = task.direction === "upload" ? "→" : "←";
	const name = basename(task.direction === "upload" ? task.localPath : task.remotePath);
	return `${task.direction} ${arrow} ${name || task.remotePath}`;
}

/** The completion text the model reads when it awaits a background transfer. */
function transferTaskSummary(task: DeviceTransferTask, result: DirectoryTransferResult): string {
	const verb = task.direction === "download" ? "Downloaded" : "Uploaded";
	const what =
		result.filesTransferred === 1
			? formatProgressBytes(result.bytesTransferred)
			: `${result.filesTransferred} files (${formatProgressBytes(result.bytesTransferred)})`;
	const route =
		task.direction === "upload"
			? `${task.localPath} → ${task.remotePath}`
			: `${task.remotePath} → ${task.localPath}`;
	return `${verb} ${what} — ${route}`;
}

// ── Directory resume checkpoint ──────────────────────────────────────────────
//
// A directory task appends the files it has finished to a per-task NDJSON file so
// a paused or interrupted task resumes at the first unfinished file instead of
// re-transferring everything before it. The file follows the task, not a
// generation: `resume` bumps runGeneration but must keep the finished set. It is
// removed once the task reaches a state that cannot resume.

const DIRECTORY_CHECKPOINT_DIR = "device-transfer-checkpoints";

function directoryCheckpointPath(taskId: string): string {
	const safe = taskId.replace(/[^A-Za-z0-9_-]/g, "_");
	return getNarraforkPath(DIRECTORY_CHECKPOINT_DIR, `${safe}.ndjson`);
}

/** Open the resume state for a directory task generation. */
async function openDirectoryResume(taskId: string): Promise<DirectoryTransferResume> {
	const completed = new Map<string, DirectoryCompletedFile>();
	const path = directoryCheckpointPath(taskId);
	try {
		const raw = await Bun.file(path).text();
		for (const line of raw.split("\n")) {
			if (!line.trim()) continue;
			try {
				const entry = JSON.parse(line) as {
					relPath?: unknown;
					size?: unknown;
					mtimeMs?: unknown;
					localMtimeMs?: unknown;
				};
				if (
					typeof entry.relPath !== "string" ||
					typeof entry.size !== "number" ||
					typeof entry.mtimeMs !== "number"
				) {
					continue;
				}
				completed.set(entry.relPath, {
					size: entry.size,
					mtimeMs: entry.mtimeMs,
					...(typeof entry.localMtimeMs === "number" ? { localMtimeMs: entry.localMtimeMs } : {}),
				});
			} catch {
				// A line torn by a crash is dropped; the completions before it still resume.
			}
		}
	} catch {
		// No checkpoint yet: this is the first run.
	}
	let directoryReady = false;
	let appends: Promise<void> = Promise.resolve();
	return {
		completed,
		record(relPath, file) {
			// Serialized so appends cannot interleave, and a failed append must not sink
			// an otherwise finished transfer — it only costs one re-sent file on resume.
			appends = appends.then(async () => {
				try {
					if (!directoryReady) {
						await mkdir(dirname(path), { recursive: true });
						directoryReady = true;
					}
					await appendFile(path, `${JSON.stringify({ relPath, ...file })}\n`);
				} catch (error) {
					logger.warn("Failed to persist directory transfer checkpoint", {
						taskId,
						relPath,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			});
			return appends;
		},
	};
}

async function clearDirectoryCheckpoint(taskId: string): Promise<void> {
	await rm(directoryCheckpointPath(taskId), { force: true }).catch((error) => {
		logger.warn("Failed to remove directory transfer checkpoint", {
			taskId,
			error: error instanceof Error ? error.message : String(error),
		});
	});
}

export function createDeviceTransferTaskManager(
	store: DeviceTransferTaskStore,
	operations: TransferTaskOperations,
	runtime = {
		activeRuns: new Map<string, ActiveTransferTaskRun>(),
		recoveryPromise: null as Promise<void> | null,
	},
) {
	const { activeRuns } = runtime;
	const ensureRecovery = () => {
		runtime.recoveryPromise ??= store.recoverInterrupted().catch((error) => {
			runtime.recoveryPromise = null;
			throw error;
		});
		return runtime.recoveryPromise;
	};

	function createProgressWriter(taskId: string, generation: number) {
		let lastWriteAt = 0;
		let timer: ReturnType<typeof setTimeout> | null = null;
		let pending: TransferProgressUpdate | null = null;
		let inFlight: Promise<void> | null = null;
		const flush = async () => {
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
			if (inFlight) await inFlight;
			const progress = pending;
			if (!progress) return;
			pending = null;
			lastWriteAt = Date.now();
			// Broadcast on the same beat as the persistence write. Fire-and-forget and
			// ahead of the await: a WS push must not delay the durable write, and a
			// failed push must not fail the transfer.
			operations.onTransferProgress?.(taskId, progress);
			inFlight = store
				.updateProgress(taskId, generation, progress)
				.catch((error) =>
					logger.warn("Failed to persist transfer task progress", {
						taskId,
						generation,
						error: String(error),
					}),
				)
				.finally(() => {
					inFlight = null;
					if (pending && !timer) {
						timer = setTimeout(() => void flush(), TASK_PROGRESS_WRITE_INTERVAL_MS);
					}
				});
			await inFlight;
		};
		return {
			report(progress: TransferProgressUpdate) {
				pending = progress;
				if (timer || inFlight) return;
				const delay = Math.max(0, TASK_PROGRESS_WRITE_INTERVAL_MS - (Date.now() - lastWriteAt));
				if (delay === 0) void flush();
				else timer = setTimeout(() => void flush(), delay);
			},
			flush,
		};
	}

	async function execute(task: DeviceTransferTask, run: ActiveTransferTaskRun): Promise<void> {
		const progressWriter = createProgressWriter(task.id, run.generation);
		try {
			// The narrator-facing projection is created here, AFTER `claim` succeeded, so
			// a row that lost the claim race never produces a drawer card. Only transfers
			// started by a narrator have one: an admin transfer from the devices page
			// belongs to no narrator, and inventing a parent for it would put a card in
			// somebody's drawer that they never asked for.
			if (task.parentNarratorId) {
				// Guarded like the terminal hooks: this sits inside the try block, so an
				// unguarded throw here would be caught below and recorded as a TRANSFER
				// failure — a broken drawer update would abort work that was fine.
				const parentNarratorId = task.parentNarratorId;
				await reportProjection(task.id, () =>
					operations.onTransferClaimed?.({
						parentNarratorId,
						transferTaskId: task.id,
						runGeneration: run.generation,
						title: transferTaskTitle(task),
						...(task.toolUseId ? { toolUseId: task.toolUseId } : {}),
						// Carried onto the projection so `Await` can still resolve the handle the
						// model holds after a restart, when the in-memory registry is empty.
						...(task.alias ? { alias: task.alias } : {}),
					}),
				);
			}
			let result: DirectoryTransferResult;
			if (task.recursive) {
				const resume = await openDirectoryResume(task.id);
				result =
					task.direction === "download"
						? await operations.downloadDirectory({
								deviceId: task.deviceId,
								remoteDir: task.remotePath,
								localDir: task.localPath,
								signal: run.controller.signal,
								onProgress: progressWriter.report,
								resume,
							})
						: await operations.uploadDirectory({
								deviceId: task.deviceId,
								localDir: task.localPath,
								remoteDir: task.remotePath,
								signal: run.controller.signal,
								onProgress: progressWriter.report,
								resume,
								// A task row is exactly what makes pause/resume possible, so its
								// uploads bind the receiver's checkpoint to the source digest up front.
								resumable: true,
							});
			} else if (task.direction === "download") {
				const remote = await operations.statRemote(task.deviceId, task.remotePath, {
					signal: run.controller.signal,
				});
				if (!remote.exists || remote.isDirectory) throw new Error("Remote source is not a file");
				await store.updateTotals(task.id, run.generation, 1, remote.size);
				const file = await operations.downloadFile({
					deviceId: task.deviceId,
					remotePath: task.remotePath,
					localDest: task.localPath,
					remoteSize: remote.size,
					remoteMtimeMs: remote.mtimeMs,
					signal: run.controller.signal,
					progress: {
						direction: "download",
						filesDone: 0,
						totalFiles: 1,
						currentFile: task.remotePath,
						totalBytes: remote.size,
						onProgress: progressWriter.report,
					},
				});
				result = { filesTransferred: 1, bytesTransferred: file.bytes };
			} else {
				const local = await operations.statLocal(resolve(task.localPath));
				await store.updateTotals(task.id, run.generation, 1, local.size);
				const file = await operations.uploadFile({
					deviceId: task.deviceId,
					localPath: task.localPath,
					remoteDest: task.remotePath,
					signal: run.controller.signal,
					resumable: true,
					progress: {
						direction: "upload",
						filesDone: 0,
						totalFiles: 1,
						currentFile: task.localPath,
						totalBytes: local.size,
						onProgress: progressWriter.report,
					},
				});
				result = { filesTransferred: 1, bytesTransferred: file.bytes };
			}
			await progressWriter.flush();
			const completed = await store.complete(task.id, run.generation, result);
			if (completed) {
				// The task can no longer resume once it is completed, so its directory
				// checkpoint has done its job.
				if (task.recursive) await clearDirectoryCheckpoint(task.id);
				// Projection updated only AFTER the owning row is durable: the owner is the
				// source of truth, so the drawer must never claim an outcome the transfer
				// record itself does not yet carry.
				if (!task.parentNarratorId) return;
				await reportProjection(task.id, () =>
					operations.onTransferFinished?.(
						task.id,
						{
							status: "completed",
							summary: transferTaskSummary(task, result),
						},
						run.generation,
					),
				);
				return;
			}
			// `complete()` is a no-op once the row left `running`, which happens when a
			// pause/cancel lands while the last of the work was already in flight (both
			// write the row before aborting). Reporting "completed" anyway is how the
			// drawer came to say "done" for a row that says "paused" — and a resume from
			// that state re-sends a file that already arrived. So on a miss we report the
			// state the owner actually holds rather than the one this run wanted.
			const owner = await store.get(task.deviceId, task.id);
			// A cancel can delete the checkpoint while the final file's `record()` is
			// still appending, recreating it just before this run returns cleanly. Clear
			// it again once the run has exited whenever the owner is terminal; pause
			// keeps the checkpoint for the next generation.
			if (
				task.recursive &&
				(run.stopIntent === "cancelled" ||
					owner?.status === "cancelled" ||
					owner?.status === "completed")
			) {
				await clearDirectoryCheckpoint(task.id);
			}
			if (!task.parentNarratorId) return;
			logger.info("Transfer finished into a non-running row; reporting the owner's state", {
				taskId: task.id,
				ownerStatus: owner?.status ?? "missing",
			});
			await reportProjection(task.id, () => {
				// A row that vanished (deleted mid-run) has no state to mirror; leaving the
				// card as-is beats inventing an outcome for a transfer nobody can inspect.
				if (!owner || owner.runGeneration !== run.generation) return;
				// No reason: the work did not fail, it finished into a paused row. A fabricated
				// error string here would show up on the card as if something went wrong.
				if (owner.status === "paused")
					return operations.onTransferPaused?.(task.id, null, run.generation);
				if (owner.status === "cancelled") {
					return operations.onTransferFinished?.(task.id, { status: "cancelled" }, run.generation);
				}
				// Any other state (already completed by an earlier generation, or failed)
				// is reported verbatim rather than reinterpreted.
				return owner.status === "completed"
					? operations.onTransferFinished?.(
							task.id,
							{
								status: "completed",
								summary: transferTaskSummary(task, result),
							},
							run.generation,
						)
					: operations.onTransferFinished?.(
							task.id,
							{
								status: "failed",
								error: owner.error ?? "Transfer ended in an unexpected state",
							},
							run.generation,
						);
			});
		} catch (error) {
			await progressWriter.flush();
			const message = error instanceof Error ? error.message : String(error);
			await store.finishStoppedOrFailed({
				taskId: task.id,
				generation: run.generation,
				stopIntent: run.stopIntent,
				error: message,
			});
			if (task.recursive && run.stopIntent === "cancelled") {
				await clearDirectoryCheckpoint(task.id);
			}
			if (!task.parentNarratorId) return;
			// `stopIntent` is what separates the three endings, and it is the only place
			// that distinction exists: the thrown error looks the same for a pause, a
			// cancel and a genuine failure (all arrive as an abort). Getting this wrong
			// would either bury a real failure as "paused" or declare a resumable
			// transfer dead.
			await reportProjection(task.id, () =>
				run.stopIntent === "paused"
					? operations.onTransferPaused?.(task.id, message, run.generation)
					: operations.onTransferFinished?.(
							task.id,
							run.stopIntent === "cancelled"
								? { status: "cancelled" }
								: { status: "failed", error: message },
							run.generation,
						),
			);
		}
	}

	/**
	 * Run a projection update without letting it affect the transfer.
	 *
	 * The projection is a convenience view; the transfer is the work. A failure to
	 * update a drawer card must never turn a completed transfer into a failed one,
	 * so this logs and swallows.
	 */
	async function reportProjection(taskId: string, fn: () => unknown): Promise<void> {
		try {
			await fn();
		} catch (error) {
			logger.warn("Failed to update background task projection for transfer", {
				taskId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	function schedule(taskId: string, generation: number): void {
		queueMicrotask(async () => {
			const previous = activeRuns.get(taskId);
			if (previous) await previous.done;
			const controller = new AbortController();
			let resolveDone!: () => void;
			const done = new Promise<void>((resolveDonePromise) => {
				resolveDone = resolveDonePromise;
			});
			const run: ActiveTransferTaskRun = { generation, controller, done };
			activeRuns.set(taskId, run);
			try {
				const task = await store.claim(taskId, generation, new Date().toISOString());
				if (task) await execute(task, run);
			} catch (error) {
				logger.error("Transfer task runner failed", { taskId, generation, error: String(error) });
			} finally {
				if (activeRuns.get(taskId) === run) activeRuns.delete(taskId);
				resolveDone();
			}
		});
	}

	return {
		async start(input: {
			deviceId: string;
			direction: TransferDirection;
			remotePath: string;
			localPath: string;
			recursive?: boolean;
			createdBy?: string | null;
			/**
			 * Set only when a narrator started this transfer. Omitting it (the devices
			 * page) means the transfer runs with no `background_tasks` projection.
			 */
			parentNarratorId?: string | null;
			toolUseId?: string | null;
			/**
			 * Mint the readable handle for this transfer, given its id.
			 *
			 * A callback rather than a plain string because the alias registry is keyed by
			 * the row's id, which only exists here. Called BEFORE the row is written so the
			 * handle lands in the same INSERT — a later UPDATE would race the runner, which
			 * is scheduled immediately and reads the row back to build its projection.
			 */
			registerAlias?: (transferTaskId: string) => string;
		}) {
			await ensureRecovery();
			const now = new Date().toISOString();
			const id = `txtask_${generateId()}`;
			const task = await store.create({
				id,
				alias: input.registerAlias?.(id) ?? null,
				deviceId: input.deviceId,
				direction: input.direction,
				remotePath: input.remotePath,
				localPath: input.localPath,
				recursive: input.recursive ?? false,
				status: "queued",
				runGeneration: 0,
				createdBy: input.createdBy ?? null,
				parentNarratorId: input.parentNarratorId ?? null,
				toolUseId: input.toolUseId ?? null,
				createdAt: now,
				updatedAt: now,
			});
			schedule(task.id, task.runGeneration);
			return task;
		},
		get: (deviceId: string, taskId: string) => store.get(deviceId, taskId),
		list: (deviceId: string) => store.list(deviceId),
		async pause(deviceId: string, taskId: string) {
			const task = await store.pause(deviceId, taskId);
			if (!task) return null;
			const run = activeRuns.get(taskId);
			if (run?.generation === task.runGeneration) {
				run.stopIntent = "paused";
				run.controller.abort();
			}
			return task;
		},
		async cancel(deviceId: string, taskId: string) {
			const task = await store.cancel(deviceId, taskId);
			if (!task) return null;
			const run = activeRuns.get(taskId);
			if (run?.generation === task.runGeneration) {
				run.stopIntent = "cancelled";
				// The reason is what tells the transfer layer to discard the resume
				// checkpoint instead of preserving it the way pause does.
				run.controller.abort(TRANSFER_CANCELLED_ABORT_REASON);
			}
			// A cancelled task will never resume, so its directory checkpoint is garbage
			// even when no run is left to clear it. A live run clears again on exit.
			if (task.recursive) await clearDirectoryCheckpoint(taskId);
			return task;
		},
		async resume(deviceId: string, taskId: string) {
			await ensureRecovery();
			const task = await store.resume(deviceId, taskId);
			if (!task) return null;
			schedule(task.id, task.runGeneration);
			return task;
		},
		/**
		 * Cancel by transfer id alone, resolving the device from the row.
		 *
		 * For callers that hold a `background_tasks` projection (which carries only
		 * `transferTaskId`) rather than a device id.
		 */
		async cancelById(taskId: string) {
			const existing = await store.getById(taskId);
			if (!existing) return null;
			const task = await store.cancel(existing.deviceId, taskId);
			if (!task) return null;
			const run = activeRuns.get(taskId);
			const aborted = run?.generation === task.runGeneration;
			if (aborted && run) {
				run.stopIntent = "cancelled";
				run.controller.abort(TRANSFER_CANCELLED_ABORT_REASON);
			}
			// With a live run, `execute`'s catch block reports the terminal state and this
			// must not pre-empt it. With NO live run there is nobody left to report: a
			// paused (or restart-recovered) transfer has already exited its runner, and
			// `store.cancel` accepts that transition. Leaving it to the runner would strand
			// the projection at `paused` forever — the drawer would keep offering a resume
			// for a transfer whose checkpoint was just discarded.
			if (!aborted && task.parentNarratorId) {
				await reportProjection(task.id, () =>
					operations.onTransferFinished?.(task.id, { status: "cancelled" }, task.runGeneration),
				);
			}
			if (task.recursive) await clearDirectoryCheckpoint(taskId);
			return task;
		},
		recover: ensureRecovery,
	};
}

const transferTaskManager = createDeviceTransferTaskManager(
	new DeviceTransferTaskStore(db),
	{
		statRemote,
		downloadFile,
		uploadFile,
		downloadDirectory,
		uploadDirectory,
		statLocal: stat,
		// Lazily imported: background-task-service imports this module (for the restart
		// pause notice), so a top-level import here would close the cycle.
		onTransferClaimed: async (input) => {
			const { backgroundTaskService } = await import("./background-task-service");
			return backgroundTaskService.createTransferTask(input);
		},
		onTransferPaused: async (transferTaskId, reason, runGeneration) => {
			const { backgroundTaskService } = await import("./background-task-service");
			return backgroundTaskService.markTransferPaused(transferTaskId, reason, runGeneration);
		},
		onTransferProgress: (transferTaskId, progress) => {
			void (async () => {
				const { backgroundTaskService } = await import("./background-task-service");
				await backgroundTaskService.broadcastTransferProgress(transferTaskId, {
					completed: progress.bytesTransferred,
					...(progress.totalBytes > 0 ? { total: progress.totalBytes } : {}),
					...(progress.totalFiles > 1
						? { itemsDone: progress.filesDone, itemsTotal: progress.totalFiles }
						: {}),
					...(progress.currentFile ? { currentItem: progress.currentFile } : {}),
				});
			})().catch(() => {
				// A missed progress frame is self-correcting: the next one carries the
				// complete state. Never surfaced as a transfer error.
			});
		},
		onTransferFinished: async (transferTaskId, outcome, runGeneration) => {
			const { backgroundTaskService } = await import("./background-task-service");
			return backgroundTaskService.finishTransferTask(transferTaskId, outcome, runGeneration);
		},
	},
	hotSafe("deviceTransfer.taskRuntime", () => ({
		activeRuns: new Map<string, ActiveTransferTaskRun>(),
		recoveryPromise: null as Promise<void> | null,
	})),
);

export const startDeviceTransferTask = transferTaskManager.start;
export const getDeviceTransferTask = transferTaskManager.get;
/**
 * Cancel a transfer knowing only its id.
 *
 * The device-scoped `cancelDeviceTransferTask` requires the caller to already know
 * which device the transfer belongs to, which a narrator-side caller does not: it
 * holds a projection row carrying just `transferTaskId`. Rather than make that
 * caller look the device up (and get it wrong), it resolves here.
 */
export const cancelDeviceTransferTaskById = transferTaskManager.cancelById;
export const listDeviceTransferTasks = transferTaskManager.list;
export const pauseDeviceTransferTask = transferTaskManager.pause;
export const cancelDeviceTransferTask = transferTaskManager.cancel;
export const resumeDeviceTransferTask = transferTaskManager.resume;
export const recoverInterruptedTransferTasks = transferTaskManager.recover;

// ── Startup wiring ───────────────────────────────────────────────────────────

const transferWiring = hotSafe("deviceTransfer.wiring", () => ({
	unregisterStatus: null as (() => void) | null,
}));
let initialized = false;
export function initDeviceTransferService(): void {
	if (initialized) return;
	initialized = true;
	setChunkFrameHandler(handleChunkFrame);
	void recoverInterruptedTransferTasks().catch((error) => {
		logger.warn("Failed to recover interrupted transfer tasks", { error: String(error) });
	});

	// A device going offline strands any in-flight download (its chunk frames
	// stop arriving with no RPC to reject). Fail them so callers unblock and
	// timers are cleared. Revocation/token-rotation also flow through offline
	// (the connection layer force-disconnects, which emits device:status).
	transferWiring.unregisterStatus?.();
	const onStatus = ({ deviceId, status }: { deviceId: string; status: string }) => {
		if (status === "offline") {
			failReceivesForDevice(deviceId, `Device ${deviceId} went offline`);
		}
	};
	eventBus.on("device:status", onStatus);
	transferWiring.unregisterStatus = () => eventBus.off("device:status", onStatus);
}
