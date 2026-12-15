/**
 * narrator-compact-primary-model-flow.test.ts — runCustomCompact choosing the cached
 * primary-model prefix: boundary compaction uses it, the session's current model and
 * summary gate it, and its failures fall back to the summary model with the summary
 * model's own, untouched retry budget.
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { FOLLOW_PARENT_MODEL } from "@shared/model-inheritance";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { narratorMessages, narrators } from "../../db/schema";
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
const historyTokens = await import("../narrator-history-token-estimate");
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
		supportsDiagnosticFork: () => true,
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
	spyOn(historyTokens, "estimateNarratorBuildHistoryTokens").mockImplementation(async () => ({
		promptTokens: 500,
		contextWindow: 10_000,
		contextPercent: 5,
		turnUsage: { prompt_tokens: 500, input_tokens: 500, is_estimated: true },
	}));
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

async function compactedMarker() {
	const rows = await db.query.narratorMessages.findMany({
		where: eq(narratorMessages.narratorId, narratorId),
	});
	const marker = rows.find((message) => !message.id.startsWith("m-"));
	return narratorService.getCompactSummary(narratorId, marker?.id ?? "");
}

describe("runCustomCompact with the cached primary-model prefix", () => {
	test("an automatic boundary compact uses the primary model and keeps the boundary verbatim", async () => {
		let suffix = "";
		rememberAnchor({
			onChat: (params) => {
				suffix = params.diagnosticFork?.suffix ?? "";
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
			(message) => !message.id.startsWith("m-") && message.id !== marker.message.id,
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
