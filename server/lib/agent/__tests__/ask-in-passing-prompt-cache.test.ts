/**
 * An ask-in-passing aside is a forked session that replays its host's prefix and
 * appends one question. The host's prefix is cached under the host's prompt cache key,
 * so the aside must send that key (and the same prefix) to read the cache, while its
 * wire session (session-id, thread-id, client_metadata) stays its own: sharing the
 * session would chain it to the host's upstream session state.
 *
 * Observed before the fix: an aside on a ~468K-token session read 4K from cache while
 * the host's next request read 467K, because the aside sent its own fresh key.
 */
import { describe, expect, test } from "bun:test";
import { OpenAIProvider } from "../openai-provider";
import type { ChatParams } from "../provider";

type Captured = { headers: Record<string, string>; body: Record<string, unknown> };

async function capture(
	apiMode: "codex" | "responses" | "completions",
	params: Pick<ChatParams, "conversationId" | "promptCacheKey" | "history" | "content">,
): Promise<Captured> {
	const provider = new OpenAIProvider({
		id: "nug-test",
		name: "NUG",
		prefix: "nugtest",
		apiKey: "sk-test-key",
		baseUrl: "https://nug.invalid/v1",
		defaultModel: "gpt-5.3-codex",
		apiMode,
		...(apiMode === "codex" ? { codexWebSocket: false } : {}),
		// biome-ignore lint/suspicious/noExplicitAny: test config subset
	} as any);
	let captured: Captured | undefined;
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
		const headers: Record<string, string> = {};
		new Headers(init?.headers).forEach((value, key) => {
			headers[key.toLowerCase()] = value;
		});
		captured = { headers, body: JSON.parse(String(init?.body ?? "{}")) };
		const sse =
			apiMode === "completions"
				? 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
				: 'data: {"type":"response.completed","response":{"output":[]}}\n\n';
		return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		// biome-ignore lint/suspicious/noExplicitAny: fetch stub
	}) as any;
	try {
		for await (const _event of provider.chat({
			...params,
			model: "nugtest:gpt-5.3-codex",
			cwd: "/workspace",
			tools: [
				{
					type: "function",
					name: "Read",
					description: "Read a file",
					parameters: { type: "object", properties: {} },
				},
			],
			toolResults: [],
			signal: new AbortController().signal,
			reasoningEffort: "high",
		})) {
			// Drain so the request completes.
		}
	} finally {
		globalThis.fetch = realFetch;
	}
	if (!captured) throw new Error("no request captured");
	return captured;
}

const hostHistory = [
	{ role: "system", content: "Host system prompt" },
	{ role: "user", content: "Fix the build" },
	{ role: "assistant", content: "Fixed it by fusing the two passes." },
];

describe("an aside reads its host's prompt cache", () => {
	test("Codex (the NUG codex channel): same cache key and prefix, own wire session", async () => {
		const host = await capture("codex", {
			conversationId: "host-conversation",
			history: hostHistory,
			content: "Verify the fix",
		});
		const aside = await capture("codex", {
			conversationId: "aside-conversation",
			promptCacheKey: "host-conversation",
			history: hostHistory,
			content: "What does fusing mean here?",
		});

		expect(aside.body.prompt_cache_key).toBe("host-conversation");
		expect(aside.body.prompt_cache_key).toBe(host.body.prompt_cache_key);
		// Everything the cache matches on before the new question is identical.
		expect(aside.body.tools).toEqual(host.body.tools);
		expect(aside.body.instructions).toEqual(host.body.instructions);
		expect(aside.body.reasoning).toEqual(host.body.reasoning);
		const hostInput = host.body.input as unknown[];
		const asideInput = aside.body.input as unknown[];
		expect(asideInput.slice(0, hostInput.length - 1)).toEqual(hostInput.slice(0, -1));

		// The session identity is the aside's own.
		expect(aside.headers["session-id"]).toBe("aside-conversation");
		expect(aside.headers["thread-id"]).toBe("aside-conversation");
		const metadata = aside.body.client_metadata as Record<string, string>;
		expect(metadata.session_id).toBe("aside-conversation");
		expect(metadata.thread_id).toBe("aside-conversation");
		expect(metadata["x-codex-window-id"]).not.toBe(
			(host.body.client_metadata as Record<string, string>)["x-codex-window-id"],
		);
	});

	test.each([
		"responses",
		"completions",
	] as const)("%s relays route by the borrowed key", async (apiMode) => {
		const aside = await capture(apiMode, {
			conversationId: "aside-conversation",
			promptCacheKey: "host-conversation",
			history: hostHistory,
			content: "What does fusing mean here?",
		});
		expect(aside.body.prompt_cache_key).toBe("host-conversation");
	});

	test("without a borrowed key the conversation is its own cache key", async () => {
		const host = await capture("codex", {
			conversationId: "host-conversation",
			history: hostHistory,
			content: "Verify the fix",
		});
		expect(host.body.prompt_cache_key).toBe("host-conversation");
	});
});
