/**
 * File primitives (`fs.*`), defined once for NarraFork and the executor.
 *
 * Paths are checked by the executor's PathGuard; "canonical" paths below are the
 * ones it approved. Feature names are negotiated per executor (hello
 * `capabilities.features`), never by protocol version.
 */
import { z } from "zod";
import { protocolType } from "./registry";

/** fs.stat returns the canonical path approved by PathGuard (`resolvedPath`). */
export const FEATURE_FS_STAT_RESOLVED_PATH_V1 = "fs.stat.resolved-path.v1";
/**
 * fs.read accepts `expectedResolvedPath` and verifies that the opened file still
 * has that canonical identity before reading; it fails closed on mismatch.
 */
export const FEATURE_FS_READ_ATOMIC_RESOLVED_PATH_V1 = "fs.read.atomic-resolved-path.v1";
/** fs.write verifies `expectedResolvedPath` immediately before writing. */
export const FEATURE_FS_WRITE_ATOMIC_RESOLVED_PATH_V1 = "fs.write.atomic-resolved-path.v1";
/**
 * fs.read checks cancellation and deadlines between bounded chunks and revalidates
 * canonical identity and file size before returning.
 */
export const FEATURE_FS_READ_BOUNDED_V1 = "fs.read.bounded.v1";
/** Bounded positional reads (`offset`); older executors must never silently return the prefix. */
export const FEATURE_FS_READ_OFFSET_V1 = "fs.read.offset.v1";
/**
 * fs.readLines: a line range as raw bytes, found by streaming the file. Without it a
 * line range needs fs.read of everything before it.
 */
export const FEATURE_FS_READ_LINES_V1 = "fs.read.lines.v1";
/**
 * fs.read and fs.readLines accept `detectEncoding` and answer with the file's encoding.
 * The executor and `detectEncoding` in encoding-core.ts give the same answer.
 */
export const FEATURE_FS_READ_ENCODING_V1 = "fs.read.encoding.v1";
/**
 * fs.writeConditional: an executor-serialized content check and replacement. It does
 * not exclude writers outside the executor.
 */
export const FEATURE_FS_CONDITIONAL_WRITE_V1 = "fs.write.conditional.v1";
/** Non-recursive exclusive mkdir and exclusive initial file creation, with canonical checks. */
export const FEATURE_FS_MKDIR_EXCLUSIVE_V1 = "fs.mkdir.exclusive.v1";
/**
 * Exclusive mkdir and write bind canonical parent directory handles instead of
 * re-traversing a checked pathname, closing parent-link replacement races. Only
 * declared where the platform supports it.
 */
export const FEATURE_FS_CREATE_BOUND_PARENT_V1 = "fs.create.bound-parent.v1";

export const FS_FEATURES = {
	FeatureFsStatResolvedPathV1: FEATURE_FS_STAT_RESOLVED_PATH_V1,
	FeatureFsReadAtomicResolvedPathV1: FEATURE_FS_READ_ATOMIC_RESOLVED_PATH_V1,
	FeatureFsWriteAtomicResolvedPathV1: FEATURE_FS_WRITE_ATOMIC_RESOLVED_PATH_V1,
	FeatureFsReadBoundedV1: FEATURE_FS_READ_BOUNDED_V1,
	FeatureFsReadOffsetV1: FEATURE_FS_READ_OFFSET_V1,
	FeatureFsReadLinesV1: FEATURE_FS_READ_LINES_V1,
	FeatureFsReadEncodingV1: FEATURE_FS_READ_ENCODING_V1,
	FeatureFsConditionalWriteV1: FEATURE_FS_CONDITIONAL_WRITE_V1,
	FeatureFsMkdirExclusiveV1: FEATURE_FS_MKDIR_EXCLUSIVE_V1,
	FeatureFsCreateBoundParentV1: FEATURE_FS_CREATE_BOUND_PARENT_V1,
} as const;

const path = z.string().describe("Path on the executor's machine.");
const timeoutMs = z.number().int().describe("Milliseconds before the executor gives up.");
const expectedResolvedPath = z
	.string()
	.describe("Canonical path from an earlier fs.stat, approved by policy.");

export const FsPathParams = protocolType(
	"FsPathParams",
	z.object({ path }).describe("Parameters of fs.exists, fs.remove, fs.mkdirp and fs.list."),
);

export const FsStatParams = protocolType(
	"FsStatParams",
	z.object({
		path,
		editorIdentity: z
			.boolean()
			.optional()
			.describe("Also return the editor root identity (editor.raw-read.v1)."),
		editorRoot: z
			.string()
			.optional()
			.describe(
				"With editorIdentity: the root to identify; defaults to path, or its directory when path is not one.",
			),
	}),
);

export const FsStatResult = protocolType(
	"FsStatResult",
	z.object({
		exists: z.boolean(),
		isDirectory: z.boolean(),
		isFile: z.boolean(),
		size: z.number().int(),
		resolvedPath: z
			.string()
			.optional()
			.describe(
				"Canonical path approved by PathGuard. Omitted by executors without fs.stat.resolved-path.v1.",
			),
		mode: z
			.number()
			.int()
			.nullable()
			.optional()
			.describe("editorIdentity only: permission bits of a regular file, null otherwise."),
		canonicalRoot: z.string().optional().describe("editorIdentity only (editor.raw-read.v1)."),
		rootIdentity: z.string().optional().describe("editorIdentity only (editor.raw-read.v1)."),
		runtimeEpoch: z.string().optional().describe("editorIdentity only (editor.raw-read.v1)."),
	}),
);

export const FsExistsResult = protocolType("FsExistsResult", z.object({ exists: z.boolean() }));

export const FsReadParams = protocolType(
	"FsReadParams",
	z.object({
		path,
		maxBytes: z
			.number()
			.int()
			.optional()
			.describe("Upper bound on returned bytes; absent or out of range means the RPC limit."),
		timeoutMs: timeoutMs.optional().describe("1 to 120000; absent means 120000."),
		offset: z
			.number()
			.int()
			.nonnegative()
			.optional()
			.describe("First byte to read (fs.read.offset.v1); absent means 0."),
		detectEncoding: z
			.boolean()
			.optional()
			.describe("Also judge the encoding of the returned bytes (fs.read.encoding.v1)."),
		expectedResolvedPath: expectedResolvedPath
			.optional()
			.describe(
				"Canonical identity from an earlier fs.stat; the opened file must still have it (fs.read.atomic-resolved-path.v1).",
			),
	}),
);

export const FsReadResult = protocolType(
	"FsReadResult",
	z.object({
		dataB64: z.string().describe("Base64-encoded file bytes, possibly truncated."),
		truncated: z.boolean(),
		totalSize: z.number().int(),
		encoding: z
			.string()
			.optional()
			.describe('With detectEncoding: lower-case name, "utf-8" when nothing else is likely.'),
		resolvedPath: z
			.string()
			.optional()
			.describe("Canonical identity verified for the opened file."),
	}),
);

export const FsReadLinesParams = protocolType(
	"FsReadLinesParams",
	z.object({
		path,
		startLine: z
			.number()
			.int()
			.optional()
			.describe("First line to return, from 1; absent means 1."),
		maxLines: z
			.number()
			.int()
			.optional()
			.describe("Lines to return, at least 1; absent means to the end of the file."),
		maxBytes: z
			.number()
			.int()
			.optional()
			.describe("Upper bound on returned bytes; absent or out of range means the RPC limit."),
		maxLineBytes: z
			.number()
			.int()
			.optional()
			.describe("Bytes to keep of each line, at least 1024; absent means whole lines."),
		detectEncoding: z
			.boolean()
			.optional()
			.describe(
				"Also judge the encoding from the first 5 MB of the file, and convert UTF-16 and UTF-32 to UTF-8, because their newlines are not single bytes (fs.read.encoding.v1).",
			),
		timeoutMs: timeoutMs.optional().describe("1 to 120000; absent means 120000."),
		expectedResolvedPath: expectedResolvedPath
			.optional()
			.describe(
				"Canonical identity from an earlier fs.stat; the opened file must still have it (fs.read.atomic-resolved-path.v1).",
			),
	}),
);

export const FsCutLine = protocolType(
	"FsCutLine",
	z.object({
		line: z.number().int().describe("Line number, from 1."),
		bytes: z.number().int().describe("The whole line's length in bytes."),
	}),
);

export const FsReadLinesResult = protocolType(
	"FsReadLinesResult",
	z.object({
		dataB64: z
			.string()
			.describe(
				"The lines' bytes, undecoded and joined by \\n, without the newline after the last one. Lines are what splitting the file on \\n gives: a final newline is followed by one empty line.",
			),
		lineCount: z
			.number()
			.int()
			.describe("Lines in dataB64; 0 when the file ends before startLine."),
		totalLines: z
			.number()
			.int()
			.optional()
			.describe("Lines in the file; absent when the scan stopped early because more follow."),
		truncated: z
			.boolean()
			.describe("maxBytes ended the range before its last line; that line may be incomplete."),
		cutLines: z
			.array(FsCutLine)
			.optional()
			.describe("Returned lines that maxLineBytes shortened, in order; absent when none were."),
		encoding: z
			.string()
			.optional()
			.describe("With detectEncoding: what dataB64 is encoded in, as a lower-case name."),
		totalSize: z.number().int().describe("The file's full size in bytes."),
		resolvedPath: z
			.string()
			.optional()
			.describe("Canonical identity verified for the opened file."),
	}),
);

export const FsWriteParams = protocolType(
	"FsWriteParams",
	z.object({
		path,
		dataB64: z.string().describe("Base64-encoded content."),
		expectedResolvedPath: expectedResolvedPath.optional(),
		exclusive: z
			.boolean()
			.optional()
			.describe(
				"Create only, never replace; no implicit mkdirp (fs.mkdir.exclusive.v1 and fs.create.bound-parent.v1).",
			),
		timeoutMs: timeoutMs.optional(),
	}),
);

export const FsConditionalWriteParams = protocolType(
	"FsConditionalWriteParams",
	z.object({
		path,
		dataB64: z.string().describe("Base64-encoded new content."),
		expectedDataB64: z
			.string()
			.nullable()
			.describe(
				"null requires the file to be absent; a string requires byte equality, including the empty file.",
			),
		expectedResolvedPath,
		timeoutMs: timeoutMs.optional().describe("Absent means 30000."),
	}),
);

export const FsConditionalWriteResult = protocolType(
	"FsConditionalWriteResult",
	z.object({ applied: z.boolean(), conflict: z.boolean().optional() }),
);

export const FsMkdirExclusiveParams = protocolType(
	"FsMkdirExclusiveParams",
	z.object({ path, expectedResolvedPath, timeoutMs: timeoutMs.optional() }),
);

export const FsMkdirExclusiveResult = protocolType(
	"FsMkdirExclusiveResult",
	z.object({ created: z.boolean().describe("False when the directory already existed.") }),
);

export const FsListEntry = protocolType(
	"FsListEntry",
	z.object({
		name: z.string(),
		isDirectory: z.boolean(),
		isSymlink: z
			.boolean()
			.optional()
			.describe("A symbolic link; isDirectory describes its target."),
	}),
);

export const FsListResult = protocolType(
	"FsListResult",
	z.object({ entries: z.array(FsListEntry) }),
);

export const FS_METHODS = {
	"fs.stat": { goName: "MethodFsStat", params: FsStatParams, result: FsStatResult },
	"fs.exists": { goName: "MethodFsExists", params: FsPathParams, result: FsExistsResult },
	"fs.read": { goName: "MethodFsRead", params: FsReadParams, result: FsReadResult },
	"fs.readLines": {
		goName: "MethodFsReadLines",
		params: FsReadLinesParams,
		result: FsReadLinesResult,
	},
	"fs.write": { goName: "MethodFsWrite", params: FsWriteParams },
	"fs.writeConditional": {
		goName: "MethodFsWriteConditional",
		params: FsConditionalWriteParams,
		result: FsConditionalWriteResult,
	},
	"fs.remove": { goName: "MethodFsRemove", params: FsPathParams },
	"fs.mkdirp": { goName: "MethodFsMkdirp", params: FsPathParams },
	"fs.mkdirExclusive": {
		goName: "MethodFsMkdirExclusive",
		params: FsMkdirExclusiveParams,
		result: FsMkdirExclusiveResult,
	},
	"fs.list": { goName: "MethodFsList", params: FsPathParams, result: FsListResult },
} as const;

export const FS_TYPES = [
	FsPathParams,
	FsStatParams,
	FsStatResult,
	FsExistsResult,
	FsReadParams,
	FsReadResult,
	FsReadLinesParams,
	FsCutLine,
	FsReadLinesResult,
	FsWriteParams,
	FsConditionalWriteParams,
	FsConditionalWriteResult,
	FsMkdirExclusiveParams,
	FsMkdirExclusiveResult,
	FsListEntry,
	FsListResult,
] as const;

export type FsPathParams = z.infer<typeof FsPathParams>;
export type FsStatParams = z.infer<typeof FsStatParams>;
export type FsStatResult = z.infer<typeof FsStatResult>;
export type FsExistsResult = z.infer<typeof FsExistsResult>;
export type FsReadParams = z.infer<typeof FsReadParams>;
export type FsReadResult = z.infer<typeof FsReadResult>;
export type FsReadLinesParams = z.infer<typeof FsReadLinesParams>;
export type FsReadLinesResult = z.infer<typeof FsReadLinesResult>;
export type FsWriteParams = z.infer<typeof FsWriteParams>;
export type FsConditionalWriteParams = z.infer<typeof FsConditionalWriteParams>;
export type FsConditionalWriteResult = z.infer<typeof FsConditionalWriteResult>;
export type FsMkdirExclusiveParams = z.infer<typeof FsMkdirExclusiveParams>;
export type FsMkdirExclusiveResult = z.infer<typeof FsMkdirExclusiveResult>;
export type FsListEntry = z.infer<typeof FsListEntry>;
export type FsListResult = z.infer<typeof FsListResult>;
