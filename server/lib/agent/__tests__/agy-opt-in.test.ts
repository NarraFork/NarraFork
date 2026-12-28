import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { AuthSessionStore } from "../../../services/auth/session-store";
import { authMfaStore, authSessionStore, setAuthStores } from "../../../services/auth/store";
import { captureModelOptionsSnapshot } from "../../model-options";
import { getVisibleModels, saveSettings, settings } from "../../settings";
import { runtimeModelReadiness } from "../../settings/runtime-readiness";
import { antigravityQuotaEntries } from "../../sourcing/quota-snapshots";
import { listSourceGroups } from "../../sourcing/source-groups";
import { agyAccounts } from "../agy/agy-accounts";
import {
	agyExecutableFingerprint,
	locateAgyExecutable,
	peekAgyExecutable,
	setLocatedAgyForTest,
} from "../agy/agy-locate";
import { setAgyProbeCacheForTest } from "../agy/agy-models";
import { refreshAgyQuota, resetAgyQuotaCacheForTest } from "../agy/agy-quota";
import {
	applyAgyEnabledChange,
	resetAgySessionPoolForTest,
	warmupAgy,
} from "../agy/agy-session-pool";
import { listProviderReadiness } from "../provider";

const { settingsRoutes } = await import("../../../routes/settings");
const { AppError } = await import("../../errors");

const EXECUTABLE = process.platform === "win32" ? "agy.exe" : "agy";
const savedSettings = structuredClone(settings);
const savedPath = process.env.PATH;
const savedHome = process.env.HOME;
let dir: string;

/** Puts an `agy` on PATH that records every start. */
function installAgy(): { path: string; starts: () => string[] } {
	const log = join(dir, "starts");
	const path = join(dir, EXECUTABLE);
	fs.writeFileSync(path, `#!/bin/sh\necho "$*" >> "${log}"\nexit 1\n`, { mode: 0o755 });
	process.env.PATH = `${dir}${process.platform === "win32" ? ";" : ":"}${savedPath}`;
	process.env.HOME = dir;
	return {
		path,
		starts: () =>
			fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [],
	};
}

const READY = {
	state: "ready" as const,
	catalog: { models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon" }], thoughtLevels: [] },
	checkedAt: new Date(0).toISOString(),
};

function app() {
	const instance = new Hono();
	instance.use("*", async (c, next) => {
		c.set("user", { sub: "agy-admin", role: "admin", iat: 0, exp: Number.MAX_SAFE_INTEGER });
		await next();
	});
	instance.onError((error) =>
		Response.json(
			{ error: error.message },
			{ status: error instanceof AppError ? error.statusCode : 500 },
		),
	);
	instance.route("/settings", settingsRoutes);
	return instance;
}

function patchSettings(body: unknown) {
	return app().request("/settings", {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

beforeEach(() => {
	dir = fs.mkdtempSync(join(tmpdir(), "agy-opt-in-"));
	const store: AuthSessionStore = {
		...authSessionStore,
		findSessionState: async (id) => ({ id, role: "admin", tokenVersion: 0 }),
	};
	setAuthStores({ session: store, mfa: authMfaStore });
	setLocatedAgyForTest(undefined);
	setAgyProbeCacheForTest(null);
	resetAgyQuotaCacheForTest();
});

afterEach(() => {
	setAuthStores(undefined);
	resetAgySessionPoolForTest();
	setLocatedAgyForTest(undefined);
	setAgyProbeCacheForTest(null);
	saveSettings(structuredClone(savedSettings));
	process.env.PATH = savedPath;
	if (savedHome === undefined) delete process.env.HOME;
	else process.env.HOME = savedHome;
	fs.rmSync(dir, { recursive: true, force: true });
});

describe("Antigravity stays off until an administrator turns it on", () => {
	test.skipIf(process.platform === "win32")(
		"an installed agy is neither started nor looked up, and the keyring stays closed",
		async () => {
			const agy = installAgy();
			const keyring = spyOn(agyAccounts, "syncCurrent");
			try {
				for (const antigravity of [undefined, {}, { executablePath: agy.path }]) {
					settings.antigravity = antigravity;
					await warmupAgy();
					applyAgyEnabledChange(false, false);
					expect(await antigravityQuotaEntries(true, true)).toEqual([]);
					const state = await (await app().request("/settings/antigravity")).json();
					expect(state).toMatchObject({ installed: false, config: { enabled: false } });
					for (const path of [
						"/models/refresh",
						"/quota/refresh",
						"/login",
						"/accounts/capture",
						"/accounts/some-id/switch",
					]) {
						const response = await app().request(`/settings/antigravity${path}`, {
							method: "POST",
						});
						expect(response.status).toBe(400);
					}
				}
				expect(peekAgyExecutable()).toBeUndefined();
				expect(keyring).not.toHaveBeenCalled();
				expect(agy.starts()).toEqual([]);
			} finally {
				keyring.mockRestore();
			}
		},
	);

	test("saving other provider settings does not turn it on, the switch does", async () => {
		// A path that does not exist keeps this test from starting a real agy.
		settings.antigravity = { executablePath: join(dir, "missing", EXECUTABLE) };
		expect((await patchSettings({ agent: { disabledProviders: [] } })).status).toBe(200);
		expect(settings.antigravity?.enabled).toBeUndefined();
		expect((await patchSettings({ antigravity: { enabled: true } })).status).toBe(200);
		expect(settings.antigravity).toEqual({
			executablePath: join(dir, "missing", EXECUTABLE),
			enabled: true,
		});
		expect((await patchSettings({ antigravity: { enabled: false } })).status).toBe(200);
		expect(settings.antigravity?.enabled).toBe(false);
	});
});

describe("looking up agy", () => {
	test.skipIf(process.platform === "win32")(
		"model lists only read the remembered result, found or not",
		async () => {
			settings.antigravity = { enabled: true };
			const agy = installAgy();
			const readers = [
				() => getVisibleModels(),
				() => listProviderReadiness(),
				() => captureModelOptionsSnapshot(),
				() => runtimeModelReadiness(settings, "antigravity:gemini-4-neon"),
			];
			for (const reader of readers) await reader();
			const stat = spyOn(fs, "statSync");
			const statAsync = spyOn(fsp, "stat");
			const spawn = spyOn(Bun, "spawn");
			const spawnSync = spyOn(Bun, "spawnSync");
			try {
				for (const reader of readers) await reader();
				expect(getVisibleModels()).not.toContain("antigravity:gemini-4-neon");
				setLocatedAgyForTest(agy.path);
				setAgyProbeCacheForTest(agy.path, READY);
				for (const reader of readers) await reader();
				expect(getVisibleModels()).toContain("antigravity:gemini-4-neon");
				expect(stat.mock.calls.filter(([path]) => String(path).includes("agy"))).toEqual([]);
				expect(statAsync.mock.calls.filter(([path]) => String(path).includes("agy"))).toEqual([]);
				expect(spawn).not.toHaveBeenCalled();
				expect(spawnSync).not.toHaveBeenCalled();
			} finally {
				stat.mockRestore();
				statAsync.mockRestore();
				spawn.mockRestore();
				spawnSync.mockRestore();
			}
			settings.antigravity = { enabled: false };
			expect(getVisibleModels()).not.toContain("antigravity:gemini-4-neon");
		},
	);

	test.skipIf(process.platform === "win32")(
		"remembers a missing agy until asked again",
		async () => {
			const configured = join(dir, EXECUTABLE);
			expect(await locateAgyExecutable(configured)).toBeNull();
			expect(peekAgyExecutable(configured)).toBeNull();
			expect(peekAgyExecutable("/another/agy")).toBeUndefined();
			installAgy();
			expect(peekAgyExecutable(configured)).toBeNull();
			expect(await locateAgyExecutable(configured)).toBe(configured);
			const before = agyExecutableFingerprint(configured);
			fs.appendFileSync(configured, "# upgraded\n");
			expect(agyExecutableFingerprint(configured)).toBe(before);
			await locateAgyExecutable(configured);
			expect(agyExecutableFingerprint(configured)).not.toBe(before);
		},
	);
});

describe("a connection that already used the prefix", () => {
	const relay = {
		id: "old-relay",
		name: "Old relay",
		prefix: "antigravity",
		apiKey: "test-key",
		baseUrl: "https://relay.invalid/v1",
		defaultModel: "",
		protocol: "openai-responses" as const,
	};

	test("keeps its prefix and can be saved while Antigravity is off, but not once it is on", async () => {
		expect((await patchSettings({ customApiProviders: [relay] })).status).toBe(400);
		settings.customApiProviders = [relay];
		saveSettings(settings);
		const saved = await patchSettings({
			customApiProviders: [{ ...relay, name: "Renamed", apiKey: "********" }],
			antigravity: { enabled: false },
		});
		expect(saved.status).toBe(200);
		expect(settings.customApiProviders?.[0]?.name).toBe("Renamed");
		expect(listSourceGroups().filter((group) => group.prefix === "antigravity")).toMatchObject([
			{ id: "old-relay", disabled: false },
		]);
		expect(runtimeModelReadiness(settings, "antigravity:any-model")).toBe(true);
		const conflict = await patchSettings({ antigravity: { enabled: true } });
		expect(conflict.status).toBe(400);
		expect(settings.antigravity?.enabled).not.toBe(true);
	});
});

test("only administrators see which account a quota belongs to", async () => {
	settings.antigravity = { enabled: true };
	setLocatedAgyForTest("/fake/agy");
	setAgyProbeCacheForTest("/fake/agy", READY);
	const state = spyOn(agyAccounts, "state").mockResolvedValue({
		accounts: [],
		activeId: "account-hash",
	});
	try {
		await refreshAgyQuota("/fake/agy", "account-hash", {
			runner: async () =>
				JSON.stringify({
					command: {
						data: {
							groups: [{ name: "Gemini", buckets: [{ window: "5h", remaining_fraction: 0.5 }] }],
						},
					},
				}),
		});
		expect(JSON.stringify(await antigravityQuotaEntries(false))).not.toContain("account-hash");
		expect((await antigravityQuotaEntries(false))[0]?.groupId).toBe("antigravity:current:Gemini");
		expect((await antigravityQuotaEntries(true))[0]?.credentialId).toBe("account-hash");
	} finally {
		state.mockRestore();
	}
});
