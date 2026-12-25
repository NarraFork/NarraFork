import { z } from "zod/v4";
import { getSearchExecutionScope, matchesSearchExecutionScope } from "../../search/execution-scope";
import { usesSideRequestNativeSearch } from "../../search/native";
import { executeSearch, hasUsableFunctionSearchChannel } from "../../search/router";

export { isAbortError, withSearchTimeout } from "../../search/timeout";

import type { ToolDefinition, ToolResult } from "../types";
import { looseNumber, normalizeNumber } from "./number-param";

const domainListSchema = z.array(z.string().min(1)).max(20).optional();

export const webSearchTool: ToolDefinition = {
	name: "WebSearch",
	description: `Search the web for current information.

- Use exact dates in queries about recent events. Give a purpose when results need checking or synthesis.
- When you use the results, end your answer with a "Sources:" list of markdown links.`,
	rawJsonSchema: {
		type: "object",
		properties: {
			query: {
				description: "The search query to use",
				type: "string",
				minLength: 2,
			},
			purpose: {
				description: "What to verify or synthesize",
				type: "string",
			},
			allowed_domains: {
				description: "Only include search results from these domains",
				type: "array",
				items: { type: "string" },
			},
			blocked_domains: {
				description: "Never include search results from these domains",
				type: "array",
				items: { type: "string" },
			},
			recency_days: {
				description: "Prefer results this recent",
				type: "number",
			},
			max_results: {
				description: "Maximum results",
				type: "number",
			},
		},
		required: ["query"],
		additionalProperties: false,
	},
	parameters: z.object({
		query: z.string().min(2),
		purpose: z.string().optional(),
		allowed_domains: domainListSchema,
		blocked_domains: domainListSchema,
		recency_days: looseNumber(),
		max_results: looseNumber(),
	}),
	isAvailable: () => {
		const scope = getSearchExecutionScope();
		return scope
			? usesSideRequestNativeSearch(scope.provider, scope.model)
			: hasUsableFunctionSearchChannel();
	},
	async execute(args, ctx): Promise<ToolResult> {
		const parsed = args as {
			query: string;
			purpose?: string;
			allowed_domains?: string[];
			blocked_domains?: string[];
			recency_days?: number;
			max_results?: number;
		};

		try {
			const scope = getSearchExecutionScope();
			// Search runtimes must never re-enter the ordinary channel router.
			const searchOnly = ctx.runtimePolicy?.searchOnly === true;
			if (
				scope &&
				(!ctx.provider || !ctx.model || !matchesSearchExecutionScope(ctx.provider, ctx.model))
			) {
				throw new Error("WebSearch provider/model does not match the search execution scope");
			}
			if (
				(scope || searchOnly) &&
				!usesSideRequestNativeSearch(
					scope?.provider ?? ctx.provider ?? "",
					scope?.model ?? ctx.model,
				)
			) {
				throw new Error("This search runtime has no native side-request search provider");
			}
			const search =
				scope || searchOnly
					? (await import("../../search/router")).executeNativeSearch
					: executeSearch;
			const result = await search({
				query: parsed.query,
				purpose: parsed.purpose,
				allowedDomains: parsed.allowed_domains,
				blockedDomains: parsed.blocked_domains,
				recencyDays: normalizeNumber(parsed.recency_days, { min: 0 }),
				maxResults: normalizeNumber(parsed.max_results, { min: 1, max: 50 }),
				locale: ctx.locale,
				signal: ctx.signal,
				parentNarratorId: ctx.narratorId,
				parentToolUseId: ctx.currentToolUseId,
				cwd: ctx.cwd,
				provider: ctx.provider,
				model: ctx.model,
				userId: ctx.userId ?? null,
			});
			return {
				output: result.text || "No results found",
				title: parsed.query.slice(0, 80),
				metadata: {
					channelId: result.channelId,
					channelLabel: result.channelLabel,
					attempts: result.attempts,
					sources: result.sources,
				},
			};
		} catch (err) {
			if (ctx.signal.aborted) {
				return { output: "Web search aborted by user", isError: true };
			}
			return {
				output: `Web search failed: ${err instanceof Error ? err.message : String(err)}`,
				isError: true,
			};
		}
	},
};
