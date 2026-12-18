import { afterEach, describe, expect, test } from "bun:test";
import { setNugCachedModels } from "../../nug-model-cache";
import type { CodexRequestLineage } from "../codex-request";
import { NugProvider } from "../nug-provider";
import type { ChatParams } from "../provider";

type Captured = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

let sequence = 0;
const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

async function capture(identity: {
	conversationId: string;
	turnId: string;
	rootTurnId?: string;
	promptCacheKey?: string;
	codexLineage?: CodexRequestLineage;
}): Promise<Captured> {
	const id = `nug-codex-identity-${sequence++}`;
	setNugCachedModels(id, [
		{
			id: "codex-channel:gpt-test",
			channel: "codex-channel",
			channelType: "codex",
			model: "gpt-test",
		},
	]);
	const provider = new NugProvider({
		id,
		name: "NUG Codex identity test",
		prefix: "nug",
		apiKey: "test-key",
		baseUrl: "https://gateway.example.test",
		defaultModel: "codex-channel:gpt-test",
	});
	let captured: Captured | undefined;
	globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
		const headers: Record<string, string> = {};
		new Headers(init?.headers).forEach((value, key) => {
			headers[key.toLowerCase()] = value;
		});
		captured = {
			url: String(input),
			headers,
			body: JSON.parse(String(init?.body ?? "{}")),
		};
		return new Response('data: {"type":"response.completed","response":{"output":[]}}\n\n', {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		// biome-ignore lint/suspicious/noExplicitAny: fetch stub
	}) as any;
	const params: ChatParams = {
		...identity,
		content: "continue",
		model: "nug:codex-channel:gpt-test",
		cwd: ".",
		history: [],
		tools: [],
		toolResults: [],
		signal: new AbortController().signal,
	};
	for await (const _event of provider.chat(params)) {
		// Drain the mocked response.
	}
	if (!captured) throw new Error("NUG request was not captured");
	return captured;
}

describe("NUG Codex request identity", () => {
	test("delegates subagent lineage without losing the root session", async () => {
		const req = await capture({
			conversationId: "child-thread",
			turnId: "child-turn",
			rootTurnId: "root-turn",
			codexLineage: {
				kind: "subagent",
				sessionId: "root-session",
				parentThreadId: "parent-thread",
				parentTurnId: "parent-turn",
				rootTurnId: "root-turn",
				agentName: "/root/worker",
			},
		});
		const metadata = req.body.client_metadata as Record<string, string>;
		const turn = JSON.parse(req.headers["x-codex-turn-metadata"] as string);

		expect(req.url).toBe("https://gateway.example.test/v1/responses");
		expect(req.headers["session-id"]).toBe("root-session");
		expect(req.headers["thread-id"]).toBe("child-thread");
		expect(req.headers["x-openai-subagent"]).toBe("collab_spawn");
		expect(req.headers["x-codex-parent-thread-id"]).toBe("parent-thread");
		expect(req.body.prompt_cache_key).toBe("root-session");
		expect(metadata.session_id).toBe("root-session");
		expect(metadata.thread_id).toBe("child-thread");
		expect(turn).toMatchObject({
			turn_id: "child-turn",
			root_turn_id: "root-turn",
			parent_turn_id: "parent-turn",
			subagent_kind: "thread_spawn",
			thread_source: "subagent",
		});
		expect(req.body).not.toHaveProperty("previous_response_id");
	});

	test("keeps an aside's own body identity while sharing host routing", async () => {
		const req = await capture({
			conversationId: "aside-thread",
			turnId: "aside-turn",
			promptCacheKey: "host-session",
			codexLineage: { kind: "side", forkedFromThreadId: "host-thread" },
		});
		const metadata = req.body.client_metadata as Record<string, string>;
		const turn = JSON.parse(req.headers["x-codex-turn-metadata"] as string);

		expect(req.headers["session-id"]).toBe("host-session");
		expect(req.headers["thread-id"]).toBe("aside-thread");
		expect(req.headers["x-openai-subagent"]).toBeUndefined();
		expect(req.headers["x-codex-parent-thread-id"]).toBeUndefined();
		expect(metadata.session_id).toBe("aside-thread");
		expect(metadata.thread_id).toBe("aside-thread");
		expect(turn).toMatchObject({
			session_id: "aside-thread",
			thread_id: "aside-thread",
			forked_from_thread_id: "host-thread",
			thread_source: "tui_side_chat",
		});
		expect(req.body).not.toHaveProperty("previous_response_id");
	});
});
