import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { RawMetadata } from "@shared/model-catalog/card";
import { modelProfile } from "@shared/model-catalog/profile";
import { getEffectiveModelCard, replaceModelOverridesForTests } from "../../model-catalog";
import { deleteNugCachedModels, setNugCachedModels } from "../../nug-model-cache";
import { withSearchExecutionScope } from "../../search/execution-scope";
import {
	supportsNativeSearch,
	usesInlineNativeSearch,
	usesSideRequestNativeSearch,
} from "../../search/native";
import { executeSearch } from "../../search/router";
import { customSearchChannelId } from "../../search/settings";
import { resolveDefaultReasoningEffort, settings } from "../../settings";
import { AnthropicProvider, getAnthropicEffectiveContextWindow } from "../anthropic-provider";
import { CodexProvider } from "../codex-provider";
import { GeminiInteractionsProvider } from "../gemini-interactions-provider";
import { GeminiProvider } from "../gemini-provider";
import { NugProvider } from "../nug-provider";
import { OpenAIProvider } from "../openai-provider";
import type { ChatParams, ProviderAdapter } from "../provider";
import {
	assertModelInputModalities,
	resolveMetadataReasoning,
	resolveOutputTokenLimit,
} from "../provider-model-metadata";

const config = {
	id: "metadata-runtime",
	prefix: "metadata-runtime",
	name: "Metadata runtime",
	apiKey: "test",
	baseUrl: "https://example.invalid/v1",
	defaultModel: "opaque",
};
/**
 * Catalog-shaped metadata (fixed/budget reasoning modes, explicit unsupported reasoning,
 * output modalities) for a model the catalog does not know reaches the runtime only as a
 * gateway card. A gateway entry registered under the provider entry's id makes this model
 * value resolve through such a card; the request itself goes through each test's adapter.
 */
const model = `${config.prefix}:chan:opaque`;
const originalFetch = globalThis.fetch;
let restoreOverrides: () => void = () => {};
let savedOpenAI: typeof settings.openaiProviders;
let savedAnthropic: typeof settings.anthropicProviders;
let savedNug: typeof settings.nugProviders;
let savedFingerprint: typeof settings.clientFingerprint;
let savedSearch: typeof settings.search;
let requests: Record<string, any>[] = [];
function setMetadata(metadata: RawMetadata): void {
	settings.nugProviders = [
		...(savedNug ?? []).filter((entry) => entry.id !== config.id),
		{ ...config },
	];
	setNugCachedModels(config.id, [
		{
			id: "chan:opaque",
			channel: "chan",
			channelType: "chan",
			model: "opaque",
			modelCard: { schemaVersion: 2, metadata },
		},
	]);
}
function params(extra: Partial<ChatParams> = {}): ChatParams {
	return {
		model,
		history: [],
		content: "hello",
		tools: [],
		toolResults: [],
		cwd: ".",
		conversationId: "metadata-request",
		signal: new AbortController().signal,
		...extra,
	};
}
async function captureChat(
	provider: ProviderAdapter,
	extra: Partial<ChatParams> = {},
): Promise<Record<string, any>> {
	const start = requests.length;
	await expect(provider.chat(params(extra)).next()).rejects.toThrow();
	expect(requests.length).toBeGreaterThan(start);
	return requests.at(-1)!;
}
async function captureGenerate(
	provider: ProviderAdapter,
	requested?: number,
	history = false,
): Promise<Record<string, any>> {
	const start = requests.length;
	const options = { maxOutputTokens: requested, reasoningEffort: "max" as const };
	await expect(
		history
			? provider.generateWithHistoryWithMeta!("system", "hello", model, "en", options)
			: provider.generateWithMeta!("hello", model, undefined, options),
	).rejects.toThrow();
	expect(requests.length).toBeGreaterThan(start);
	return requests.at(-1)!;
}
beforeEach(() => {
	savedOpenAI = settings.openaiProviders;
	savedAnthropic = settings.anthropicProviders;
	savedNug = settings.nugProviders;
	savedFingerprint = settings.clientFingerprint;
	savedSearch = settings.search;
	settings.clientFingerprint = {
		installationId: "11111111-2222-4333-8444-555555555555",
		claudeDeviceId: "a".repeat(64),
	};
	settings.openaiProviders = [...(savedOpenAI ?? []), { ...config, apiMode: "codex" }];
	settings.anthropicProviders = [...(savedAnthropic ?? []), { ...config, officialApi: true }];
	requests = [];
	setMetadata({
		max_output_tokens: 2300,
		supports_reasoning: true,
		reasoning_effort_levels: ["low", "high"],
		can_disable_reasoning: false,
		default_reasoning_effort: "low",
	});
	globalThis.fetch = (async (input, init) => {
		const raw = init?.body ?? (input instanceof Request ? await input.text() : undefined);
		if (typeof raw === "string") requests.push(JSON.parse(raw));
		return new Response("simulated upstream unavailable", { status: 500 });
	}) as typeof fetch;
});
afterEach(() => {
	restoreOverrides();
	restoreOverrides = () => {};
	deleteNugCachedModels(config.id);
	settings.openaiProviders = savedOpenAI;
	settings.anthropicProviders = savedAnthropic;
	settings.nugProviders = savedNug;
	settings.clientFingerprint = savedFingerprint;
	settings.search = savedSearch;
	globalThis.fetch = originalFetch;
});

describe("metadata policy", () => {
	test("output caps preserve lower requests, defaults, and unknown limits", () => {
		const metadata = { maxOutputTokens: 100 };
		expect(resolveOutputTokenLimit(metadata, 20, 4096)).toBe(20);
		expect(resolveOutputTokenLimit(metadata, 200, 4096)).toBe(100);
		expect(resolveOutputTokenLimit(metadata)).toBe(100);
		expect(resolveOutputTokenLimit({})).toBeUndefined();
		expect(resolveOutputTokenLimit({ maxOutputTokens: null }, 20)).toBe(20);
	});
	test("reasoning supported, allowed levels and disable policy", () => {
		expect(resolveMetadataReasoning({ reasoning: {} }, "xhigh")).toBe("xhigh");
		expect(resolveMetadataReasoning({ reasoning: { supported: false } }, "max")).toBeUndefined();
		expect(
			resolveMetadataReasoning(
				{ reasoning: { levels: ["high", "low"], canDisable: false, defaultLevel: "high" } },
				"none",
			),
		).toBe("low");
		expect(
			resolveMetadataReasoning(
				{ reasoning: { levels: ["low", "high"], canDisable: true } },
				"none",
			),
		).toBe("none");
	});
	test("a declared empty tier list means no tier is sent", () => {
		// A gateway reporting `effortLevels: []` says "this model has no thinking tiers".
		// Sending any named tier then 400s with "not supported by model metadata".
		expect(resolveMetadataReasoning({ reasoning: { levels: [] } }, "xhigh")).toBeUndefined();
		expect(resolveMetadataReasoning({ reasoning: { levels: [] } }, "low")).toBeUndefined();
		expect(
			resolveMetadataReasoning({ reasoning: { levels: [], defaultLevel: "high" } }, undefined),
		).toBeUndefined();
		// Explicitly disabling thinking is still expressible without a tier ladder.
		expect(resolveMetadataReasoning({ reasoning: { levels: [] } }, "none")).toBe("none");
		// Declared-unknown (`null`) and never-declared stay "no claim": the tier is kept.
		expect(resolveMetadataReasoning({ reasoning: { levels: null } }, "xhigh")).toBe("xhigh");
	});
	test("output image capability does not imply input image capability", () => {
		expect(() =>
			assertModelInputModalities(
				"opaque",
				[{ type: "input_image" }],
				modelProfile({
					metadata: { supported_modalities: ["text"], supported_output_modalities: ["image"] },
				}),
			),
		).toThrow("image input");
		expect(() =>
			assertModelInputModalities(
				"opaque",
				[{ type: "input_image" }],
				modelProfile({ metadata: { supported_output_modalities: ["text"] } }),
			),
		).not.toThrow();
	});
});

describe("actual provider request bodies", () => {
	test("switching sources re-evaluates the local default and clamps explicit intent independently", async () => {
		const alternate = "openai:opaque";
		restoreOverrides = replaceModelOverridesForTests({
			connections: {
				[model]: { reasoningLevels: ["low", "high"], defaultReasoningLevel: "low" },
				[alternate]: { reasoningLevels: ["medium", "max"], defaultReasoningLevel: "max" },
			},
		});
		const provider = new OpenAIProvider({ ...config, apiMode: "responses" });
		for (const [value, expectedDefault, expectedOverride] of [
			[model, "low", "high"],
			[alternate, "max", "medium"],
		] as const) {
			const reasoningEffort = resolveDefaultReasoningEffort(undefined, value);
			expect(
				(await captureChat(provider, { model: value, reasoningEffort })).reasoning.effort,
			).toBe(expectedDefault);
			expect(
				(await captureChat(provider, { model: value, reasoningEffort: "medium" })).reasoning.effort,
			).toBe(expectedOverride);
		}
	});

	test("empty local choices suppress effort on every transport even when the session requested off", async () => {
		restoreOverrides = replaceModelOverridesForTests({
			connections: { [model]: { reasoningLevels: [], canDisableReasoning: false } },
		});
		for (const provider of [
			new OpenAIProvider({ ...config, apiMode: "codex", codexWebSocket: false }),
			new OpenAIProvider({ ...config, apiMode: "responses" }),
			new OpenAIProvider({ ...config, apiMode: "completions" }),
			new AnthropicProvider(config),
			new GeminiProvider(config),
			new GeminiInteractionsProvider(config),
		]) {
			const body = await captureChat(provider, { reasoningEffort: "none" });
			expect(body.reasoning).toBeUndefined();
			expect(body.reasoning_effort).toBeUndefined();
			expect(body.thinking).toBeUndefined();
			expect(body.output_config?.effort).toBeUndefined();
			expect(body.generationConfig?.thinkingConfig).toBeUndefined();
			expect(body.generation_config?.thinking_level).toBeUndefined();
		}
	});

	test("a discovered default is not a user preference on a Codex request", async () => {
		const original = settings.agent.defaultReasoningEffort;
		try {
			settings.agent.defaultReasoningEffort = "high";
			const provider = new OpenAIProvider({ ...config, apiMode: "codex", codexWebSocket: false });
			expect((await captureChat(provider)).reasoning.effort).toBe("high");
		} finally {
			settings.agent.defaultReasoningEffort = original;
		}
	});

	test("an off-only local default disables thinking without inventing an enabled tier", async () => {
		restoreOverrides = replaceModelOverridesForTests({
			connections: {
				[model]: { reasoningLevels: [], canDisableReasoning: true, defaultReasoningLevel: "none" },
			},
		});
		const provider = new OpenAIProvider({ ...config, apiMode: "codex", codexWebSocket: false });
		expect((await captureChat(provider)).reasoning.effort).toBe("none");
		expect(
			(await captureChat(provider, { reasoningEffort: "high" })).reasoning?.effort,
		).toBeUndefined();
	});

	test.each(["gpt-6.2-sol", "gpt-6.2-astra"])(
		"Codex %s fallback preserves high tiers, maps ultra and rejects implicit none",
		async (id) => {
			const provider = new OpenAIProvider({ ...config, apiMode: "codex", codexWebSocket: false });
			for (const [reasoningEffort, expected] of [
				["xhigh", "xhigh"],
				["max", "max"],
				["ultra", "xhigh"],
				["none", "low"],
			] as const) {
				const body = await captureChat(provider, {
					model: `${config.prefix}:${id}`,
					reasoningEffort: reasoningEffort as ChatParams["reasoningEffort"],
				});
				expect(body.reasoning.effort).toBe(expected);
			}
		},
	);

	test("GPT-6.2 Codex gateway request follows declared tiers and none independently", async () => {
		const provider = new NugProvider(config);
		const id = "account:gpt-6.2-sol";
		const modelCard = {
			...getEffectiveModelCard("codex:gpt-6.2-sol"),
			metadata: {
				supports_reasoning: false,
				reasoning_mode: "fixed",
				reasoning_effort_levels: ["medium"],
				can_disable_reasoning: true,
				default_reasoning_effort: "high",
			},
		};
		const capture = (effortLevels: string[], reasoningEffort: string) => {
			setNugCachedModels(config.id, [{ id, channelType: "codex", effortLevels, modelCard }]);
			return captureChat(provider, {
				model: `${config.prefix}:${id}`,
				reasoningEffort: reasoningEffort as ChatParams["reasoningEffort"],
			});
		};
		expect((await capture(["low", "high", "ultra"], "ultra")).reasoning.effort).toBe("high");
		expect((await capture(["low", "high"], "max")).reasoning.effort).toBe("high");
		expect((await capture(["high", "low"], "none")).reasoning.effort).toBe("low");
		expect((await capture(["none", "high"], "none")).reasoning.effort).toBe("none");
		expect((await capture(["ultra"], "ultra")).reasoning.effort).toBeUndefined();
		expect((await capture([], "none")).reasoning.effort).toBeUndefined();
	});

	test("legacy ultra never reaches generic provider wire parameters", async () => {
		const body = await captureChat(new OpenAIProvider({ ...config, apiMode: "responses" }), {
			model: `${config.prefix}:unlisted`,
			reasoningEffort: "ultra" as ChatParams["reasoningEffort"],
		});
		expect(body.reasoning.effort).toBe("xhigh");
	});
	for (const apiMode of ["completions", "responses", "codex"] as const) {
		test(`OpenAI ${apiMode} chat and both utility paths enforce declared output/reasoning`, async () => {
			const provider = new OpenAIProvider({ ...config, apiMode, codexWebSocket: false });
			const body = await captureChat(provider, { reasoningEffort: "none", maxOutputTokens: 20000 });
			if (apiMode === "completions") {
				expect(body.max_tokens).toBe(2300);
				expect(body.max_output_tokens).toBeUndefined();
			} else if (apiMode === "responses") {
				expect(body.max_output_tokens).toBe(2300);
				expect(body.max_tokens).toBeUndefined();
			} else {
				// Only Codex endpoints omit the output ceiling.
				expect(body.max_output_tokens).toBeUndefined();
				expect(body.max_tokens).toBeUndefined();
			}
			expect(apiMode === "completions" ? body.reasoning_effort : body.reasoning?.effort).toBe(
				"low",
			);
			if (apiMode === "completions") {
				expect((await captureGenerate(provider, 77)).max_tokens).toBe(77);
				expect((await captureGenerate(provider, 20000, true)).max_tokens).toBe(2300);
			} else if (apiMode === "responses") {
				expect((await captureGenerate(provider, 77)).max_output_tokens).toBe(77);
				expect((await captureGenerate(provider, 20000, true)).max_output_tokens).toBe(2300);
			} else {
				expect((await captureGenerate(provider, 77)).max_output_tokens).toBeUndefined();
				expect((await captureGenerate(provider, 20000, true)).max_output_tokens).toBeUndefined();
			}
		});
	}
	test("both Codex WebSocket request constructors omit max_output_tokens but enforce reasoning", () => {
		for (const provider of [
			new OpenAIProvider({ ...config, apiMode: "codex" }),
			new CodexProvider({ useWebSocket: true }),
		]) {
			const instance = provider as unknown as {
				buildCodexWebSocketRequest?: (p: ChatParams) => any;
				buildResponsesWebSocketRequest?: (p: ChatParams) => any;
			};
			const body = (instance.buildCodexWebSocketRequest ??
				instance.buildResponsesWebSocketRequest)!.call(
				provider,
				params({ maxOutputTokens: 99, reasoningEffort: "max" }),
			);
			expect(body.max_output_tokens).toBeUndefined();
			expect(body.reasoning.effort).toBe("high");
		}
	});
	test("Anthropic chat and utility max_tokens use the same declared cap and legal thinking budget", async () => {
		const provider = new AnthropicProvider(config);
		const body = await captureChat(provider, { reasoningEffort: "none" });
		expect(body.max_tokens).toBe(2300);
		expect(body.thinking).toEqual({ type: "enabled", budget_tokens: 2299 });
		expect(body.output_config.effort).toBe("low");
		expect((await captureGenerate(provider, 1300)).max_tokens).toBe(1300);
		const count = requests.length;
		await expect(
			provider.generateWithMeta("hello", model, undefined, {
				maxOutputTokens: 700,
				reasoningEffort: "none",
			}),
		).rejects.toThrow("minimum thinking budget");
		expect(requests).toHaveLength(count);
		expect((await captureGenerate(provider, 99999, true)).max_tokens).toBe(2300);
	});
	for (const [name, Provider] of [
		["generateContent", GeminiProvider],
		["interactions", GeminiInteractionsProvider],
	] as const) {
		test(`Gemini ${name} propagates output caps through chat and utility paths`, async () => {
			const provider = new Provider(config);
			const value = (body: any) =>
				name === "generateContent"
					? body.generationConfig?.maxOutputTokens
					: body.generation_config?.max_output_tokens;
			expect(value(await captureChat(provider))).toBe(2300);
			expect(value(await captureGenerate(provider, 65))).toBe(65);
			expect(value(await captureGenerate(provider, 99999, true))).toBe(2300);
		});
	}
	test("fixed reasoning never receives a fabricated effort or a forbidden disable", async () => {
		setMetadata({
			supports_reasoning: true,
			reasoning_mode: "fixed",
			can_disable_reasoning: false,
		});
		const body = await captureChat(
			new OpenAIProvider({ ...config, apiMode: "codex", codexWebSocket: false }),
			{ reasoningEffort: "none" },
		);
		expect(body.reasoning?.effort).toBeUndefined();
	});
	test.each([{ reasoningLevels: ["low", "high", "max"] }, { reasoningLevels: [] }])(
		"local intensity tiers %j do not remove an independent request off switch",
		async ({ reasoningLevels }) => {
			setMetadata({ supports_reasoning: true, can_disable_reasoning: true });
			restoreOverrides = replaceModelOverridesForTests({
				connections: { [model]: { reasoningLevels } },
			});
			const provider = new OpenAIProvider({ ...config, apiMode: "codex", codexWebSocket: false });
			expect((await captureChat(provider, { reasoningEffort: "none" })).reasoning.effort).toBe(
				"none",
			);
			if (reasoningLevels.length === 0)
				expect(
					(await captureChat(provider, { reasoningEffort: "max" })).reasoning?.effort,
				).toBeUndefined();
		},
	);
	test("fixed-but-disableable reasoning preserves an explicit disable", async () => {
		setMetadata({ supports_reasoning: true, reasoning_mode: "fixed", can_disable_reasoning: true });
		const body = await captureChat(
			new OpenAIProvider({ ...config, apiMode: "codex", codexWebSocket: false }),
			{ reasoningEffort: "none" },
		);
		expect(body.reasoning.effort).toBe("none");
		const enabled = await captureChat(
			new OpenAIProvider({ ...config, apiMode: "codex", codexWebSocket: false }),
			{ reasoningEffort: "max" },
		);
		expect(enabled.reasoning?.effort).toBeUndefined();
		const followed = await captureChat(
			new OpenAIProvider({ ...config, apiMode: "codex", codexWebSocket: false }),
			{ reasoningEffort: undefined },
		);
		expect(followed.reasoning?.effort).toBeUndefined();
	});
	test("Gemini disable respects the adapter mapping rather than silently enabling thinking", async () => {
		setMetadata({
			supports_reasoning: true,
			can_disable_reasoning: true,
			reasoning_mode: "budget",
		});
		const body = await captureChat(new GeminiProvider(config), { reasoningEffort: "none" });
		expect(body.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });
		const count = requests.length;
		await expect(
			new GeminiInteractionsProvider(config).chat(params({ reasoningEffort: "none" })).next(),
		).rejects.toThrow("generateContent");
		expect(requests).toHaveLength(count);
	});
	test("known unsupported reasoning sends no thinking configuration", async () => {
		setMetadata({ supports_reasoning: false });
		for (const provider of [
			new OpenAIProvider({ ...config, apiMode: "codex", codexWebSocket: false }),
			new AnthropicProvider(config),
			new GeminiProvider(config),
			new GeminiInteractionsProvider(config),
		]) {
			const body = await captureChat(provider, { reasoningEffort: "max" });
			expect(body.reasoning).toBeUndefined();
			expect(body.thinking).toBeUndefined();
			expect(body.output_config).toBeUndefined();
			expect(body.generationConfig?.thinkingConfig).toBeUndefined();
			expect(body.generation_config?.thinking_level).toBeUndefined();
		}
	});
	test("known unsupported current and history images fail before transport without mutating history", async () => {
		setMetadata({ supported_modalities: ["text"], supported_output_modalities: ["image"] });
		for (const provider of [
			new OpenAIProvider({ ...config, apiMode: "responses" }),
			new AnthropicProvider(config),
			new GeminiProvider(config),
			new GeminiInteractionsProvider(config),
		]) {
			await expect(
				provider.chat(params({ images: [{ format: "png", base64: "AA==" }] })).next(),
			).rejects.toThrow("image input");
		}
		const history = [
			{ role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,AA==" }] },
		];
		const snapshot = structuredClone(history);
		await expect(
			new OpenAIProvider({ ...config, apiMode: "responses" }).chat(params({ history })).next(),
		).rejects.toThrow("image input");
		expect(history).toEqual(snapshot);
		expect(requests).toHaveLength(0);
	});
	for (const channelType of ["openai", "responses", "anthropic"]) {
		test.each(["low", "xhigh", "none"] as const)(
			`NUG ${channelType} DeepSeek honors gateway tiers for %s`,
			async (effort) => {
				const nugConfig = { ...config, id: "deepseek-nug", prefix: "deepseek-nug" };
				settings.nugProviders = [...(savedNug ?? []), nugConfig];
				setNugCachedModels(nugConfig.id, [
					{
						id: "channel:deepseek-v4-pro",
						channel: "channel",
						channelType,
						model: "deepseek-v4-pro",
						effortLevels: ["none", "low", "medium", "high", "max"],
					},
				]);
				const body = await captureChat(new NugProvider(nugConfig), {
					model: "deepseek-nug:channel:deepseek-v4-pro",
					reasoningEffort: effort,
				});
				const expected = effort === "xhigh" ? "max" : effort;
				if (channelType === "responses") {
					expect(body.reasoning.effort).toBe(expected);
				} else if (effort === "none") {
					expect(body.thinking).toEqual({ type: "disabled" });
					expect(body.output_config).toBeUndefined();
					expect(body.reasoning_effort).toBeUndefined();
				} else if (channelType === "anthropic") {
					expect(body.output_config).toEqual({ effort: expected });
				} else {
					expect(body.reasoning_effort).toBe(expected);
				}
			},
		);
	}
	for (const channelType of ["openai", "responses", "codex", "anthropic"]) {
		test(`NUG ${channelType} model reporting no thinking tiers sends no effort`, async () => {
			// The bug this guards: the frontend hides the tier menu for such a model, but
			// the cached narrator effort (`xhigh`) was still sent, and the gateway answered
			// `400 reasoning effort "xhigh" is not supported by model metadata`.
			const nugConfig = { ...config, id: "tierless-nug", prefix: "tierless-nug" };
			settings.nugProviders = [...(savedNug ?? []), nugConfig];
			setNugCachedModels(nugConfig.id, [
				{
					id: "channel:gemini-3.8-flash-high",
					channel: "channel",
					channelType,
					model: "gemini-3.8-flash-high",
					effortLevels: [],
				},
			]);
			const body = await captureChat(new NugProvider(nugConfig), {
				model: "tierless-nug:channel:gemini-3.8-flash-high",
				reasoningEffort: "xhigh",
			});
			if (channelType === "anthropic") {
				expect(body.output_config).toBeUndefined();
			} else if (channelType === "responses") {
				expect(body.reasoning).toBeUndefined();
			} else if (channelType === "openai") {
				expect(body.reasoning_effort).toBeUndefined();
			} else {
				// Keep the Codex summary contract without claiming an unsupported effort.
				expect(body.reasoning).toEqual({ summary: "auto" });
			}
		});
	}
	test("NUG legacy metadata envelope declaring no tiers drops the effort", async () => {
		// The shape current gateways actually send: a grouped v1 envelope instead of a
		// complete card. Its `reasoning.levels: []` has to reach request building.
		const nugConfig = { ...config, id: "envelope-nug", prefix: "envelope-nug" };
		settings.nugProviders = [...(savedNug ?? []), nugConfig];
		setNugCachedModels(nugConfig.id, [
			{
				id: "antigravity:gemini-3.8-flash-high",
				channel: "antigravity",
				channelType: "anthropic",
				model: "gemini-3.8-flash-high",
				effortLevels: [],
				metadata: { schemaVersion: 1, metadata: { reasoning: { levels: [] } } },
			},
		]);
		const body = await captureChat(new NugProvider(nugConfig), {
			model: "envelope-nug:antigravity:gemini-3.8-flash-high",
			reasoningEffort: "xhigh",
		});
		expect(body.output_config).toBeUndefined();
		// Thinking itself stays enabled: only the tier ladder is declared absent.
		expect(body.thinking?.type).not.toBe("disabled");
	});
	test("NUG complete card without reasoning keys still honors the gateway tier list", async () => {
		// A new gateway may send a complete card that says nothing about reasoning while
		// its top-level `effortLevels` states "no tiers". The discovery layer has to carry
		// that claim, otherwise menu and request disagree again.
		const nugConfig = { ...config, id: "card-nug", prefix: "card-nug" };
		settings.nugProviders = [...(savedNug ?? []), nugConfig];
		setNugCachedModels(nugConfig.id, [
			{
				id: "channel:gemini-3.8-flash-high",
				channel: "channel",
				channelType: "anthropic",
				model: "gemini-3.8-flash-high",
				effortLevels: [],
				modelCard: { schemaVersion: 2, metadata: { max_output_tokens: 4000 } },
			},
		]);
		const body = await captureChat(new NugProvider(nugConfig), {
			model: "card-nug:channel:gemini-3.8-flash-high",
			reasoningEffort: "xhigh",
		});
		expect(body.output_config).toBeUndefined();
	});
	for (const channelType of ["openai", "responses", "codex", "anthropic"]) {
		test(`NUG ${channelType} delegate retains the entry's own override`, async () => {
			const nugConfig = { ...config, id: "runtime-nug", prefix: "runtime-nug" };
			settings.nugProviders = [...(savedNug ?? []), nugConfig];
			setNugCachedModels(nugConfig.id, [
				{ id: "channel:opaque", channel: "channel", channelType, model: "opaque" },
			]);
			// The gateway entry's own override, by its full model value.
			restoreOverrides = replaceModelOverridesForTests({
				connections: { "runtime-nug:channel:opaque": { maxOutputTokens: 101 } },
			});
			const body = await captureChat(new NugProvider(nugConfig), {
				model: "runtime-nug:channel:opaque",
			});
			// Only the Codex channel omits output ceiling fields.
			if (channelType === "openai") {
				expect(body.max_tokens).toBe(101);
				expect(body.max_output_tokens).toBeUndefined();
			} else if (channelType === "anthropic") {
				expect(body.max_tokens).toBe(101);
			} else if (channelType === "responses") {
				expect(body.max_output_tokens).toBe(101);
				expect(body.max_tokens).toBeUndefined();
			} else {
				expect(body.max_tokens).toBeUndefined();
				expect(body.max_output_tokens).toBeUndefined();
			}
			expect(body.model).toBe("channel:opaque");
			await expect(
				new NugProvider(nugConfig).generateWithMeta(
					"utility",
					"runtime-nug:channel:opaque",
					undefined,
					{ maxOutputTokens: 51 },
				),
			).rejects.toThrow();
			const utility = requests.at(-1)!;
			if (channelType === "openai" || channelType === "anthropic") {
				expect(utility.max_tokens).toBe(51);
			} else if (channelType === "responses") {
				expect(utility.max_output_tokens).toBe(51);
				expect(utility.max_tokens).toBeUndefined();
			} else {
				expect(utility.max_tokens).toBeUndefined();
				expect(utility.max_output_tokens).toBeUndefined();
			}
			expect(utility.model).toBe("channel:opaque");
		});
	}
});

describe("native search and context policy", () => {
	test("search scope injects native search into a direct Codex-compatible request with native disabled globally", async () => {
		setMetadata({ supports_web_search: true });
		settings.search = {
			...settings.search,
			customProviders: [],
			channels: [{ id: "native", kind: "native", enabled: false }],
		};
		const provider = new OpenAIProvider({
			...config,
			apiMode: "codex",
			codexWebSocket: false,
			codexImageGeneration: false,
		});
		const scoped = await withSearchExecutionScope(
			{ provider: config.prefix, model, maxTurns: 2 },
			() => captureChat(provider),
		);
		expect(scoped.tools.some((tool: { type: string }) => tool.type === "web_search")).toBe(true);
		const normal = await captureChat(provider);
		expect(normal.tools.some((tool: { type: string }) => tool.type === "web_search")).toBe(false);
	});
	test("NUG Codex native search uses provider identity, not the reasoning channel identity", async () => {
		const nugConfig = { ...config, id: "scope-nug", prefix: "scope-nug" };
		settings.nugProviders = [nugConfig];
		setNugCachedModels(nugConfig.id, [
			{ id: "channel:opaque", channel: "channel", channelType: "codex", model: "opaque" },
		]);
		settings.search = {
			...settings.search,
			customProviders: [],
			channels: [{ id: "native", kind: "native", enabled: false }],
		};
		const scopedModel = `${nugConfig.prefix}:channel:opaque`;
		const provider = new NugProvider(nugConfig);
		const scoped = await withSearchExecutionScope(
			{ provider: nugConfig.prefix, model: scopedModel, maxTurns: 2 },
			() => captureChat(provider, { model: scopedModel }),
		);
		expect(scoped.model).toBe("channel:opaque");
		expect(scoped.tools.some((tool: { type: string }) => tool.type === "web_search")).toBe(true);
		const normal = await captureChat(provider, { model: scopedModel });
		expect(normal.tools.some((tool: { type: string }) => tool.type === "web_search")).toBe(false);
	});
	test("Codex model gating removes inline search but retains ordinary WebSearch", async () => {
		setMetadata({ supports_web_search: false });
		settings.search = {
			...settings.search,
			customProviders: settings.search?.customProviders ?? [],
			channels: [{ id: "native", kind: "native", enabled: true }],
		};
		const body = await captureChat(
			new OpenAIProvider({ ...config, apiMode: "codex", codexWebSocket: false }),
			{
				tools: [{ type: "web_search" }, { type: "function", name: "WebSearch", parameters: {} }],
			},
		);
		expect(body.tools.some((tool: { type: string }) => tool.type === "web_search")).toBe(false);
		expect(body.tools.some((tool: { name?: string }) => tool.name === "WebSearch")).toBe(true);
	});
	test("local provider opt-out wins over declared native search support", () => {
		setMetadata({ supports_web_search: true });
		settings.openaiProviders = [{ ...config, apiMode: "codex", codexWebSearch: false }];
		expect(usesInlineNativeSearch(config.prefix, model)).toBe(false);
	});
	test("model-level native denial falls through to the next ordinary search channel", async () => {
		setMetadata({ supports_web_search: false });
		const fallbackId = "metadata-fallback";
		settings.search = {
			...settings.search,
			customProviders: [
				{
					id: fallbackId,
					name: "Fallback",
					protocol: "zhipu-web-search-v1",
					baseUrl: "https://fallback.invalid/search",
					apiKey: "key",
				},
			],
			channels: [
				{ id: "native", kind: "native", enabled: true },
				{
					id: customSearchChannelId(fallbackId),
					kind: "custom-api",
					providerId: fallbackId,
					enabled: true,
				},
			],
		};
		const urls: string[] = [];
		globalThis.fetch = (async (input) => {
			urls.push(String(input));
			return Response.json({
				search_result: [
					{ title: "Fallback result", link: "https://result.invalid", content: "matched" },
				],
			});
		}) as typeof fetch;
		const result = await executeSearch({ query: "test", provider: config.prefix, model });
		expect(urls).toHaveLength(1);
		expect(urls[0]).toContain("fallback.invalid");
		expect(JSON.stringify(result)).toContain("Fallback result");
	});
	test("declared unsupported native search keeps the ordinary search entry point", async () => {
		setMetadata({ supports_web_search: false });
		expect(usesInlineNativeSearch(config.prefix, model)).toBe(false);
		expect(usesSideRequestNativeSearch(config.prefix, model)).toBe(false);
		expect(supportsNativeSearch(config.prefix, model)).toBe(false);
		await expect(
			new AnthropicProvider({ ...config, officialApi: true }).performWebSearch({
				model,
				query: "test",
			}),
		).rejects.toThrow("native search");
		expect(requests).toHaveLength(0);
	});
	test("declared true does not invent an inline adapter for Gemini", () => {
		setMetadata({ supports_web_search: true });
		expect(usesInlineNativeSearch("gemini", model)).toBe(false);
	});
	test("a provider entry's own context window is not raised by the Anthropic official floor", () => {
		restoreOverrides = replaceModelOverridesForTests({
			connections: {
				[`${config.prefix}:claude-opus-4-8`]: { contextWindow: 32000, maxOutputTokens: 16000 },
			},
		});
		expect(
			getAnthropicEffectiveContextWindow(`${config.prefix}:claude-opus-4-8`, {
				...config,
				officialApi: true,
			}),
		).toBe(32000);
	});
});
