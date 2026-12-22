import { expect, test } from "bun:test";
import type { ModelOption } from "./constants";
import { groupSelectableModels, modelSources } from "./model-groups";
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
