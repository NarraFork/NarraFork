/**
 * The stable Codex Responses body contract is shared by three transports: the
 * HTTP chat path, the Responses WebSocket path, and the one-shot utility calls
 * (title generation and friends). Each of those used to hand-roll its own body,
 * so a relay that fingerprints request shape saw a different client per path.
 * Lock the contract here so the shared helper cannot drift back apart.
 */
import { describe, expect, test } from "bun:test";
import {
	applyCodexIdentityHeaders,
	applyCodexStableRequestFields,
	type CodexRequestIdentity,
	createCodexRequestIdentity,
	deriveCodexWindowId,
} from "../codex-request";

function readTurnMetadata(identity: CodexRequestIdentity): Record<string, string> {
	if (!identity.turnMetadata) throw new Error("Expected turn metadata");
	return JSON.parse(identity.turnMetadata) as Record<string, string>;
}

describe("createCodexRequestIdentity", () => {
	test("correlates session/thread ids to one conversation id", () => {
		const identity = createCodexRequestIdentity("conv-1");

		expect(identity.conversationId).toBe("conv-1");
		expect(identity.clientMetadata.session_id).toBe("conv-1");
		expect(identity.clientMetadata.thread_id).toBe("conv-1");
	});

	test("derives a conversation-stable window id in UUID shape", () => {
		const identity = createCodexRequestIdentity("conv-1");
		const again = createCodexRequestIdentity("conv-1");
		const other = createCodexRequestIdentity("conv-2");

		expect(identity.clientMetadata["x-codex-window-id"]).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
		// Rebuilt identities for one conversation must agree on the window.
		expect(again.clientMetadata["x-codex-window-id"]).toBe(
			identity.clientMetadata["x-codex-window-id"],
		);
		expect(other.clientMetadata["x-codex-window-id"]).not.toBe(
			identity.clientMetadata["x-codex-window-id"],
		);
		expect(identity.clientMetadata["x-codex-window-id"]).toBe(deriveCodexWindowId("conv-1"));
	});

	test("carries the persisted installation id, not a per-call value", () => {
		const first = createCodexRequestIdentity("conv-1");
		const second = createCodexRequestIdentity("conv-2");

		expect(first.clientMetadata["x-codex-installation-id"]).toBeTruthy();
		expect(second.clientMetadata["x-codex-installation-id"]).toBe(
			first.clientMetadata["x-codex-installation-id"],
		);
	});

	test("mints a conversation id when the caller has none (utility paths)", () => {
		const first = createCodexRequestIdentity();
		const second = createCodexRequestIdentity();

		expect(first.conversationId).toBeTruthy();
		expect(second.conversationId).not.toBe(first.conversationId);
		// A minted id must still be internally correlated.
		expect(first.clientMetadata.thread_id).toBe(first.conversationId);
	});
	test("builds minimal main-turn metadata and synchronizes originator", () => {
		const identity = createCodexRequestIdentity("conv-main", "install-main", {
			turnId: "turn-main",
			promptCacheKey: "root-session",
			originator: "codex-tui",
		});

		expect(identity.sessionId).toBe("root-session");
		expect(identity.threadId).toBe("conv-main");
		expect(identity.clientMetadata.session_id).toBe("root-session");
		expect(identity.clientMetadata.thread_id).toBe("conv-main");
		expect(identity.clientMetadata.originator).toBe("codex-tui");
		expect(identity.clientMetadata.turn_id).toBe("turn-main");
		expect(identity.clientMetadata.root_turn_id).toBe("turn-main");
		expect(readTurnMetadata(identity)).toEqual({
			installation_id: "install-main",
			session_id: "root-session",
			thread_id: "conv-main",
			turn_id: "turn-main",
			window_id: deriveCodexWindowId("conv-main"),
			request_kind: "turn",
			root_turn_id: "turn-main",
		});
		expect(identity.clientMetadata["x-codex-turn-metadata"]).toBe(identity.turnMetadata);
	});

	test("projects subagent lineage into body metadata without losing the root session", () => {
		const identity = createCodexRequestIdentity("child-thread", "install-1", {
			turnId: "child-turn",
			rootTurnId: "root-turn",
			promptCacheKey: "root-session",
			lineage: {
				kind: "subagent",
				parentThreadId: "parent-thread",
				parentTurnId: "parent-turn",
				rootTurnId: "root-turn",
				agentName: "parent/child",
			},
		});

		expect(identity.sessionId).toBe("root-session");
		expect(identity.clientMetadata.session_id).toBe("root-session");
		expect(identity.clientMetadata.turn_id).toBe("child-turn");
		expect(identity.clientMetadata.parent_turn_id).toBe("parent-turn");
		expect(identity.clientMetadata.root_turn_id).toBe("root-turn");
		expect(identity.clientMetadata["x-openai-subagent"]).toBe("collab_spawn");
		expect(identity.clientMetadata["x-codex-parent-thread-id"]).toBe("parent-thread");
		expect(readTurnMetadata(identity)).toEqual({
			installation_id: "install-1",
			session_id: "root-session",
			thread_id: "child-thread",
			agent_name: "parent/child",
			turn_id: "child-turn",
			window_id: deriveCodexWindowId("child-thread"),
			request_kind: "turn",
			parent_thread_id: "parent-thread",
			parent_turn_id: "parent-turn",
			root_turn_id: "root-turn",
			subagent_kind: "thread_spawn",
			thread_source: "subagent",
		});
	});

	test("keeps a side chat's body session on its own thread", () => {
		const identity = createCodexRequestIdentity("side-thread", "install-1", {
			turnId: "side-turn",
			promptCacheKey: "host-session",
			lineage: {
				kind: "side",
				forkedFromThreadId: "host-thread",
				agentName: "host/side",
			},
		});

		expect(identity.sessionId).toBe("host-session");
		expect(identity.clientMetadata.session_id).toBe("side-thread");
		expect(identity.clientMetadata.turn_id).toBe("side-turn");
		expect(identity.clientMetadata.root_turn_id).toBe("side-turn");
		expect(identity.clientMetadata["x-openai-subagent"]).toBeUndefined();
		expect(identity.clientMetadata["x-codex-parent-thread-id"]).toBeUndefined();
		expect(readTurnMetadata(identity)).toEqual({
			installation_id: "install-1",
			session_id: "side-thread",
			thread_id: "side-thread",
			agent_name: "host/side",
			turn_id: "side-turn",
			window_id: deriveCodexWindowId("side-thread"),
			request_kind: "turn",
			root_turn_id: "side-turn",
			forked_from_thread_id: "host-thread",
			thread_source: "tui_side_chat",
		});
	});

	test("does not invent turn metadata for utility requests", () => {
		const identity = createCodexRequestIdentity("utility-thread", "install-1", {
			promptCacheKey: "utility-cache",
		});

		expect(identity.sessionId).toBe("utility-cache");
		expect(identity.turnMetadata).toBeUndefined();
		expect(identity.clientMetadata.turn_id).toBeUndefined();
		expect(identity.clientMetadata.root_turn_id).toBeUndefined();
		expect(identity.clientMetadata["x-codex-turn-metadata"]).toBeUndefined();
	});

	test("bounds turn metadata and replaces non-ASCII values without breaking JSON", () => {
		const identity = createCodexRequestIdentity("side-中文", "install-1", {
			turnId: `turn-${"x".repeat(5000)}`,
			lineage: {
				kind: "side",
				forkedFromThreadId: "host-来源",
				agentName: `agent-子-${"z".repeat(5000)}`,
			},
		});

		expect(identity.turnMetadata).toBeDefined();
		expect(identity.turnMetadata?.length).toBeLessThanOrEqual(4096);
		expect(identity.turnMetadata).toMatch(/^[\x20-\x7E]+$/);
		const metadata = readTurnMetadata(identity);
		expect(metadata.agent_name).not.toContain("子");
		for (const forbidden of ["sandbox", "workspace", "git", "tools", "timestamp", "turn_start"]) {
			expect(metadata[forbidden]).toBeUndefined();
		}
	});
});

describe("applyCodexIdentityHeaders", () => {
	test("authoritatively replaces managed names without touching other headers", () => {
		const identity = createCodexRequestIdentity("conv-1", "install-1", {
			turnId: "turn-1",
			promptCacheKey: "root-1",
		});
		const headers: Record<string, string> = {
			Authorization: "Bearer keep",
			"User-Agent": "keep/1.0",
			originator: "custom-originator",
			"X-Extra": "keep",
			"X-Codex-Installation-Id": "operator-value",
			"Session-Id": "wrong-session",
			"THREAD-ID": "wrong-thread",
			"X-Client-Request-Id": "wrong-request",
			"X-Codex-Window-Id": "wrong-window",
			"X-Codex-Parent-Thread-Id": "stale-parent",
			"X-OpenAI-Subagent": "stale-subagent",
			"X-Codex-Turn-Metadata": "stale-metadata",
		};

		applyCodexIdentityHeaders(headers, identity);

		expect(headers).toEqual({
			Authorization: "Bearer keep",
			"User-Agent": "keep/1.0",
			originator: "custom-originator",
			"X-Extra": "keep",
			"X-Codex-Installation-Id": "operator-value",
			"session-id": "root-1",
			"thread-id": "conv-1",
			"x-client-request-id": "conv-1",
			"x-codex-window-id": deriveCodexWindowId("conv-1"),
			"x-codex-turn-metadata": identity.turnMetadata ?? "",
		});
	});

	test("adds only the subagent headers and keeps their turn blob identical to the body", () => {
		const identity = createCodexRequestIdentity("child-thread", "install-1", {
			turnId: "child-turn",
			rootTurnId: "root-turn",
			promptCacheKey: "root-session",
			lineage: {
				kind: "subagent",
				parentThreadId: "parent-thread",
				parentTurnId: "parent-turn",
				agentName: "child",
			},
		});
		const headers: Record<string, string> = {
			"session-id": "wrong",
			"x-codex-parent-thread-id": "wrong",
			"x-openai-subagent": "wrong",
		};

		applyCodexIdentityHeaders(headers, identity);

		expect(headers["session-id"]).toBe("root-session");
		expect(headers["thread-id"]).toBe("child-thread");
		expect(headers["x-client-request-id"]).toBe("child-thread");
		expect(headers["x-openai-subagent"]).toBe("collab_spawn");
		expect(headers["x-codex-parent-thread-id"]).toBe("parent-thread");
		expect(headers["x-codex-turn-metadata"]).toBe(
			identity.clientMetadata["x-codex-turn-metadata"] ?? "",
		);
	});

	test("removes stale subagent/parent headers for a side chat", () => {
		const identity = createCodexRequestIdentity("side-thread", "install-1", {
			turnId: "side-turn",
			promptCacheKey: "host-session",
			lineage: { kind: "side", forkedFromThreadId: "host-thread" },
		});
		const headers: Record<string, string> = {
			"x-openai-subagent": "collab_spawn",
			"x-codex-parent-thread-id": "parent-thread",
		};

		applyCodexIdentityHeaders(headers, identity);

		expect(headers["session-id"]).toBe("host-session");
		expect(headers["thread-id"]).toBe("side-thread");
		expect(headers["x-openai-subagent"]).toBeUndefined();
		expect(headers["x-codex-parent-thread-id"]).toBeUndefined();
	});
});

describe("applyCodexStableRequestFields", () => {
	test("applies the full stable field set", () => {
		const body: Record<string, unknown> = {
			model: "gpt-5.3-codex",
			stream: true,
			store: false,
		};

		applyCodexStableRequestFields(body, {
			identity: createCodexRequestIdentity("conv-1"),
			reasoningEffort: "high",
		});

		expect(body.prompt_cache_key).toBe("conv-1");
		expect(body.store).toBe(false);
		expect(body.tool_choice).toBe("auto");
		// Parallel tool calls must stay enabled: `false` is a responses-lite-only
		// field, and NarraFork does not send the lite header.
		expect(body.parallel_tool_calls).toBe(true);
		// context is a responses-lite-only field; the non-lite contract omits it.
		expect(body.reasoning).toEqual({ effort: "high", summary: "auto" });
		expect(body.include).toEqual(["reasoning.encrypted_content"]);
		expect(body.text).toEqual({ verbosity: "low" });
	});

	test("keeps prompt_cache_key and client_metadata pointing at the same conversation", () => {
		const body: Record<string, unknown> = {};

		applyCodexStableRequestFields(body, {
			identity: createCodexRequestIdentity("conv-abc"),
			reasoningEffort: "medium",
		});

		const clientMetadata = body.client_metadata as Record<string, string>;
		expect(clientMetadata.session_id).toBe("conv-abc");
		expect(clientMetadata.thread_id).toBe("conv-abc");
		expect(body.prompt_cache_key).toBe(clientMetadata.session_id);
	});

	test("uses identity.sessionId for cache routing while preserving a side body session", () => {
		const identity = createCodexRequestIdentity("side-thread", "install-1", {
			promptCacheKey: "host-session",
			lineage: { kind: "side", forkedFromThreadId: "host-thread" },
		});
		const body: Record<string, unknown> = { store: false };

		applyCodexStableRequestFields(body, { identity });

		expect(body.prompt_cache_key).toBe("host-session");
		expect(body.client_metadata).toBe(identity.clientMetadata);
		expect(identity.clientMetadata.session_id).toBe("side-thread");
		expect(body.store).toBe(false);
	});

	test("preserves caller-owned fields and overwrites only the stable contract", () => {
		const body: Record<string, unknown> = {
			model: "gpt-5.3-codex",
			instructions: "caller instructions",
			input: [{ role: "user", content: "hi" }],
			// A stray caller value that the contract must normalize away.
			parallel_tool_calls: false,
		};

		applyCodexStableRequestFields(body, {
			identity: createCodexRequestIdentity("conv-1"),
			reasoningEffort: "low",
		});

		expect(body.model).toBe("gpt-5.3-codex");
		expect(body.instructions).toBe("caller instructions");
		expect(body.input).toEqual([{ role: "user", content: "hi" }]);
		expect(body.parallel_tool_calls).toBe(true);
	});

	test("keeps utility bodies free of per-turn tracking fields", () => {
		const body: Record<string, unknown> = {};

		applyCodexStableRequestFields(body, {
			identity: createCodexRequestIdentity("conv-1"),
			reasoningEffort: "none",
		});

		expect(body.turn_metadata).toBeUndefined();
		expect(
			(body.client_metadata as Record<string, string>)["x-codex-turn-metadata"],
		).toBeUndefined();
		expect(body.window_id).toBeUndefined();
		expect(body.sandbox).toBeUndefined();
		expect(body.workspace).toBeUndefined();
	});
});
