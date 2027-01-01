/**
 * First projection stage (docs/BLOCK_STORAGE-DESIGN.md §7.2): canonical envelopes →
 * provider-neutral turns.
 *
 * Everything that decides what the model sees lives here, once, for every provider:
 * which blocks are visible, how a step's items and its tool results are grouped, the
 * order of results (call order), whether a reasoning credential belongs to the target,
 * and the model text of inputs. Each provider's second stage only maps these turns to
 * its wire format.
 */

import { signatureSourcesCompatible } from "@shared/agent-protocol/reasoning-source";
import { outputToText } from "@shared/agent-protocol/tool-output";
import type { WebSearchAction } from "@shared/agent-protocol/types";
import type { NativeMediaInput } from "@shared/media-attachments";
import {
	type CanonicalEnvelope,
	type ContextUpdate,
	isModelVisible,
	type ToolChange,
} from "@shared/narrator-blocks/types";
import { isClearedToolOutput } from "@shared/storage-retention";
import { logger } from "../../logger";
import { isValidToolName, normalizeToolName } from "../tool-name";
import {
	omittedGeneratedImageNote,
	omittedInputNote,
	type OmittedMedia,
	omittedToolResultNote,
} from "./omitted-media";

/** What the request targets; everything here can change the projected bytes. */
export interface ProjectionTarget {
	/** Whether the target model's reasoning credentials are bound to their upstream. */
	strict: boolean;
	/** Identity of the upstream the request goes to (reasoning credential source). */
	reasoningSource?: string;
	/**
	 * Model the request targets (wire value or bare id). Only context budgeting reads it —
	 * Live Compact derives its start line from the model window. Absent = default window.
	 */
	model?: string;
}

/** An image ready for the wire. */
export interface ResolvedImage {
	/** MIME type of the bytes, e.g. `image/png`. */
	mediaType: string;
	/** Short format name, e.g. `png`. */
	format: string;
	base64: string;
}

/** Bytes the second stage needs, prefetched off the projection path. */
export interface ProjectionAssets {
	/** Image slots of an input block, index-aligned with its image parts; null = unreadable. */
	inputImages: ReadonlyMap<string, ReadonlyArray<ResolvedImage | null>>;
	/** Base64 result of a provider-executed image generation, by block id. */
	generatedImages: ReadonlyMap<string, string>;
	/** Readable images a local tool returned, by tool block id; unreadable ones are left out. */
	toolResultImages: ReadonlyMap<string, readonly ResolvedImage[]>;
	/** Original media bytes, resolved only for the request's supported native modalities. */
	inputMedia?: ReadonlyMap<string, readonly NativeMediaInput[]>;
	toolResultMedia?: ReadonlyMap<string, readonly NativeMediaInput[]>;
	/** Media the request leaves out; a text takes its place. */
	omitted?: OmittedMedia;
}

export const NO_ASSETS: ProjectionAssets = {
	inputImages: new Map(),
	generatedImages: new Map(),
	toolResultImages: new Map(),
};

export interface NeutralInputItem {
	envelopeId: string;
	/** `sys` items are runtime context; the second stage decides where that may go. */
	role: "user" | "sys";
	text: string;
	/** Index-aligned with `[image #N]` placeholders; null keeps the slot of an unreadable image. */
	images: ReadonlyArray<ResolvedImage | null>;
	media?: readonly NativeMediaInput[];
	toolChange?: ToolChange;
	/** Host state replacement, not a new top-level system prompt. */
	contextUpdate?: ContextUpdate;
}

export interface NeutralInputGroup {
	kind: "input";
	items: NeutralInputItem[];
}

export type NeutralAssistantItem =
	| { kind: "text"; blockId: string; text: string }
	| {
			kind: "reasoning";
			blockId: string;
			text: string;
			/** Whether the stored credential was minted by the request's upstream. */
			sameSource: boolean;
			/** Legacy credential container (`anthropic`, `openai`, `gemini`, `plugin` keys). */
			credentials: Record<string, unknown>;
			source?: string;
	  }
	| { kind: "redacted_reasoning"; blockId: string; data: string; sameSource: boolean }
	| {
			kind: "tool_call";
			blockId: string;
			wireId: string;
			name: string;
			input: Record<string, unknown>;
			/** Gemini thought signature of the call, if any. */
			signature?: { value: string; sameSource: boolean };
	  }
	| {
			kind: "web_search";
			blockId: string;
			wireId: string;
			query?: string;
			queries?: string[];
			action?: WebSearchAction;
	  }
	| {
			kind: "image_generation";
			blockId: string;
			wireId: string;
			status?: string;
			error?: string;
			errorCode?: string;
			revisedPrompt?: string;
			savedPath?: string;
			/** Base64 bytes, when readable. */
			result?: string;
	  };

export interface NeutralAssistantTurn {
	kind: "assistant";
	envelopeId: string;
	upstreamMessageId?: string;
	items: NeutralAssistantItem[];
}

export interface NeutralToolResult {
	wireId: string;
	name: string;
	isError: boolean;
	text: string;
	images: ResolvedImage[];
	media?: readonly NativeMediaInput[];
}

export interface NeutralToolResults {
	kind: "tool_results";
	envelopeId: string;
	results: NeutralToolResult[];
}

export type NeutralTurn = NeutralInputGroup | NeutralAssistantTurn | NeutralToolResults;

export interface NeutralHistory {
	turns: NeutralTurn[];
	/** Input envelopes whose content is part of the projection (delivery receipts). */
	emittedInputIds: string[];
}

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function strings(value: unknown): string[] | undefined {
	return Array.isArray(value) && value.every((item) => typeof item === "string")
		? (value as string[])
		: undefined;
}

function assistantItems(
	envelope: CanonicalEnvelope,
	target: ProjectionTarget,
	assets: ProjectionAssets,
	wireToolName: (name: string) => string,
): NeutralAssistantItem[] {
	const items: NeutralAssistantItem[] = [];
	for (const block of envelope.blocks) {
		// Native image failures retain their status for the provider's lightweight
		// history notice, never as a successful image result. Open calls stay hidden.
		const terminalImage =
			block.kind === "tool" &&
			block.payload.executor === "provider" &&
			block.subtype === "image_generation" &&
			block.phase === "failed";
		if (!isModelVisible(block) && !terminalImage) continue;
		switch (block.kind) {
			case "output": {
				const text = block.payload.parts
					.map((part) => (part.type === "text" ? part.text : ""))
					.join("");
				if (text) items.push({ kind: "text", blockId: block.id, text });
				break;
			}
			case "reasoning": {
				const source = block.providerMeta?.source;
				const sameSource = signatureSourcesCompatible(source, target.reasoningSource);
				const wire = record(block.providerMeta?.wire);
				if (block.payload.redacted) {
					const data = typeof wire.data === "string" ? wire.data : "";
					if (data) items.push({ kind: "redacted_reasoning", blockId: block.id, data, sameSource });
					break;
				}
				const text = block.payload.parts.map((part) => part.text).join("");
				items.push({
					kind: "reasoning",
					blockId: block.id,
					text,
					sameSource,
					credentials: wire,
					...(source ? { source } : {}),
				});
				break;
			}
			case "tool": {
				if (
					block.payload.payloadCleared ||
					isClearedToolOutput(envelope.toolOutputs?.[block.wireId]?.output)
				) {
					items.push({ kind: "text", blockId: block.id, text: "[Tool details cleared]" });
					break;
				}
				if (block.payload.executor === "provider") {
					const input = record(block.payload.input);
					if (block.subtype === "web_search") {
						items.push({
							kind: "web_search",
							blockId: block.id,
							wireId: block.wireId,
							...(typeof input.query === "string" ? { query: input.query } : {}),
							...(strings(input.queries) ? { queries: strings(input.queries) } : {}),
							...(input.action ? { action: input.action as WebSearchAction } : {}),
						});
					} else if (block.subtype === "image_generation") {
						const result = record(block.providerMeta?.result);
						const status = typeof result.status === "string" ? result.status : undefined;
						const successful = status === "completed" || (!status && block.phase === "done");
						if (successful && assets.omitted?.has(block.wireId)) {
							items.push({
								kind: "text",
								blockId: block.id,
								text: omittedGeneratedImageNote(
									typeof result.savedPath === "string" ? result.savedPath : undefined,
								),
							});
							break;
						}
						const bytes = successful
							? (assets.generatedImages.get(block.id) ??
								(typeof result.result === "string" && result.result.trim()
									? result.result
									: undefined))
							: undefined;
						items.push({
							kind: "image_generation",
							blockId: block.id,
							wireId: block.wireId,
							...(status ? { status } : {}),
							...(typeof result.error === "string" ? { error: result.error } : {}),
							...(typeof result.errorCode === "string" ? { errorCode: result.errorCode } : {}),
							...(typeof result.revisedPrompt === "string"
								? { revisedPrompt: result.revisedPrompt }
								: {}),
							...(typeof result.savedPath === "string" && result.savedPath.trim()
								? { savedPath: result.savedPath }
								: {}),
							...(bytes ? { result: bytes } : {}),
						});
					}
					break;
				}
				// A local call is only part of the conversation together with its result.
				if (!envelope.toolOutputs?.[block.wireId]) break;
				const wire = record(block.providerMeta?.wire);
				const signature = typeof wire.thoughtSignature === "string" ? wire.thoughtSignature : "";
				items.push({
					kind: "tool_call",
					blockId: block.id,
					wireId: block.wireId,
					name: wireToolName(block.subtype),
					input: record(block.payload.input),
					...(signature
						? {
								signature: {
									value: signature,
									sameSource: signatureSourcesCompatible(
										block.providerMeta?.source,
										target.reasoningSource,
									),
								},
							}
						: {}),
				});
				break;
			}
			default:
				break;
		}
	}
	return items;
}

function toolResults(
	envelope: CanonicalEnvelope,
	assets: ProjectionAssets,
	wireToolName: (name: string) => string,
): NeutralToolResult[] {
	const results: NeutralToolResult[] = [];
	for (const block of envelope.blocks) {
		if (block.kind !== "tool" || block.payload.executor !== "local" || !isModelVisible(block))
			continue;
		const output = envelope.toolOutputs?.[block.wireId];
		if (!output || block.payload.payloadCleared || isClearedToolOutput(output.output)) continue;
		const appendix = block.payload.result?.appendix;
		const text = outputToText(output.output);
		const note = assets.omitted
			? omittedToolResultNote(block.payload.result?.parts ?? [], assets.omitted)
			: "";
		results.push({
			wireId: block.wireId,
			name: wireToolName(block.subtype),
			isError: output.status === "fail",
			text: `${text}${appendix ?? ""}${note && `${text || appendix ? "\n" : ""}${note}`}`,
			images: [...(assets.toolResultImages.get(block.id) ?? [])],
			...(assets.toolResultMedia?.get(block.id)?.length
				? { media: assets.toolResultMedia.get(block.id) }
				: {}),
		});
	}
	return results;
}

/**
 * Stored tool names are replayed verbatim, but a provider alphabet is narrower than what a
 * history can contain: names minted by an agent integration (`agy:update_steps`), by an
 * upstream that accepts more than the target does, or by a provider the session has since
 * switched away from. Every provider validates the whole request, so one such name rejects
 * every later turn of a session with no bad turn in sight, and retrying never clears it:
 * `[input[28].name] [invalid_string] ... does not match pattern` (Codex Responses).
 *
 * Rewriting happens on the projection only — stored rows keep the original, and pairing is
 * unaffected because calls are matched to results by id. The mapping is pure, so a name is
 * rewritten to the same replacement on every rebuild.
 */
function createWireToolNameGuard(renamed: Map<string, string>): (name: string) => string {
	return (name) => {
		if (isValidToolName(name)) return name;
		const normalized = normalizeToolName(name);
		renamed.set(name, normalized);
		return normalized;
	};
}

/**
 * Project canonical envelopes, in history order, into neutral turns.
 *
 * Envelopes placed under another call (`parentToolUseId`) belong to a nested
 * conversation and are skipped; the caller re-mounts a session's own turns first.
 */
export function toTurns(
	envelopes: readonly CanonicalEnvelope[],
	target: ProjectionTarget,
	assets: ProjectionAssets = NO_ASSETS,
): NeutralHistory {
	const turns: NeutralTurn[] = [];
	const emittedInputIds: string[] = [];
	const renamed = new Map<string, string>();
	const wireToolName = createWireToolNameGuard(renamed);
	let group: NeutralInputGroup | undefined;
	for (const envelope of envelopes) {
		if (envelope.parentToolUseId) continue;
		if (envelope.role === "assistant") {
			group = undefined;
			const items = assistantItems(envelope, target, assets, wireToolName);
			if (items.length === 0) continue;
			turns.push({
				kind: "assistant",
				envelopeId: envelope.id,
				...(envelope.upstreamMessageId ? { upstreamMessageId: envelope.upstreamMessageId } : {}),
				items,
			});
			const results = toolResults(envelope, assets, wireToolName);
			if (results.length) turns.push({ kind: "tool_results", envelopeId: envelope.id, results });
			continue;
		}
		if (envelope.role !== "user" && envelope.role !== "sys") continue;
		const block = envelope.blocks[0];
		if (!block || !isModelVisible(block)) continue;
		if (block.kind !== "input" && block.kind !== "context") continue;
		const text = block.modelText ?? "";
		const note =
			block.kind === "input" && assets.omitted
				? omittedInputNote(block.payload.parts, assets.omitted, envelope.narratorId)
				: "";
		const item: NeutralInputItem = {
			envelopeId: envelope.id,
			role: envelope.role,
			text: note ? (text ? `${text}\n\n${note}` : note) : text,
			images: block.kind === "input" ? (assets.inputImages.get(block.id) ?? []) : [],
			...(block.kind === "input" && assets.inputMedia?.get(block.id)?.length
				? { media: assets.inputMedia.get(block.id) }
				: {}),
			...(block.kind === "context" && block.toolChange ? { toolChange: block.toolChange } : {}),
			...(block.kind === "context" && block.contextUpdate
				? { contextUpdate: block.contextUpdate }
				: {}),
		};
		if (!group) {
			group = { kind: "input", items: [] };
			turns.push(group);
		}
		group.items.push(item);
		emittedInputIds.push(envelope.id);
	}
	if (renamed.size)
		logger.warn("Rewrote provider-invalid tool names while rebuilding model history", {
			count: renamed.size,
			names: [...renamed].slice(0, 10).map(([from, to]) => `${from}→${to}`),
			note: "Stored rows keep the original names; a call and its result pair by id.",
		});
	return { turns, emittedInputIds };
}

/** `[Web search: …]` summary for protocols without a native search item. */
export function webSearchSummary(
	item: Extract<NeutralAssistantItem, { kind: "web_search" }>,
): string {
	const action = item.action;
	if (action?.type === "open_page" && action.url) return `[Web search: opened ${action.url}]`;
	if (action?.type === "find_in_page") {
		const parts = [action.pattern ? `'${action.pattern}'` : null, action.url].filter(Boolean);
		return `[Web search: find ${parts.join(" in ")}]`;
	}
	const query =
		item.query ||
		action?.query ||
		item.queries?.join(", ") ||
		action?.queries?.join(", ") ||
		"unknown";
	return `[Web search: ${query}]`;
}
