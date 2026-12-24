import { describe, expect, test } from "bun:test";
import { blockIndexText } from "./plan";
import type { CanonicalBlock } from "./types";

const tool = (subtype: string, input: unknown) =>
	({
		id: "m:0",
		kind: "tool",
		ordinal: 0,
		phase: "done",
		subtype,
		wireId: "c1",
		payload: { input },
	}) as unknown as CanonicalBlock;

describe("blockIndexText", () => {
	test("a tool is found by its name, its input and its result", () => {
		expect(blockIndexText(tool("Bash", { command: "ls" }), "src/quince.ts")).toBe(
			'Bash\n{"command":"ls"}\nsrc/quince.ts',
		);
	});

	test("file-reading tools are found by their input, not by the file content they return", () => {
		for (const name of ["Read", "Grep", "Glob", "StructView"])
			expect(blockIndexText(tool(name, { path: "a.md" }), "file content")).toBe(
				`${name}\n{"path":"a.md"}`,
			);
	});

	test("a tool's input is cut to its first 2K characters", () => {
		const text = blockIndexText(tool("Write", { content: "x".repeat(10_000) }));
		expect(text).toBe(`Write\n${JSON.stringify({ content: "x".repeat(10_000) }).slice(0, 2048)}`);
	});

	test("thinking is not indexed; a reply is", () => {
		const parts = [{ type: "text", text: "the medlars" }];
		const block = (kind: string) =>
			({
				id: "m:0",
				kind,
				ordinal: 0,
				phase: "done",
				payload: { parts },
			}) as unknown as CanonicalBlock;
		expect(blockIndexText(block("reasoning"))).toBe("");
		expect(blockIndexText(block("output"))).toBe("the medlars");
	});
});
