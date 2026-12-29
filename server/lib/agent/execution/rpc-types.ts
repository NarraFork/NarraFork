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
 * re-exports them under their established names, connection frames included.
 * Bump DEVICE_PROTOCOL_VERSION (and ProtocolVersion in executor/internal/rpc/
 * protocol.go) on any breaking change; it stays a numeric literal because the
 * release scripts read it from this file.
 */

import type {
	AuthChallengeFrame,
	AuthInitFrame,
	AuthProofFrame,
	CancelFrame,
	ExecutorMethod,
	HelloAckFrame,
	HelloFrame,
	PingFrame,
	PongFrame,
	RequestFrame,
	ResultFrame,
	StreamFrame,
} from "../../../../shared/executor-protocol";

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
	FEATURE_FS_READ_ENCODING_V1,
	FEATURE_FS_READ_LINES_V1,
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

// ── Connection frames ────────────────────────────────────────────────────────
// Defined in shared/executor-protocol/connection.ts; re-exported under their
// established names.

export type {
	AuthChallengeFrame as DeviceAuthChallengeFrame,
	AuthInitFrame as DeviceAuthInitFrame,
	AuthProofFrame as DeviceAuthProofFrame,
	CancelFrame as RpcCancelFrame,
	HelloAckFrame as DeviceHelloAckFrame,
	HelloFrame as DeviceHelloFrame,
	PingFrame as DevicePingFrame,
	PongFrame as DevicePongFrame,
	ResultFrame as RpcResultFrame,
	StreamFrame as RpcStreamFrame,
} from "../../../../shared/executor-protocol";

/** Every method the executor answers, from shared/executor-protocol. */
export type RpcMethod = ExecutorMethod;

/** A request frame; the shared schema leaves `method` a string, narrowed here. */
export type RpcRequestFrame = Omit<RequestFrame, "method"> & { method: RpcMethod };

export type ServerToDeviceFrame =
	AuthChallengeFrame | HelloAckFrame | RpcRequestFrame | CancelFrame | PingFrame | PongFrame;

export type DeviceToServerFrame =
	AuthInitFrame | AuthProofFrame | HelloFrame | StreamFrame | ResultFrame | PingFrame | PongFrame;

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
	FsReadLinesParams,
	FsReadLinesResult,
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

const chunkFrameEncoder = new TextEncoder();
const chunkFrameDecoder = new TextDecoder();

/**
 * Allocate a chunk frame with an uninitialized payload region of `payloadLength`
 * bytes, returned alongside that region as a slice of the frame itself.
 *
 * The upload loop reads a chunk straight into `payload`, so the bytes are copied
 * once by the disk read instead of once into the frame. The layout is identical
 * to what {@link encodeChunkFrame} produces.
 */
export function createChunkFrame(
	header: ChunkFrameHeader,
	payloadLength: number,
): { frame: Uint8Array; payload: Uint8Array } {
	const headerBytes = chunkFrameEncoder.encode(JSON.stringify(header));
	if (headerBytes.length > 0xffff) throw new Error("chunk frame header too large");
	const frame = new Uint8Array(4 + headerBytes.length + payloadLength);
	const view = new DataView(frame.buffer);
	frame[0] = TRANSFER_FRAME_MAGIC;
	frame[1] = TRANSFER_FRAME_TYPE_CHUNK;
	view.setUint16(2, headerBytes.length, true);
	frame.set(headerBytes, 4);
	return { frame, payload: frame.subarray(4 + headerBytes.length) };
}

/** Encode a binary chunk frame. Returns a Uint8Array ready for ws.send. */
export function encodeChunkFrame(header: ChunkFrameHeader, payload: Uint8Array): Uint8Array {
	const { frame, payload: target } = createChunkFrame(header, payload.length);
	target.set(payload);
	return frame;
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
		header = JSON.parse(chunkFrameDecoder.decode(headerBytes));
	} catch {
		return null;
	}
	const payload = bytes.subarray(4 + headerLen);
	return { header, payload };
}
