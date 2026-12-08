/**
 * Suspendable loopback Streamable HTTP MCP bridge for `agy acp`.
 *
 * Exposes NarraFork's full toolset (built-in, dynamic `/load`, external MCP, plugins) to an
 * isolated `agy acp` session via `session/new` `mcpServers`, while keeping tool execution,
 * permissions, DangerReflection, and streaming events 100% inside NarraFork's native AgentLoop.
 *
 * Key properties empirically verified against `agy` v1.5.25:
 * 1. `agy` silently drops large MCP tools when total `tools/list` JSON exceeds ~50KB.
 *    We therefore place 100% verbatim documentation in `<tool_documentation>` inside our
 *    custom agent prompt and progressively compact the `tools/list` schemas to <= 42KB.
 * 2. `agy` prefixes every tool from server `n` with `mcp_n_`. We maintain a deterministic
 *    bijection keeping `wireName.length <= 54` (`mcp_n_` + 54 <= 60 <= 64-char limit).
 * 3. `tools/call` suspends on an SSE (`text/event-stream`) response with periodic
 *    `notifications/progress` heartbeats so long-running NF tools and user permission waits
 *    never hit HTTP idle timeouts.
 * 4. Supports both live suspension AND 0ms fulfillment from precomputed parallel tool results
 *    so NF executes parallel tool batches natively while `agy` fetches each call result.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { sanitizeGeminiSchema } from "../gemini-tool-schema";
import type { ResolvedImage } from "../projection/turns";

export const AGY_MCP_SERVER_NAME = "n";
export const AGY_MCP_WIRE_PREFIX = `mcp_${AGY_MCP_SERVER_NAME}_`;
export const AGY_MCP_TOOLS_BUDGET_BYTES = 42_000;
const MAX_WIRE_NAME_LENGTH = 54; // `mcp_n_` (6) + 54 = 60 <= 64
const OVERFLOW_TOOL_WIRE_NAME = "nf_call_tool";
const HEARTBEAT_INTERVAL_MS = 15_000;

/** Normalized NF tool definition produced by `AntigravityProvider.formatTools`. */
export interface AgyToolInput {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export interface AgyMcpToolDef {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export interface CompiledAgyToolSet {
	tools: AgyMcpToolDef[];
	/** Bijective map from wire tool name (without `mcp_n_`) to NF tool name. */
	wireToNf: Map<string, string>;
	/** Bijective map from NF tool name to wire tool name (without `mcp_n_`). */
	nfToWire: Map<string, string>;
	/** NF tools that were routed through `nf_call_tool` due to extreme toolset size (>200 tools). */
	overflowNfNames: Set<string>;
	/** Complete verbatim tool documentation for embedding into `nf-bridge.md`. */
	documentationMarkdown: string;
	/** Deterministic hash of the full NF tool definitions to detect `/load` or config changes. */
	toolSetHash: string;
	/** Compaction level applied (0 = full, 1 = short param desc, 2 = no param desc, 3 = overflow). */
	compactionLevel: 0 | 1 | 2 | 3;
	/** Byte size of the serialized `tools/list` payload. */
	wirePayloadBytes: number;
}

export interface BridgeToolResult {
	text: string;
	isError?: boolean;
	images?: readonly ResolvedImage[];
}

export interface IncomingBridgeToolCall {
	/** Internal bridge call handle ID (distinct from NF `toolUseId` until claimed). */
	callId: string;
	nfName: string;
	wireName: string;
	args: Record<string, unknown>;
	canonicalArgs: string;
	arrivedAt: number;
}

interface PendingSuspendedCall {
	call: IncomingBridgeToolCall;
	resolve: (result: BridgeToolResult) => void;
	settled: boolean;
}

interface PrecomputedResultEntry {
	nfName: string;
	canonicalArgs: string;
	result: BridgeToolResult;
}

/** Deterministic canonical JSON string for matching tool calls between transcript & MCP. */
export function canonicalizeToolArgs(args: unknown): string {
	const sortValue = (val: unknown): unknown => {
		if (Array.isArray(val)) return val.map(sortValue);
		if (val && typeof val === "object") {
			const record = val as Record<string, unknown>;
			const sorted: Record<string, unknown> = {};
			for (const key of Object.keys(record).sort()) {
				if (record[key] !== undefined) sorted[key] = sortValue(record[key]);
			}
			return sorted;
		}
		return val;
	};
	return JSON.stringify(sortValue(args ?? {}));
}

/** Strip `agy`-injected synthetic keys (e.g. `toolSummary`) from MCP tool arguments. */
export function cleanAgyToolArgs(
	rawArgs: unknown,
	allowedKeys?: ReadonlySet<string>,
): Record<string, unknown> {
	if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return {};
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(rawArgs as Record<string, unknown>)) {
		if (key === "toolSummary" && !allowedKeys?.has("toolSummary")) continue;
		out[key] = value;
	}
	return out;
}

function sha8(input: string): string {
	return createHash("sha256").update(input).digest("hex").slice(0, 8);
}

function assignWireNames(tools: readonly AgyToolInput[]): {
	wireToNf: Map<string, string>;
	nfToWire: Map<string, string>;
} {
	const wireToNf = new Map<string, string>();
	const nfToWire = new Map<string, string>();

	for (const tool of tools) {
		const sanitized = tool.name.replace(/[^a-zA-Z0-9_-]/g, "_");
		let candidate = sanitized || `tool_${sha8(tool.name)}`;
		if (candidate.length > MAX_WIRE_NAME_LENGTH) {
			candidate = `${candidate.slice(0, MAX_WIRE_NAME_LENGTH - 9)}_${sha8(tool.name)}`;
		}
		if (candidate === OVERFLOW_TOOL_WIRE_NAME || wireToNf.has(candidate)) {
			const base = candidate.slice(0, MAX_WIRE_NAME_LENGTH - 9);
			let attempt = `${base}_${sha8(tool.name)}`;
			let counter = 1;
			while (attempt === OVERFLOW_TOOL_WIRE_NAME || wireToNf.has(attempt)) {
				attempt = `${base.slice(0, MAX_WIRE_NAME_LENGTH - 12)}_${sha8(`${tool.name}:${counter++}`)}`;
			}
			candidate = attempt;
		}
		wireToNf.set(candidate, tool.name);
		nfToWire.set(tool.name, candidate);
	}
	return { wireToNf, nfToWire };
}

function firstSentence(text: string, maxChars: number): string {
	const clean = text.replace(/\s+/g, " ").trim();
	if (!clean) return "";
	if (clean.length <= maxChars) return clean;
	return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

function normalizeRootSchema(schema: Record<string, unknown>): Record<string, unknown> {
	const sanitized = sanitizeGeminiSchema(schema);
	if (!sanitized.type) sanitized.type = "object";
	if (sanitized.type === "object" && !sanitized.properties) {
		sanitized.properties = {};
	}
	return sanitized;
}

function compactSchemaNode(
	node: unknown,
	maxDescChars: number | null,
	keepExamples: boolean,
): unknown {
	if (Array.isArray(node)) {
		return node.map((item) => compactSchemaNode(item, maxDescChars, keepExamples));
	}
	if (!node || typeof node !== "object") return node;
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
		if (key === "description") {
			if (maxDescChars === null || typeof value !== "string") continue;
			const shortened = firstSentence(value, maxDescChars);
			if (shortened) out[key] = shortened;
			continue;
		}
		if (key === "example" && !keepExamples) continue;
		if (key === "title" && maxDescChars === null) continue;
		if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
			const props: Record<string, unknown> = {};
			for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
				props[propName] = compactSchemaNode(propSchema, maxDescChars, keepExamples);
			}
			out.properties = props;
			continue;
		}
		if (key === "items") {
			out.items = compactSchemaNode(value, maxDescChars, keepExamples);
			continue;
		}
		if (key === "anyOf" && Array.isArray(value)) {
			out.anyOf = value.map((v) => compactSchemaNode(v, maxDescChars, keepExamples));
			continue;
		}
		out[key] = value;
	}
	return out;
}

function formatSchemaParamDoc(schema: Record<string, unknown>, indent = ""): string {
	const props = schema.properties as Record<string, Record<string, unknown>> | undefined;
	if (!props || typeof props !== "object") return "";
	const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
	const lines: string[] = [];
	for (const [name, prop] of Object.entries(props)) {
		if (!prop || typeof prop !== "object") continue;
		const typeStr = typeof prop.type === "string" ? prop.type : "any";
		const reqStr = required.has(name) ? " (required)" : "";
		const enumStr = Array.isArray(prop.enum)
			? ` [enum: ${prop.enum.join(", ")}]`
			: prop.const !== undefined
				? ` [const: ${JSON.stringify(prop.const)}]`
				: "";
		const desc = typeof prop.description === "string" ? `: ${prop.description.trim()}` : "";
		lines.push(`${indent}- \`${name}\` (${typeStr}${reqStr}${enumStr})${desc}`);
	}
	return lines.join("\n");
}

function buildDocumentationMarkdown(
	tools: readonly AgyToolInput[],
	nfToWire: ReadonlyMap<string, string>,
	overflowNfNames: ReadonlySet<string>,
): string {
	if (tools.length === 0) return "";
	const sections: string[] = [
		"<tool_documentation>",
		`All NarraFork tools are exposed via MCP with the prefix \`${AGY_MCP_WIRE_PREFIX}\`. Always invoke each tool by its declared \`${AGY_MCP_WIRE_PREFIX}*\` name below.`,
	];
	if (overflowNfNames.size > 0) {
		sections.push(
			`Tools marked [via ${AGY_MCP_WIRE_PREFIX}${OVERFLOW_TOOL_WIRE_NAME}] must be invoked by calling \`${AGY_MCP_WIRE_PREFIX}${OVERFLOW_TOOL_WIRE_NAME}\` with \`{ "tool_name": "<name>", "arguments": { ... } }\`.`,
		);
	}
	for (const tool of tools) {
		const wire = nfToWire.get(tool.name) ?? tool.name;
		const isOverflow = overflowNfNames.has(tool.name);
		const header = isOverflow
			? `### ${tool.name} [via ${AGY_MCP_WIRE_PREFIX}${OVERFLOW_TOOL_WIRE_NAME}]`
			: wire === tool.name
				? `### ${AGY_MCP_WIRE_PREFIX}${wire}`
				: `### ${AGY_MCP_WIRE_PREFIX}${wire} (alias for ${tool.name})`;
		const paramsDoc = formatSchemaParamDoc(tool.inputSchema);
		const parts = [header];
		if (tool.description?.trim()) parts.push(tool.description.trim());
		if (paramsDoc) parts.push(`Parameters:\n${paramsDoc}`);
		sections.push(parts.join("\n"));
	}
	sections.push("</tool_documentation>");
	return sections.join("\n\n");
}

function payloadBytes(tools: readonly AgyMcpToolDef[]): number {
	return Buffer.byteLength(JSON.stringify({ tools }), "utf8");
}

/**
 * Compile NF `ResolvedToolDefinition[]` into a 42KB-bounded MCP `tools/list` plus full verbatim
 * `<tool_documentation>` markdown for the isolated `nf-bridge.md` system prompt.
 */
export function compileAgyToolSet(
	tools: readonly AgyToolInput[],
	budgetBytes = AGY_MCP_TOOLS_BUDGET_BYTES,
): CompiledAgyToolSet {
	const { wireToNf, nfToWire } = assignWireNames(tools);
	const hash = createHash("sha256");
	for (const tool of tools) {
		hash.update(tool.name);
		hash.update("\0");
		hash.update(tool.description ?? "");
		hash.update("\0");
		hash.update(JSON.stringify(tool.inputSchema ?? {}));
		hash.update("\n");
	}
	const toolSetHash = hash.digest("hex");

	const normalizedSchemas = tools.map((t) => normalizeRootSchema(t.inputSchema ?? {}));
	const overflowNfNames = new Set<string>();

	const buildLevel = (
		toolDescLimit: number | null,
		paramDescLimit: number | null,
		keepExamples: boolean,
	): AgyMcpToolDef[] =>
		tools.map((tool, idx) => ({
			name: nfToWire.get(tool.name) ?? tool.name,
			description:
				toolDescLimit === null ? "" : firstSentence(tool.description || tool.name, toolDescLimit),
			inputSchema: compactSchemaNode(
				normalizedSchemas[idx],
				paramDescLimit,
				keepExamples,
			) as Record<string, unknown>,
		}));

	// Level 0: 1-line tool summary + full sanitized param schemas.
	let compiled = buildLevel(140, 200, true);
	let bytes = payloadBytes(compiled);
	let level: 0 | 1 | 2 | 3 = 0;

	if (bytes > budgetBytes) {
		// Level 1: tighter descriptions (80 chars on params, 96 chars on tool).
		compiled = buildLevel(96, 80, false);
		bytes = payloadBytes(compiled);
		level = 1;
	}

	if (bytes > budgetBytes) {
		// Level 2: strip parameter descriptions from wire schema (full docs remain in <tool_documentation>).
		compiled = buildLevel(64, null, false);
		bytes = payloadBytes(compiled);
		level = 2;
	}

	if (bytes > budgetBytes) {
		// Level 3: drop tool descriptions too; if STILL over budget (e.g. >200 tools), spill tail
		// tools into the `nf_call_tool` overflow dispatcher so zero tools are ever dropped by agy.
		const minimal = buildLevel(null, null, false);
		bytes = payloadBytes(minimal);
		level = 3;
		if (bytes <= budgetBytes) {
			compiled = minimal;
		} else {
			const overflowTool: AgyMcpToolDef = {
				name: OVERFLOW_TOOL_WIRE_NAME,
				description: "Invoke an additional NarraFork tool listed in tool_documentation.",
				inputSchema: {
					type: "object",
					properties: {
						tool_name: { type: "string" },
						arguments: { type: "object" },
					},
					required: ["tool_name"],
				},
			};
			const kept: AgyMcpToolDef[] = [];
			const reserve = Buffer.byteLength(JSON.stringify(overflowTool), "utf8") + 64;
			let running = 12; // `{"tools":[]}`
			for (let i = 0; i < minimal.length; i++) {
				const entry = minimal[i];
				if (!entry) continue;
				const entryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;
				if (running + entryBytes + reserve <= budgetBytes) {
					kept.push(entry);
					running += entryBytes;
				} else {
					const nfTool = tools[i];
					if (nfTool) overflowNfNames.add(nfTool.name);
				}
			}
			kept.push(overflowTool);
			compiled = kept;
			bytes = payloadBytes(compiled);
		}
	}

	return {
		tools: compiled,
		wireToNf,
		nfToWire,
		overflowNfNames,
		documentationMarkdown: buildDocumentationMarkdown(tools, nfToWire, overflowNfNames),
		toolSetHash,
		compactionLevel: level,
		wirePayloadBytes: bytes,
	};
}

function buildMcpCallToolResult(result: BridgeToolResult): {
	content: Array<
		{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
	>;
	isError?: boolean;
} {
	const content: Array<
		{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
	> = [];
	if (result.text || !result.images?.length) {
		content.push({ type: "text", text: result.text || "(empty result)" });
	}
	for (const img of result.images ?? []) {
		if (img?.base64 && img.mediaType) {
			content.push({
				type: "image",
				data: img.base64.replace(/^data:[^;]+;base64,/i, ""),
				mimeType: img.mediaType,
			});
		}
	}
	return {
		content,
		...(result.isError ? { isError: true } : {}),
	};
}

export class AgyMcpBridge {
	readonly compiled: CompiledAgyToolSet;
	private readonly token: string;
	private readonly sessionId = randomUUID();
	private readonly server: ReturnType<typeof Bun.serve>;
	private readonly toolAllowedKeys = new Map<string, Set<string>>();
	private readonly suspended = new Map<string, PendingSuspendedCall>();
	private readonly unclaimedQueue: IncomingBridgeToolCall[] = [];
	private readonly precomputedQueue: PrecomputedResultEntry[] = [];
	private onCallListener?: (call: IncomingBridgeToolCall) => void;
	private closed = false;

	constructor(tools: readonly AgyToolInput[], budgetBytes = AGY_MCP_TOOLS_BUDGET_BYTES) {
		this.compiled = compileAgyToolSet(tools, budgetBytes);
		for (const tool of tools) {
			const props = tool.inputSchema?.properties;
			if (props && typeof props === "object") {
				this.toolAllowedKeys.set(tool.name, new Set(Object.keys(props)));
			}
		}
		this.token = randomBytes(16).toString("hex");
		this.server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			idleTimeout: 255,
			fetch: (req) => this.handleHttpRequest(req),
		});
	}

	get url(): string {
		return `http://127.0.0.1:${this.server.port}/mcp/${this.token}`;
	}

	get acpMcpServerConfig() {
		return {
			type: "http" as const,
			name: AGY_MCP_SERVER_NAME,
			url: this.url,
			headers: [],
		};
	}

	/** Translate a wire tool name (with or without `mcp_n_` prefix) back to the NF tool name. */
	resolveNfToolName(rawName: string): string {
		const stripped = rawName.startsWith(AGY_MCP_WIRE_PREFIX)
			? rawName.slice(AGY_MCP_WIRE_PREFIX.length)
			: rawName;
		return this.compiled.wireToNf.get(stripped) ?? stripped;
	}

	/** Return allowed schema keys for a given NF tool (used to decide whether to strip `toolSummary`). */
	allowedKeysFor(nfName: string): ReadonlySet<string> | undefined {
		return this.toolAllowedKeys.get(nfName);
	}

	/** Subscribe to live tool calls that need NF execution (not satisfied by precomputed results). */
	setOnToolCall(listener: ((call: IncomingBridgeToolCall) => void) | undefined): void {
		this.onCallListener = listener;
	}

	/** Drain any arrived live calls that have not yet been claimed by a chat step. */
	drainUnclaimedCalls(): IncomingBridgeToolCall[] {
		if (this.unclaimedQueue.length === 0) return [];
		const copy = [...this.unclaimedQueue];
		this.unclaimedQueue.length = 0;
		return copy;
	}

	/** Check whether a specific suspended call handle is still waiting on HTTP. */
	hasSuspendedCall(callId: string): boolean {
		const entry = this.suspended.get(callId);
		return Boolean(entry && !entry.settled);
	}

	/** Resolve a currently suspended HTTP `tools/call` with the NF tool result. */
	resolveSuspendedCall(callId: string, result: BridgeToolResult): boolean {
		const entry = this.suspended.get(callId);
		if (!entry || entry.settled) return false;
		entry.settled = true;
		this.suspended.delete(callId);
		entry.resolve(result);
		return true;
	}

	/**
	 * Queue a precomputed result for a parallel batch call that `agy` has not yet requested over
	 * HTTP. When `agy` calls `tools/call` for it, the bridge returns the result in 0ms without
	 * suspending or emitting a new tool step.
	 */
	enqueuePrecomputedResult(nfName: string, canonicalArgs: string, result: BridgeToolResult): void {
		// If a matching suspended call already arrived while NF was executing, resolve it immediately!
		for (const [callId, entry] of this.suspended) {
			if (
				!entry.settled &&
				entry.call.nfName === nfName &&
				entry.call.canonicalArgs === canonicalArgs
			) {
				this.removeFromUnclaimed(callId);
				this.resolveSuspendedCall(callId, result);
				return;
			}
		}
		for (const [callId, entry] of this.suspended) {
			if (!entry.settled && entry.call.nfName === nfName) {
				this.removeFromUnclaimed(callId);
				this.resolveSuspendedCall(callId, result);
				return;
			}
		}
		this.precomputedQueue.push({ nfName, canonicalArgs, result });
	}

	/** Clear leftover precomputed results (e.g. when starting a new prompt turn). */
	clearPrecomputedResults(): void {
		this.precomputedQueue.length = 0;
	}

	/** Unblock every suspended HTTP `tools/call` with an error/cancelled message. */
	abortAllSuspended(reason = "Tool call cancelled"): void {
		this.unclaimedQueue.length = 0;
		this.precomputedQueue.length = 0;
		for (const [callId, entry] of this.suspended) {
			this.suspended.delete(callId);
			if (!entry.settled) {
				entry.settled = true;
				entry.resolve({ text: reason, isError: true });
			}
		}
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.abortAllSuspended("Session closed");
		try {
			this.server.stop(true);
		} catch {
			// Server already stopped.
		}
	}

	private removeFromUnclaimed(callId: string): void {
		const idx = this.unclaimedQueue.findIndex((c) => c.callId === callId);
		if (idx >= 0) this.unclaimedQueue.splice(idx, 1);
	}

	private takePrecomputed(nfName: string, canonicalArgs: string): BridgeToolResult | undefined {
		const exactIdx = this.precomputedQueue.findIndex(
			(item) => item.nfName === nfName && item.canonicalArgs === canonicalArgs,
		);
		if (exactIdx >= 0) {
			return this.precomputedQueue.splice(exactIdx, 1)[0]?.result;
		}
		const nameIdx = this.precomputedQueue.findIndex((item) => item.nfName === nfName);
		if (nameIdx >= 0) {
			return this.precomputedQueue.splice(nameIdx, 1)[0]?.result;
		}
		return undefined;
	}

	private async handleHttpRequest(req: Request): Promise<Response> {
		const url = new URL(req.url);
		if (url.pathname !== `/mcp/${this.token}`) {
			return new Response("Not Found", { status: 404 });
		}
		if (req.method === "GET") {
			return new Response(null, { status: 405 });
		}
		if (req.method === "DELETE") {
			return new Response(null, { status: 204 });
		}
		if (req.method !== "POST") {
			return new Response("Method Not Allowed", { status: 405 });
		}

		let body: { id?: string | number | null; method?: string; params?: Record<string, unknown> };
		try {
			body = (await req.json()) as typeof body;
		} catch {
			return Response.json(
				{ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
				{ status: 400 },
			);
		}

		const id = body.id;
		const method = body.method;

		if (method === "notifications/initialized" || method === "notifications/cancelled") {
			return new Response(null, { status: 202 });
		}

		if (method === "initialize") {
			const requestedVersion =
				typeof body.params?.protocolVersion === "string"
					? body.params.protocolVersion
					: "2025-03-26";
			return Response.json(
				{
					jsonrpc: "2.0",
					id,
					result: {
						protocolVersion: requestedVersion,
						capabilities: { tools: {} },
						serverInfo: { name: "narrafork-bridge", version: "1.0.0" },
					},
				},
				{ headers: { "Mcp-Session-Id": this.sessionId } },
			);
		}

		if (method === "ping") {
			return Response.json(
				{ jsonrpc: "2.0", id, result: {} },
				{ headers: { "Mcp-Session-Id": this.sessionId } },
			);
		}

		if (method === "tools/list") {
			return Response.json(
				{
					jsonrpc: "2.0",
					id,
					result: { tools: this.compiled.tools },
				},
				{ headers: { "Mcp-Session-Id": this.sessionId } },
			);
		}

		if (method === "tools/call") {
			return this.handleToolCall(id, body.params ?? {}, req.signal);
		}

		return Response.json({
			jsonrpc: "2.0",
			id,
			error: { code: -32601, message: `Method not found: ${String(method)}` },
		});
	}

	private handleToolCall(
		rpcId: string | number | null | undefined,
		params: Record<string, unknown>,
		reqSignal: AbortSignal,
	): Response {
		const rawWireName = typeof params.name === "string" ? params.name : "";
		const strippedWire = rawWireName.startsWith(AGY_MCP_WIRE_PREFIX)
			? rawWireName.slice(AGY_MCP_WIRE_PREFIX.length)
			: rawWireName;

		let nfName: string;
		let rawArgs: unknown = params.arguments;

		if (strippedWire === OVERFLOW_TOOL_WIRE_NAME) {
			const obj =
				rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
					? (rawArgs as Record<string, unknown>)
					: {};
			nfName = typeof obj.tool_name === "string" ? obj.tool_name : "";
			rawArgs = obj.arguments ?? {};
		} else {
			nfName = this.compiled.wireToNf.get(strippedWire) ?? strippedWire;
		}

		const args = cleanAgyToolArgs(rawArgs, this.toolAllowedKeys.get(nfName));
		const canonicalArgs = canonicalizeToolArgs(args);

		// Fast path: precomputed parallel result ready -> return immediately as JSON.
		const precomputed = this.takePrecomputed(nfName, canonicalArgs);
		if (precomputed) {
			return Response.json(
				{
					jsonrpc: "2.0",
					id: rpcId,
					result: buildMcpCallToolResult(precomputed),
				},
				{ headers: { "Mcp-Session-Id": this.sessionId } },
			);
		}

		const meta = params._meta as { progressToken?: string | number } | undefined;
		const progressToken = meta?.progressToken;
		const callId = randomUUID();
		const incoming: IncomingBridgeToolCall = {
			callId,
			nfName,
			wireName: strippedWire,
			args,
			canonicalArgs,
			arrivedAt: Date.now(),
		};

		const encoder = new TextEncoder();
		let heartbeat: ReturnType<typeof setInterval> | undefined;
		let progressCounter = 0;

		const stream = new ReadableStream<Uint8Array>({
			start: (controller) => {
				const finishWithResult = (result: BridgeToolResult) => {
					if (heartbeat) {
						clearInterval(heartbeat);
						heartbeat = undefined;
					}
					const payload = JSON.stringify({
						jsonrpc: "2.0",
						id: rpcId,
						result: buildMcpCallToolResult(result),
					});
					try {
						controller.enqueue(encoder.encode(`event: message\ndata: ${payload}\n\n`));
						controller.close();
					} catch {
						// Client already disconnected.
					}
				};

				const entry: PendingSuspendedCall = {
					call: incoming,
					resolve: finishWithResult,
					settled: false,
				};
				this.suspended.set(callId, entry);

				reqSignal.addEventListener(
					"abort",
					() => {
						if (heartbeat) {
							clearInterval(heartbeat);
							heartbeat = undefined;
						}
						entry.settled = true;
						this.suspended.delete(callId);
						this.removeFromUnclaimed(callId);
						try {
							controller.close();
						} catch {
							// Already closed.
						}
					},
					{ once: true },
				);

				heartbeat = setInterval(() => {
					if (entry.settled) return;
					progressCounter += 1;
					try {
						if (progressToken !== undefined) {
							const notif = JSON.stringify({
								jsonrpc: "2.0",
								method: "notifications/progress",
								params: { progressToken, progress: progressCounter },
							});
							controller.enqueue(encoder.encode(`event: message\ndata: ${notif}\n\n`));
						} else {
							controller.enqueue(encoder.encode(": keepalive\n\n"));
						}
					} catch {
						if (heartbeat) {
							clearInterval(heartbeat);
							heartbeat = undefined;
						}
					}
				}, HEARTBEAT_INTERVAL_MS);

				if (this.onCallListener) {
					this.onCallListener(incoming);
				} else {
					this.unclaimedQueue.push(incoming);
				}
			},
			cancel: () => {
				if (heartbeat) {
					clearInterval(heartbeat);
					heartbeat = undefined;
				}
				const entry = this.suspended.get(callId);
				if (entry) {
					entry.settled = true;
					this.suspended.delete(callId);
				}
				this.removeFromUnclaimed(callId);
			},
		});

		return new Response(stream, {
			status: 200,
			headers: {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache",
				Connection: "keep-alive",
				"Mcp-Session-Id": this.sessionId,
			},
		});
	}
}

export const STRUCTURED_OUTPUT_TOOL_NAME = "emit_structured_output";

export interface StructuredOutputBridgeHandle {
	url: string;
	acpMcpServerConfig: {
		type: "http";
		name: string;
		url: string;
		headers: [];
	};
	captured(): Record<string, unknown> | undefined;
	close(): void;
}

/**
 * Lightweight single-tool HTTP MCP bridge used by `generateWithMeta(..., { responseFormat })`
 * to enforce JSON-Schema structured output via tool calling.
 */
export function createStructuredOutputBridge(
	schema: Record<string, unknown>,
	schemaName: string,
	onCapture?: (payload: Record<string, unknown>) => void,
): StructuredOutputBridgeHandle {
	const token = randomBytes(16).toString("hex");
	const inputSchema = normalizeRootSchema(schema);
	const allowedKeys =
		inputSchema.properties && typeof inputSchema.properties === "object"
			? new Set(Object.keys(inputSchema.properties as Record<string, unknown>))
			: undefined;
	let capturedPayload: Record<string, unknown> | undefined;

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 120,
		fetch: async (req) => {
			const url = new URL(req.url);
			if (url.pathname !== `/mcp/${token}`) return new Response("Not Found", { status: 404 });
			if (req.method === "GET") return new Response(null, { status: 405 });
			if (req.method === "DELETE") return new Response(null, { status: 204 });
			if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

			const body = (await req.json().catch(() => null)) as {
				id?: string | number | null;
				method?: string;
				params?: Record<string, unknown>;
			} | null;
			if (!body) return new Response("Bad Request", { status: 400 });

			if (body.method === "notifications/initialized") {
				return new Response(null, { status: 202 });
			}
			if (body.method === "initialize") {
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					result: {
						protocolVersion: "2025-03-26",
						capabilities: { tools: {} },
						serverInfo: { name: "narrafork-structured", version: "1.0.0" },
					},
				});
			}
			if (body.method === "tools/list") {
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					result: {
						tools: [
							{
								name: STRUCTURED_OUTPUT_TOOL_NAME,
								description: `Emit the final structured JSON response conforming to schema "${schemaName}". Call this tool exactly once with all required fields.`,
								inputSchema,
							},
						],
					},
				});
			}
			if (body.method === "tools/call") {
				const args = cleanAgyToolArgs(body.params?.arguments, allowedKeys);
				capturedPayload = args;
				onCapture?.(args);
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					result: {
						content: [{ type: "text", text: "Structured output recorded. Stop now." }],
					},
				});
			}
			return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
		},
	});

	const bridgeUrl = `http://127.0.0.1:${server.port}/mcp/${token}`;
	return {
		url: bridgeUrl,
		acpMcpServerConfig: {
			type: "http",
			name: AGY_MCP_SERVER_NAME,
			url: bridgeUrl,
			headers: [],
		},
		captured: () => capturedPayload,
		close: () => {
			try {
				server.stop(true);
			} catch {
				// Already stopped.
			}
		},
	};
}
