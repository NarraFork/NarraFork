import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import type { AuthSessionStore } from "../../services/auth/session-store";
import { authMfaStore, authSessionStore, setAuthStores } from "../../services/auth/store";
import { TABLE_RETENTION } from "../../services/table-retention-policy";

const { settings, getDefaults, reloadSettings, saveSettings, narraforkDir } = await import(
	"../../lib/settings"
);
const { settingsRoutes, updateSettingsSchema } = await import("../settings");
const { AppError } = await import("../../lib/errors");
const snapshot = structuredClone(settings);
const settingsFile = join(narraforkDir, "settings.json");

const DEFAULTS = {
	aclEventsDays: 365,
	integrationAuditDays: 180,
	oauthSecurityEventsDays: 90,
	oauthTokenGraceDays: 7,
	oauthCodeGraceDays: 1,
	scheduledTaskRunsMinDays: 30,
	scheduledTaskRunsKeepLatest: 1000,
};

function app(role: "admin" | "user" = "admin") {
	const instance = new Hono();
	instance.use("*", async (c, next) => {
		c.set("user", { sub: `table-retention-${role}`, role, iat: 0, exp: Number.MAX_SAFE_INTEGER });
		await next();
	});
	instance.onError((error) =>
		error instanceof AppError
			? Response.json({ error: error.message }, { status: error.statusCode })
			: Response.json({ error: error.message }, { status: 500 }),
	);
	instance.route("/settings", settingsRoutes);
	return instance;
}

function patch(tableRetention: unknown, role: "admin" | "user" = "admin") {
	return app(role).request("/settings", {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ tableRetention }),
	});
}

beforeEach(() => {
	const store: AuthSessionStore = {
		...authSessionStore,
		findSessionState: async (id) => ({
			id,
			role: id === "table-retention-admin" ? "admin" : "user",
			tokenVersion: 0,
		}),
	};
	setAuthStores({ session: store, mfa: authMfaStore });
	saveSettings({ ...structuredClone(snapshot), tableRetention: getDefaults().tableRetention });
});
afterEach(() => {
	setAuthStores(undefined);
	saveSettings(structuredClone(snapshot));
});

describe("table retention settings", () => {
	test("defaults are the TABLE_RETENTION windows without the internal orphan grace", async () => {
		expect(getDefaults().tableRetention).toEqual(DEFAULTS);
		for (const [field, value] of Object.entries(DEFAULTS))
			expect<number>(TABLE_RETENTION[field as keyof typeof DEFAULTS]).toBe(value);
		const legacy: Partial<typeof settings> = structuredClone(settings);
		delete legacy.tableRetention;
		writeFileSync(settingsFile, JSON.stringify(legacy));
		expect(reloadSettings().tableRetention).toEqual(DEFAULTS);
		writeFileSync(
			settingsFile,
			JSON.stringify({ ...legacy, tableRetention: { aclEventsDays: 400 } }),
		);
		expect(reloadSettings().tableRetention).toEqual({ ...DEFAULTS, aclEventsDays: 400 });
		const response = await app("user").request("/settings");
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.tableRetention).toEqual(settings.tableRetention);
		expect(body.tableRetentionDefaults).toEqual(DEFAULTS);
		// The cleanup job runs on SQLite, which this test uses.
		expect(body.tableRetentionActive).toBe(true);
	});

	test("field patches keep the other fields and persist across reload", async () => {
		expect((await patch({ aclEventsDays: 120, scheduledTaskRunsKeepLatest: 50 })).status).toBe(200);
		const response = await patch({ oauthTokenGraceDays: 3 });
		expect(response.status).toBe(200);
		const expected = {
			...DEFAULTS,
			aclEventsDays: 120,
			scheduledTaskRunsKeepLatest: 50,
			oauthTokenGraceDays: 3,
		};
		const body = await response.json();
		expect(body.tableRetention).toEqual(expected);
		expect(body.tableRetentionDefaults).toEqual(DEFAULTS);
		expect(JSON.parse(readFileSync(settingsFile, "utf8")).tableRetention).toEqual(expected);
		expect(reloadSettings().tableRetention).toEqual(expected);
		// The defaults hint is a response field only, never stored.
		expect(JSON.parse(readFileSync(settingsFile, "utf8"))).not.toHaveProperty(
			"tableRetentionDefaults",
		);
		expect((await patch({})).status).toBe(200);
		expect(settings.tableRetention).toEqual(expected);
	});

	test("accepts boundary values and rejects out-of-range or malformed patches atomically", async () => {
		expect(updateSettingsSchema.parse({ tableRetention: {} })).toEqual({ tableRetention: {} });
		for (const value of [
			{ aclEventsDays: 90 },
			{ aclEventsDays: 36_500 },
			{ integrationAuditDays: 90 },
			{ oauthSecurityEventsDays: 90 },
			{ oauthTokenGraceDays: 1 },
			{ oauthTokenGraceDays: 365 },
			{ oauthCodeGraceDays: 1 },
			{ scheduledTaskRunsMinDays: 1 },
			{ scheduledTaskRunsKeepLatest: 10 },
			{ scheduledTaskRunsKeepLatest: 10_000 },
		]) {
			expect((await patch(value)).status).toBe(200);
		}
		const before = structuredClone(settings.tableRetention);
		const disk = readFileSync(settingsFile, "utf8");
		for (const invalid of [
			null,
			[],
			{ orphanGraceDays: 2 },
			{ unknown: 1 },
			{ aclEventsDays: 89 },
			{ integrationAuditDays: 30 },
			{ oauthSecurityEventsDays: 89 },
			{ oauthTokenGraceDays: 0 },
			{ oauthTokenGraceDays: 366 },
			{ oauthCodeGraceDays: -1 },
			{ scheduledTaskRunsMinDays: 0 },
			{ scheduledTaskRunsMinDays: 36_501 },
			{ scheduledTaskRunsKeepLatest: 9 },
			{ scheduledTaskRunsKeepLatest: 10_001 },
			{ aclEventsDays: 100.5 },
			{ aclEventsDays: "100" },
			{ aclEventsDays: null },
			{ aclEventsDays: 120, oauthCodeGraceDays: 0 },
		]) {
			expect((await patch(invalid)).status).toBe(400);
			expect(settings.tableRetention).toEqual(before);
			expect(readFileSync(settingsFile, "utf8")).toBe(disk);
		}
	});

	test("non-admin patches are forbidden; malformed direct saves and reloads cannot alter live settings", async () => {
		expect((await patch({ aclEventsDays: 90 }, "user")).status).toBe(403);
		expect(settings.tableRetention).toEqual(DEFAULTS);
		const disk = readFileSync(settingsFile, "utf8");
		const invalid = structuredClone(settings);
		invalid.tableRetention.oauthTokenGraceDays = 0;
		expect(() => saveSettings(invalid)).toThrow("Invalid table retention settings");
		expect(readFileSync(settingsFile, "utf8")).toBe(disk);
		expect(settings.tableRetention).toEqual(DEFAULTS);
		writeFileSync(settingsFile, JSON.stringify(invalid));
		expect(reloadSettings().tableRetention).toEqual(DEFAULTS);
	});
});
