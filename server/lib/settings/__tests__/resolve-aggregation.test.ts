import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resolveProviderAndModel } from "../../agent/provider";
import { ValidationError } from "../../errors";
import { resolveSubagentModelSelectionFromPolicy } from "../../narrator-custom-traits";
import { validateSubagentModelRestrictionInput } from "../../validators/subagent-models";
import {
	DEFAULTS,
	expandAllowedPoolForDisplay,
	getVisibleModels,
	normalizeAutoModelValueForSave,
	purgeStaleAgentModelRefs,
	resolveAllowedModelCandidate,
	resolveEffectiveModel,
	resolveProvider,
	resolveTranslationModelOverride,
	settings,
} from "../index";
import {
	configuredModelSelection,
	listConcreteModelsForReference,
	normalizeSubagentModelArgument,
} from "../provider";

describe("model references after aggregation retirement", () => {
	const pin = "gateway:kiro:claude-opus-5.5";
	let original: typeof settings.agent;
	beforeEach(() => {
		original = settings.agent;
		settings.agent = { ...original, defaultModel: pin, summaryModel: "summary:other" };
	});
	afterEach(() => {
		settings.agent = original;
	});

	for (const value of ["__agg__:id", `__agg__:id:${pin}`, "__unavailable__:id", "auto:"]) {
		test(`${value} cannot be saved, executed, followed, listed, or used to bypass a pool`, () => {
			expect(() => normalizeAutoModelValueForSave(value)).toThrow(ValidationError);
			expect(() => resolveEffectiveModel(value)).toThrow(ValidationError);
			expect(() => resolveProvider(value)).toThrow(ValidationError);
			expect(() => resolveProviderAndModel(value)).toThrow(ValidationError);
			expect(resolveAllowedModelCandidate(value, [])).toBeNull();
			expect(resolveAllowedModelCandidate(pin, [value])).toBeNull();
			expect(expandAllowedPoolForDisplay([value])).toEqual([]);
			expect(listConcreteModelsForReference(value)).toEqual([]);
			settings.agent.customModels = [{ value, label: "Invalid", provider: "gateway" }];
			expect(getVisibleModels()).not.toContain(value);
			settings.agent.summaryModel = value;
			expect(() => resolveEffectiveModel("__summary__")).toThrow(ValidationError);
			expect(configuredModelSelection("__summary__")).toBeNull();
			settings.agent.translationModel = value;
			expect(() => resolveTranslationModelOverride()).toThrow(ValidationError);
			settings.agent.defaultModel = value;
			expect(() => resolveEffectiveModel(undefined)).toThrow(ValidationError);
			expect(() => validateSubagentModelRestrictionInput({ general: [value] })).toThrow(
				ValidationError,
			);
			expect(() =>
				validateSubagentModelRestrictionInput({ pools: { general: [{ model: value }] } }),
			).toThrow(ValidationError);
			const policy = {
				source: "settings" as const,
				poolKey: "general",
				isExplicitEmpty: false,
				models: [{ model: value }],
			};
			expect(
				resolveSubagentModelSelectionFromPolicy({ policy, candidates: [pin] }),
			).toBeUndefined();
			const valid = { model: pin, reasoningEffort: "high" as const };
			expect(
				resolveSubagentModelSelectionFromPolicy({
					policy: { ...policy, models: [...policy.models, valid] },
					candidates: [pin],
				}),
			).toEqual({ model: pin, poolEntry: valid });
		});
	}

	test("qualified sentinels, a legacy bare alias and complete gateway pins survive", () => {
		expect(resolveEffectiveModel("gateway:__default__")).toBe(pin);
		expect(resolveEffectiveModel("gateway:__summary__")).toBe("summary:other");
		expect(resolveEffectiveModel("bare-model")).toBe("bare-model");
		expect(normalizeAutoModelValueForSave(pin)).toBe(pin);
		expect(resolveEffectiveModel(pin)).toBe(pin);
		expect(resolveAllowedModelCandidate(pin, ["__default__"])).toBe(pin);
		expect(resolveAllowedModelCandidate("gateway:claude-opus-5.5", [pin])).toBeNull();
		expect(() => resolveEffectiveModel("__parent__")).toThrow(ValidationError);
	});

	test("subagent arguments retain their pool token, not its display annotation", () => {
		for (const ref of ["__default__", "__summary__", "auto:claude-opus-4-6"]) {
			const [shown] = expandAllowedPoolForDisplay([ref]);
			expect(normalizeSubagentModelArgument(shown)).toBe(ref);
		}
		expect(normalizeSubagentModelArgument(`auto:claude-opus-4-6 (currently ${pin})`)).toBe(
			"auto:claude-opus-4-6",
		);
		expect(() => normalizeSubagentModelArgument(`__agg__:old (currently ${pin})`)).toThrow(
			ValidationError,
		);
	});

	test("self-referential summary follows default; cyclic default never reaches upstream", () => {
		settings.agent.summaryModel = "old:__summary__";
		expect(resolveEffectiveModel("__summary__")).toBe(pin);
		expect(listConcreteModelsForReference("__summary__")).toEqual([pin]);
		settings.agent.defaultModel = "__summary__";
		expect(() => resolveEffectiveModel("__summary__")).toThrow();
		expect(configuredModelSelection("__summary__")).toBeNull();
		expect(listConcreteModelsForReference("__summary__")).toEqual([]);
	});

	test("translation and optimization defaults follow the summary model dynamically", () => {
		for (const ref of [DEFAULTS.agent.translationModel, DEFAULTS.agent.promptOptimizeModel]) {
			expect(ref).toBe("__summary__");
			settings.agent.summaryModel = "provSummary:model";
			expect(resolveEffectiveModel(ref)).toBe("provSummary:model");
			settings.agent.summaryModel = "provNext:model";
			expect(resolveEffectiveModel(ref)).toBe("provNext:model");
		}
	});

	test("translation override keeps non-summary references unexpanded", () => {
		for (const ref of ["", "__summary__", "provA:__summary__"]) {
			settings.agent.translationModel = ref;
			expect(resolveTranslationModelOverride()).toBeUndefined();
		}
		for (const ref of [pin, "__default__", "auto:claude-opus-4-6"]) {
			settings.agent.translationModel = ref;
			expect(resolveTranslationModelOverride()).toBe(ref);
		}
	});

	test("removed providers leave the auto-excluded list and reset the dependent overrides", () => {
		const draft = structuredClone(DEFAULTS);
		draft.agent.translationModel = "removed:model";
		draft.agent.promptOptimizeModel = "removed:model";
		draft.agent.autoExcludedProviders = ["removed", "kept"];
		expect(purgeStaleAgentModelRefs(draft, (prefix) => prefix === "removed")).toBe(true);
		expect(draft.agent.translationModel).toBe("__summary__");
		expect(draft.agent.promptOptimizeModel).toBe("__summary__");
		expect(draft.agent.autoExcludedProviders).toEqual(["kept"]);
	});

	test("removing a provider clears default, legacy custom models, routing and protocol references", () => {
		const draft = structuredClone(DEFAULTS);
		draft.agent.defaultModel = "removed:model";
		draft.agent.customModels = [
			{ value: "model", label: "legacy", provider: "removed" },
			{ value: "removed:model", label: "prefixed" },
			{ value: "kept:model", label: "kept", provider: "kept" },
		];
		draft.agent.disabledProviders = ["removed", "kept"];
		draft.agent.providerOrder = ["removed", "kept"];
		draft.agent.modelProtocolOverrides = {
			"removed:model": "openai-responses",
			"kept:model": "openai-responses",
		};
		draft.agent.modelRouting = {
			revision: "fixture",
			overrides: {
				"claude-opus-4-6": {
					mode: "ordered",
					sources: ["removed:model", "kept:model"],
				},
			},
		};
		expect(purgeStaleAgentModelRefs(draft, (prefix) => prefix === "removed")).toBe(true);
		expect(draft.agent.defaultModel).toBe("");
		expect(draft.agent.customModels).toEqual([
			{ value: "kept:model", label: "kept", provider: "kept" },
		]);
		expect(draft.agent.disabledProviders).toEqual(["kept"]);
		expect(draft.agent.providerOrder).toEqual(["kept"]);
		expect(draft.agent.modelProtocolOverrides).toEqual({
			"kept:model": "openai-responses",
		});
		expect(draft.agent.modelRouting?.overrides["claude-opus-4-6"]).toEqual({
			mode: "ordered",
			sources: ["kept:model"],
		});
	});

	test("purging a stale summary model logs the previous value and prefix", async () => {
		const { logger } = await import("../../logger");
		const warnCalls: Array<Record<string, unknown> | undefined> = [];
		const originalWarn = logger.warn;
		logger.warn = (_msg: string, data?: Record<string, unknown>) => {
			warnCalls.push(data);
		};
		try {
			const draft = structuredClone(DEFAULTS);
			draft.agent.summaryModel = "removed:model";
			expect(purgeStaleAgentModelRefs(draft, (prefix) => prefix === "removed")).toBe(true);
			expect(draft.agent.summaryModel).toBe("");
			expect(warnCalls).toHaveLength(1);
			expect(warnCalls[0]).toMatchObject({
				previousValue: "removed:model",
				stalePrefix: "removed",
			});
		} finally {
			logger.warn = originalWarn;
		}
	});
});
