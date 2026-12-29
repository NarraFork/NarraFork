import { describe, expect, test } from "bun:test";
import bundledCatalog from "@shared/model-catalog/dist/catalog.json";
import { type CatalogQuery, resolveModelCard } from "@shared/model-catalog/resolve";
import type { RawCatalog, RawMetadata } from "@shared/model-catalog/schema/catalog";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ModelOption } from "../../../lib/constants";
import {
	useModelSelection,
	type UseModelSelectionOptions,
	type UseModelSelectionResult,
} from "./use-model-selection";

const catalog = bundledCatalog as RawCatalog;
const resolveCard = (query: CatalogQuery, discovered?: RawMetadata) =>
	resolveModelCard({ catalog, query, discovered });

function select(
	model = "deepseek-v4-pro",
	overrides: Partial<UseModelSelectionOptions> = {},
): UseModelSelectionResult {
	let result: UseModelSelectionResult | undefined;
	function Harness() {
		result = useModelSelection({
			narratorId: "narrator",
			resolvedModel: `relay:${model}`,
			resolvedBareModel: model,
			resolvedModelOption: undefined,
			narratorReasoningEffort: "low",
			settingsData: {},
			modelCard: resolveCard({ upstreamModelId: model }),
			reasoningEffortMutation: { mutate: () => {} },
			updateSettingsMutation: { mutate: () => {} },
			...overrides,
		});
		return null;
	}
	renderToStaticMarkup(createElement(Harness));
	if (!result) throw new Error("Hook did not render");
	return result;
}

test("Auto speed options don't depend on the last observed route or imply Codex quota", () => {
	for (const observed of [true, false]) {
		const selection = select("gpt-6.2-sol", {
			modelSummary: {
				selection: { value: "auto:gpt-6.2-sol", label: "GPT" },
				state: observed ? "observed" : "not-observed",
				concreteValue: observed ? "relay:gpt-6.2-sol" : null,
				resolvedProvider: observed ? "relay" : null,
				resolvedBareModel: observed ? "gpt-6.2-sol" : null,
				settingsRevision: 1,
				revision: "test",
				reasoning: {},
				capabilities: observed ? { channelType: "responses" } : undefined,
				fastModeTiers: ["priority", "ultrafast"],
			},
		});
		expect(selection.fastModeTiers).toEqual(["priority", "ultrafast"]);
		expect(selection.isCodexChannelModel).toBe(false);
		expect(selection.codexAccountPrefix).toBeUndefined();
	}
});

test("a Codex account group counts as Codex and shows its own quota", () => {
	const settingsData = { codexGroups: [{ prefix: "codex-2" }] };
	const own = select("gpt-6.1-sol", { resolvedModel: "codex-2:gpt-6.1-sol", settingsData });
	expect([own.codexAccountPrefix, own.isCodexChannelModel]).toEqual(["codex-2", true]);
	const deleted = select("gpt-6.1-sol", {
		resolvedModel: "codex-2:gpt-6.1-sol",
		settingsData: { codexGroups: [] },
	});
	expect(deleted.codexAccountPrefix).toBeUndefined();
});

describe("model-card reasoning selection", () => {
	test("the active source's local default ranks below session and inheritance but above global", () => {
		const summary = {
			selection: { value: "auto:opaque", label: "Opaque" },
			state: "observed" as const,
			concreteValue: "one:opaque",
			resolvedProvider: "one",
			resolvedBareModel: "opaque",
			settingsRevision: 1,
			revision: "1",
			reasoning: { levels: ["low", "high", "max"], canDisable: true, defaultLevel: "high" },
			provenance: { reasoning: "discovered", reasoningDefault: "local-connection" },
		};
		const args = {
			modelSummary: summary,
			narratorReasoningEffort: null,
			settingsData: { agent: { defaultReasoningEffort: "max" } },
		};
		expect(select("opaque", args).displayedReasoningEffort).toBe("high");
		expect(
			select("opaque", { ...args, inheritedReasoningEffort: "low" }).displayedReasoningEffort,
		).toBe("low");
		const explicit = select("opaque", {
			...args,
			narratorReasoningEffort: "none",
			inheritedReasoningEffort: "low",
		});
		expect(explicit.displayedReasoningEffort).toBe("none");
		expect(explicit.defaultReasoningEffort).toBe("low");
		const next = {
			...summary,
			concreteValue: "two:opaque",
			resolvedProvider: "two",
			reasoning: { ...summary.reasoning, levels: ["high", "max"] },
			provenance: { reasoning: "local-connection", reasoningDefault: "preset-model" },
		};
		expect(select("opaque", { ...args, modelSummary: next }).displayedReasoningEffort).toBe("max");
		expect(
			select("opaque", { ...args, modelSummary: next, narratorReasoningEffort: "low" })
				.displayedReasoningEffort,
		).toBe("high");
	});

	test.each(["gpt-6.2-sol", "gpt-6.2-astra"])(
		"exact Codex route for %s gets xhigh and max but not none without a declaration",
		(model) => {
			const selection = select(model, {
				resolvedModel: `relay:codex:${model}`,
				resolvedModelOption: { channelType: "codex", bareModel: model } as ModelOption,
				narratorReasoningEffort: "ultra",
			});
			expect(selection.reasoningEffortOptions).toEqual(["low", "medium", "high", "xhigh", "max"]);
			expect(selection.displayedReasoningEffort).toBe("xhigh");
		},
	);

	test("a per-model protocol switch beats a Codex connection default", () => {
		const model = "gpt-6.2-sol";
		const settingsData = { openaiProviders: [{ prefix: "relay", apiMode: "codex" }] };
		expect(select(model, { settingsData }).reasoningEffortOptions).toEqual([
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		]);
		const selection = select(model, {
			settingsData: {
				...settingsData,
				agent: {
					modelProtocols: { [`relay:${model}`]: "openai-responses" },
					modelProtocolOverrides: { [`relay:${model}`]: "completions-compatible" },
				},
			},
		});
		expect(selection.reasoningEffortOptions).not.toEqual(["low", "medium", "high", "xhigh", "max"]);
	});

	test("a saved none displays the lowest allowed tier, not a different card default", () => {
		const model = "gpt-6.2-sol";
		const selection = select(model, {
			modelCard: resolveCard({ upstreamModelId: model }, { default_reasoning_effort: "max" }),
			resolvedModelOption: {
				channelType: "codex",
				bareModel: model,
				effortLevels: ["high", "low"],
			} as ModelOption,
			narratorReasoningEffort: "none",
		});
		expect(selection.displayedReasoningEffort).toBe("low");
	});

	test("Codex menu keeps explicit route tiers and never promotes ultra into a tier", () => {
		const model = "gpt-6.2-sol";
		const route = (effortLevels: string[]) =>
			select(model, {
				resolvedModel: `relay:account:${model}`,
				resolvedModelOption: {
					channelType: "codex",
					bareModel: model,
					effortLevels,
				} as ModelOption,
			});
		expect(route(["low", "high", "ultra"]).reasoningEffortOptions).toEqual(["low", "high"]);
		expect(route(["none", "high", "ultra"]).reasoningEffortOptions).toEqual(["none", "high"]);
		expect(route(["ultra"]).supportsReasoningEffort).toBe(false);
		expect(route([]).reasoningEffortOptions).toEqual([]);
	});
	test.each([
		"deepseek-v4-flash",
		"deepseek-v4-pro",
		"deepseek-flash",
		"deepseek-v4.1-flash",
		"deepseek-v4.1-flash-1017",
	])("%s uses the card's low/high/max ladder, not the old vendor table", (model) => {
		const selection = select(model);
		expect(selection.reasoningEffortOptions).toEqual(["none", "low", "high", "max"]);
		expect(selection.displayedReasoningEffort).toBe("low");
	});

	test("fixed catalog metadata offers only off and distinguishes enabled/default state", () => {
		const modelCard = resolveCard(
			{ upstreamModelId: "opaque-fixed" },
			{
				supports_reasoning: true,
				reasoning_mode: "fixed",
				can_disable_reasoning: true,
			},
		);
		for (const narratorReasoningEffort of [null, "max", "none"]) {
			const selection = select("opaque-fixed", { modelCard, narratorReasoningEffort });
			expect(selection.supportsReasoningEffort).toBe(true);
			expect(selection.reasoningEffortOptions).toEqual(["none"]);
			expect(selection.displayedReasoningEffort).toBe(
				narratorReasoningEffort === "none" ? "none" : "enabled",
			);
			expect(selection.reasoningFollowsDefault).toBe(narratorReasoningEffort == null);
		}
	});

	test("Haiku 5.5 uses explicit card tiers including xhigh", () => {
		const selection = select("claude-haiku-5-5", {
			narratorReasoningEffort: "xhigh",
		});
		expect(selection.reasoningEffortOptions).toEqual([
			"none",
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		]);
		expect(selection.displayedReasoningEffort).toBe("xhigh");
	});

	test.each([
		["none", "none"],
		["low", "low"],
		["medium", "high"],
		["high", "high"],
		["xhigh", "high"],
		["max", "max"],
	])("normalizes the stored %s selection to %s", (effort, expected) => {
		expect(select(undefined, { narratorReasoningEffort: effort }).displayedReasoningEffort).toBe(
			expected,
		);
	});

	test("follow-default and follow-parent subagents use the same declared clamp", () => {
		expect(
			select(undefined, {
				narratorReasoningEffort: null,
				settingsData: { agent: { defaultReasoningEffort: "low" } },
			}).displayedReasoningEffort,
		).toBe("low");
		expect(
			select(undefined, {
				narratorReasoningEffort: null,
				inheritedReasoningEffort: "xhigh",
				settingsData: { agent: { defaultReasoningEffort: "max" } },
			}).displayedReasoningEffort,
		).toBe("high");
	});

	test("gateway declarations beat vendor identity and preset legacy migration", () => {
		const selection = select(undefined, {
			narratorReasoningEffort: "xhigh",
			resolvedModelOption: {
				channelType: "openai",
				effortLevels: ["low", "medium", "high", "max"],
			} as ModelOption,
		});
		expect(selection.reasoningEffortOptions).toEqual(["low", "medium", "high", "max"]);
		expect(selection.displayedReasoningEffort).toBe("max");
		expect(
			select(undefined, {
				resolvedModelOption: { effortLevels: [], channelType: "openai" } as unknown as ModelOption,
			}).supportsReasoningEffort,
		).toBe(false);
	});

	test("discovered card tiers and canDisable take precedence without a vendor override", () => {
		const card = resolveCard(
			{ upstreamModelId: "deepseek-v4-pro" },
			{
				reasoning_effort_levels: ["low", "medium", "high", "xhigh"],
				can_disable_reasoning: false,
			},
		);
		const selection = select(undefined, { modelCard: card, narratorReasoningEffort: "xhigh" });
		expect(selection.reasoningEffortOptions).toEqual(["low", "medium", "high", "xhigh"]);
		expect(selection.displayedReasoningEffort).toBe("xhigh");
	});

	test("local switch and default work independently of unknown or empty tiers", () => {
		const query = { upstreamModelId: "unknown-relay-model" };
		const selection = (canDisableReasoning: boolean, reasoningLevels?: []) =>
			select(query.upstreamModelId, {
				narratorReasoningEffort: null,
				modelCard: resolveModelCard({
					catalog,
					query,
					connectionOverride: {
						reasoningLevels,
						canDisableReasoning,
						defaultReasoningLevel: canDisableReasoning ? "none" : undefined,
					},
				}),
			});
		expect(selection(false).reasoningEffortOptions).not.toContain("none");
		expect(selection(false, []).supportsReasoningEffort).toBe(false);
		expect(selection(true, []).reasoningEffortOptions).toEqual(["none"]);
		expect(selection(true, []).displayedReasoningEffort).toBe("none");
	});

	test("local tiers bypass the preset-only historical xhigh migration", () => {
		const query = { upstreamModelId: "deepseek-v4-pro" };
		const modelId = resolveCard(query).modelId;
		if (!modelId) throw new Error("Missing preset model");
		const modelOverrides = new Map([
			[modelId, { reasoningLevels: ["low" as const, "high" as const, "max" as const] }],
		]);
		const resolveLocal = (q: CatalogQuery) =>
			resolveModelCard({ catalog, query: q, modelOverrides });
		expect(select(undefined, { modelCard: resolveLocal(query) }).reasoningEffortOptions).toEqual([
			"none",
			"low",
			"high",
			"max",
		]);
		expect(
			select(undefined, {
				modelCard: resolveLocal(query),
				narratorReasoningEffort: "xhigh",
			}).displayedReasoningEffort,
		).toBe("max");
	});

	test("an unknown DeepSeek-like id keeps all generic tiers and its stored value", () => {
		const selection = select("deepseek-future-unknown", { narratorReasoningEffort: "xhigh" });
		expect(selection.reasoningEffortOptions).toEqual([
			"none",
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		]);
		expect(selection.displayedReasoningEffort).toBe("xhigh");
	});

	test("other models retain nearest-tier, higher-on-tie semantics", () => {
		const card = resolveCard(
			{ upstreamModelId: "claude-opus-4-6" },
			{ reasoning_effort_levels: ["low", "high", "max"] },
		);
		expect(
			select("claude-opus-4-6", {
				resolvedModel: "deepseek-relay:claude-opus-4-6",
				modelCard: card,
				narratorReasoningEffort: "xhigh",
			}).displayedReasoningEffort,
		).toBe("max");
	});
});
