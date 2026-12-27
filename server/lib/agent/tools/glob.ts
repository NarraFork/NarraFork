import { z } from "zod/v4";
import { isSecretPlatformPath, SECRET_PATH_TOOL_REFUSAL } from "../../fs-secret-paths";
import { toolSpecPathError } from "../../spec-uri";
import { withDeviceParam } from "../execution/device-schema";
import { resolveBackendPath, toolBaseCwd } from "../execution/path-resolve";
import { getToolBackend } from "../execution/tool-backend";
import type { ToolDefinition, ToolResult } from "../types";

const MAX_RESULTS = 500;
/** A script filters the list itself. */
const MAX_SCRIPT_RESULTS = 20_000;

export const globTool: ToolDefinition = {
	name: "Glob",
	executionRouting: {
		kind: "single",
		resolve(input) {
			return {
				key: "primary",
				operation: "search",
				...(typeof input.device === "string" ? { deviceId: input.device } : {}),
				...(typeof input.path === "string" ? { path: input.path } : {}),
			};
		},
	},
	description:
		'Find files by name pattern, such as "src/**/*.ts". Returns paths sorted by modification time. Does not list spec:// files. Run independent searches in parallel.',
	rawJsonSchema: withDeviceParam({
		type: "object",
		properties: {
			pattern: {
				description: "Glob pattern",
				type: "string",
			},
			path: {
				description: "Directory to search. Omit it for the working directory.",
				type: "string",
			},
			dot: {
				description: "Also match dotfiles and dot-directories. Default false.",
				type: "boolean",
			},
		},
		required: ["pattern"],
		additionalProperties: false,
	}),
	parameters: z.object({
		pattern: z.string(),
		path: z.string().optional(),
		dot: z.boolean().optional(),
	}),
	async execute(args, ctx): Promise<ToolResult> {
		const specError = toolSpecPathError("Glob", args);
		if (specError) return { output: specError, isError: true };
		const {
			pattern,
			path: pathArg,
			dot,
			device,
		} = args as { pattern: string; path?: string; dot?: boolean; device?: string };
		try {
			const backend = getToolBackend(ctx, device);
			const base = toolBaseCwd(backend, ctx.cwd);
			// Resolve relative paths against the backend's base cwd (device default
			// cwd for remote, narrator cwd for local).
			const cwd = pathArg ? resolveBackendPath(backend, base, pathArg) : base;
			// Application authorization guard enforced in every permission mode: do not
			// enumerate inside a NarraFork platform secret store on the host.
			if (backend.kind === "local" && isSecretPlatformPath(cwd)) {
				return { output: SECRET_PATH_TOOL_REFUSAL, isError: true };
			}
			const maxResults = ctx.fromScript ? MAX_SCRIPT_RESULTS : MAX_RESULTS;
			const results = await backend.glob(pattern, {
				cwd,
				dot: dot ?? false,
				maxResults,
			});
			const scriptValue = ctx.fromScript ? { scriptValue: results } : undefined;
			if (results.length === 0) return { output: "No matches found", ...scriptValue };
			const truncated = results.length >= maxResults ? `\n(limited to ${maxResults})` : "";
			return { output: results.join("\n") + truncated, ...scriptValue };
		} catch (err) {
			return {
				output: `Error: ${err instanceof Error ? err.message : String(err)}`,
				isError: true,
			};
		}
	},
};
