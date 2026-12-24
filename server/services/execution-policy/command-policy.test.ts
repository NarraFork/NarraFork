import { describe, expect, test } from "bun:test";
import { commandPatternMatches } from "./command-policy";

describe("commandPatternMatches", () => {
	test("matches word by word from the start of the command, with * as the only wildcard", () => {
		const push = ["git", "push", "origin", "main"];
		expect(commandPatternMatches(push, "git push")).toBe(true);
		expect(commandPatternMatches(push, "git *")).toBe(true);
		expect(commandPatternMatches(push, "push")).toBe(false);
		expect(commandPatternMatches(push, "^git push")).toBe(false);
		expect(commandPatternMatches(["npm", "run", "build"], "npm")).toBe(true);
		expect(commandPatternMatches(["docker-compose", "up"], "docker*")).toBe(true);
	});
});
