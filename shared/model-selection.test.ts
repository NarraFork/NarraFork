import { describe, expect, test } from "bun:test";
import { formatModelSelection, type ModelSelection, parseModelSelection } from "./model-selection";

describe("model selection wire boundary", () => {
	const cases: Array<[string, ModelSelection]> = [
		["__default__", { kind: "follow", target: "default" }],
		["__summary__", { kind: "follow", target: "summary" }],
		["__parent__", { kind: "follow", target: "parent" }],
		["auto:local:abc", { kind: "auto", modelId: "local:abc" }],
		["gateway:kiro:opus:2", { kind: "pin", provider: "gateway", model: "kiro:opus:2" }],
		["legacy-id", { kind: "legacy", model: "legacy-id" }],
	];
	for (const [raw, selection] of cases) {
		test(`round-trips ${raw}`, () => {
			expect(parseModelSelection(` ${raw} `)).toEqual(selection);
			expect(formatModelSelection(selection)).toBe(raw);
		});
	}

	test("legacy provider-qualified references and a provider formerly named auto", () => {
		for (const ref of ["__default__", "__summary__"]) {
			expect(parseModelSelection(`old:${ref}`)).toEqual(parseModelSelection(ref));
		}
		expect(parseModelSelection("auto:channel:model", { legacyAutoProvider: true })).toEqual({
			kind: "pin",
			provider: "auto",
			model: "channel:model",
		});
	});

	test("invalid or retired values never become pins, aliases or follow-default", () => {
		for (const raw of [
			null,
			undefined,
			" ",
			":bad",
			"service:",
			"bad prefix:model",
			"service: __agg__:id",
			"service:bad\nname",
			"auto: ",
			"__agg__",
			"__agg__:old",
			" __agg__:id:nug:channel:model ",
			"__unavailable__:old",
			"gateway:__agg__:id",
			"gateway:__parent__",
			"__default__:bad",
		]) {
			expect(parseModelSelection(raw)).toBeNull();
		}
	});
});
