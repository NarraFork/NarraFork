import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { AuthSessionStore } from "../../services/auth/session-store";
import { authMfaStore, authSessionStore, setAuthStores } from "../../services/auth/store";

const { saveSettings, settings } = await import("../../lib/settings");
const { settingsRoutes } = await import("../settings");
const { AppError } = await import("../../lib/errors");
const snapshot = structuredClone(settings);

function app(role: "admin" | "user") {
	const instance = new Hono();
	instance.use("*", async (c, next) => {
		c.set("user", { sub: `settings-view-${role}`, role, iat: 0, exp: Number.MAX_SAFE_INTEGER });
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
async function read(role: "admin" | "user") {
	const response = await app(role).request("/settings");
	expect(response.status).toBe(200);
	return response.json();
}
async function patchAgent(agent: Record<string, unknown>) {
	const response = await app("admin").request("/settings", {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ agent }),
	});
	expect(response.status).toBe(200);
}

beforeEach(() => {
	const store: AuthSessionStore = {
		...authSessionStore,
		findSessionState: async (id) => ({
			id,
			role: id === "settings-view-admin" ? "admin" : "user",
			tokenVersion: 0,
		}),
	};
	setAuthStores({ session: store, mfa: authMfaStore });
});
afterEach(() => {
	setAuthStores(undefined);
	saveSettings(structuredClone(snapshot));
});

describe("GET /settings by role", () => {
	test("regular users get the stored fields their pages use and the model lists", async () => {
		settings.customApiProviders = [
			{
				id: "view-relay",
				name: "Relay",
				prefix: "view-relay",
				apiKey: "admin-only-key",
				baseUrl: "https://admin-only.invalid/v1",
				defaultModel: "one",
				protocol: "openai-responses",
				extraHeaders: { "X-Relay": "admin-only-header" },
				proxy: { mode: "custom", url: "http://admin-only.invalid:8080" },
			},
		];
		settings.mcpServers = [
			{
				id: "view-mcp",
				name: "MCP",
				transport: "stdio",
				command: "admin-only-command",
				env: { TOKEN: "admin-only-env" },
				enabled: false,
			},
		];
		const body = await read("user");
		expect(JSON.stringify(body)).not.toContain("admin-only");
		expect(Object.keys(body).sort()).toEqual([
			"agent",
			"anthropicModelsGrouped",
			"anthropicProviders",
			"antigravityAvailable",
			"antigravityModels",
			"codexAvailable",
			"codexGroups",
			"codexModels",
			"commandCode",
			"commandcodeAvailable",
			"commandcodeModels",
			"commandcodeModelsPending",
			"customApiProviders",
			"devices",
			"geminiModelsGrouped",
			"geminiProviders",
			"nugModelsGrouped",
			"nugProviders",
			"openaiModels",
			"openaiModelsGrouped",
			"openaiProviders",
			"pluginProviderModelsGrouped",
			"providerReadiness",
			"tokendance",
		]);
		expect(body.customApiProviders).toEqual([
			{
				id: "view-relay",
				name: "Relay",
				prefix: "view-relay",
				defaultModel: "one",
				protocol: "openai-responses",
				apiKey: "********",
			},
		]);
	});

	test("administrators keep the full view; MCP servers have their own endpoint", async () => {
		settings.mcpServers = [
			{ id: "view-mcp", name: "MCP", transport: "stdio", command: "run", enabled: false },
		];
		const body = await read("admin");
		expect(body.server.port).toBe(settings.server.port);
		expect(body).toHaveProperty("providerBalanceGenerations");
		expect(body).toHaveProperty("credentialMigrationConflicts");
		expect(body).not.toHaveProperty("mcpServers");
		expect(settings.mcpServers).toHaveLength(1);
	});
});

describe("PATCH agent.webFetchPolicy", () => {
	const rules = {
		allowAll: false,
		whitelist: [{ pattern: "example.com", enabled: true }],
		blacklist: [{ pattern: "example.org", enabled: true }],
	};
	const proxy = { mode: "custom" as const, url: "http://proxy.example:8080" };

	test("a proxy-only patch keeps the URL rules and a rules-only patch keeps the proxy", async () => {
		await patchAgent({ webFetchPolicy: rules });
		await patchAgent({ webFetchPolicy: { proxy } });
		expect(settings.agent.webFetchPolicy).toEqual({ ...rules, proxy });

		const next = { allowAll: true, whitelist: [], blacklist: [] };
		await patchAgent({ webFetchPolicy: next });
		expect(settings.agent.webFetchPolicy).toEqual({ ...next, proxy });
	});

	test("an explicit default clears the proxy override and nothing else", async () => {
		await patchAgent({ webFetchPolicy: { ...rules, proxy } });
		await patchAgent({ webFetchPolicy: { proxy: { mode: "default" } } });
		expect(settings.agent.webFetchPolicy).toEqual({ ...rules, proxy: { mode: "default" } });
	});
});
