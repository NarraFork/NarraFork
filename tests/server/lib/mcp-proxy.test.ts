/** Remote MCP servers are reached through the outbound proxy, their OAuth servers included. */
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { startMcpOAuth } from "../../../server/lib/mcp/oauth";
import { createTransport } from "../../../server/lib/mcp/transports";
import { type McpServerConfig, settings } from "../../../server/lib/settings";

const seen: string[] = [];
let lastKey: string | null = null;

/** An HTTP proxy that answers for the hosts behind it; `.example` hosts resolve nowhere else. */
const proxy = Bun.serve({
	port: 0,
	async fetch(request) {
		const url = new URL(request.url);
		seen.push(`${request.method} ${url.origin}${url.pathname}`);
		if (url.host === "auth.example") {
			if (url.pathname === "/register")
				return Response.json(
					{ ...(await request.json()), client_id: "dynamic-client" },
					{ status: 201 },
				);
			return Response.json({
				issuer: "http://auth.example",
				authorization_endpoint: "http://auth.example/authorize",
				token_endpoint: "http://auth.example/token",
				registration_endpoint: "http://auth.example/register",
				response_types_supported: ["code"],
				code_challenge_methods_supported: ["S256"],
			});
		}
		if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
			return Response.json({
				resource: "http://mcp.example/mcp",
				authorization_servers: ["http://auth.example"],
			});
		lastKey = request.headers.get("x-key");
		if (url.pathname === "/sse")
			return new Response(
				new ReadableStream({
					start: (controller) =>
						controller.enqueue(new TextEncoder().encode("event: endpoint\ndata: /messages\n\n")),
				}),
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		return new Response(null, { status: request.method === "GET" ? 405 : 202 });
	},
});
afterAll(() => proxy.stop(true));

const savedProxy = settings.proxy;
beforeEach(() => {
	seen.length = 0;
	lastKey = null;
	settings.proxy = { mode: "custom", url: `http://127.0.0.1:${proxy.port}` };
});
afterEach(() => {
	settings.proxy = savedProxy;
});

const notification = { jsonrpc: "2.0", method: "notifications/cancelled" } as const;
const server = (patch: Partial<McpServerConfig>): McpServerConfig => ({
	id: "remote",
	name: "Remote",
	transport: "streamable-http",
	enabled: true,
	...patch,
});

const headerSets: [string, Record<string, string>][] = [
	["OAuth", { "X-Key": "k" }],
	["a fixed token", { "X-Key": "k", Authorization: "Bearer fixed" }],
];
for (const [auth, headers] of headerSets) {
	test(`streamable HTTP with ${auth} goes through the proxy`, async () => {
		const transport = createTransport(server({ url: "http://mcp.example/mcp", headers }));
		await transport.start();
		await transport.send(notification);
		await transport.close();
		expect(seen).toEqual(["POST http://mcp.example/mcp"]);
		expect(lastKey).toBe("k");
	});

	test(`SSE with ${auth} goes through the proxy`, async () => {
		const transport = createTransport(
			server({ transport: "sse", url: "http://mcp.example/sse", headers }),
		);
		await transport.start();
		await transport.send(notification);
		await transport.close();
		expect(seen).toEqual(["GET http://mcp.example/sse", "POST http://mcp.example/messages"]);
		expect(lastKey).toBe("k");
	});
}

test("OAuth discovery and registration go through the proxy", async () => {
	const result = await startMcpOAuth(
		server({ url: "http://mcp.example/mcp" }),
		"http://localhost/api/mcp/oauth/callback",
	);
	expect(result).toMatchObject({
		authorizationUrl: expect.stringContaining("http://auth.example/authorize"),
	});
	expect(seen).toContain("GET http://mcp.example/.well-known/oauth-protected-resource/mcp");
	expect(seen).toContain("POST http://auth.example/register");
});

test("a server on the local network is reached directly", async () => {
	const proxies: unknown[] = [];
	const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
		_url: string | URL,
		init?: BunFetchRequestInit,
	) => {
		proxies.push(init?.proxy);
		return new Response(null, { status: 202 });
	}) as unknown as typeof fetch);
	try {
		const transport = createTransport(server({ url: "http://192.168.1.5:8000/mcp" }));
		await transport.start();
		await transport.send(notification);
		await transport.close();
		expect(proxies).toEqual([false]);
	} finally {
		fetchSpy.mockRestore();
	}
});
