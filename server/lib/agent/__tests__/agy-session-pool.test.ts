import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resetActiveUpstreamSession } from "../../../services/narrator-session-state";
import { AgyTransportError } from "../agy/acp-transport";
import { AGY_DENY_INTERNAL_PAYLOAD, AGY_HOOK_CLI_FLAG, evaluateAgyHook } from "../agy/agy-hook-cli";
import {
	AgySessionPool,
	buildAgyHookCommands,
	getAgySessionPool,
	pairTranscriptCalls,
	resetAgySessionPoolForTest,
	toolNamesOutsidePrefix,
} from "../agy/agy-session-pool";
import { agyBrainDir, agyTranscriptPath, removeAgySessionRecords } from "../agy/agy-transcript";
import { isRetryableError } from "../error-handling";
import type { NeutralTurn } from "../projection/turns";
import type { ParsedStreamEvent } from "../provider";

/**
 * Fake `agy` binary implemented in TypeScript/Bun and wrapped in a tiny launcher script
 * (`.cmd` on Windows, `#!/usr/bin/env sh` on Unix) so `AcpTransport` exercises real stdio
 * JSON-RPC framing AND real loopback HTTP MCP calls against `AgyMcpBridge`.
 */
const FAKE_AGY_TS = `
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const args = process.argv.slice(2);
const cwd = process.cwd();
const agentFile = join(cwd, ".agents", "agents", "nf-bridge.md");
const hooksFile = join(cwd, ".agents", "hooks.json");
const injectionFile = join(cwd, ".agents", "pending-injection.json");

let mcpUrl = "";
let sessionId = "";
let promptCount = 0;

function writeRpc(obj: unknown) {
	process.stdout.write(JSON.stringify(obj) + "\\n");
}

function appendTranscript(step: unknown) {
	const file = join((process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME) ?? "", ".gemini", "antigravity-cli", "brain", sessionId, ".system_generated", "logs", "transcript_full.jsonl");
	mkdirSync(dirname(file), { recursive: true });
	appendFileSync(file, JSON.stringify(step) + "\\n", "utf8");
}

async function callMcp(method: string, params?: unknown) {
	const res = await fetch(mcpUrl, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: Math.floor(Math.random() * 1e9), method, params }),
	});
	const ct = res.headers.get("content-type") ?? "";
	if (ct.includes("text/event-stream")) {
		const text = await res.text();
		const lines = text.split(/\\r?\\n/).filter((l) => l.startsWith("data: "));
		const last = lines[lines.length - 1]?.slice(6) ?? "{}";
		return JSON.parse(last);
	}
	return res.json();
}

const decoder = new TextDecoder();
let buf = "";
const reader = Bun.stdin.stream().getReader();

async function handleRequest(msg: any) {
	if (msg.method === "initialize") {
		writeRpc({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				protocolVersion: 1,
				agentInfo: { name: "fake-agy", version: "9.9.9-test" },
				agentCapabilities: { mcpCapabilities: { http: true } },
			},
		});
		return;
	}
	if (msg.method === "session/new") {
		sessionId = "fake-sess-" + Math.random().toString(36).slice(2, 10);
		const servers = msg.params?.mcpServers ?? [];
		mcpUrl = servers[0]?.url ?? "";
		if (mcpUrl) {
			await callMcp("initialize", { protocolVersion: "2025-03-26" });
			await callMcp("tools/list");
		}
		writeRpc({
			jsonrpc: "2.0",
			id: msg.id,
			result: {
				sessionId,
				configOptions: [
					{ id: "model", currentValue: "gemini-4-hydrogen", options: [{ value: "gemini-4-hydrogen" }, { value: "gemini-4-neon" }] },
					{ id: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }] },
				],
			},
		});
		return;
	}
	if (msg.method === "session/set_config_option") {
		writeRpc({ jsonrpc: "2.0", id: msg.id, result: {} });
		return;
	}
	if (msg.method === "session/close") {
		writeRpc({ jsonrpc: "2.0", id: msg.id, result: {} });
		return;
	}
	if (msg.method === "session/prompt") {
		promptCount += 1;
		const promptText = (msg.params?.prompt ?? [])
			.filter((b: any) => b.type === "text")
			.map((b: any) => b.text)
			.join("\\n");

		if (promptText.includes("TRIGGER_STRUCTURED") && mcpUrl) {
			await callMcp("tools/call", {
				name: "emit_structured_output",
				arguments: { verdict: "safe", rationale: "Read-only inspection" },
			});
			appendTranscript({
				type: "PLANNER_RESPONSE",
				status: "DONE",
				usage: { input_tokens: 40, cache_read_tokens: 0, output_tokens: 15 },
			});
			writeRpc({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
			return;
		}

		if (promptText.includes("TRIGGER_REFLECTION")) {
			writeRpc({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "REFLECTION_ALLOW" } },
				},
			});
			appendTranscript({
				type: "PLANNER_RESPONSE",
				status: "DONE",
				usage: { input_tokens: 25, cache_read_tokens: 0, output_tokens: 4 },
			});
			writeRpc({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
			return;
		}

		if (promptText.includes("PRINT_HOOKS")) {
			writeRpc({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: readFileSync(hooksFile, "utf8") },
					},
				},
			});
			writeRpc({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
			return;
		}

		if (promptText.includes("TRIGGER_SLOW")) {
			for (let i = 0; i < 6; i++) {
				writeRpc({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						sessionId,
						update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: String(i) } },
					},
				});
				await Bun.sleep(80);
			}
			writeRpc({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
			return;
		}

		if (promptText.trim() === "TRIGGER_PARALLEL_TOOLS" && mcpUrl) {
			writeRpc({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Planning parallel reads" } },
				},
			});
			appendTranscript({
				type: "PLANNER_RESPONSE",
				status: "DONE",
				usage: { input_tokens: 100, cache_read_tokens: 0, output_tokens: 30 },
				tool_calls: [
					{ name: "mcp_n_Lookup", args: { key: "alpha", toolSummary: "Lookup alpha" } },
					{ name: "mcp_n_Lookup", args: { key: "beta" } },
				],
			});
			const r1 = await callMcp("tools/call", { name: "Lookup", arguments: { key: "alpha", toolSummary: "Lookup alpha" } });
			const r2 = await callMcp("tools/call", { name: "Lookup", arguments: { key: "beta" } });
			const t1 = r1.result?.content?.[0]?.text ?? "";
			const t2 = r2.result?.content?.[0]?.text ?? "";
			const injected = existsSync(injectionFile) ? readFileSync(injectionFile, "utf8") : "";
			const hooksOk = existsSync(hooksFile) && existsSync(agentFile) ? "ISOLATED_OK" : "MISSING";
			writeRpc({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: \`RESULTS:\${t1}+\${t2}|INJ:\${injected.includes("MID_NOTE")}|HOOKS:\${hooksOk}\` },
					},
				},
			});
			appendTranscript({
				type: "PLANNER_RESPONSE",
				status: "DONE",
				usage: { input_tokens: 35, cache_read_tokens: 120, output_tokens: 20 },
			});
			writeRpc({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
			return;
		}

		// Subsequent turn on same persistent session.
		writeRpc({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId,
				update: { sessionUpdate: "usage_update", used: 300, size: 1048576 },
			},
		});
		writeRpc({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId,
				update: {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: \`TURN_\${promptCount}:\${promptText}\` },
				},
			},
		});
		appendTranscript({
			type: "PLANNER_RESPONSE",
			status: "DONE",
			usage: { input_tokens: 15, cache_read_tokens: 200, output_tokens: 10 },
		});
		writeRpc({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
	}
}

for (;;) {
	const { value, done } = await reader.read();
	if (done) break;
	buf += decoder.decode(value, { stream: true });
	const lines = buf.split(/\\r?\\n/);
	buf = lines.pop() ?? "";
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const parsed = JSON.parse(trimmed);
		if (parsed.method && parsed.id !== undefined) {
			void handleRequest(parsed);
		}
	}
}
`;

function createFakeAgyExecutable(dir: string): string {
	const scriptPath = join(dir, "fake-agy.ts");
	writeFileSync(scriptPath, FAKE_AGY_TS, "utf8");
	if (process.platform === "win32") {
		const cmdPath = join(dir, "fake-agy.cmd");
		writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
		return cmdPath;
	}
	const shPath = join(dir, "fake-agy.sh");
	writeFileSync(shPath, `#!/usr/bin/env sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, {
		mode: 0o755,
	});
	return shPath;
}

const LOOKUP_TOOLS = [
	{
		name: "Lookup",
		description: "Lookup a value by key",
		inputSchema: {
			type: "object",
			properties: { key: { type: "string" } },
			required: ["key"],
		},
	},
];

async function waitUntil(condition: () => boolean): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("condition not reached in time");
		await Bun.sleep(20);
	}
}

describe("AgySessionPool end-to-end ACP + MCP bridge", () => {
	const pools: AgySessionPool[] = [];
	const cleanupDirs: string[] = [];
	const cleanupTranscripts: string[] = [];

	afterEach(async () => {
		while (pools.length) await pools.pop()?.disposeAll();
		while (cleanupDirs.length) {
			const dir = cleanupDirs.pop();
			if (dir) rmSync(dir, { recursive: true, force: true });
		}
		while (cleanupTranscripts.length) {
			const sessionId = cleanupTranscripts.pop();
			if (sessionId) {
				const p = agyTranscriptPath(sessionId);
				rmSync(join(p, "..", "..", ".."), { recursive: true, force: true });
			}
		}
	});

	test("handles parallel tool suspension, concurrent reflection isolation on same stickySessionKey, mid-turn injection, persistent KV reuse, and structured output", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "agy-e2e-"));
		cleanupDirs.push(tempDir);
		const fakeExe = createFakeAgyExecutable(tempDir);
		const pool = new AgySessionPool();
		pools.push(pool);

		const tools = [
			{
				name: "Lookup",
				description: "Lookup a value by key",
				inputSchema: {
					type: "object",
					properties: { key: { type: "string" } },
					required: ["key"],
				},
			},
		];

		// 1. Step 1: Parent session requests TWO parallel Lookup calls via transcript + MCP suspension.
		const turns: NeutralTurn[] = [
			{
				kind: "input",
				items: [{ envelopeId: "u1", role: "user", text: "TRIGGER_PARALLEL_TOOLS", images: [] }],
			},
		];
		const step1Events: ParsedStreamEvent[] = [];
		for await (const ev of pool.runChatStep({
			executable: fakeExe,
			bareModel: "gemini-4-hydrogen",
			thoughtLevel: "low",
			systemPrompt: "System prompt",
			tools,
			turns,
			accountId: "acc-test",
			sessionKey: "narrator-shared",
			signal: AbortSignal.timeout(15_000),
		})) {
			step1Events.push(ev);
		}
		const sessionId = step1Events.find((e) => e.conversationId)?.conversationId;
		if (sessionId) cleanupTranscripts.push(sessionId);

		const toolUses = step1Events.flatMap((e) => e.toolUses ?? []);
		expect(toolUses).toHaveLength(2);
		expect(toolUses[0]?.name).toBe("Lookup");
		expect(toolUses[0]?.input).toEqual({ key: "alpha" });
		expect(toolUses[1]?.input).toEqual({ key: "beta" });
		expect(step1Events.find((e) => e.usage)?.usage?.inputTokens).toBe(100);

		// 2. While parent is SUSPENDED, run a concurrent reflection call as a one-off step!
		const refEvents: ParsedStreamEvent[] = [];
		for await (const ev of pool.runChatStep({
			executable: fakeExe,
			bareModel: "gemini-4-hydrogen",
			systemPrompt: "Reflection reviewer",
			tools: [],
			turns: [
				{
					kind: "input",
					items: [{ envelopeId: "r1", role: "user", text: "TRIGGER_REFLECTION", images: [] }],
				},
			],
			accountId: "acc-test",
			// The same key as the suspended parent: a one-off step must leave that session alone.
			sessionKey: "narrator-shared",
			ephemeral: true,
			signal: AbortSignal.timeout(15_000),
		})) {
			refEvents.push(ev);
		}
		const refSessId = refEvents.find((e) => e.conversationId)?.conversationId;
		if (refSessId) cleanupTranscripts.push(refSessId);
		expect(refSessId).not.toBe(sessionId);
		expect(refEvents.map((e) => e.text ?? "").join("")).toBe("REFLECTION_ALLOW");

		// 3. Resume the still-suspended parent session with BOTH tool results + mid-turn system injection!
		turns.push({
			kind: "assistant",
			envelopeId: "a1",
			items: toolUses.map((tu, idx) => ({
				kind: "tool_call",
				blockId: `tc-${idx}`,
				wireId: tu.toolUseId,
				name: tu.name,
				input: tu.input,
			})),
		});
		turns.push({
			kind: "tool_results",
			envelopeId: "tr1",
			results: toolUses.map((tu) => ({
				wireId: tu.toolUseId,
				name: tu.name,
				isError: false,
				text: tu.input.key === "alpha" ? "VAL_A" : "VAL_B",
				images: [],
			})),
		});
		turns.push({
			kind: "input",
			items: [{ envelopeId: "mid", role: "sys", text: "MID_NOTE", images: [] }],
		});

		const step2Events: ParsedStreamEvent[] = [];
		for await (const ev of pool.runChatStep({
			executable: fakeExe,
			bareModel: "gemini-4-hydrogen",
			thoughtLevel: "low",
			systemPrompt: "System prompt",
			tools,
			turns,
			accountId: "acc-test",
			sessionKey: "narrator-shared",
			signal: AbortSignal.timeout(15_000),
		})) {
			step2Events.push(ev);
		}
		const reply1 = step2Events.map((e) => e.text ?? "").join("");
		expect(reply1).toContain("RESULTS:VAL_A+VAL_B");
		expect(reply1).toContain("INJ:true");
		expect(reply1).toContain("HOOKS:ISOLATED_OK");
		expect(step2Events.find((e) => e.conversationId)?.conversationId).toBe(sessionId);
		expect(step2Events.find((e) => e.usage)?.usage?.cachedInputTokens).toBe(120);

		// 4. Turn 2 on the SAME stickySessionKey reuses the persistent session incrementally (TURN_2)!
		turns.push({
			kind: "assistant",
			envelopeId: "a2",
			items: [{ kind: "text", blockId: "t2", text: reply1 }],
		});
		turns.push({
			kind: "input",
			items: [{ envelopeId: "u2", role: "user", text: "FOLLOW_UP", images: [] }],
		});
		const step3Events: ParsedStreamEvent[] = [];
		for await (const ev of pool.runChatStep({
			executable: fakeExe,
			bareModel: "gemini-4-hydrogen",
			thoughtLevel: "low",
			systemPrompt: "System prompt",
			tools,
			turns,
			accountId: "acc-test",
			sessionKey: "narrator-shared",
			signal: AbortSignal.timeout(15_000),
		})) {
			step3Events.push(ev);
		}
		expect(step3Events.find((e) => e.conversationId)?.conversationId).toBe(sessionId);
		expect(step3Events.map((e) => e.text ?? "").join("")).toBe("TURN_2:FOLLOW_UP");
		expect(step3Events.find((e) => e.usage)?.usage?.contextWindow).toBe(1048576);

		// 5. Structured output via runGenerate + responseFormat.
		const gen = await pool.runGenerate({
			executable: fakeExe,
			bareModel: "gemini-4-hydrogen",
			text: "TRIGGER_STRUCTURED",
			systemInstruction: "Classify",
			accountId: "acc-test",
			options: {
				signal: AbortSignal.timeout(15_000),
				responseFormat: {
					type: "json_schema",
					name: "verdict",
					summaryField: "rationale",
					schema: {
						type: "object",
						properties: { verdict: { type: "string" }, rationale: { type: "string" } },
						required: ["verdict", "rationale"],
					},
				},
			},
		});
		expect(gen.structured).toEqual({ verdict: "safe", rationale: "Read-only inspection" });
		expect(gen.reasoningSummary).toBe("Read-only inspection");
		expect(gen.responseFormatDegraded).toBeUndefined();
		expect(gen.usage?.inputTokens).toBe(40);
	});

	test("handles user guidance & urgent guidance after suspended tool, manual clear-context reset hook, and compact systemPrompt rebuild", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "agy-guidance-"));
		cleanupDirs.push(tempDir);
		const fakeExe = createFakeAgyExecutable(tempDir);
		const pool = new AgySessionPool();
		resetAgySessionPoolForTest(pool);
		// Ensure singleton reset hook is wired against our pool.
		const wiredPool = getAgySessionPool();
		pools.push(wiredPool);

		const tools = [
			{
				name: "Lookup",
				description: "Lookup a value by key",
				inputSchema: {
					type: "object",
					properties: { key: { type: "string" } },
					required: ["key"],
				},
			},
		];

		// 1. Suspend on a tool call.
		const turns: NeutralTurn[] = [
			{
				kind: "input",
				items: [{ envelopeId: "u1", role: "user", text: "TRIGGER_PARALLEL_TOOLS", images: [] }],
			},
		];
		const step1: ParsedStreamEvent[] = [];
		for await (const ev of wiredPool.runChatStep({
			executable: fakeExe,
			bareModel: "gemini-4-hydrogen",
			systemPrompt: "Base system prompt",
			tools,
			turns,
			accountId: "acc-test",
			sessionKey: "narrator-guidance",
			signal: AbortSignal.timeout(15_000),
		})) {
			step1.push(ev);
		}
		const suspendedSessionId = step1.find((e) => e.conversationId)?.conversationId;
		if (suspendedSessionId) cleanupTranscripts.push(suspendedSessionId);
		const toolUses = step1.flatMap((e) => e.toolUses ?? []);
		expect(toolUses).toHaveLength(2);

		// 2. User sends GUIDANCE / URGENT GUIDANCE (role: "user") after tool results (e.g. interrupted tool + steer).
		// Must close suspended session cleanly (no zombie) and rebuild a NEW persistent session with user guidance as a real prompt!
		turns.push({
			kind: "assistant",
			envelopeId: "a1",
			items: toolUses.map((tu, idx) => ({
				kind: "tool_call",
				blockId: `tc-${idx}`,
				wireId: tu.toolUseId,
				name: tu.name,
				input: tu.input,
			})),
		});
		turns.push({
			kind: "tool_results",
			envelopeId: "tr1",
			results: toolUses.map((tu) => ({
				wireId: tu.toolUseId,
				name: tu.name,
				isError: true,
				text: "Tool execution interrupted by user",
				images: [],
			})),
		});
		turns.push({
			kind: "input",
			items: [{ envelopeId: "u-guide", role: "user", text: "URGENT_STEER_DIRECTION", images: [] }],
		});

		const guidedEvents: ParsedStreamEvent[] = [];
		for await (const ev of wiredPool.runChatStep({
			executable: fakeExe,
			bareModel: "gemini-4-hydrogen",
			systemPrompt: "Base system prompt",
			tools,
			turns,
			accountId: "acc-test",
			sessionKey: "narrator-guidance",
			signal: AbortSignal.timeout(15_000),
		})) {
			guidedEvents.push(ev);
		}
		const guidedSessionId = guidedEvents.find((e) => e.conversationId)?.conversationId;
		if (guidedSessionId) cleanupTranscripts.push(guidedSessionId);
		expect(guidedSessionId).toBeTruthy();
		expect(guidedSessionId).not.toBe(suspendedSessionId);
		const guidedReply = guidedEvents.map((e) => e.text ?? "").join("");
		expect(guidedReply).toContain("URGENT_STEER_DIRECTION");
		expect(guidedReply).toContain("Tool execution interrupted by user");

		// 3. Subsequent turn reuses the NEW persistent session (not ephemeral!).
		turns.push({
			kind: "assistant",
			envelopeId: "a2",
			items: [{ kind: "text", blockId: "t2", text: guidedReply }],
		});
		turns.push({
			kind: "input",
			items: [{ envelopeId: "u3", role: "user", text: "AFTER_GUIDANCE_NEXT", images: [] }],
		});
		const afterGuidanceEvents: ParsedStreamEvent[] = [];
		for await (const ev of wiredPool.runChatStep({
			executable: fakeExe,
			bareModel: "gemini-4-hydrogen",
			systemPrompt: "Base system prompt",
			tools,
			turns,
			accountId: "acc-test",
			sessionKey: "narrator-guidance",
			signal: AbortSignal.timeout(15_000),
		})) {
			afterGuidanceEvents.push(ev);
		}
		expect(afterGuidanceEvents.find((e) => e.conversationId)?.conversationId).toBe(guidedSessionId);
		expect(afterGuidanceEvents.map((e) => e.text ?? "").join("")).toBe(
			"TURN_2:AFTER_GUIDANCE_NEXT",
		);

		// 4. Manual CLEAR CONTEXT triggers resetActiveUpstreamSession even while idle -> closes session -> brand new session with clean slate!
		resetActiveUpstreamSession("narrator-guidance", { persistedIdentityCleared: true });
		await new Promise((r) => setTimeout(r, 30));

		const clearedEvents: ParsedStreamEvent[] = [];
		for await (const ev of wiredPool.runChatStep({
			executable: fakeExe,
			bareModel: "gemini-4-hydrogen",
			systemPrompt: "Base system prompt",
			tools,
			turns: [
				{
					kind: "input",
					items: [{ envelopeId: "u-fresh", role: "user", text: "FRESH_AFTER_CLEAR", images: [] }],
				},
			],
			accountId: "acc-test",
			sessionKey: "narrator-guidance",
			signal: AbortSignal.timeout(15_000),
		})) {
			clearedEvents.push(ev);
		}
		const clearedSessionId = clearedEvents.find((e) => e.conversationId)?.conversationId;
		if (clearedSessionId) cleanupTranscripts.push(clearedSessionId);
		expect(clearedSessionId).not.toBe(guidedSessionId);
		expect(clearedEvents.map((e) => e.text ?? "").join("")).toBe("TURN_1:FRESH_AFTER_CLEAR");

		// 5. Auto/manual COMPACT updates systemPrompt with summary -> triggers fresh session automatically even if resetUpstreamSession was false!
		const compactedEvents: ParsedStreamEvent[] = [];
		for await (const ev of wiredPool.runChatStep({
			executable: fakeExe,
			bareModel: "gemini-4-hydrogen",
			systemPrompt: "Base system prompt\n\n<context_summary>Compacted summary</context_summary>",
			tools,
			turns: [
				{
					kind: "input",
					items: [
						{ envelopeId: "u-post-compact", role: "user", text: "POST_COMPACT_MSG", images: [] },
					],
				},
			],
			accountId: "acc-test",
			sessionKey: "narrator-guidance",
			signal: AbortSignal.timeout(15_000),
		})) {
			compactedEvents.push(ev);
		}
		const compactedSessionId = compactedEvents.find((e) => e.conversationId)?.conversationId;
		if (compactedSessionId) cleanupTranscripts.push(compactedSessionId);
		expect(compactedSessionId).not.toBe(clearedSessionId);
		expect(compactedEvents.map((e) => e.text ?? "").join("")).toBe("TURN_1:POST_COMPACT_MSG");
		resetAgySessionPoolForTest();
	});

	/** One user turn against the fake `agy`. */
	function step(pool: AgySessionPool, executable: string, text: string, sessionKey?: string) {
		return pool.runChatStep({
			executable,
			bareModel: "gemini-4-hydrogen",
			systemPrompt: "Base system prompt",
			tools: LOOKUP_TOOLS,
			turns: [{ kind: "input", items: [{ envelopeId: "u", role: "user", text, images: [] }] }],
			accountId: "acc-test",
			sessionKey,
			signal: AbortSignal.timeout(15_000),
		});
	}

	async function collect(events: AsyncIterable<ParsedStreamEvent>) {
		const all: ParsedStreamEvent[] = [];
		for await (const event of events) all.push(event);
		return {
			text: all.map((event) => event.text ?? "").join(""),
			sessionId: all.find((event) => event.conversationId)?.conversationId ?? "",
		};
	}

	function setup() {
		const dir = mkdtempSync(join(tmpdir(), "agy-pool-"));
		cleanupDirs.push(dir);
		const pool = new AgySessionPool();
		pools.push(pool);
		return { pool, executable: createFakeAgyExecutable(dir) };
	}

	test("an account change waits for running steps, and new steps wait for the change", async () => {
		const { pool, executable } = setup();
		const order: string[] = [];
		const endStep = await pool.beginStep();
		const running = collect(step(pool, executable, "TRIGGER_SLOW", "narrator-a"))
			.then((result) => {
				order.push("step finished");
				return result;
			})
			.finally(endStep);
		const change = pool.changeAccount(async () => {
			order.push("account changed");
		});
		const next = pool.beginStep().then((release) => {
			order.push("next step started");
			release();
		});
		expect((await running).text).toBe("012345");
		await Promise.all([change, next]);
		expect(order).toEqual(["step finished", "account changed", "next step started"]);
	});

	test("a step that outlasts the wait fails as retryable", async () => {
		const { pool, executable } = setup();
		const endStep = await pool.beginStep();
		const started = Promise.withResolvers<void>();
		const running = (async () => {
			for await (const event of step(pool, executable, "TRIGGER_SLOW", "narrator-b")) {
				if (event.text) started.resolve();
			}
		})();
		const failure = running.then(
			() => null,
			(error: unknown) => error,
		);
		await started.promise;
		await pool.drainAndDispose(undefined, 10);
		const error = await failure;
		endStep();
		expect(error).toBeInstanceOf(AgyTransportError);
		expect(isRetryableError(error)).toBe(true);
	});

	test("waiting for an account change stops when the request is aborted", async () => {
		const { pool } = setup();
		const change = Promise.withResolvers<void>();
		const pending = pool.changeAccount(() => change.promise);
		const controller = new AbortController();
		const waiting = pool.beginStep(controller.signal);
		controller.abort(new Error("stopped by the user"));
		await expect(waiting).rejects.toThrow("stopped by the user");
		change.resolve();
		await pending;
	});

	test("closes idle sessions without a new request, and removes agy's record of them", async () => {
		const { pool, executable } = setup();
		const idle = await collect(step(pool, executable, "HELLO", "narrator-idle"));
		const suspended = await collect(
			step(pool, executable, "TRIGGER_PARALLEL_TOOLS", "narrator-waiting"),
		);
		cleanupTranscripts.push(idle.sessionId, suspended.sessionId);
		expect(existsSync(agyTranscriptPath(idle.sessionId))).toBe(true);

		pool.evictIdleSessions(Date.now() + 31 * 60_000);
		await waitUntil(() => !existsSync(agyBrainDir(idle.sessionId)));
		// Waiting for a tool result is not idle yet.
		expect(existsSync(agyBrainDir(suspended.sessionId))).toBe(true);
		pool.evictIdleSessions(Date.now() + 3 * 60 * 60_000);
		await waitUntil(() => !existsSync(agyBrainDir(suspended.sessionId)));
	});

	test("never deletes outside agy's session folder", async () => {
		const home = mkdtempSync(join(tmpdir(), "agy-home-"));
		cleanupDirs.push(home);
		const variable = process.platform === "win32" ? "USERPROFILE" : "HOME";
		const saved = process.env[variable];
		process.env[variable] = home;
		try {
			const other = agyBrainDir("someone-elses-session");
			mkdirSync(other, { recursive: true });
			for (const id of ["..", ".", "", "../../secret", "a/b", undefined]) {
				await removeAgySessionRecords(id);
			}
			expect(existsSync(other)).toBe(true);
			await removeAgySessionRecords("someone-elses-session");
			expect(existsSync(other)).toBe(false);
		} finally {
			process.env[variable] = saved;
		}
	});

	test("the tool hook starts for every name except NarraFork's own tools", () => {
		const matcher = new RegExp(toolNamesOutsidePrefix("mcp_n_"));
		for (const name of [
			"run_command",
			"manage_task",
			"mcp_other_Read",
			"mcp_n",
			"mcp",
			"call_mcp_tool",
			"",
		])
			expect(matcher.test(name)).toBe(true);
		for (const name of ["mcp_n_Read", "mcp_n_nf_call_tool"]) expect(matcher.test(name)).toBe(false);
	});

	test("the hook file follows agy's documented format and its command decides", async () => {
		const { pool, executable } = setup();
		const reply = await collect(step(pool, executable, "PRINT_HOOKS", "narrator-hooks"));
		cleanupTranscripts.push(reply.sessionId);
		const hooks = JSON.parse(reply.text);
		const [gate] = hooks.narrafork.PreToolUse;
		expect(gate.matcher).toBe(toolNamesOutsidePrefix("mcp_n_"));
		expect(hooks.narrafork.PreInvocation[0].command).toContain("pre-invoke");
		if (process.platform === "win32") return;
		const decide = async (name: string) => {
			const hook = Bun.spawn(["sh", "-c", gate.hooks[0].command], {
				stdin: new Blob([JSON.stringify({ toolCall: { name, args: {} } })]),
				stdout: "pipe",
			});
			return JSON.parse(await new Response(hook.stdout).text()).decision;
		};
		expect(await decide("run_command")).toBe("deny");
		expect(await decide("mcp_n_Read")).toBe("allow");
	});

	test("pairs recorded calls by arguments before names", () => {
		const recorded = [
			{ nfName: "Read", canonicalArgs: "/a" },
			{ nfName: "Read", canonicalArgs: "/b" },
		];
		const b = { nfName: "Read", canonicalArgs: "/b" };
		expect(pairTranscriptCalls(recorded, [b])).toEqual([
			[recorded[0] as (typeof recorded)[0], undefined],
			[recorded[1] as (typeof recorded)[0], b],
		]);
		const reworded = { nfName: "Read", canonicalArgs: "/a " };
		expect(pairTranscriptCalls(recorded, [b, reworded])[0]?.[1]).toBe(reworded);
	});

	test("compiled hook commands route through --agy-hook before shouldRunManager and never launch manager", async () => {
		const compiledCmds = buildAgyHookCommands({
			compiled: true,
			execPath: "D:\\narrafork\\dist\\narrafork.exe",
			allowedTool: "mcp_n_",
			gateScript: "C:\\tmp\\tool-gate.js",
			preInvokeScript: "C:\\tmp\\pre-invoke.js",
			injectionFile: "C:\\Users\\Test User\\.narrafork\\pending-injection.json",
		});
		expect(compiledCmds.gateCommand).toBe(
			`"D:\\narrafork\\dist\\narrafork.exe" ${AGY_HOOK_CLI_FLAG} tool-gate mcp_n_`,
		);
		expect(compiledCmds.preInvokeCommand).toBe(
			`"D:\\narrafork\\dist\\narrafork.exe" ${AGY_HOOK_CLI_FLAG} pre-invoke "C:\\Users\\Test User\\.narrafork\\pending-injection.json"`,
		);

		const devCmds = buildAgyHookCommands({
			compiled: false,
			execPath: "C:\\bun\\bun.exe",
			allowedTool: "mcp_n_",
			gateScript: "C:\\tmp\\tool-gate.js",
			preInvokeScript: "C:\\tmp\\pre-invoke.js",
			injectionFile: "C:\\tmp\\pending-injection.json",
		});
		expect(devCmds.gateCommand).toBe('"C:\\bun\\bun.exe" "C:\\tmp\\tool-gate.js" mcp_n_');
		expect(devCmds.preInvokeCommand).toBe('"C:\\bun\\bun.exe" "C:\\tmp\\pre-invoke.js"');

		// Guard: server/index.ts must intercept AGY_HOOK_CLI_FLAG before shouldRunManager so compiled
		// narrafork.exe hook invocations never enter runManager() and steal browser focus.
		const indexPath = fileURLToPath(new URL("../../../index.ts", import.meta.url));
		const indexSource = readFileSync(indexPath, "utf8");
		const hookIdx = indexSource.indexOf("AGY_HOOK_CLI_FLAG");
		const managerIdx = indexSource.indexOf("shouldRunManager(");
		expect(hookIdx).toBeGreaterThan(0);
		expect(managerIdx).toBeGreaterThan(hookIdx);

		// Unit evaluation of both hook actions. Everything but NarraFork's own tools is denied.
		const gate = (toolCall: unknown) =>
			JSON.parse(evaluateAgyHook(["tool-gate", "mcp_n_"], () => JSON.stringify({ toolCall })))
				.decision;
		expect(gate({ name: "mcp_n_Read" })).toBe("allow");
		expect(gate({ name: "run_command" })).toBe("deny");
		expect(gate({ name: "a_tool_added_later" })).toBe("deny");
		expect(gate({ name: "call_mcp_tool", args: { ServerName: "n" } })).toBe("allow");
		expect(gate({ name: "call_mcp_tool", args: { ServerName: "someone-else" } })).toBe("deny");
		expect(evaluateAgyHook(["tool-gate", "mcp_n_"], () => "not json")).toBe(
			AGY_DENY_INTERNAL_PAYLOAD,
		);
		const tempDir = mkdtempSync(join(tmpdir(), "agy-hook-cli-"));
		cleanupDirs.push(tempDir);
		const injectionFile = join(tempDir, "pending-injection.json");
		expect(evaluateAgyHook(["pre-invoke", injectionFile])).toBe("{}");

		writeFileSync(injectionFile, JSON.stringify({ text: "MID_TURN_UPDATE" }), "utf8");
		expect(JSON.parse(evaluateAgyHook(["pre-invoke", injectionFile]))).toEqual({
			injectSteps: [{ systemMessage: { systemMessage: "MID_TURN_UPDATE" } }],
		});
		expect(existsSync(injectionFile)).toBe(false);

		// Real subprocess execution through server/index.ts --agy-hook (must exit 0 immediately
		// without opening DB, instance lock, or server).
		const denyProc = Bun.spawn(
			[process.execPath, indexPath, AGY_HOOK_CLI_FLAG, "tool-gate", "mcp_n_"],
			{
				stdin: new Blob([JSON.stringify({ toolCall: { name: "manage_task" } })]),
				stdout: "pipe",
				stderr: "pipe",
				windowsHide: true,
			},
		);
		const [denyOut, denyExit] = await Promise.all([
			new Response(denyProc.stdout).text(),
			denyProc.exited,
		]);
		expect(denyExit).toBe(0);
		expect(JSON.parse(denyOut.trim())).toEqual(JSON.parse(AGY_DENY_INTERNAL_PAYLOAD));

		writeFileSync(injectionFile, JSON.stringify({ text: "SUBPROCESS_INJECT" }), "utf8");
		const preProc = Bun.spawn(
			[process.execPath, indexPath, AGY_HOOK_CLI_FLAG, "pre-invoke", injectionFile],
			{
				stdout: "pipe",
				stderr: "pipe",
				windowsHide: true,
			},
		);
		const [preOut, preExit] = await Promise.all([
			new Response(preProc.stdout).text(),
			preProc.exited,
		]);
		expect(preExit).toBe(0);
		expect(JSON.parse(preOut.trim())).toEqual({
			injectSteps: [{ systemMessage: { systemMessage: "SUBPROCESS_INJECT" } }],
		});
		expect(existsSync(injectionFile)).toBe(false);
	});
});
