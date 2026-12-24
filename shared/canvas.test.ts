import { describe, expect, test } from "bun:test";
import { canvasHref, parseCanvasHref } from "./canvas";

const ref = { narratorId: "child", toolUseId: "call:1/2?&+", toolCallId: "row" };

describe("Canvas links", () => {
	test("keeps the originating resource separate from the optional message target", () => {
		const href = canvasHref(ref);
		expect(parseCanvasHref(href)).toEqual(ref);
		expect(parseCanvasHref(`${href}&target=author`)).toEqual({
			...ref,
			targetNarratorId: "author",
		});
	});
	test("a new view carries the permanent id and optional binding, not the show receipt", () => {
		const view = {
			canvasId: "design",
			targetNarratorId: "child",
			requestId: "pick",
			assignmentVersion: 3,
		};
		const href = canvasHref({ ...ref, ...view });
		expect(href).toBe("nf-canvas://open?id=design&target=child&requestId=pick&assignmentVersion=3");
		expect(canvasHref({ ...ref, ...view, toolCallId: "another", narratorId: "another" })).toBe(
			href,
		);
		expect(parseCanvasHref(href)).toEqual(view);
		expect(parseCanvasHref(canvasHref({ canvasId: "design" }))).toEqual({ canvasId: "design" });
		const legacy = { ...ref, requestId: "pick", assignmentVersion: 1 };
		expect(parseCanvasHref(canvasHref(legacy))).toEqual(legacy);
	});
	test("rejects a mixed address, malformed assignment and duplicate resource identity", () => {
		const href = canvasHref({ canvasId: "design" });
		for (const extra of [
			"&target=",
			"&requestId=a",
			"&assignmentVersion=1",
			"&id=second",
			"&narratorId=foo&toolUseId=a&toolCallId=bar",
			"&requestId=test&assignmentVersion=0",
			"&requestId=test&assignmentVersion=1.2",
			"&requestId=test&assignmentVersion=9007199254740992",
		])
			expect(parseCanvasHref(href + extra)).toBeNull();
		expect(() => canvasHref({ canvasId: "design", requestId: "orphan" })).toThrow();
	});
	test("rejects ambiguous or incomplete links instead of retargeting them", () => {
		const href = canvasHref(ref);
		for (const invalid of [
			href + "&target=",
			href + "&target=1&target=2",
			href + "&target=../other",
			href + "#x",
			href + "&narratorId=other",
			href.replace("open?", "other?"),
			href.replace("toolUseId=", "bad="),
			href.replace("child", "child%0A"),
		]) {
			expect(parseCanvasHref(invalid)).toBeNull();
		}
	});
});
