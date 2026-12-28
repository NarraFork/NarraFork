import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import type { ParsedStreamEvent } from "@shared/agent-protocol/types";
import { clearCodexResponsesWebSocketSessions } from "../codex-websocket";
import { OpenAIProvider } from "../openai-provider";
import type { ResponseFormat } from "../provider";
import {
	modelLacksNativeStructuredOutput,
	resetStructuredOutputFallbackMemory,
	structuredOutputRelayKey,
} from "../structured-output-fallback";
import type { AgentConfig, AgentEvent } from "../types";

/** Words that steer retries, credentials or parameters when they come from a real error. */
const REFUSAL =
	"I can't help with that. usage limit reached, insufficient balance, 429, Unsupported parameter: stream";

type Mode = "responses" | "completions" | "codex";
type Frame = Record<string, unknown>;

/** One local upstream per protocol: SSE for HTTP, one frame per message for the WebSocket. */
let frames: Frame[] = [];
let jsonBody: Frame | undefined;
let requests = 0;
const upstream = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(req, server) {
		if (server.upgrade(req)) return undefined;
		await req.text();
		requests++;
		if (jsonBody) return Response.json(jsonBody);
		const body = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("");
		return new Response(`${body}data: [DONE]\n\n`, {
			headers: { "content-type": "text/event-stream" },
		});
	},
	websocket: {
		message(ws) {
			requests++;
			for (const frame of frames) ws.send(JSON.stringify(frame));
		},
	},
});

function provider(apiMode: Mode): OpenAIProvider {
	return new OpenAIProvider({
		id: "refusal-test",
		name: "Refusal test",
		prefix: "refusal-test",
		apiKey: "sk-local-test-only",
		baseUrl: `http://127.0.0.1:${upstream.port}/v1`,
		defaultModel: "gpt-test",
		apiMode,
		...(apiMode === "codex"
			? { codexWebSocket: true, codexWebSearch: false, codexImageGeneration: false }
			: {}),
	});
}

let active = provider("responses");
// Bun's mock.module is global: keep the real exports so afterAll can put them back.
const realProviderModule = { ...(await import("../provider")) };
mock.module("../provider", () => ({
	...realProviderModule,
	getProvider: () => active,
	resolveProviderAndModel: () => ({
		requestedProvider: "refusal-test",
		requestedModel: "refusal-test:gpt-test",
		provider: "refusal-test",
		adapter: active,
		model: "refusal-test:gpt-test",
	}),
}));
const { agentLoop } = await import("../loop");

afterEach(async () => {
	frames = [];
	jsonBody = undefined;
	requests = 0;
	resetStructuredOutputFallbackMemory();
	await clearCodexResponsesWebSocketSessions();
});
afterAll(() => {
	mock.module("../provider", () => realProviderModule);
	mock.restore();
	upstream.stop(true);
});

const half = REFUSAL.length >> 1;
const part = { type: "refusal", refusal: REFUSAL };
const item = { id: "msg_1", type: "message", role: "assistant", content: [part] };
const at = { item_id: "msg_1", output_index: 0, content_index: 0 };
const deltas: Frame[] = [
	{ type: "response.refusal.delta", ...at, delta: REFUSAL.slice(0, half) },
	{ type: "response.refusal.delta", ...at, delta: REFUSAL.slice(half) },
];
const snapshots: Frame[] = [
	{ type: "response.refusal.done", ...at, refusal: REFUSAL },
	{ type: "response.content_part.done", ...at, part },
	{ type: "response.output_item.done", output_index: 0, item },
];
const usage = { input_tokens: 11, output_tokens: 7 };
const completed = (output: unknown[] = [item]): Frame => ({
	type: "response.completed",
	response: { id: "resp_1", status: "completed", output, usage },
});
const opening: Frame[] = [
	{ type: "response.created", response: { id: "resp_1" } },
	{
		type: "response.output_item.added",
		output_index: 0,
		item: { ...item, content: [] },
	},
	{ type: "response.content_part.added", ...at, part: { type: "refusal", refusal: "" } },
];
const responsesFrames = [...opening, ...deltas, ...snapshots, completed()];

const chatUsage = { prompt_tokens: 11, completion_tokens: 7 };
const chatStop: Frame[] = [
	{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
	{ choices: [], usage: chatUsage },
];
const chatDeltas: Frame[] = [
	{ choices: [{ index: 0, delta: { role: "assistant", content: "", refusal: null } }] },
	{ choices: [{ index: 0, delta: { refusal: REFUSAL.slice(0, half) } }] },
	{ choices: [{ index: 0, delta: { refusal: REFUSAL.slice(half) } }] },
];
const chatSnapshot: Frame = {
	choices: [
		{
			index: 0,
			message: { role: "assistant", content: null, refusal: REFUSAL },
			finish_reason: "stop",
		},
	],
};

async function runLoop(mode: Mode, sent: Frame[]): Promise<AgentEvent[]> {
	active = provider(mode);
	frames = sent;
	const events: AgentEvent[] = [];
	const config: AgentConfig = {
		narratorId: "n-openai-refusal",
		conversationId: `conv-openai-refusal-${mode}`,
		model: "refusal-test:gpt-test",
		provider: "refusal-test",
		cwd: "/tmp",
		signal: AbortSignal.timeout(10_000),
		permissionHandler: async () => ({ behavior: "allow" }),
		retryBackoffCeilMs: 1,
	};
	for await (const event of agentLoop(config, "go", { rows: [] })) events.push(event);
	return events;
}

describe("a model refusal is the assistant's answer", () => {
	test.each([
		["Responses SSE", "responses", responsesFrames, 2],
		[
			"Responses with only final snapshots",
			"responses",
			[...opening, ...snapshots, completed()],
			1,
		],
		["Responses with only response.output", "responses", [completed()], 1],
		["Codex WebSocket", "codex", responsesFrames, 2],
		["Chat Completions deltas", "completions", [...chatDeltas, ...chatStop], 2],
		[
			"Chat Completions deltas plus a final message",
			"completions",
			[...chatDeltas, chatSnapshot, { choices: [], usage: chatUsage }],
			2,
		],
		[
			"Chat Completions with only a final message",
			"completions",
			[chatSnapshot, { choices: [], usage: chatUsage }],
			1,
		],
	] as const)("%s", async (_name, mode, sent, streamed) => {
		const events = await runLoop(mode, [...sent]);
		const messages = events.filter((event) => event.type === "assistant_message");
		expect(messages.map((event) => event.text)).toEqual([REFUSAL]);
		// Shown as it arrives, once.
		const texts = events.filter((event) => event.type === "stream_text");
		expect(texts.map((event) => event.text).join("")).toBe(REFUSAL);
		expect(texts).toHaveLength(streamed);
		// One request, a normal end, and the usage that came with it.
		expect(requests).toBe(1);
		expect(events.at(-1)?.type).toBe("done");
		expect(events.some((event) => /retry|error|invalid/.test(event.type))).toBe(false);
		const end = events.find((event) => event.type === "api_request_end");
		expect(end?.usage).toMatchObject({ promptTokens: 11, completionTokens: 7 });
	});

	test("the text retained is bounded", async () => {
		const long = "x".repeat(200_000);
		const events = await runLoop("responses", [
			{ type: "response.refusal.delta", ...at, delta: long },
			{ type: "response.refusal.done", ...at, refusal: long },
			completed([{ ...item, content: [{ type: "refusal", refusal: long }] }]),
		]);
		const message = events.find((event) => event.type === "assistant_message");
		expect(message?.text.length).toBeLessThan(70_000);
		expect(message?.text).toEndWith("[refusal truncated]");
	});

	test("an API error after a partial refusal is still an error", async () => {
		const events = await runLoop("responses", [
			...opening,
			deltas[0] as Frame,
			{ type: "response.failed", response: { error: { code: "cyber_policy", message: "no" } } },
		]);
		expect(events.at(-1)?.type).toBe("invalid_state");
	});
});

describe("a refusal is not a result of an auxiliary request", () => {
	const FORMAT: ResponseFormat = {
		type: "json_schema",
		name: "answer",
		schema: { type: "object", properties: { ok: { type: "boolean" } } },
		strict: true,
	};
	// A refusal that happens to be JSON must not pass for the structured answer.
	const jsonRefusal = '{"ok":true}';
	const refusedItem = { ...item, content: [{ type: "refusal", refusal: jsonRefusal }] };

	test.each([
		["responses", undefined, [completed([refusedItem])]],
		["responses", { status: "completed", output: [refusedItem], usage }, []],
		[
			"completions",
			undefined,
			[{ choices: [{ index: 0, delta: { refusal: jsonRefusal } }] }, ...chatStop],
		],
		[
			"completions",
			{
				choices: [{ message: { content: null, refusal: jsonRefusal }, finish_reason: "stop" }],
				usage: chatUsage,
			},
			[],
		],
	] as const)("%s %#", async (mode, json, sent) => {
		jsonBody = json as Frame | undefined;
		frames = [...sent] as Frame[];
		const shown: string[] = [];
		const error = await provider(mode)
			.generateWithMeta("q", "refusal-test:gpt-test", undefined, {
				responseFormat: FORMAT,
				onTextDelta: (text) => void shown.push(text),
			})
			.then(
				(result) => result,
				(caught) => caught,
			);
		expect(error).toMatchObject({
			name: "ProviderInvalidStateError",
			classification: "refusal",
			retryable: false,
			usage: { inputTokens: 11, outputTokens: 7 },
		});
		expect(shown).toEqual([]);
		expect(requests).toBe(1);
		// Refusing says nothing about whether the relay supports the format.
		const key = structuredOutputRelayKey(mode, "refusal-test:gpt-test");
		expect(modelLacksNativeStructuredOutput(key)).toBe(false);
	});

	test("words in a refusal do not trigger a parameter retry", async () => {
		frames = responsesFrames;
		const error = await provider("responses")
			.generateWithMeta("q", "refusal-test:gpt-test")
			.catch((caught) => caught);
		expect(error).toMatchObject({ classification: "refusal" });
		expect(requests).toBe(1);
	});

	test.each([
		["responses", responsesFrames],
		["completions", [...chatDeltas, ...chatStop]],
	] as const)("%s text-only replays see an unfinished answer", async (mode, sent) => {
		frames = [...sent];
		const events: ParsedStreamEvent[] = [];
		for await (const event of provider(mode).chat({
			conversationId: "conv-refusal-fork",
			content: "summarize",
			model: "refusal-test:gpt-test",
			cwd: "/tmp",
			history: [],
			tools: [],
			toolResults: [],
			textOnly: true,
			signal: AbortSignal.timeout(10_000),
		}))
			events.push(event);
		expect(events.some((event) => event.stopReason === "refusal")).toBe(true);
	});
});
