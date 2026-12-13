import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { AuthSessionStore } from "../../services/auth/session-store";
import { authMfaStore, authSessionStore, setAuthStores } from "../../services/auth/store";

const previousHome = process.env.NARRAFORK_HOME;
const testHome = mkdtempSync(join(tmpdir(), "nf-search-route-"));
process.env.NARRAFORK_HOME = testHome;
const { narraforkDir, reloadSettings, saveSettings, settings } = await import("../../lib/settings");
const { settingsRoutes } = await import("../settings");
const probe = await import("../../lib/search/subagent-probe");
const { AppError } = await import("../../lib/errors");
const snapshot = structuredClone(settings);
const oldFetch = globalThis.fetch;

/**
 * The search-test route runs `assertAdmin`, which authorizes against the LIVE role read
 * through the session store, never the token's `role` claim. The middleware below only sets
 * `c.get("user")`, so this seam resolves each principal's role by actor id. The two roles
 * carry distinct subs so one test can exercise both without the lookup (or its cache)
 * colliding; without it a non-admin would 401 USER_GONE instead of the expected 403.
 */
const ADMIN_ACTOR_ID = "verified-admin";
const NON_ADMIN_ACTOR_ID = "verified-user";

function app(role: "admin" | "user" = "admin") {
	const instance = new Hono();
	instance.use("*", async (c, next) => {
		const sub = role === "admin" ? ADMIN_ACTOR_ID : NON_ADMIN_ACTOR_ID;
		c.set("user", { sub, role, iat: 0, exp: Number.MAX_SAFE_INTEGER });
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
function post(body: unknown, role: "admin" | "user" = "admin") {
	return app(role).request("/settings/search/test", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}
const channel = {
	id: "subagent",
	kind: "subagent",
	enabled: false,
	model: "route_probe:claude-opus-5",
	maxTurns: 3,
	timeoutMs: 2000,
};
const body = {
	channelId: "subagent",
	channel,
	query: "current release",
	purpose: "verify release",
};

beforeEach(() => {
	const store: AuthSessionStore = {
		...authSessionStore,
		findSessionState: async (id) => ({
			id,
			role: id === ADMIN_ACTOR_ID ? "admin" : "user",
			tokenVersion: 0,
		}),
	};
	setAuthStores({ session: store, mfa: authMfaStore });
	Object.assign(settings, structuredClone(snapshot));
	settings.anthropicProviders = [
		{
			id: "route-probe",
			prefix: "route_probe",
			name: "Probe",
			apiKey: "fake-key",
			baseUrl: "https://probe.invalid/v1",
			defaultModel: "claude-opus-5",
			officialApi: true,
		},
	];
	settings.search = {
		...settings.search,
		channels: [{ ...channel, kind: "subagent", model: "invalid:saved", enabled: false }],
		customProviders: [],
	};
});
afterEach(() => {
	setAuthStores(undefined);
	globalThis.fetch = oldFetch;
	Object.assign(settings, structuredClone(snapshot));
});
afterAll(() => {
	if (previousHome === undefined) delete process.env.NARRAFORK_HOME;
	else process.env.NARRAFORK_HOME = previousHome;
	rmSync(testHome, { recursive: true, force: true });
});

describe("settings search test route", () => {
	test("GET masks and PATCH restores NUG OAuth and search header secrets, while explicit clearing persists", async () => {
		const saved = structuredClone(settings);
		try {
			saveSettings({
				...settings,
				nugProviders: [
					{
						id: "route-oauth",
						name: "OAuth",
						prefix: "routeoauth",
						apiKey: "nug-route-key",
						baseUrl: "https://nug.example",
						defaultModel: "",
						oauthClientSecret: "oauth-route-secret",
					},
				],
				search: {
					channels: [],
					...settings.search,
					customProviders: [
						{
							id: "route-headers",
							name: "Headers",
							protocol: "tavily",
							baseUrl: "https://search.example",
							headers: { Authorization: "  Bearer route-secret  ", "X-Ordinary": "  ordinary  " },
						},
					],
				},
			});
			const response = await app().request("/settings");
			expect(response.status).toBe(200);
			const draft = await response.json();
			expect(draft.nugProviders[0].oauthClientSecret).toStartWith("*");
			expect(draft.search.customProviders[0].headers.Authorization).toStartWith("*");
			expect(draft.search.customProviders[0].headers["X-Ordinary"]).toBe("  ordinary  ");
			const patch = (value: unknown) =>
				app().request("/settings", {
					method: "PATCH",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(value),
				});
			const echoed = await patch({ nugProviders: draft.nugProviders, search: draft.search });
			expect(echoed.status).toBe(200);
			expect(settings.nugProviders?.[0].oauthClientSecret).toBe("oauth-route-secret");
			expect(settings.search?.customProviders[0].headers?.Authorization).toBe(
				"  Bearer route-secret  ",
			);
			const disk = readFileSync(join(narraforkDir, "settings.json"), "utf8");
			expect(disk).not.toContain("oauth-route-secret");
			expect(disk).not.toContain("Bearer route-secret");
			draft.nugProviders[0].oauthClientSecret = "";
			draft.search.customProviders[0].headers.Authorization = "";
			expect((await patch({ nugProviders: draft.nugProviders, search: draft.search })).status).toBe(
				200,
			);
			expect(reloadSettings().nugProviders?.[0]).not.toHaveProperty("oauthClientSecret");
			expect(settings.search?.customProviders[0].headers?.Authorization).toBe("");
		} finally {
			saveSettings(saved);
		}
	});

	test("uses a validated draft and authenticated user, without mutating saved configuration", async () => {
		const saved = JSON.stringify(settings.search);
		const run = spyOn(probe, "runScopedSearch").mockResolvedValue("Verified results");
		try {
			const response = await post({ ...body, userId: "spoofed" });
			expect(response.status).toBe(200);
			expect((await response.json()).text).toBe("Verified results");
			expect(run).toHaveBeenCalledTimes(1);
			expect(run.mock.calls[0][0]).toMatchObject(channel);
			expect(run.mock.calls[0][1]).toMatchObject({ userId: "verified-admin", testMode: true });
			expect(run.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
			expect(run.mock.calls[0][1].parentNarratorId).toBeUndefined();
			expect(JSON.stringify(settings.search)).toBe(saved);
		} finally {
			run.mockRestore();
		}
	});
	test("rejects invalid budgets and non-admin users before running a probe", async () => {
		const run = spyOn(probe, "runScopedSearch").mockResolvedValue("unexpected");
		try {
			for (const maxTurns of [0, 11, 1.5])
				expect((await post({ ...body, channel: { ...channel, maxTurns } })).status).toBe(400);
			expect((await post(body, "user")).status).toBe(403);
			expect(run).not.toHaveBeenCalled();
		} finally {
			run.mockRestore();
		}
	});
	test("restores masked credentials while testing unsaved custom provider fields", async () => {
		if (!settings.search) throw new Error("Missing search settings");
		settings.search.customProviders = [
			{
				id: "draft",
				name: "Saved",
				protocol: "zhipu-web-search-v1",
				baseUrl: "https://saved.invalid/search",
				apiKey: "real-secret",
				headers: { Authorization: "Bearer saved-secret" },
			},
		];
		const saved = JSON.stringify(settings.search);
		let url = "";
		let headers: Headers | undefined;
		globalThis.fetch = (async (input, init) => {
			url = String(input);
			headers = new Headers(init?.headers);
			return Response.json({
				search_result: [
					{ title: "Draft result", link: "https://source.example", content: "current release" },
				],
			});
		}) as typeof fetch;
		const response = await post({
			query: "current release",
			channelId: "custom:draft",
			channel: { id: "custom:draft", kind: "custom-api", enabled: false, providerId: "draft" },
			customProvider: {
				...settings.search.customProviders[0],
				name: "Unsaved",
				baseUrl: "https://draft.invalid/search",
				apiKey: "********cret",
				headers: { Authorization: "********cret" },
			},
		});
		expect(response.status).toBe(200);
		expect(url).toBe("https://draft.invalid/search/web_search");
		expect(headers?.get("Authorization")).toContain("saved-secret");
		expect((await response.json()).channelLabel).toBe("Custom: Unsaved");
		expect(JSON.stringify(settings.search)).toBe(saved);
	});
});
