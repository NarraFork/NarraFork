import { afterEach, expect, spyOn, test } from "bun:test";
import * as settingsModule from "../../../settings";
import { narraforkAdminTool } from "../narrafork-admin";

const { saveSettings, settings } = settingsModule;

const ctx = {
	narratorId: "admin-agent",
	cwd: "/tmp",
	signal: new AbortController().signal,
	requestPermission: async () => ({ behavior: "allow" as const }),
} as unknown as Parameters<typeof narraforkAdminTool.execute>[1];

const saved = structuredClone(settings);
afterEach(() => saveSettings(structuredClone(saved)));

test("a reset whose save fails leaves the live settings as they were", async () => {
	saveSettings({ ...settings, tableRetention: { ...settings.tableRetention, aclEventsDays: 730 } });
	const failingSave = spyOn(settingsModule, "saveSettings").mockImplementation(() => {
		throw new Error("settings file lock timed out");
	});
	try {
		await expect(
			narraforkAdminTool.execute(
				{ action: "reset_setting", path: "tableRetention.aclEventsDays" },
				ctx,
			),
		).rejects.toThrow("settings file lock timed out");
	} finally {
		failingSave.mockRestore();
	}
	// The background cleanup reads this object; the stored 730 days must still be there.
	expect(settings.tableRetention.aclEventsDays).toBe(730);
});
