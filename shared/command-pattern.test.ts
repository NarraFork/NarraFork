import { describe, expect, test } from "bun:test";
import { looksLikeRegexCommandPattern } from "./command-pattern";

describe("looksLikeRegexCommandPattern", () => {
	test("recognizes patterns written as regular expressions", () => {
		for (const pattern of [
			"^git push",
			"git push$",
			"^bun run|^bunx @biomejs",
			"npm|yarn",
			"npm run .*",
			"npm .+",
			"npm.*",
			"\\bgit\\b push",
			"git\\s+push",
		]) {
			expect(looksLikeRegexCommandPattern(pattern)).toBe(true);
		}
	});

	test("leaves ordinary command patterns alone", () => {
		for (const pattern of [
			"",
			"  ",
			"git push",
			"npm *",
			"docker*",
			"rm *.log",
			"rm foo.*",
			"./build.sh",
			"C:\\bin\\tool.exe",
			"C:\\src\\bin run",
			"echo $HOME/out",
			"bunx @biomejs/*",
		]) {
			expect(looksLikeRegexCommandPattern(pattern)).toBe(false);
		}
	});
});
