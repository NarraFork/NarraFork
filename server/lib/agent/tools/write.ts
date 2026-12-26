import { z } from "zod/v4";
import {
	fileChangeDiagnosticMetadata,
	fileChangeDiagnosticSuffix,
} from "../../../services/file-change-diagnostics";
import {
	boundedFileHistory,
	executeLocalFileChange,
	FileNoDispatchEvidenceError,
	fileWriteOutcomeMetadata,
	withFileToolNoDispatch,
} from "../../../services/file-change-runtime";
import { ensureFileSnapshot } from "../../../services/file-snapshot-service";
import { withFileWrite } from "../../../services/file-write-queue";
import { broadcastSpecChanged } from "../../../services/spec-broadcast";
import { specVfsService } from "../../../services/spec-vfs-service";
import { toolSpecPathError } from "../../spec-uri";
import { rethrowConfirmedToolDiskError } from "../disk-safety";
import { readCompleteFileBytes } from "../execution/backend";
import { withDeviceParam } from "../execution/device-schema";
import { resolveBackendPath, toolBaseCwd } from "../execution/path-resolve";
import { getToolBackend } from "../execution/tool-backend";
import type { ToolDefinition, ToolResult } from "../types";
import { consumeBehaviorFenceEditGrant, isBehaviorFencePath } from "./behavior-fence-grant";
import {
	applyLineEnding,
	decodeFileBytes,
	detectLineEnding,
	encodeFileBytes,
	looksBinary,
	normalizeLineEndings,
} from "./encoding";
import { lineStatsMetadata } from "./file-diff-stats";
import { requestFileLineStats } from "./file-diff-stats-worker";
import { consumeTaskReflectionGrant } from "./task-reflection";
import { trackFileChange, withOverlapHint } from "./track-file-change";

/**
 * A spec file's current content, or null when it does not exist yet.
 *
 * Best-effort by design: `readSpecFile` throws for a path with no revision and no
 * builtin default, and that is the ordinary "creating it now" case rather than an
 * error. Any other failure also resolves to null — a missing line count costs the
 * header one figure, whereas letting this throw would fail a write that would
 * otherwise have succeeded.
 */
async function readSpecContentForStats(narratorId: string, uri: string): Promise<string | null> {
	try {
		const current = await specVfsService.readSpecFile(narratorId, uri);
		return current.content;
	} catch {
		return null;
	}
}

export const writeTool: ToolDefinition = {
	name: "Write",
	executionRouting: {
		kind: "single",
		resolve(input) {
			const path = typeof input.file_path === "string" ? input.file_path : undefined;
			return {
				key: "primary",
				operation: "write",
				...(typeof input.device === "string" ? { deviceId: input.device } : {}),
				...(path ? { path } : {}),
				...(path?.startsWith("spec://") ? { hostOnly: true, pathFlavor: "spec" as const } : {}),
			};
		},
	},
	description: `Create a file or replace all of its contents. Paths may be absolute or spec:// URIs.

- Read an existing file before replacing it. To change part of a file use Edit.
- In spec://tasks.json, set protected: true only when the user demanded that the task be guaranteed.
- Do not create documentation files (*.md, README) or add emojis unless the user asks.`,
	rawJsonSchema: withDeviceParam({
		type: "object",
		properties: {
			file_path: {
				description: "File to write",
				type: "string",
			},
			content: {
				description: "The content to write to the file",
				type: "string",
			},
		},
		required: ["file_path", "content"],
		additionalProperties: false,
	}),
	parameters: z.object({
		file_path: z.string(),
		content: z.string(),
	}),
	execute: withFileToolNoDispatch("Write", async (args, ctx, flow): Promise<ToolResult> => {
		const specError = toolSpecPathError("Write", args);
		if (specError) return { output: specError, isError: true };
		const { file_path, content } = args as { file_path: string; content: string };
		if (specVfsService.isSpecUri(file_path)) {
			try {
				const taskReflectionGranted = consumeTaskReflectionGrant(
					ctx.narratorId,
					ctx.currentToolUseId,
				);
				const allowFenceMutation = isBehaviorFencePath(file_path)
					? consumeBehaviorFenceEditGrant(ctx.narratorId)
					: false;
				// Baseline for the `+N -N` figure, read BEFORE the write replaces it. A
				// spec file that does not exist yet reads as null (every line is then an
				// addition); the read is best-effort because failing to produce a line
				// count must never fail the write itself.
				const previousContent = await readSpecContentForStats(ctx.narratorId, file_path);
				flow.writing();
				const file = await specVfsService.writeSpecFile(ctx.narratorId, file_path, content, {
					sourceToolUseId: ctx.currentToolUseId ?? null,
					allowProtectedTaskMutation: taskReflectionGranted,
					allowFenceMutation,
				});
				broadcastSpecChanged(ctx.narratorId, file, "tool");
				const diffStats = await requestFileLineStats(previousContent, content, ctx.signal);
				let tasks: unknown;
				if (file_path === "spec://tasks.json") {
					try {
						const parsed = JSON.parse(content);
						if (parsed && Array.isArray(parsed.tasks)) {
							tasks = parsed.tasks;
						}
					} catch {
						// ignore parse error — the card falls back to the file content view
					}
				}
				const specMetadata = {
					...(tasks !== undefined && { tasks }),
					...lineStatsMetadata(diffStats),
				};
				return {
					output: `Wrote ${content.length} bytes to ${file.uri}`,
					title: file.uri,
					...(Object.keys(specMetadata).length > 0 && { metadata: specMetadata }),
				};
			} catch (err) {
				if (err instanceof FileNoDispatchEvidenceError) throw err;
				rethrowConfirmedToolDiskError(err, ctx, true);
				return {
					output: `Error writing ${file_path}: ${err instanceof Error ? err.message : String(err)}`,
					isError: true,
				};
			}
		}
		const backend = getToolBackend(ctx, (args as { device?: string }).device);
		const baseCwd = toolBaseCwd(backend, ctx.cwd);
		const resolvedPath =
			ctx.executionTarget?.lexicalPath ?? resolveBackendPath(backend, baseCwd, file_path);
		const canonicalPath = ctx.executionTarget?.canonicalPath;
		const ioPath = canonicalPath ?? resolvedPath;
		let remoteDispatched = false;
		try {
			flow.writing();
			const recorded = await executeLocalFileChange({
				ctx,
				backend,
				toolName: "Write",
				filePath: file_path,
				input: { content },
				async construct(before) {
					const decoded =
						before.bytes === null ? { text: "", encoding: "utf-8" } : decodeFileBytes(before.bytes);
					const normalized = normalizeLineEndings(content);
					const ending = detectLineEnding(before.bytes === null ? content : decoded.text);
					const diffStats =
						before.bytes !== null && looksBinary(before.bytes)
							? null
							: await requestFileLineStats(
									before.bytes === null ? null : decoded.text,
									normalized,
									ctx.signal,
								);
					return {
						nextBytes: encodeFileBytes(applyLineEnding(normalized, ending), decoded.encoding),
						lineStats: diffStats,
						result: {
							output: `Wrote ${content.length} bytes to ${file_path}`,
							title: file_path,
							...(diffStats ? { metadata: lineStatsMetadata(diffStats) } : {}),
						},
					};
				},
			});
			if (recorded) {
				const { linesAdded, linesRemoved } = recorded.metadata ?? {};
				const hint = await trackFileChange(
					ctx,
					ioPath,
					"write",
					backend,
					typeof linesAdded === "number" && typeof linesRemoved === "number"
						? { added: linesAdded, removed: linesRemoved }
						: null,
					{ evidenceRecorded: Boolean(recorded.metadata?.fileChangeEvidence), hint: true },
				);
				return withOverlapHint(recorded, hint);
			}
			flow.declined();
			const queuePath = canonicalPath ?? (await backend.resolvePathIdentity(ioPath)).canonicalPath;
			return await withFileWrite(
				{
					deviceId: backend.deviceId,
					pathFlavor: backend.pathFlavor as "posix" | "windows",
					canonicalPath: queuePath,
				},
				async () => {
					// Read once: remote history and encoding preservation share the same
					// complete content, avoiding TOCTOU drift.
					// The frozen target already stat'd this path when the executor returned it.
					const stat =
						ctx.executionStat !== undefined ? ctx.executionStat : await backend.statFile(ioPath);
					if (stat && !stat.isFile)
						throw new Error(`Write target is not a regular file: ${resolvedPath}`);
					let existingContent: string | null = null;
					let existingEncoding = "utf-8";
					let existingIsBinary = false;
					if (stat) {
						const { bytes } = await readCompleteFileBytes(backend, ioPath, {
							expectedResolvedPath: queuePath,
						});
						const decoded = decodeFileBytes(bytes);
						existingContent = decoded.text;
						existingEncoding = decoded.encoding;
						existingIsBinary = looksBinary(bytes);
					}
					const snapshot =
						backend.kind === "local"
							? "disabled"
							: await boundedFileHistory(() =>
									ensureFileSnapshot(
										ctx.narratorId,
										backend.deviceId,
										ioPath,
										async () => ({
											content: existingContent,
											encoding: existingEncoding,
											isBinary: existingIsBinary,
										}),
										"best-effort",
									),
								).catch(() => "failed" as const);

					flow.writing();
					// A rewrite keeps the file's own line endings, the same way it keeps its
					// encoding: a model writes LF, so overwriting a CRLF file with the raw
					// string converted the whole file and made `git diff` show every line as
					// changed. A file that did not exist keeps whatever the model wrote.
					const lineEnding = detectLineEnding(existingContent ?? content);
					const normalizedContent = normalizeLineEndings(content);
					ctx.signal.throwIfAborted();
					await ctx.recheckAuthorization?.();
					ctx.assertFinalExecutionPermission?.();
					remoteDispatched = true;
					await backend.writeFileBytes(
						resolvedPath,
						encodeFileBytes(applyLineEnding(normalizedContent, lineEnding), existingEncoding),
						{ expectedResolvedPath: queuePath, signal: ctx.signal },
					);
					// `existingContent` is null exactly when the file did not exist, which is
					// the distinction the client cannot make: a Write's input carries only the
					// NEW content, so nothing downstream can tell a fresh file from a rewrite.
					// A binary baseline is skipped — a line count over binary bytes is noise.
					//
					// Computed BEFORE the attribution call so ONE value feeds both the result
					// metadata (the card header) and the persisted attribution row (the
					// parent-facing aggregate). Two separate computations could disagree, and a
					// header contradicting the summary is unresolvable for the reader.
					// The worker normalizes both sides, so CRLF → LF isn't a rewrite.
					const diffStats = existingIsBinary
						? null
						: await requestFileLineStats(existingContent, normalizedContent, ctx.signal);
					return {
						output: `Wrote ${content.length} bytes to ${file_path}`,
						title: file_path,
						metadata: {
							...lineStatsMetadata(diffStats),
							diskOutcome: "applied",
							historyStatus:
								snapshot === "disabled"
									? "disabled"
									: snapshot === "failed"
										? "unavailable"
										: "complete",
							fileChangeEvidence: { version: 1, grade: "legacy_unverified" },
						},
					};
				},
				{ signal: ctx.signal },
			).then(async (result) => {
				const { linesAdded, linesRemoved } = result.metadata ?? {};
				const hint = await trackFileChange(
					ctx,
					ioPath,
					"write",
					backend,
					typeof linesAdded === "number" && typeof linesRemoved === "number"
						? { added: linesAdded, removed: linesRemoved }
						: null,
					{ evidenceRecorded: false, hint: true },
				);
				return withOverlapHint(result, hint);
			});
		} catch (err) {
			if (err instanceof FileNoDispatchEvidenceError) throw err;
			rethrowConfirmedToolDiskError(err, ctx, true);
			return {
				output: `Error writing ${file_path}: ${err instanceof Error ? err.message : String(err)}${fileChangeDiagnosticSuffix(err)}`,
				isError: true,
				metadata: {
					diskOutcome: remoteDispatched ? "unknown" : "not_applied",
					historyStatus: backend.kind === "local" ? "disabled" : "unavailable",
					...fileChangeDiagnosticMetadata(err),
					...fileWriteOutcomeMetadata(err),
				},
			};
		}
	}),
};
