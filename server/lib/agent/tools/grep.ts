import { z } from "zod/v4";
import { specVfsService } from "../../../services/spec-vfs-service";
import { isSecretPlatformPath, SECRET_PATH_TOOL_REFUSAL } from "../../fs-secret-paths";
import { isRgAvailable, RG_FALLBACK_NOTE, RG_INSTALL_HINT } from "../../ripgrep";
import { settings } from "../../settings";
import { toolSpecPathError } from "../../spec-uri";
import { vfsGrep } from "../../vfs-grep";
import { withDeviceParam } from "../execution/device-schema";
import { resolveBackendPath, toolBaseCwd } from "../execution/path-resolve";
import { getToolBackend } from "../execution/tool-backend";
import type { ToolDefinition, ToolResult } from "../types";
import { looseNumber, normalizeNumber } from "./number-param";

export { isRgAvailable };

/** Maximum bytes to retain from ripgrep stdout before truncating + killing the process. */
const MAX_GREP_OUTPUT_BYTES = 10 * 1024 * 1024;
/** Hard timeout for a single ripgrep invocation. Kills the process when elapsed. */
const GREP_TIMEOUT_MS = 30_000;

/**
 * Grep the narrator's spec:// virtual files. Fetches the in-memory file list
 * and delegates matching to the VFS-agnostic engine in vfs-grep.ts.
 */
async function grepSpecFiles(args: {
	narratorId: string;
	pattern: string;
	path?: string;
	glob?: string;
	outputMode: "content" | "files_with_matches" | "count";
	showLineNumbers: boolean;
	caseInsensitive?: boolean;
	headLimit: number;
	offset: number;
	multiline?: boolean;
}): Promise<ToolResult> {
	const files = await specVfsService.listSpecFiles(args.narratorId);
	const pathPrefix =
		args.path && args.path !== "spec://" ? specVfsService.normalizeSpecPath(args.path) : undefined;

	const result = vfsGrep(files, {
		pattern: args.pattern,
		pathPrefix,
		glob: args.glob,
		outputMode: args.outputMode,
		showLineNumbers: args.showLineNumbers,
		caseInsensitive: args.caseInsensitive,
		multiline: args.multiline,
		headLimit: args.headLimit,
		offset: args.offset,
	});
	return {
		output: result.output,
		isError: result.isError,
		title: result.title,
		metadata: result.metadata,
	};
}

const DESCRIPTION = `Search file contents with ripgrep. Use it instead of running grep or rg in Bash.

- pattern is a ripgrep regex: escape literal braces (\`interface\\{\\}\`). Set multiline: true to match across lines.
- Narrow with glob or type. output_mode: "files_with_matches" (default), "content" or "count".
- path "spec://" searches the Dynamic Spec.`;

export const grepTool: ToolDefinition = {
	name: "Grep",
	executionRouting: {
		kind: "single",
		resolve(input) {
			const path = typeof input.path === "string" ? input.path : undefined;
			return {
				key: "primary",
				operation: "search",
				...(typeof input.device === "string" ? { deviceId: input.device } : {}),
				...(path ? { path } : {}),
				...(path?.startsWith("spec://") ? { hostOnly: true, pathFlavor: "spec" as const } : {}),
			};
		},
	},
	description: DESCRIPTION,
	rawJsonSchema: withDeviceParam({
		type: "object",
		properties: {
			pattern: {
				description: "Regular expression",
				type: "string",
			},
			path: {
				description: "File, directory or spec://. Default: working directory",
				type: "string",
			},
			glob: {
				description: 'Only files matching this glob, e.g. "*.{ts,tsx}"',
				type: "string",
			},
			output_mode: {
				description: "Default files_with_matches",
				type: "string",
				enum: ["content", "files_with_matches", "count"],
			},
			"-B": {
				description: "Lines before each match (content mode)",
				type: "number",
			},
			"-A": {
				description: "Lines after each match (content mode)",
				type: "number",
			},
			"-C": {
				description: "Lines before and after each match (content mode)",
				type: "number",
			},
			"-n": {
				description: "Line numbers (content mode, default true)",
				type: "boolean",
			},
			"-i": {
				description: "Ignore case",
				type: "boolean",
			},
			type: {
				description: "File type: js, py, rust, go…",
				type: "string",
			},
			head_limit: {
				description: "Return only the first N lines or entries",
				type: "number",
			},
			offset: {
				description: "Skip the first N lines or entries",
				type: "number",
			},
			multiline: {
				description: "Let patterns span lines",
				type: "boolean",
			},
		},
		required: ["pattern"],
		additionalProperties: false,
	}),
	parameters: z.object({
		pattern: z.string(),
		path: z.string().optional(),
		glob: z.string().optional(),
		output_mode: z.enum(["content", "files_with_matches", "count"]).optional(),
		"-B": looseNumber(),
		"-A": looseNumber(),
		"-C": looseNumber(),
		context: looseNumber(),
		"-n": z.boolean().optional(),
		"-i": z.boolean().optional(),
		type: z.string().optional(),
		head_limit: looseNumber(),
		offset: looseNumber(),
		multiline: z.boolean().optional(),
	}),
	async execute(args, ctx): Promise<ToolResult> {
		const specError = toolSpecPathError("Grep", args);
		if (specError) return { output: specError, isError: true };
		const {
			pattern,
			path: searchPathArg,
			glob: globPattern,
			output_mode: outputMode = "files_with_matches",
			"-n": showLineNumbers = true,
			"-i": caseInsensitive,
			type: fileType,
			multiline,
		} = args as {
			pattern: string;
			path?: string;
			glob?: string;
			output_mode?: "content" | "files_with_matches" | "count";
			"-n"?: boolean;
			"-i"?: boolean;
			type?: string;
			multiline?: boolean;
		};

		// Normalize numeric context/pagination params (float/string/negative → sane int).
		const beforeCtx = normalizeNumber((args as { "-B"?: unknown })["-B"], { min: 0 });
		const afterCtx = normalizeNumber((args as { "-A"?: unknown })["-A"], { min: 0 });
		const cAlias = normalizeNumber((args as { "-C"?: unknown })["-C"], { min: 0 });
		const contextLines = normalizeNumber((args as { context?: unknown }).context, { min: 0 });
		const headLimit =
			normalizeNumber((args as { head_limit?: unknown }).head_limit, { min: 0 }) ?? 0;
		const offset = normalizeNumber((args as { offset?: unknown }).offset, { min: 0 }) ?? 0;

		if (!pattern) {
			return { output: "pattern is required", isError: true };
		}

		if (searchPathArg && specVfsService.isSpecUri(searchPathArg)) {
			return grepSpecFiles({
				narratorId: ctx.narratorId,
				pattern,
				path: searchPathArg,
				glob: globPattern,
				outputMode,
				showLineNumbers,
				caseInsensitive,
				headLimit,
				offset,
				multiline,
			});
		}

		const backend = getToolBackend(ctx, (args as { device?: string }).device);
		const base = toolBaseCwd(backend, ctx.cwd);
		const searchPath = resolveBackendPath(backend, base, searchPathArg ?? base);

		// Application authorization guard enforced in every permission mode: never grep a
		// NarraFork platform secret on the host (grepping its bytes discloses them).
		if (backend.kind === "local" && isSecretPlatformPath(searchPath)) {
			return { output: SECRET_PATH_TOOL_REFUSAL, isError: true };
		}

		try {
			const grepResult = await backend.grep({
				pattern,
				searchPath,
				cwd: base,
				glob: globPattern,
				outputMode,
				beforeContext: beforeCtx,
				afterContext: afterCtx,
				contextLines: cAlias ?? contextLines,
				showLineNumbers,
				caseInsensitive,
				fileType,
				multiline,
				rawBytes: settings.agent.legacyEncoding,
				maxBytes: MAX_GREP_OUTPUT_BYTES,
				timeoutMs: GREP_TIMEOUT_MS,
				signal: ctx.signal,
			});

			if (grepResult.unavailable) {
				return { output: RG_INSTALL_HINT, isError: true };
			}

			// When ripgrep was missing, the backend fell back to the system `grep`.
			// Surface a one-time notice so the model accounts for the capability gap,
			// and use the right tool name in error messages.
			const usedFallback = grepResult.usedFallback === true;
			const toolLabel = usedFallback ? "grep" : "ripgrep";
			const notePrefix = usedFallback ? `${RG_FALLBACK_NOTE}\n\n` : "";

			const { stderr, exitCode } = grepResult;
			const outputTruncatedByBytes = grepResult.truncatedByBytes;

			if (grepResult.timedOut) {
				return {
					output: `${notePrefix}${toolLabel} timed out after ${GREP_TIMEOUT_MS / 1000}s and was terminated. Narrow your search (add a path, glob, or type filter).`,
					isError: true,
				};
			}

			// When legacy encoding is enabled with --encoding none, rg outputs raw
			// bytes. We attempt charset detection so that non-UTF-8 content (e.g. GBK
			// grep results) is decoded correctly.
			let stdout: string;
			if (settings.agent.legacyEncoding) {
				const buf = Buffer.from(grepResult.stdoutBytes);
				const chardet = await import("chardet");
				const results = chardet.default.analyse(buf);
				const best = results[0];
				if (
					best &&
					best.confidence >= 70 &&
					best.name.toLowerCase() !== "utf-8" &&
					best.name.toLowerCase() !== "ascii"
				) {
					const iconv = await import("iconv-lite");
					stdout = iconv.default.decode(buf, best.name);
				} else {
					stdout = new TextDecoder().decode(grepResult.stdoutBytes);
				}
			} else {
				stdout = new TextDecoder().decode(grepResult.stdoutBytes);
			}

			// Exit codes: 0 = matches found, 1 = no matches, 2 = errors (but may still have matches)
			if (exitCode === 2 && !stdout.trim()) {
				if (stderr.trim()) {
					return { output: `${notePrefix}${toolLabel} error: ${stderr.trim()}`, isError: true };
				}
				return {
					output: `${notePrefix}No matches found`,
					title: pattern,
					metadata: { matches: 0, truncated: false, usedFallback },
					...(ctx.fromScript && { scriptValue: [] }),
				};
			}

			if (exitCode === 1) {
				return {
					output: `${notePrefix}No matches found`,
					title: pattern,
					metadata: { matches: 0, truncated: false, usedFallback },
					...(ctx.fromScript && { scriptValue: [] }),
				};
			}

			if (exitCode !== 0 && exitCode !== 2) {
				return { output: `${notePrefix}${toolLabel} failed: ${stderr}`, isError: true };
			}

			const hasErrors = exitCode === 2;

			// Split output into lines
			const rawLines = stdout.trimEnd().split(/\r?\n/);

			// If stdout was cut off at the byte cap, the final line may be partial —
			// drop it so we never emit a corrupted match line.
			if (outputTruncatedByBytes && rawLines.length > 1) {
				rawLines.pop();
			}

			// Apply offset and head_limit
			let lines = rawLines;
			if (offset > 0) {
				lines = lines.slice(offset);
			}
			const truncated = headLimit > 0 && lines.length > headLimit;
			if (headLimit > 0) {
				lines = lines.slice(0, headLimit);
			}

			if (lines.length === 0 || (lines.length === 1 && !lines[0])) {
				return {
					output: `${notePrefix}No matches found`,
					title: pattern,
					metadata: { matches: 0, truncated: false, usedFallback },
					...(ctx.fromScript && { scriptValue: [] }),
				};
			}

			const output = lines.join("\n");
			const suffix: string[] = [];
			if (truncated) {
				suffix.push(
					`\n(Results limited to ${headLimit} entries. ${rawLines.length - offset - headLimit} more available.)`,
				);
			}
			if (outputTruncatedByBytes) {
				suffix.push(
					`\n(Output exceeded ${MAX_GREP_OUTPUT_BYTES / (1024 * 1024)}MB and was truncated. Narrow your search with a path, glob, or type filter.)`,
				);
			}
			if (hasErrors) {
				suffix.push("\n(Some paths were inaccessible and skipped)");
			}

			return {
				output: notePrefix + output + suffix.join(""),
				title: pattern,
				// A script must not take a cut list for the whole one.
				...(ctx.fromScript &&
					(outputTruncatedByBytes ? { isError: true } : { scriptValue: lines })),
				metadata: {
					matches: rawLines.length,
					truncated: truncated || outputTruncatedByBytes,
					usedFallback,
				},
			};
		} catch (err) {
			return {
				output: `Error: ${err instanceof Error ? err.message : String(err)}`,
				isError: true,
			};
		}
	},
};
