import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { CodexOAuthError } from "../../../server/lib/codex-auth";
import { AppError } from "../../../server/lib/errors";
import type { AuthSessionStore } from "../../../server/services/auth/session-store";
import { authMfaStore, authSessionStore, setAuthStores } from "../../../server/services/auth/store";

type CodexTier = "free" | "plus" | "team" | "k12" | "prolite" | "pro" | "other";

const DEFAULT_CODEX_TIER_ORDER: CodexTier[] = ["pro", "prolite", "plus", "team", "k12", "free"];
const ALL_CODEX_TIER_ORDER: CodexTier[] = [...DEFAULT_CODEX_TIER_ORDER, "other"];

const settingsState: {
	codex: {
		useWebSocket?: boolean;
		loadBalancingMode?: "priority" | "balanced" | "tier-balanced";
		tierOrder?: CodexTier[];
	};
} = {
	codex: {
		useWebSocket: undefined,
	},
};

let saveSettingsCalls = 0;
let codexImportedCredentials: unknown[] = [];
let codexRemoveUnhealthyCalls = 0;
let codexCredentialUpdates: Array<{ id: string; fields: unknown }> = [];
let managerTierOrder = [...DEFAULT_CODEX_TIER_ORDER];
let browserCallbackUrls: string[] = [];
let browserCallbackError: string | Error | null = null;

function getEffectiveTierOrder(): CodexTier[] {
	const effective = [...managerTierOrder];
	for (const tier of ALL_CODEX_TIER_ORDER) {
		if (!effective.includes(tier)) effective.push(tier);
	}
	return effective;
}

// Snapshot each module into a plain object BEFORE mocking. Bun's mock.module is
// process-wide and mock.restore() does NOT undo it, so afterAll re-points each
// specifier back to the real module. Snapshotting (not holding the live import
// namespace) is required so the re-point restores real fns, not the mocked ones.
const realCodexModules: Record<string, () => unknown> = {};

const actualSettingsModule = { ...(await import("../../../server/lib/settings")) };
const realCodexManager = { ...(await import("../../../server/lib/codex-manager")) };
const realCodexUsageQueue = { ...(await import("../../../server/lib/codex-usage-queue")) };
const realLogger = { ...(await import("../../../server/lib/logger")) };
realCodexModules["../../../server/lib/settings"] = () => actualSettingsModule;
realCodexModules["../../../server/lib/codex-manager"] = () => realCodexManager;
realCodexModules["../../../server/lib/codex-usage-queue"] = () => realCodexUsageQueue;
realCodexModules["../../../server/lib/logger"] = () => realLogger;

mock.module("../../../server/lib/settings", () => ({
	...actualSettingsModule,
	settings: settingsState,
	saveSettings: () => {
		saveSettingsCalls++;
	},
}));

mock.module("../../../server/lib/codex-manager", () => ({
	getCodexManager: () => ({
		snapshot: () => ({
			available: 0,
			total: 0,
			entries: [],
			availableEntries: [],
			unavailableEntries: [],
			availableTotal: 0,
			unavailableTotal: 0,
			unhealthyTotal: 0,
			stickySessionCount: 0,
			usageCache: {},
			loadBalancingMode: "priority",
			tierOrder: [...managerTierOrder],
			effectiveTierOrder: getEffectiveTierOrder(),
		}),
		updateCredential: (id: string, fields: unknown) => {
			codexCredentialUpdates.push({ id, fields });
		},
		setLoadBalancingMode: () => {},
		setTierOrder: (tierOrder: CodexTier[]) => {
			managerTierOrder = [...tierOrder];
		},
		importCredentials: (credentials: unknown[]) => {
			codexImportedCredentials = credentials;
			return { added: credentials.length, duplicates: 0, skipped: 0 };
		},
		removeUnhealthyCredentials: () => {
			codexRemoveUnhealthyCalls++;
			return { removed: ["failed-1", "banned-1"], reasons: ["too_many_failures", "banned"] };
		},
		startBrowserAuth: async () => ({
			authorizeUrl: "https://auth.openai.com/oauth/authorize?state=s1",
			redirectUri: "http://localhost:1455/auth/callback",
			localCallbackServer: true,
		}),
		completeBrowserAuthFromCallbackUrl: async (callbackUrl: string) => {
			browserCallbackUrls.push(callbackUrl);
			if (browserCallbackError)
				throw browserCallbackError instanceof Error
					? browserCallbackError
					: new Error(browserCallbackError);
			return { accountId: "acc-1", email: "user@example.com" };
		},
		getBrowserAuthState: () => ({
			pending: true,
			redirectUri: "http://localhost:1455/auth/callback",
			localCallbackServer: true,
		}),
		getPublicQuotaOverview: () => ({
			generatedAt: "2026-05-01T00:00:00.000Z",
			unit: "account_equivalent",
			totalRemainingAccountEquivalents: 0.6,
			totalAccountEquivalents: 1,
			trackedAccountCount: 2,
			modeledAccountCount: 1,
			unmodeledAccountCount: 1,
			segments: [
				{
					type: "plus",
					remainingAccountEquivalents: 0.6,
					totalAccountEquivalents: 1,
					trackedAccountCount: 1,
					modeledAccountCount: 1,
					unmodeledAccountCount: 0,
					averageRemainingPercent: 60,
					nextResetAt: 1_800_000_000_000,
				},
			],
			trend: {
				generatedAt: "2026-05-01T00:00:00.000Z",
				points: [{ timestamp: 1_700_000_000_000, byType: { plus: 0.6 } }],
				types: ["plus"],
			},
			nextResetAt: 1_800_000_000_000,
			usageQueueRunning: false,
			schedulerStarted: true,
		}),
	}),
}));

mock.module("../../../server/lib/codex-usage-queue", () => ({
	codexUsageQueue: {
		clearCompleted: () => {},
		getSnapshot: () => ({ items: [], isRunning: false }),
	},
}));

mock.module("../../../server/lib/logger", () => ({
	logger: {
		info: () => {},
		warn: () => {},
		error: () => {},
		debug: () => {},
	},
}));

const { codexRoutes } = await import("../../../server/routes/codex");

const authUser = {
	sub: "admin-1",
	role: "admin" as const,
	iat: 0,
	exp: Number.MAX_SAFE_INTEGER,
};

/**
 * `assertAdmin` authorizes against the LIVE role read through the session store, never the
 * token's `role` claim. The middleware below only sets `c.get("user")`, so this seam makes
 * the store report the acting admin as an admin; without it the admin-gated routes would
 * hit the real (empty) database and 401 USER_GONE.
 */
const sessionStoreSeam: AuthSessionStore = {
	...authSessionStore,
	findSessionState: async (id) => ({
		id,
		role: id === authUser.sub ? "admin" : "user",
		tokenVersion: 0,
	}),
};
setAuthStores({ session: sessionStoreSeam, mfa: authMfaStore });

const app = new Hono();
app.use("*", async (c, next) => {
	c.set("auth", { type: "session", user: authUser });
	c.set("user", authUser);
	await next();
});
app.route("/", codexRoutes);
app.onError((err, c) => {
	if (err instanceof AppError) {
		return c.json({ error: err.message, code: err.code }, err.statusCode as ContentfulStatusCode);
	}
	return c.json({ error: String(err) }, 500);
});

beforeEach(() => {
	settingsState.codex.useWebSocket = undefined;
	settingsState.codex.loadBalancingMode = undefined;
	settingsState.codex.tierOrder = undefined;
	saveSettingsCalls = 0;
	codexImportedCredentials = [];
	codexRemoveUnhealthyCalls = 0;
	codexCredentialUpdates = [];
	managerTierOrder = [...DEFAULT_CODEX_TIER_ORDER];
	browserCallbackUrls = [];
	browserCallbackError = null;
});

afterAll(() => {
	setAuthStores(undefined);
	// Re-point every globally-mocked module back to the real implementation so
	// settings / manager / logger mocks don't leak into later suites.
	for (const [specifier, factory] of Object.entries(realCodexModules)) {
		mock.module(specifier, factory);
	}
	mock.restore();
});

describe("codex routes validation", () => {
	it.each([true, false])(
		"accepts useCreditQuota=%s and forwards the validated patch",
		async (useCreditQuota) => {
			const fields = { displayName: "Credit account", priority: 1.5, useCreditQuota };
			const res = await app.request("/credentials/credit-account", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(fields),
			});
			expect(res.status).toBe(200);
			expect(codexCredentialUpdates).toEqual([{ id: "credit-account", fields }]);
		},
	);

	it.each([{}, { displayName: "Renamed" }, { priority: -2 }])(
		"preserves optional patch fields %j",
		async (fields) => {
			const res = await app.request("/credentials/credit-account", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(fields),
			});
			expect(res.status).toBe(200);
			expect(codexCredentialUpdates).toEqual([{ id: "credit-account", fields }]);
		},
	);

	it.each([["true"], ["false"], [1], [0], [null], [[]], [{}]])(
		"rejects non-boolean useCreditQuota=%j without mutating manager",
		async (useCreditQuota) => {
			const res = await app.request("/credentials/credit-account", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ useCreditQuota }),
			});
			expect(res.status).toBe(400);
			expect(codexCredentialUpdates).toEqual([]);
		},
	);

	it.each([{ displayName: 123 }, { displayName: null }, { priority: "2" }, { priority: null }])(
		"rejects malformed legacy patch fields %j",
		async (fields) => {
			const res = await app.request("/credentials/credit-account", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(fields),
			});
			expect(res.status).toBe(400);
			expect(codexCredentialUpdates).toEqual([]);
		},
	);

	it("rejects non-finite JSON priority without mutating manager", async () => {
		const res = await app.request("/credentials/credit-account", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: '{"priority":1e9999}',
		});
		expect(res.status).toBe(400);
		expect(codexCredentialUpdates).toEqual([]);
	});

	it("defaults websocket mode to enabled when unset", async () => {
		const res = await app.request("/status");

		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ useWebSocket: true });
	});

	it("returns modeled plus missing usage as mixed HTTP coverage", async () => {
		const res = await app.request("/quota-overview");

		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			trend: { types: string[]; points: Array<{ byType: Record<string, number> }> };
		};
		expect(body).toMatchObject({
			totalRemainingAccountEquivalents: 0.6,
			trackedAccountCount: 2,
			modeledAccountCount: 1,
			unmodeledAccountCount: 1,
			segments: [
				{
					type: "plus",
					trackedAccountCount: 1,
					modeledAccountCount: 1,
					unmodeledAccountCount: 0,
					averageRemainingPercent: 60,
				},
			],
			trend: { types: ["plus"], points: [{ byType: { plus: 0.6 } }] },
		});
	});

	it("accepts boolean websocket settings and persists them", async () => {
		const res = await app.request("/use-websocket", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ useWebSocket: true }),
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, useWebSocket: true });
		expect(settingsState.codex.useWebSocket).toBe(true);
		expect(saveSettingsCalls).toBe(1);
	});

	it("rejects non-boolean websocket settings", async () => {
		const res = await app.request("/use-websocket", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ useWebSocket: "false" }),
		});

		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "VALIDATION_ERROR" });
		expect(settingsState.codex.useWebSocket).toBeUndefined();
		expect(saveSettingsCalls).toBe(0);
	});

	it("accepts tier-balanced load balancing mode", async () => {
		const res = await app.request("/load-balancing-mode", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ mode: "tier-balanced" }),
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, mode: "tier-balanced" });
		expect(settingsState.codex.loadBalancingMode).toBe("tier-balanced");
		expect(saveSettingsCalls).toBe(1);
	});

	it("rejects unsupported load balancing modes", async () => {
		const res = await app.request("/load-balancing-mode", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ mode: "fastest" }),
		});

		expect(res.status).toBe(400);
		expect(settingsState.codex.loadBalancingMode).toBeUndefined();
		expect(saveSettingsCalls).toBe(0);
	});

	it("accepts k12 in custom tier order", async () => {
		const res = await app.request("/tier-order", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ tierOrder: ["k12", "free"] }),
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			ok: true,
			tierOrder: ["k12", "free"],
			effectiveTierOrder: ["k12", "free", "pro", "prolite", "plus", "team", "other"],
		});
		expect(settingsState.codex.tierOrder).toEqual(["k12", "free"]);
		expect(saveSettingsCalls).toBe(1);
	});

	it("normalizes custom tier order and appends the full default tail including k12", async () => {
		const res = await app.request("/tier-order", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ tierOrder: ["plus", "pro", "plus", "free"] }),
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			ok: true,
			tierOrder: ["plus", "pro", "free"],
			effectiveTierOrder: ["plus", "pro", "free", "prolite", "team", "k12", "other"],
		});
		expect(settingsState.codex.tierOrder).toEqual(["plus", "pro", "free"]);
		expect(saveSettingsCalls).toBe(1);
	});

	it("rejects invalid tier order values", async () => {
		const res = await app.request("/tier-order", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ tierOrder: ["pro", "enterprise"] }),
		});

		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "VALIDATION_ERROR" });
		expect(settingsState.codex.tierOrder).toBeUndefined();
		expect(saveSettingsCalls).toBe(0);
	});

	it("extracts email from at-marker import text", async () => {
		const res = await app.request("/import", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				importText: "user@example.com----password-----at----access-token-from-line",
			}),
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ added: 1, duplicates: 0, skipped: 0 });
		expect(codexImportedCredentials).toEqual([
			{
				accessToken: "access-token-from-line",
				email: "user@example.com",
				displayName: "user@example.com",
			},
		]);
	});

	it("expands sub2api account exports during import", async () => {
		const res = await app.request("/import", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				importText: JSON.stringify({
					exported_at: "2026-05-18T14:06:47.807Z",
					accounts: [
						{
							name: "Sub2Api Plus Account",
							platform: "openai",
							type: "oauth",
							credentials: {
								access_token: "access-token-from-sub2api",
								chatgpt_account_id: "acc-sub2api",
								chatgpt_user_id: "user-sub2api",
								email: "sub2api@example.com",
								expires_at: "2026-05-28T14:06:40.000Z",
							},
							priority: 3,
						},
					],
				}),
			}),
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ added: 1, duplicates: 0, skipped: 0 });
		expect(codexImportedCredentials).toEqual([
			expect.objectContaining({
				name: "Sub2Api Plus Account",
				priority: 3,
				credentials: expect.objectContaining({
					access_token: "access-token-from-sub2api",
					chatgpt_account_id: "acc-sub2api",
					chatgpt_user_id: "user-sub2api",
					email: "sub2api@example.com",
				}),
			}),
		]);
	});

	it("deletes all unhealthy Codex credentials across pages", async () => {
		const res = await app.request("/credentials/unhealthy", { method: "DELETE" });

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			removed: ["failed-1", "banned-1"],
			reasons: ["too_many_failures", "banned"],
		});
		expect(codexRemoveUnhealthyCalls).toBe(1);
	});
});

describe("codex browser OAuth manual callback", () => {
	it("returns the redirect URI so the UI can tell users what to paste", async () => {
		const res = await app.request("/auth/browser", { method: "POST" });

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			authorizeUrl: "https://auth.openai.com/oauth/authorize?state=s1",
			redirectUri: "http://localhost:1455/auth/callback",
			localCallbackServer: true,
		});
	});

	it("completes a pending flow from a pasted callback URL", async () => {
		const callbackUrl = "http://localhost:1455/auth/callback?code=abc123&state=s1";
		const res = await app.request("/auth/browser/callback", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ callbackUrl }),
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			ok: true,
			accountId: "acc-1",
			email: "user@example.com",
		});
		expect(browserCallbackUrls).toEqual([callbackUrl]);
	});

	it("rejects an empty callback URL before touching the manager", async () => {
		const res = await app.request("/auth/browser/callback", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ callbackUrl: "" }),
		});

		expect(res.status).toBe(400);
		expect(browserCallbackUrls).toEqual([]);
	});

	it("surfaces the manager error as a 400 instead of a 500", async () => {
		browserCallbackError = "No pending browser authorization.";
		const res = await app.request("/auth/browser/callback", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ callbackUrl: "?code=abc" }),
		});

		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({
			error: "No pending browser authorization.",
			code: "invalid_callback",
			restartRequired: false,
		});
	});

	it("returns structured regional failures with a restart requirement", async () => {
		browserCallbackError = new CodexOAuthError(
			"region_unsupported",
			"Configure a usable proxy",
			true,
		);
		const res = await app.request("/auth/browser/callback", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ callbackUrl: "?code=abc" }),
		});
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({
			error: "Configure a usable proxy",
			code: "region_unsupported",
			restartRequired: true,
		});
	});

	it("reports whether a browser flow is pending", async () => {
		const res = await app.request("/auth/browser/state");

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			pending: true,
			redirectUri: "http://localhost:1455/auth/callback",
			localCallbackServer: true,
		});
	});
});
