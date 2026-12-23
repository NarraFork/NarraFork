import { expect, test } from "bun:test";
import type { ModelOption } from "./constants";
import { groupSelectableModels, modelSources, projectModelLibrary } from "./model-groups";
import { previewModelSource } from "./model-routing";
import { modelSearchText } from "./model-search";

test("the picker retains each concrete binding once; manual-only matches are searchable but never predicted", () => {
	const bindings = [
		"first:m",
		"second:m",
		"manual:channel:m",
		"manual:channel:m-high",
		"first:m-dated",
	].map((value) => ({ value, label: value, provider: value.split(":")[0] }));
	const logical: ModelOption = {
		value: "auto:m",
		label: "M",
		autoSources: bindings.slice(0, 2).map((b) => ({ ...b, available: true, subscription: false })),
		manualSources: [bindings[2].value],
		routingRule: { mode: "ordered", sources: [bindings[1].value] },
	};
	const map = new Map(bindings.map((b) => [b.value, b]));
	const rows = groupSelectableModels([logical, ...bindings]);
	expect(rows.map((o) => o.value)).toEqual(["auto:m", "manual:channel:m-high", "first:m-dated"]);
	expect(rows.flatMap((o) => modelSources(o, map)).map((o) => o.value)).toEqual(
		bindings.map((b) => b.value),
	);
	expect(modelSearchText(logical, { providerLabels: { manual: "Special Relay" } })).toContain(
		"special relay",
	);
	expect(previewModelSource(logical, "manual")).toEqual({ value: "second:m", reason: "order" });
	const [hidden] = groupSelectableModels(
		[logical, ...bindings],
		new Set(["manual:channel:m", "second:m"]),
	);
	expect(modelSources(hidden, map).map((o) => o.value)).toEqual(["first:m"]);
	expect(previewModelSource(hidden, "second").value).toBe("first:m");
});

test("membership changes keep the full binding id, including manual channels, without fabricating auto", () => {
	const concrete = [
		"Geek:opus",
		"miao:opus",
		"nug2:devin:opus",
		"nug2:kiro:opus",
		"disabled:opus",
		"hidden:opus",
	].map((value) => ({ value, provider: value.split(":")[0], label: value }));
	const sources = concrete.map(({ value, provider }) => ({
		value,
		provider,
		available: true,
		subscription: false,
	}));
	const library = {
		revision: "v2",
		canUndo: true,
		models: [
			{
				id: "opus",
				name: "Team Opus",
				aliases: ["old-id"],
				sources: concrete.map(({ value, provider }) => ({
					value,
					automatic: true,
					excluded: provider === "nug2",
				})),
			},
			{
				id: "manual",
				name: "Manual only",
				sources: [
					{ value: "nug2:kiro:other", automatic: false },
					{ value: "nug2:devin:other", automatic: false, unavailable: true },
				],
			},
		],
	};
	const { visibleModels, autoOptions, aliases } = projectModelLibrary(
		concrete,
		{
			library,
			models: [{ modelId: "opus", value: "auto:opus", name: "Before", sources }],
		},
		new Set(["hidden:opus"]),
		new Map(),
		(provider) => provider !== "disabled",
	);
	expect(aliases.get("auto:old-id")).toBe("auto:opus");
	expect(autoOptions.map((option) => option.value)).toEqual(["auto:opus"]);
	expect(autoOptions[0].autoSources?.map((source) => source.value)).toEqual([
		"Geek:opus",
		"miao:opus",
	]);
	expect(autoOptions[0].manualSources).toEqual(["nug2:devin:opus", "nug2:kiro:opus"]);
	const visible = new Map(visibleModels.map((item) => [item.value, item]));
	expect(visible.get("nug2:devin:other")?.available).toBe(false);
	const groups = groupSelectableModels([...autoOptions, ...visibleModels]);
	expect(groups.map((row) => row.label)).toEqual(["Team Opus", "Manual only"]);
	expect(groups.flatMap((row) => modelSources(row, visible)).map((source) => source.value)).toEqual(
		[...visible.keys()],
	);
	expect(previewModelSource(groups[0], "nug2").value).toBe("Geek:opus");
});
