import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { AuthSessionStore } from "../../services/auth/session-store";
import { authMfaStore, authSessionStore, setAuthStores } from "../../services/auth/store";

const { settings, reloadSettings, saveSettings } = await import("../../lib/settings");
const { settingsRoutes, updateSettingsSchema } = await import("../settings");
const { DEFAULT_CLAUDE_CLI_VERSION, getHttpClaudeCliUserAgent } = await import(
	"../../lib/user-agent"
);
const { AppError } = await import("../../lib/errors");
const snapshot = structuredClone(settings);

function app() {
	const instance = new Hono();
	instance.use("*", async (c, next) => {
		c.set("user", {
			sub: "cli-version-admin",
			role: "admin",
			iat: 0,
			exp: Number.MAX_SAFE_INTEGER,
		});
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

function patchVersion(claudeCliVersion: string) {
	return app().request("/settings", {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ clientFingerprint: { claudeCliVersion } }),
	});
}

beforeEach(() => {
	const store: AuthSessionStore = {
		...authSessionStore,
		findSessionState: async (id) => ({ id, role: "admin", tokenVersion: 0 }),
	};
	setAuthStores({ session: store, mfa: authMfaStore });
	const base = structuredClone(snapshot);
	if (base.clientFingerprint) delete base.clientFingerprint.claudeCliVersion;
	saveSettings(base);
});
afterEach(() => {
	setAuthStores(undefined);
	saveSettings(structuredClone(snapshot));
});

describe("clientFingerprint.claudeCliVersion settings", () => {
	test("GET reports the built-in default the settings page falls back to", async () => {
		const response = await app().request("/settings");
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.defaultClaudeCliVersion).toBe(DEFAULT_CLAUDE_CLI_VERSION);
		expect(body.clientFingerprint?.claudeCliVersion).toBeUndefined();
	});

	test("a saved version persists, survives reload and applies to the next User-Agent", async () => {
		const response = await patchVersion(" 2.1.300 ");
		expect(response.status).toBe(200);
		expect(settings.clientFingerprint?.claudeCliVersion).toBe("2.1.300");
		expect(getHttpClaudeCliUserAgent()).toBe("claude-cli/2.1.300 (external, cli)");
		expect(reloadSettings().clientFingerprint?.claudeCliVersion).toBe("2.1.300");
	});

	test("saving an empty value removes the override and restores the default", async () => {
		await patchVersion("2.1.300");
		const response = await patchVersion("");
		expect(response.status).toBe(200);
		expect(settings.clientFingerprint?.claudeCliVersion).toBeUndefined();
		expect(getHttpClaudeCliUserAgent()).toBe(
			`claude-cli/${DEFAULT_CLAUDE_CLI_VERSION} (external, cli)`,
		);
		// Other fingerprint fields are kept.
		expect(settings.clientFingerprint?.installationId).toBe(
			snapshot.clientFingerprint?.installationId,
		);
	});

	test("malformed versions are rejected before anything is saved", async () => {
		for (const bad of ["latest", "2.1", "v2.1.280", "2.1.280\r\nX-Injected: 1"]) {
			expect(
				updateSettingsSchema.safeParse({ clientFingerprint: { claudeCliVersion: bad } }).success,
			).toBe(false);
			const response = await patchVersion(bad);
			expect(response.status).toBe(400);
		}
		expect(settings.clientFingerprint?.claudeCliVersion).toBeUndefined();
	});
});
