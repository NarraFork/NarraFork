import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import type { ContextUsageSnapshot } from "@shared/context-usage";
import { z } from "zod/v4";
import {
	getEffectiveModelProfile,
	setModelOverride,
	withoutModelMetadataSnapshot,
} from "../../model-catalog";
import { agentLoop } from "../loop";
import {
	type ChatParams,
	type ParsedStreamEvent,
	type ProviderAdapter,
	registerExternalProviderResolver,
} from "../provider";
import { toolRegistry } from "../tool-registry";
import { type AgentConfig, ApiError } from "../types";

/** Model settings saved while a request is running count from the request after it. */
const PROVIDER = "nextrequestfixture";
const MODEL = `${PROVIDER}:model`;
const TOOL = "NextRequestBoundaryTool";
const save = (contextWindow: number | null) =>
	setModelOverride("connection", MODEL, contextWindow ? { contextWindow } : null);
/** The window each request read before and after its settings were edited underneath it. */
let windows: Array<number | null | undefined> = [];
let requests = 0;
let chat: (params: ChatParams) => AsyncGenerator<ParsedStreamEvent>;
const adapter: ProviderAdapter = {
	formatTools: (tools) => tools,
	buildHistory: async () => ({ history: [] }),
	injectSystemPrompt: () => {},
	async *chat(params) {
		requests++;
		params.onRequestStart?.();
		yield* chat(params);
	},
	generate: async () => "",
	generateWithMeta: async () => ({ text: "" }),
	generateWithHistory: async () => "",
};
const unregister = registerExternalProviderResolver({
	resolve: (provider) => (provider === PROVIDER ? adapter : null),
	listReadiness: () => [],
});
toolRegistry.register({
	name: TOOL,
	description: "Ends one request and starts the next",
	parameters: z.object({}),
	execute: async () => ({ output: "done" }),
});
beforeEach(() => {
	windows = [];
	requests = 0;
	save(400_000);
});
afterEach(() => save(null));
afterAll(() => {
	unregister();
	toolRegistry.unregister(TOOL);
});

const readWindow = () => windows.push(getEffectiveModelProfile(MODEL).contextWindow);
const usage = { usage: { promptTokens: 200_000, inputTokens: 200_000, completionTokens: 1 } };

async function run(overrides: Partial<AgentConfig> = {}) {
	const snapshots: Array<ContextUsageSnapshot | undefined> = [];
	for await (const event of agentLoop(
		{
			narratorId: "settings-next-request",
			conversationId: "settings-next-request",
			provider: PROVIDER,
			model: MODEL,
			cwd: process.env.HOME as string,
			signal: AbortSignal.timeout(10_000),
			permissionHandler: async () => ({ behavior: "allow" }),
			toolFilter: (tool) => tool.name === TOOL,
			maxTurns: 4,
			maxTransientRetries: 1,
			retryBackoffCeilMs: 0,
			...overrides,
		},
		"test input",
		{ rows: [] },
	))
		if (event.type === "api_request_end") snapshots.push(event.contextSnapshot);
	return snapshots.map((snapshot) => [snapshot?.contextWindow, snapshot?.percentage]);
}

test("a window saved during a request stays out of it and counts from the next step", async () => {
	chat = async function* () {
		readWindow();
		if (requests === 1) save(1_000_000);
		await Promise.resolve();
		readWindow();
		yield usage;
		if (requests === 1) yield { toolUses: [{ toolUseId: "next", name: TOOL, input: {} }] };
		else yield { text: "done" };
	};
	expect(await run()).toEqual([
		[400_000, 50],
		[1_000_000, 20],
	]);
	expect(windows).toEqual([400_000, 400_000, 1_000_000, 1_000_000]);
});

test("reasoning-only recovery measures the next attempt against the enlarged window", async () => {
	const compacted: number[] = [];
	chat = async function* () {
		if (requests === 1) {
			save(1_000_000);
			yield { usage: { promptTokens: 384_000 } };
			yield { reasoning: "no final answer", reasoningOutputIndex: 0 };
		} else yield { text: "done" };
	};
	const snapshots = await run({
		onReasoningOnlyHighContext: async (percentage) => {
			compacted.push(percentage);
			return null;
		},
	});
	expect(snapshots[0]).toEqual([400_000, 96]);
	expect(requests).toBe(2);
	expect(compacted).toEqual([]);
});

test("a provider window without prompt usage still applies to the character estimate", async () => {
	chat = async function* (params) {
		await params.onInputCharacters?.({ totalChars: 100_000, systemChars: 0, toolsChars: 0 });
		yield { usage: { contextWindow: 250_000, contextWindowReported: true, completionTokens: 1 } };
		yield { text: "done" };
	};
	expect(await run()).toEqual([[250_000, 12]]);
});

test("a retry is another request", async () => {
	chat = async function* () {
		readWindow();
		if (requests === 1) {
			save(1_000_000);
			throw new ApiError(503, "temporarily unavailable");
		}
		yield usage;
		yield { text: "done" };
	};
	expect((await run()).at(-1)).toEqual([1_000_000, 20]);
	expect(windows).toEqual([400_000, 1_000_000]);
});

test("the settings hook resolves against what is saved, including its probe after a failure", async () => {
	const seen: unknown[] = [];
	chat = async function* () {
		if (requests === 1) save(1_000_000);
		throw new ApiError(503, "temporarily unavailable");
		yield usage;
	};
	await run({
		maxTransientRetries: 0,
		getRuntimeSettingsOverride: () => {
			seen.push(getEffectiveModelProfile(MODEL).contextWindow);
			return null;
		},
	});
	expect(seen[0]).toBe(400_000);
	expect(seen.slice(1).length).toBeGreaterThan(0);
	expect(seen.slice(1).every((window) => window === 1_000_000)).toBe(true);
});

test("work detached from a request does not keep reading that request's settings", async () => {
	let detached: number | null | undefined;
	chat = async function* () {
		save(1_000_000);
		readWindow();
		detached = withoutModelMetadataSnapshot(() => getEffectiveModelProfile(MODEL).contextWindow);
		yield { text: "done" };
	};
	await run();
	expect(windows).toEqual([400_000]);
	expect(detached).toBe(1_000_000);
});
