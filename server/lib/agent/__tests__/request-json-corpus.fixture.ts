/**
 * Provider-shaped request bodies for the request-body byte-equality tests. Shapes follow
 * the wire bodies the provider tests build (Anthropic Messages, OpenAI Responses and
 * Chat Completions, Gemini generateContent and Interactions); sizes straddle the native
 * fragment budgets so both the native and the walker paths are exercised. Imports nothing.
 */

/** Every escaping class JSON.stringify distinguishes, including lone surrogates. */
export const AWKWARD_TEXT = [
	'plain "quoted" \\ back\\slash\n\r\t\b\f\u0000\u001f\u007f\u2028\u2029',
	"emoji \ud83d\ude80 lone-high \ud800 lone-low \udc00 reversed \udc00\ud800 cjk 叙述者 é",
].join(" ");

/** A base64-like payload; `chars` picks which side of the native budget it lands on. */
export function payload(chars: number, seed = 0): string {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	let unit = "";
	for (let i = 0; i < 4096; i++) unit += alphabet[(i * 31 + seed * 7) % alphabet.length];
	return unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars);
}

type Message = Record<string, unknown>;

/** One Anthropic history turn pair; `i` varies sizes and block kinds. */
export function anthropicTurn(i: number, bigChars: number): Message[] {
	const toolId = `toolu_${i.toString(36).padStart(8, "0")}`;
	const assistant: Message = {
		role: "assistant",
		content: [
			...(i % 3 === 0
				? [{ type: "thinking", thinking: `step ${i} ${AWKWARD_TEXT}`, signature: payload(344, i) }]
				: []),
			{ type: "text", text: `Working on step ${i}. ${i % 5 === 0 ? AWKWARD_TEXT : ""}` },
			{
				type: "tool_use",
				id: toolId,
				name: i % 2 ? "Read" : "Bash",
				input:
					i % 2
						? { file_path: `/repo/src/file-${i}.ts`, offset: 1, limit: 200 }
						: {
								command: `grep -rn "needle ${i}" server | head -50`,
								description: "Search",
							},
			},
		],
	};
	const result: unknown =
		i % 7 === 3
			? [
					{ type: "text", text: "screenshot" },
					{
						type: "image",
						source: { type: "base64", media_type: "image/png", data: payload(bigChars, i) },
					},
				]
			: `${payload(200 + ((i * 97) % 3000), i)}\n${i % 4 === 0 ? AWKWARD_TEXT : ""}`;
	const user: Message = {
		role: "user",
		content: [
			{ type: "tool_result", tool_use_id: toolId, content: result, is_error: i % 11 === 0 },
		],
	};
	return [assistant, user];
}

export function anthropicTools(count: number, descriptionChars = 900): Message[] {
	return Array.from({ length: count }, (_, i) => ({
		name: `Tool${i}`,
		description: `${payload(descriptionChars, i)} ${AWKWARD_TEXT}`,
		input_schema: {
			type: "object",
			properties: {
				path: { type: "string", description: "Absolute path" },
				limit: { type: "integer", minimum: 1, default: 200 },
				mode: { type: "string", enum: ["a", "b", "c"] },
				nested: { type: "array", items: { type: "object", properties: { x: { type: "number" } } } },
			},
			required: ["path"],
			additionalProperties: false,
		},
	}));
}

export function anthropicBody(messages: Message[], tools: Message[]): Record<string, unknown> {
	return {
		model: "claude-opus-5",
		messages,
		max_tokens: 64000,
		stream: true,
		thinking: { type: "adaptive" },
		output_config: { effort: "high" },
		tools,
		metadata: { user_id: "user_abc_account__session_123" },
		system: [
			{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.0; cch=00000;" },
			{
				type: "text",
				text: "You are Claude Code, Anthropic's official CLI for Claude.",
				cache_control: { type: "ephemeral" },
			},
			{ type: "text", text: payload(20000, 1), cache_control: { type: "ephemeral" } },
		],
	};
}

/** OpenAI Responses / Codex input items for one step. */
export function responsesItems(i: number, bigChars: number): Message[] {
	const callId = `call_${i}`;
	return [
		{
			type: "message",
			role: "assistant",
			content: [{ type: "output_text", text: `step ${i} ${i % 4 ? "" : AWKWARD_TEXT}` }],
		},
		...(i % 3 === 0
			? [{ type: "reasoning", summary: [], encrypted_content: payload(1200, i) }]
			: []),
		{
			type: "function_call",
			call_id: callId,
			name: "Bash",
			arguments: JSON.stringify({ command: `ls -la /tmp/${i}`, timeout: 120000 }),
		},
		{
			type: "function_call_output",
			call_id: callId,
			output:
				i % 9 === 4
					? [
							{ type: "input_text", text: "image follows" },
							{ type: "input_image", image_url: `data:image/png;base64,${payload(bigChars, i)}` },
						]
					: `${payload(150 + ((i * 61) % 2500), i)} ${i % 6 ? "" : AWKWARD_TEXT}`,
		},
	];
}

export function responsesBody(input: Message[], tools: number): Record<string, unknown> {
	return {
		model: "gpt-5.5",
		instructions: payload(12000, 2),
		input,
		tools: Array.from({ length: tools }, (_, i) => ({
			type: "function",
			name: `Tool${i}`,
			description: payload(700, i),
			strict: false,
			parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
		})),
		tool_choice: "auto",
		parallel_tool_calls: true,
		reasoning: { effort: "high", summary: "auto" },
		store: false,
		stream: true,
		include: ["reasoning.encrypted_content"],
		prompt_cache_key: "conversation-1",
		max_output_tokens: undefined,
		service_tier: undefined,
	};
}

export function chatCompletionsBody(steps: number, bigChars: number): Record<string, unknown> {
	const messages: Message[] = [{ role: "system", content: payload(8000, 3) }];
	for (let i = 0; i < steps; i++) {
		messages.push({
			role: "assistant",
			content: i % 2 ? null : `reply ${i}`,
			tool_calls: [
				{ id: `c${i}`, type: "function", function: { name: "Read", arguments: `{"i":${i}}` } },
			],
		});
		messages.push({
			role: "tool",
			tool_call_id: `c${i}`,
			content:
				i % 8 === 5
					? [
							{ type: "text", text: AWKWARD_TEXT },
							{
								type: "image_url",
								image_url: { url: `data:image/jpeg;base64,${payload(bigChars, i)}` },
							},
						]
					: payload(300 + i, i),
		});
	}
	return { model: "gpt-5.5", messages, stream: true, stream_options: { include_usage: true } };
}

export function geminiBody(steps: number, bigChars: number): Record<string, unknown> {
	const contents: Message[] = [];
	for (let i = 0; i < steps; i++) {
		contents.push({
			role: "model",
			parts: [
				{ text: `model ${i}`, thoughtSignature: payload(200, i) },
				{ functionCall: { name: "Read", args: { path: `/f/${i}`, n: i, ok: i % 2 === 0 } } },
			],
		});
		contents.push({
			role: "user",
			parts: [
				{ functionResponse: { name: "Read", response: { output: payload(400 + i * 3, i) } } },
				...(i % 10 === 7
					? [{ inlineData: { mimeType: "audio/wav", data: payload(bigChars, i) } }]
					: []),
			],
		});
	}
	return {
		contents,
		systemInstruction: { parts: [{ text: payload(9000, 4) }] },
		tools: [
			{
				functionDeclarations: Array.from({ length: 40 }, (_, i) => ({
					name: `Tool${i}`,
					description: payload(500, i),
					parameters: { type: "OBJECT", properties: { a: { type: "STRING" } } },
				})),
			},
		],
		generationConfig: { thinkingConfig: { thinkingBudget: -1, includeThoughts: true } },
	};
}

/** Values whose JSON is defined by the language, not by plain-object rules. */
export function oddValuesBody(bigChars: number): Record<string, unknown> {
	const date = new Date("2026-12-15T00:00:00.000Z");
	const shared = { reused: AWKWARD_TEXT };
	return {
		input: [
			{ text: payload(bigChars, 9), missing: undefined, callable: () => 1, symbol: Symbol("x") },
			undefined,
			() => 1,
			Symbol("y"),
			null,
			date,
			{ when: date, nested: [date, undefined, shared, shared] },
			new Array(3),
			[1, NaN, Infinity, -Infinity, -0, true, false, "", 0.1 + 0.2, 1e21, 5e-7],
			new Uint8Array([0, 127, 255]),
			Buffer.from([1, 2, 3]),
			new Float32Array([1.5, Number.NaN]),
			new DataView(new ArrayBuffer(4)),
			new Map([["a", 1]]),
			new Set([1]),
			Object.create({ inherited: "skipped" }, { own: { value: "kept", enumerable: true } }),
			Object.defineProperty({}, "hidden", { value: 1, enumerable: false }),
			{ toJSON: (key: string) => ({ key }) },
			{ 2: "b", 1: "a", z: 1, a: 2 },
		],
		date,
		dates: [date, date],
		flat: [AWKWARD_TEXT, payload(bigChars, 1), 1, null],
		// A root array's own toJSON replaces the whole array (and receives the walker's "" key).
		hooked: Object.assign([1, payload(bigChars, 3)], { toJSON: (key: string) => [7, key] }),
		text: payload(bigChars, 2),
		zero: -0,
		nothing: null,
		missing: undefined,
	};
}

/**
 * Anthropic's per-request cache marker handling on shared history objects: clear
 * every block's `cache_control` in place, then mark the final block. Mirrors
 * clearLegacyCacheMarkers + applyFinalCacheBreakpoint in anthropic-provider.ts.
 */
export function moveAnthropicBreakpoint(messages: Message[]): void {
	for (const message of messages) {
		if (!Array.isArray(message.content)) continue;
		for (const block of message.content as Message[]) delete block.cache_control;
	}
	const last = messages.at(-1)?.content as Message[] | undefined;
	const block = last?.at(-1);
	if (block) Object.assign(block, { cache_control: { type: "ephemeral" } });
}
