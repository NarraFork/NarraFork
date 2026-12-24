import { describe, expect, test } from "bun:test";
import { subagentRecentCallSummary } from "./tool-display";

describe("subagent recent-call rows", () => {
	test("a search row names the pattern AND the directory it searched", () => {
		// `path` joined the projection whitelist with issue #743: a row that answers
		// "what did it look for" but not "where" is half a label.
		expect(subagentRecentCallSummary("Grep", { pattern: "Scale", path: "internal/refund" })).toBe(
			"Scale in refund",
		);
	});

	test("a read row still names the file", () => {
		expect(subagentRecentCallSummary("Read", { file_path: "src/main.ts" })).toBe("main.ts");
	});

	test("a nested Agent row names its session, whichever field the call stored it in", () => {
		expect(subagentRecentCallSummary("Agent", { title: "Run tests" })).toBe("Run tests");
		expect(subagentRecentCallSummary("Agent", { description: "Run tests" })).toBe("Run tests");
	});

	test("a projected key that says nothing about this tool yields no label", () => {
		expect(subagentRecentCallSummary("Grep", { url: "https://example.com" })).toBeNull();
	});
});
