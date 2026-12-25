import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { narraforkDir, reloadSettings } from "../index";

const path = join(narraforkDir, "settings.json");
let original: string;

beforeEach(() => {
	original = readFileSync(path, "utf8");
});
afterEach(() => {
	writeFileSync(path, original);
	reloadSettings();
});

function writeSettings(extra: Record<string, unknown>) {
	const base = JSON.parse(original);
	delete base.workspace;
	writeFileSync(path, JSON.stringify({ ...base, ...extra }));
}

describe("retired settings", () => {
	test("an old file loads, keeps its other values, and is saved without the retired keys", () => {
		const base = JSON.parse(original);
		writeSettings({
			chapters: { treeSnapshotsEnabled: false, maxActiveWorktrees: 3 },
			containers: { portRangeStart: 12000 },
			editor: { type: "zed" },
			workspace: { treeSnapshotsEnabled: true, localExecutor: false },
			update: { ...base.update, channel: "beta", checkIntervalMinutes: 0, autoDownload: true },
			devices: {
				...base.devices,
				globalDefaultDeviceId: "dev-1",
				transfersDir: "/srv/transfers",
				transferConcurrency: 2,
			},
			codex: { ...base.codex, defaultReasoningEffort: null, useWebSocket: false },
		});

		const loaded = reloadSettings();
		expect(loaded.workspace.localExecutor).toBe(false);
		expect(loaded.update?.channel).toBe("beta");
		expect(loaded.devices?.transferConcurrency).toBe(2);
		expect(loaded.codex?.useWebSocket).toBe(false);

		const saved = JSON.parse(readFileSync(path, "utf8"));
		for (const group of ["chapters", "containers", "editor"]) {
			expect(saved).not.toHaveProperty(group);
		}
		for (const [group, key] of [
			["workspace", "treeSnapshotsEnabled"],
			["update", "checkIntervalMinutes"],
			["update", "autoDownload"],
			["devices", "globalDefaultDeviceId"],
			["devices", "transfersDir"],
			["codex", "defaultReasoningEffort"],
		]) {
			expect(saved[group]).not.toHaveProperty(key);
		}
	});

	test("the shell-encoding switch still moves out of the retired editor group", () => {
		const base = JSON.parse(original);
		writeSettings({
			agent: { ...base.agent, legacyEncoding: undefined },
			editor: { type: "vscode", legacyEncoding: true },
		});
		expect(reloadSettings().agent.legacyEncoding).toBe(true);
	});
});
