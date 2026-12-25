import { z } from "zod/v4";
import {
	fileChangeDiagnosticMetadata,
	fileChangeDiagnosticSuffix,
} from "../../../services/file-change-diagnostics";
import { LocalFileValidationError } from "../../../services/file-change-local-io";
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
import { countOccurrences, lineStatsMetadata } from "./file-diff-stats";
import { requestFileLineStats } from "./file-diff-stats-worker";
import { consumeTaskReflectionGrant } from "./task-reflection";
import { trackFileChange, withOverlapHint } from "./track-file-change";

// ── Replacer types & implementations ────────────────────────────
// Sourced from opencode's cascading replacer approach:
// https://github.com/sst/opencode  &  https://github.com/google-gemini/gemini-cli

export type Replacer = (content: string, find: string) => Generator<string, void, unknown>;

/** 1. Exact match — just yield the search string itself */
export const SimpleReplacer: Replacer = function* (_content, find) {
	yield find;
};

/** 2. Line-trimmed — compare lines after trimming, yield original text */
export const LineTrimmedReplacer: Replacer = function* (content, find) {
	const originalLines = content.split("\n");
	const searchLines = find.split("\n");
	if (searchLines.at(-1) === "") searchLines.pop();

	for (let i = 0; i <= originalLines.length - searchLines.length; i++) {
		let matches = true;
		for (let j = 0; j < searchLines.length; j++) {
			if (originalLines[i + j].trim() !== searchLines[j].trim()) {
				matches = false;
				break;
			}
		}
		if (matches) {
			let start = 0;
			for (let k = 0; k < i; k++) start += originalLines[k].length + 1;
			let end = start;
			for (let k = 0; k < searchLines.length; k++) {
				end += originalLines[i + k].length;
				if (k < searchLines.length - 1) end += 1;
			}
			yield content.substring(start, end);
		}
	}
};

// ── Levenshtein distance ────────────────────────────────────────

function levenshtein(a: string, b: string): number {
	if (a === "" || b === "") return Math.max(a.length, b.length);
	const matrix = Array.from({ length: a.length + 1 }, (_, i) =>
		Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
	);
	for (let i = 1; i <= a.length; i++) {
		for (let j = 1; j <= b.length; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			matrix[i][j] = Math.min(
				matrix[i - 1][j] + 1,
				matrix[i][j - 1] + 1,
				matrix[i - 1][j - 1] + cost,
			);
		}
	}
	return matrix[a.length][b.length];
}

const SINGLE_CANDIDATE_SIMILARITY_THRESHOLD = 0.0;
const MULTIPLE_CANDIDATES_SIMILARITY_THRESHOLD = 0.3;

/** 3. Block-anchor — match first/last lines, score middle via Levenshtein */
export const BlockAnchorReplacer: Replacer = function* (content, find) {
	const originalLines = content.split("\n");
	const searchLines = find.split("\n");
	if (searchLines.length < 3) return;
	if (searchLines.at(-1) === "") searchLines.pop();

	const firstTrimmed = searchLines[0].trim();
	const lastTrimmed = searchLines.at(-1)?.trim() ?? "";
	const searchBlockSize = searchLines.length;

	const candidates: { startLine: number; endLine: number }[] = [];
	for (let i = 0; i < originalLines.length; i++) {
		if (originalLines[i].trim() !== firstTrimmed) continue;
		for (let j = i + 2; j < originalLines.length; j++) {
			if (originalLines[j].trim() === lastTrimmed) {
				candidates.push({ startLine: i, endLine: j });
				break;
			}
		}
	}
	if (candidates.length === 0) return;

	function calcSimilarity(startLine: number, endLine: number): number {
		const actualBlockSize = endLine - startLine + 1;
		const linesToCheck = Math.min(searchBlockSize - 2, actualBlockSize - 2);
		if (linesToCheck <= 0) return 1.0;
		let similarity = 0;
		for (let j = 1; j < searchBlockSize - 1 && j < actualBlockSize - 1; j++) {
			const origLine = originalLines[startLine + j].trim();
			const searchLine = searchLines[j].trim();
			const maxLen = Math.max(origLine.length, searchLine.length);
			if (maxLen === 0) continue;
			const distance = levenshtein(origLine, searchLine);
			similarity += (1 - distance / maxLen) / linesToCheck;
		}
		return similarity;
	}

	function extractSubstring(startLine: number, endLine: number): string {
		let start = 0;
		for (let k = 0; k < startLine; k++) start += originalLines[k].length + 1;
		let end = start;
		for (let k = startLine; k <= endLine; k++) {
			end += originalLines[k].length;
			if (k < endLine) end += 1;
		}
		return content.substring(start, end);
	}

	if (candidates.length === 1) {
		const { startLine, endLine } = candidates[0];
		if (calcSimilarity(startLine, endLine) >= SINGLE_CANDIDATE_SIMILARITY_THRESHOLD) {
			yield extractSubstring(startLine, endLine);
		}
		return;
	}

	let bestMatch: (typeof candidates)[0] | null = null;
	let maxSim = -1;
	for (const c of candidates) {
		const sim = calcSimilarity(c.startLine, c.endLine);
		if (sim > maxSim) {
			maxSim = sim;
			bestMatch = c;
		}
	}
	if (maxSim >= MULTIPLE_CANDIDATES_SIMILARITY_THRESHOLD && bestMatch) {
		yield extractSubstring(bestMatch.startLine, bestMatch.endLine);
	}
};

/** 4. Whitespace-normalized — collapse whitespace before comparing */
export const WhitespaceNormalizedReplacer: Replacer = function* (content, find) {
	const normalize = (t: string) => t.replace(/\s+/g, " ").trim();
	const normalizedFind = normalize(find);
	const lines = content.split("\n");

	// Single-line matches
	for (const line of lines) {
		if (normalize(line) === normalizedFind) {
			yield line;
		} else {
			const normalizedLine = normalize(line);
			if (normalizedLine.includes(normalizedFind)) {
				const words = find
					.trim()
					.split(/\s+/)
					.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
				if (words.length > 0) {
					try {
						const match = line.match(new RegExp(words.join("\\s+")));
						if (match) yield match[0];
					} catch {
						/* invalid regex, skip */
					}
				}
			}
		}
	}

	// Multi-line matches
	const findLines = find.split("\n");
	if (findLines.length > 1) {
		for (let i = 0; i <= lines.length - findLines.length; i++) {
			const block = lines.slice(i, i + findLines.length);
			if (normalize(block.join("\n")) === normalizedFind) {
				yield block.join("\n");
			}
		}
	}
};

/** 5. Indentation-flexible — strip common indent before comparing */
export const IndentationFlexibleReplacer: Replacer = function* (content, find) {
	const removeIndentation = (text: string) => {
		const lines = text.split("\n");
		const nonEmpty = lines.filter((l) => l.trim().length > 0);
		if (nonEmpty.length === 0) return text;
		const minIndent = Math.min(
			...nonEmpty.map((l) => {
				const m = l.match(/^(\s*)/);
				return m ? m[1].length : 0;
			}),
		);
		return lines.map((l) => (l.trim().length === 0 ? l : l.slice(minIndent))).join("\n");
	};

	const normalizedFind = removeIndentation(find);
	const contentLines = content.split("\n");
	const findLines = find.split("\n");

	for (let i = 0; i <= contentLines.length - findLines.length; i++) {
		const block = contentLines.slice(i, i + findLines.length).join("\n");
		if (removeIndentation(block) === normalizedFind) {
			yield block;
		}
	}
};

/** 6. Escape-normalized — handle common escape sequences */
export const EscapeNormalizedReplacer: Replacer = function* (content, find) {
	const unescapeStr = (str: string): string =>
		str.replace(
			/\\(n|t|r|'|"|`|\\|\n|\$)/g,
			(match, ch: string) =>
				({
					n: "\n",
					t: "\t",
					r: "\r",
					"'": "'",
					'"': '"',
					"`": "`",
					"\\": "\\",
					"\n": "\n",
					$: "$",
				})[ch] ?? match,
		);

	const unescapedFind = unescapeStr(find);
	if (content.includes(unescapedFind)) yield unescapedFind;

	const lines = content.split("\n");
	const findLines = unescapedFind.split("\n");
	for (let i = 0; i <= lines.length - findLines.length; i++) {
		const block = lines.slice(i, i + findLines.length).join("\n");
		if (unescapeStr(block) === unescapedFind) yield block;
	}
};

/** 7. Trimmed-boundary — trim the entire find string */
export const TrimmedBoundaryReplacer: Replacer = function* (content, find) {
	const trimmed = find.trim();
	if (trimmed === find) return; // already trimmed, nothing new to try

	if (content.includes(trimmed)) yield trimmed;

	const lines = content.split("\n");
	const findLines = find.split("\n");
	for (let i = 0; i <= lines.length - findLines.length; i++) {
		const block = lines.slice(i, i + findLines.length).join("\n");
		if (block.trim() === trimmed) yield block;
	}
};

/** 8. Context-aware — anchor on first/last lines, require 50% middle match */
export const ContextAwareReplacer: Replacer = function* (content, find) {
	const findLines = find.split("\n");
	if (findLines.length < 3) return;
	if (findLines.at(-1) === "") findLines.pop();

	const contentLines = content.split("\n");
	const firstLine = findLines[0].trim();
	const lastLine = findLines.at(-1)?.trim() ?? "";

	for (let i = 0; i < contentLines.length; i++) {
		if (contentLines[i].trim() !== firstLine) continue;
		for (let j = i + 2; j < contentLines.length; j++) {
			if (contentLines[j].trim() === lastLine) {
				const blockLines = contentLines.slice(i, j + 1);
				if (blockLines.length === findLines.length) {
					let matching = 0;
					let total = 0;
					for (let k = 1; k < blockLines.length - 1; k++) {
						const bl = blockLines[k].trim();
						const fl = findLines[k].trim();
						if (bl.length > 0 || fl.length > 0) {
							total++;
							if (bl === fl) matching++;
						}
					}
					if (total === 0 || matching / total >= 0.5) {
						yield blockLines.join("\n");
						return; // first match only
					}
				}
				break;
			}
		}
	}
};

/** 9. Multi-occurrence — yield every exact match position */
export const MultiOccurrenceReplacer: Replacer = function* (content, find) {
	let idx = 0;
	while (true) {
		const pos = content.indexOf(find, idx);
		if (pos === -1) break;
		yield find;
		idx = pos + find.length;
	}
};

// ── Ordered replacer chain ──────────────────────────────────────

const REPLACERS: Replacer[] = [
	SimpleReplacer,
	LineTrimmedReplacer,
	BlockAnchorReplacer,
	WhitespaceNormalizedReplacer,
	IndentationFlexibleReplacer,
	EscapeNormalizedReplacer,
	TrimmedBoundaryReplacer,
	ContextAwareReplacer,
	MultiOccurrenceReplacer,
];

// ── Core replace function ───────────────────────────────────────

export interface ReplaceMatch {
	/** Matched text chosen by the replacer chain */
	search: string;
	/** 0-based character index where the first replacement would occur */
	index: number;
	/** 1-based line number where the first replacement would occur */
	startLine: number;
}

export interface ReplaceResult {
	content: string;
	/** 1-based line number where the first replacement occurred */
	startLine: number;
	/**
	 * The text that was ACTUALLY replaced.
	 *
	 * Not necessarily `oldString`: the replacer chain falls back to line-trimmed,
	 * whitespace-normalized and block-anchor matching, so the substring taken out of
	 * the file can differ from what the model typed. Line statistics must be
	 * computed against this — diffing the model's `old_string` against `new_string`
	 * would report indentation the file never had.
	 */
	matchedText: string;
	/** How many occurrences were substituted (always 1 unless `replaceAll`). */
	occurrences: number;
}

export function findReplaceMatch(
	content: string,
	oldString: string,
	replaceAll = false,
): ReplaceMatch {
	let notFound = true;

	for (const replacer of REPLACERS) {
		for (const search of replacer(content, oldString)) {
			const index = content.indexOf(search);
			if (index === -1) continue;
			notFound = false;
			const startLine = content.substring(0, index).split("\n").length;
			if (replaceAll) return { search, index, startLine };
			const lastIndex = content.lastIndexOf(search);
			if (index !== lastIndex) continue; // not unique via this replacer, try next
			return { search, index, startLine };
		}
	}

	if (notFound) {
		throw new Error(
			"old_string not found in the file. It must match exactly, including whitespace, indentation, and line endings.",
		);
	}
	throw new Error(
		"Found multiple matches for old_string. Provide more surrounding context to make the match unique, or use replace_all.",
	);
}

export function replace(
	content: string,
	oldString: string,
	newString: string,
	replaceAll = false,
): ReplaceResult {
	if (oldString === newString) {
		throw new Error("No changes to apply: old_string and new_string are identical.");
	}

	const match = findReplaceMatch(content, oldString, replaceAll);
	if (replaceAll) {
		return {
			content: content.replaceAll(match.search, newString),
			startLine: match.startLine,
			matchedText: match.search,
			// Counted BEFORE the substitution, against the text being modified: this is
			// the only point where the real number of affected sites is known, and a
			// 30-site rename reported as one occurrence understates it 30-fold.
			occurrences: countOccurrences(content, match.search),
		};
	}
	return {
		content:
			content.substring(0, match.index) +
			newString +
			content.substring(match.index + match.search.length),
		startLine: match.startLine,
		matchedText: match.search,
		occurrences: 1,
	};
}

// ── Tool definition ─────────────────────────────────────────────

export const editTool: ToolDefinition = {
	name: "Edit",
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
	description:
		"Performs exact string replacements in local files or the narrator's Dynamic Spec virtual files.\n\n" +
		'FOR A WHOLE DECLARATION OR A LINE RANGE, PREFER StructSed: `symbol: "Class.method"` ' +
		"rewrites that method without you quoting its entire body back, and an `address` like " +
		"`/marker/,$` edits a region by position. It also moves code between files without the " +
		"text passing through the conversation (StructView mode=stash, then StructSed " +
		"from_stash), which Edit cannot do. Edit stays right for a small, surgical replacement " +
		"where you already know the exact old text.\n\n" +
		"Usage:\n" +
		"- You must use your `Read` tool at least once in the conversation before editing. This tool will error if you attempt an edit without reading the file. \n" +
		"- Dynamic Spec support: file_path may be a spec:// URI such as spec://tasks.json or spec://index.md. Keep spec://tasks.json to only tasks[].text/status/protected. Every open task must be finite and executable.\n" +
		"- Set protected:true only when the user explicitly demanded that a task's completion be guaranteed. Otherwise leave it off: requirements change, and a task you protected yourself becomes a commitment you cannot retract.\n" +
		"- When editing text from Read tool output, ensure you preserve the exact indentation (tabs/spaces) as it appears AFTER the line number prefix. The line number prefix format is: spaces + line number + tab. Everything after that tab is the actual file content to match. Never include any part of the line number prefix in the old_string or new_string.\n" +
		"- ALWAYS prefer editing existing files in the codebase. NEVER write new files unless explicitly required.\n" +
		"- Only use emojis if the user explicitly requests it. Avoid adding emojis to files unless asked.\n" +
		"- The edit will FAIL if `old_string` is not unique in the file. Either provide a larger string with more surrounding context to make it unique or use `replace_all` to change every instance of `old_string`.\n" +
		"- Use `replace_all` for replacing and renaming strings across the file. This parameter is useful if you want to rename a variable for instance.",
	rawJsonSchema: withDeviceParam({
		type: "object",
		properties: {
			file_path: {
				description: "The absolute local path or spec:// Dynamic Spec URI to modify",
				type: "string",
			},
			old_string: {
				description: "The text to replace",
				type: "string",
			},
			new_string: {
				description: "The text to replace it with (must be different from old_string)",
				type: "string",
			},
			replace_all: {
				description: "Replace all occurrences of old_string (default false)",
				default: false,
				type: "boolean",
			},
		},
		required: ["file_path", "old_string", "new_string"],
		additionalProperties: false,
	}),
	parameters: z.object({
		file_path: z.string().describe("The absolute local path or spec:// Dynamic Spec URI to modify"),
		old_string: z.string().describe("The text to replace"),
		new_string: z
			.string()
			.describe("The text to replace it with (must be different from old_string)"),
		replace_all: z
			.boolean()
			.optional()
			.describe("Replace all occurrences of old_string (default false)"),
	}),
	execute: withFileToolNoDispatch("Edit", async (args, ctx, flow): Promise<ToolResult> => {
		const specError = toolSpecPathError("Edit", args);
		if (specError) return { output: specError, isError: true };
		const { file_path, old_string, new_string, replace_all } = args as {
			file_path: string;
			old_string: string;
			new_string: string;
			replace_all?: boolean;
		};

		if (specVfsService.isSpecUri(file_path)) {
			try {
				if (old_string === new_string) {
					return {
						output: "No changes to apply: old_string and new_string are identical.",
						isError: true,
					};
				}
				const current =
					old_string === "" ? null : await specVfsService.readSpecFile(ctx.narratorId, file_path);
				const rawContent = current?.content ?? "";
				const content = normalizeLineEndings(rawContent);
				const normalizedOld = normalizeLineEndings(old_string);
				const normalizedNew = normalizeLineEndings(new_string);
				const result: ReplaceResult =
					old_string === ""
						? { content: normalizedNew, startLine: 1, matchedText: "", occurrences: 1 }
						: replace(content, normalizedOld, normalizedNew, replace_all);
				const { assertAgentUsesTasksFile } = await import("@server/services/task-source/steps");
				await assertAgentUsesTasksFile(ctx.narratorId, file_path);
				const taskReflectionGranted = consumeTaskReflectionGrant(
					ctx.narratorId,
					ctx.currentToolUseId,
				);
				const allowFenceMutation = isBehaviorFencePath(file_path)
					? consumeBehaviorFenceEditGrant(ctx.narratorId)
					: false;
				flow.writing();
				const written = await specVfsService.writeSpecFile(
					ctx.narratorId,
					file_path,
					result.content,
					{
						sourceToolUseId: ctx.currentToolUseId ?? null,
						allowProtectedTaskMutation: taskReflectionGranted,
						allowFenceMutation,
					},
				);
				broadcastSpecChanged(ctx.narratorId, written, "tool");
				const oldLines = normalizedOld.split("\n").length;
				const newLines = normalizedNew.split("\n").length;
				// `+N -N` for the header. The overwrite mode (`old_string === ""`) rewrote
				// the whole file, so it is diffed against the previous content rather than
				// against an empty string — otherwise a one-line change to an existing spec
				// file would report every line as new.
				const diffStats =
					old_string === ""
						? await requestFileLineStats(
								current === null ? null : content,
								result.content,
								ctx.signal,
							)
						: await requestFileLineStats(
								result.matchedText,
								normalizedNew,
								ctx.signal,
								result.occurrences,
							);
				let tasks: unknown;
				if (file_path === "spec://tasks.json") {
					try {
						const parsed = JSON.parse(result.content);
						if (parsed && Array.isArray(parsed.tasks)) {
							tasks = parsed.tasks;
						}
					} catch {
						// ignore parse error
					}
				}
				return {
					output:
						old_string === "" ? `Created/overwritten ${written.uri}` : `Edited ${written.uri}`,
					title: written.uri,
					metadata: {
						startLine: result.startLine,
						endLine: result.startLine + oldLines - 1,
						newEndLine: result.startLine + newLines - 1,
						specPath: written.path,
						tasks,
						...lineStatsMetadata(diffStats),
					},
				};
			} catch (err) {
				if (err instanceof FileNoDispatchEvidenceError) throw err;
				rethrowConfirmedToolDiskError(err, ctx, true);
				return {
					output: `Error editing ${file_path}: ${err instanceof Error ? err.message : String(err)}`,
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
				toolName: "Edit",
				filePath: file_path,
				input: { old_string, new_string, replace_all: replace_all ?? false },
				async construct(before) {
					if (old_string === new_string)
						throw new LocalFileValidationError(
							"No changes to apply: old_string and new_string are identical.",
							"No changes to apply: old_string and new_string are identical.",
						);
					if (before.bytes === null && old_string !== "")
						throw new LocalFileValidationError(
							`File not found: ${file_path}`,
							`File not found: ${file_path}`,
						);
					const decoded =
						before.bytes === null ? { text: "", encoding: "utf-8" } : decodeFileBytes(before.bytes);
					const normalizedOld = normalizeLineEndings(old_string);
					const normalizedNew = normalizeLineEndings(new_string);
					const content = normalizeLineEndings(decoded.text);
					let result: ReplaceResult;
					try {
						result =
							old_string === ""
								? { content: normalizedNew, startLine: 1, matchedText: "", occurrences: 1 }
								: replace(content, normalizedOld, normalizedNew, replace_all);
					} catch (error) {
						throw new LocalFileValidationError(
							error instanceof Error ? error.message : String(error),
						);
					}
					const ending = detectLineEnding(before.bytes === null ? new_string : decoded.text);
					const stats =
						before.bytes !== null && looksBinary(before.bytes)
							? null
							: old_string === ""
								? await requestFileLineStats(
										before.bytes === null ? null : content,
										result.content,
										ctx.signal,
									)
								: await requestFileLineStats(
										result.matchedText,
										normalizedNew,
										ctx.signal,
										result.occurrences,
									);
					return {
						nextBytes: encodeFileBytes(applyLineEnding(result.content, ending), decoded.encoding),
						lineStats: stats,
						result: {
							output:
								old_string === "" ? `Created/overwritten ${file_path}` : `Edited ${file_path}`,
							title: file_path,
							metadata: {
								...(old_string === ""
									? {}
									: {
											startLine: result.startLine,
											endLine: result.startLine + normalizedOld.split("\n").length - 1,
											newEndLine: result.startLine + normalizedNew.split("\n").length - 1,
										}),
								...lineStatsMetadata(stats),
							},
						},
					};
				},
			});
			if (recorded) {
				const { linesAdded, linesRemoved } = recorded.metadata ?? {};
				const hint = await trackFileChange(
					ctx,
					ioPath,
					"edit",
					backend,
					typeof linesAdded === "number" && typeof linesRemoved === "number"
						? { added: linesAdded, removed: linesRemoved }
						: null,
					{ evidenceRecorded: Boolean(recorded.metadata?.fileChangeEvidence), hint: true },
				);
				return withOverlapHint(recorded, hint);
			}
			// An explicit runtime decline guarantees that no local IO was performed.
			flow.declined();
			// Legacy/remote compatibility only; it never creates v2 evidence.
			// Guard: identical strings
			if (old_string === new_string) {
				return {
					output: "No changes to apply: old_string and new_string are identical.",
					isError: true,
				};
			}

			const queuePath = canonicalPath ?? (await backend.resolvePathIdentity(ioPath)).canonicalPath;
			return await withFileWrite(
				{
					deviceId: backend.deviceId,
					pathFlavor: backend.pathFlavor as "posix" | "windows",
					canonicalPath: queuePath,
				},
				async () => {
					// Replacement and overwrite share one complete read. Remote history and
					// replacement reuse the same decoded content.
					const stat = await backend.statFile(ioPath);
					if (stat && !stat.isFile)
						throw new Error(`Edit target is not a regular file: ${resolvedPath}`);
					if (!stat && old_string !== "") {
						return {
							output: `File not found: ${file_path}`,
							isError: true,
						};
					}
					const existingBytes = stat
						? (
								await readCompleteFileBytes(backend, ioPath, {
									expectedResolvedPath: queuePath,
								})
							).bytes
						: null;
					const decoded = existingBytes
						? decodeFileBytes(existingBytes)
						: { text: "", encoding: "utf-8" };
					const existingIsBinary = existingBytes !== null && looksBinary(existingBytes);
					const snapshot =
						backend.kind === "local"
							? "disabled"
							: await boundedFileHistory(() =>
									ensureFileSnapshot(
										ctx.narratorId,
										backend.deviceId,
										ioPath,
										async () => ({
											content: existingBytes ? decoded.text : null,
											encoding: decoded.encoding,
											isBinary: existingIsBinary,
										}),
										"best-effort",
									),
								).catch(() => "failed" as const);

					// Create-new-file mode: old_string is empty. Preserve an existing file's
					// encoding AND its line endings; a genuinely new file keeps whatever the
					// model wrote, which is what detecting on `new_string` amounts to.
					if (old_string === "") {
						const overwriteEnding = detectLineEnding(existingBytes ? decoded.text : new_string);
						flow.writing();
						ctx.signal.throwIfAborted();
						await ctx.recheckAuthorization?.();
						ctx.assertFinalExecutionPermission?.();
						remoteDispatched = true;
						await backend.writeFileBytes(
							resolvedPath,
							encodeFileBytes(
								applyLineEnding(normalizeLineEndings(new_string), overwriteEnding),
								decoded.encoding,
							),
							{ expectedResolvedPath: queuePath, signal: ctx.signal },
						);
						// This mode OVERWRITES an existing file as readily as it creates a new
						// one, so the previous content (when there was any) is the baseline. A
						// missing file has none, and every line then counts as an addition.
						//
						// Computed before the attribution call so ONE value feeds both the result
						// metadata and the persisted row (see write.ts for the full rationale).
						const overwriteStats = existingIsBinary
							? null
							: await requestFileLineStats(
									existingBytes ? decoded.text : null,
									new_string,
									ctx.signal,
								);
						return {
							output: `Created/overwritten ${file_path}`,
							title: file_path,
							metadata: {
								...lineStatsMetadata(overwriteStats),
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
					}

					const content = normalizeLineEndings(decoded.text);
					const encoding = decoded.encoding;
					// Matching happens on LF, writing happens on the file's own ending. Skipping
					// the second half turned every edit of a CRLF file into a whole-file rewrite.
					const lineEnding = detectLineEnding(decoded.text);
					const normalizedOld = normalizeLineEndings(old_string);
					const normalizedNew = normalizeLineEndings(new_string);

					const result = replace(content, normalizedOld, normalizedNew, replace_all);
					flow.writing();
					ctx.signal.throwIfAborted();
					await ctx.recheckAuthorization?.();
					ctx.assertFinalExecutionPermission?.();
					remoteDispatched = true;
					await backend.writeFileBytes(
						resolvedPath,
						encodeFileBytes(applyLineEnding(result.content, lineEnding), encoding),
						{ expectedResolvedPath: queuePath, signal: ctx.signal },
					);
					// Diffed against the text actually matched (not the model's `old_string`) and
					// scaled by the replacement count. Share the result with the attribution row.
					const editStats = existingIsBinary
						? null
						: await requestFileLineStats(
								result.matchedText,
								normalizedNew,
								ctx.signal,
								result.occurrences,
							);
					const oldLines = normalizedOld.split("\n").length;
					const newLines = normalizedNew.split("\n").length;
					return {
						output: `Edited ${file_path}`,
						title: file_path,
						metadata: {
							startLine: result.startLine,
							endLine: result.startLine + oldLines - 1,
							newEndLine: result.startLine + newLines - 1,
							...lineStatsMetadata(editStats),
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
					"edit",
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
				output:
					err instanceof LocalFileValidationError && err.toolOutput
						? err.toolOutput
						: `Error editing ${file_path}: ${err instanceof Error ? err.message : String(err)}${fileChangeDiagnosticSuffix(err)}`,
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
