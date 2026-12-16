/**
 * RPC protocol between the NarraFork server and a remote executor device.
 *
 * The server sends `RpcRequest` frames over the device WebSocket; the executor
 * replies with `RpcStream` frames (0..n, for streaming output) followed by
 * exactly one terminal `RpcResult` frame. All frames are JSON.
 *
 * Method names, parameter and result shapes, stream channels and feature names
 * are defined once in shared/executor-protocol, which also generates the
 * executor's Go types (scripts/generate-executor-protocol.ts); this file
 * re-exports them under their established names. It still holds the connection
 * frames, which executor/internal/rpc/protocol.go mirrors by hand. Bump
 * DEVICE_PROTOCOL_VERSION on any breaking change; it stays a numeric literal
 * because the release scripts read it from this file.
 */

import type { ExecutorMethod } from "../../../../shared/executor-protocol";

export const DEVICE_PROTOCOL_VERSION = 1;

// ── Feature names ────────────────────────────────────────────────────────────

export {
	FEATURE_EDITOR_DURABLE_WRITE_V1,
	FEATURE_EDITOR_RAW_READ_V1,
	FEATURE_FS_CONDITIONAL_WRITE_V1,
	FEATURE_FS_CREATE_BOUND_PARENT_V1,
	FEATURE_FS_MKDIR_EXCLUSIVE_V1,
	FEATURE_FS_READ_ATOMIC_RESOLVED_PATH_V1,
	FEATURE_FS_READ_ATOMIC_RESOLVED_PATH_V1 as FS_READ_ATOMIC_RESOLVED_PATH_FEATURE,
	FEATURE_FS_READ_BOUNDED_V1,
	FEATURE_FS_READ_OFFSET_V1,
	FEATURE_FS_STAT_RESOLVED_PATH_V1,
	FEATURE_FS_STAT_RESOLVED_PATH_V1 as FS_STAT_RESOLVED_PATH_FEATURE,
	FEATURE_FS_WRITE_ATOMIC_RESOLVED_PATH_V1,
	FEATURE_FS_WRITE_ATOMIC_RESOLVED_PATH_V1 as FS_WRITE_ATOMIC_RESOLVED_PATH_FEATURE,
	FEATURE_GLOB_BOUNDED_V1,
	FEATURE_PTY_READY_STREAM_V1,
	FEATURE_TRANSFER_UPLOAD_CONTENT_IDENTITY_V1,
} from "../../../../shared/executor-protocol";

/** Editor RPC selected by the authorized backend; no local helper bootstrap. */
export interface EditorRpc {
	call<T>(method: string, params: object, signal?: AbortSignal): Promise<T>;
}

// ── Handshake ────────────────────────────────────────────────────────────────

/** Direct mode step 1: executor identifies the device and contributes freshness. */
export interface DeviceAuthInitFrame {
	type: "auth_init";
	authVersion: 1;
	deviceRef: string;
	executorNonce: string;
}

/** Direct mode step 2: server proves possession of the stored token hash K. */
export interface DeviceAuthChallengeFrame {
	type: "auth_challenge";
	authVersion: 1;
	deviceRef: string;
	executorNonce: string;
	serverNonce: string;
	proof: string;
}

/** Direct mode step 3: executor proves possession of the plaintext token. */
export interface DeviceAuthProofFrame {
	type: "auth_proof";
	authVersion: 1;
	deviceRef: string;
	executorNonce: string;
	serverNonce: string;
	proof: string;
}

/** Reverse mode starts with hello/token. Direct mode sends hello only after the
 * nonce/HMAC exchange succeeds; the server still waits for it before registering. */
export interface DeviceHelloFrame {
	type: "hello";
	protocolVersion: number;
	/** Device slug or id, used to look up the record. */
	deviceRef: string;
	/** Registration token (reverse mode). Omitted in direct mode after the
	 * nonce/HMAC exchange has mutually authenticated both peers. */
	token?: string;
	agentVersion: string;
	platform: {
		os: string;
		arch: string;
		shellPath?: string;
		shellType?: string;
		shellLoginWrap?: boolean;
	};
	defaultCwd?: string;
	capabilities: {
		git: boolean;
		ripgrep: boolean;
		pty: boolean;
		features?: string[];
		[key: string]: unknown;
	};
	/**
	 * Ordered path guard rules the executor is enforcing. Report-only: the server
	 * never sends rules to a device, because the executor's own config is what makes
	 * the guard survive a compromised server.
	 *
	 * Optional and additive, so an executor predating this field simply omits it.
	 * Absent means "did not report" (show nothing), which `pathRulesUnrestricted`
	 * disambiguates from "reported an empty list".
	 */
	pathRules?: Array<{ action: string; path: string }>;
	/** True when the device reports having no rules configured at all. */
	pathRulesUnrestricted?: boolean;
	/**
	 * The previous executor of a device under `narrafork-executor supervise`,
	 * during an upgrade: it takes no new sessions and serves the ones it holds
	 * until they are released. Registered beside the device's connection, not in
	 * its place (`device-connection-service`).
	 */
	draining?: boolean;
}

/** Server's reply to a hello — accept or reject. */
export interface DeviceHelloAckFrame {
	type: "hello_ack";
	ok: boolean;
	/** Reason when ok === false. */
	error?: string;
	/** Server-assigned session id (for logging/correlation). */
	sessionId?: string;
	/** Effective limits the executor must honour. */
	limits?: {
		maxRpcBytes: number;
		rpcTimeoutMs: number;
	};
}

// ── RPC methods ──────────────────────────────────────────────────────────────

/** Every method the executor answers, from shared/executor-protocol. */
export type RpcMethod = ExecutorMethod;

export interface RpcRequestFrame {
	type: "rpc";
	id: string;
	method: RpcMethod;
	params: Record<string, unknown>;
}

/** Streaming chunk for long-running methods (exec output). Base64 for bytes. */
export interface RpcStreamFrame {
	type: "rpc_stream";
	id: string;
	/** "stdout" | "stderr" for exec; other methods may omit. */
	channel?: string;
	/** Base64-encoded bytes. */
	chunkB64: string;
}

export interface RpcResultFrame {
	type: "rpc_result";
	id: string;
	ok: boolean;
	/** Method-specific result payload (see result interfaces below). */
	result?: unknown;
	/** Error message when ok === false. */
	error?: string;
}

/** Control frame the server sends to abort an in-flight exec RPC. */
export interface RpcCancelFrame {
	type: "rpc_cancel";
	id: string;
}

/** Liveness. */
export interface DevicePingFrame {
	type: "ping";
}
export interface DevicePongFrame {
	type: "pong";
}

export type ServerToDeviceFrame =
	| DeviceAuthChallengeFrame
	| DeviceHelloAckFrame
	| RpcRequestFrame
	| RpcCancelFrame
	| DevicePingFrame
	| DevicePongFrame;

export type DeviceToServerFrame =
	| DeviceAuthInitFrame
	| DeviceAuthProofFrame
	| DeviceHelloFrame
	| RpcStreamFrame
	| RpcResultFrame
	| DevicePingFrame
	| DevicePongFrame;

// ── Method param/result payloads ───────────────────────────────────────────
//
// Defined once in shared/executor-protocol (the executor's Go types are
// generated from the same schemas).

export type {
	ExecStartParams,
	ExecStartResult,
	FsConditionalWriteParams,
	FsConditionalWriteResult,
	FsExistsResult,
	FsListEntry,
	FsListResult,
	FsMkdirExclusiveParams,
	FsMkdirExclusiveResult,
	FsPathParams as FsExistsParams,
	FsPathParams as FsListParams,
	FsPathParams as FsMkdirpParams,
	FsPathParams,
	FsPathParams as FsRemoveParams,
	FsReadParams,
	FsReadResult,
	FsStatParams,
	FsStatResult,
	FsWriteParams,
	GitCwdParams as GitStatusParams,
	GitDiffParams,
	GitDiffResult,
	GitStatusResult,
	GlobParams,
	GlobResult,
	GrepParams as GrepRpcParams,
	GrepResult as GrepRpcResult,
	SystemPingResult,
} from "../../../../shared/executor-protocol";

// ── Durable sessions (feature session.durable.v1) ──────────────────────────
//
// Unlike pty.open, a session belongs to the executor process, not to an RPC or
// connection: session.open returns once the process runs, and losing the
// connection only detaches. Output is a journal whose sequence number is the
// byte offset since the session started; session.attach resumes from `since`.
// Its stream frames are, in order: optional "session.gap" (JSON
// {from,to}: those bytes are no longer retained), contiguous "session.data"
// (raw bytes), and a final "session.exit" (JSON {exitCode,endSeq}) before the
// rpc_result. See docs/GENERAL_EXECUTOR-DESIGN.md.

// Defined once in shared/executor-protocol (the executor's Go types are
// generated from the same schemas).
export {
	SESSION_DURABLE_FEATURE,
	SESSION_EXEC_EXACT_FEATURE,
	SESSION_EXEC_FEATURE,
	SESSION_JOURNAL_DISK_FEATURE,
	type SessionAttachParams,
	type SessionAttachResult,
	type SessionGapFrame,
	type SessionIdParams,
	type SessionInfo,
	type SessionKillParams,
	type SessionListResult,
	type SessionOpenParams,
	type SessionResizeParams,
	type SessionWriteParams,
	type SessionWriteResult,
} from "../../../../shared/executor-protocol";

// ── PTY (interactive terminal) ──────────────────────────────────────────────
//
// pty.open is a long-lived RPC: its rpc_stream frames carry terminal output
// (channel "pty") until the shell exits, at which point the terminal rpc_result
// reports the exit code. pty.write / pty.resize / pty.kill are short RPCs that
// reference the ptyId returned via the first stream frame's metadata — since we
// need the id before the long RPC resolves, the executor accepts the caller's
// ptyId in pty.open params instead of generating its own.

export type {
	PtyKillParams,
	PtyOpenParams,
	PtyOpenResult,
	PtyResizeParams,
	PtyWriteParams,
} from "../../../../shared/executor-protocol";

// ── File transfer (high-performance, resumable, binary framed) ──────────────
//
// Control plane uses JSON RPC (transfer.*). The data plane uses raw binary
// WebSocket frames (see encodeChunkFrame/decodeChunkFrame) so file bytes cross
// the wire with zero base64 overhead. `direction` decouples who initiates the
// transfer from which way the bytes flow:
//   - "download": remote → server (executor sends chunk frames)
//   - "upload":   server → remote (server sends chunk frames)

export type {
	TransferAbortParams,
	TransferAckParams,
	TransferBeginParams,
	TransferBeginResult,
	TransferCompleteParams,
	TransferCompleteResult,
	TransferContentIdentity,
	TransferDirection,
	TransferStatEntry,
	TransferStatParams,
	TransferStatResult,
	TransferVerify,
} from "../../../../shared/executor-protocol";

// ── Binary chunk frame codec ────────────────────────────────────────────────
//
// Layout: [magic 0xNF][frameType 0x01][headerLen uint16 LE][header JSON][payload]
// header = { transferId, chunkIndex }. The payload is raw file bytes.

export const TRANSFER_FRAME_MAGIC = 0x4e; // 'N'
export const TRANSFER_FRAME_TYPE_CHUNK = 0x01;

export interface ChunkFrameHeader {
	transferId: string;
	chunkIndex: number;
}

/** Encode a binary chunk frame. Returns a Uint8Array ready for ws.send. */
export function encodeChunkFrame(header: ChunkFrameHeader, payload: Uint8Array): Uint8Array {
	const headerJson = JSON.stringify(header);
	const headerBytes = new TextEncoder().encode(headerJson);
	if (headerBytes.length > 0xffff) throw new Error("chunk frame header too large");
	const total = 2 + 2 + headerBytes.length + payload.length;
	const out = new Uint8Array(total);
	const view = new DataView(out.buffer);
	out[0] = TRANSFER_FRAME_MAGIC;
	out[1] = TRANSFER_FRAME_TYPE_CHUNK;
	view.setUint16(2, headerBytes.length, true);
	out.set(headerBytes, 4);
	out.set(payload, 4 + headerBytes.length);
	return out;
}

/** Quick check whether a binary message is a transfer chunk frame. */
export function isChunkFrame(bytes: Uint8Array): boolean {
	return (
		bytes.length >= 4 && bytes[0] === TRANSFER_FRAME_MAGIC && bytes[1] === TRANSFER_FRAME_TYPE_CHUNK
	);
}

/** Decode a binary chunk frame. Returns null when the bytes are not a valid frame. */
export function decodeChunkFrame(
	bytes: Uint8Array,
): { header: ChunkFrameHeader; payload: Uint8Array } | null {
	if (!isChunkFrame(bytes)) return null;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const headerLen = view.getUint16(2, true);
	if (bytes.length < 4 + headerLen) return null;
	const headerBytes = bytes.subarray(4, 4 + headerLen);
	let header: ChunkFrameHeader;
	try {
		header = JSON.parse(new TextDecoder().decode(headerBytes));
	} catch {
		return null;
	}
	const payload = bytes.subarray(4 + headerLen);
	return { header, payload };
}
