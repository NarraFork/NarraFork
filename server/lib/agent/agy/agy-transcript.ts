/**
 * Incremental reader for `agy`'s per-session `transcript_full.jsonl`.
 *
 * `agy` writes each completed `PLANNER_RESPONSE` step immediately to:
 *   ~/.gemini/antigravity-cli/brain/<sessionId>/.system_generated/logs/transcript_full.jsonl
 *
 * Reading this file gives us two capabilities that ACP's wire stream omits:
 * 1. Exact per-invocation disjoint token usage (`input_tokens`, `cache_read_tokens`,
 *    `output_tokens`, `thinking_tokens`), matching NarraFork's `api_requests` contract.
 * 2. Complete parallel `tool_calls[]` batches with exact typed JSON arguments, enabling
 *    NarraFork to execute parallel tool calls concurrently instead of serially.
 *
 * Everything here is strictly best-effort with safe fallbacks: if the log file does not
 * exist or its format changes in a future `agy` release, the provider still completes turns
 * cleanly using ACP's live events.
 */

import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { ParsedStreamEvent } from "../provider";
import { agyHomeDir } from "./agy-locate";

export interface AgyTranscriptToolCall {
	/** Raw tool name from `transcript_full.jsonl` (typically `mcp_n_<wireName>`). */
	rawName: string;
	args: Record<string, unknown>;
}

export interface AgyTranscriptPlannerStep {
	usage?: NonNullable<ParsedStreamEvent["usage"]>;
	toolCalls: AgyTranscriptToolCall[];
}

export function agyBrainDir(sessionId: string): string {
	return join(agyHomeDir(), ".gemini", "antigravity-cli", "brain", sessionId);
}

export function agyTranscriptPath(sessionId: string): string {
	return join(agyBrainDir(sessionId), ".system_generated", "logs", "transcript_full.jsonl");
}

/**
 * Delete the local records `agy` kept for a session NarraFork created. They hold the full
 * conversation in plain text, and NarraFork never resumes a closed `agy` session.
 */
export async function removeAgySessionRecords(sessionId: string | undefined): Promise<void> {
	// The id becomes a directory name, so accept nothing that could leave the brain folder.
	if (!sessionId || !/^[A-Za-z0-9][A-Za-z0-9_-]{5,127}$/.test(sessionId)) return;
	await rm(agyBrainDir(sessionId), { recursive: true, force: true, maxRetries: 2 }).catch(
		() => undefined,
	);
}

function readNum(obj: Record<string, unknown>, ...keys: string[]): number | undefined {
	for (const key of keys) {
		const val = obj[key];
		if (typeof val === "number" && Number.isFinite(val) && val >= 0) return val;
	}
	return undefined;
}

/** Parse a single JSONL line from `transcript_full.jsonl` if it is a `PLANNER_RESPONSE`. */
export function parseTranscriptPlannerLine(line: string): AgyTranscriptPlannerStep | null {
	const trimmed = line.trim();
	if (!trimmed.startsWith("{")) return null;
	let entry: Record<string, unknown>;
	try {
		entry = JSON.parse(trimmed) as Record<string, unknown>;
	} catch {
		return null;
	}
	if (!entry || typeof entry !== "object") return null;
	if (entry.type !== "PLANNER_RESPONSE") return null;
	// Some intermediate streaming rows have status !== "DONE"; wait for completed rows or rows with usage/tool_calls.
	if (
		typeof entry.status === "string" &&
		entry.status !== "DONE" &&
		!entry.usage &&
		!Array.isArray(entry.tool_calls)
	) {
		return null;
	}

	// `agy` writes token counts at the top level of PLANNER_RESPONSE (`input_tokens`,
	// `cache_read_tokens`, `output_tokens`); also accept nested `entry.usage` for compatibility.
	const rawUsage =
		entry.usage && typeof entry.usage === "object" && !Array.isArray(entry.usage)
			? (entry.usage as Record<string, unknown>)
			: entry;
	const input = readNum(rawUsage, "input_tokens", "inputTokens");
	const cacheRead = readNum(rawUsage, "cache_read_tokens", "cached_read_tokens", "cacheReadTokens");
	const cacheWrite = readNum(
		rawUsage,
		"cache_creation_tokens",
		"cache_write_tokens",
		"cachedWriteTokens",
	);
	const output = readNum(rawUsage, "output_tokens", "outputTokens");
	const thinking = readNum(rawUsage, "thinking_tokens", "thought_tokens", "thinkingTokens");
	let usage: NonNullable<ParsedStreamEvent["usage"]> | undefined;
	if (input !== undefined || cacheRead !== undefined || output !== undefined) {
		const nonCachedInput = input ?? 0;
		const cached = cacheRead ?? 0;
		const creation = cacheWrite ?? 0;
		usage = {
			promptTokens: nonCachedInput + cached + creation,
			inputTokens: nonCachedInput,
			completionTokens: output ?? 0,
			cachedInputTokens: cached,
			...(creation > 0 ? { cacheCreationInputTokens: creation } : {}),
			...(thinking !== undefined && thinking > 0 ? { reasoningTokens: thinking } : {}),
			cacheReported: cacheRead !== undefined,
		};
	}

	const toolCalls: AgyTranscriptToolCall[] = [];
	const rawCalls = Array.isArray(entry.tool_calls)
		? entry.tool_calls
		: Array.isArray(entry.toolCalls)
			? entry.toolCalls
			: [];
	for (const call of rawCalls) {
		if (!call || typeof call !== "object") continue;
		const rec = call as Record<string, unknown>;
		const rawName = typeof rec.name === "string" ? rec.name : "";
		if (!rawName) continue;
		const rawArgs = rec.args ?? rec.arguments ?? rec.input;
		const args =
			rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
				? (rawArgs as Record<string, unknown>)
				: {};
		toolCalls.push({ rawName, args });
	}

	if (!usage && toolCalls.length === 0) return null;
	return { usage, toolCalls };
}

export class AgyTranscriptReader {
	private readonly filePath: string;
	private offset = 0;
	private remainder = "";

	constructor(sessionId: string, customPath?: string) {
		this.filePath = customPath ?? agyTranscriptPath(sessionId);
	}

	/** Read any newly appended `PLANNER_RESPONSE` steps since the last read. */
	readNewSteps(): AgyTranscriptPlannerStep[] {
		if (!existsSync(this.filePath)) return [];
		let size: number;
		try {
			size = statSync(this.filePath).size;
		} catch {
			return [];
		}
		if (size <= this.offset) return [];

		const toRead = size - this.offset;
		const buffer = Buffer.alloc(toRead);
		let fd: number | undefined;
		let bytesRead = 0;
		try {
			fd = openSync(this.filePath, "r");
			bytesRead = readSync(fd, buffer, 0, toRead, this.offset);
		} catch {
			return [];
		} finally {
			if (fd !== undefined) {
				try {
					closeSync(fd);
				} catch {
					// Ignore close error.
				}
			}
		}
		if (bytesRead <= 0) return [];
		this.offset += bytesRead;

		const text = this.remainder + buffer.subarray(0, bytesRead).toString("utf8");
		const lines = text.split(/\r?\n/);
		this.remainder = lines.pop() ?? "";

		const steps: AgyTranscriptPlannerStep[] = [];
		for (const line of lines) {
			const parsed = parseTranscriptPlannerLine(line);
			if (parsed) steps.push(parsed);
		}
		return steps;
	}

	/**
	 * Poll briefly (default up to 150ms) for a new `PLANNER_RESPONSE` row to flush to disk
	 * right after an MCP `tools/call` arrives or a `session/prompt` finishes.
	 */
	async waitForNewSteps(options?: {
		maxWaitMs?: number;
		intervalMs?: number;
		predicate?: (steps: AgyTranscriptPlannerStep[]) => boolean;
	}): Promise<AgyTranscriptPlannerStep[]> {
		const maxWaitMs = options?.maxWaitMs ?? 150;
		const intervalMs = options?.intervalMs ?? 25;
		const predicate = options?.predicate ?? ((s) => s.length > 0);
		const collected: AgyTranscriptPlannerStep[] = [];
		const deadline = Date.now() + maxWaitMs;

		for (;;) {
			const batch = this.readNewSteps();
			if (batch.length > 0) collected.push(...batch);
			if (predicate(collected)) return collected;
			if (Date.now() >= deadline) return collected;
			await new Promise((resolve) => setTimeout(resolve, intervalMs));
		}
	}
}
