import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { ToolContext } from "../../../server/lib/agent/types";
import { AppError } from "../../../server/lib/errors";
import type { McpServerConfig } from "../../../server/lib/settings";
import type { AuthSessionStore } from "../../../server/services/auth/session-store";
import { authMfaStore, authSessionStore, setAuthStores } from "../../../server/services/auth/store";

const actualSettingsModule = { ...(await import("../../../server/lib/settings")) };
const actualManagerModule = { ...(await import("../../../server/lib/mcp/manager")) };
const actualToolBridgeModule = { ...(await import("../../../server/lib/mcp/tool-bridge")) };

const settingsState: { mcpServers: McpServerConfig[] } = { mcpServers: [] };
const connectedServerIds = new Set<string>();
let lastTestConfig: McpServerConfig | null = null;
let saveSettingsCalls = 0;
let refreshCalls: string[] = [];
let refreshAllCalls = 0;
let bridgeCalls = 0;
let lifecycleCalls: string[] = [];
let beforeManagerDone: (() => Promise<void>) | null = null;
/** When set, refresh(id) fails with this message. */
let refreshFailWith: string | null = null;

/**
 * The set `mcpManager.initialize()` would connect on the next startup. Mirrors
 * the manager's own filter, so asserting against it checks the behavior the
 * disconnect fix is about, not merely the value of a field.
 */
function autoConnectOnStartup(): string[] {
	return settingsState.mcpServers.filter((s) => s.enabled).map((s) => s.id);
}

const mcpManagerMock = {
	getServerStatuses: () =>
		settingsState.mcpServers.map((config) => ({
			...actualManagerModule.projectMcpServerConfig(config),
			status: connectedServerIds.has(config.id)
				? ("connected" as const)
				: ("disconnected" as const),
			error: undefined,
			tools: connectedServerIds.has(config.id) ? [{ name: "demo" }] : [],
		})),
	connect: async (config: McpServerConfig) => {
		lifecycleCalls.push(`connect:${config.id}`);
		connectedServerIds.add(config.id);
		await beforeManagerDone?.();
	},
	disconnect: async (serverId: string) => {
		lifecycleCalls.push(`disconnect:${serverId}`);
		connectedServerIds.delete(serverId);
		await beforeManagerDone?.();
	},
	refresh: async (serverId: string) => {
		refreshCalls.push(serverId);
		await beforeManagerDone?.();
		if (refreshFailWith) {
			return { ok: false, toolCount: 0, error: refreshFailWith };
		}
		if (!connectedServerIds.has(serverId)) {
			return { ok: false, toolCount: 0, error: "not connected" };
		}
		return { ok: true, toolCount: 1 };
	},
	refreshAll: async () => {
		refreshAllCalls++;
		await beforeManagerDone?.();
		return settingsState.mcpServers
			.filter((s) => s.enabled)
			.map((s) => ({
				serverId: s.id,
				name: s.name,
				ok: connectedServerIds.has(s.id) && !refreshFailWith,
				toolCount: connectedServerIds.has(s.id) ? 1 : 0,
				...(connectedServerIds.has(s.id) && !refreshFailWith
					? {}
					: { error: refreshFailWith ?? "not connected" }),
			}));
	},
	reload: async () => {
		lifecycleCalls.push("reload");
		await beforeManagerDone?.();
	},
	testConnection: async (config: McpServerConfig) => {
		lastTestConfig = structuredClone(config);
		return { ok: true, tools: [{ name: "demo" }] };
	},
};

mock.module("../../../server/lib/settings", () => ({
	...actualSettingsModule,
	settings: settingsState,
	loadSettings: () => ({
		...actualSettingsModule.getDefaults(),
		mcpServers: structuredClone(settingsState.mcpServers),
	}),
	saveSettings: (value: { mcpServers?: McpServerConfig[] }) => {
		actualSettingsModule.normalizeMcpServerIds({
			...actualSettingsModule.getDefaults(),
			mcpServers: value.mcpServers,
		});
		settingsState.mcpServers = value.mcpServers ?? [];
		saveSettingsCalls++;
	},
}));
mock.module("../../../server/lib/mcp/manager", () => ({
	...actualManagerModule,
	mcpManager: mcpManagerMock,
}));
mock.module("../../../server/lib/mcp/tool-bridge", () => ({
	...actualToolBridgeModule,
	// Catch accidental direct bridge publication by routes/admin callers.
	prepareMcpTools: async () => {
		bridgeCalls++;
		return () => true;
	},
}));

const { mcpOAuthCallbackRoutes, mcpRoutes, requestedMcpOAuthRedirectUrl } = await import(
	"../../../server/routes/mcp"
);
const { getMcpOAuthStatus } = await import("../../../server/lib/mcp/oauth");

let role: "admin" | "user" = "user";
const ACTOR_ID = "mcp-test-user";

/**
 * `assertAdmin` authorizes against the LIVE role read through the session store, never the
 * token's `role` claim. The middleware below only sets `c.get("user")`, so this seam makes
 * the store report the acting user's current `role` (admin → allowed, user → 403). Without
 * it the lookup would hit the real (empty) database and 401 USER_GONE instead of 403.
 */
const sessionStoreSeam: AuthSessionStore = {
	...authSessionStore,
	findSessionState: async (id) => ({ id, role, tokenVersion: 0 }),
};
setAuthStores({ session: sessionStoreSeam, mfa: authMfaStore });

const app = new Hono();
app.use("*", async (c, next) => {
	c.set("user", { sub: ACTOR_ID, role, iat: 0, exp: Number.MAX_SAFE_INTEGER });
	await next();
});
app.onError((error, c) => {
	if (error instanceof AppError) {
		return c.json(
			{ error: error.message, code: error.code },
			error.statusCode as ContentfulStatusCode,
		);
	}
	return c.json({ error: String(error) }, 500);
});
app.route("/", mcpRoutes);

const existingServer: McpServerConfig = {
	id: "existing",
	name: "Existing server",
	transport: "stdio",
	command: "node",
	args: ["server.js"],
	cwd: "/srv/mcp",
	env: { MCP_TOKEN: "env-secret" },
	headers: { Authorization: "Bearer header-secret" },
	enabled: false,
};

async function request(path: string, init?: RequestInit): Promise<Response> {
	return app.request(path, init);
}

async function jsonRequest(path: string, method: string, body: unknown): Promise<Response> {
	return app.request(path, {
		method,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

beforeEach(() => {
	role = "user";
	// The 60s verified-user cache would otherwise freeze the role a prior test left
	// cached for this actor; drop it so each test re-reads the live `role` via the seam.
	connectedServerIds.clear();
	lastTestConfig = null;
	saveSettingsCalls = 0;
	refreshCalls = [];
	refreshAllCalls = 0;
	bridgeCalls = 0;
	lifecycleCalls = [];
	beforeManagerDone = null;
	refreshFailWith = null;
	settingsState.mcpServers = [structuredClone(existingServer)];
});

afterEach(() => {
	expect(bridgeCalls).toBe(0);
});

afterAll(() => {
	setAuthStores(undefined);
	mock.module("../../../server/lib/settings", () => actualSettingsModule);
	mock.module("../../../server/lib/mcp/manager", () => actualManagerModule);
	mock.module("../../../server/lib/mcp/tool-bridge", () => actualToolBridgeModule);
	mock.restore();
});

describe("MCP publication ownership", () => {
	it("awaits the manager once for refresh and permission-only patches", async () => {
		role = "admin";
		connectedServerIds.add("existing");
		for (const operation of ["refresh", "permission"] as const) {
			let release!: () => void;
			let started!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const ready = new Promise<void>((resolve) => {
				started = resolve;
			});
			beforeManagerDone = async () => {
				started();
				await gate;
			};
			let completed = false;
			const response = (
				operation === "refresh"
					? request("/servers/existing/refresh", { method: "POST" })
					: jsonRequest("/servers/existing", "PATCH", { defaultBehavior: "deny" })
			).then((result) => {
				completed = true;
				return result;
			});
			await ready;
			expect(completed).toBe(false);
			release();
			expect((await response).status).toBe(200);
		}
		expect(refreshCalls).toEqual(["existing"]);
		expect(lifecycleCalls).toEqual(["reload"]);
	});
});

describe("MCP loading modes", () => {
	it("normalizes raw configs without changing per-tool permission switches", () => {
		const raw = {
			...actualSettingsModule.getDefaults(),
			mcpServers: [
				{ ...existingServer, id: "legacy-on", enabled: true },
				{ ...existingServer, id: "legacy-off", enabled: false },
				{
					...existingServer,
					id: "mode",
					mode: "auto" as const,
					enabled: false,
					toolPermissions: [{ toolName: "demo", behavior: "ask" as const, enabled: false }],
				},
			],
		};
		expect(actualSettingsModule.normalizeMcpServerIds(raw)).toBe(true);
		expect(raw.mcpServers.map((s) => s.mode)).toEqual(["resident", "disabled", "auto"]);
		expect(raw.mcpServers[2].enabled).toBe(true);
		expect(raw.mcpServers[2].toolPermissions?.[0].enabled).toBe(false);
		expect(actualSettingsModule.normalizeMcpServerIds(raw)).toBe(false);
	});

	it("defaults new and imported servers to auto and rejects conflicting writes", async () => {
		role = "admin";
		const created = await jsonRequest("/servers", "POST", { name: "auto-new" });
		expect(created.status).toBe(201);
		expect(await created.json()).toMatchObject({ mode: "auto", enabled: true });
		const conflict = await jsonRequest("/servers", "POST", { mode: "auto", enabled: false });
		expect(conflict.status).toBe(400);
		const imported = await jsonRequest("/servers/import", "POST", {
			json: { mcpServers: { imported: { command: "demo" } } },
		});
		expect(imported.status).toBe(200);
		expect(settingsState.mcpServers.find((s) => s.name === "imported")?.mode).toBe("auto");
	});
	it("preserves auto across legacy patch/connect and restores disabled as resident", async () => {
		role = "admin";
		Object.assign(settingsState.mcpServers[0], { mode: "auto", enabled: true });
		const patched = await jsonRequest("/servers/existing", "PATCH", { enabled: true });
		expect(await patched.json()).toMatchObject({ mode: "auto", enabled: true });
		await request("/servers/existing/connect", { method: "POST" });
		expect(settingsState.mcpServers[0].mode).toBe("auto");
		const conflict = await jsonRequest("/servers/existing", "PATCH", {
			mode: "disabled",
			enabled: true,
		});
		expect(conflict.status).toBe(400);
		await request("/servers/existing/disconnect", { method: "POST" });
		expect(settingsState.mcpServers[0].mode).toBe("disabled");
		await request("/servers/existing/connect", { method: "POST" });
		expect(settingsState.mcpServers[0].mode).toBe("resident");
	});

	it("rejects conflicting existing-server test patches with 400", async () => {
		role = "admin";
		const before = structuredClone(settingsState.mcpServers);
		const response = await jsonRequest("/servers/existing/test", "POST", {
			mode: "auto",
			enabled: false,
		});
		expect(response.status).toBe(400);
		expect(lastTestConfig).toBeNull();
		expect(settingsState.mcpServers).toEqual(before);
	});

	it("uses consistent temporary test modes without changing tool permission switches", async () => {
		role = "admin";
		Object.assign(settingsState.mcpServers[0], { mode: "resident", enabled: true });
		const existingTest = await jsonRequest("/servers/existing/test", "POST", {
			enabled: false,
			toolPermissionPatch: { toolName: "demo", behavior: "ask", enabled: false },
		});
		expect(existingTest.status).toBe(200);
		expect(lastTestConfig).toMatchObject({
			id: "test-existing",
			mode: "auto",
			enabled: true,
			toolPermissions: [{ toolName: "demo", behavior: "ask", enabled: false }],
		});
		expect(settingsState.mcpServers[0]).toMatchObject({ mode: "resident", enabled: true });
		expect(saveSettingsCalls).toBe(0);

		const newTest = await jsonRequest("/servers/test", "POST", {
			name: "temporary",
			mode: "disabled",
			toolPermissions: [{ toolName: "demo", behavior: "ask", enabled: false }],
		});
		expect(newTest.status).toBe(200);
		expect(lastTestConfig).toMatchObject({
			id: "test",
			mode: "auto",
			enabled: true,
			toolPermissions: [{ toolName: "demo", behavior: "ask", enabled: false }],
		});
	});

	it("does not confuse a new server's loading switch with per-tool permissions", async () => {
		role = "admin";
		const response = await jsonRequest("/servers", "POST", {
			name: "permissions",
			enabled: false,
			toolPermissions: [{ toolName: "demo", behavior: "ask", enabled: false }],
		});
		expect(response.status).toBe(201);
		expect(await response.json()).toMatchObject({
			mode: "disabled",
			enabled: false,
			toolPermissions: [{ toolName: "demo", behavior: "ask", enabled: false }],
		});
	});
});

describe("agent-created MCP servers remain manageable through the UI API", () => {
	const ctx = {
		narratorId: "mcp-route-test",
		cwd: process.cwd(),
		signal: new AbortController().signal,
		locale: "en",
		userId: "mcp-test-user",
		requestPermission: async () => ({ behavior: "allow" as const }),
	} as ToolContext;

	it("assigns IDs to raw NarraForkAdmin configurations so list, edit and delete work", async () => {
		role = "admin";
		const { narraforkAdminTool } = await import("../../../server/lib/agent/tools/narrafork-admin");
		const result = await narraforkAdminTool.execute(
			{
				action: "update_settings",
				value: {
					mcpServers: [
						{
							name: "intellij-index",
							transport: "sse",
							url: "http://localhost:1234/sse",
							enabled: false,
						},
						{ id: 42, name: "numeric-id", transport: "stdio", enabled: false },
					],
				},
			},
			ctx,
		);
		expect(result.isError).toBeFalsy();
		const listed = await (await request("/servers")).json();
		expect(listed.servers).toHaveLength(2);
		for (const server of listed.servers) {
			expect(typeof server.id).toBe("string");
			expect(server.id.length).toBeGreaterThan(0);
			expect((await jsonRequest(`/servers/${server.id}`, "PATCH", { name: "edited" })).status).toBe(
				200,
			);
			expect((await request(`/servers/${server.id}`, { method: "DELETE" })).status).toBe(200);
		}
		expect(settingsState.mcpServers).toEqual([]);
	});

	it("validates raw arrays atomically without mutating inputs or settings", async () => {
		const { narraforkAdminTool } = await import("../../../server/lib/agent/tools/narrafork-admin");
		const before = structuredClone(settingsState.mcpServers);
		const incoming = [
			{ id: "existing", enabled: true },
			{ id: "new", mode: "bad" },
		];
		for (const value of [{ mcpServers: incoming }, { mcpServers: {} }, { mcpServers: [null] }]) {
			const result = await narraforkAdminTool.execute({ action: "update_settings", value }, ctx);
			expect(result.isError).toBe(true);
		}
		expect(incoming[0]).toEqual({ id: "existing", enabled: true });
		expect(settingsState.mcpServers).toEqual(before);
		expect(saveSettingsCalls).toBe(0);
	});

	it("preserves raw policies by ID and retains creation defaults for new entries", async () => {
		const { narraforkAdminTool } = await import("../../../server/lib/agent/tools/narrafork-admin");
		Object.assign(settingsState.mcpServers[0], { mode: "auto", enabled: true });
		const result = await narraforkAdminTool.execute(
			{
				action: "update_settings",
				value: {
					mcpServers: [{ id: "existing" }, { id: "new" }, { enabled: true }],
				},
			},
			ctx,
		);
		expect(result.isError).toBeFalsy();
		expect(settingsState.mcpServers.map((server) => [server.mode, server.enabled])).toEqual([
			["auto", true],
			["auto", true],
			["resident", true],
		]);
	});

	it("rejects invalid raw loading writes before saving any settings", async () => {
		const { narraforkAdminTool } = await import("../../../server/lib/agent/tools/narrafork-admin");
		for (const loading of [
			{ mode: "auto", enabled: false },
			{ mode: "disabled", enabled: true },
			{ mode: "invalid" },
			{ mode: null },
			{ enabled: "true" },
		]) {
			const result = await narraforkAdminTool.execute(
				{ action: "update_settings", value: { mcpServers: [{ ...existingServer, ...loading }] } },
				ctx,
			);
			expect(result.isError).toBe(true);
			expect(saveSettingsCalls).toBe(0);
			expect(settingsState.mcpServers).toEqual([existingServer]);
		}
	});

	it("applies legacy raw writes against existing mode without losing intent", async () => {
		const { narraforkAdminTool } = await import("../../../server/lib/agent/tools/narrafork-admin");
		Object.assign(settingsState.mcpServers[0], { mode: "auto", enabled: true });
		for (const [enabled, mode] of [
			[true, "auto"],
			[false, "disabled"],
			[true, "resident"],
		] as const) {
			const result = await narraforkAdminTool.execute(
				{ action: "update_settings", value: { mcpServers: [{ ...existingServer, enabled }] } },
				ctx,
			);
			expect(result.isError).toBeFalsy();
			expect(settingsState.mcpServers[0]).toMatchObject({ mode, enabled });
		}
		expect(saveSettingsCalls).toBe(3);
	});

	it("McpAdmin awaits one manager operation and never publishes directly for mutations", async () => {
		const { createMcpAdminTool } = await import("../../../server/lib/agent/tools/mcp-admin");
		const tool = createMcpAdminTool({ isAdminUser: () => true });
		let release!: () => void;
		let started!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const ready = new Promise<void>((resolve) => {
			started = resolve;
		});
		beforeManagerDone = async () => {
			started();
			await gate;
		};
		let completed = false;
		const connecting = tool.execute({ action: "connect", id: "existing" }, ctx).then((result) => {
			completed = true;
			return result;
		});
		await ready;
		expect(completed).toBe(false);
		release();
		expect((await connecting).isError).toBeFalsy();
		beforeManagerDone = null;
		for (const input of [
			{ action: "refresh", id: "existing" },
			{ action: "refresh" },
			{ action: "disconnect", id: "existing" },
			{ action: "remove", id: "existing" },
			{ action: "add", name: "new", command: "demo" },
		])
			expect((await tool.execute(input, ctx)).isError).toBeFalsy();
		expect(refreshCalls).toEqual(["existing"]);
		expect(refreshAllCalls).toBe(1);
		expect(lifecycleCalls.slice(0, 3)).toEqual([
			"connect:existing",
			"disconnect:existing",
			"disconnect:existing",
		]);
		expect(lifecycleCalls).toHaveLength(4);
		expect(lifecycleCalls[3]).toStartWith("connect:");
	});

	it("writes McpAdmin additions through the real settings adapter before UI deletion", async () => {
		role = "admin";
		const { createMcpAdminTool } = await import("../../../server/lib/agent/tools/mcp-admin");
		const tool = createMcpAdminTool({ isAdminUser: () => true });
		const result = await tool.execute(
			{ action: "add", name: "agent-server", command: "demo", enabled: false },
			ctx,
		);
		expect(result.isError).toBeFalsy();
		const added = JSON.parse(result.output);
		expect(settingsState.mcpServers.map((server) => server.id)).toContain(added.id);
		expect(saveSettingsCalls).toBe(1);
		expect((await request(`/servers/${added.id}`, { method: "DELETE" })).status).toBe(200);
		expect(settingsState.mcpServers.map((server) => server.id)).toEqual(["existing"]);
	});
});

describe("MCP external server management authorization", () => {
	it("rejects ordinary users on every external server management route", async () => {
		const requests: Array<[string, Promise<Response>]> = [
			["list", request("/servers")],
			["create", jsonRequest("/servers", "POST", { name: "new", enabled: false })],
			["patch", jsonRequest("/servers/existing", "PATCH", { name: "updated" })],
			["delete", request("/servers/existing", { method: "DELETE" })],
			["connect", request("/servers/existing/connect", { method: "POST" })],
			["disconnect", request("/servers/existing/disconnect", { method: "POST" })],
			["refresh", request("/servers/existing/refresh", { method: "POST" })],
			["refresh all", request("/servers/refresh", { method: "POST" })],
			["test existing", jsonRequest("/servers/existing/test", "POST", { name: "test" })],
			["test", jsonRequest("/servers/test", "POST", { name: "test", enabled: false })],
			["import", jsonRequest("/servers/import", "POST", { json: { mcpServers: {} } })],
		];

		for (const [name, request] of requests) {
			const response = await request;
			expect(response.status, name).toBe(403);
		}
		expect(settingsState.mcpServers).toHaveLength(1);
	});

	it("allows administrators and projects server responses without env/header values", async () => {
		role = "admin";

		const listResponse = await app.request("/servers");
		expect(listResponse.status).toBe(200);
		const listed = (await listResponse.json()).servers[0];
		expect(listed).toMatchObject({
			id: "existing",
			command: "node",
			cwd: "/srv/mcp",
			envKeys: ["MCP_TOKEN"],
			headerKeys: ["Authorization"],
		});
		expect(listed).not.toHaveProperty("env");
		expect(listed).not.toHaveProperty("headers");
		expect(JSON.stringify(listed)).not.toContain("env-secret");
		expect(JSON.stringify(listed)).not.toContain("header-secret");

		const createdResponse = await jsonRequest("/servers", "POST", {
			name: "Created server",
			transport: "stdio",
			command: "bun",
			cwd: "/tmp/mcp",
			env: { CREATED_TOKEN: "created-secret" },
			headers: { "X-MCP-Key": "created-header-secret" },
			enabled: false,
		});
		expect(createdResponse.status).toBe(201);
		const created = await createdResponse.json();
		expect(created).toMatchObject({
			name: "Created server",
			command: "bun",
			cwd: "/tmp/mcp",
			envKeys: ["CREATED_TOKEN"],
			headerKeys: ["X-MCP-Key"],
		});
		expect(created).not.toHaveProperty("env");
		expect(created).not.toHaveProperty("headers");
		expect(JSON.stringify(created)).not.toContain("created-secret");
		expect(JSON.stringify(created)).not.toContain("created-header-secret");
	});

	it("allows administrators to update, connect, disconnect, test, import, and delete", async () => {
		role = "admin";

		const renameResponse = await jsonRequest("/servers/existing", "PATCH", {
			name: "Renamed server",
		});
		expect(renameResponse.status).toBe(200);
		expect(settingsState.mcpServers[0].env).toEqual({ MCP_TOKEN: "env-secret" });
		expect(settingsState.mcpServers[0].headers).toEqual({
			Authorization: "Bearer header-secret",
		});

		const patchResponse = await jsonRequest("/servers/existing", "PATCH", {
			name: "Updated server",
			envPatch: {
				set: { PATCHED_TOKEN: "patched-secret" },
				delete: ["MCP_TOKEN"],
			},
			headerPatch: {
				set: { "X-Patched": "patched-header-secret" },
				delete: ["Authorization"],
			},
		});
		expect(patchResponse.status).toBe(200);
		const patched = await patchResponse.json();
		expect(patched).toMatchObject({
			name: "Updated server",
			envKeys: ["PATCHED_TOKEN"],
			headerKeys: ["X-Patched"],
		});
		expect(patched).not.toHaveProperty("env");
		expect(patched).not.toHaveProperty("headers");
		expect(settingsState.mcpServers[0].env).toEqual({ PATCHED_TOKEN: "patched-secret" });
		expect(settingsState.mcpServers[0].headers).toEqual({ "X-Patched": "patched-header-secret" });

		const existingTestResponse = await jsonRequest("/servers/existing/test", "POST", {
			name: "Test existing server",
		});
		expect(existingTestResponse.status).toBe(200);
		expect(await existingTestResponse.json()).toEqual({ ok: true, tools: [{ name: "demo" }] });
		expect(lastTestConfig?.env).toEqual({ PATCHED_TOKEN: "patched-secret" });
		expect(lastTestConfig?.headers).toEqual({ "X-Patched": "patched-header-secret" });

		const connectResponse = await app.request("/servers/existing/connect", { method: "POST" });
		expect(connectResponse.status).toBe(200);
		const connected = await connectResponse.json();
		expect(connected.status).toBe("connected");
		expect(connected).not.toHaveProperty("env");
		expect(connected).not.toHaveProperty("headers");

		expect((await app.request("/servers/existing/disconnect", { method: "POST" })).status).toBe(
			200,
		);

		const testResponse = await jsonRequest("/servers/test", "POST", {
			name: "Test server",
			command: "bun",
			env: { TEST_TOKEN: "test-secret" },
			enabled: false,
		});
		expect(testResponse.status).toBe(200);
		expect(await testResponse.json()).toEqual({ ok: true, tools: [{ name: "demo" }] });

		const importResponse = await jsonRequest("/servers/import", "POST", {
			json: {
				mcpServers: {
					Imported: {
						command: "bun",
						env: { IMPORT_TOKEN: "import-secret" },
						headers: { "X-Import": "import-header-secret" },
					},
				},
			},
		});
		expect(importResponse.status).toBe(200);
		expect(await importResponse.json()).toEqual({ added: 1, skipped: 0 });

		expect((await app.request("/servers/existing", { method: "DELETE" })).status).toBe(200);
		expect(settingsState.mcpServers.some((server) => server.id === "existing")).toBe(false);
	});
});

describe("MCP manual connect/disconnect persists the connection intent", () => {
	beforeEach(() => {
		role = "admin";
	});

	it("persists a manual disconnect so the next startup does not reconnect", async () => {
		settingsState.mcpServers[0].enabled = true;
		connectedServerIds.add("existing");
		saveSettingsCalls = 0;

		const response = await app.request("/servers/existing/disconnect", { method: "POST" });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ id: "existing", enabled: false });

		expect(settingsState.mcpServers[0].enabled).toBe(false);
		expect(saveSettingsCalls).toBeGreaterThan(0);
		// The actual regression: a manually disconnected server used to come back
		// because initialize() reconnects everything still marked enabled.
		expect(autoConnectOnStartup()).not.toContain("existing");
		expect(connectedServerIds.has("existing")).toBe(false);
	});

	it("persists a manual connect so the next startup reconnects", async () => {
		expect(settingsState.mcpServers[0].enabled).toBe(false);
		saveSettingsCalls = 0;

		const response = await app.request("/servers/existing/connect", { method: "POST" });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ id: "existing", status: "connected" });

		expect(settingsState.mcpServers[0].enabled).toBe(true);
		expect(saveSettingsCalls).toBeGreaterThan(0);
		expect(autoConnectOnStartup()).toContain("existing");
	});

	it("does not rewrite settings when the intent already matches", async () => {
		settingsState.mcpServers[0].enabled = false;
		saveSettingsCalls = 0;

		expect((await app.request("/servers/existing/disconnect", { method: "POST" })).status).toBe(
			200,
		);
		expect(saveSettingsCalls).toBe(0);
		expect(settingsState.mcpServers[0].enabled).toBe(false);
	});

	it("rejects an unknown server id on disconnect without touching settings", async () => {
		const before = structuredClone(settingsState.mcpServers);
		saveSettingsCalls = 0;

		const response = await app.request("/servers/missing/disconnect", { method: "POST" });
		expect(response.status).toBe(404);
		expect(saveSettingsCalls).toBe(0);
		expect(settingsState.mcpServers).toEqual(before);
	});
});

describe("MCP tool-list refresh", () => {
	beforeEach(() => {
		role = "admin";
	});

	it("refreshes a single server and returns the updated status without toggling enabled", async () => {
		settingsState.mcpServers[0].enabled = true;
		connectedServerIds.add("existing");
		saveSettingsCalls = 0;

		const response = await app.request("/servers/existing/refresh", { method: "POST" });
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.ok).toBe(true);
		expect(body.toolCount).toBe(1);
		expect(body.status).toMatchObject({ id: "existing", status: "connected" });
		expect(refreshCalls).toEqual(["existing"]);
		// Refresh is not a connection-intent change: it must not rewrite settings.
		expect(saveSettingsCalls).toBe(0);
		expect(settingsState.mcpServers[0].enabled).toBe(true);
	});

	it("reports refresh failure with an error payload", async () => {
		settingsState.mcpServers[0].enabled = true;
		connectedServerIds.add("existing");
		refreshFailWith = "upstream tools/list failed";

		const response = await app.request("/servers/existing/refresh", { method: "POST" });
		expect(response.status).toBe(502);
		const body = await response.json();
		expect(body.ok).toBe(false);
		expect(body.error).toContain("upstream tools/list failed");
		expect(refreshCalls).toEqual(["existing"]);
	});

	it("returns 404 for an unknown server id", async () => {
		const response = await app.request("/servers/missing/refresh", { method: "POST" });
		expect(response.status).toBe(404);
		expect(refreshCalls).toEqual([]);
	});

	it("refreshes all enabled servers", async () => {
		settingsState.mcpServers[0].enabled = true;
		connectedServerIds.add("existing");
		settingsState.mcpServers.push({
			id: "second",
			name: "Second",
			transport: "stdio",
			command: "node",
			enabled: true,
		});
		connectedServerIds.add("second");
		// Disabled servers are skipped by refreshAll.
		settingsState.mcpServers.push({
			id: "off",
			name: "Off",
			transport: "stdio",
			command: "node",
			enabled: false,
		});

		const response = await app.request("/servers/refresh", { method: "POST" });
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.ok).toBe(true);
		expect(body.refreshed).toBe(2);
		expect(body.failed).toBe(0);
		expect(refreshAllCalls).toBe(1);
		expect(body.results.map((r: { serverId: string }) => r.serverId).sort()).toEqual([
			"existing",
			"second",
		]);
	});
});

describe("MCP OAuth routes", () => {
	it("keeps the OAuth client secret out of settings and reports only its presence", async () => {
		role = "admin";
		const res = await app.request("/servers", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "Remote",
				transport: "streamable-http",
				url: "https://mcp.example/mcp",
				oauth: { clientId: "client-1" },
				oauthClientSecret: "top-secret",
				enabled: false,
			}),
		});
		expect(res.status).toBe(201);
		const created = await res.json();
		expect(JSON.stringify(created)).not.toContain("top-secret");
		const saved = settingsState.mcpServers.find((s) => s.id === created.id);
		expect(saved?.oauth).toEqual({ clientId: "client-1" });
		expect(JSON.stringify(saved)).not.toContain("top-secret");
		expect(saved && getMcpOAuthStatus(saved).hasClientSecret).toBe(true);

		const patched = await app.request(`/servers/${created.id}`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ oauth: null, oauthClientSecret: null }),
		});
		expect(patched.status).toBe(200);
		const updated = settingsState.mcpServers.find((s) => s.id === created.id);
		expect(updated?.oauth).toBeUndefined();
		expect(updated && getMcpOAuthStatus(updated).hasClientSecret).toBe(false);
	});

	it("authorization start is admin-only", async () => {
		role = "user";
		const res = await app.request("/servers/existing/oauth/start", { method: "POST" });
		expect(res.status).toBe(403);
	});

	it("the OAuth redirect keeps the mount prefix the browser runs under, on the same origin only", async () => {
		const probe = new Hono().post("/", async (c) =>
			c.text(
				requestedMcpOAuthRedirectUrl(
					c,
					(await c.req.json<{ redirectUrl?: unknown }>()).redirectUrl,
				),
			),
		);
		const ask = async (redirectUrl: unknown) =>
			(
				await probe.request("/", {
					method: "POST",
					headers: { Origin: "https://nf.example", "Content-Type": "application/json" },
					body: JSON.stringify({ redirectUrl }),
				})
			).text();
		const fallback = "https://nf.example/api/mcp/oauth/callback";
		expect(await ask("https://nf.example/nf/api/mcp/oauth/callback")).toBe(
			"https://nf.example/nf/api/mcp/oauth/callback",
		);
		expect(await ask(undefined)).toBe(fallback);
		expect(await ask("https://evil.example/api/mcp/oauth/callback")).toBe(fallback);
		expect(await ask("https://nf.example/nf/other")).toBe(fallback);
		expect(await ask("https://nf.example/api/mcp/oauth/callback?x=1")).toBe(fallback);
	});

	it("the public callback rejects unknown state and escapes provider errors", async () => {
		const callback = new Hono().route("/", mcpOAuthCallbackRoutes);
		const unknown = await callback.request("/callback?state=nope&code=abc");
		expect(unknown.status).toBe(400);
		expect(await unknown.text()).toContain("Unknown or expired");
		const denied = await callback.request(
			`/callback?state=nope&error=access_denied&error_description=${encodeURIComponent("<script>x</script>")}`,
		);
		expect(denied.status).toBe(400);
		const html = await denied.text();
		expect(html).not.toContain("<script>x");
		expect(html).toContain("&lt;script&gt;");
	});
});
