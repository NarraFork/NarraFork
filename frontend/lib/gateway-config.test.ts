import { describe, expect, test } from "bun:test";
import {
	effectiveGatewayPermissionMode,
	failedGatewayPlatforms,
	GATEWAY_PERMISSION_MODES,
	newGatewayPlatform,
} from "./gateway-config";

describe("gateway permission mode", () => {
	test("an unset or unknown value is shown as asking every time", () => {
		for (const value of [undefined, null, "", "plan", "something-else", 1]) {
			expect(effectiveGatewayPermissionMode(value)).toBe("default");
		}
	});

	test("stored modes are shown as they are, legacy ones under their current name", () => {
		for (const mode of GATEWAY_PERMISSION_MODES) {
			expect(effectiveGatewayPermissionMode(mode)).toBe(mode);
		}
		expect(effectiveGatewayPermissionMode("allowByDefault")).toBe("acceptEdits");
		expect(effectiveGatewayPermissionMode("denyByDefault")).toBe("dontAsk");
	});

	test("every mode and platform note has its copy in both languages", async () => {
		for (const language of ["en", "zh-CN"]) {
			const narrator: Record<string, unknown> = await Bun.file(
				new URL(`../locales/${language}/narrator.json`, import.meta.url),
			).json();
			const settings: Record<string, unknown> = await Bun.file(
				new URL(`../locales/${language}/settings.json`, import.meta.url),
			).json();
			for (const mode of GATEWAY_PERMISSION_MODES) expect(narrator[`perm_${mode}`]).toBeString();
			for (const platform of ["telegram", "discord", "slack", "feishu", "weixin", "qqbot"]) {
				expect(settings[`gatewayProxyScope_${platform}`]).toBeString();
			}
			for (const reason of ["missing_credentials", "timeout", "unknown"]) {
				expect(settings[`gatewayConnectReason_${reason}`]).toBeString();
			}
		}
	});
});

test("a new QQ bot starts with allowlists; other platforms carry no policy", () => {
	expect(newGatewayPlatform("qqbot")).toEqual({
		platform: "qqbot",
		enabled: true,
		dmPolicy: "allowlist",
		groupPolicy: "allowlist",
	});
	expect(newGatewayPlatform("telegram")).toEqual({ platform: "telegram", enabled: true });
});

test("a platform that is still connecting is not a failed one", () => {
	const failed = { platform: "discord", connected: false, error: "401" } as const;
	expect(
		failedGatewayPlatforms([
			{ platform: "telegram", connected: true },
			{ platform: "slack", connected: false, reason: "connecting" },
			failed,
		]),
	).toEqual([failed]);
});
