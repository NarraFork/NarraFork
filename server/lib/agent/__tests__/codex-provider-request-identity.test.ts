import { describe, expect, test } from "bun:test";
import { CodexProvider } from "../codex-provider";
import {
	applyCodexIdentityHeaders,
	type CodexRequestLineage,
	createCodexRequestIdentity,
} from "../codex-request";
import { buildHandshakeHeaders } from "../codex-websocket";
import type { ChatParams } from "../provider";

function capture(identity: {
	conversationId: string;
	turnId: string;
	rootTurnId?: string;
	promptCacheKey?: string;
	codexLineage?: CodexRequestLineage;
}) {
	const params: ChatParams = {
		...identity,
		content: "continue",
		model: "codex:gpt-5.5",
		cwd: ".",
		history: [],
		tools: [],
		toolResults: [],
		signal: new AbortController().signal,
	};
	const provider = new CodexProvider({ useWebSocket: true });
	const request = (
		provider as unknown as {
			buildResponsesWebSocketRequest(params: ChatParams): Record<string, unknown>;
		}
	).buildResponsesWebSocketRequest(params);
	const requestIdentity = createCodexRequestIdentity(params.conversationId, "installation-test", {
		...identity,
		lineage: identity.codexLineage,
	});
	const extraHeaders: Record<string, string> = {};
	applyCodexIdentityHeaders(extraHeaders, requestIdentity);
	const headers = buildHandshakeHeaders({
		baseUrl: "https://chatgpt.com/backend-api/codex",
		apiKey: "test-token",
		sessionKey: params.conversationId,
		conversationId: params.conversationId,
		credentialId: "credential-test",
		model: params.model,
		request: request as never,
		signal: params.signal,
		extraHeaders,
		turnMetadata: requestIdentity.turnMetadata,
	});
	return { request, headers };
}

describe("CodexProvider WebSocket request identity", () => {
	test("keeps a spawned subagent in the root session with its own thread", () => {
		const { request, headers } = capture({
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
		const metadata = request.client_metadata as Record<string, string>;
		const turn = JSON.parse(headers["x-codex-turn-metadata"] as string);

		expect(headers["session-id"]).toBe("root-session");
		expect(headers["thread-id"]).toBe("child-thread");
		expect(headers["x-client-request-id"]).toBe("child-thread");
		expect(headers["x-openai-subagent"]).toBe("collab_spawn");
		expect(headers["x-codex-parent-thread-id"]).toBe("parent-thread");
		expect(request.prompt_cache_key).toBe("root-session");
		expect(request.store).toBe(false);
		expect(request).not.toHaveProperty("previous_response_id");
		expect(metadata.session_id).toBe("root-session");
		expect(metadata.thread_id).toBe("child-thread");
		expect(turn).toMatchObject({
			session_id: "root-session",
			thread_id: "child-thread",
			turn_id: "child-turn",
			parent_turn_id: "parent-turn",
			root_turn_id: "root-turn",
			subagent_kind: "thread_spawn",
			thread_source: "subagent",
			agent_name: "/root/worker",
		});
	});

	test("keeps an aside's own body identity while sharing host routing", () => {
		const { request, headers } = capture({
			conversationId: "aside-thread",
			turnId: "aside-turn",
			promptCacheKey: "host-session",
			codexLineage: { kind: "side", forkedFromThreadId: "host-thread" },
		});
		const metadata = request.client_metadata as Record<string, string>;
		const turn = JSON.parse(headers["x-codex-turn-metadata"] as string);

		expect(headers["session-id"]).toBe("host-session");
		expect(headers["thread-id"]).toBe("aside-thread");
		expect(headers["x-openai-subagent"]).toBeUndefined();
		expect(headers["x-codex-parent-thread-id"]).toBeUndefined();
		expect(request.prompt_cache_key).toBe("host-session");
		expect(metadata.session_id).toBe("aside-thread");
		expect(metadata.thread_id).toBe("aside-thread");
		expect(turn).toMatchObject({
			session_id: "aside-thread",
			thread_id: "aside-thread",
			turn_id: "aside-turn",
			root_turn_id: "aside-turn",
			forked_from_thread_id: "host-thread",
			thread_source: "tui_side_chat",
		});
	});
});
