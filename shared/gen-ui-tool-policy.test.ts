import { describe, expect, test } from "bun:test";
import {
	GEN_UI_ACTIONS,
	GEN_UI_INLINE_HEIGHTS,
	isGenUiReadAction,
	readGenUiInlineSize,
} from "./gen-ui-tool-policy";

describe("GenUI file tool permission classification", () => {
	test("showing, asking and reading references write nothing to the workspace", () => {
		expect(GEN_UI_ACTIONS).toEqual([
			"create",
			"show",
			"render",
			"request",
			"inspect",
			"kit_status",
			"kit_build",
			"data_reference",
		]);
		for (const action of ["show", "render", "request", "kit_status", "data_reference"])
			expect(isGenUiReadAction(action)).toBe(true);
		for (const action of [
			"create",
			"artifact",
			// Executes generated code in a server-side browser; not an exempt read.
			"inspect",
			// Runs the project's bundler and rewrites the bundle previews load.
			"kit_build",
			"catalog",
			"prepare",
			"read",
			"edit",
			"list",
			"archive",
			undefined,
			null,
			{},
			"SHOW",
			"RENDER",
			"future",
		])
			expect(isGenUiReadAction(action)).toBe(false);
	});

	test("replacing a handed-over canvas is a write", () => {
		const grant = { artifactId: "one", handoffId: "grant" };
		for (const action of ["show", "render"]) {
			expect(isGenUiReadAction({ action })).toBe(true);
			expect(isGenUiReadAction({ action, ...grant })).toBe(false);
		}
		// Files moved to the Artifact tool; an old declaration of the action never passes.
		expect(isGenUiReadAction({ action: "artifact", ...grant })).toBe(false);
	});

	test("inline size falls back to the default instead of an unmeasured height", () => {
		expect(readGenUiInlineSize("sm")).toBe("sm");
		expect(readGenUiInlineSize("lg")).toBe("lg");
		for (const value of ["md", "xl", "", undefined, 400, null])
			expect(readGenUiInlineSize(value)).toBe("md");
		expect(GEN_UI_INLINE_HEIGHTS.sm).toBeLessThan(GEN_UI_INLINE_HEIGHTS.md);
		expect(GEN_UI_INLINE_HEIGHTS.md).toBeLessThan(GEN_UI_INLINE_HEIGHTS.lg);
	});
});
