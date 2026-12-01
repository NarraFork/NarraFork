import { describe, expect, test } from "bun:test";
import type { CustomDangerRule } from "@shared/custom-danger-rules";
import { dangerReflectionRulesAfterSave, mergeDangerReflectionRules } from "./useInstanceSettings";

const rule = (id: string): CustomDangerRule => ({
	id,
	name: id,
	pattern: `^${id}$`,
	severity: "high",
	prompt: "确认",
	enabled: true,
});

describe("dangerReflectionRulesAfterSave", () => {
	test("以服务端返回的规则为准，保留别的标签页刚加的规则", () => {
		const submitted = [rule("a")];
		const saved = dangerReflectionRulesAfterSave(
			{ agent: { dangerReflectionRules: [rule("a"), rule("b")] } },
			submitted,
		);
		expect(saved.map((r) => r.id)).toEqual(["a", "b"]);
	});

	test("补齐旧配置缺省的名称", () => {
		const legacy = { ...rule("a"), name: undefined } as unknown as CustomDangerRule;
		const saved = dangerReflectionRulesAfterSave(
			{ agent: { dangerReflectionRules: [legacy] } },
			[],
		);
		expect(saved[0]?.name).toBe("^a$");
	});

	test("响应里没有规则时沿用提交的规则", () => {
		const submitted = [rule("a")];
		expect(dangerReflectionRulesAfterSave({}, submitted)).toBe(submitted);
		expect(dangerReflectionRulesAfterSave(null, submitted)).toBe(submitted);
	});
});

describe("mergeDangerReflectionRules", () => {
	test("本地新增叠加到服务端最新规则上，保留别的标签页的新增", () => {
		const merged = mergeDangerReflectionRules(
			[rule("a")],
			[rule("a"), rule("c")],
			[rule("a"), rule("b")],
		);
		expect(merged.map((r) => r.id)).toEqual(["a", "b", "c"]);
	});

	test("本地修改与删除生效，未改动的规则以服务端为准", () => {
		const edited = { ...rule("a"), name: "改名" };
		const remoteB = { ...rule("b"), prompt: "别的标签页改过" };
		const merged = mergeDangerReflectionRules(
			[rule("a"), rule("b"), rule("c")],
			[edited, rule("b")],
			[rule("a"), remoteB, rule("c"), rule("d")],
		);
		expect(merged).toEqual([edited, remoteB, rule("d")]);
	});

	test("服务端已删除而本地未改的规则不会被复活", () => {
		const merged = mergeDangerReflectionRules(
			[rule("a"), rule("b")],
			[rule("a"), rule("b"), rule("c")],
			[rule("a")],
		);
		expect(merged.map((r) => r.id)).toEqual(["a", "c"]);
	});
});
