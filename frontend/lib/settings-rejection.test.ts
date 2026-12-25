import { describe, expect, test } from "bun:test";
import en from "../locales/en/settings.json";
import zh from "../locales/zh-CN/settings.json";
import { ApiError } from "./api";
import {
	SETTINGS_FIELD_LABELS,
	settingsFieldLabel,
	settingsRejectionMessage,
} from "./settings-rejection";

const t = (key: string, options: Record<string, unknown> = {}) =>
	String((zh as Record<string, unknown>)[key]).replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
		String(options[name]),
	);
const rejection = (issues: unknown) =>
	new ApiError("Request validation failed", 400, { details: { issues } });

test("每个字段名称在两种语言里都有", () => {
	for (const locale of [en, zh] as Record<string, unknown>[]) {
		for (const key of Object.values(SETTINGS_FIELD_LABELS))
			expect(typeof locale[key], key).toBe("string");
	}
});

describe("settingsRejectionMessage", () => {
	test("说出是哪一项、为什么", () => {
		expect(
			settingsRejectionMessage(
				rejection([{ path: "update.githubRepository", message: "must be owner/repo" }]),
				t,
			),
		).toBe("没保存：GitHub 仓库不合格（must be owner/repo）");
	});

	test("列表项的错误落到列表名称上，没有名称的用路径", () => {
		expect(settingsFieldLabel("agent.commandBlacklist.0.pattern", t)).toBe("全局命令黑名单");
		expect(settingsFieldLabel("vnet.udp.port", t)).toBe("vnet.udp.port");
	});

	test("不是字段校验错误时交给通用提示", () => {
		expect(settingsRejectionMessage(new Error("offline"), t)).toBeNull();
		expect(
			settingsRejectionMessage(new ApiError("denied", 403, { error: "denied" }), t),
		).toBeNull();
		expect(settingsRejectionMessage(rejection([{ path: "", message: "x" }]), t)).toBeNull();
	});
});
