import { afterEach, describe, expect, test } from "bun:test";
import { normalizeToolName } from "../../../server/lib/agent/tool-name";
import { MCP_RECONNECT_GRACE_MS, mcpManager } from "../../../server/lib/mcp/manager";
import { isMcpToolReconnecting, mcpServerIdOfToolName } from "../../../server/lib/mcp/tool-bridge";
import { type McpServerConfig, settings } from "../../../server/lib/settings";

// The grace is a pure function of the manager's per-server state; drive that state directly
// instead of dialing real servers.
type Entry = {
	config: McpServerConfig;
	client: null;
	transport: null;
	tools: [];
	status: "connected" | "connecting" | "error";
	authRequired?: boolean;
	reconnectAttempts: number;
	reconnectTimer?: ReturnType<typeof setTimeout>;
};
const internals = mcpManager as unknown as {
	clients: Map<string, Entry>;
	unavailableSince: Map<string, number>;
};

const config: McpServerConfig = {
	id: "grace-srv",
	name: "Grace Server",
	transport: "stdio",
	command: "true",
	mode: "auto",
	enabled: true,
};
const other: McpServerConfig = { ...config, id: "grace-srv-x", name: "Grace Server X" };
const originalServers = settings.mcpServers;

function entry(status: Entry["status"], extra: Partial<Entry> = {}): Entry {
	const value: Entry = {
		config,
		client: null,
		transport: null,
		tools: [],
		status,
		reconnectAttempts: 0,
		...extra,
	};
	internals.clients.set(config.id, value);
	return value;
}

afterEach(() => {
	internals.clients.delete(config.id);
	internals.unavailableSince.delete(config.id);
	settings.mcpServers = originalServers;
});

describe("MCP reconnect grace", () => {
	test("a server dropped moments ago is reconnecting until the grace runs out", () => {
		settings.mcpServers = [config];
		const now = 1_000_000;
		entry("error");
		internals.unavailableSince.set(config.id, now);
		expect(mcpManager.isServerReconnecting(config.id, now + 1_000)).toBe(true);
		expect(mcpManager.isServerReconnecting(config.id, now + MCP_RECONNECT_GRACE_MS)).toBe(false);
	});

	test("connecting or a scheduled retry counts; connected, auth and removed servers do not", () => {
		settings.mcpServers = [config];
		const now = 1_000_000;
		entry("connecting");
		expect(mcpManager.isServerReconnecting(config.id, now)).toBe(true);
		const timer = setTimeout(() => {}, 60_000);
		try {
			entry("error", { reconnectTimer: timer });
			expect(mcpManager.isServerReconnecting(config.id, now)).toBe(true);
		} finally {
			clearTimeout(timer);
		}
		entry("connected");
		expect(mcpManager.isServerReconnecting(config.id, now)).toBe(false);
		entry("error", { authRequired: true });
		internals.unavailableSince.set(config.id, now);
		expect(mcpManager.isServerReconnecting(config.id, now)).toBe(false);
		settings.mcpServers = [];
		entry("connecting");
		expect(mcpManager.isServerReconnecting(config.id, now)).toBe(false);
	});

	test("before the first dial only a configured, enabled server is coming", () => {
		const now = 1_000_000;
		internals.unavailableSince.set(config.id, now);
		settings.mcpServers = [config];
		expect(mcpManager.isServerReconnecting(config.id, now + 1)).toBe(true);
		settings.mcpServers = [{ ...config, mode: "disabled", enabled: false }];
		expect(mcpManager.isServerReconnecting(config.id, now + 1)).toBe(false);
	});

	test("tool names resolve to their server even when the registry has none of them", () => {
		settings.mcpServers = [config, other];
		expect(mcpServerIdOfToolName("mcp__grace_server__search")).toBe(config.id);
		// A server whose name extends another's still resolves to itself.
		expect(mcpServerIdOfToolName("mcp__grace_server_x__search")).toBe(other.id);
		expect(mcpServerIdOfToolName("Read")).toBeUndefined();
		expect(mcpServerIdOfToolName("mcp__unknown__search")).toBeUndefined();

		// A long server name is cut by the length budget; the kept head still finds its server.
		const long: McpServerConfig = { ...config, id: "grace-long", name: "x".repeat(60) };
		settings.mcpServers = [config, long];
		const shortened = normalizeToolName(`mcp__${"x".repeat(60)}__search`);
		expect(shortened.length).toBe(64);
		expect(mcpServerIdOfToolName(shortened)).toBe(long.id);
		settings.mcpServers = [config, other];

		const now = Date.now();
		entry("error");
		internals.unavailableSince.set(config.id, now);
		expect(isMcpToolReconnecting("mcp__grace_server__search", now)).toBe(true);
		expect(isMcpToolReconnecting("mcp__unknown__search", now)).toBe(false);
	});
});
