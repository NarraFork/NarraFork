/**
 * Relays that turn a model's `reasoning_content` into `summary_text` send no
 * `encrypted_content`. Replayed as assistant text, that thinking looks like part of the
 * model's answers and the model goes on thinking there; it has to come back as reasoning,
 * except on upstreams that refuse such items.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { OpenAIProviderConfig } from "../../settings";
import { LoopTranscript } from "../loop-transcript";
import { OpenAIProvider } from "../openai-provider";
import { resetReasoningSummaryMemory } from "../reasoning-summary-fallback";
import type { ContentBlock } from "../types";
import { resetUnsupportedParameterMemory } from "../unsupported-parameter-fallback";

type Item = { type?: string; role?: string; content?: unknown; summary?: unknown };
type Reply = { status: number; message: string } | { streamError: string } | undefined;

let requests: Array<{ input: Item[] } & Record<string, unknown>> = [];
let reply: (input: Item[], attempt: number) => Reply = () => undefined;
const upstream = Bun.serve({
	port: 0,
	async fetch(request) {
		const body = (await request.json()) as (typeof requests)[number];
		requests.push(body);
		const refusal = reply(body.input, requests.length);
		if (refusal && "status" in refusal)
			return Response.json({ error: { message: refusal.message } }, { status: refusal.status });
		const events = refusal
			? [{ type: "error", error: { message: refusal.streamError } }]
			: [
					{ type: "response.output_text.delta", item_id: "msg", output_index: 0, delta: "ok" },
					{ type: "response.completed", response: { id: "r", status: "completed", output: [] } },
				];
		return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
			headers: { "content-type": "text/event-stream" },
		});
	},
});
afterAll(() => upstream.stop(true));

beforeEach(() => {
	requests = [];
	reply = () => undefined;
	resetReasoningSummaryMemory();
	resetUnsupportedParameterMemory();
});

/** Settings store every custom Responses provider as `codex` mode. */
function relay(overrides: Partial<OpenAIProviderConfig> = {}) {
	return new OpenAIProvider({
		id: "relay",
		name: "relay",
		prefix: "relay",
		apiKey: "test",
		baseUrl: `http://127.0.0.1:${upstream.port}/v1`,
		defaultModel: "deepseek-v4.1-flash",
		apiMode: "codex",
		codexWebSocket: false,
		...overrides,
	});
}

function thinking(summary: string[] | undefined, source = "relay", itemId = "rs_1"): ContentBlock {
	return {
		type: "reasoning",
		text: (summary ?? ["thought"]).join("\n\n"),
		providerMetadata: {
			signatureSource: source,
			openai: {
				itemId,
				textFormat: "summary_text",
				...(summary
					? {
							reasoningContent: [],
							reasoningSummary: summary.map((text) => ({ type: "summary_text" as const, text })),
						}
					: {}),
			},
		},
	};
}

/** One step that thought, called a tool and got its result: what the next request replays. */
async function buildHistory(provider: OpenAIProvider, block: ContentBlock, model: string) {
	const transcript = new LoopTranscript();
	transcript.appendStep([
		block,
		{ type: "tool_use", toolUseId: "call_1", name: "Read", input: { file_path: "a.txt" } },
	]);
	transcript.settleTool("call_1", { output: "file" });
	return (await provider.buildHistory(transcript.rows, model)).history as Item[];
}

async function send(provider: OpenAIProvider, block: ContentBlock, model = "deepseek-v4.1-flash") {
	const history = await buildHistory(provider, block, model);
	const errors: string[] = [];
	for await (const event of provider.chat({
		history,
		toolResults: [],
		content: "",
		tools: [],
		model: `relay:${model}`,
		signal: new AbortController().signal,
	} as unknown as Parameters<OpenAIProvider["chat"]>[0]))
		if (event.invalidState) errors.push(event.invalidState.message);
	return errors;
}

const asText = (text: string) => ({ role: "assistant", content: [{ type: "output_text", text }] });
/** What request `index` replayed, without the leading instructions. */
const conversation = (index: number) =>
	requests[index]!.input.filter((item) => item.role !== "developer");
const hasReasoning = (input: Item[]) => input.some((item) => item.type === "reasoning");

describe("uncredentialed reasoning summaries", () => {
	for (const apiMode of ["codex", "responses"] as const) {
		test(`return as a reasoning item with their own parts in ${apiMode} mode`, async () => {
			await send(relay({ apiMode }), thinking(["first", "second"]));
			const items = conversation(0);
			expect(items.map((item) => item.type ?? item.role)).toEqual([
				"reasoning",
				"function_call",
				"function_call_output",
			]);
			expect<unknown>(items[0]).toEqual({
				type: "reasoning",
				id: "rs_1",
				summary: [
					{ type: "summary_text", text: "first" },
					{ type: "summary_text", text: "second" },
				],
			});
		});
	}

	test("stored before replay snapshots existed still return as reasoning", async () => {
		await send(relay(), thinking(undefined, "relay", ""));
		expect<unknown>(conversation(0)[0]).toEqual({
			type: "reasoning",
			summary: [{ type: "summary_text", text: "thought" }],
		});
	});

	test("stay text for OpenAI, the Codex WebSocket and history from another upstream", async () => {
		const model = "deepseek-v4.1-flash";
		for (const [provider, source] of [
			[relay({ baseUrl: "https://api.openai.com/v1" }), "relay"],
			[relay({ codexWebSocket: true }), "relay"],
			[relay(), "another-provider"],
		] as const) {
			const history = await buildHistory(provider, thinking(["thought"], source), model);
			expect<unknown>(history[0]).toEqual(asText("thought"));
		}
	});

	test("are still dropped for credential-bound models", async () => {
		const history = await buildHistory(relay(), thinking(["thought"]), "gpt-5");
		expect(history.map((item) => item.type)).toEqual(["function_call", "function_call_output"]);
	});
});

describe("upstreams that refuse replayed summaries", () => {
	for (const [name, refusal] of [
		["names the item", { status: 404, message: "Item with id 'rs_1' not found." }],
		["hides the reason", { status: 400, message: "bad request" }],
		["fails to convert it", { status: 500, message: "missing reasoning.encrypted_content" }],
		["reports it in the stream", { streamError: "reasoning item needs encrypted_content" }],
	] as const) {
		test(`get them as text when the upstream ${name}, once per model`, async () => {
			reply = (input) => (hasReasoning(input) ? refusal : undefined);
			expect(await send(relay(), thinking(["a", "b"]))).toEqual([]);
			expect(requests).toHaveLength(2);
			expect<unknown>(conversation(1)[0]).toEqual(asText("a\n\nb"));
			expect(conversation(1).slice(1)).toEqual(conversation(0).slice(1));

			await send(relay(), thinking(["c"]));
			expect(requests).toHaveLength(3);
			expect<unknown>(conversation(2)[0]).toEqual(asText("c"));
		});
	}

	test("an unrelated failure is reported and teaches nothing", async () => {
		reply = () => ({ status: 400, message: "context length exceeded" });
		await expect(send(relay(), thinking(["thought"]))).rejects.toThrow("context length exceeded");
		expect(requests).toHaveLength(2);

		reply = () => undefined;
		await send(relay(), thinking(["thought"]));
		expect(hasReasoning(requests[2]!.input)).toBe(true);
	});

	test("rate limits and server errors are not retried here", async () => {
		for (const status of [401, 429, 503]) {
			requests = [];
			reply = () => ({ status, message: "try later" });
			await expect(send(relay(), thinking(["thought"]))).rejects.toThrow("try later");
			expect(requests).toHaveLength(1);
		}
	});

	test("an encrypted item is never turned into text", async () => {
		reply = () => ({ status: 400, message: "bad request" });
		const block = thinking(["thought"]) as Extract<ContentBlock, { type: "reasoning" }>;
		block.providerMetadata!.openai!.reasoningEncryptedContent = "opaque";
		await expect(send(relay(), block)).rejects.toThrow("bad request");
		expect(requests).toHaveLength(1);
	});
});
