import { describe, expect, test } from "bun:test";
import type { CustomDangerRule } from "@shared/custom-danger-rules";
import type { CommandBlacklistRuleInput } from "../lib/api/types";
import { mergeRuleLists } from "./useInstanceSettings";

const rule = (id: string): CustomDangerRule => ({
	id,
	name: id,
	pattern: `^${id}$`,
	severity: "high",
	prompt: "确认",
	enabled: true,
});

describe("mergeRuleLists 按 id", () => {
	test("本地新增叠加到服务端最新规则上，保留别的标签页的新增", () => {
		const merged = mergeRuleLists([rule("a")], [rule("a"), rule("c")], [rule("a"), rule("b")]);
		expect(merged.map((r) => r.id)).toEqual(["a", "b", "c"]);
	});

	test("本地修改与删除生效，未改动的规则以服务端为准", () => {
		const edited = { ...rule("a"), name: "改名" };
		const remoteB = { ...rule("b"), prompt: "别的标签页改过" };
		const merged = mergeRuleLists(
			[rule("a"), rule("b"), rule("c")],
			[edited, rule("b")],
			[rule("a"), remoteB, rule("c"), rule("d")],
		);
		expect(merged).toEqual([edited, remoteB, rule("d")]);
	});

	test("服务端已删除而本地未改的规则不会被复活", () => {
		const merged = mergeRuleLists(
			[rule("a"), rule("b")],
			[rule("a"), rule("b"), rule("c")],
			[rule("a")],
		);
		expect(merged.map((r) => r.id)).toEqual(["a", "c"]);
	});
});

describe("mergeRuleLists 按命令和适用范围", () => {
	const command = (
		pattern: string,
		extra: Partial<CommandBlacklistRuleInput> = {},
	): CommandBlacklistRuleInput => ({
		pattern,
		enabled: true,
		selector: { kind: "all" },
		...extra,
	});

	test("别处新增的命令保留，本地的停用生效", () => {
		const disabled = command("rm *", { enabled: false });
		expect(
			mergeRuleLists([command("rm *")], [disabled], [command("rm *"), command("dd *")]),
		).toEqual([disabled, command("dd *")]);
	});

	test("同一命令用在不同范围是两条规则", () => {
		const onHost = command("rm *", { selector: { kind: "host" } });
		expect(mergeRuleLists([command("rm *"), onHost], [onHost], [command("rm *"), onHost])).toEqual([
			onHost,
		]);
	});

	test("改了命令内容就是删旧加新", () => {
		expect(
			mergeRuleLists(
				[command("rm *"), command("dd *")],
				[command("rm -rf *"), command("dd *")],
				[command("rm *"), command("dd *")],
			),
		).toEqual([command("dd *"), command("rm -rf *")]);
	});

	test("完全相同的两条可以只删一条", () => {
		const twice = [command("rm *"), command("rm *")];
		expect(mergeRuleLists(twice, [command("rm *")], twice)).toEqual([command("rm *")]);
	});
});
