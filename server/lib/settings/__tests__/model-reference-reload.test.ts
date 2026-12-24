import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseAutoModelValue } from "@shared/auto-model";
import { getModelOverride, setModelOverride } from "../../model-catalog";
import { narraforkDir, reloadSettings, saveSettings, settings } from "../index";

const path = join(narraforkDir, "settings.json");
let original: string;
let overridden: { scope: "connection" | "model"; key: string } | undefined;

beforeEach(() => {
	original = readFileSync(path, "utf8");
});
afterEach(() => {
	writeFileSync(path, original);
	reloadSettings();
	if (overridden) setModelOverride(overridden.scope, overridden.key, null);
	overridden = undefined;
});

describe("model references survive settings reload", () => {
	test("a retired model cannot be saved or reintroduced by a hot reload", () => {
		const before = settings.agent.summaryModel;
		const draft = structuredClone(settings);
		draft.agent.summaryModel = "__agg__:summary-pool";
		expect(() => saveSettings(draft)).toThrow("retired");
		const disk = JSON.parse(original);
		disk.agent.summaryModel = draft.agent.summaryModel;
		writeFileSync(path, JSON.stringify(disk));
		expect(reloadSettings().agent.summaryModel).toBe(before);
		expect(JSON.parse(readFileSync(path, "utf8")).agent.summaryModel).toBe(
			draft.agent.summaryModel,
		);
	});

	for (const model of [
		"custom:mimo-v2.6-flash",
		"tokendance:mimo-v2.6-flash",
		"auto:claude-opus-4-6",
		"plugin-provider:summary-model",
		"temporarily-unavailable:summary-model",
	]) {
		test(`preserves ${model} through save and repeated disk reloads`, () => {
			const draft = structuredClone(settings);
			draft.agent.summaryModel = model;
			draft.agent.translationModel = model;
			draft.agent.promptOptimizeModel = model;
			draft.agent.subagentModels.explore = model;
			draft.agent.hiddenModels = [model];
			saveSettings(draft);
			// An automatic selection refers to a model, never a connection named 'auto'.
			const id = parseAutoModelValue(model);
			if (id)
				expect(() => setModelOverride("connection", model, { contextWindow: 128000 })).toThrow(
					/provider:model/,
				);
			const scope = id ? "model" : "connection";
			const key = id ?? model;
			setModelOverride(scope, key, { contextWindow: 128000 });
			overridden = { scope, key };

			// Force a migration write on the first load, so both returned settings
			// and the re-persisted JSON must retain the operator's references.
			const saved = JSON.parse(readFileSync(path, "utf8"));
			delete saved.agent.browserProxy;
			writeFileSync(path, JSON.stringify(saved));

			for (let attempt = 0; attempt < 2; attempt++) {
				const loaded = reloadSettings();
				expect(loaded.agent.summaryModel).toBe(model);
				expect(loaded.agent.translationModel).toBe(model);
				expect(loaded.agent.promptOptimizeModel).toBe(model);
				expect(loaded.agent.subagentModels.explore).toBe(model);
				expect(loaded.agent.hiddenModels).toContain(model);
				expect(getModelOverride(scope, key)?.contextWindow).toBe(128000);
				expect(JSON.parse(readFileSync(path, "utf8")).agent.summaryModel).toBe(model);
			}
		});
	}
});
