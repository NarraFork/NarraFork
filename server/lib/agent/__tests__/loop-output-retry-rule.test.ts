/**
 * loop-output-retry-rule.test.ts — user-configured output retry rules (issue #620).
 *
 * A rule with `match: "output"` discards the model's reply when its visible text
 * contains `keyword` and regenerates it. The retry carries a side-car notice with the
 * keyword so the identical request is not re-sent unchanged (the model would just
 * reproduce the same broken output, e.g. leaked DSML tool markup).
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { z } from "zod/v4";
import { settings } from "../../settings";
import type { ParsedStreamEvent, ProviderAdapter } from "../provider";
import { toolRegistry } from "../tool-registry";
import type { AgentConfig, AgentEvent } from "../types";

let attempts = 0;
let scriptedTexts: string[] = [];
let nativeSearch: ParsedStreamEvent["webSearch"];
let sent: Array<{ content: string; history: string }> = [];

const testProvider: ProviderAdapter = {
	formatTools: (tools) => tools,
	buildHistory: async (rows) => ({
		history: rows.map((row) => ({ role: row.role, text: row.contentText ?? "" })),
	}),
	injectSystemPrompt: () => {},
	async *chat(params) {
		params.onRequestStart?.();
		const index = attempts++;
		sent.push({
			content: params.content ?? "",
			history: JSON.stringify(params.history ?? []),
		});
		const text = scriptedTexts[index];
		if (text === undefined) throw new Error(`Unexpected provider.chat() call ${attempts}`);
		if (nativeSearch) yield { webSearch: nativeSearch } satisfies ParsedStreamEvent;
		yield { text } satisfies ParsedStreamEvent;
	},
	generate: async () => "",
	generateWithMeta: async () => ({ text: "" }),
	generateWithHistory: async () => "",
};

const realProviderModule = { ...(await import("../provider")) };

mock.module("../provider", () => ({
	...realProviderModule,
	getProvider: () => testProvider,
	resolveProviderAndModel: () => ({
		requestedProvider: "out-rule",
		requestedModel: "out-rule:test-model",
		provider: "out-rule",
		adapter: testProvider,
		model: "out-rule:test-model",
	}),
}));

const { agentLoop } = await import("../loop");

afterAll(() => {
	mock.module("../provider", () => realProviderModule);
	mock.restore();
});

const KEYWORD = "</｜DSML｜ parameter>";

function makeConfig(signal: AbortSignal, overrides: Partial<AgentConfig> = {}): AgentConfig {
	return {
		narratorId: "n-out-rule",
		conversationId: "conv-out-rule",
		model: "out-rule:test-model",
		provider: "out-rule",
		cwd: "/tmp",
		signal,
		permissionHandler: async () => ({ behavior: "allow" }),
		retryBackoffCeilMs: 1,
		...overrides,
	};
}

async function runLoop(
	texts: string[],
	prompt = "hello",
	overrides?: Partial<AgentConfig>,
): Promise<AgentEvent[]> {
	scriptedTexts = texts;
	attempts = 0;
	sent = [];
	const ac = new AbortController();
	const events: AgentEvent[] = [];
	for await (const event of agentLoop(makeConfig(ac.signal, overrides), prompt, { rows: [] })) {
		events.push(event);
	}
	return events;
}

const originalRules = settings.agent.customRetryRules;

beforeEach(() => {
	settings.agent.customRetryRules = undefined;
	nativeSearch = undefined;
});

afterEach(() => {
	settings.agent.customRetryRules = originalRules;
});

describe("output retry rules", () => {
	test("discards a matching reply, injects a side-car notice, and regenerates", async () => {
		settings.agent.customRetryRules = [
			{ id: "out-1", match: "output", keyword: KEYWORD, enabled: true },
		];

		const events = await runLoop([`broken ${KEYWORD} </｜DSML｜ invoke>`, "clean reply"]);

		expect(attempts).toBe(2);
		const retrying = events.filter((event) => event.type === "retrying");
		expect(retrying).toHaveLength(1);
		expect(retrying[0]).toMatchObject({ attempt: 1, maxRetries: 3 });
		expect((retrying[0] as Extract<AgentEvent, { type: "retrying" }>).message).toContain(KEYWORD);

		const discarded = events.filter((event) => event.type === "attempt_discarded");
		expect(discarded).toHaveLength(1);
		expect(discarded[0]).toMatchObject({ retireEmptyStep: true });

		const assistant = events.filter((event) => event.type === "assistant_message");
		expect(assistant).toHaveLength(1);
		expect((assistant[0] as Extract<AgentEvent, { type: "assistant_message" }>).text).toBe(
			"clean reply",
		);
		expect(events.at(-1)).toMatchObject({ type: "done" });

		// The regenerated request must differ from the failed one: the side-car notice
		// naming the keyword rides in the projected history (or content) of attempt 2.
		const secondRequest = `${sent[1].content}\n${sent[1].history}`;
		expect(secondRequest).toContain(KEYWORD);
		expect(secondRequest).toContain("output retry rule");
		expect(secondRequest).not.toContain("broken");
	});

	test.each([false, true])(
		"never replays an attempt with native search (final=%s)",
		async (final) => {
			settings.agent.customRetryRules = [
				{ id: "out-search", match: "output", keyword: KEYWORD, enabled: true },
			];
			nativeSearch = {
				id: "ws_1",
				status: final ? "completed" : "in_progress",
				final,
				query: "weather",
			};
			const events = await runLoop([`answer ${KEYWORD}`]);
			expect(attempts).toBe(1);
			expect(events.some((e) => e.type === "attempt_discarded")).toBe(false);
			expect(events.some((e) => e.type === "web_search")).toBe(true);
			expect(events.some((e) => e.type === "assistant_message")).toBe(true);
		},
	);

	test("hidden citation markers do not match output rules", async () => {
		settings.agent.customRetryRules = [
			{ id: "out-cite", match: "output", keyword: "turn0search0", enabled: true },
		];
		const events = await runLoop(["answer \ue200cite\ue202turn0search0\ue201"]);
		expect(attempts).toBe(1);
		expect(events.some((e) => e.type === "attempt_discarded")).toBe(false);
		expect(events.find((e) => e.type === "assistant_message")?.text.trim()).toBe("answer");
	});
	test("ignores disabled rules and rules that only match API errors", async () => {
		settings.agent.customRetryRules = [
			{ id: "out-disabled", match: "output", keyword: KEYWORD, enabled: false },
			{ id: "err-rule", keyword: KEYWORD, enabled: true },
		];

		const events = await runLoop([`still ${KEYWORD}`]);

		expect(attempts).toBe(1);
		expect(events.some((event) => event.type === "retrying")).toBe(false);
		expect(events.some((event) => event.type === "attempt_discarded")).toBe(false);
		const assistant = events.filter((event) => event.type === "assistant_message");
		expect(assistant).toHaveLength(1);
	});

	test("stops after MAX_OUTPUT_RULE_RETRIES and reports output_rule_exhausted", async () => {
		settings.agent.customRetryRules = [
			{ id: "out-1", match: "output", keyword: KEYWORD, enabled: true },
		];

		const events = await runLoop([
			`bad1 ${KEYWORD}`,
			`bad2 ${KEYWORD}`,
			`bad3 ${KEYWORD}`,
			`bad4 ${KEYWORD}`,
		]);

		expect(attempts).toBe(4);
		expect(events.filter((event) => event.type === "retrying")).toHaveLength(3);
		const invalid = events.filter((event) => event.type === "invalid_state");
		expect(invalid).toHaveLength(1);
		expect(invalid[0]).toMatchObject({ reason: "output_rule_exhausted" });
		expect(events.some((event) => event.type === "assistant_message")).toBe(false);
	});

	test("does not replay when a completed tool call exists in the reply", async () => {
		settings.agent.customRetryRules = [
			{ id: "out-1", match: "output", keyword: KEYWORD, enabled: true },
		];
		toolRegistry.register({
			name: "OutputRuleProbe",
			description: "Mock tool for output rule test",
			parameters: z.object({ value: z.string() }),
			execute: async () => ({ output: "ok" }),
		});
		// Second turn's answer after the tool result.
		scriptedTexts = [`bad ${KEYWORD}`, "after tool"];

		try {
			const ac = new AbortController();
			const events: AgentEvent[] = [];
			let call = 0;
			const providerChat = testProvider.chat;
			testProvider.chat = async function* (params) {
				params.onRequestStart?.();
				const index = call++;
				sent.push({
					content: params.content ?? "",
					history: JSON.stringify(params.history ?? []),
				});
				if (index === 0) {
					yield { toolUseChunk: { toolUseId: "tu-probe", name: "OutputRuleProbe", stop: false } };
					yield {
						toolUseChunk: {
							toolUseId: "tu-probe",
							name: "OutputRuleProbe",
							input: '{"value":"x"}',
							stop: false,
						},
					};
					yield { toolUseChunk: { toolUseId: "tu-probe", name: "OutputRuleProbe", stop: true } };
					yield { text: `bad ${KEYWORD}` };
				} else {
					yield { text: "after tool" };
				}
			};
			try {
				for await (const event of agentLoop(makeConfig(ac.signal), "hello", { rows: [] })) {
					events.push(event);
				}
			} finally {
				testProvider.chat = providerChat;
			}

			expect(events.some((event) => event.type === "retrying")).toBe(false);
			expect(events.some((event) => event.type === "attempt_discarded")).toBe(false);
			expect(events.some((event) => event.type === "tool_result")).toBe(true);
		} finally {
			toolRegistry.unregister("OutputRuleProbe");
		}
	});
});
