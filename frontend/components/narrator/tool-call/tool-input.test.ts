import { describe, expect, test } from "bun:test";
import { firstPopulatedInput, hasToolInputFields } from "./tool-input";

describe("tool input field detection", () => {
	test("only a non-empty plain object counts as having fields", () => {
		expect(hasToolInputFields({})).toBe(false);
		expect(hasToolInputFields(null)).toBe(false);
		expect(hasToolInputFields(undefined)).toBe(false);
		expect(hasToolInputFields([])).toBe(false);
		expect(hasToolInputFields(["file_path"])).toBe(false);
		expect(hasToolInputFields("file_path")).toBe(false);
		expect(hasToolInputFields({ file_path: "a.ts" })).toBe(true);
	});

	test("an empty object never terminates the fallback chain", () => {
		expect(firstPopulatedInput({}, { file_path: "a.ts" })).toEqual({ file_path: "a.ts" });
		expect(firstPopulatedInput(undefined, {}, { pattern: "x" }, { path: "dir" })).toEqual({
			pattern: "x",
		});
		// The realistic shape of issue #743: the block carries `inputJson: {}` while the
		// persisted row still has the real input.
		expect(firstPopulatedInput({}, undefined, { file_path: "stage_amount.go" })).toEqual({
			file_path: "stage_amount.go",
		});
	});

	test("when nothing has content the first non-nullish candidate is preserved", () => {
		const empty = {};
		expect(firstPopulatedInput(empty, {})).toBe(empty);
		expect(firstPopulatedInput(null, undefined)).toBeUndefined();
	});
});
