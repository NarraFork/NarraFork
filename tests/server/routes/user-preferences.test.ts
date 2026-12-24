import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import type {
	PersistedRecentTab,
	RecentTabsMutationResult,
	RecentTabsPageResult,
} from "@shared/recent-tabs";
import { eq, ne } from "drizzle-orm";
import { Hono } from "hono";
import {
	aclGrants,
	narrators,
	projects,
	projectTeams,
	userPreferences,
	userRecentTabs,
	users,
} from "../../../server/db/schema";
import type { SessionPayload } from "../../../server/lib/auth";
import * as pool from "../../../server/lib/db-worker/pool";
import { eventBus } from "../../../server/lib/event-bus";
import {
	specTabLayoutPatchSchema,
	updateUserPreferencesSchema,
} from "../../../server/lib/validators/settings";
import {
	closeRuntimeTestDb,
	getRuntimeTestDb,
} from "../../../server/services/__tests__/agent-runtime-test-database";
import { cleanDb } from "../../setup";

// Reads run on the database Worker, which needs a file-backed WAL database.
const { db, sqlite, ready } = getRuntimeTestDb();
await ready;
const realDbModule = { ...(await import("../../../server/db")) };
const realSettingsModule = { ...(await import("../../../server/lib/settings")) };
const testSettings = {
	...realSettingsModule.settings,
	setupWizardCompleted: undefined as boolean | undefined,
};
const saveTestSettings = mock((next: typeof realSettingsModule.settings) => {
	Object.assign(testSettings, next);
});
mock.module("../../../server/lib/settings", () => ({
	...realSettingsModule,
	settings: testSettings,
	saveSettings: saveTestSettings,
}));
const realNarratorWsModule = { ...(await import("../../../server/websocket/narrator-ws")) };
mock.module("../../../server/db", () => ({ db, sqlite }));
const userBroadcasts: Array<{ userId: string; event: unknown }> = [];
mock.module("../../../server/websocket/narrator-ws", () => ({
	broadcastToUser: (userId: string, event: unknown) => userBroadcasts.push({ userId, event }),
	getNarratorPresenceBatch: () => new Map(),
}));

const { userPreferencesRoutes } = await import("../../../server/routes/user-preferences");
const { buildAppErrorResponse } = await import("../../../server/lib/app-error-response");

const authUser: SessionPayload = {
	sub: "user-1",
	role: "user",
	iat: 1735689600,
	exp: 1736294400,
};

const app = new Hono();
app.use("*", async (c, next) => {
	c.set("user", authUser);
	await next();
});
app.route("/", userPreferencesRoutes);
app.onError((err, c) => buildAppErrorResponse(err, c) ?? c.json({ error: String(err) }, 500));

const NOW = "2026-07-19T00:00:00.000Z";

function tab(id: string, overrides: Partial<PersistedRecentTab> = {}): PersistedRecentTab {
	return {
		type: "narrator",
		id,
		title: `Tab ${id}`,
		lastVisitedAt: 100,
		...overrides,
	};
}

function seedUser(userId = "user-1"): void {
	db.insert(users)
		.values({
			id: userId,
			username: userId,
			passwordHash: "test-password-hash",
			role: "user",
			createdAt: NOW,
		})
		.run();
}

function seedPreferences(
	tabs: PersistedRecentTab[],
	overrides: Partial<typeof userPreferences.$inferInsert> = {},
): void {
	seedUser();
	db.insert(userPreferences)
		.values({
			id: "pref-user-1",
			userId: "user-1",
			recentTabs: JSON.stringify(tabs),
			createdAt: NOW,
			updatedAt: NOW,
			...overrides,
		})
		.run();
}

function seedRecentResources(tabs: PersistedRecentTab[]): void {
	for (const tab of tabs) {
		if (tab.type === "narrator") {
			db.insert(narrators)
				.values({ id: tab.id, ownerUserId: "user-1", createdAt: NOW, updatedAt: NOW })
				.run();
		} else if (tab.type === "project") {
			db.insert(projects)
				.values({
					id: tab.id,
					name: tab.title,
					ownerUserId: "user-1",
					createdAt: NOW,
					updatedAt: NOW,
				})
				.run();
		}
	}
}

async function requestJson(
	path: string,
	init?: RequestInit,
): Promise<{ status: number; body: unknown }> {
	const response = await app.request(path, init);
	return { status: response.status, body: await response.json() };
}

afterEach(() => {
	cleanDb(sqlite);
	userBroadcasts.length = 0;
	authUser.sub = "user-1";
	authUser.role = "user";
	testSettings.setupWizardCompleted = undefined;
	saveTestSettings.mockClear();
});

afterAll(async () => {
	await closeRuntimeTestDb(sqlite);
	mock.module("../../../server/db", () => realDbModule);
	mock.module("../../../server/lib/settings", () => realSettingsModule);
	mock.module("../../../server/websocket/narrator-ws", () => realNarratorWsModule);
	mock.restore();
});

describe("bounded UI preferences projection", () => {
	function budgetCheckedApp() {
		const checked = new Hono();
		checked.use("*", async (c, next) => {
			c.set("user", authUser);
			await next();
		});
		checked.onError(
			(error) =>
				new Response(error.message, {
					status: (error as { statusCode?: number }).statusCode ?? 500,
				}),
		);
		checked.route("/", userPreferencesRoutes);
		return checked;
	}
	const BODY_BUDGET = 64 * 1024;
	const bodyPaths = ["/ui", "/?view=ui", "/spec-tab-layout"];

	it("bounds raw whitespace before parsing UI/alias/Spec JSON and leaves the row unchanged", async () => {
		seedPreferences([], {
			specTabLayout: JSON.stringify({ retained: { order: ["keep.md"], pinned: [] } }),
		});
		const checked = budgetCheckedApp();
		const readStored = () =>
			sqlite.query("SELECT language, spec_tab_layout, updated_at FROM user_preferences").get();
		const before = readStored();
		for (const path of bodyPaths) {
			const input =
				path === "/spec-tab-layout"
					? { narratorId: "retained", order: ["new.md"], pinned: [] }
					: { language: "zh-CN" };
			const smallJson = JSON.stringify(input);
			const oversized = " ".repeat(BODY_BUDGET) + smallJson;
			for (const length of [undefined, "1"]) {
				const headers = new Headers({ "content-type": "application/json" });
				if (length) headers.set("content-length", length);
				const response = await checked.request(path, { method: "PATCH", headers, body: oversized });
				expect(response.status).toBe(413);
				expect(readStored()).toEqual(before);
			}
		}
		// The compatibility full-detail PATCH retains its original, larger body allowance.
		const legacy = await checked.request("/", {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: " ".repeat(BODY_BUDGET) + JSON.stringify({ language: "zh-CN" }),
		});
		expect(legacy.status).toBe(200);
		expect(
			sqlite.query<{ language: string }, []>("SELECT language FROM user_preferences").get()
				?.language,
		).toBe("zh-CN");
	});

	it("checks declared bytes before pulling and stops chunked streams at the raw cap", async () => {
		seedPreferences([], {
			specTabLayout: JSON.stringify({ retained: { order: ["keep.md"], pinned: [] } }),
		});
		const checked = budgetCheckedApp();
		const before = sqlite
			.query("SELECT language, spec_tab_layout, updated_at FROM user_preferences")
			.get();
		for (const path of bodyPaths) {
			let pulls = 0;
			let cancelled = false;
			const stream = new ReadableStream<Uint8Array>(
				{
					pull(controller) {
						pulls++;
						controller.enqueue(new TextEncoder().encode(" ".repeat(16 * 1024)));
					},
					cancel() {
						cancelled = true;
					},
				},
				{ highWaterMark: 0 },
			);
			const response = await checked.request(
				new Request(`http://localhost${path}`, {
					method: "PATCH",
					headers: { "content-type": "application/json" },
					body: stream,
				}),
			);
			expect(response.status).toBe(413);
			expect(pulls).toBe(5);
			expect(cancelled).toBe(true);
			let headerPulls = 0;
			let headerCancelled = false;
			const declaredStream = new ReadableStream<Uint8Array>(
				{
					pull(controller) {
						headerPulls++;
						controller.enqueue(new Uint8Array([123, 125]));
						controller.close();
					},
					cancel() {
						headerCancelled = true;
					},
				},
				{ highWaterMark: 0 },
			);
			const declared = await checked.request(
				new Request(`http://localhost${path}`, {
					method: "PATCH",
					headers: {
						"content-type": "application/json",
						"content-length": String(BODY_BUDGET + 1),
					},
					body: declaredStream,
				}),
			);
			expect(declared.status).toBe(413);
			expect(headerPulls).toBe(0);
			expect(headerCancelled).toBe(true);
			expect(
				sqlite.query("SELECT language, spec_tab_layout, updated_at FROM user_preferences").get(),
			).toEqual(before);
		}
	});

	it("accepts exact raw-byte boundaries and rejects CJK layout overflow before SQL writes", async () => {
		seedPreferences([], {
			specTabLayout: JSON.stringify({ retained: { order: ["keep.md"], pinned: [] } }),
		});
		const checked = budgetCheckedApp();
		const layout = { order: Array.from({ length: 84 }, () => "文".repeat(256)), pinned: [] };
		const json = JSON.stringify({ narratorId: "retained", ...layout });
		const rawBytes = Buffer.byteLength(json);
		expect(rawBytes).toBeLessThan(BODY_BUDGET);
		const exact = json + " ".repeat(BODY_BUDGET - rawBytes);
		expect(Buffer.byteLength(exact)).toBe(BODY_BUDGET);
		expect(
			(await checked.request("/spec-tab-layout", { method: "PATCH", body: exact })).status,
		).toBe(200);
		const get = await checked.request("/spec-tab-layout?narratorId=retained");
		expect(get.status).toBe(200);
		expect(await get.json()).toEqual(layout);
		const before = sqlite.query("SELECT spec_tab_layout, updated_at FROM user_preferences").get();
		const overflow = {
			narratorId: "retained",
			order: Array.from({ length: 100 }, () => "文".repeat(256)),
			pinned: Array.from({ length: 100 }, () => "文".repeat(256)),
		};
		expect(specTabLayoutPatchSchema.safeParse(overflow).success).toBe(true);
		for (const body of [`${exact} `, JSON.stringify(overflow)]) {
			expect((await checked.request("/spec-tab-layout", { method: "PATCH", body })).status).toBe(
				413,
			);
			expect(
				sqlite.query("SELECT spec_tab_layout, updated_at FROM user_preferences").get(),
			).toEqual(before);
		}
		for (const path of ["/ui", "/?view=ui"]) {
			const small = JSON.stringify({ language: "zh-CN" });
			const exactUI = small + " ".repeat(BODY_BUDGET - Buffer.byteLength(small));
			expect((await checked.request(path, { method: "PATCH", body: exactUI })).status).toBe(200);
		}
	});
	it("reads and patches UI without full-row reads, legacy tabs or enrichment", async () => {
		seedPreferences(
			Array.from({ length: 1000 }, (_, i) => tab(`legacy-${i}`)),
			{
				gatewayConfig: JSON.stringify({ huge: "g".repeat(500_000) }),
				commands: JSON.stringify([{ name: "huge", prompt: "p".repeat(500_000) }]),
				specTabLayout: JSON.stringify(
					Object.fromEntries(
						Array.from({ length: 1000 }, (_, i) => [`n-${i}`, { order: ["a.md"], pinned: [] }]),
					),
				),
				notifyDingtalkWebhook: "https://secret.invalid/hidden",
			},
		);
		const tabsModule = await import("../../../server/services/recent-tabs-service");
		const prefsModule = await import("../../../server/services/user-preferences-service");
		const forbidden = () => {
			throw new Error("UI projection touched full preferences/tabs");
		};
		const fullRead = spyOn(db.query.userPreferences, "findFirst").mockImplementation(forbidden);
		const legacy = spyOn(tabsModule, "listLegacyTabs").mockImplementation(forbidden);
		const enrichment = spyOn(prefsModule, "enrichTabs").mockImplementation(forbidden);
		try {
			for (const path of ["/ui", "/?view=ui"]) {
				const result = await requestJson(path);
				expect(result.status).toBe(200);
				expect(result.body).toMatchObject({
					language: "en",
					appearancePreferences: {},
					hiddenPluginOverlays: [],
				});
				for (const key of [
					"recentTabs",
					"commands",
					"gatewayConfig",
					"specTabLayout",
					"graphViewports",
					"notifyDingtalkWebhook",
					"outlineDigestTime",
				]) {
					expect(result.body).not.toHaveProperty(key);
				}
				expect(Buffer.byteLength(JSON.stringify(result.body))).toBeLessThan(8 * 1024);
			}
			for (const path of ["/ui", "/?view=ui"]) {
				const saved = await requestJson(path, {
					method: "PATCH",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						language: "zh-CN",
						fastModeDefault: true,
						narratorLineHeightV2Percent: 112,
					}),
				});
				expect(saved.status).toBe(200);
				expect(saved.body).toMatchObject({
					language: "zh-CN",
					fastModeDefault: true,
					narratorLineHeightV2Percent: 112,
				});
				expect(saved.body).not.toHaveProperty("commands");
			}
			expect(fullRead).not.toHaveBeenCalled();
			expect(legacy).not.toHaveBeenCalled();
			expect(enrichment).not.toHaveBeenCalled();
		} finally {
			fullRead.mockRestore();
			legacy.mockRestore();
			enrichment.mockRestore();
		}
		const row = sqlite
			.query<{ commands: string; gateway_config: string }, []>(
				"SELECT commands, gateway_config FROM user_preferences",
			)
			.get();
		expect(row?.commands.length).toBeGreaterThan(500_000);
		expect(row?.gateway_config.length).toBeGreaterThan(500_000);
	});

	it("rejects heavy fields and over-budget persisted UI data without partial success", async () => {
		seedPreferences([], { navLayout: JSON.stringify({ items: [{ id: "x".repeat(70_000) }] }) });
		const checked = new Hono();
		checked.use("*", async (c, next) => {
			c.set("user", authUser);
			await next();
		});
		checked.onError(
			(error) =>
				new Response(error.message, {
					status: (error as { statusCode?: number }).statusCode ?? 500,
				}),
		);
		checked.route("/", userPreferencesRoutes);
		expect((await checked.request("/ui")).status).toBe(413);
		const rejected = await checked.request("/ui", {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ language: "zh-CN" }),
		});
		expect(rejected.status).toBe(413);
		expect(
			sqlite.query<{ language: string }, []>("SELECT language FROM user_preferences").get()
				?.language,
		).toBe("en");
		for (const field of [
			"commands",
			"gatewayConfig",
			"recentTabs",
			"specTabLayout",
			"notifyDingtalkSecret",
			"outlineDigestTime",
		]) {
			const response = await checked.request("/ui", {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ [field]: [] }),
			});
			expect(response.status).toBe(400);
		}
	});

	it("uses UI defaults on first write and preserves partial appearance merges", async () => {
		seedUser();
		expect((await requestJson("/ui")).body).toMatchObject({
			notifySoundMaxConcurrent: 2,
			enterQueueMode: "turn",
			narratorLineHeightV2Percent: 100,
		});
		for (const patch of [
			{ appearancePreferences: { narrafork_oled: true } },
			{ appearancePreferences: { narrafork_blur_in_ms: 0 } },
		]) {
			expect(
				(
					await requestJson("/ui", {
						method: "PATCH",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(patch),
					})
				).status,
			).toBe(200);
		}
		expect((await requestJson("/ui")).body).toMatchObject({
			appearancePreferences: { narrafork_oled: true, narrafork_blur_in_ms: 0 },
		});
	});

	it("extracts only the current narrator layout and atomically retains historical entries", async () => {
		const layouts = Object.fromEntries(
			Array.from({ length: 1000 }, (_, i) => [`n-${i}`, { order: [`${i}.md`], pinned: [] }]),
		);
		seedPreferences([], { specTabLayout: JSON.stringify(layouts) });
		const fullRead = spyOn(db.query.userPreferences, "findFirst").mockImplementation(() => {
			throw new Error("No layout map reads");
		});
		try {
			const result = await requestJson("/spec-tab-layout?narratorId=n-517");
			expect(result).toEqual({ status: 200, body: { order: ["517.md"], pinned: [] } });
			expect(Buffer.byteLength(JSON.stringify(result.body))).toBeLessThan(100);
			const saved = await requestJson("/spec-tab-layout", {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ narratorId: "n-517", order: ["new.md"], pinned: ["pin.md"] }),
			});
			expect(saved.status).toBe(200);
			expect((await requestJson("/spec-tab-layout?narratorId=n-517")).body).toEqual({
				order: ["new.md"],
				pinned: ["pin.md"],
			});
			expect((await requestJson("/spec-tab-layout?narratorId=n-518")).body).toEqual(
				layouts["n-518"],
			);
			expect((await requestJson("/spec-tab-layout?narratorId=absent")).body).toEqual({
				order: [],
				pinned: [],
			});
		} finally {
			fullRead.mockRestore();
		}
	});
});

describe("account appearance preferences", () => {
	async function patch(appearancePreferences: unknown, rest: Record<string, unknown> = {}) {
		return requestJson("/", {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ appearancePreferences, ...rest }),
		});
	}

	it("returns an object before any row and after an unrelated first save", async () => {
		seedUser();
		expect((await requestJson("/")).body).toMatchObject({ appearancePreferences: {} });
		expect((await patch(undefined, { wordWrapCode: false })).status).toBe(200);
		expect((await requestJson("/")).body).toMatchObject({ appearancePreferences: {} });
	});

	it("preserves false, zero and empty strings on first insert and subsequent reads", async () => {
		seedUser();
		const values = { narrafork_oled: false, narrafork_blur_in_ms: 0, pluginTheme: "" };
		const saved = await patch(values);
		expect(saved.status).toBe(200);
		expect(saved.body).toMatchObject({ appearancePreferences: values });
		expect((await requestJson("/")).body).toMatchObject({ appearancePreferences: values });
		const stored = sqlite
			.query<{ appearance_preferences: string }, []>(
				"SELECT appearance_preferences FROM user_preferences",
			)
			.get();
		expect(stored?.appearance_preferences).toBe(JSON.stringify(values));
	});

	it("merges only changed keys and keeps them across empty and unrelated PATCH requests", async () => {
		seedPreferences([], {
			appearancePreferences: JSON.stringify({ colorScheme: "dark", narrafork_oled: true }),
		});
		expect((await patch({ colorScheme: "light" })).status).toBe(200);
		expect((await patch({})).status).toBe(200);
		expect((await patch(undefined, { wordWrapCode: false })).status).toBe(200);
		expect((await requestJson("/")).body).toMatchObject({
			appearancePreferences: { colorScheme: "light", narrafork_oled: true },
			wordWrapCode: false,
		});
	});

	it("serializes concurrent first writes instead of losing different keys", async () => {
		seedUser();
		const responses = await Promise.all([
			patch({ colorScheme: "dark" }),
			patch({ narrafork_oled: true }),
			patch({ narrafork_blur_in_ms: 0 }),
		]);
		expect(responses.map(({ status }) => status)).toEqual([200, 200, 200]);
		expect((await requestJson("/")).body).toMatchObject({
			appearancePreferences: { colorScheme: "dark", narrafork_oled: true, narrafork_blur_in_ms: 0 },
		});
	});

	it("does not read or overwrite another account's values", async () => {
		seedUser();
		expect((await patch({ colorScheme: "dark" })).status).toBe(200);
		db.insert(users)
			.values({
				id: "other-user",
				username: "other-user",
				passwordHash: "x",
				role: "user",
				createdAt: NOW,
			})
			.run();
		authUser.sub = "other-user";
		expect((await requestJson("/")).body).toMatchObject({ appearancePreferences: {} });
		expect((await patch({ colorScheme: "light" })).status).toBe(200);
		authUser.sub = "user-1";
		expect((await requestJson("/")).body).toMatchObject({
			appearancePreferences: { colorScheme: "dark" },
		});
	});

	it("rejects unknown keys, local runtime gates, existing account columns, rules and bad values", () => {
		for (const value of [
			null,
			[],
			"{}",
			{ unknown: true },
			{ deviceId: "browser" },
			{ narrafork_fullscreen: true },
			{ narrafork_wakelock: true },
			{ narrafork_mock_stream: true },
			{ narrafork_unified_morph: false },
			{ language: "en" },
			{ terminalFontSize: 14 },
			{ colorScheme: "sepia" },
			{ narrafork_oled: "false" },
			{ narrafork_oled: { mode: "sync" } },
			{ narrafork_blur_in_ms: -1 },
			{ narrafork_blur_in_ms: 2001 },
			{ narrafork_blur_in_ms: 1.5 },
			{ narrafork_blur_in_ms: Number.NaN },
			{ narrafork_stream_token_ms: 5001 },
			{ narrafork_stream_token_ms: Number.POSITIVE_INFINITY },
			{ pluginTheme: "x".repeat(257) },
			JSON.parse('{"__proto__":true}'),
		]) {
			expect(updateUserPreferencesSchema.safeParse({ appearancePreferences: value }).success).toBe(
				false,
			);
		}
		for (const value of [
			{},
			{ narrafork_stream_token_ms: 5000 },
			{ pluginTheme: "x".repeat(256) },
		]) {
			expect(updateUserPreferencesSchema.safeParse({ appearancePreferences: value }).success).toBe(
				true,
			);
		}
	});

	it("never exposes malformed or unvalidated persisted JSON", async () => {
		seedPreferences([], { appearancePreferences: '{"deviceId":"secret"}' });
		expect((await requestJson("/")).body).toMatchObject({ appearancePreferences: {} });
		expect((await patch({ colorScheme: "dark" })).status).toBe(200);
		expect((await requestJson("/")).body).toMatchObject({
			appearancePreferences: { colorScheme: "dark" },
		});
	});

	it("emits a data-free account invalidation only after the preference write is visible", async () => {
		seedUser();
		const events: unknown[] = [];
		const handler = (event: { type: "user_preferences:changed"; userId: string }) => {
			events.push({
				event,
				stored: sqlite
					.query("SELECT appearance_preferences FROM user_preferences WHERE user_id = ?")
					.get(event.userId),
			});
		};
		eventBus.on("user_preferences:changed", handler);
		try {
			expect((await patch({ narrafork_oled: true })).status).toBe(200);
			expect(events).toEqual([
				{
					event: { type: "user_preferences:changed", userId: "user-1" },
					stored: { appearance_preferences: '{"narrafork_oled":true}' },
				},
			]);
		} finally {
			eventBus.off("user_preferences:changed", handler);
		}
	});
});

describe("auxiliary content display preference", () => {
	async function patch(body: Record<string, unknown>) {
		return requestJson("/", {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	it("defaults to compact display before and after an unrelated first save", async () => {
		seedUser();
		expect((await requestJson("/")).body).toMatchObject({ compactAuxiliaryContent: true });
		expect((await patch({ wordWrapCode: false })).status).toBe(200);
		expect((await requestJson("/")).body).toMatchObject({ compactAuxiliaryContent: true });
	});

	it("persists an explicit legacy choice on first save and across clients", async () => {
		seedUser();
		const saved = await patch({ compactAuxiliaryContent: false });
		expect(saved.status).toBe(200);
		expect(saved.body).toMatchObject({ compactAuxiliaryContent: false });
		// A separate request reads the account preference, not browser-local state.
		expect((await requestJson("/")).body).toMatchObject({ compactAuxiliaryContent: false });
		expect((await patch({ wordWrapCode: false })).status).toBe(200);
		expect((await requestJson("/")).body).toMatchObject({
			compactAuxiliaryContent: false,
			wordWrapCode: false,
		});
		expect((await patch({ compactAuxiliaryContent: true })).status).toBe(200);
		expect((await requestJson("/")).body).toMatchObject({ compactAuxiliaryContent: true });
	});

	it("updates existing preferences without changing another user's choice", async () => {
		seedPreferences([]);
		expect((await patch({ compactAuxiliaryContent: false })).status).toBe(200);
		db.insert(users)
			.values({
				id: "other-user",
				username: "other-user",
				passwordHash: "test",
				role: "user",
				createdAt: NOW,
			})
			.run();
		authUser.sub = "other-user";
		expect((await requestJson("/")).body).toMatchObject({ compactAuxiliaryContent: true });
		expect((await patch({ compactAuxiliaryContent: true })).status).toBe(200);
		authUser.sub = "user-1";
		expect((await requestJson("/")).body).toMatchObject({ compactAuxiliaryContent: false });
	});

	it("accepts only boolean choices", () => {
		for (const value of [true, false]) {
			expect(
				updateUserPreferencesSchema.safeParse({ compactAuxiliaryContent: value }).success,
			).toBe(true);
		}
		for (const value of ["false", 0, null, {}]) {
			expect(
				updateUserPreferencesSchema.safeParse({ compactAuxiliaryContent: value }).success,
			).toBe(false);
		}
	});
});

describe("local access preference", () => {
	async function patch(body: Record<string, unknown>) {
		return requestJson("/", {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	it("defaults to false with and without a stored preferences row", async () => {
		seedUser();
		expect((await requestJson("/")).body).toMatchObject({ treatAsLocalAccess: false });
		const saved = await patch({ wordWrapCode: false });
		expect(saved.status).toBe(200);
		expect((await requestJson("/")).body).toMatchObject({ treatAsLocalAccess: false });
	});

	it("persists opt-in on first insert and preserves it across unrelated patches", async () => {
		seedUser();
		expect((await patch({ treatAsLocalAccess: true })).status).toBe(200);
		expect((await requestJson("/")).body).toMatchObject({ treatAsLocalAccess: true });
		expect((await patch({ wordWrapCode: false })).status).toBe(200);
		expect((await requestJson("/")).body).toMatchObject({
			treatAsLocalAccess: true,
			wordWrapCode: false,
		});
		expect((await patch({ treatAsLocalAccess: false })).status).toBe(200);
		expect((await requestJson("/")).body).toMatchObject({
			treatAsLocalAccess: false,
			wordWrapCode: false,
		});
	});

	it("updates existing preferences and keeps the override scoped to its user", async () => {
		seedPreferences([]);
		expect((await patch({ treatAsLocalAccess: true })).status).toBe(200);
		expect((await requestJson("/")).body).toMatchObject({ treatAsLocalAccess: true });
		db.insert(users)
			.values({
				id: "other-user",
				username: "other-user",
				passwordHash: "test",
				role: "user",
				createdAt: NOW,
			})
			.run();
		authUser.sub = "other-user";
		expect((await requestJson("/")).body).toMatchObject({ treatAsLocalAccess: false });
	});

	it("accepts only boolean opt-ins, not truthy strings or numbers", () => {
		for (const value of ["true", "false", 1, 0, null]) {
			expect(updateUserPreferencesSchema.safeParse({ treatAsLocalAccess: value }).success).toBe(
				false,
			);
		}
		for (const value of [true, false]) {
			expect(updateUserPreferencesSchema.safeParse({ treatAsLocalAccess: value }).success).toBe(
				true,
			);
		}
	});
});

describe("plugin overlay visibility preference", () => {
	async function setHidden(pluginId: string, hidden: boolean) {
		return requestJson("/plugin-overlays", {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ pluginId, hidden }),
		});
	}

	it("shows every overlay by default, with and without a stored row", async () => {
		seedUser();
		expect((await requestJson("/")).body).toMatchObject({ hiddenPluginOverlays: [] });
	});

	it("hides and re-shows one plugin without touching the others", async () => {
		seedUser();
		const first = await setHidden("com.example.pet", true);
		expect(first).toEqual({ status: 200, body: { hiddenPluginOverlays: ["com.example.pet"] } });
		await setHidden("com.example.clock", true);
		// Re-hiding is idempotent: the id is not stored twice.
		await setHidden("com.example.pet", true);
		expect((await requestJson("/")).body).toMatchObject({
			hiddenPluginOverlays: ["com.example.pet", "com.example.clock"],
		});
		await setHidden("com.example.pet", false);
		expect((await requestJson("/")).body).toMatchObject({
			hiddenPluginOverlays: ["com.example.clock"],
		});
	});

	it("survives unrelated preference writes and stays scoped to its user", async () => {
		seedPreferences([]);
		await setHidden("com.example.pet", true);
		const saved = await requestJson("/", {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ wordWrapCode: false }),
		});
		expect(saved.body).toMatchObject({ hiddenPluginOverlays: ["com.example.pet"] });
		db.insert(users)
			.values({
				id: "other-user",
				username: "other-user",
				passwordHash: "test",
				role: "user",
				createdAt: NOW,
			})
			.run();
		authUser.sub = "other-user";
		expect((await requestJson("/")).body).toMatchObject({ hiddenPluginOverlays: [] });
	});

	it("rejects malformed plugin ids and non-boolean flags", async () => {
		seedUser();
		for (const body of [
			{ pluginId: "Not A Plugin", hidden: true },
			{ pluginId: "com.example.pet", hidden: "true" },
			{ pluginId: "com.example.pet" },
			{ pluginId: "com.example.pet", hidden: true, extra: 1 },
		]) {
			// This bare test app has no global error handler, so only the status is asserted.
			const response = await app.request("/plugin-overlays", {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			expect(response.status).not.toBe(200);
		}
		expect((await requestJson("/")).body).toMatchObject({ hiddenPluginOverlays: [] });
	});

	it("reads a corrupted column back as hiding nothing", async () => {
		seedPreferences([], { hiddenPluginOverlays: "not json" });
		expect((await requestJson("/")).body).toMatchObject({ hiddenPluginOverlays: [] });
	});
});

describe("instance setup wizard completion", () => {
	async function patch(body: Record<string, unknown>) {
		return requestJson("/", {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	it("migrates legacy completion for a newly promoted admin without preferences and survives deletion", async () => {
		seedPreferences([], { setupWizardCompleted: true });
		db.insert(users)
			.values({
				id: "new-admin",
				username: "new-admin",
				passwordHash: "test",
				role: "admin",
				createdAt: NOW,
			})
			.run();
		authUser.sub = "new-admin";
		authUser.role = "admin";
		expect(await requestJson("/")).toMatchObject({
			status: 200,
			body: { setupWizardCompleted: true },
		});
		expect(saveTestSettings).toHaveBeenCalledWith(
			expect.objectContaining({ setupWizardCompleted: true }),
		);
		sqlite.run("DELETE FROM user_preferences WHERE user_id = 'user-1'");
		sqlite.run("DELETE FROM users WHERE id = 'user-1'");
		expect(await patch({ language: "zh-CN" })).toMatchObject({
			status: 200,
			body: { setupWizardCompleted: true },
		});
		expect(await patch({ setupWizardCompleted: false })).toMatchObject({
			status: 200,
			body: { setupWizardCompleted: true },
		});
		expect(await requestJson("/")).toMatchObject({ body: { setupWizardCompleted: true } });
	});

	it("returns explicit false on a fresh instance with no preferences", async () => {
		seedUser();
		authUser.role = "admin";
		expect(await requestJson("/")).toMatchObject({
			status: 200,
			body: { setupWizardCompleted: false },
		});
		expect(await patch({ language: "zh-CN" })).toMatchObject({
			status: 200,
			body: { setupWizardCompleted: false },
		});
	});

	it("allows admin completion and ignores attempts to reset it", async () => {
		seedUser();
		authUser.role = "admin";
		expect(await patch({ setupWizardCompleted: true })).toMatchObject({
			status: 200,
			body: { setupWizardCompleted: true },
		});
		expect(testSettings.setupWizardCompleted).toBe(true);
		expect(await patch({ setupWizardCompleted: false })).toMatchObject({
			status: 200,
			body: { setupWizardCompleted: true },
		});
	});

	it("does not let ordinary preference writes complete setup, even after legacy migration is retried", async () => {
		seedUser();
		expect(await patch({ setupWizardCompleted: true })).toMatchObject({
			status: 200,
			body: { setupWizardCompleted: false },
		});
		expect(db.select().from(userPreferences).get()?.setupWizardCompleted).toBe(false);
		testSettings.setupWizardCompleted = undefined;
		authUser.role = "admin";
		expect(await requestJson("/")).toMatchObject({ body: { setupWizardCompleted: false } });
	});

	it("migrates legacy completion before PATCH false overwrites its only evidence", async () => {
		seedPreferences([], { setupWizardCompleted: true });
		authUser.role = "admin";
		expect(await patch({ setupWizardCompleted: false })).toMatchObject({
			status: 200,
			body: { setupWizardCompleted: true },
		});
		expect(testSettings.setupWizardCompleted).toBe(true);
	});
});

const storedSecrets = {
	notifyDingtalkWebhook: "https://example.com/dingtalk/123456",
	notifyDingtalkSecret: "dingtalk-secret-abcdef",
	notifyFeishuWebhook: "https://example.com/feishu/654321",
	notifyFeishuSecret: "feishu-secret-fedcba",
};

const storedGatewayConfig = {
	enabled: true,
	platforms: [
		{
			platform: "telegram" as const,
			enabled: true,
			token: "telegram-token-1111",
			botToken: "slack-bot-token-2222",
			appToken: "slack-app-token-3333",
			appSecret: "feishu-app-secret-4444",
			secret: "webhook-secret-5555",
			clientSecret: "qq-client-secret-6666",
			stt: {
				apiKey: "stt-api-key-7777",
				baseUrl: "https://stt.example.com",
				model: "whisper-test",
			},
			allowedUsers: ["user-1"],
		},
	],
};

function expectMaskedSecrets(preferences: Record<string, unknown>): void {
	expect(preferences.notifyDingtalkWebhook).toBe("********3456");
	expect(preferences.notifyDingtalkSecret).toBe("********cdef");
	expect(preferences.notifyFeishuWebhook).toBe("********4321");
	expect(preferences.notifyFeishuSecret).toBe("********dcba");

	const gatewayConfig = preferences.gatewayConfig as {
		platforms: Array<Record<string, unknown>>;
	};
	expect(gatewayConfig.platforms[0]).toMatchObject({
		platform: "telegram",
		enabled: true,
		token: "********1111",
		botToken: "********2222",
		appToken: "********3333",
		appSecret: "********4444",
		secret: "********5555",
		clientSecret: "********6666",
		stt: {
			apiKey: "********7777",
			baseUrl: "https://stt.example.com",
			model: "whisper-test",
		},
		allowedUsers: ["user-1"],
	});
}

describe("user preferences secret serialization", () => {
	// Gateway settings are saved by administrators; afterEach restores the role.
	beforeEach(() => {
		authUser.role = "admin";
	});

	it("saves gateway settings for administrators only", async () => {
		seedPreferences([], { gatewayConfig: JSON.stringify(storedGatewayConfig) });
		authUser.role = "user";
		const patch = (body: unknown) =>
			requestJson("/", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
		expect((await patch({ gatewayConfig: { enabled: true } })).status).toBe(403);
		expect((await patch({ language: "en" })).status).toBe(200);
		const stored = db.select().from(userPreferences).get();
		expect(JSON.parse(stored?.gatewayConfig ?? "{}")).toEqual(storedGatewayConfig);
	});

	it("safely serializes GET fields and masks nested gateway secrets", async () => {
		seedPreferences([], {
			...storedSecrets,
			commands: JSON.stringify([{ name: "hello", prompt: "Hello" }]),
			gatewayConfig: JSON.stringify(storedGatewayConfig),
			navLayout: JSON.stringify({ items: [{ id: "projects" }] }),
		});

		const { status, body } = await requestJson("/");
		expect(status).toBe(200);
		const preferences = body as Record<string, unknown>;
		expect(preferences.commands).toEqual([{ name: "hello", prompt: "Hello" }]);
		expect(preferences.navLayout).toEqual({ items: [{ id: "projects" }] });
		expectMaskedSecrets(preferences);

		const stored = db.select().from(userPreferences).get();
		expect(stored).toMatchObject(storedSecrets);
		expect(JSON.parse(stored?.gatewayConfig ?? "{}")).toEqual(storedGatewayConfig);
	});

	it("returns a masked PATCH response while keeping plaintext values in the database", async () => {
		seedPreferences([]);
		const { status, body } = await requestJson("/", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				...storedSecrets,
				commands: [{ name: "hello", prompt: "Hello" }],
				gatewayConfig: storedGatewayConfig,
				navLayout: { items: [{ id: "projects" }] },
			}),
		});

		expect(status).toBe(200);
		const preferences = body as Record<string, unknown>;
		expect(preferences.commands).toEqual([{ name: "hello", prompt: "Hello" }]);
		expect(preferences.navLayout).toEqual({ items: [{ id: "projects" }] });
		expectMaskedSecrets(preferences);

		const stored = db.select().from(userPreferences).get();
		expect(stored).toMatchObject(storedSecrets);
		expect(JSON.parse(stored?.gatewayConfig ?? "{}")).toEqual(storedGatewayConfig);
	});

	it("preserves existing plaintext secrets when masked values round-trip through PATCH", async () => {
		seedPreferences([], {
			...storedSecrets,
			gatewayConfig: JSON.stringify(storedGatewayConfig),
		});
		const getResult = await requestJson("/");
		const masked = getResult.body as Record<string, unknown>;

		const { status, body } = await requestJson("/", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				notifyDingtalkWebhook: masked.notifyDingtalkWebhook,
				notifyDingtalkSecret: masked.notifyDingtalkSecret,
				notifyFeishuWebhook: masked.notifyFeishuWebhook,
				notifyFeishuSecret: masked.notifyFeishuSecret,
				gatewayConfig: masked.gatewayConfig,
			}),
		});

		expect(status).toBe(200);
		expectMaskedSecrets(body as Record<string, unknown>);
		const stored = db.select().from(userPreferences).get();
		expect(stored).toMatchObject(storedSecrets);
		expect(JSON.parse(stored?.gatewayConfig ?? "{}")).toEqual(storedGatewayConfig);
	});

	it("checks a new notification webhook and leaves the stored one alone", async () => {
		authUser.role = "user";
		const stored = "https://10.0.0.8/hook/123456";
		seedPreferences([], { notifyFeishuWebhook: stored });
		const patch = (body: Record<string, unknown>) =>
			requestJson("/", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
		const row = () => db.select().from(userPreferences).get();

		for (const [webhook, messageCode] of [
			["http://example.com/hook", "NOTIFICATION_WEBHOOK_HTTPS_REQUIRED"],
			["https://localhost/hook", "NOTIFICATION_WEBHOOK_LOCAL_ADDRESS"],
		]) {
			expect(await patch({ notifyDingtalkWebhook: webhook })).toMatchObject({
				status: 400,
				body: { messageCode },
			});
		}
		expect(row()?.notifyDingtalkWebhook).toBe("");

		// The masked and the plain stored value both come back unchanged.
		for (const webhook of ["********3456", stored]) {
			expect((await patch({ notifyFeishuWebhook: webhook })).status).toBe(200);
			expect(row()?.notifyFeishuWebhook).toBe(stored);
		}
		expect((await patch({ notifyFeishuWebhook: "" })).status).toBe(200);
		expect(row()?.notifyFeishuWebhook).toBe("");

		authUser.role = "admin";
		expect((await patch({ notifyDingtalkWebhook: "https://localhost/hook" })).status).toBe(200);
		expect(row()?.notifyDingtalkWebhook).toBe("https://localhost/hook");
	});

	it("uses the latest stored secrets when a masked PATCH races with secret rotation", async () => {
		seedPreferences([], {
			...storedSecrets,
			gatewayConfig: JSON.stringify(storedGatewayConfig),
		});
		const getResult = await requestJson("/");
		const masked = getResult.body as Record<string, unknown>;
		let releaseStaleRead!: () => void;
		const staleReadReleased = new Promise<void>((resolve) => {
			releaseStaleRead = resolve;
		});
		let markStaleReadStarted!: () => void;
		const staleReadStarted = new Promise<void>((resolve) => {
			markStaleReadStarted = resolve;
		});
		// Hold the masked PATCH's preferences read (taken on the Worker) after it returned,
		// so the rotation PATCH is queued behind it on the preferences lock.
		let interceptNextRead = true;
		const runReadTask = pool.runReadTask;
		const hold = spyOn(pool, "runReadTask").mockImplementation((async (path, params, options) => {
			const result = await runReadTask(path, params, options);
			if (interceptNextRead && "sql" in params && params.sql.includes('"user_preferences"')) {
				interceptNextRead = false;
				markStaleReadStarted();
				await staleReadReleased;
			}
			return result;
		}) as typeof pool.runReadTask);

		try {
			const maskedPatch = requestJson("/", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ gatewayConfig: masked.gatewayConfig, language: "zh-CN" }),
			});
			await staleReadStarted;

			const rotatedGatewayConfig = structuredClone(storedGatewayConfig);
			rotatedGatewayConfig.platforms[0].clientSecret = "rotated-client-secret-8888";
			rotatedGatewayConfig.platforms[0].stt.apiKey = "rotated-stt-api-key-9999";
			const rotationPatch = requestJson("/", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ gatewayConfig: rotatedGatewayConfig }),
			});

			await new Promise((resolve) => setTimeout(resolve, 10));
			releaseStaleRead();
			const [maskedResult, rotationResult] = await Promise.all([maskedPatch, rotationPatch]);
			expect(maskedResult.status).toBe(200);
			expect(rotationResult.status).toBe(200);

			const stored = db.select().from(userPreferences).get();
			const gatewayConfig = JSON.parse(stored?.gatewayConfig ?? "{}") as typeof storedGatewayConfig;
			expect(gatewayConfig.platforms[0].clientSecret).toBe("rotated-client-secret-8888");
			expect(gatewayConfig.platforms[0].stt.apiKey).toBe("rotated-stt-api-key-9999");
		} finally {
			releaseStaleRead();
			hold.mockRestore();
		}
	});

	it("falls back safely for corrupted JSON in both GET and PATCH responses", async () => {
		seedPreferences([], {
			commands: "{broken",
			gatewayConfig: "{broken",
			navLayout: "{broken",
		});

		const getResult = await requestJson("/");
		expect(getResult.status).toBe(200);
		expect(getResult.body).toMatchObject({ commands: [], gatewayConfig: {}, navLayout: {} });

		const patchResult = await requestJson("/", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ language: "zh-CN" }),
		});
		expect(patchResult.status).toBe(200);
		expect(patchResult.body).toMatchObject({
			language: "zh-CN",
			commands: [],
			gatewayConfig: {},
			navLayout: {},
		});
	});
});

/**
 * The upsert in PATCH / is one hand-written statement with a column list, a placeholder
 * count, an ON CONFLICT SET clause and TWO positional value arrays. A new column that
 * misses any of those four places fails silently: the request still returns 200 and the value
 * simply never changes, or worse lands in the neighbouring column.
 */
describe("recent tabs group mode preference", () => {
	it("persists the mode and returns it from GET", async () => {
		seedPreferences([]);

		const patchResult = await requestJson("/", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ recentTabsGroupMode: "directory" }),
		});
		expect(patchResult.status).toBe(200);
		expect(patchResult.body).toMatchObject({ recentTabsGroupMode: "directory" });

		const getResult = await requestJson("/");
		expect(getResult.body).toMatchObject({ recentTabsGroupMode: "directory" });
	});

	it("defaults to flat so existing users keep the sortable list", async () => {
		seedPreferences([]);
		const { body } = await requestJson("/");
		expect(body).toMatchObject({ recentTabsGroupMode: "flat" });
	});

	/*
	 * `narrator_toolbar_layout` is the newest column threaded through that same
	 * hand-written upsert, so it is exposed to the four-place trap described above:
	 * column list, placeholder count, ON CONFLICT SET clause, and BOTH positional
	 * value arrays. Every failure mode is silent — a 200 with the value unchanged,
	 * or the value landing in the neighbouring column (`nav_layout`, which would
	 * scramble the sidebar instead).
	 */
	it("persists the narrator toolbar layout and returns it from GET", async () => {
		seedPreferences([]);
		const layout = { items: [{ id: "git" }, { id: "__divider__" }, { id: "details" }] };

		const patchResult = await requestJson("/", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ narratorToolbarLayout: layout }),
		});
		expect(patchResult.status).toBe(200);
		expect(patchResult.body).toMatchObject({ narratorToolbarLayout: layout });

		const getResult = await requestJson("/");
		expect(getResult.body).toMatchObject({ narratorToolbarLayout: layout });
	});

	it("keeps the toolbar layout and the nav layout in separate columns", async () => {
		// A placeholder off by one would write one into the other; both are JSON
		// objects, so nothing would throw and the symptom would be a scrambled
		// sidebar after customizing the toolbar.
		seedPreferences([]);
		const navLayout = { items: [{ id: "projects" }] };
		const toolbarLayout = { items: [{ id: "search" }] };

		const { status, body } = await requestJson("/", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ navLayout, narratorToolbarLayout: toolbarLayout }),
		});
		expect(status).toBe(200);
		expect(body).toMatchObject({ navLayout, narratorToolbarLayout: toolbarLayout });
	});

	it("leaves the stored toolbar layout alone when a PATCH omits it", async () => {
		seedPreferences([], {
			narratorToolbarLayout: JSON.stringify({ items: [{ id: "browser" }] }),
		});

		const { status, body } = await requestJson("/", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ terminalFontSize: 18 }),
		});
		expect(status).toBe(200);
		expect(body).toMatchObject({
			terminalFontSize: 18,
			narratorToolbarLayout: { items: [{ id: "browser" }] },
		});
	});

	it("falls back to an empty object for a corrupted toolbar layout", async () => {
		seedPreferences([], { narratorToolbarLayout: "{broken" });
		const { status, body } = await requestJson("/");
		expect(status).toBe(200);
		expect(body).toMatchObject({ narratorToolbarLayout: {} });
	});

	it("leaves the stored mode alone when a PATCH omits it", async () => {
		// This is what COALESCE(?, recent_tabs_group_mode) buys; a misplaced positional
		// argument would show up here as the mode resetting on an unrelated settings change.
		seedPreferences([], { recentTabsGroupMode: "directory" });

		const patchResult = await requestJson("/", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ terminalFontSize: 18 }),
		});
		expect(patchResult.status).toBe(200);
		expect(patchResult.body).toMatchObject({
			terminalFontSize: 18,
			recentTabsGroupMode: "directory",
		});
	});

	it("rejects an unknown mode instead of storing it", async () => {
		seedPreferences([], { recentTabsGroupMode: "flat" });
		// Asserted through a raw request: this test app mounts the routes without the
		// global AppError handler, so the rejection body is not JSON.
		const response = await app.request("/", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ recentTabsGroupMode: "by-project" }),
		});
		expect(response.status).not.toBe(200);

		const { body } = await requestJson("/");
		expect(body).toMatchObject({ recentTabsGroupMode: "flat" });
	});

	it("creates a row with the requested mode when none exists yet", async () => {
		// The INSERT branch has its own value array, separate from the UPDATE one.
		seedUser();
		const patchResult = await requestJson("/", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ recentTabsGroupMode: "directory" }),
		});
		expect(patchResult.status).toBe(200);
		expect(patchResult.body).toMatchObject({ recentTabsGroupMode: "directory" });
	});
});

describe("composer paste-to-attachment threshold", () => {
	const patch = (body: Record<string, unknown>) =>
		requestJson("/ui", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});

	it("defaults to the shared 5000 characters before any write", async () => {
		seedUser();
		expect((await requestJson("/ui")).body).toMatchObject({
			composerPasteAttachmentChars: 5_000,
		});
	});

	it("stores a new threshold and reads it back on both UI paths", async () => {
		seedPreferences([]);
		expect((await patch({ composerPasteAttachmentChars: 12_000 })).status).toBe(200);
		expect((await requestJson("/ui")).body).toMatchObject({
			composerPasteAttachmentChars: 12_000,
		});
		expect((await requestJson("/?view=ui")).body).toMatchObject({
			composerPasteAttachmentChars: 12_000,
		});
	});

	it("accepts 0 as the documented opt-out", async () => {
		seedPreferences([]);
		expect((await patch({ composerPasteAttachmentChars: 0 })).status).toBe(200);
		expect((await requestJson("/ui")).body).toMatchObject({
			composerPasteAttachmentChars: 0,
		});
	});

	it("leaves the stored threshold alone when a PATCH omits it", async () => {
		// Same COALESCE guard as the queue mode: a misplaced positional argument would
		// show up here as the threshold resetting on an unrelated settings change.
		seedPreferences([], { composerPasteAttachmentChars: 8_000 });
		expect((await patch({ terminalFontSize: 18 })).status).toBe(200);
		expect((await requestJson("/ui")).body).toMatchObject({
			composerPasteAttachmentChars: 8_000,
		});
	});

	it("rejects values outside the range instead of storing them", async () => {
		seedPreferences([], { composerPasteAttachmentChars: 5_000 });
		for (const value of [-1, 200_001, 5_000.5]) {
			// Raw request: this app mounts the routes without the global AppError handler.
			const response = await app.request("/ui", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ composerPasteAttachmentChars: value }),
			});
			expect(response.status).not.toBe(200);
		}
		expect((await requestJson("/ui")).body).toMatchObject({
			composerPasteAttachmentChars: 5_000,
		});
	});
});

/**
 * The four typography columns are the worst case for the upsert described above: they are
 * ADJACENT and share one type (integer percent). A positional argument off by one does not
 * throw and does not fail validation — it silently writes the line-height value into the
 * paragraph column, so the user's "line height" slider moves their paragraph spacing.
 *
 * They also caught the other half of the same hazard: adding them to the column list without
 * updating the hand-written placeholder count produced `39 values for 43 columns`, failing
 * EVERY first preference write. The placeholder count is now derived from `INSERT_COLUMNS`,
 * and the distinct-values test below is what makes a future off-by-one visible.
 */
describe("narrator typography preferences", () => {
	it("gives each of the four columns its own distinct value", async () => {
		// Four different numbers: any pair of swapped positional arguments changes which
		// field reports which number, and no two are interchangeable.
		seedPreferences([]);

		const typography = {
			narratorFontScalePercent: 111,
			narratorLetterSpacingPercent: 7,
			narratorParagraphScalePercent: 133,
			narratorLineHeightV2Percent: 144,
		};
		const patchResult = await requestJson("/", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(typography),
		});
		expect(patchResult.status).toBe(200);
		// The old-scale column carries the mirror (144 × 1.2), not a neighbour's value.
		expect(patchResult.body).toMatchObject({ ...typography, narratorLineHeightScalePercent: 173 });

		const getResult = await requestJson("/");
		expect(getResult.body).toMatchObject({ ...typography, narratorLineHeightScalePercent: 173 });
	});

	it("creates a row carrying all four values when none exists yet", async () => {
		// The INSERT branch — the one that used to fail outright on the placeholder count.
		seedUser();
		const typography = {
			narratorFontScalePercent: 90,
			narratorLetterSpacingPercent: -3,
			narratorParagraphScalePercent: 120,
			narratorLineHeightV2Percent: 80,
		};
		const patchResult = await requestJson("/", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(typography),
		});
		expect(patchResult.status).toBe(200);
		expect(patchResult.body).toMatchObject(typography);
	});

	it("leaves the stored typography alone when a PATCH omits it", async () => {
		seedPreferences([], {
			narratorFontScalePercent: 125,
			narratorLetterSpacingPercent: 5,
			narratorParagraphScalePercent: 115,
			narratorLineHeightScalePercent: 162,
			narratorLineHeightV2Percent: 135,
		});

		const patchResult = await requestJson("/", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ terminalFontSize: 18 }),
		});
		expect(patchResult.status).toBe(200);
		expect(patchResult.body).toMatchObject({
			terminalFontSize: 18,
			narratorFontScalePercent: 125,
			narratorLetterSpacingPercent: 5,
			narratorParagraphScalePercent: 115,
			narratorLineHeightScalePercent: 162,
			narratorLineHeightV2Percent: 135,
		});
	});

	it("rejects an out-of-range value instead of storing it", async () => {
		seedPreferences([], { narratorFontScalePercent: 100 });
		const response = await app.request("/", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ narratorFontScalePercent: 10_000 }),
		});
		expect(response.status).not.toBe(200);

		const { body } = await requestJson("/");
		expect(body).toMatchObject({ narratorFontScalePercent: 100 });
	});
});

/**
 * The line-height rescale (the old 120% is the new 100%, LINE_HEIGHT_BASELINE_PERCENT).
 *
 * The old column is never rewritten by the rescale: the new value is derived from it on
 * read until the reader saves on the new scale. So the rescale cannot run twice, a
 * downgrade still finds its own column, and a client built before the rescale (still
 * sending `narratorLineHeightScalePercent`) has its value converted on write.
 */
describe("narrator line height across the rescale", () => {
	const v2Of = async () =>
		((await requestJson("/")).body as { narratorLineHeightV2Percent: number })
			.narratorLineHeightV2Percent;

	it("reads the new default for a reader with no preferences row", async () => {
		seedUser();
		expect(await requestJson("/")).toMatchObject({
			status: 200,
			body: { narratorLineHeightV2Percent: 100, narratorLineHeightScalePercent: 100 },
		});
	});

	it("gives a row saved before the rescale at the old default the NEW (taller) default", async () => {
		// Every pre-rescale row carries 100 in the old column whether or not the reader ever
		// touched the slider (the INSERT writes the default); 100 is also what reset wrote.
		seedPreferences([], { narratorLineHeightScalePercent: 100 });
		expect(await v2Of()).toBe(100);
	});

	it("keeps the effective line height of every custom value saved on the old scale", async () => {
		for (const [legacy, expected] of [
			[120, 100], // the decision's own example: old 120% is the new 100%
			[150, 125],
			[110, 92],
			[75, 63], // the old floor still has a place on the new scale
			[220, 183], // and so does the old ceiling
		] as const) {
			cleanDb(sqlite);
			seedPreferences([], { narratorLineHeightScalePercent: legacy });
			expect(await v2Of()).toBe(expected);
		}
	});

	it("never rescales twice: reads and unrelated writes leave both columns as they were", async () => {
		seedPreferences([], { narratorLineHeightScalePercent: 150 });
		for (let i = 0; i < 3; i++) expect(await v2Of()).toBe(125);
		await requestJson("/", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ terminalFontSize: 16 }),
		});
		expect(await v2Of()).toBe(125);
		const row = db.select().from(userPreferences).all()[0];
		expect(row?.narratorLineHeightScalePercent).toBe(150);
		expect(row?.narratorLineHeightV2Percent).toBeNull();
	});

	it("stores a new-scale value as given, mirrored onto the old column for a downgrade", async () => {
		seedPreferences([], { narratorLineHeightScalePercent: 150 });
		const { body } = await requestJson("/", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ narratorLineHeightV2Percent: 92 }),
		});
		expect(body).toMatchObject({
			narratorLineHeightV2Percent: 92,
			narratorLineHeightScalePercent: 110,
		});
		// Once saved on the new scale, the old column no longer decides anything.
		expect(await v2Of()).toBe(92);
	});

	it("converts an old-scale value from a client built before the rescale", async () => {
		seedPreferences([], { narratorLineHeightV2Percent: 100 });
		const { body } = await requestJson("/", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ narratorLineHeightScalePercent: 130 }),
		});
		expect(body).toMatchObject({
			narratorLineHeightScalePercent: 130,
			narratorLineHeightV2Percent: 108,
		});
	});

	it("takes a change made by an older build after a downgrade (the old column is newer)", async () => {
		// The pair this build wrote: 92 on the new scale, its mirror 110 on the old one.
		seedPreferences([], { narratorLineHeightScalePercent: 110, narratorLineHeightV2Percent: 92 });
		expect(await v2Of()).toBe(92);
		// A build from before the rescale (a downgrade) changes the line height: it writes only
		// the old column. Back on this build, that newer choice is what the reader sees.
		db.update(userPreferences).set({ narratorLineHeightScalePercent: 130 }).run();
		expect(await v2Of()).toBe(108);
		// A reset there (old 100) reads as the new default.
		db.update(userPreferences).set({ narratorLineHeightScalePercent: 100 }).run();
		expect(await v2Of()).toBe(100);
		// Reading wrote nothing: the stale new-scale value is still stored.
		expect(db.select().from(userPreferences).all()[0]?.narratorLineHeightV2Percent).toBe(92);
	});

	it("keeps every pair this build writes, at the edges of both ranges too", async () => {
		const {
			legacyLineHeightPercentFrom,
			lineHeightPercentFromLegacy,
			lineHeightPercentFromStored: readLineHeightV2,
		} = await import("@shared/pretext-layout/typography");
		for (let v2 = 60; v2 <= 185; v2++) {
			expect(readLineHeightV2(v2, legacyLineHeightPercentFrom(v2))).toBe(v2);
		}
		for (let legacy = 75; legacy <= 220; legacy++) {
			const v2 = lineHeightPercentFromLegacy(legacy);
			expect(readLineHeightV2(v2, legacy)).toBe(v2);
		}
	});

	it("validates each field on its own scale", async () => {
		seedPreferences([]);
		for (const payload of [
			{ narratorLineHeightV2Percent: 59 },
			{ narratorLineHeightV2Percent: 186 },
			{ narratorLineHeightScalePercent: 74 },
			{ narratorLineHeightScalePercent: 221 },
		]) {
			const response = await app.request("/", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
			});
			expect(response.status).not.toBe(200);
		}
		// 60 / 185 and 75 / 220 are the inclusive bounds.
		for (const payload of [
			{ narratorLineHeightV2Percent: 60 },
			{ narratorLineHeightV2Percent: 185 },
			{ narratorLineHeightScalePercent: 75 },
			{ narratorLineHeightScalePercent: 220 },
		]) {
			const response = await app.request("/", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
			});
			expect(response.status).toBe(200);
		}
	});
});

describe("recent-tabs current read authorization", () => {
	function page(body: unknown) {
		return body as RecentTabsPageResult;
	}

	it("checks the account, read grants and delegated ACL root for each page and intact folder", async () => {
		seedPreferences([]);
		seedUser("owner");
		seedUser("other");
		const tabs = [
			tab("empty", { type: "folder", pinned: true }),
			tab("only-denied", { folderId: "empty" }),
			tab("folder", { type: "folder" }),
			tab("root", { folderId: "folder", pinned: true, title: "Revoked root title" }),
			tab("child", { type: "subagent", folderId: "folder", title: "Revoked child title" }),
			tab("own", { folderId: "folder" }),
			tab("role-read"),
			tab("outside", { title: "Never authorized title" }),
			tab("shared-project", { type: "project", title: "Revoked project title" }),
			tab("my-project", { type: "project" }),
		];
		seedRecentResources(tabs);
		db.update(narrators).set({ ownerUserId: "owner" }).where(ne(narrators.id, "own")).run();
		db.update(projects)
			.set({ ownerUserId: "owner" })
			.where(eq(projects.id, "shared-project"))
			.run();
		db.insert(narrators)
			.values({
				id: "child",
				type: "subagent",
				ownerUserId: "user-1",
				visibility: "public",
				aclRootNarratorId: "root",
				createdAt: NOW,
				updatedAt: NOW,
			})
			.run();
		db.insert(aclGrants)
			.values([
				{
					id: "root-grant",
					scopeType: "narrator",
					scopeId: "root",
					principalType: "user",
					principalId: "user-1",
					capability: "read",
					createdAt: NOW,
				},
				{
					id: "role-grant",
					scopeType: "narrator",
					scopeId: "role-read",
					principalType: "role",
					principalId: "user",
					capability: "read",
					createdAt: NOW,
				},
				{
					id: "project-grant",
					scopeType: "project",
					scopeId: "shared-project",
					principalType: "user",
					principalId: "user-1",
					capability: "read",
					createdAt: NOW,
				},
			])
			.run();
		const { restoreRecentTabs } = await import("../../../server/services/recent-tabs-service");
		await restoreRecentTabs("user-1", { tabs });
		await restoreRecentTabs("other", {
			tabs: [tab("root", { title: "Other account's bookmark" }), tab("role-read")],
		});
		const first = page((await requestJson("/recent-tabs?section=work&limit=1")).body);
		expect(first.items).toEqual([]);
		expect(first.hasMore).toBe(true);
		expect(first.nextCursor).toBeString();
		const folderPath = `/recent-tabs?section=work&limit=1&cursor=${encodeURIComponent(first.nextCursor ?? "")}`;
		expect(page((await requestJson(folderPath)).body).items.map((item) => item.id)).toEqual([
			"folder",
			"root",
			"child",
			"own",
		]);
		expect(
			page((await requestJson("/recent-tabs?section=work")).body).items.map((item) => item.id),
		).toEqual(["folder", "root", "child", "own", "role-read", "shared-project", "my-project"]);
		expect(page((await requestJson("/recent-tabs?section=projects")).body).items).toEqual([]);

		authUser.sub = "other";
		expect(
			page((await requestJson("/recent-tabs?section=work")).body).items.map((item) => item.id),
		).toEqual(["role-read"]);
		authUser.sub = "user-1";
		db.delete(aclGrants).where(ne(aclGrants.id, "role-grant")).run();
		const filtered = page((await requestJson("/recent-tabs?section=work")).body);
		expect(filtered.items.map((item) => item.id)).toEqual([
			"folder",
			"own",
			"role-read",
			"my-project",
		]);
		expect(page((await requestJson(folderPath)).body).items.map((item) => item.id)).toEqual([
			"folder",
			"own",
		]);
		expect(page((await requestJson("/recent-tabs?section=projects")).body).items).toEqual([]);
		expect(JSON.stringify(filtered.items)).not.toContain("Revoked");
		expect(filtered.revision).toBe(first.revision);
		expect(
			db.select().from(userRecentTabs).where(eq(userRecentTabs.userId, "user-1")).all(),
		).toHaveLength(tabs.length);
	});

	it("does not return revoked metadata through legacy preferences, runtime patches, or HTTP and WS upserts", async () => {
		const revoked = tab("revoked", { title: "Old secret", status: "waiting" });
		const visible = tab("visible");
		seedPreferences([revoked, visible]);
		seedRecentResources([revoked, visible]);
		seedUser("owner");
		const runtime = () =>
			requestJson("/recent-tabs/runtime", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ keys: ["narrator:revoked", "narrator:visible"] }),
			});
		const keys = (body: unknown) =>
			(body as { patches: { key: string }[] }).patches.map((item) => item.key);
		expect(keys((await runtime()).body)).toEqual(["narrator:revoked", "narrator:visible"]);
		db.update(narrators).set({ ownerUserId: "owner" }).where(eq(narrators.id, "revoked")).run();
		const preferences = await requestJson("/");
		expect(
			(preferences.body as { recentTabs: PersistedRecentTab[] }).recentTabs.map((item) => item.id),
		).toEqual(["visible"]);
		expect(JSON.stringify(preferences.body)).not.toContain("Old secret");
		expect(keys((await runtime()).body)).toEqual(["narrator:visible"]);
		const update = await requestJson("/recent-tabs", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ...revoked, title: "Late secret update" }),
		});
		expect(update.status).toBe(200);
		const delta = { baseRevision: 0, revision: 1, operations: [] };
		expect(update.body).toMatchObject({ changed: true, ...delta });
		expect(userBroadcasts).toEqual([
			{
				userId: "user-1",
				event: {
					type: "user:recent_tabs_delta",
					...delta,
					batchIndex: 0,
					batchCount: 1,
				},
			},
		]);
		expect(
			db
				.select({ title: userRecentTabs.title })
				.from(userRecentTabs)
				.where(eq(userRecentTabs.entityId, "revoked"))
				.get(),
		).toEqual({ title: "Late secret update" });
		const updatedVisible = { ...visible, title: "Still readable" };
		const mixed = await requestJson("/recent-tabs/batch", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ tabs: [revoked, updatedVisible] }),
		});
		const operations = [
			{
				type: "upsert",
				key: "narrator:visible",
				tab: updatedVisible,
				beforeKey: null,
				afterKey: null,
			},
		];
		expect(mixed.body).toMatchObject({ baseRevision: 1, revision: 2, operations });
		expect(userBroadcasts.at(-1)?.event).toMatchObject({
			baseRevision: 1,
			revision: 2,
			operations,
		});
		const removal = await requestJson("/recent-tabs/narrator/revoked?cascade=1", {
			method: "DELETE",
		});
		expect(removal.body).toMatchObject({
			baseRevision: 2,
			revision: 3,
			operations: [{ type: "remove", key: "narrator:revoked" }],
		});
	});

	it("keeps a readable team's canonical link but hides it everywhere after revocation", async () => {
		const team = tab("private-team", { type: "team", title: "Client title" });
		const session = tab("visible");
		seedPreferences([session]);
		seedRecentResources([session, tab("own-project", { type: "project" })]);
		seedUser("owner");
		db.insert(narrators)
			.values({
				id: team.id,
				title: "Actual team title",
				ownerUserId: "owner",
				contextProjectId: "own-project",
				traits: ["team"],
				status: "waiting",
				createdAt: NOW,
				updatedAt: NOW,
			})
			.run();
		db.insert(projectTeams)
			.values({
				narratorId: team.id,
				projectId: "own-project",
				baseBranch: "main",
				createdAt: NOW,
				updatedAt: NOW,
			})
			.run();
		db.insert(aclGrants)
			.values({
				id: "team-grant",
				scopeType: "narrator",
				scopeId: team.id,
				principalType: "user",
				principalId: "user-1",
				capability: "read",
				createdAt: NOW,
			})
			.run();
		const key = `team:${team.id}`;
		const state = () => requestJson(`/recent-tabs/state?type=team&id=${team.id}`);
		const runtime = () =>
			requestJson("/recent-tabs/runtime", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ keys: [key] }),
			});
		const pinned = await requestJson("/recent-tabs", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ...team, projectId: "forged", pin: true }),
		});
		const authorizedTab = {
			...team,
			title: "Actual team title",
			projectId: "own-project",
			pinned: true,
		};
		const pinnedDelta = {
			baseRevision: 0,
			revision: 1,
			operations: [{ type: "upsert", key, tab: authorizedTab }],
		};
		expect(pinned.body).toMatchObject(pinnedDelta);
		expect(userBroadcasts.at(-1)?.event).toMatchObject(pinnedDelta);
		expect((await state()).body).toEqual({ present: true, pinned: true });
		expect(page((await requestJson("/recent-tabs?section=work&limit=1")).body).items).toEqual([
			authorizedTab,
		]);
		expect((await runtime()).body).toMatchObject({
			patches: [
				{ key, patch: { status: "waiting", teamOnlooker: true, pendingApprovalCount: null } },
			],
		});
		expect((await requestJson("/")).body).toMatchObject({ recentTabs: [authorizedTab, session] });

		db.delete(aclGrants).where(eq(aclGrants.id, "team-grant")).run();
		const first = page((await requestJson("/recent-tabs?section=work&limit=1")).body);
		expect(first).toMatchObject({ items: [], hasMore: true, revision: 1 });
		expect(first.nextCursor).toBeString();
		expect(Buffer.from(first.nextCursor ?? "", "base64url").toString()).not.toContain(team.id);
		const next = await requestJson(`/recent-tabs?section=work&limit=1&cursor=${first.nextCursor}`);
		expect(page(next.body)).toMatchObject({ items: [session], hasMore: false });
		expect((await state()).body).toEqual({ present: false, pinned: false });
		expect((await runtime()).body).toEqual({ patches: [], revision: 1 });
		expect((await requestJson("/")).body).toMatchObject({ recentTabs: [session] });
		const patch = await requestJson("/", {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ language: "zh-CN" }),
		});
		expect(patch.status).toBe(200);
		expect(patch.body).not.toHaveProperty("recentTabs");

		const { syncNarratorTitleToRecentTabs } =
			await import("../../../server/services/recent-tabs-service");
		await syncNarratorTitleToRecentTabs(team.id, "New private title");
		expect(userBroadcasts.at(-1)?.event).toMatchObject({ revision: 2, operations: [] });
		const removed = await requestJson(`/recent-tabs/team/${team.id}?cascade=1`, {
			method: "DELETE",
		});
		const removal = { revision: 3, operations: [{ type: "remove", key }] };
		expect(removed.body).toMatchObject(removal);
		expect(userBroadcasts.at(-1)?.event).toMatchObject(removal);
	});
});

describe("recent-tabs route contracts", () => {
	it("returns a mutation delta instead of the full tab collection", async () => {
		seedPreferences([]);
		seedRecentResources([tab("n-1")]);
		const { status, body } = await requestJson("/recent-tabs", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(tab("n-1")),
		});

		expect(status).toBe(200);
		expect(Array.isArray(body)).toBe(false);
		expect(body).toMatchObject({
			changed: true,
			baseRevision: 0,
			revision: 1,
		});
		const result = body as RecentTabsMutationResult;
		expect(result.operations).toHaveLength(1);
		expect(result.operations[0]?.type).toBe("upsert");
		expect("tabs" in (body as Record<string, unknown>)).toBe(false);
	});

	it("batch-upserts tabs in one revision but never creates folders", async () => {
		seedPreferences([]);
		const { status, body } = await requestJson("/recent-tabs/batch", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				tabs: [tab("child-1", { folderId: "folder-1" }), tab("folder-1", { type: "folder" })],
			}),
		});

		expect(status).toBe(200);
		expect(body).toMatchObject({ changed: true, baseRevision: 0, revision: 1 });
		expect(
			db
				.select({ key: userRecentTabs.tabKey, folderId: userRecentTabs.folderId })
				.from(userRecentTabs)
				.orderBy(userRecentTabs.sortOrder)
				.all(),
		).toEqual([{ key: "narrator:child-1", folderId: null }]);
	});

	it("creates, edits and dissolves a folder through its routes", async () => {
		seedPreferences([tab("a"), tab("b"), tab("c")]);
		const created = await requestJson("/recent-tabs/folders", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ targetKey: "narrator:a", sourceKey: "narrator:c", title: "Work" }),
		});
		expect(created.status).toBe(200);
		const folderId = (created.body as { folderId: string }).folderId;
		expect(folderId).toBeString();

		const edited = await requestJson(`/recent-tabs/folders/${folderId}`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ icon: "rocket", color: "teal", previewCount: 1 }),
		});
		expect(edited.status).toBe(200);
		const moved = await requestJson("/recent-tabs/move", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ key: "narrator:b", folderId }),
		});
		expect(moved.status).toBe(200);
		expect(
			db
				.select({ key: userRecentTabs.tabKey, folderId: userRecentTabs.folderId })
				.from(userRecentTabs)
				.orderBy(userRecentTabs.sortOrder)
				.all(),
		).toEqual([
			{ key: `folder:${folderId}`, folderId: null },
			{ key: "narrator:a", folderId },
			{ key: "narrator:c", folderId },
			{ key: "narrator:b", folderId },
		]);

		const dissolved = await requestJson(`/recent-tabs/folders/${folderId}/dissolve`, {
			method: "POST",
		});
		expect(dissolved.status).toBe(200);
		expect(
			db
				.select({ key: userRecentTabs.tabKey })
				.from(userRecentTabs)
				.orderBy(userRecentTabs.sortOrder)
				.all()
				.map((row) => row.key),
		).toEqual(["narrator:a", "narrator:c", "narrator:b"]);
	});

	it("supports work-list pagination and key-relative moves", async () => {
		// An unpinned legacy project tab was an automatic visit, dropped even if readable.
		const tabs = [tab("n-1"), tab("n-2"), tab("p-1", { type: "project" })];
		seedPreferences(tabs);
		seedRecentResources(tabs);
		const projects = await requestJson("/recent-tabs?section=projects");
		expect(projects.status).toBe(200);
		expect(projects.body).toMatchObject({ items: [], hasMore: false, revision: 0 });

		const first = await requestJson("/recent-tabs?section=work&limit=1");
		expect(first.status).toBe(200);
		expect(first.body).toMatchObject({ hasMore: true, revision: 0 });
		const firstPage = first.body as {
			items: PersistedRecentTab[];
			nextCursor: string | null;
		};
		expect(firstPage.items.map((item) => item.id)).toEqual(["n-1"]);

		const second = await requestJson(
			`/recent-tabs?section=work&limit=1&cursor=${encodeURIComponent(firstPage.nextCursor ?? "")}`,
		);
		expect((second.body as { items: PersistedRecentTab[] }).items.map((item) => item.id)).toEqual([
			"n-2",
		]);

		const moved = await requestJson("/recent-tabs/move", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ key: "narrator:n-2", beforeKey: "narrator:n-1" }),
		});
		expect(moved.status).toBe(200);
		expect(moved.body).toMatchObject({ changed: true, revision: 1 });
		const stored = db
			.select({ key: userRecentTabs.tabKey })
			.from(userRecentTabs)
			.orderBy(userRecentTabs.sortOrder)
			.all();
		expect(stored.map((row) => row.key)).toEqual(["narrator:n-2", "narrator:n-1"]);
	});

	it("reads one tab's pin state wherever it sits in the list", async () => {
		// The pinned project sits after more pinned sessions than a page holds.
		const tabs = [
			...Array.from({ length: 55 }, (_, index) => tab(`n-${index}`, { pinned: true })),
			tab("p-pinned", { type: "project", pinned: true }),
			tab("n-loose"),
		];
		seedPreferences(tabs);
		seedRecentResources(tabs);
		const firstPage = await requestJson("/recent-tabs?section=work");
		expect(firstPage.body).toMatchObject({ hasMore: true });
		expect(
			(firstPage.body as { items: PersistedRecentTab[] }).items.some(
				(item) => item.id === "p-pinned",
			),
		).toBe(false);

		expect(await requestJson("/recent-tabs/state?type=project&id=p-pinned")).toEqual({
			status: 200,
			body: { present: true, pinned: true },
		});
		expect(await requestJson("/recent-tabs/state?type=narrator&id=n-loose")).toEqual({
			status: 200,
			body: { present: true, pinned: false },
		});
		expect(await requestJson("/recent-tabs/state?type=team&id=nowhere")).toEqual({
			status: 200,
			body: { present: false, pinned: false },
		});
		for (const query of [
			"type=workspace&id=x",
			"type=project",
			`type=project&id=${"x".repeat(51)}`,
		]) {
			expect((await requestJson(`/recent-tabs/state?${query}`)).status).toBe(400);
		}
	});

	it("answers 409 to a pin the server refuses instead of a silent no-op", async () => {
		seedPreferences([]);
		const refused = await requestJson("/recent-tabs", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ ...tab("no-such-team", { type: "team" }), pin: true }),
		});
		expect(refused.status).toBe(409);
		expect(refused.body).toMatchObject({ code: "RECENT_TAB_REFUSED" });
		expect(db.select().from(userRecentTabs).all()).toHaveLength(0);
	});

	it("keeps GET /user-preferences compatible with at most 20 enriched legacy tabs", async () => {
		const tabs = Array.from({ length: 30 }, (_, index) => tab(`n-${index}`));
		seedPreferences(tabs);
		seedRecentResources(tabs);

		const { status, body } = await requestJson("/");
		expect(status).toBe(200);
		const preferences = body as { recentTabs: PersistedRecentTab[] };
		expect(preferences.recentTabs).toHaveLength(20);
		expect(preferences.recentTabs[0]?.id).toBe("n-0");

		// The legacy column is only read for migration, never rewritten.
		const legacyColumn = db.select().from(userPreferences).get();
		expect(JSON.parse(legacyColumn?.recentTabs ?? "[]")).toHaveLength(30);
		expect(db.select().from(userRecentTabs).all()).toHaveLength(30);
	});

	it("accepts restore by undo token", async () => {
		seedPreferences([tab("n-1"), tab("n-2")]);
		const cleared = await requestJson("/recent-tabs/clear", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ scope: "all" }),
		});
		const token = (cleared.body as RecentTabsMutationResult).undoToken;
		expect(token).toBeString();

		const restored = await requestJson("/recent-tabs/restore", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token }),
		});
		expect(restored.status).toBe(200);
		expect(restored.body).toMatchObject({ changed: true, revision: 2 });
		expect(db.select().from(userRecentTabs).all()).toHaveLength(2);
	});

	it("mints an undo token for a user-initiated single-tab DELETE and restores it", async () => {
		seedPreferences([tab("n-1"), tab("n-2")]);
		const removed = await requestJson("/recent-tabs/narrator/n-1", { method: "DELETE" });
		expect(removed.status).toBe(200);
		const token = (removed.body as RecentTabsMutationResult).undoToken;
		expect(token).toBeString();
		expect(db.select().from(userRecentTabs).all()).toHaveLength(1);

		const restored = await requestJson("/recent-tabs/restore", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token }),
		});
		expect(restored.status).toBe(200);
		expect(db.select().from(userRecentTabs).all()).toHaveLength(2);
	});

	it("mints no undo token for a cascade DELETE", async () => {
		seedPreferences([tab("n-1"), tab("n-2")]);
		const removed = await requestJson("/recent-tabs/narrator/n-1?cascade=1", { method: "DELETE" });
		expect(removed.status).toBe(200);
		expect((removed.body as RecentTabsMutationResult).undoToken).toBeUndefined();
		expect(db.select().from(userRecentTabs).all()).toHaveLength(1);
	});
});
