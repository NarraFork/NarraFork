import { afterAll, describe, expect, mock, test } from "bun:test";
import type { ParsedStreamEvent, ProviderAdapter } from "../provider";
import type { AgentEvent } from "../types";

/**
 * A gateway reports occupancy against its own idea of the window (e.g. a 272K Codex
 * default) while the user configured a larger one for this source. The occupancy the
 * user sees, and the percentage compaction acts on, must come from measured prompt
 * tokens against the configured window, never from gateway% x configured window.
 */
let configuredWindow = 500_000;
let stream: ParsedStreamEvent[] = [];
const model = "gpt-6.3-astra";
const provider = "nugjp1";
const adapter: ProviderAdapter = {
	formatTools: (tools) => tools,
	buildHistory: async () => ({ history: [] }),
	injectSystemPrompt: () => {},
	async *chat(params) {
		await params.onInputCharacters?.({ totalChars: 900_000, systemChars: 0, toolsChars: 0 });
		params.onRequestStart?.();
		for (const event of stream) yield event;
	},
	generate: async () => "",
	generateWithMeta: async () => ({ text: "" }),
	generateWithHistory: async () => "",
};
const originalProvider = { ...(await import("../provider")) };
const originalSettings = { ...(await import("../../settings")) };
mock.module("../provider", () => ({
	...originalProvider,
	getProvider: () => adapter,
	resolveProviderAndModel: () => ({
		requestedProvider: provider,
		requestedModel: model,
		provider,
		model,
		adapter,
	}),
}));
mock.module("../../settings", () => ({
	...originalSettings,
	getModelContextWindow: () => configuredWindow,
}));
const { agentLoop } = await import("../loop");
afterAll(() => {
	mock.module("../provider", () => originalProvider);
	mock.module("../../settings", () => originalSettings);
});

async function run(window: number, events: ParsedStreamEvent[]) {
	configuredWindow = window;
	stream = events;
	const out: AgentEvent[] = [];
	for await (const event of agentLoop(
		{
			narratorId: "configured-window-test",
			conversationId: "configured-window-test",
			provider,
			model,
			cwd: ".",
			signal: AbortSignal.timeout(10_000),
			permissionHandler: async () => ({ behavior: "allow" }),
		},
		"hello",
		{ rows: [] },
	))
		out.push(event);
	return {
		contexts: out.filter((event) => event.type === "context_usage"),
		end: out.filter((event) => event.type === "api_request_end").at(-1),
	};
}

const text = { text: "answer" };
// What the reported screenshots show: the gateway said ~94-98% while the request
// history recorded ~264K-270K prompt tokens.
const gateway = (percentage: number) => ({ contextUsagePercentage: percentage });
const measured = (promptTokens: number) => ({
	usage: { promptTokens, inputTokens: promptTokens, completionTokens: 10 },
});

describe("occupancy against the configured context window", () => {
	for (const [window, gatewayPct, tokens] of [
		[500_000, 98, 264_000],
		[1_000_000, 94, 270_000],
	] as const) {
		for (const order of ["gateway first", "usage first"] as const) {
			test(`${tokens} measured tokens on a configured ${window} window (${order})`, async () => {
				const events =
					order === "gateway first"
						? [gateway(gatewayPct), measured(tokens), text]
						: [measured(tokens), gateway(gatewayPct), text];
				const { contexts, end } = await run(window, events);
				const expected = (tokens / window) * 100;
				// Exactly one occupancy signal reaches the compaction hook, and it is measured.
				expect(contexts).toHaveLength(1);
				expect(contexts[0]).toMatchObject({ source: "usage", isEstimated: false });
				expect(contexts[0]?.percentage).toBeCloseTo(expected, 10);
				expect(end?.contextSnapshot).toMatchObject({
					source: "usage",
					contextWindow: window,
					occupiedTokens: tokens,
				});
				expect(end?.contextPercent).toBeCloseTo(expected, 10);
			});
		}
	}

	test("changing the configured window changes the percentage, not the token count", async () => {
		const small = await run(500_000, [gateway(94), measured(270_000), text]);
		const large = await run(1_000_000, [gateway(94), measured(270_000), text]);
		expect(small.end?.contextSnapshot?.occupiedTokens).toBe(270_000);
		expect(large.end?.contextSnapshot?.occupiedTokens).toBe(270_000);
		expect(small.end?.contextPercent).toBeCloseTo(54, 10);
		expect(large.end?.contextPercent).toBeCloseTo(27, 10);
	});

	test("a gateway-only request still reports the gateway percentage", async () => {
		const { contexts, end } = await run(1_000_000, [gateway(40), text]);
		expect(contexts).toHaveLength(1);
		expect(contexts[0]).toMatchObject({ source: "upstream", percentage: 40, isEstimated: true });
		expect(end?.contextPercent).toBe(40);
	});
});
