import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	type EffectiveSubagentModelPolicy,
	resolveSubagentModelSelectionFromPolicy,
} from "../../lib/narrator-custom-traits";
import { settings } from "../../lib/settings";
import {
	type ActiveNarrator,
	activeNarrators,
	clearNarratorRuntimeModel,
	recordNarratorRuntimeModel,
} from "../narrator-session-state";
import { resolveParentNarratorProvider, selectSubagentModel } from "../subagent-model";

const pool: EffectiveSubagentModelPolicy = {
	source: "settings",
	poolKey: "general",
	models: [{ model: "provB:m1" }, { model: "provA:m2", reasoningEffort: "high" }],
	isExplicitEmpty: false,
};

describe("resolveParentNarratorProvider", () => {
	let originalDisabledProviders: string[] | undefined;
	let originalDefaultModel: string;
	const ids: string[] = [];
	const newId = () => {
		const id = `parent-provider-${crypto.randomUUID()}`;
		ids.push(id);
		return id;
	};

	beforeEach(() => {
		originalDisabledProviders = settings.agent.disabledProviders;
		originalDefaultModel = settings.agent.defaultModel;
		settings.agent.disabledProviders = [];
	});

	afterEach(() => {
		for (const id of ids.splice(0)) {
			activeNarrators.delete(id);
			clearNarratorRuntimeModel(id);
		}
		settings.agent.disabledProviders = originalDisabledProviders;
		settings.agent.defaultModel = originalDefaultModel;
	});

	test("an active parent session's actual provider wins", () => {
		const id = newId();
		activeNarrators.set(id, { alive: true, provider: "provA" } as unknown as ActiveNarrator);
		recordNarratorRuntimeModel(id, "provB:m1", "provB", "m1");
		expect(resolveParentNarratorProvider(id, "provB:m1")).toBe("provA");
		expect(
			resolveSubagentModelSelectionFromPolicy({
				policy: pool,
				candidates: [],
				preferredProvider: resolveParentNarratorProvider(id, "provB:m1"),
			}),
		).toEqual({ model: "provA:m2", poolEntry: pool.models[1] });
	});

	test("auto parents match the live provider's model before trying other pool entries", () => {
		const providers = settings.customApiProviders;
		const models = settings.agent.customModels;
		const hidden = settings.agent.hiddenModels;
		const excluded = settings.agent.autoExcludedProviders;
		try {
			settings.customApiProviders = ["provA", "provB"].map((prefix) => ({
				id: prefix,
				name: prefix,
				prefix,
				apiKey: "",
				baseUrl: "https://example.invalid/v1",
				defaultModel: "claude-opus-4-6",
				protocol: "completions-compatible",
			}));
			settings.agent.customModels = ["provA", "provB"].map((provider) => ({
				value: `${provider}:claude-opus-4-6`,
				label: provider,
				provider,
			}));
			settings.agent.hiddenModels = [];
			settings.agent.autoExcludedProviders = [];
			const id = newId();
			activeNarrators.set(id, { provider: "provB" } as ActiveNarrator);
			const input = { parentId: id, parentModel: "auto:claude-opus-4-6" };
			const other = { model: "provA:claude-opus-4-6" };
			const live = { model: "provB:claude-opus-4-6", reasoningEffort: "high" as const };
			expect(selectSubagentModel({ ...input, policy: { ...pool, models: [other, live] } })).toEqual(
				{ storedModel: live.model, selection: { model: live.model, poolEntry: live } },
			);
			const fallback = { model: "provB:other" };
			expect(
				selectSubagentModel({ ...input, policy: { ...pool, models: [other, fallback] } })
					?.storedModel,
			).toBe(fallback.model);
			expect(
				selectSubagentModel({
					...input,
					policy: { ...pool, models: [other, live] },
					explicitModel: other.model,
				})?.storedModel,
			).toBe(other.model);
			settings.agent.disabledProviders = ["provB"];
			expect(resolveParentNarratorProvider(newId(), input.parentModel)).toBe("provA");
		} finally {
			settings.customApiProviders = providers;
			settings.agent.customModels = models;
			settings.agent.hiddenModels = hidden;
			settings.agent.autoExcludedProviders = excluded;
		}
	});

	test("a runtime record counts only while it matches the stored model", () => {
		const id = newId();
		const auto = "auto:claude-opus-4-6";
		recordNarratorRuntimeModel(id, auto, "provA", "kiro:claude-opus-4-6");
		expect(resolveParentNarratorProvider(id, auto)).toBe("provA");
		// A stale record (stored model changed) is ignored and derivation takes over.
		expect(resolveParentNarratorProvider(id, "provC:z")).toBe("provC");
	});

	test("derives from the stored model when nothing is recorded", () => {
		expect(resolveParentNarratorProvider(newId(), "provA:m")).toBe("provA");
		settings.agent.defaultModel = "provD:default";
		expect(resolveParentNarratorProvider(newId(), null)).toBe("provD");
		expect(resolveParentNarratorProvider(newId(), "__default__")).toBe("provD");
	});

	test("a fixed channel uses its provider, even through a following parent", () => {
		const pin = "provA:kiro:claude-opus-4-6";
		expect(resolveParentNarratorProvider(newId(), pin)).toBe("provA");
		expect(resolveParentNarratorProvider(newId(), "__parent__", pin)).toBe("provA");
	});

	test.each(["__agg__:retired", "__agg__:retired:provA:kiro:m2", "__unavailable__:retired"])(
		"invalid %s yields no provider directly or through a following parent",
		(model) => {
			expect(resolveParentNarratorProvider(newId(), model)).toBeUndefined();
			expect(resolveParentNarratorProvider(newId(), "__parent__", model)).toBeUndefined();
		},
	);

	test("an unresolved auto parent does not manufacture a provider preference", () => {
		settings.agent.defaultModel = "provA:m2";
		const provider = resolveParentNarratorProvider(newId(), "auto:no-such-model");
		expect(provider).toBeUndefined();
		expect(
			resolveSubagentModelSelectionFromPolicy({
				policy: pool,
				candidates: [],
				preferredProvider: provider,
			})?.model,
		).toBe("provB:m1");
	});

	test("a following parent's record is read under its stored sentinel, not what it resolves to", () => {
		const id = newId();
		recordNarratorRuntimeModel(id, "__parent__", "provA", "m2");
		expect(resolveParentNarratorProvider(id, "__parent__", "provB:m1")).toBe("provA");
		// The lookup keeps the record for later calls.
		expect(resolveParentNarratorProvider(id, "__parent__", "provB:m1")).toBe("provA");
	});

	test("the follow-parent sentinel yields no provider", () => {
		expect(resolveParentNarratorProvider(newId(), "__parent__")).toBeUndefined();
	});
});
