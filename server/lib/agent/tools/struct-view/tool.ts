/**
 * StructView — read a file by its structure instead of by line windows.
 *
 * The problem it solves: understanding a 2000-line module today costs several
 * `Read` pages plus a `Grep` plus the reasoning to reassemble what was found into a
 * mental model of the file. Every one of those steps pours text into the context.
 * StructView answers the structural questions directly — what's in this file, what
 * is this symbol's body, which function does line 412 belong to, what does this
 * module export — at a fraction of the tokens.
 *
 * All modes are read-only and share the structural kernel's provider chain, so an
 * uninstalled grammar degrades to a heuristic outline (clearly labelled) rather
 * than failing.
 */
import { extname } from "node:path";
import { z } from "zod/v4";
import { isSecretPlatformPath, SECRET_PATH_TOOL_REFUSAL } from "../../../fs-secret-paths";
import { toolSpecPathError } from "../../../spec-uri";
import { withDeviceParam } from "../../execution/device-schema";
import { resolveBackendPath, toolBaseCwd } from "../../execution/path-resolve";
import { getToolBackend } from "../../execution/tool-backend";
import { languageIdForExtension, resolveProvider, type StructDocument } from "../../structural";
import type { ToolDefinition, ToolResult } from "../../types";
import { decodeFileBytes } from "../encoding";
import { looseNumber } from "../number-param";
import { MAX_FILE_BYTES, type Mode, MODES, REPO_MODES } from "./constants";
import { runCalls, runRefs, runReport } from "./modes/analysis";
import { runFind } from "./modes/find";
import { runApi, runEnclosing, runExtract, runImports, runOutline } from "./modes/outline-api";
import { runStash } from "./modes/stash";
import { runElementTree, runInterface, runUsages } from "./modes/structure";
import { runLandmarks, runPrint } from "./modes/text";
import { parseKinds } from "./nodes";

const DESCRIPTION = `Read a source file by its structure instead of by line ranges. It costs far fewer tokens than paging through a large file and counts exactly, where a regex miscounts. Use Grep for free text (log messages, config values).

Modes that take file_path, except find:
- report: start here for an unfamiliar file: summary, skeleton, top calls, largest and likely unused symbols.
- outline (default): declarations with line ranges, plus structural calls (useEffect, describe, app.route). with_refs adds in-file reference counts.
- extract: the full body of \`symbol\`. line_numbers: false returns bare source that StructSed can take.
- find: which file declares \`symbol\`, across the repository. Use it instead of grepping for a definition.
- usages: other files that reference \`symbol\`: "confirmed" ones import it, "unverified" ones only share the name.
- api: exported declarations, signatures only. imports: imports and exports.
- enclosing: the function or class around \`position\`.
- refs: how often and where each name appears in this file, fewest first; 1 means unused here. calls: call and JSX counts, narrowed by \`filter\`.
- tree: nested JSX components (lowercase HTML tags are left out), with conditions and maps marked.
- landmarks: section banners, #region blocks and TODO/FIXME markers.
- interface: what extracting an \`address\` or \`symbol\` would need as parameters and exports.
- stash: keep an \`address\` or \`symbol\` on the server and return a handle for StructSed from_stash. This is how to move code between files without retyping it. The source is not changed. With neither argument it lists your handles.
- print: lines selected by \`address\`; works on any text file.

Address syntax: \`42\`, \`10,20\`, \`10,$\`, \`$\`, \`/regex/\`, \`/from/,/to/\`; ends can be mixed (\`/marker/,$\`).

Without the language's parser, outline and extract fall back to heuristics and say so. Counts are by name within one file: check usages before deleting anything.`;

const rawJsonSchema: Record<string, unknown> = {
	type: "object",
	properties: {
		file_path: {
			description: "File to inspect; omit for find",
			type: "string",
		},
		mode: {
			description: "Default outline",
			type: "string",
			enum: MODES,
		},
		symbol: {
			description: '"Class.method", a bare name at any depth, or "name#2" among duplicates',
			type: "string",
		},
		name: {
			description: "stash: a readable handle name (1-40 of A-Z a-z 0-9 . - _), not already in use",
			type: "string",
		},
		kind: {
			description:
				'Kinds to keep, comma-separated: "function,method"; for landmarks "section", "region", "marker"',
			type: "string",
		},
		depth: {
			description: "outline (default 2) and tree (default 6): nesting depth",
			type: "number",
		},
		with_refs: {
			description: "outline: add reference counts",
			type: "boolean",
		},
		filter: {
			description: 'calls: only callees containing this, e.g. "use"',
			type: "string",
		},
		limit: {
			description: "refs and calls: rows, default 25",
			type: "number",
		},
		address: {
			description: "See address syntax",
			type: "string",
		},
		line_numbers: {
			description: "extract and print; default true",
			type: "boolean",
		},
		position: {
			description: 'enclosing: line or "line:column"',
			type: "string",
		},
	},
	// `file_path` is deliberately NOT required: mode=find searches the repository and has
	// no file to name. The execute path enforces it for every other mode.
	required: [],
	additionalProperties: false,
};

export const structViewTool: ToolDefinition = {
	name: "StructView",
	executionRouting: {
		kind: "single",
		resolve(input) {
			const path = typeof input.file_path === "string" ? input.file_path : undefined;
			return {
				key: "primary",
				operation: "read",
				...(typeof input.device === "string" ? { deviceId: input.device } : {}),
				...(path ? { path } : {}),
			};
		},
	},
	description: DESCRIPTION,
	rawJsonSchema: withDeviceParam(rawJsonSchema),
	parameters: z.object({
		file_path: z.string().optional(),
		mode: z.enum(MODES).optional(),
		symbol: z.string().optional(),
		name: z.string().optional(),
		kind: z.string().optional(),
		depth: looseNumber(),
		address: z.string().optional(),
		line_numbers: z.boolean().optional(),
		position: z.string().optional(),
		with_refs: z.boolean().optional(),
		filter: z.string().optional(),
		limit: looseNumber(),
		// Never reached the structural worker, so it is accepted but no longer advertised.
		include_html: z.boolean().optional(),
	}),
	metadata: { readOnly: true },

	async execute(args, ctx): Promise<ToolResult> {
		const specError = toolSpecPathError("StructView", args);
		if (specError) return { output: specError, isError: true };
		const filePath = typeof args.file_path === "string" ? args.file_path : "";
		const mode: Mode = MODES.includes(args.mode as Mode) ? (args.mode as Mode) : "outline";

		// Repo-wide modes are the ones that answer "which file?", so requiring a file_path
		// would defeat them. Checked before the requirement rather than inside it.
		if (!filePath && !REPO_MODES.has(mode)) {
			return { output: "file_path is required.", isError: true };
		}

		const backend = getToolBackend(ctx, typeof args.device === "string" ? args.device : undefined);

		if (mode === "find") {
			return runFind(args, {
				backend,
				baseCwd: toolBaseCwd(backend, ctx.cwd),
				...(ctx.signal ? { signal: ctx.signal } : {}),
			});
		}
		const resolvedPath =
			ctx.executionTarget?.lexicalPath ??
			resolveBackendPath(backend, toolBaseCwd(backend, ctx.cwd), filePath);
		const canonicalPath = ctx.executionTarget?.canonicalPath;
		const ioPath = canonicalPath ?? resolvedPath;

		// Application authorization guard enforced in every permission mode: never let a
		// structural read disclose a NarraFork platform secret on the host.
		if (backend.kind === "local" && isSecretPlatformPath(ioPath)) {
			return { output: SECRET_PATH_TOOL_REFUSAL, isError: true };
		}

		let text: string;
		let encoding = "utf-8";
		let truncatedRead = false;
		try {
			// The frozen target already stat'd this path when the executor returned it.
			const stat =
				ctx.executionStat !== undefined ? ctx.executionStat : await backend.statFile(ioPath);
			if (stat?.isDirectory) {
				return {
					output: `${filePath} is a directory. StructView inspects a single file; use Glob or Read to list a directory.`,
					isError: true,
				};
			}
			const read = await backend.readFileBytes(ioPath, {
				maxBytes: MAX_FILE_BYTES,
				...(canonicalPath ? { expectedResolvedPath: canonicalPath } : {}),
				signal: ctx.signal,
			});
			truncatedRead = read.truncated;
			({ text, encoding } = decodeFileBytes(read.bytes));
		} catch (err) {
			return {
				output: `Error reading ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
				isError: true,
			};
		}

		if (text.length === 0) {
			return { output: `${filePath} is empty.`, title: filePath };
		}

		// `print` is intentionally decided before any language detection: line and
		// regex addresses need no parser, so it must work on a log or a config file
		// exactly as it does on TypeScript.
		if (mode === "print") {
			return runPrint(filePath, text, args, truncatedRead);
		}

		// Same reasoning: landmarks are a comment convention, so they resolve without a
		// parser and stay available exactly where structural help is scarcest.
		if (mode === "landmarks") {
			return runLandmarks(filePath, text, args, truncatedRead);
		}

		const languageId = languageIdForExtension(extname(resolvedPath));
		const doc: StructDocument = {
			filePath: resolvedPath,
			text,
			languageId,
			...(ctx.signal ? { signal: ctx.signal } : {}),
		};

		// Address/list stashes never parse. Do not admit worker work for them, even
		// when the file has an installed grammar; worker failures must only block
		// symbol stashes. Let runStash reject ambiguous address+symbol inputs first.
		if (mode === "stash") {
			const hasSymbol = typeof args.symbol === "string" && args.symbol.trim().length > 0;
			const hasAddress = typeof args.address === "string" && args.address.trim().length > 0;
			const resolved = hasSymbol && !hasAddress ? await resolveProvider(doc) : null;
			return runStash(ioPath, text, doc, resolved, args, ctx.narratorId, encoding, [], {
				deviceId: backend.deviceId,
				pathFlavor: backend.pathFlavor,
			});
		}
		const resolved = await resolveProvider(doc);
		if (!resolved) {
			return {
				// Naming the remedy matters: without it this reads as "this file is unsupported"
				// when the actual cause is usually a grammar that was never downloaded.
				output:
					`No structure provider could handle ${filePath}. Its language grammar may not be ` +
					"installed — check Settings → Enhancements → Structural Parsing. Meanwhile " +
					"mode=print and mode=landmarks work without a parser, or use Read.",
				isError: true,
			};
		}

		const notes: string[] = [];
		if (resolved.limitation) notes.push(resolved.limitation);
		else if (resolved.support === "degraded") {
			notes.push(
				resolved.provider.explainLimitation
					? String((await resolved.provider.explainLimitation(doc)) ?? "")
					: "Result is approximate.",
			);
		}
		// Calls and JSX trees do not consume the outline. All other structural modes
		// must disclose missing declarations, even when the parser itself is exact.
		if (
			mode !== "calls" &&
			mode !== "tree" &&
			(await resolved.provider.isOutlineTruncated?.(doc))
		) {
			notes.push(
				"Outline truncated by a traversal/output budget; declarations may be missing. " +
					"Symbol-based edits/stashes are disabled; use explicit line ranges instead.",
			);
		}
		if (truncatedRead) {
			notes.push(
				`File exceeds ${MAX_FILE_BYTES / 1024 / 1024} MB and was truncated before parsing; ` +
					`structure past the cut-off is missing.`,
			);
		}

		const kinds = parseKinds(typeof args.kind === "string" ? args.kind : undefined);

		switch (mode) {
			case "outline":
				return runOutline(filePath, doc, resolved, kinds, args, notes);
			case "api":
				return runApi(filePath, doc, resolved, kinds, notes);
			case "extract":
				return runExtract(filePath, doc, resolved, kinds, args, notes);
			case "enclosing":
				return runEnclosing(filePath, doc, resolved, args, notes);
			case "imports":
				return runImports(filePath, doc, resolved, notes);
			case "interface":
				return runInterface(filePath, doc, resolved, args, notes);
			case "usages":
				return runUsages(filePath, doc, resolved, args, notes, {
					backend,
					baseCwd: toolBaseCwd(backend, ctx.cwd),
					ioPath,
					signal: ctx.signal,
				});
			case "tree":
				return runElementTree(filePath, doc, resolved, args, notes);
			case "refs":
				return runRefs(filePath, doc, resolved, args, notes);
			case "calls":
				return runCalls(filePath, doc, resolved, args, notes);
			case "report":
				return runReport(filePath, doc, resolved, notes);
			default:
				return { output: `Unsupported mode: ${mode}`, isError: true };
		}
	},
};

// ── modes ────────────────────────────────────────────────────────────
