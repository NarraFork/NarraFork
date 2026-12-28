import { afterEach, describe, expect, test } from "bun:test";
import {
	AGY_MCP_TOOLS_BUDGET_BYTES,
	AGY_MCP_WIRE_PREFIX,
	AgyMcpBridge,
	type AgyToolInput,
	canonicalizeToolArgs,
	compileAgyToolSet,
	createStructuredOutputBridge,
	type IncomingBridgeToolCall,
	STRUCTURED_OUTPUT_TOOL_NAME,
} from "../agy/agy-mcp-bridge";

function makeTool(name: string, descSize = 200, paramCount = 6): AgyToolInput {
	const properties: Record<string, unknown> = {};
	for (let i = 0; i < paramCount; i++) {
		properties[`param_${i}`] = {
			type: "string",
			description: `Detailed parameter description #${i} `.repeat(
				Math.max(1, Math.floor(descSize / 35)),
			),
		};
	}
	return {
		name,
		description: `Tool ${name} full documentation. ${"x".repeat(descSize)}`,
		inputSchema: {
			type: "object",
			properties,
			required: ["param_0"],
			additionalProperties: false,
		},
	};
}

describe("agy-mcp-bridge", () => {
	const activeBridges: Array<{ close(): void }> = [];
	afterEach(() => {
		while (activeBridges.length) activeBridges.pop()?.close();
	});

	test("compileAgyToolSet enforces 42KB budget across 80 large NF tools while keeping verbatim docs", () => {
		const tools: AgyToolInput[] = [];
		for (let i = 0; i < 80; i++) {
			tools.push(makeTool(`Tool_${i}_With_Detailed_Schema`, 400, 8));
		}
		// Include a very long MCP tool name (> 58 chars) and special characters.
		const longName = "mcp__very_long_external_server_name__execute_deeply_nested_operation_v2";
		tools.push({
			name: longName,
			description: "Special long MCP tool with const & oneOf",
			inputSchema: {
				type: "object",
				properties: {
					mode: { const: "strict" },
					target: { oneOf: [{ type: "string" }, { type: "number" }] },
				},
			},
		});

		const compiled = compileAgyToolSet(tools);
		expect(compiled.wirePayloadBytes).toBeLessThanOrEqual(AGY_MCP_TOOLS_BUDGET_BYTES);
		expect(compiled.compactionLevel).toBeGreaterThan(0);

		// Long tool name must be shortened bijectively so `mcp_n_<wire>` <= 60 chars.
		const wire = compiled.nfToWire.get(longName);
		expect(wire).toBeTruthy();
		if (!wire) return;
		expect((AGY_MCP_WIRE_PREFIX + wire).length).toBeLessThanOrEqual(60);
		expect(compiled.wireToNf.get(wire)).toBe(longName);

		// Verbatim documentation contains full descriptions and alias notes.
		expect(compiled.documentationMarkdown).toContain("<tool_documentation>");
		expect(compiled.documentationMarkdown).toContain("Special long MCP tool with const & oneOf");
		expect(compiled.documentationMarkdown).toContain(`(alias for ${longName})`);

		// Schema sanitization converted `const` -> `enum` and `oneOf` -> `anyOf`.
		const longDef = compiled.tools.find((t) => t.name === wire);
		const props = longDef?.inputSchema.properties as Record<string, Record<string, unknown>>;
		expect(props?.mode?.enum).toEqual(["strict"]);
		expect(Array.isArray(props?.target?.anyOf)).toBe(true);
	});

	test("compileAgyToolSet spills extreme tool counts (>250) into nf_call_tool overflow dispatcher", () => {
		const tools = Array.from({ length: 260 }, (_, i) => makeTool(`BigTool_${i}`, 250, 12));
		const compiled = compileAgyToolSet(tools, 12_000);
		expect(compiled.wirePayloadBytes).toBeLessThanOrEqual(12_000);
		expect(compiled.compactionLevel).toBe(3);
		expect(compiled.overflowNfNames.size).toBeGreaterThan(0);
		expect(compiled.tools.some((t) => t.name === "nf_call_tool")).toBe(true);
	});

	test("AgyMcpBridge suspends live tools/call over SSE, supports multimodal images, and fulfills precomputed parallel calls in 0ms", async () => {
		const bridge = new AgyMcpBridge([
			{
				name: "Read",
				description: "Read a file",
				inputSchema: {
					type: "object",
					properties: { path: { type: "string" } },
					required: ["path"],
				},
			},
			{
				name: "Screenshot",
				description: "Capture image",
				inputSchema: { type: "object", properties: {} },
			},
		]);
		activeBridges.push(bridge);

		// Wrong token rejected with 404.
		const badRes = await fetch(bridge.url.replace(/\/mcp\/.+$/, "/mcp/wrong"), {
			method: "POST",
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
		});
		expect(badRes.status).toBe(404);

		// Initialize & tools/list.
		const initRes = await fetch(bridge.url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
		});
		expect(initRes.status).toBe(200);
		expect(
			((await initRes.json()) as { result: { protocolVersion: string } }).result.protocolVersion,
		).toBe("2025-03-26");

		const listRes = await fetch(bridge.url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
		});
		const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
		expect(listJson.result.tools.map((t) => t.name)).toEqual(["Read", "Screenshot"]);

		// 1. Live suspended call with image result + `toolSummary` stripping.
		const arrived = Promise.withResolvers<IncomingBridgeToolCall>();
		bridge.setOnToolCall((call) => arrived.resolve(call));

		const callPromise = fetch(bridge.url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: {
					name: "Read",
					arguments: { path: "README.md", toolSummary: "Read README" },
					_meta: { progressToken: "tok-1" },
				},
			}),
		});

		const incoming = await arrived.promise;
		expect(incoming.nfName).toBe("Read");
		expect(incoming.args).toEqual({ path: "README.md" });
		expect(bridge.hasSuspendedCall(incoming.callId)).toBe(true);

		bridge.resolveSuspendedCall(incoming.callId, {
			text: "Hello world",
			images: [{ mediaType: "image/png", format: "png", base64: "AAAA" }],
		});

		const sseRes = await callPromise;
		expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
		const sseBody = await sseRes.text();
		const dataLine = sseBody
			.split("\n")
			.find((l) => l.startsWith("data: "))
			?.slice(6);
		expect(dataLine).toBeTruthy();
		if (!dataLine) return;
		const parsedRpc = JSON.parse(dataLine) as {
			id: number;
			result: { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> };
		};
		expect(parsedRpc.id).toBe(3);
		expect(parsedRpc.result.content).toEqual([
			{ type: "text", text: "Hello world" },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
		]);

		// 2. Precomputed parallel call resolves immediately without triggering onToolCall.
		let unexpectedCall = false;
		bridge.setOnToolCall(() => {
			unexpectedCall = true;
		});
		bridge.enqueuePrecomputedResult("Read", canonicalizeToolArgs({ path: "a.ts" }), {
			text: "contents of a.ts",
		});

		const fastRes = await fetch(bridge.url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 4,
				method: "tools/call",
				params: { name: "Read", arguments: { path: "a.ts" } },
			}),
		});
		expect(unexpectedCall).toBe(false);
		expect(fastRes.headers.get("content-type")).toContain("application/json");
		const fastJson = (await fastRes.json()) as {
			result: { content: Array<{ type: string; text: string }> };
		};
		expect(fastJson.result.content[0]?.text).toBe("contents of a.ts");
	});

	test("a result never answers a call with other arguments", async () => {
		const bridge = new AgyMcpBridge([
			{
				name: "Read",
				description: "",
				inputSchema: { type: "object", properties: { path: { type: "string" } } },
			},
		]);
		activeBridges.push(bridge);
		const read = (path: string) =>
			fetch(bridge.url, {
				method: "POST",
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: path,
					method: "tools/call",
					params: { name: "Read", arguments: { path } },
				}),
			}).then((response) => response.text());
		const calls: string[] = [];
		const arrived = Promise.withResolvers<string>();
		bridge.setOnToolCall((call) => {
			calls.push(call.canonicalArgs);
			arrived.resolve(call.callId);
		});

		// Ready before `/b` is asked for, and again while that call waits.
		bridge.enqueuePrecomputedResult("Read", canonicalizeToolArgs({ path: "/a" }), { text: "A" });
		const second = read("/b");
		const callId = await arrived.promise;
		bridge.enqueuePrecomputedResult("Read", canonicalizeToolArgs({ path: "/c" }), { text: "C" });
		bridge.resolveSuspendedCall(callId, { text: "B" });
		expect(await second).toContain('"text":"B"');
		expect(await read("/a")).toContain('"text":"A"');
		expect(calls).toEqual([canonicalizeToolArgs({ path: "/b" })]);
	});

	test("createStructuredOutputBridge exposes single schema tool and captures arguments", async () => {
		const bridge = createStructuredOutputBridge(
			{
				type: "object",
				properties: {
					safe: { type: "boolean" },
					reason: { type: "string" },
				},
				required: ["safe", "reason"],
			},
			"danger_check",
		);
		activeBridges.push(bridge);

		const listRes = await fetch(bridge.url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		});
		const list = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
		expect(list.result.tools.map((t) => t.name)).toEqual([STRUCTURED_OUTPUT_TOOL_NAME]);

		const callRes = await fetch(bridge.url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: {
					name: STRUCTURED_OUTPUT_TOOL_NAME,
					arguments: { safe: true, reason: "Read-only command", toolSummary: "emit" },
				},
			}),
		});
		expect(callRes.status).toBe(200);
		expect(bridge.captured()).toEqual({ safe: true, reason: "Read-only command" });
	});
});
