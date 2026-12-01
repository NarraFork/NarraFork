import { expect, test } from "bun:test";
import { outlinePageFrame } from "./outline-page-layout";

test("the Outline route frames a desktop dock and its loading states as a title-bar page", () => {
	const frame = (mobile: boolean, enabled: boolean, loading: boolean) =>
		outlinePageFrame({ mobile, enabled, loading });
	// The dock, and its place while the outline switch is still being read.
	expect(frame(false, true, false)).toBe("titlebar");
	expect(frame(false, false, true)).toBe("titlebar");
	// The outline off: a notice, no tab strips to be the title bar.
	expect(frame(false, false, false)).toBe("below-strip");
	// A phone has no dock and no shell strip to stand in for.
	for (const [enabled, loading] of [
		[true, false],
		[false, true],
		[false, false],
	] as const)
		expect(frame(true, enabled, loading)).toBe("page");
});
