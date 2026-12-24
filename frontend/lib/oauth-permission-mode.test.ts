import { describe, expect, test } from "bun:test";
import enNarrator from "../locales/en/narrator.json";
import enSettings from "../locales/en/settings.json";
import zhNarrator from "../locales/zh-CN/narrator.json";
import zhSettings from "../locales/zh-CN/settings.json";
import { OAUTH_APP_PERMISSION_MODES } from "./api/oauth-apps";
import {
	oauthPermissionModeColor,
	oauthPermissionModeDescriptionKey,
	oauthPermissionModeLabel,
} from "./oauth-permission-mode";

describe("OAuth app permission modes", () => {
	test("each mode has its own explained label", () => {
		for (const settings of [enSettings, zhSettings] as Record<string, unknown>[]) {
			const t = (key: string) => String(settings[key]);
			const labels = OAUTH_APP_PERMISSION_MODES.map((mode) => oauthPermissionModeLabel(mode, t));
			expect(new Set(labels).size).toBe(OAUTH_APP_PERMISSION_MODES.length);
			for (const mode of OAUTH_APP_PERMISSION_MODES) {
				expect(settings[oauthPermissionModeDescriptionKey(mode) ?? ""]).toBeString();
			}
		}
	});

	test("the labels are the ones sessions use for the same modes", () => {
		for (const [settings, narrator] of [
			[enSettings, enNarrator],
			[zhSettings, zhNarrator],
		] as Record<string, unknown>[][]) {
			const t = (key: string) => String(settings[key]);
			expect(oauthPermissionModeLabel("dontAsk", t)).toBe(String(narrator.perm_dontAsk));
			expect(oauthPermissionModeLabel("bypassPermissions", t)).toBe(
				String(narrator.perm_bypassPermissions),
			);
		}
	});

	test("an unknown mode shows its raw name", () => {
		expect(oauthPermissionModeLabel("futureMode", (key) => key)).toBe("futureMode");
		expect(oauthPermissionModeLabel("toString", (key) => key)).toBe("toString");
		expect(oauthPermissionModeDescriptionKey("futureMode")).toBeUndefined();
		expect(oauthPermissionModeColor("bypassPermissions")).toBe("red");
		expect(oauthPermissionModeColor("dontAsk")).toBeUndefined();
	});
});
