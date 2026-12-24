import { describe, expect, test } from "bun:test";
import en from "../locales/en/git.json";
import zh from "../locales/zh-CN/git.json";
import {
	gitWorkspaceDenialMessage,
	gitWorkspaceDenialOf,
	readGitWorkspaceDenial,
} from "./git-workspace-denial";

const translator = (locale: Record<string, string>) =>
	((key: string, values: Record<string, string> = {}) => {
		if (!(key in locale)) throw new Error(`Missing translation ${key}`);
		return locale[key].replace(/\{\{(\w+)\}\}/g, (_match, name) => values[name] ?? "");
	}) as never;

describe("Git workspace denial", () => {
	test("reads only the fields it knows, from the wire or a 403 body", () => {
		const denial = {
			code: "directory_rule",
			rulePath: "/repo/secret",
			source: "project",
			projectId: "p",
		};
		expect(readGitWorkspaceDenial({ ...denial, extra: 1 })).toEqual(denial as never);
		expect(gitWorkspaceDenialOf({ data: { details: { denial } } })).toEqual(denial as never);
		expect(readGitWorkspaceDenial({ code: "directory_rule", source: "elsewhere" })).toEqual({
			code: "directory_rule",
		});
		for (const value of [undefined, null, "directory_rule", { code: "other" }])
			expect(readGitWorkspaceDenial(value)).toBeUndefined();
	});

	test.each([
		["en", en],
		["zh-CN", zh],
	])(
		"%s names the rule, where to change it, and fits a rule above the working tree",
		(_, locale) => {
			const t = translator(locale as Record<string, string>);
			const message = (source?: "narrator" | "parent" | "project" | "global") =>
				gitWorkspaceDenialMessage(t, {
					code: "directory_rule",
					...(source ? { source, rulePath: "/repo" } : {}),
				}) as string;
			const all = [
				message(),
				message("narrator"),
				message("parent"),
				message("project"),
				message("global"),
			];
			expect(new Set(all).size).toBe(all.length);
			expect(all[0]).not.toContain("/repo");
			for (const text of all.slice(1)) expect(text).toContain("/repo");
			for (const text of all)
				expect(text).toMatch(/this working tree or a directory inside it|工作树或其中的目录/);
		},
	);
});
