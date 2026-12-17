/**
 * Search (`glob`, `grep`), defined once for NarraFork and the executor.
 */
import { z } from "zod";
import { protocolType } from "./registry";

/**
 * glob checks cancellation and deadlines during enumeration (unmatched entries
 * included) and enforces its count and byte caps before collecting results.
 */
export const FEATURE_GLOB_BOUNDED_V1 = "glob.bounded.v1";

export const SEARCH_FEATURES = { FeatureGlobBoundedV1: FEATURE_GLOB_BOUNDED_V1 } as const;

export const GlobParams = protocolType(
	"GlobParams",
	z.object({
		pattern: z.string(),
		cwd: z.string(),
		dot: z.boolean().optional(),
		maxResults: z.number().int().optional().describe("Absent means 500."),
		maxBytes: z.number().int().optional().describe("Absent means the RPC limit."),
		timeoutMs: z.number().int().optional().describe("Absent means 10000."),
		includeDirectories: z.boolean().optional(),
		query: z.string().optional().describe("Case-insensitive substring the path must contain."),
	}),
);

export const GlobResult = protocolType(
	"GlobResult",
	z.object({
		matches: z.array(z.string()),
		truncated: z.boolean().optional().describe("A count or byte cap stopped the walk."),
	}),
);

export const GrepParams = protocolType(
	"GrepParams",
	z.object({
		pattern: z.string(),
		searchPath: z.string(),
		cwd: z.string(),
		glob: z.string().optional(),
		outputMode: z.enum(["content", "files_with_matches", "count"]),
		beforeContext: z.number().int().optional(),
		afterContext: z.number().int().optional(),
		contextLines: z.number().int().optional(),
		showLineNumbers: z.boolean(),
		caseInsensitive: z.boolean().optional(),
		fileType: z.string().optional(),
		multiline: z.boolean().optional(),
		rawBytes: z.boolean().optional(),
		maxBytes: z.number().int(),
		timeoutMs: z.number().int(),
	}),
);

export const GrepResult = protocolType(
	"GrepResult",
	z.object({
		stdoutB64: z.string().describe("Base64-encoded raw stdout bytes."),
		stderr: z.string(),
		exitCode: z.number().int().meta({ goType: "int" }),
		truncatedByBytes: z.boolean(),
		timedOut: z.boolean(),
		unavailable: z.boolean().optional().describe("Neither ripgrep nor grep is installed."),
		usedFallback: z
			.boolean()
			.optional()
			.describe("ripgrep was missing, so the system grep ran instead."),
	}),
);

export const SEARCH_METHODS = {
	glob: { goName: "MethodGlob", params: GlobParams, result: GlobResult },
	grep: { goName: "MethodGrep", params: GrepParams, result: GrepResult },
} as const;

export const SEARCH_TYPES = [GlobParams, GlobResult, GrepParams, GrepResult] as const;

export type GlobParams = z.infer<typeof GlobParams>;
export type GlobResult = z.infer<typeof GlobResult>;
export type GrepParams = z.infer<typeof GrepParams>;
export type GrepResult = z.infer<typeof GrepResult>;
