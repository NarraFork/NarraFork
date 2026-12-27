/**
 * Resumable file transfers (`transfer.*`), defined once for NarraFork and the
 * executor.
 *
 * The control plane is these JSON RPCs. File bytes travel as binary WebSocket
 * chunk frames (`encodeChunkFrame` in server/lib/agent/execution/rpc-types.ts,
 * `internal/wire` in the executor), so they cross the wire without base64.
 * `direction` is the way the bytes flow, independent of who started the transfer:
 * "download" is executor → NarraFork, "upload" is NarraFork → executor.
 */
import { z } from "zod";
import { protocolType } from "./registry";

/**
 * transfer.begin accepts `contentIdentity` for uploads and resumes a partial upload
 * only when the source's SHA-256 still matches. Without it NarraFork removes the
 * partial files before starting over.
 */
export const FEATURE_TRANSFER_UPLOAD_CONTENT_IDENTITY_V1 = "transfer.upload-content-identity.v1";

export const TRANSFER_FEATURES = {
	FeatureTransferUploadContentIdentityV1: FEATURE_TRANSFER_UPLOAD_CONTENT_IDENTITY_V1,
} as const;

const transferId = z.string().describe("Caller-chosen id; routes chunk frames and acks.");
const chunkIndex = z.number().int().meta({ goType: "int" });
/** Milliseconds since the epoch; a NarraFork-side stat may carry a fraction. */
const mtimeMs = z.number();

export const TransferContentIdentity = protocolType(
	"TransferContentIdentity",
	z.object({ algorithm: z.literal("sha256"), digest: z.string().describe("Hex SHA-256.") }),
);

export const TransferBeginParams = protocolType(
	"TransferBeginParams",
	z.object({
		transferId,
		direction: z.enum(["download", "upload"]),
		remotePath: z
			.string()
			.describe(
				"Absolute path on the executor's machine: the source of a download, the target of an upload.",
			),
		fileSize: z.number().int().describe("Size of the source file in bytes."),
		chunkSize: z.number().int().describe("Chunk size both sides use."),
		totalChunks: z.number().int().meta({ goType: "int" }).describe("ceil(fileSize / chunkSize)."),
		mtimeMs: mtimeMs.describe("Source mtime; part of the resume fingerprint."),
		verify: z.enum(["crc32c", "sha256", "none"]).describe("Whole-file check at completion."),
		contentIdentity: TransferContentIdentity.optional().describe(
			"upload: the source's identity, so a resume never mixes contents (transfer.upload-content-identity.v1).",
		),
		completedChunks: z
			.array(chunkIndex)
			.optional()
			.describe("download: chunks NarraFork already holds; the executor skips them."),
	}),
);

export const TransferBeginResult = protocolType(
	"TransferBeginResult",
	z.object({
		completedChunks: z
			.array(chunkIndex)
			.describe("Chunks the receiver already has (resume); the sender skips them."),
		restarted: z
			.boolean()
			.describe("The resume state no longer matched the source; the transfer starts fresh."),
	}),
);

export const TransferStatParams = protocolType(
	"TransferStatParams",
	z.object({
		path: z.string(),
		recursive: z.boolean().optional().describe("List a directory's files recursively."),
		maxEntries: z.number().int().optional().describe("Most entries listed; absent means 50000."),
	}),
);

export const TransferStatEntry = protocolType(
	"TransferStatEntry",
	z.object({
		relPath: z.string().describe("Path relative to the queried directory."),
		size: z.number().int(),
		mtimeMs,
		isDirectory: z.boolean(),
	}),
);

export const TransferStatResult = protocolType(
	"TransferStatResult",
	z.object({
		exists: z.boolean(),
		isDirectory: z.boolean(),
		size: z.number().int(),
		mtimeMs,
		entries: z
			.array(TransferStatEntry)
			.optional()
			.describe("Present when a directory was listed recursively."),
		truncated: z.boolean().optional().describe("The listing stopped at maxEntries."),
	}),
);

export const TransferAckParams = protocolType(
	"TransferAckParams",
	z.object({
		transferId,
		chunkIndices: z
			.array(chunkIndex)
			.describe(
				"Chunks the receiver has durably written; also the download sender's flow-control window.",
			),
		crc32c: z
			.array(z.number().int())
			.optional()
			.describe("Legacy: accepted but ignored. Acks drive flow control only."),
	}),
);

export const TransferCompleteParams = protocolType(
	"TransferCompleteParams",
	z.object({
		transferId,
		sha256: z.string().optional().describe("Whole-file SHA-256 in hex, for strong verification."),
	}),
);

export const TransferCompleteResult = protocolType(
	"TransferCompleteResult",
	z.object({
		ok: z.boolean(),
		fileSize: z.number().int().describe("Final size the receiver observed."),
		error: z.string().optional(),
	}),
);

export const TransferAbortParams = protocolType(
	"TransferAbortParams",
	z.object({
		transferId,
		preservePartial: z
			.boolean()
			.optional()
			.describe("Keep the partial upload and its resume state for a later retry."),
	}),
);

export const TRANSFER_METHODS = {
	"transfer.begin": {
		goName: "MethodTransferBegin",
		params: TransferBeginParams,
		result: TransferBeginResult,
	},
	"transfer.stat": {
		goName: "MethodTransferStat",
		params: TransferStatParams,
		result: TransferStatResult,
	},
	"transfer.ack": { goName: "MethodTransferAck", params: TransferAckParams },
	"transfer.complete": {
		goName: "MethodTransferComplete",
		params: TransferCompleteParams,
		result: TransferCompleteResult,
	},
	"transfer.abort": { goName: "MethodTransferAbort", params: TransferAbortParams },
} as const;

export const TRANSFER_TYPES = [
	TransferContentIdentity,
	TransferBeginParams,
	TransferBeginResult,
	TransferStatParams,
	TransferStatEntry,
	TransferStatResult,
	TransferAckParams,
	TransferCompleteParams,
	TransferCompleteResult,
	TransferAbortParams,
] as const;

export type TransferDirection = TransferBeginParams["direction"];
export type TransferVerify = TransferBeginParams["verify"];
export type TransferContentIdentity = z.infer<typeof TransferContentIdentity>;
export type TransferBeginParams = z.infer<typeof TransferBeginParams>;
export type TransferBeginResult = z.infer<typeof TransferBeginResult>;
export type TransferStatParams = z.infer<typeof TransferStatParams>;
export type TransferStatEntry = z.infer<typeof TransferStatEntry>;
export type TransferStatResult = z.infer<typeof TransferStatResult>;
export type TransferAckParams = z.infer<typeof TransferAckParams>;
export type TransferCompleteParams = z.infer<typeof TransferCompleteParams>;
export type TransferCompleteResult = z.infer<typeof TransferCompleteResult>;
export type TransferAbortParams = z.infer<typeof TransferAbortParams>;
