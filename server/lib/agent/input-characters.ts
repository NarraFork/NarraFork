import type {
	ContextCategory,
	ContextSegment,
	ContextToolCharacters,
} from "@shared/context-composition";
import {
	type ContextInputCharacters,
	createContextToolBudget,
	isContextToolName,
	MAX_INPUT_COMPOSITION_SEGMENTS,
	readInputCompositionSegments,
} from "@shared/context-usage";
import { logger } from "../logger";

type CountFailure =
	| "aborted"
	| "time_budget"
	| "node_budget"
	| "character_budget"
	| "depth_budget"
	| "unsupported_input"
	| "upstream_only_history";
interface CountDiagnostic {
	reason?: CountFailure;
}
// Fixed reason set bounds this map; global throttling also suppresses internal retry storms.
const diagnosticLastLogged = new Map<CountFailure | "slow", number>();
const DIAGNOSTIC_INTERVAL_MS = 60_000;
const SLOW_COUNT_MS = 25;

export interface InputCharacterBudget {
	maxChars?: number;
	maxNodes?: number;
	maxMilliseconds?: number;
}

export interface InputCharacterOptions extends InputCharacterBudget {
	/** Collect bounded final-wire classification; public counting defaults remain unchanged. */
	includeComposition?: boolean;
	/** Completions only: first messages[] entry is the known injected runtime prefix. */
	firstMessageIsRuntimeSystem?: boolean;
	/** For Responses payloads with top-level instructions, only this prefix is fixed. */
	instructionsFixedChars?: number;
}

// Runtime provenance is object identity, not a text/role heuristic. This survives delegate
// replacement while remaining absent from serialized wire/history data and user JSON.
const runtimeSystemMessages = new WeakSet<object>();
export function markRuntimeSystemMessage<T extends object>(message: T): T {
	runtimeSystemMessages.add(message);
	return message;
}

export function isRuntimeSystemMessage(message: unknown): boolean {
	return !!message && typeof message === "object" && runtimeSystemMessages.has(message);
}

type ObjectValue = Record<string, unknown>;
function object(value: unknown): ObjectValue {
	return value && typeof value === "object" ? (value as ObjectValue) : {};
}

function definitionName(value: unknown): unknown {
	const tool = object(value);
	const name = tool.name ?? object(tool.function).name ?? object(tool.definition).name;
	if (name !== undefined) return name;
	if (tool.googleSearch || tool.google_search) return "google_search";
	if (tool.url_context) return "url_context";
	// Some native tools have only a type, not a function name.
	if (tool.type !== "function" && tool.type !== "tool_definition" && tool.type !== "tool_reference")
		return tool.type;
}

/** Counts the complete logical request, never a WS delta or serialized transport frame.
 * Protocol fields are selected here; user JSON (schema/args/results) is NOT filtered.
 * No request-sized copy/stringification is made. Failure is an unknown, not a partial count.
 */
export function countInputCharacters(
	body: unknown,
	signal?: AbortSignal,
	budget: InputCharacterOptions = {},
): Promise<ContextInputCharacters | null> {
	return measureInputCharacters(body, signal, budget, {});
}

async function measureInputCharacters(
	body: unknown,
	signal: AbortSignal | undefined,
	budget: InputCharacterOptions,
	diagnostic: CountDiagnostic,
): Promise<ContextInputCharacters | null> {
	const maxChars = budget.maxChars ?? 32 * 1024 * 1024;
	const maxNodes = budget.maxNodes ?? 100_000;
	// Occupancy budget, not wall clock: time spent OFF the event loop after a yield is
	// not main-thread occupancy. Counting it turned a slow or throttled timer (shared CI
	// runners, a contended browser) into "count unavailable" for requests whose real
	// work is milliseconds.
	let deadline = performance.now() + (budget.maxMilliseconds ?? 100);
	let nodes = 0;
	let work = 0;
	let totalChars = 0;
	let systemChars = 0;
	let toolsChars = 0;
	let hasMedia = false;
	const ancestors = new Set<object>();
	const fail: (reason: CountFailure) => never = (reason) => {
		diagnostic.reason = reason;
		throw reason;
	};
	const check = () => {
		if (signal?.aborted) fail("aborted");
		if (nodes > maxNodes) fail("node_budget");
		if (performance.now() > deadline) fail("time_budget");
	};
	const tick = async () => {
		nodes++;
		check();
		if (++work % 2048 === 0) {
			const yieldedAt = performance.now();
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			deadline += performance.now() - yieldedAt;
			check();
		}
	};
	let compositionSegments: ContextSegment[] | undefined = budget.includeComposition
		? []
		: undefined;
	const reserveTool = createContextToolBudget();
	const segmentTools = new Map<string, ContextToolCharacters>();
	const pendingCalls = new Map<string, string>();
	const attribute = (name: unknown, length: number) => {
		const segment = compositionSegments?.at(-1);
		if (!segment || !length || !isContextToolName(name)) return;
		const row = segmentTools.get(name);
		if (row) row.chars += length;
		else if (reserveTool(name)) {
			const entry = { name, chars: length };
			segmentTools.set(name, entry);
			segment.tools ??= [];
			segment.tools.push(entry);
		}
	};
	const add = (length: number, category: ContextCategory) => {
		totalChars += length;
		if (totalChars > maxChars) fail("character_budget");
		if (category === "system") systemChars += length;
		if (category === "toolDefinition") toolsChars += length;
		if (!length || !compositionSegments) return;
		const previous = compositionSegments.at(-1);
		if (previous?.category === category) previous.chars += length;
		else if (compositionSegments.length < MAX_INPUT_COMPOSITION_SEGMENTS) {
			segmentTools.clear();
			compositionSegments.push({ category, chars: length });
		} else compositionSegments = undefined;
	};
	const text = (value: unknown, category: ContextCategory, toolName?: string) => {
		check();
		if (typeof value !== "string") return;
		add(value.length, category);
		if (toolName && (category === "toolResult" || category === "toolCall"))
			attribute(toolName, value.length);
	};
	// JSON string length without allocating the escaped string. UTF-16, matching JSON.stringify.
	const quotedLength = async (value: string): Promise<number> => {
		if (value.length > maxChars) fail("character_budget");
		let length = 2;
		for (let i = 0; i < value.length; i++) {
			if (i % 256 === 0) await tick();
			const c = value.charCodeAt(i);
			if (c === 34 || c === 92 || c === 8 || c === 9 || c === 10 || c === 12 || c === 13)
				length += 2;
			else if (c < 32) length += 6;
			else if (c >= 0xd800 && c <= 0xdbff) {
				const next = value.charCodeAt(i + 1);
				if (next >= 0xdc00 && next <= 0xdfff) {
					length += 2;
					i++;
				} else length += 6;
			} else if (c >= 0xdc00 && c <= 0xdfff) length += 6;
			else length++;
		}
		return length;
	};
	const json = async (
		value: unknown,
		category: ContextCategory,
		depth = 0,
		declarations = false,
	): Promise<void> => {
		await tick();
		if (depth > 128) fail("depth_budget");
		if (typeof value === "string") {
			add(await quotedLength(value), category);
			return;
		}
		if (value === null || typeof value === "boolean" || typeof value === "number") {
			add(JSON.stringify(value).length, category);
			return;
		}
		if (typeof value !== "object" || ancestors.has(value)) fail("unsupported_input");
		const prototype = Object.getPrototypeOf(value);
		if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null)
			fail("unsupported_input");
		if (typeof (value as ObjectValue).toJSON === "function") fail("unsupported_input");
		ancestors.add(value);
		add(2, category);
		let count = 0;
		if (Array.isArray(value)) {
			for (const item of value) {
				if (count++) add(1, category);
				const before = totalChars;
				await json(item ?? null, category, depth + 1);
				// Only members of a protocol declaration list are tools, never arrays inside schemas.
				if (declarations) attribute(definitionName(item), totalChars - before);
			}
		} else {
			for (const key in value) {
				if (!Object.hasOwn(value, key)) continue;
				await tick();
				const item = (value as ObjectValue)[key];
				if (item === undefined) continue;
				if (count++) add(1, category);
				add((await quotedLength(key)) + 1, category);
				await json(
					item,
					category,
					depth + 1,
					category === "toolDefinition" && depth === 0 && key === "functionDeclarations",
				);
			}
		}
		ancestors.delete(value);
	};
	// Reuse the count from the existing bounded traversal. Shared list punctuation and
	// wrapper fields have no single owner; leave them in the category's remainder.
	const definition = async (value: unknown) => {
		const before = totalChars;
		const list = Array.isArray(value);
		await json(value, "toolDefinition", 0, list);
		if (!list && !Array.isArray(object(value).functionDeclarations)) {
			attribute(definitionName(value), totalChars - before);
		}
	};
	const toolCall = async (value: unknown, name: unknown, id?: unknown) => {
		const before = totalChars;
		await json(value, "toolCall");
		attribute(name, totalChars - before);
		if (
			compositionSegments &&
			typeof id === "string" &&
			id.length > 0 &&
			id.length <= 512 &&
			pendingCalls.size < MAX_INPUT_COMPOSITION_SEGMENTS &&
			isContextToolName(name)
		) {
			pendingCalls.set(id, name);
		}
	};
	const resultName = (id: unknown, explicit?: unknown) => {
		let linked: string | undefined;
		if (typeof id === "string" && id.length <= 512) {
			linked = pendingCalls.get(id);
			pendingCalls.delete(id);
		}
		return isContextToolName(explicit) ? explicit : linked;
	};
	const resultJson = async (value: unknown, name?: string) => {
		const before = totalChars;
		await json(value, "toolResult");
		attribute(name, totalChars - before);
	};
	const content = async (
		value: unknown,
		category: ContextCategory,
		depth = 0,
		owner?: string,
	): Promise<void> => {
		await tick();
		if (depth > 128) fail("depth_budget");
		if (typeof value === "string") {
			text(value, category, owner);
			return;
		}
		if (Array.isArray(value)) {
			for (const part of value) await content(part, category, depth + 1, owner);
			return;
		}
		if (value === undefined || value === null) return;
		if (typeof value !== "object") fail("unsupported_input");
		const part = object(value);
		if (category !== "system") {
			if (part.role === "user") category = "user";
			else if (part.role === "assistant" || part.role === "model") category = "assistant";
			else if (part.role === "tool" || part.role === "function") {
				category = "toolResult";
				owner = resultName(part.tool_call_id, part.name);
			} else if (part.role) category = "other";
			if (
				part.type === "reasoning" ||
				part.type === "thinking" ||
				part.type === "reasoning_text" ||
				part.type === "thought" ||
				// Gemini parts carry no `type`; `thought: true` is their reasoning marker.
				part.thought === true
			)
				category = "reasoning";
		}
		// Explicit protocol discriminants. Never inspect image/data/signature/encrypted blobs.
		switch (part.type) {
			case "text":
			case "input_text":
			case "output_text":
			case "summary_text":
			case "reasoning_text":
				text(part.text, category, owner);
				return;
			case "thinking":
				text(part.thinking, category);
				return;
			case "reasoning":
				await content(part.summary, category, depth + 1);
				await content(part.content, category, depth + 1, owner);
				return;
			case "web_search_call": {
				const action = object(part.action);
				const selected: ObjectValue = {};
				for (const field of ["type", "query", "queries", "url", "pattern"]) {
					if (action[field] !== undefined) selected[field] = action[field];
				}
				await toolCall(selected, "web_search");
				return;
			}
			case "image_generation_call":
				hasMedia ||= Object.hasOwn(part, "result");
				text(part.revised_prompt, "toolCall", "image_generation");
				return;
			case "refusal":
				text(part.refusal, category, owner);
				return;
			case "image":
			case "input_image":
			case "image_url":
			case "audio":
			case "input_audio":
			case "video":
			case "input_video":
			case "video_url":
				hasMedia = true;
				return;
			case "redacted_thinking":
				return;
			case "tool_use":
				await toolCall({ name: part.name, input: part.input }, part.name, part.id);
				return;
			case "function_call":
				await toolCall(
					{ name: part.name, arguments: part.arguments },
					part.name,
					part.call_id ?? part.id,
				);
				return;
			case "function_call_output": {
				const name = resultName(part.call_id);
				if (part.output && typeof part.output === "object" && !Array.isArray(part.output)) {
					await resultJson(part.output, name);
				} else await content(part.output, "toolResult", depth + 1, name);
				return;
			}
			case "tool_result":
				await content(part.content, "toolResult", depth + 1, resultName(part.tool_use_id));
				return;
			case "user_input":
				await content(part.content, "user", depth + 1);
				return;
			case "model_output":
				await content(part.content, "assistant", depth + 1);
				return;
			case "thought":
				await content(part.summary, category, depth + 1);
				return;
			// Tools declared mid-conversation (see tool-loading.ts) are tool definitions too.
			case "tool_addition":
			case "tool_removal":
				await definition(part.tool);
				return;
			case "additional_tools":
				await definition(part.tools);
				return;
			case "function_result": {
				const name = resultName(part.call_id, part.name);
				if (typeof part.result === "string" || Array.isArray(part.result)) {
					await content(part.result, "toolResult", depth + 1, name);
				} else await resultJson(part.result, name);
				return;
			}
		}
		if (part.role || part.type === "message") {
			// Role describes history, not fixed runtime ownership. The caller selects the prefix.
			await content(part.content, category, depth + 1, owner);
			await content(part.parts, category, depth + 1, owner);
			// Kimi declares mid-conversation tools on a `system` message (see tool-loading.ts).
			if (part.tools !== undefined) await definition(part.tools);
			if (part.tool_calls) {
				if (!Array.isArray(part.tool_calls)) fail("unsupported_input");
				for (const call of part.tool_calls) {
					await tick();
					const fn = object(object(call).function);
					await toolCall({ name: fn.name, arguments: fn.arguments }, fn.name, object(call).id);
				}
			}
			text(part.reasoning_content, "reasoning");
			return;
		}
		// Unknown typed blocks may carry new model-visible fields: never label a partial count complete.
		if (part.type !== undefined) fail("unsupported_input");
		// Gemini parts have no `type`. thoughtSignature is intentionally not selected.
		if (
			![
				"text",
				"functionCall",
				"functionResponse",
				"parts",
				"inlineData",
				"fileData",
				"thoughtSignature",
			].some((field) => Object.hasOwn(part, field))
		)
			fail("unsupported_input");
		hasMedia ||= Object.hasOwn(part, "inlineData") || Object.hasOwn(part, "fileData");
		text(part.text, category, owner);
		if (part.functionCall) {
			const fn = object(part.functionCall);
			await toolCall(part.functionCall, fn.name, fn.id);
		}
		if (part.functionResponse) {
			const response = object(part.functionResponse);
			const name = resultName(response.id, response.name);
			// response is arbitrary user JSON; only sibling native parts are multimodal protocol.
			await resultJson({ name: response.name, id: response.id, response: response.response }, name);
			await content(response.parts, "toolResult", depth + 1, name);
		}
		if (part.parts) await content(part.parts, category, depth + 1, owner);
	};
	try {
		check();
		if (!body || typeof body !== "object" || Array.isArray(body)) fail("unsupported_input");
		const request = object(body);
		const inputFields = [
			"system_instruction",
			"instructions",
			"system",
			"systemInstruction",
			"messages",
			"input",
			"contents",
			"tools",
		];
		let hasInput = false;
		for (const field of inputFields) {
			if (!Object.hasOwn(request, field) || request[field] === undefined) continue;
			const value = request[field];
			const valid =
				field === "messages" || field === "contents" || field === "tools"
					? Array.isArray(value)
					: field === "systemInstruction"
						? typeof value === "string" || Array.isArray(object(value).parts)
						: field === "instructions" || field === "system_instruction"
							? typeof value === "string"
							: typeof value === "string" || Array.isArray(value);
			if (!valid) fail("unsupported_input");
			hasInput = true;
		}
		if (!hasInput) fail("unsupported_input");
		// Interactions chains reference upstream-only history, so a delta is not a full denominator.
		if (request.previous_interaction_id != null) fail("upstream_only_history");
		text(request.system_instruction, "system");
		if (typeof request.instructions === "string") {
			const fixed = budget.instructionsFixedChars ?? request.instructions.length;
			if (!Number.isSafeInteger(fixed) || fixed < 0 || fixed > request.instructions.length)
				fail("unsupported_input");
			add(fixed, "system");
			add(request.instructions.length - fixed, "other");
		}
		await content(request.system, "system");
		await content(request.systemInstruction, "system");
		if (Array.isArray(request.messages)) {
			for (const [index, message] of request.messages.entries()) {
				const role = object(message).role;
				const fixed =
					budget.firstMessageIsRuntimeSystem &&
					index === 0 &&
					(role === "system" || role === "developer");
				await content(message, fixed ? "system" : "other");
			}
		}
		if (Array.isArray(request.input)) {
			for (const item of request.input)
				await content(item, isRuntimeSystemMessage(item) ? "system" : "other");
		} else {
			await content(request.input, "other");
		}
		await content(request.contents, "other");
		if (request.tools) {
			// Tool declarations are model inputs; only transport/cache annotations are omitted.
			if (!Array.isArray(request.tools)) fail("unsupported_input");
			for (const declaration of request.tools) {
				await tick();
				const tool = object(declaration);
				const selected: ObjectValue = {};
				for (const field of [
					"type",
					"name",
					"description",
					"input_schema",
					"parameters",
					"strict",
					"function",
					"functionDeclarations",
					"googleSearch",
					"google_search",
					"url_context",
					"search_context_size",
					"user_location",
					"filters",
					"allowed_domains",
					"blocked_domains",
					"max_uses",
					"defer_loading",
					"output_format",
					"size",
					"quality",
					"background",
					"moderation",
					"input_fidelity",
					"partial_images",
					"vector_store_ids",
					"max_num_results",
					"ranking_options",
					"container",
					"environment",
				]) {
					if (tool[field] !== undefined) selected[field] = tool[field];
				}
				for (const field in tool) {
					await tick();
					if (
						Object.hasOwn(tool, field) &&
						field !== "cache_control" &&
						tool[field] !== undefined &&
						!Object.hasOwn(selected, field)
					)
						fail("unsupported_input");
				}
				await definition(selected);
			}
		}
		check();
		const completeSegments = compositionSegments
			? readInputCompositionSegments(compositionSegments, totalChars)
			: null;
		check();
		return {
			totalChars,
			systemChars,
			toolsChars,
			...(hasMedia ? { hasMedia } : {}),
			// Explicit null marks final-wire classification unavailable, not legacy provenance.
			...(budget.includeComposition ? { compositionSegments: completeSegments } : {}),
		};
	} catch {
		diagnostic.reason ??= "unsupported_input";
		return null;
	}
}

export async function reportInputCharacters(
	params: {
		signal: AbortSignal;
		history?: readonly unknown[];
		onInputCharacters?: (counts: ContextInputCharacters | null) => void | Promise<void>;
	},
	body: unknown,
	budget: InputCharacterOptions = {},
): Promise<void> {
	if (!params.onInputCharacters) return;
	const diagnostic: CountDiagnostic = {};
	const startedAt = performance.now();
	const options: InputCharacterOptions = { ...budget, includeComposition: true };
	const request = object(body);
	const first = params.history?.[0];
	const synthetic = isRuntimeSystemMessage(first);
	if (
		params.history &&
		Array.isArray(request.messages) &&
		options.firstMessageIsRuntimeSystem === undefined
	) {
		options.firstMessageIsRuntimeSystem = synthetic && request.messages[0] === first;
	}
	if (
		params.history &&
		typeof request.instructions === "string" &&
		options.instructionsFixedChars === undefined
	) {
		const runtimeContent = object(first).content;
		options.instructionsFixedChars =
			synthetic && typeof runtimeContent === "string"
				? runtimeContent.length > (options.maxChars ?? 32 * 1024 * 1024) ||
					request.instructions === runtimeContent ||
					(!params.signal.aborted && request.instructions.startsWith(runtimeContent))
					? runtimeContent.length
					: -1
				: 0;
	}
	// Charge prefix projection to the same wall-clock budget as traversal.
	options.maxMilliseconds = (budget.maxMilliseconds ?? 100) - (performance.now() - startedAt);
	const counts = await measureInputCharacters(body, params.signal, options, diagnostic);
	const durationMs = Math.round(performance.now() - startedAt);
	const reason = diagnostic.reason ?? (durationMs >= SLOW_COUNT_MS ? "slow" : undefined);
	if (reason) {
		const now = Date.now();
		const lastLogged = diagnosticLastLogged.get(reason);
		if (lastLogged === undefined || now - lastLogged >= DIAGNOSTIC_INTERVAL_MS) {
			diagnosticLastLogged.set(reason, now);
			// Fixed metadata only: never include the input, exception, or stack.
			const metadata = { reason, durationMs };
			if (reason === "aborted")
				logger.debug("Provider input character count unavailable", metadata);
			else
				logger.warn(
					counts === null
						? "Provider input character count unavailable"
						: "Provider input character count slow",
					metadata,
				);
		}
	}
	await params.onInputCharacters(counts);
}
