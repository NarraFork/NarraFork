import { describe, expect, test } from "bun:test";
import { draftNumber, reminderInterval } from "./draft-number";

describe("draftNumber", () => {
	test("空白和没输完的内容恢复原值", () => {
		for (const draft of ["", "  ", "-", "abc"]) expect(draftNumber(draft)).toBeNull();
	});

	test("数字原样提交，超出范围收进范围", () => {
		expect(draftNumber(443, { min: 1, max: 65535 })).toBe(443);
		expect(draftNumber("80", { min: 1, max: 65535 })).toBe(80);
		expect(draftNumber(0, { min: 1, max: 65535 })).toBe(1);
		expect(draftNumber(70000, { min: 1, max: 65535 })).toBe(65535);
		expect(draftNumber(-1, { min: -1 })).toBe(-1);
	});
});

describe("reminderInterval", () => {
	test("一次输完的数字不受中间状态影响", () => {
		expect(reminderInterval(20, 15)).toBe(20);
		expect(reminderInterval(15, -1)).toBe(15);
	});

	test("0 到 4 按调整方向取 5 或关闭", () => {
		expect(reminderInterval(0, -1)).toBe(5);
		expect(reminderInterval(4, 5)).toBe(-1);
	});

	test("范围是 -1 到 1000 的整数", () => {
		expect(reminderInterval(-8, 15)).toBe(-1);
		expect(reminderInterval(5000, 15)).toBe(1000);
		expect(reminderInterval(12.7, 15)).toBe(12);
	});
});
