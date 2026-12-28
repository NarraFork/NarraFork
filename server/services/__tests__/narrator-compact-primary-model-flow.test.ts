/**
 * narrator-compact-primary-model-flow.test.ts — runCustomCompact choosing the cached
 * primary-model prefix: boundary compaction uses it, the session's current model and
 * summary gate it, and its failures fall back to the summary model with the summary
 * model's own, untouched retry budget.
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { DEFAULT_CONTEXT_THRESHOLDS } from "@shared/context-thresholds";
import { FOLLOW_PARENT_MODEL } from "@shared/model-inheritance";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { narratorMessages, narrators } from "../../db/schema";
import { estimateTokens } from "../../lib/agent/estimate-tokens";
import { closeRuntimeTestDb, getRuntimeTestDb } from "./agent-runtime-test-database";

const fixture = getRuntimeTestDb();
await fixture.ready;
const { db, sqlite } = fixture;
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDbModule, db, sqlite }));

const realNarratorWs = { ...(await import("../../websocket/narrator-ws")) };
mock.module("../../websocket/narrator-ws", () => ({
	...realNarratorWs,
	broadcastToNarrator: () => {},
}));

const { runCustomCompact } = await import("../narrator-compact");
const { narratorService } = await import("../narrator-service");
const { narratorContext } = await import("../narrator-context");
const { settings, resolveEffectiveModel } = await import("../../lib/settings");
const cachedPrefix = await import("../../lib/agent/cached-prefix-fork");
type ChatParams = import("../../lib/agent/provider").ChatParams;
type ProviderAdapter = import("../../lib/agent/provider").ProviderAdapter;

const narratorId = "n-primary-compact-flow";
const narratorModel = "anthropic:claude-haiku-4-5";
const original = {
	compactUsePrimaryModel: settings.agent.compactUsePrimaryModel,
	compactMaxRetries: settings.agent.compactMaxRetries,
	summaryModel: settings.agent.summaryModel,
};

function adapter(behaviour: { fail?: Error; onChat?: (params: ChatParams) => void }) {
	return {
		formatTools: () => [],
		buildHistory: async () => ({ history: [] }),
		injectSystemPrompt: () => {},
		generate: async () => "",
		generateWithMeta: async () => ({ text: "" }),
		generateWithHistory: async () => "",
		async *chat(params: ChatParams) {
			behaviour.onChat?.(params);
			if (behaviour.fail) throw behaviour.fail;
			yield { text: "Primary-model summary of the older turns." };
		},
	} satisfies ProviderAdapter;
}

function rememberAnchor(
	behaviour: Parameters<typeof adapter>[0],
	overrides: { model?: string; contextSummary?: string | null; lastMessageId?: string | null } = {},
) {
	return cachedPrefix.rememberCachedPrefixAnchor(
		narratorId,
		adapter(behaviour),
		{
			model: overrides.model ?? resolveEffectiveModel(narratorModel),
			conversationId: "conv-primary-flow",
			stickySessionKey: narratorId,
			history: [{ role: "user", content: "cached prefix" }],
			tools: [],
			toolResults: [],
			content: "",
			cwd: "/tmp",
		},
		"anthropic",
		undefined,
		undefined,
		{
			lastMessageId: overrides.lastMessageId === undefined ? "m-4" : overrides.lastMessageId,
			contextSummary: overrides.contextSummary ?? null,
		},
	);
}

beforeEach(() => {
	cleanDb(sqlite);
	const now = new Date().toISOString();
	db.insert(narrators)
		.values({
			id: narratorId,
			type: "primary",
			inheritMode: "fresh",
			model: narratorModel,
			createdAt: now,
			updatedAt: now,
		})
		.run();
	for (let index = 1; index <= 4; index++) {
		const role = index % 2 ? "user" : "assistant";
		const text = `turn ${index}`;
		db.insert(narratorMessages)
			.values({
				id: `m-${index}`,
				narratorId,
				role,
				contentText: text,
				contextCharsJson: { segments: [{ category: role, chars: text.length }] },
				contentJson: [{ type: "text", text }],
				createdAt: now,
			})
			.run();
		sqlite.run(
			"INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq) VALUES (?, ?, ?, ?)",
			[`r-${index}`, narratorId, `m-${index}`, index],
		);
	}
	settings.agent.compactUsePrimaryModel = true;
	settings.agent.summaryModel = narratorModel;
});

afterEach(() => {
	settings.agent.compactUsePrimaryModel = original.compactUsePrimaryModel;
	settings.agent.compactMaxRetries = original.compactMaxRetries;
	settings.agent.summaryModel = original.summaryModel;
	cachedPrefix.forgetCachedPrefixAnchor(narratorId);
	mock.restore();
});

afterAll(async () => {
	await closeRuntimeTestDb(sqlite, { sessionTails: true });
	mock.module("../../websocket/narrator-ws", () => realNarratorWs);
	mock.module("../../db", () => realDbModule);
	mock.restore();
});

/** Not by prefix alone: a generated id can start with "m-" too. */
const isSeeded = (messageId: string) => /^m-\d+$/.test(messageId);

async function compactedMarker() {
	const rows = await db.query.narratorMessages.findMany({
		where: eq(narratorMessages.narratorId, narratorId),
	});
	const marker = rows.find((message) => !isSeeded(message.id));
	return narratorService.getCompactSummary(narratorId, marker?.id ?? "");
}

describe("runCustomCompact with the cached primary-model prefix", () => {
	test("counts only primary summary text tokens, plus fixed input, the retained tail and the local hint", async () => {
		const { noteNarratorContextUsage, flushNarratorContextUsage } =
			await import("../narrator-context-composition");
		const anchor = rememberAnchor({});
		anchor.adapter.toolLoadingTarget = () => ({ protocol: "openai-responses" });
		anchor.adapter.chat = async function* () {
			yield { reasoning: "hidden work" };
			yield {
				text: "s".repeat(800),
				contextUsagePercentage: 98,
				usage: { promptTokens: 9800, completionTokens: 400, reasoningTokens: 300 },
			};
		};
		sqlite.run("UPDATE narrator_messages SET context_chars_json=? WHERE id='m-4'", [
			JSON.stringify({ segments: [{ category: "assistant", chars: 190 }] }),
		]);
		await noteNarratorContextUsage(narratorId, {
			requestId: "active-request",
			startedAt: new Date().toISOString(),
			source: "usage",
			percentage: 80,
			contextWindow: 10_000,
			occupiedTokens: 8_000,
			inputCharacters: { totalChars: 16_000, systemChars: 300, toolsChars: 100 },
			composition: null,
		});
		try {
			await runCustomCompact(narratorId, "en", "m-3", { appendHint: "ok" });
			// (300 system + 100 tools + 196 kept + 4 hint incl. separator) × 0.5 + (400 − 300).
			expect((await compactedMarker()).contextPercentAfter).toBe((400 / 200_000) * 100);
		} finally {
			await flushNarratorContextUsage(narratorId);
		}
	});

	test("an automatic boundary compact uses the primary model and keeps the boundary verbatim", async () => {
		let suffix = "";
		rememberAnchor({
			onChat: (params) => {
				suffix = params.additionalMessages?.at(-1)?.content ?? "";
			},
		});
		const fallback = spyOn(narratorContext, "generateCompactSummary");

		await runCustomCompact(narratorId, "en", "m-3", { mode: "background" });

		expect(fallback).not.toHaveBeenCalled();
		const detail = await compactedMarker();
		expect(detail.status).toBe("compacted");
		expect(detail.summary).toContain("Primary-model summary of the older turns.");
		const kept = suffix.match(
			/<kept_verbatim_after_compaction>([\s\S]*?)<\/kept_verbatim_after_compaction>/,
		)?.[1];
		expect(kept).toContain("turn 3");
		expect(kept).toContain("turn 4");
		expect(kept).not.toContain("turn 2");
		// Compaction changed the history the prefix was built from.
		expect(cachedPrefix.getCachedPrefixAnchor(narratorId)).toBeUndefined();
	});

	test("session opt-in can use the primary model at the standard auto-compact threshold", async () => {
		settings.agent.compactUsePrimaryModel = false;
		settings.agent.summaryModel = "openai:gpt-5.4";
		await narratorService.updateReflectionOverrides(narratorId, {
			compactUsePrimaryModelOverride: "on",
		});
		const requests: ChatParams[] = [];
		const anchor = rememberAnchor({ onChat: (params) => requests.push(params) });
		const contextWindow = 200_000;
		const promptTokens = (contextWindow * DEFAULT_CONTEXT_THRESHOLDS.standard.compactStart) / 100;
		cachedPrefix.noteCachedPrefixAnchorUsage(narratorId, anchor, { promptTokens, contextWindow });
		const fallback = spyOn(narratorContext, "generateCompactSummary").mockResolvedValue({
			summary: "Summary-model fallback",
		});

		await runCustomCompact(narratorId, "en", "m-3", { mode: "background" });

		expect(fallback).not.toHaveBeenCalled();
		expect(requests).toHaveLength(1);
		const request = requests[0];
		expect(request.model).toBe(narratorModel);
		const suffixTokens = estimateTokens(request.additionalMessages?.at(-1)?.content ?? "");
		expect(request.maxOutputTokens).toBeGreaterThan(0);
		expect(promptTokens + suffixTokens + (request.maxOutputTokens ?? 0)).toBeLessThan(
			contextWindow,
		);
		expect((await compactedMarker()).model).toBe(narratorModel);
	});

	test("a 1M default NUG Codex model preserves hosted tools but disables calls during compact replay", async () => {
		const { NugProvider } = await import("../../lib/agent/nug-provider");
		const { FOLLOW_DEFAULT_MODEL } = await import("../../lib/settings/provider");
		const model = "nug:codex:gpt-test";
		const provider = new NugProvider({
			id: "nug-compact-test",
			name: "NUG",
			prefix: "nug",
			defaultModel: "codex:gpt-test",
			baseUrl: "https://gateway.example.test",
			apiKey: "test-key",
		});
		await db
			.update(narrators)
			.set({ model: FOLLOW_DEFAULT_MODEL })
			.where(eq(narrators.id, narratorId));
		const fallback = spyOn(narratorContext, "generateCompactSummary").mockResolvedValue({
			summary: "Summary-model fallback",
		});
		const originalFetch = globalThis.fetch;
		const previousDefault = settings.agent.defaultModel;
		const requests: {
			headers: Headers;
			body: {
				tools: { type: string }[];
				tool_choice: string;
				prompt_cache_key: string;
				client_metadata: { session_id: string; thread_id: string };
				input: unknown[];
				model: string;
			};
		}[] = [];
		try {
			settings.agent.defaultModel = model;
			globalThis.fetch = (async (_input, init) => {
				requests.push({
					headers: new Headers(init?.headers),
					body: JSON.parse(String(init?.body)),
				});
				return new Response(
					'data: {"type":"response.output_text.delta","delta":"NUG primary summary"}\n\n' +
						'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n',
					{ headers: { "content-type": "text/event-stream" } },
				);
			}) as typeof fetch;
			const params = {
				model: resolveEffectiveModel(FOLLOW_DEFAULT_MODEL),
				conversationId: "primary-session",
				content: "turn 3",
				cwd: ".",
				history: [],
				toolResults: [],
				tools: [{ type: "function", name: "Read", parameters: { type: "object" } }],
				signal: new AbortController().signal,
				onRequestStart(info) {
					const anchor = cachedPrefix.rememberCachedPrefixAnchor(
						narratorId,
						provider,
						{ ...params, tools: info?.projectedTools ?? params.tools },
						"nug",
						info?.credentialId,
						info?.validateCredential,
						{ lastMessageId: "m-3", contextSummary: null },
					);
					cachedPrefix.noteCachedPrefixAnchorUsage(narratorId, anchor, {
						promptTokens: 700_000,
						contextWindow: 1_000_000,
					});
				},
			} satisfies ChatParams;
			for await (const _event of provider.chat(params)) {
				/* Drain the parent request. */
			}
			expect(
				cachedPrefix.getUsableCachedPrefixAnchor(narratorId, { model, contextSummary: null }),
			).not.toBeNull();
			await runCustomCompact(narratorId, "en", "m-3", { mode: "background" });
			expect(fallback).not.toHaveBeenCalled();
			expect(requests).toHaveLength(2);
			const [parent, fork] = requests;
			expect(parent.body.tools).toContainEqual(params.tools[0]);
			expect(parent.body.tools.map((tool) => tool.type)).toContain("image_generation");
			expect(fork.body.tools).toEqual(parent.body.tools);
			expect(parent.body.tool_choice).toBe("auto");
			expect(fork.body.tool_choice).toBe("none");
			expect(fork.body.model).toBe(parent.body.model);
			expect(parent.body.prompt_cache_key).toBe(params.conversationId);
			expect(fork.body.prompt_cache_key).toBe(parent.body.prompt_cache_key);
			expect(fork.headers.get("session-id")).toBe(parent.body.prompt_cache_key);
			const forkSession = fork.headers.get("thread-id");
			expect(forkSession).toStartWith("cached-fork:compact:");
			expect(forkSession).not.toBe(parent.headers.get("thread-id"));
			expect(fork.body.client_metadata).toMatchObject({
				session_id: forkSession,
				thread_id: forkSession,
			});
			expect(parent.body.input.at(-1)).toMatchObject({
				role: "user",
				content: [{ type: "input_text", text: params.content }],
			});
			expect(fork.body.input.slice(0, -1)).toEqual(parent.body.input);
			expect(fork.body.input.at(-1)).toMatchObject({
				role: "user",
				content: [
					{ type: "input_text", text: expect.stringContaining("kept_verbatim_after_compaction") },
				],
			});
			expect(await compactedMarker()).toMatchObject({ model, summary: "NUG primary summary" });
		} finally {
			globalThis.fetch = originalFetch;
			settings.agent.defaultModel = previousDefault;
		}
	});

	test("session opt-out overrides the global switch even with a usable anchor", async () => {
		await narratorService.updateReflectionOverrides(narratorId, {
			compactUsePrimaryModelOverride: "off",
		});
		const onChat = mock(() => {});
		rememberAnchor({ onChat });
		const fallback = spyOn(narratorContext, "generateCompactSummary").mockResolvedValue({
			summary: "Summary-model fallback",
		});
		await runCustomCompact(narratorId, "en");
		expect(onChat).not.toHaveBeenCalled();
		expect(fallback).toHaveBeenCalledTimes(1);
	});

	test("idle manual compaction reuses the cached auto source and attributes it to that binding", async () => {
		const selection = "auto:claude-haiku-4-5";
		const relay = "relay:claude-haiku-4-5";
		settings.customApiProviders = [
			{
				id: "compact-relay",
				name: "Relay",
				prefix: "relay",
				apiKey: "fixture-key",
				baseUrl: "https://relay.invalid/v1",
				defaultModel: "claude-haiku-4-5",
				protocol: "anthropic-messages",
			},
		];
		settings.agent.customModels = [relay, narratorModel].map((value) => ({ value, label: value }));
		expect(resolveEffectiveModel(selection)).toBe(relay);
		await db.update(narrators).set({ model: selection }).where(eq(narrators.id, narratorId));
		const onChat = mock(() => {});
		rememberAnchor({ onChat });
		const fallback = spyOn(narratorContext, "generateCompactSummary").mockResolvedValue({
			summary: "Summary-model fallback",
		});
		await runCustomCompact(narratorId, "en");
		expect(onChat).toHaveBeenCalledTimes(1);
		expect(fallback).not.toHaveBeenCalled();
		expect((await compactedMarker()).model).toBe(narratorModel);
	});

	test("a retryable primary failure stops after its own budget and leaves the summary model's", async () => {
		// Unlimited retries must not turn into unlimited primary-model retries.
		settings.agent.compactMaxRetries = -1;
		let chatCalls = 0;
		rememberAnchor({
			fail: new Error("503 Service Unavailable"),
			onChat: () => {
				chatCalls += 1;
			},
		});
		const fallback = spyOn(narratorContext, "generateCompactSummary").mockResolvedValue({
			summary: "Summary-model summary",
		});

		await runCustomCompact(narratorId, "en");

		expect(chatCalls).toBe(2);
		expect(fallback).toHaveBeenCalledTimes(1);
		const policy = fallback.mock.calls[0]?.[10];
		expect(policy).toMatchObject({ limit: -1, used: 0 });
		expect((await compactedMarker()).summary).toBe("Summary-model summary");
	}, 30_000);

	test("an anchor for another model or another summary goes straight to the summary model", async () => {
		const fallback = spyOn(narratorContext, "generateCompactSummary").mockResolvedValue({
			summary: "Summary-model summary",
		});
		// The first compact leaves m-3 and m-4 for the second one to summarize.
		for (const [overrides, beforeMessageId] of [
			[{ model: "anthropic:claude-opus-4-6" }, "m-3"],
			[{ contextSummary: "a summary from before the last compact" }, undefined],
		] as const) {
			let chatCalls = 0;
			rememberAnchor(
				{
					onChat: () => {
						chatCalls += 1;
					},
				},
				overrides,
			);
			await runCustomCompact(narratorId, "en", beforeMessageId, { mode: "background" });
			expect(chatCalls).toBe(0);
		}
		expect(fallback).toHaveBeenCalledTimes(2);
	});

	test("segment compaction forgets the cached prefix anchor even when its last message survives", async () => {
		let chatCalls = 0;
		rememberAnchor(
			{
				onChat: () => {
					chatCalls += 1;
				},
			},
			{ lastMessageId: "m-3" },
		);
		const marker = await narratorService.persistSegmentCompactMarker(narratorId, ["m-1", "m-2"]);
		await narratorService.finalizeSegmentCompact(
			marker.message.id,
			narratorId,
			"Segment summary replacing m-1 and m-2",
		);
		const fallback = spyOn(narratorContext, "generateCompactSummary").mockResolvedValue({
			summary: "Summary-model summary with segment summary",
		});

		await runCustomCompact(narratorId, "en", "m-4", { mode: "background" });

		expect(chatCalls).toBe(0);
		expect(fallback).toHaveBeenCalledTimes(1);
		const rows = await db.query.narratorMessages.findMany({
			where: eq(narratorMessages.narratorId, narratorId),
		});
		const compactMsg = rows.find(
			(message) => !isSeeded(message.id) && message.id !== marker.message.id,
		);
		expect(
			(await narratorService.getCompactSummary(narratorId, compactMsg?.id ?? "")).summary,
		).toBe("Summary-model summary with segment summary");
	});

	test("an idle subagent following its parent's model still uses its cached primary-model anchor", async () => {
		const childId = "n-primary-compact-flow-child";
		const now = new Date().toISOString();
		db.insert(narrators)
			.values({
				id: childId,
				type: "subagent",
				inheritMode: "fresh",
				parentNarratorId: narratorId,
				policySourceNarratorId: narratorId,
				cwd: "/tmp",
				model: FOLLOW_PARENT_MODEL,
				compactUsePrimaryModelOverride: "on",
				createdAt: now,
				updatedAt: now,
			})
			.run();
		for (let index = 1; index <= 2; index++) {
			const role = index % 2 ? "user" : "assistant";
			const text = `child turn ${index}`;
			db.insert(narratorMessages)
				.values({
					id: `cm-${index}`,
					narratorId: childId,
					role,
					contentText: text,
					contentJson: [{ type: "text", text }],
					createdAt: now,
				})
				.run();
			sqlite.run(
				"INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq) VALUES (?, ?, ?, ?)",
				[`cr-${index}`, childId, `cm-${index}`, index],
			);
		}

		let chatCalls = 0;
		cachedPrefix.rememberCachedPrefixAnchor(
			childId,
			adapter({
				onChat: () => {
					chatCalls += 1;
				},
			}),
			{
				model: resolveEffectiveModel(narratorModel),
				conversationId: childId,
				stickySessionKey: "sticky-child",
				history: [
					{ role: "system", content: "system" },
					{ role: "user", content: "child turn 1" },
					{ role: "assistant", content: "child turn 2" },
				],
				tools: [],
				toolResults: [],
				content: "",
				cwd: "/tmp",
			},
			"anthropic",
			undefined,
			undefined,
			{ lastMessageId: "cm-2", contextSummary: null },
		);
		const fallback = spyOn(narratorContext, "generateCompactSummary").mockResolvedValue({
			summary: "Summary-model fallback",
		});

		try {
			await runCustomCompact(childId, "en", undefined, { mode: "background" });
			expect(chatCalls).toBe(1);
			expect(fallback).not.toHaveBeenCalled();
		} finally {
			cachedPrefix.forgetCachedPrefixAnchor(childId);
		}
	});
});
