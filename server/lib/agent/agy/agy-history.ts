/**
 * History projection and replay/delta extraction for `AntigravityProvider`.
 *
 * Uses NarraFork's canonical `projectHistory()` stage so Antigravity sees the exact same
 * visible messages, images, tool calls, tool results, context updates, and delivery receipts
 * as Codex, Anthropic, and Gemini.
 */

import { createHash } from "node:crypto";
import type { ContextInputCharacters } from "@shared/context-usage";
import { projectHistory } from "../projection";
import type {
	NeutralAssistantTurn,
	NeutralInputGroup,
	NeutralInputItem,
	NeutralToolResult,
	NeutralToolResults,
	NeutralTurn,
	ResolvedImage,
} from "../projection/turns";
import type { BuiltHistory, DbMessage } from "../provider";
import type { AcpPromptContentBlock } from "./acp-protocol";
import { AGY_PROVIDER_PREFIX } from "./agy-settings";

const SYSTEM_PROMPT_MARKER = "__agy_system_prompt__";
const MAX_REPLAY_IMAGES = 12;

export interface AgySystemPromptItem {
	kind: typeof SYSTEM_PROMPT_MARKER;
	text: string;
}

export type AgyHistoryEntry = AgySystemPromptItem | NeutralTurn;

export async function buildAgyHistory(
	dbMessages: DbMessage[],
	narratorId?: string,
	model?: string,
): Promise<BuiltHistory> {
	const projected = await projectHistory(
		dbMessages,
		{ strict: false, reasoningSource: AGY_PROVIDER_PREFIX, model },
		narratorId,
	);
	return {
		history: projected.turns,
		replayedInjectionMessageIds: projected.replayedInjectionMessageIds,
	};
}

/** Extract the injected system prompt (if any) and neutral turns from `params.history`. */
export function extractAgyHistory(rawHistory: readonly unknown[]): {
	injectedSystemPrompt?: string;
	turns: NeutralTurn[];
} {
	let injectedSystemPrompt: string | undefined;
	const turns: NeutralTurn[] = [];
	for (const item of rawHistory) {
		if (!item || typeof item !== "object") continue;
		const entry = item as Partial<AgyHistoryEntry>;
		if (entry.kind === SYSTEM_PROMPT_MARKER && typeof entry.text === "string") {
			injectedSystemPrompt = entry.text;
			continue;
		}
		if (entry.kind === "input" || entry.kind === "assistant" || entry.kind === "tool_results") {
			turns.push(entry as NeutralTurn);
		}
	}
	return { injectedSystemPrompt, turns };
}

/** Inject a system prompt marker into `history` (mutating in place, matching ProviderAdapter). */
export function injectAgySystemPrompt(history: unknown[], systemPrompt: string): void {
	const trimmed = systemPrompt.trim();
	if (!trimmed) return;
	const first = history[0] as Partial<AgySystemPromptItem> | undefined;
	if (first?.kind === SYSTEM_PROMPT_MARKER) {
		first.text = trimmed;
		return;
	}
	history.unshift({ kind: SYSTEM_PROMPT_MARKER, text: trimmed } satisfies AgySystemPromptItem);
}

/** Deterministic fingerprint of the first `count` neutral turns for prefix-continuity checks. */
export function historyPrefixFingerprint(turns: readonly NeutralTurn[], count: number): string {
	const hash = createHash("sha256");
	const limit = Math.min(count, turns.length);
	for (let i = 0; i < limit; i++) {
		const turn = turns[i];
		if (!turn) continue;
		hash.update(turn.kind);
		hash.update(":");
		if (turn.kind === "input") {
			for (const item of turn.items) {
				hash.update(item.envelopeId);
				hash.update("|");
				hash.update(item.role);
				hash.update("|");
				hash.update(item.text);
				hash.update("|img:");
				hash.update(String(item.images.filter(Boolean).length));
				hash.update("\n");
			}
		} else if (turn.kind === "assistant") {
			hash.update(turn.envelopeId);
			for (const item of turn.items) {
				hash.update("|");
				hash.update(item.kind);
				if (item.kind === "text") hash.update(item.text);
				else if (item.kind === "tool_call") {
					hash.update(item.wireId);
					hash.update("=");
					hash.update(item.name);
					hash.update(JSON.stringify(item.input));
				}
			}
			hash.update("\n");
		} else if (turn.kind === "tool_results") {
			hash.update(turn.envelopeId);
			for (const res of turn.results) {
				hash.update("|");
				hash.update(res.wireId);
				hash.update("=");
				hash.update(res.isError ? "1" : "0");
				hash.update(res.text);
				hash.update("|img:");
				hash.update(String(res.images.length));
			}
			hash.update("\n");
		}
	}
	return hash.digest("hex");
}

export interface TrailingToolContinuation {
	toolResultsTurnIndex: number;
	results: readonly NeutralToolResult[];
	trailingInputs: readonly NeutralInputItem[];
}

/**
 * Inspect the tail of `turns` to see if NF is continuing immediately after tool execution.
 *
 * NF may append a `tool_results` turn optionally followed by a trailing `input` turn
 * (e.g. mid-turn `context_update`, guidance, or user nudge injected while tools ran).
 */
export function extractTrailingToolContinuation(
	turns: readonly NeutralTurn[],
): TrailingToolContinuation | null {
	if (turns.length === 0) return null;
	const last = turns[turns.length - 1];
	if (last?.kind === "tool_results") {
		return {
			toolResultsTurnIndex: turns.length - 1,
			results: last.results,
			trailingInputs: [],
		};
	}
	if (last?.kind === "input" && turns.length >= 2) {
		const prev = turns[turns.length - 2];
		if (prev?.kind === "tool_results") {
			return {
				toolResultsTurnIndex: turns.length - 2,
				results: prev.results,
				trailingInputs: last.items,
			};
		}
	}
	return null;
}

function stripBase64Prefix(data: string): string {
	return data.replace(/^data:[^;]+;base64,/i, "");
}

/** Format an array of `NeutralInputItem`s into ACP prompt blocks (text + images). */
export function renderInputItemsToPromptBlocks(
	items: readonly NeutralInputItem[],
): AcpPromptContentBlock[] {
	const blocks: AcpPromptContentBlock[] = [];
	const textParts: string[] = [];
	let imageCount = 0;

	for (const item of items) {
		const label = item.role === "sys" ? "[Runtime Context]\n" : "";
		if (item.text.trim()) {
			textParts.push(`${label}${item.text}`);
		}
		for (const img of item.images) {
			if (img?.base64 && img.mediaType && imageCount < MAX_REPLAY_IMAGES) {
				imageCount += 1;
				blocks.push({
					type: "image",
					data: stripBase64Prefix(img.base64),
					mimeType: img.mediaType,
				});
			}
		}
	}

	const combinedText = textParts.join("\n\n").trim();
	if (combinedText) {
		blocks.unshift({ type: "text", text: combinedText });
	} else if (blocks.length === 0) {
		blocks.push({ type: "text", text: "Continue." });
	}
	return blocks;
}

/** Format mid-turn trailing input items as a compact system injection string for `PreInvocation`. */
export function renderMidTurnInjectionText(items: readonly NeutralInputItem[]): string {
	const parts: string[] = [];
	for (const item of items) {
		if (!item.text.trim()) continue;
		const prefix = item.role === "sys" ? "[System Update]" : "[User Guidance]";
		parts.push(`${prefix}\n${item.text.trim()}`);
	}
	return parts.join("\n\n").trim();
}

function renderAssistantTurnText(turn: NeutralAssistantTurn): string {
	const lines: string[] = [];
	for (const item of turn.items) {
		if (item.kind === "text" && item.text.trim()) {
			lines.push(item.text);
		} else if (item.kind === "tool_call") {
			lines.push(`[Tool Call: ${item.name} (${item.wireId})] ${JSON.stringify(item.input)}`);
		} else if (item.kind === "web_search") {
			const q = item.query ?? item.queries?.join(", ") ?? "";
			lines.push(`[Web Search${q ? `: ${q}` : ""}]`);
		} else if (item.kind === "image_generation") {
			lines.push(
				`[Image Generation (${item.status ?? "completed"})${item.revisedPrompt ? `: ${item.revisedPrompt}` : ""}]`,
			);
		}
	}
	return lines.join("\n");
}

function renderToolResultsTurnText(turn: NeutralToolResults): string {
	const lines: string[] = [];
	for (const res of turn.results) {
		const status = res.isError ? "ERROR" : "OK";
		lines.push(`[Tool Result: ${res.name} (${res.wireId}) - ${status}]\n${res.text}`);
	}
	return lines.join("\n\n");
}

function renderInputGroupText(turn: NeutralInputGroup): string {
	return turn.items
		.map((item) => {
			const header = item.role === "sys" ? "[Runtime Context]" : "[User]";
			return `${header}\n${item.text}`;
		})
		.filter((chunk) => chunk.trim().length > 0)
		.join("\n\n");
}

/**
 * Render an entire conversation history into ACP prompt blocks for cold-start / rebaseline /
 * compact / provider-switch / account-failover / reflection sessions.
 *
 * When there is only a single input turn (brand-new conversation or single-shot reflection),
 * passes the user text & images directly with zero transcript wrapper overhead.
 */
export function renderHistoryReplayPrompt(turns: readonly NeutralTurn[]): AcpPromptContentBlock[] {
	if (turns.length === 0) {
		return [{ type: "text", text: "Continue." }];
	}
	if (turns.length === 1 && turns[0]?.kind === "input") {
		return renderInputItemsToPromptBlocks(turns[0].items);
	}

	const sections: string[] = [];
	const images: ResolvedImage[] = [];

	// Collect images from the most recent user/tool turns first (up to MAX_REPLAY_IMAGES).
	const recentImages: ResolvedImage[] = [];
	for (let i = turns.length - 1; i >= 0 && recentImages.length < MAX_REPLAY_IMAGES; i--) {
		const turn = turns[i];
		if (!turn) continue;
		if (turn.kind === "input") {
			for (const item of turn.items) {
				for (const img of item.images) {
					if (img?.base64 && img.mediaType && recentImages.length < MAX_REPLAY_IMAGES) {
						recentImages.push(img);
					}
				}
			}
		} else if (turn.kind === "tool_results") {
			for (const res of turn.results) {
				for (const img of res.images) {
					if (img?.base64 && img.mediaType && recentImages.length < MAX_REPLAY_IMAGES) {
						recentImages.push(img);
					}
				}
			}
		}
	}
	images.push(...recentImages.reverse());

	const lastTurn = turns[turns.length - 1];
	const hasTrailingInput = lastTurn?.kind === "input";
	const historyTurns = hasTrailingInput ? turns.slice(0, -1) : turns;

	for (const turn of historyTurns) {
		if (turn.kind === "input") {
			const body = renderInputGroupText(turn);
			if (body) sections.push(body);
		} else if (turn.kind === "assistant") {
			const body = renderAssistantTurnText(turn);
			if (body) sections.push(`[Assistant]\n${body}`);
		} else if (turn.kind === "tool_results") {
			const body = renderToolResultsTurnText(turn);
			if (body) sections.push(body);
		}
	}

	const trailingInputText = hasTrailingInput
		? lastTurn.items
				.map((item) => {
					const text = item.text.trim();
					if (!text) return "";
					return item.role === "sys" ? `[Runtime Context]\n${text}` : text;
				})
				.filter(Boolean)
				.join("\n\n")
		: "";

	const promptParts: string[] = [];
	if (sections.length > 0) {
		promptParts.push(
			hasTrailingInput
				? "The following is the prior conversation history for context. Respond directly to the latest request below without repeating prior answers."
				: "The following is the full conversation history so far. Continue directly from the latest turn without repeating prior answers.",
			"",
			"<conversation_history>",
			sections.join("\n\n---\n\n"),
			"</conversation_history>",
		);
	}
	if (trailingInputText) {
		if (promptParts.length > 0) promptParts.push("");
		promptParts.push(trailingInputText);
	}
	const promptText = promptParts.join("\n") || "Continue.";

	const blocks: AcpPromptContentBlock[] = [{ type: "text", text: promptText }];
	for (const img of images) {
		blocks.push({
			type: "image",
			data: stripBase64Prefix(img.base64),
			mimeType: img.mediaType,
		});
	}
	return blocks;
}

/** Estimate logical input character counts for NarraFork's context occupancy telemetry. */
export function computeAgyInputCharacters(
	systemPrompt: string,
	turns: readonly NeutralTurn[],
	toolsDocumentation: string,
): ContextInputCharacters {
	const systemChars = systemPrompt.length;
	const toolsChars = toolsDocumentation.length;
	let historyChars = 0;
	for (const turn of turns) {
		if (turn.kind === "input") {
			for (const item of turn.items) historyChars += item.text.length;
		} else if (turn.kind === "assistant") {
			for (const item of turn.items) {
				if (item.kind === "text") historyChars += item.text.length;
				else if (item.kind === "tool_call") {
					historyChars += item.name.length + JSON.stringify(item.input).length;
				}
			}
		} else if (turn.kind === "tool_results") {
			for (const res of turn.results) {
				historyChars += res.name.length + res.text.length;
			}
		}
	}
	return {
		systemChars,
		toolsChars,
		totalChars: systemChars + toolsChars + historyChars,
	};
}
