import { afterEach, describe, expect, test } from "bun:test";
import { setOutboundFetchOverrideForTest } from "../../net/outbound-fetch";
import { parseAnthropicEvent, parseAnthropicSSEStream } from "../anthropic-provider";
import {
	OpenAIProvider,
	parseResponsesAPIEvent,
	type ResponsesAPIChunk,
	type ResponsesToolAccum,
} from "../openai-provider";
import type { ParsedStreamEvent } from "../provider";
import { ToolInputStream } from "../tool-input-stream";

const config = {
	id: "input-stream",
	name: "Input stream",
	prefix: "input-stream",
	apiKey: "test",
	baseUrl: "https://example.invalid/v1",
	defaultModel: "gpt-5",
};

function sse(events: unknown[]): Response {
	return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}
async function collect(stream: AsyncGenerator<ParsedStreamEvent>): Promise<ParsedStreamEvent[]> {
	const events = [];
	for await (const event of stream) events.push(event);
	return events;
}
async function chat(events: unknown[]): Promise<ParsedStreamEvent[]> {
	setOutboundFetchOverrideForTest(async () => sse(events));
	return collect(
		new OpenAIProvider({ ...config, apiMode: "completions" }).chat({
			conversationId: "test",
			content: "test",
			model: "input-stream:gpt-5",
			cwd: process.cwd(),
			history: [],
			tools: [],
			toolResults: [],
			signal: new AbortController().signal,
		}),
	);
}
function responsesParser() {
	const tools = new Map<number, ResponsesToolAccum>();
	const reasoning = new Map();
	return {
		tools,
		parse: (event: ResponsesAPIChunk) => parseResponsesAPIEvent(event, tools, reasoning),
	};
}
/** The arguments a consumer ends up with, using the loop's snapshot-over-deltas rule. */
function chunkInput(chunks: NonNullable<ParsedStreamEvent["toolUseChunk"]>[]) {
	const stream = new ToolInputStream();
	stream.feed(
		chunks.find((chunk) => chunk.finalInput)?.finalInput ??
			chunks.map((chunk) => chunk.input ?? "").join(""),
	);
	return stream.finish();
}
afterEach(() => setOutboundFetchOverrideForTest(null));

describe("provider incremental tool arguments", () => {
	test("Responses feeds only new characters and eager-stops once at a valid root", () => {
		const { tools, parse } = responsesParser();
		const raw = JSON.stringify({ file_path: "x", content: '😀\\"}\r\n'.repeat(1000) });
		parse({
			type: "response.output_item.added",
			output_index: 0,
			item: { type: "function_call", call_id: "call", name: "Write" },
		});
		const events = [];
		for (let i = 0; i < raw.length; i++) {
			events.push(
				...parse({
					type: "response.function_call_arguments.delta",
					output_index: 0,
					delta: raw[i],
				}),
			);
			if (i < raw.length - 1) expect(tools.get(0)?.inputStream?.stats.parseAttempts).toBe(0);
		}
		expect(events.filter((event) => event.toolUseChunk?.stop)).toHaveLength(1);
		expect(events.flatMap((event) => event.toolUseChunk?.input ?? []).join("")).toBe(raw);
		expect(tools.get(0)?.inputStream?.stats).toEqual({
			scannedChars: raw.length,
			parseAttempts: 1,
			rawMaterializations: 1,
			fieldMaterializations: 0,
		});
		expect(
			parse({ type: "response.function_call_arguments.done", output_index: 0, arguments: raw }),
		).toEqual([]);
	});

	test("Responses authoritative done snapshot is not a fake append; done-only and initial inputs survive", () => {
		const { parse } = responsesParser();
		parse({
			type: "response.output_item.added",
			output_index: 0,
			item: {
				type: "function_call",
				call_id: "call",
				name: "Write",
				arguments: '{"content":"draft',
			},
		});
		const raw = '{"file_path":"x","content":"final"}';
		const done = parse({
			type: "response.function_call_arguments.done",
			output_index: 0,
			arguments: raw,
		});
		expect(done[0]?.toolUseChunk).toMatchObject({ toolUseId: "call", stop: true, finalInput: raw });
		expect(done[0]?.toolUseChunk?.input).toBeUndefined();
		const onlyDone = responsesParser().parse({
			type: "response.output_item.done",
			output_index: 2,
			item: { type: "function_call", call_id: "only", name: "Write", arguments: raw },
		});
		expect(onlyDone[0]?.toolUseChunk).toMatchObject({
			toolUseId: "only",
			name: "Write",
			stop: true,
			finalInput: raw,
		});
		const initial = responsesParser().parse({
			type: "response.output_item.added",
			output_index: 0,
			item: { type: "function_call", call_id: "initial", name: "Write", arguments: raw },
		});
		expect(initial[0]?.toolUseChunk).toMatchObject({ input: raw, stop: true });
		const completed = responsesParser().parse({
			type: "response.completed",
			response: {
				output: [{ type: "function_call", call_id: "final-only", name: "Write", arguments: raw }],
			},
		});
		expect(completed[0]?.toolUseChunk).toMatchObject({
			toolUseId: "final-only",
			finalInput: raw,
			stop: true,
		});
	});

	test("Responses invalid JSON requires native stop instead of bracket balance eager completion", () => {
		const { tools, parse } = responsesParser();
		parse({
			type: "response.output_item.added",
			output_index: 0,
			item: { type: "function_call", call_id: "bad", name: "Write" },
		});
		const raw = '{"content":"bad\\q"}';
		const events = parse({
			type: "response.function_call_arguments.delta",
			output_index: 0,
			delta: raw,
		});
		expect(events.some((event) => event.toolUseChunk?.stop)).toBe(false);
		expect(tools.get(0)?.inputStream?.finish()).toEqual({ _raw: raw });
		expect(
			parse({ type: "response.function_call_arguments.done", output_index: 0 })[0]?.toolUseChunk
				?.stop,
		).toBe(true);
	});

	test("Anthropic scanner keeps eager/native stop and EOF fallback", async () => {
		const tools = new Map();
		const reasoning = new Map();
		const redacted = new Map();
		const serverTools = new Map();
		const usage = {
			inputTokens: 0,
			outputTokens: 0,
			cachedInputTokens: 0,
			cacheCreationInputTokens: 0,
			cacheCreation5mTokens: 0,
			cacheCreation1hTokens: 0,
			cacheReported: false,
		};
		parseAnthropicEvent(
			{
				type: "content_block_start",
				index: 0,
				content_block: { type: "tool_use", id: "call", name: "Write" },
			},
			tools,
			reasoning,
			redacted,
			serverTools,
			usage,
		);
		const raw = '{"content":"\\ud83d\\ude00\\r\\n"}';
		const events = [];
		for (const ch of raw)
			events.push(
				...parseAnthropicEvent(
					{
						type: "content_block_delta",
						index: 0,
						delta: { type: "input_json_delta", partial_json: ch },
					},
					tools,
					reasoning,
					redacted,
					serverTools,
					usage,
				),
			);
		expect(tools.get(0).inputStream.stats).toEqual({
			scannedChars: raw.length,
			parseAttempts: 1,
			rawMaterializations: 1,
			fieldMaterializations: 0,
		});
		expect(events.filter((event) => event.toolUseChunk?.stop)).toHaveLength(1);
		expect(
			parseAnthropicEvent(
				{ type: "content_block_stop", index: 0 },
				tools,
				reasoning,
				redacted,
				serverTools,
				usage,
			),
		).toEqual([]);
		const eof = await collect(
			parseAnthropicSSEStream(
				sse([
					{ type: "message_start", message: { id: "msg" } },
					{
						type: "content_block_start",
						index: 0,
						content_block: { type: "tool_use", id: "incomplete", name: "Write" },
					},
					{
						type: "content_block_delta",
						index: 0,
						delta: { type: "input_json_delta", partial_json: '{"content":"unfinished' },
					},
				]).body as ReadableStream<Uint8Array>,
			),
		);
		expect(eof.at(-1)?.toolUseChunk).toMatchObject({ toolUseId: "incomplete", stop: true });
	});

	test.each([
		['{"file_path":"x","content":"hi"}', { file_path: "x", content: "hi" }],
		['{"content":}', { _raw: '{"content":}' }],
		["", {}],
	])("Anthropic short input survives native stop: %s", async (raw, expected) => {
		const events = await collect(
			parseAnthropicSSEStream(
				sse([
					{ type: "message_start", message: { id: "msg-short" } },
					{
						type: "content_block_start",
						index: 0,
						content_block: { type: "tool_use", id: "short-call", name: "Write", input: {} },
					},
					{
						type: "content_block_delta",
						index: 0,
						delta: { type: "input_json_delta", partial_json: raw },
					},
					{ type: "content_block_stop", index: 0 },
					{ type: "message_delta", delta: { stop_reason: "tool_use" } },
					{ type: "message_stop" },
				]).body as ReadableStream<Uint8Array>,
			),
		);
		expect(events.filter((event) => event.toolUseChunk?.stop)).toHaveLength(1);
		const stream = new ToolInputStream();
		for (const event of events) {
			if (event.toolUseChunk?.input) stream.feed(event.toolUseChunk.input);
		}
		expect(stream.finish()).toEqual(expected);
	});

	const snapshotStart = {
		type: "content_block_start",
		index: 0,
		content_block: {
			type: "tool_use",
			id: "snapshot",
			name: "Write",
			input: { file_path: "x", content: "full" },
		},
	};
	const inputDelta = (partial_json: string) => ({
		type: "content_block_delta",
		index: 0,
		delta: { type: "input_json_delta", partial_json },
	});
	const blockStop = { type: "content_block_stop", index: 0 };
	const messageDelta = (stop_reason?: string) => ({
		type: "message_delta",
		delta: { stop_reason },
	});
	const snapshotInput = snapshotStart.content_block.input;

	test.each([
		["block stop", [blockStop, messageDelta("tool_use")], snapshotInput],
		["no block stop", [messageDelta(), messageDelta("tool_use")], snapshotInput],
		["empty delta", [inputDelta(""), blockStop, messageDelta("tool_use")], snapshotInput],
		["deltas win", [inputDelta('{"content":"new"}'), blockStop], { content: "new" }],
		["broken delta", [inputDelta('{"content":"cu'), blockStop], { _raw: '{"content":"cu' }],
	])("Anthropic input on content_block_start: %s", async (_name, rest, expected) => {
		const events = await collect(
			parseAnthropicSSEStream(
				sse([{ type: "message_start", message: { id: "msg" } }, snapshotStart, ...rest])
					.body as ReadableStream<Uint8Array>,
			),
		);
		const chunks = events.flatMap((event) => event.toolUseChunk ?? []);
		expect(chunks.filter((chunk) => chunk.stop)).toHaveLength(1);
		expect(chunkInput(chunks)).toEqual(expected);
	});

	test.each([
		["max_tokens", [messageDelta("max_tokens")], ["max_tokens"]],
		["refusal", [messageDelta("refusal")], ["refusal"]],
		["EOF", [], []],
	])(
		"Anthropic input on content_block_start stays unfinished without a normal end: %s",
		async (_name, rest, reasons) => {
			const events = await collect(
				parseAnthropicSSEStream(
					sse([{ type: "message_start", message: { id: "msg" } }, snapshotStart, ...rest])
						.body as ReadableStream<Uint8Array>,
				),
			);
			expect(events.some((event) => event.toolUseChunk?.stop)).toBe(false);
			expect(events.flatMap((event) => event.invalidState?.reason ?? [])).toEqual(reasons);
		},
	);

	const toolDelta = (call: Record<string, unknown>) => ({
		choices: [{ delta: { tool_calls: [{ index: 0, ...call }] } }],
	});
	const chatFinish = { choices: [{ delta: {}, finish_reason: "tool_calls" }] };

	test.each([
		[
			"arguments before id and name",
			[
				toolDelta({ function: { arguments: '{"file_path":' } }),
				toolDelta({ id: "late", function: { name: "Write", arguments: '"x"}' } }),
			],
		],
		[
			"complete arguments before id and name",
			[
				toolDelta({ function: { arguments: '{"file_path":"x"}' } }),
				toolDelta({ id: "late", function: { name: "Write" } }),
			],
		],
		[
			"id, arguments, then name",
			[
				toolDelta({ id: "late" }),
				toolDelta({ function: { arguments: '{"file_path":' } }),
				toolDelta({ function: { name: "Write" } }),
				toolDelta({ function: { arguments: '"x"}' } }),
			],
		],
		[
			"name, arguments, then id",
			[
				toolDelta({ function: { name: "Write" } }),
				toolDelta({ function: { arguments: '{"file_path":"x"}' } }),
				toolDelta({ id: "late" }),
			],
		],
	])("Chat keeps early arguments: %s", async (_name, deltas) => {
		const events = await chat([...deltas, chatFinish]);
		const chunks = events.flatMap((event) => event.toolUseChunk ?? []);
		expect(chunks.every((chunk) => chunk.toolUseId === "late" && chunk.name === "Write")).toBe(
			true,
		);
		expect(chunks.filter((chunk) => chunk.stop)).toHaveLength(1);
		expect(chunkInput(chunks)).toEqual({ file_path: "x" });
		expect(events.some((event) => event.toolUses)).toBe(false);
	});

	test.each([
		["name", { id: "a", function: { arguments: '{"n":1}' } }, { function: { name: "Write" } }],
		["id", { function: { name: "Write", arguments: '{"n":1}' } }, { id: "a" }],
	] as const)(
		"Chat keeps serial calls in order when the first %s is late",
		async (_, first, late) => {
			const events = await chat([
				toolDelta(first),
				toolDelta({ index: 1, id: "b", function: { name: "Write", arguments: '{"n":2}' } }),
				{ choices: [{ delta: { content: "waiting" } }] },
				toolDelta(late),
				{ choices: [{ delta: { content: "before finish" } }] },
				chatFinish,
			]);
			expect(
				events.map(
					({ text, toolUseChunk: chunk }) => text ?? [chunk?.toolUseId, chunk?.input, chunk?.stop],
				),
			).toEqual([
				"waiting",
				["a", undefined, false],
				["a", '{"n":1}', false],
				["a", undefined, true],
				["b", undefined, false],
				["b", '{"n":2}', false],
				["b", undefined, true],
				"before finish",
			]);
		},
	);

	test("Chat keeps streaming later arguments as soon as earlier identities are known", async () => {
		const events = await chat([
			toolDelta({ id: "a", function: { name: "Read", arguments: '{"n":' } }),
			toolDelta({ index: 1, id: "b", function: { name: "Read", arguments: '{"n":' } }),
			toolDelta({ index: 1, function: { arguments: "2}" } }),
			toolDelta({ function: { arguments: "1}" } }),
			chatFinish,
		]);
		const chunks = events.flatMap((event) => event.toolUseChunk ?? []);
		expect(chunks.filter((chunk) => chunk.input).map((chunk) => chunk.input)).toEqual([
			'{"n":',
			'{"n":',
			"2}",
			"1}",
		]);
		expect(chunks.filter((chunk) => chunk.stop).map((chunk) => chunk.toolUseId)).toEqual([
			"b",
			"a",
		]);
	});

	test("Chat releases a pending sibling's arguments even if the first name never arrives", async () => {
		const events = await chat([
			toolDelta({ id: "nameless", function: { arguments: "{}" } }),
			toolDelta({ index: 1, id: "b", function: { name: "Write", arguments: '{"n":2}' } }),
			chatFinish,
		]);
		const chunks = events.flatMap((event) => event.toolUseChunk ?? []);
		expect(chunks.filter((chunk) => chunk.stop).map((chunk) => chunk.toolUseId)).toEqual([
			"nameless",
			"b",
		]);
		expect(chunkInput(chunks.filter((chunk) => chunk.toolUseId === "b"))).toEqual({ n: 2 });
	});

	test("Chat keeps interleaved calls apart while their ids are pending", async () => {
		const at = (index: number, call: Record<string, unknown>) => toolDelta({ ...call, index });
		const events = await chat([
			at(0, { function: { arguments: '{"n":' } }),
			at(1, { function: { arguments: '{"n":2' } }),
			at(1, { id: "b", function: { name: "Read" } }),
			at(0, { id: "a", function: { name: "Write", arguments: "1}" } }),
			at(1, { function: { arguments: "}" } }),
			chatFinish,
		]);
		const chunks = events.flatMap((event) => event.toolUseChunk ?? []);
		for (const [id, name, n] of [
			["a", "Write", 1],
			["b", "Read", 2],
		] as const) {
			const own = chunks.filter((chunk) => chunk.toolUseId === id);
			expect(own.every((chunk) => chunk.name === name)).toBe(true);
			expect(chunkInput(own)).toEqual({ n });
		}
	});

	test("Chat never invents a call whose id or name is missing at the end", async () => {
		const nameless = await chat([
			toolDelta({ id: "nameless", function: { arguments: '{"x":1}' } }),
			chatFinish,
		]);
		// The id-only chunk is what the loop reports as a nameless tool call.
		const chunks = nameless.flatMap((event) => event.toolUseChunk ?? []);
		expect(chunks.at(-1)).toMatchObject({ toolUseId: "nameless", name: "", stop: true });
		expect(chunks.some((chunk) => chunk.name)).toBe(false);
		expect(nameless.some((event) => event.toolUses)).toBe(false);
		const idless = await chat([
			toolDelta({ function: { name: "Write", arguments: '{"x":1}' } }),
			chatFinish,
		]);
		expect(idless.some((event) => event.toolUseChunk || event.toolUses)).toBe(false);
	});

	test("Chat keeps the first id when a later delta changes it at the same index", async () => {
		const events = await chat([
			toolDelta({ id: "first", function: { name: "Write", arguments: '{"x":' } }),
			toolDelta({ id: "second", function: { name: "Read", arguments: "1}" } }),
			chatFinish,
		]);
		const chunks = events.flatMap((event) => event.toolUseChunk ?? []);
		expect(chunks.every((chunk) => chunk.toolUseId === "first" && chunk.name === "Write")).toBe(
			true,
		);
		expect(chunkInput(chunks)).toEqual({ x: 1 });
	});

	test("Chat eager completion, malformed native stop and EOF full-input fallback", async () => {
		const raw = '{"file_path":"x","content":"hi"}';
		const eager = await chat([
			{
				choices: [
					{
						delta: {
							tool_calls: [
								{ index: 0, id: "call", function: { name: "Write", arguments: raw.slice(0, -1) } },
							],
						},
					},
				],
			},
			{ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "}" } }] } }] },
			{ choices: [{ delta: {}, finish_reason: "tool_calls" }] },
		]);
		expect(eager.filter((event) => event.toolUseChunk?.stop)).toHaveLength(1);
		const invalid = await chat([
			{
				choices: [
					{
						delta: {
							tool_calls: [
								{ index: 0, id: "bad", function: { name: "Write", arguments: '{"x":}' } },
							],
						},
					},
				],
			},
			{ choices: [{ delta: {}, finish_reason: "tool_calls" }] },
		]);
		expect(invalid.filter((event) => event.toolUseChunk?.stop)).toHaveLength(1);
		const eof = await chat([
			{
				choices: [
					{
						delta: {
							tool_calls: [
								{ index: 0, id: "eof", function: { name: "Write", arguments: '{"x":' } },
							],
						},
					},
				],
			},
		]);
		expect(eof.at(-1)?.toolUses?.[0].input).toEqual({ _raw: '{"x":' });
		const emptyEof = await chat([
			{
				choices: [
					{ delta: { tool_calls: [{ index: 0, id: "empty", function: { name: "Write" } }] } },
				],
			},
		]);
		expect(emptyEof.at(-1)?.toolUses?.[0].input).toEqual({ _raw: "" });
	});

	test("compatibility Responses forwards initial and done-only snapshots without appending", async () => {
		const raw = '{"file_path":"x","content":"final"}';
		const events = await chat([
			{
				item: {
					call_id: "call",
					name: "Write",
					status: "in_progress",
					arguments: '{"content":"draft',
				},
			},
			{ item: { call_id: "call", name: "Write", status: "completed", arguments: raw } },
			{ item: { call_id: "only", name: "Write", status: "completed", arguments: raw } },
			{
				response: {
					status: "completed",
					output: [{ type: "function_call", call_id: "snapshot", name: "Write", arguments: raw }],
				},
			},
		]);
		expect(events[0].toolUseChunk?.input).toBe('{"content":"draft');
		expect(
			events.filter((event) => event.toolUseChunk?.stop).map((event) => event.toolUseChunk),
		).toEqual([
			{ toolUseId: "call", name: "Write", stop: true, finalInput: raw, outputIndex: undefined },
			{ toolUseId: "only", name: "Write", stop: true, finalInput: raw, outputIndex: undefined },
			{ toolUseId: "snapshot", name: "Write", stop: true, finalInput: raw, outputIndex: 0 },
		]);
	});
});
