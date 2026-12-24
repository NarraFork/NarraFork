import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	type EffectiveSubagentModelPolicy,
	resolveSubagentModelSelectionFromPolicy,
} from "../narrator-custom-traits";
import { settings } from "../settings";
import { listConcreteModelsForReference } from "../settings/provider";

function pool(models: EffectiveSubagentModelPolicy["models"]): EffectiveSubagentModelPolicy {
	return { source: "settings", poolKey: "general", models, isExplicitEmpty: false };
}

describe("subagent pool default prefers the parent's provider", () => {
	const autoEntry = { model: "auto:claude-opus-4-6", reasoningEffort: "high" as const };
	const originalProviders = settings.customApiProviders;
	const originalModels = settings.agent.customModels;
	const originalDisabledProviders = settings.agent.disabledProviders;
	const originalDefaultModel = settings.agent.defaultModel;

	beforeEach(() => {
		settings.agent.disabledProviders = [];
		settings.customApiProviders = ["provB", "provA"].map((prefix) => ({
			id: prefix,
			name: prefix,
			prefix,
			apiKey: "",
			baseUrl: "https://example.invalid/v1",
			defaultModel: "claude-opus-4-6",
			protocol: "completions-compatible",
		}));
		settings.agent.customModels = settings.customApiProviders.map(({ prefix }) => ({
			value: `${prefix}:claude-opus-4-6`,
			label: prefix,
			provider: prefix,
		}));
	});

	afterEach(() => {
		settings.customApiProviders = originalProviders;
		settings.agent.customModels = originalModels;
		settings.agent.disabledProviders = originalDisabledProviders;
		settings.agent.defaultModel = originalDefaultModel;
	});

	test("selects the first entry on the preferred provider", () => {
		const policy = pool([{ model: "provB:m1" }, { model: "provA:m2" }, { model: "provA:m3" }]);
		expect(
			resolveSubagentModelSelectionFromPolicy({
				policy,
				candidates: [],
				preferredProvider: "provA",
			}),
		).toEqual({ model: "provA:m2", poolEntry: { model: "provA:m2" } });
	});

	test("falls back to the first entry when no entry matches or no provider is given", () => {
		const policy = pool([{ model: "provB:m1" }, { model: "provC:m2" }]);
		const expected = { model: "provB:m1", poolEntry: { model: "provB:m1" } };
		expect(
			resolveSubagentModelSelectionFromPolicy({
				policy,
				candidates: [],
				preferredProvider: "provA",
			}),
		).toEqual(expected);
		expect(resolveSubagentModelSelectionFromPolicy({ policy, candidates: [] })).toEqual(expected);
	});

	test("a preferred auto entry keeps failover; explicit pins keep its effort", () => {
		const policy = pool([{ model: "provB:m1" }, autoEntry]);
		const input = { policy, candidates: [], preferredProvider: "provA" };
		expect(listConcreteModelsForReference(autoEntry.model)).toEqual([
			"provB:claude-opus-4-6",
			"provA:claude-opus-4-6",
		]);
		expect(resolveSubagentModelSelectionFromPolicy(input)).toEqual({
			model: autoEntry.model,
			poolEntry: autoEntry,
		});
		const explicitModel = "provB:claude-opus-4-6";
		expect(resolveSubagentModelSelectionFromPolicy({ ...input, explicitModel })).toEqual({
			model: explicitModel,
			poolEntry: autoEntry,
		});
	});

	test("expands the follow-default sentinel through the configured default", () => {
		settings.agent.defaultModel = "provA:default-model";
		const entry = { model: "__default__" };
		expect(
			resolveSubagentModelSelectionFromPolicy({
				policy: pool([{ model: "provB:m1" }, entry]),
				candidates: [],
				preferredProvider: "provA",
			}),
		).toEqual({ model: "provA:default-model", poolEntry: entry });
	});

	test("a disabled preferred provider cannot promote or pin an auto entry", () => {
		settings.agent.disabledProviders = ["provA"];
		const first = { model: "provB:m1" };
		const policy = pool([first, autoEntry]);
		const input = { policy, candidates: [], preferredProvider: "provA" };
		expect(listConcreteModelsForReference(autoEntry.model)).toEqual(["provB:claude-opus-4-6"]);
		expect(resolveSubagentModelSelectionFromPolicy(input)).toEqual({
			model: first.model,
			poolEntry: first,
		});
		const explicitModel = "provA:claude-opus-4-6";
		expect(resolveSubagentModelSelectionFromPolicy({ ...input, explicitModel })).toBeUndefined();
		settings.agent.disabledProviders = ["provA", "provB"];
		expect(listConcreteModelsForReference(autoEntry.model)).toEqual([]);
	});

	test("explicit models and candidate hits ignore the provider preference", () => {
		const policy = pool([{ model: "provB:m1" }, { model: "provA:m2" }]);
		expect(
			resolveSubagentModelSelectionFromPolicy({
				policy,
				explicitModel: "provB:m1",
				candidates: [],
				preferredProvider: "provA",
			})?.model,
		).toBe("provB:m1");
		expect(
			resolveSubagentModelSelectionFromPolicy({
				policy,
				explicitModel: "provZ:outside",
				candidates: [],
				preferredProvider: "provA",
			}),
		).toBeUndefined();
		expect(
			resolveSubagentModelSelectionFromPolicy({
				policy,
				candidates: ["provB:m1"],
				preferredProvider: "provA",
			})?.model,
		).toBe("provB:m1");
	});

	test("an explicitly empty pool still selects nothing", () => {
		expect(
			resolveSubagentModelSelectionFromPolicy({
				policy: { source: "custom", poolKey: "general", models: [], isExplicitEmpty: true },
				candidates: [],
				preferredProvider: "provA",
			}),
		).toBeUndefined();
	});
});
