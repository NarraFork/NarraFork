import { describe, expect, test } from "bun:test";
import { affectedProviders, modelRolesUsing } from "./provider-impact";
import { createSnapshot, providersStateFromSettings } from "./providers-reducer";

const provider = (id: string, extra: object = {}) => ({
	id,
	name: `Name ${id}`,
	prefix: id,
	protocol: "openai-responses",
	apiKey: "********",
	baseUrl: "https://example.invalid/v1",
	defaultModel: "",
	...extra,
});
const snapshot = (settings: Record<string, unknown>) =>
	createSnapshot(providersStateFromSettings(settings));

const stored = {
	customApiProviders: [provider("a"), provider("b"), provider("off", { disabled: true })],
	nugProviders: [provider("nug")],
};

describe("affectedProviders", () => {
	test("reports nothing when no provider is deleted or switched off", () => {
		const next = {
			...stored,
			customApiProviders: [
				provider("a", { name: "Renamed", prefix: "renamed" }),
				provider("b"),
				provider("off"),
				provider("new", { disabled: true }),
			],
		};
		expect(affectedProviders(snapshot(stored), snapshot(next))).toEqual([]);
	});

	test("reports deletions and switch-offs under the stored name and prefix", () => {
		const next = {
			customApiProviders: [
				provider("b", { name: "Renamed", prefix: "renamed", disabled: true }),
				provider("off", { disabled: true }),
			],
			nugProviders: [],
		};
		expect(affectedProviders(snapshot(stored), snapshot(next))).toEqual([
			{ prefix: "a", name: "Name a", change: "removed" },
			{ prefix: "b", name: "Name b", change: "disabled" },
			{ prefix: "nug", name: "Name nug", change: "removed" },
		]);
	});

	test("covers platform and plugin providers, which only carry a switch", () => {
		const next = {
			...stored,
			agent: { disabledProviders: ["codex", "some-plugin"] },
			commandCode: { apiKey: "", disabled: true },
			tokendance: { connected: true, disabled: true },
		};
		expect(affectedProviders(snapshot(stored), snapshot(next))).toEqual([
			{ prefix: "codex", name: "Codex", change: "disabled" },
			{ prefix: "some-plugin", name: "some-plugin", change: "disabled" },
			{ prefix: "CommandCode", name: "Command Code", change: "disabled" },
			{ prefix: "tokendance", name: "TokenDance", change: "disabled" },
		]);
		expect(affectedProviders(snapshot(next), snapshot(next))).toEqual([]);
	});
});

test("modelRolesUsing matches whole prefixes and reports the default model apart", () => {
	const agent = {
		defaultModel: "a:gpt",
		summaryModel: "a:mini",
		translationModel: "__summary__",
		promptOptimizeModel: "ab:mini",
		subagentModels: { explore: "a:fast", plan: "", search: "b:x", review: "a:big" },
	};
	expect(modelRolesUsing(agent, ["a"])).toEqual({
		roles: ["summaryModel", "subagentExploreModel", "subagentReviewModel"],
		defaultModel: "a:gpt",
	});
	expect(modelRolesUsing(agent, ["b"])).toEqual({
		roles: ["subagentSearchModel"],
		defaultModel: undefined,
	});
	expect(modelRolesUsing(undefined, ["a"])).toEqual({ roles: [], defaultModel: undefined });
});
