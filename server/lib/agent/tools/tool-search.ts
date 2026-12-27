import { toolCommandId } from "@shared/tool-display-name";
import { z } from "zod/v4";
import { logger } from "../../logger";
import { searchToolDocuments, type ToolSearchHit } from "../tool-search-index";
import type { ToolDefinition } from "../types";

/** How far ahead the best match must be before it is loaded without asking. */
const CLEAR_LEAD = 1.25;
const MAX_LISTED = 5;

/** The matches to load: named ones, as many as asked for, or a single clear winner. */
export function selectToolSearchHits(hits: ToolSearchHit[], limit: number): ToolSearchHit[] {
	const named = hits.filter((hit) => hit.exact);
	if (named.length) return named;
	if (limit > 1) return hits.slice(0, limit);
	const [best, next] = hits;
	return best && (!next || best.score >= next.score * CLEAR_LEAD) ? [best] : [];
}

export const toolSearchTool: ToolDefinition = {
	name: "ToolSearch",
	description:
		"Find and load optional tools by name or by what you need, in English or Chinese. The system prompt lists them. Loads the clear best match, which can be called right away, and lists other matches; to load one of those, search for its name. Do not imitate a missing tool with shell commands.",
	parameters: z.object({
		query: z
			.string()
			.trim()
			.min(1)
			.max(512)
			.describe("Tool names separated by commas, or a short description of the need"),
		limit: z
			.number()
			.int()
			.min(1)
			.max(5)
			.default(1)
			.describe("How many of the best matches to load"),
	}),
	async execute(input, context) {
		const parsed = toolSearchTool.parameters.safeParse(input);
		if (!parsed.success)
			return {
				output: "Invalid ToolSearch input: query must be 1–512 characters; limit must be 1–5.",
				isError: true,
			};
		const { query, limit } = parsed.data as { query: string; limit: number };
		const started = Date.now();
		context = {
			...context,
			signal: AbortSignal.any([context.signal, AbortSignal.timeout(10_000)]),
		};
		context.signal.throwIfAborted();
		await context.recheckAuthorization?.();
		const {
			getToolSearchCatalog,
			changeLoadedToolGroup,
			localizedGroupDescription,
			suggestProtocolsForToolLoading,
		} = await import("../../../services/tool-loading-service");
		const { candidates, manual, loadedManual } = await getToolSearchCatalog(
			context.narratorId,
			context.userId,
			context,
		);
		const groups = new Map([...candidates, ...manual].map((group) => [group.id, group]));
		const manualIds = new Set(manual.map((group) => group.id));
		const documents = [...groups.values()].map((group) => ({
			id: group.id,
			text: group.searchText ?? group.description,
			exactNames: [
				group.id,
				group.marker ? group.id.replace(/^mcp-server:/, "") : toolCommandId(group.id),
				...group.toolNames,
			],
		}));
		const hits = await searchToolDocuments(documents, query, MAX_LISTED, context.signal);
		const selected = selectToolSearchHits(hits, limit);
		const results: { group: string; status: string; error?: string; note?: string }[] = [];
		let rebuiltPrefix = false;
		for (const hit of selected) {
			const group = groups.get(hit.id);
			if (!group) continue;
			const groupName = (group.marker ? group.id : toolCommandId(group.id)).slice(0, 256);
			if (manualIds.has(group.id)) {
				results.push(
					loadedManual.has(group.id)
						? { group: groupName, status: "already_loaded" }
						: {
								group: groupName,
								status: "manual",
								note: `Only the user can load this tool, with /load ${groupName}. Tell them if you need it.`,
							},
				);
				continue;
			}
			try {
				const status = await changeLoadedToolGroup(
					context.narratorId,
					group,
					true,
					context.userId,
					context,
				);
				const denied = status.startsWith("denied");
				if (status === "loaded_new_epoch") rebuiltPrefix = true;
				results.push({
					group: groupName,
					status: denied ? "denied" : status === "loaded_new_epoch" ? "loaded" : status,
				});
			} catch (error) {
				// Cancellation and the execution deadline are control flow, not per-hit failures.
				context.signal.throwIfAborted();
				results.push({
					group: groupName,
					status: "error",
					error: String(error).slice(0, 256),
				});
			}
		}
		context.signal.throwIfAborted();
		if (Date.now() - started > 1000)
			logger.warn("Slow tool discovery", {
				narratorId: context.narratorId,
				durationMs: Date.now() - started,
				groups: groups.size,
			});
		const protocols = rebuiltPrefix
			? await suggestProtocolsForToolLoading(context.narratorId, "en", context)
			: [];
		const locale = context.locale === "zh-CN" ? "zh-CN" : "en";
		const others = hits.flatMap((hit) => {
			const group = groups.get(hit.id);
			if (!group || selected.includes(hit)) return [];
			const name = group.toolNames.join(", ").slice(0, 256);
			// An MCP server wrote its own descriptions; show them only once the tool is loaded.
			if (group.marker) return [{ name }];
			return [
				{
					name,
					description: localizedGroupDescription(group, locale),
					...(manualIds.has(group.id) && !loadedManual.has(group.id) ? { manual: true } : {}),
				},
			];
		});
		const output = JSON.stringify({
			results,
			...(hits.length
				? selected.length
					? {}
					: {
							message:
								"Nothing was loaded: several tools match about equally. Search again with the name of the one you need.",
						}
				: { message: "No matching tools found." }),
			...(others.length ? { others } : {}),
			...(rebuiltPrefix
				? {
						note:
							"This model's current protocol cannot add tool declarations mid-conversation, so the next request starts a new prompt-cache baseline that declares the loaded tools. The conversation is kept." +
							(protocols.length
								? ` Tell the user that switching this model's protocol to ${protocols.join(" or ")} in the provider settings would let later tool loads keep the prompt cache.`
								: ""),
					}
				: {}),
		});
		return { output };
	},
};
