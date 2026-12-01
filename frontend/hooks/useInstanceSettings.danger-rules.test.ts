import { describe, expect, test } from "bun:test";
import type { CustomDangerRule } from "@shared/custom-danger-rules";
import { dangerReflectionRulesAfterSave } from "./useInstanceSettings";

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
