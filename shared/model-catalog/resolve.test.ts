import { describe, expect, test } from "bun:test";
import { modelCardView } from "./card";
import bundledCatalog from "./dist/catalog.json";
import {
	normalizeOverride,
	overrideToRaw,
	OverrideValidationError,
	rawToOverride,
} from "./override";
import { modelProfile } from "./profile";
import {
	captureCatalogBaseline,
	identifyModel,
	parseModelBaseline,
	resolveModelCard,
	resolveSavedModelCard,
} from "./resolve";
import type { RawCatalog } from "./schema/catalog";

const catalog = bundledCatalog as RawCatalog;
const profile = (input: Omit<Parameters<typeof resolveModelCard>[0], "catalog">) =>
	modelProfile(resolveModelCard({ catalog, ...input }));

describe("identity", () => {
	test("exact, alias, dated suffix and vendor-prefixed ids reach the same model", () => {
		for (const id of [
			"claude-opus-4-6",
			"claude-opus-4.6",
			"claude-opus-4-6-20260101",
			"anthropic/claude-opus-4.6",
		])
			expect(identifyModel(catalog, { upstreamModelId: id }).modelId).toBe("claude-opus-4-6");
	});

	test("Claude 5.6 Copilot cards inherit the right model without stealing pinned 5.5 IDs", () => {
		for (const tier of ["opus", "sonnet"]) {
			const upstreamModelId = `claude-${tier}-5.6`;
			const card = resolveModelCard({
				catalog,
				query: { providerKey: "github-copilot", upstreamModelId },
			});
			expect(card.modelId).toBe(`claude-${tier}-5-6`);
			expect(card.variantId).toBe(`${upstreamModelId}@github-copilot`);
			expect(card.metadata).toMatchObject({
				default_reasoning_effort: "medium",
				reasoning_effort_levels: ["low", "medium", "high", "xhigh", "max"],
				can_disable_reasoning: false,
				cache_read_input_token_cost: tier === "opus" ? 2e-7 : 1e-7,
			});
			expect(identifyModel(catalog, { upstreamModelId: `claude-${tier}-5.5` }).modelId).toBe(
				`claude-${tier}-5-5`,
			);
		}
	});

	test("a provider variant wins for its own channel only", () => {
		expect(
			identifyModel(catalog, { upstreamModelId: "gpt-5.5", providerKey: "codex" }),
		).toMatchObject({
			modelId: "gpt-5.5",
			variantId: "gpt-5.5@codex",
		});
		expect(identifyModel(catalog, { upstreamModelId: "gpt-5.5" }).variantId).toBeUndefined();
	});

	test("bundled Neon variants inherit official reference prices in USD per million tokens", () => {
		const prices = {
			input_cost_per_token: "3",
			output_cost_per_token: "15",
			output_cost_per_reasoning_token: "15",
			cache_read_input_token_cost: "0.15",
			input_cost_per_token_batches: "1.5",
			output_cost_per_token_batches: "7.5",
			cache_read_input_token_cost_batches: "0.075",
			input_cost_per_token_flex: "1.5",
			output_cost_per_token_flex: "7.5",
			cache_read_input_token_cost_flex: "0.075",
			input_cost_per_token_priority: "5.4",
			output_cost_per_token_priority: "27",
			cache_read_input_token_cost_priority: "0.27",
		};
		for (const [providerKey, upstreamModelId] of [
			["devin", "gemini-4-neon"],
			["antigravity", "gemini-4-neon-low"],
			["antigravity", "gemini-4-neon-medium"],
			["antigravity", "gemini-4-neon-high"],
			["antigravity", "gemini-4-neon-xhigh"],
		] as const) {
			const card = resolveModelCard({ catalog, query: { providerKey, upstreamModelId } });
			expect(card.modelId).toBe("gemini-4-neon");
			expect(card.variantId).toBe(`${upstreamModelId}@${providerKey}`);
			const view = modelCardView(card.metadata);
			expect(view.prices.map((group) => group.tier)).toEqual([
				"standard",
				"batch",
				"flex",
				"priority",
			]);
			const rows = view.prices.flatMap((group) => group.rows);
			// Exact equality also rejects invented explicit cache-write prices.
			expect(Object.fromEntries(rows.map((row) => [row.key, row.displayRate]))).toEqual(prices);
			for (const row of rows) {
				expect(row.currency).toBe("USD");
				expect(row.displayQuantity).toBe(1_000_000);
				expect(card.provenance[row.key]).toMatchObject({
					layer: "preset-model",
					id: "gemini-4-neon",
				});
			}
		}
	});

	test("an unknown id resolves to nothing instead of throwing", () => {
		const card = resolveModelCard({ catalog, query: { upstreamModelId: "no-such-model-x" } });
		expect(card.matchedVia).toBe("none");
		expect(card.metadata).toEqual({});
	});

	test("a prefix look-alike borrows limits but never prices", () => {
		const card = resolveModelCard({ catalog, query: { upstreamModelId: "claude-opus-4-6-foo" } });
		expect(card.matchedVia).toBe("prefix");
		expect(modelProfile(card).contextWindow).toBeGreaterThan(0);
		expect(modelProfile(card).referencePricing?.input).toBeUndefined();
	});
});

describe("saved recommendations", () => {
	test("a weak variant borrows only permitted fields even after explicit assignment", () => {
		const fixture: RawCatalog = {
			...catalog,
			models: [{ id: "example", metadata: { max_input_tokens: 50000, input_cost_per_token: 1 } }],
			variants: [
				{
					id: "example@relay",
					modelId: "example",
					providerKey: "relay",
					upstreamModelIds: ["example"],
					matches: { prefixes: ["example-"], fields: ["limits", "reasoning.levels"] },
					status: "unverified",
					metadata: {
						max_input_tokens: 40000,
						reasoning_effort_levels: ["high"],
						supports_vision: true,
					},
				},
			],
		};
		const query = { providerKey: "relay", upstreamModelId: "example-fast" };
		const captured = captureCatalogBaseline(fixture, query);
		expect(captured.model?.metadata).toEqual({ max_input_tokens: 50000 });
		expect(captured.variant?.metadata).toEqual({
			max_input_tokens: 40000,
			reasoning_effort_levels: ["high"],
		});
		fixture.variants[0]!.metadata.max_input_tokens = 500;
		const identity = {
			modelId: "user-model",
			matchedVia: "exact" as const,
			baseline: parseModelBaseline(JSON.parse(JSON.stringify(captured))),
		};
		const card = resolveSavedModelCard({
			identity,
			modelOverrides: new Map([["user-model", { contextWindow: 90000 }]]),
		});
		expect(card.metadata.max_input_tokens).toBe(40000);
		expect(card.provenance.max_input_tokens).toMatchObject({
			id: "example@relay",
			layer: "preset-variant",
			legacy: true,
		});
		expect(card.provenance.working_context_tokens).toMatchObject({
			id: "user-model",
			layer: "local-model",
		});
		expect(modelProfile(card).contextWindow).toBe(90000);
		expect(modelProfile(card).referencePricing).toBeUndefined();
	});

	test("only model fields persist; current, absent, empty and invalid discovery stay distinct", () => {
		const baseline = captureCatalogBaseline(
			catalog,
			{ upstreamModelId: "opaque-local" },
			{
				context_window: 20000,
				max_output_tokens: 4000,
				request: { body: "private" },
				service_tiers: [{ id: "priority", headers: "private" }],
				reasoning_effort_levels: [],
			},
			[],
		);
		expect(JSON.stringify(baseline)).not.toContain("private");
		expect(baseline.gatewayEffortLevels).toEqual([]);
		const identity = { modelId: "local", matchedVia: "exact" as const, baseline };
		expect(resolveSavedModelCard({ identity, discovered: {} }).metadata).toEqual({
			context_window: 20000,
			max_output_tokens: 4000,
			service_tiers: ["priority"],
			reasoning_effort_levels: [],
		});
		expect(
			resolveSavedModelCard({
				identity,
				discovered: { max_output_tokens: 80000, reasoning_effort_levels: null },
			}).metadata,
		).toEqual({ max_output_tokens: 80000, reasoning_effort_levels: null });
		expect(() => parseModelBaseline({ ...baseline, discovered: { api_key: "private" } })).toThrow(
			"operational",
		);
		expect(() =>
			parseModelBaseline({ ...baseline, model: { id: "m", metadata: { max_input_tokens: -1 } } }),
		).toThrow("positive");
		expect(() => parseModelBaseline({ ...baseline, gatewayEffortLevels: [null] })).toThrow(
			"effort",
		);
	});
});

describe("layers", () => {
	const query = { upstreamModelId: "claude-opus-4-6" };

	test("discovered beats the catalog; a provider-entry override beats a model-wide one", () => {
		expect(profile({ query, discovered: { max_input_tokens: 500_000 } }).contextWindow).toBe(
			500_000,
		);
		const both = profile({
			query,
			modelOverrides: new Map([
				["claude-opus-4-6", { contextWindow: 300_000, maxOutputTokens: 9_000 }],
			]),
			connectionOverride: { contextWindow: 200_000 },
		});
		expect(both.contextWindow).toBe(200_000);
		expect(both.contextWindowSource?.layer).toBe("local-connection");
		expect(both.maxOutputTokens).toBe(9_000);
	});

	test("a model-wide override does not reach a look-alike", () => {
		const modelOverrides = new Map([["claude-opus-4-6", { maxOutputTokens: 1_234 }]]);
		expect(
			profile({ query: { upstreamModelId: "claude-opus-4-6-foo" }, modelOverrides })
				.maxOutputTokens,
		).not.toBe(1_234);
	});

	test("prices are USD per million in the override and per token in the card", () => {
		const card = resolveModelCard({
			catalog,
			query,
			connectionOverride: { prices: { input: "3" } },
		});
		expect(card.metadata.input_cost_per_token).toBe("0.000003");
		expect(modelProfile(card).referencePricing?.input).toBe("3");
	});

	test("a default level the effective levels drop is removed, not thrown", () => {
		const card = resolveModelCard({
			catalog,
			query: { upstreamModelId: "deepseek-v4-pro" },
			discovered: { default_reasoning_effort: "medium" },
			connectionOverride: { reasoningLevels: ["low", "high"] },
		});
		expect(modelProfile(card).reasoning.defaultLevel).toBeUndefined();
	});
});

describe("overrides", () => {
	test("off is independent of the intensity ladder, including empty and legacy ladders", () => {
		for (const reasoningLevels of [[], ["low", "high"], ["none", "high"]]) {
			const override = normalizeOverride({
				reasoningLevels,
				canDisableReasoning: true,
				defaultReasoningLevel: "none",
			});
			expect(rawToOverride(overrideToRaw(override))).toEqual(override);
			expect(
				profile({ query: { upstreamModelId: "opaque" }, connectionOverride: override }).reasoning
					.defaultLevel,
			).toBe("none");
		}
		expect(() =>
			normalizeOverride({ canDisableReasoning: false, defaultReasoningLevel: "none" }),
		).toThrow(OverrideValidationError);
		expect(
			profile({
				query: { upstreamModelId: "deepseek-v4-pro" },
				modelOverrides: new Map([
					["deepseek-v4-pro", { defaultReasoningLevel: "none", canDisableReasoning: true }],
				]),
				connectionOverride: { canDisableReasoning: false },
			}).reasoning.defaultLevel,
		).toBe("low");
	});

	test("an inherited local preference follows the new ladder without rewriting the model override", () => {
		const model = "deepseek-v4-pro";
		const modelOverrides = new Map([[model, { defaultReasoningLevel: "low" as const }]]);
		const card = resolveModelCard({
			catalog,
			query: { upstreamModelId: model },
			modelOverrides,
			connectionOverride: { reasoningLevels: ["high", "max"], canDisableReasoning: true },
		});
		expect(modelProfile(card).reasoning.defaultLevel).toBe("high");
		expect(card.provenance.default_reasoning_effort?.layer).toBe("local-model");
		expect(modelOverrides.get(model)?.defaultReasoningLevel).toBe("low");
	});

	test("rejects bad values with the field that caused them", () => {
		const reject = (input: unknown) => {
			try {
				normalizeOverride(input);
			} catch (error) {
				return error instanceof OverrideValidationError ? error.field : "other";
			}
			return "accepted";
		};
		expect(reject({ contextWindow: 0 })).toBe("contextWindow");
		expect(reject({ inputModalities: ["image"] })).toBe("inputModalities");
		expect(reject({ reasoningLevels: ["turbo"] })).toBe("reasoningLevels");
		expect(reject({ reasoningLevels: ["low"], defaultReasoningLevel: "high" })).toBe(
			"defaultReasoningLevel",
		);
		expect(reject({ prices: { input: "-1" } })).toBe("prices.input");
		expect(reject({ contextWindow: null, unknownKey: 1 })).toBe("accepted");
	});

	test("an old raw layer converts to the typed fields it can express", () => {
		expect(
			rawToOverride({
				working_context_tokens: 64_000,
				max_input_tokens: 999,
				supports_vision: true,
				output_cost_per_token: "0.000015",
				mode: "chat",
			}),
		).toEqual({
			contextWindow: 64_000,
			inputModalities: ["text", "image"],
			prices: { output: "15" },
		});
		expect(overrideToRaw({ contextWindow: 64_000, toolLoadingModes: [] })).toEqual({
			working_context_tokens: 64_000,
			tool_loading_modes: [],
		});
	});
});
