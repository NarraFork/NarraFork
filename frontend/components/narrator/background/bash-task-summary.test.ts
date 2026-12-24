import { describe, expect, test } from "bun:test";
import { bashTaskCommandLine, bashTaskDescription } from "./bash-task-summary";

describe("bashTaskDescription", () => {
	test("returns the description the Bash call gave", () => {
		expect(bashTaskDescription({ title: "Build the frontend", command: "bun run build" })).toBe(
			"Build the frontend",
		);
	});

	test("does not mistake the stored command prefix for a description", () => {
		const command = `  cd /workspace && ${"bun test ".repeat(30)}`;
		expect(bashTaskDescription({ title: command.slice(0, 80), command })).toBeNull();
		expect(bashTaskDescription({ title: "bun run dev", command: "bun run dev" })).toBeNull();
	});

	test("is null without a title", () => {
		expect(bashTaskDescription({ title: null, command: "ls" })).toBeNull();
		expect(bashTaskDescription({ title: "  ", command: "ls" })).toBeNull();
	});
});

describe("bashTaskCommandLine", () => {
	test("joins a multi-line command into one line", () => {
		expect(bashTaskCommandLine("\ncd app &&\n\tbun install &&\n\tbun test\n")).toBe(
			"cd app && bun install && bun test",
		);
	});

	test("bounds what a huge command puts in the row", () => {
		expect(bashTaskCommandLine("x".repeat(100_000)).length).toBeLessThanOrEqual(400);
	});
});
