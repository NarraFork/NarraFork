import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod/v4";
import { AppError } from "../../errors";
import type { AnthropicProviderConfig, OpenAIProviderConfig } from "../../settings";
import { AnthropicProvider } from "../anthropic-provider";
import { OpenAIProvider } from "../openai-provider";
import type { ChatParams, DbMessage, ProviderAdapter } from "../provider";
import {
	classifyToolAdditions,
	defaultToolLoadingModes,
	DEFERRED_TOOL_PLACEHOLDER,
	deriveToolLoadingState,
	epochRecordOf,
	formatRequestTools,
	latestToolLoadingEpoch,
	projectToolLoadingHistory,
	protocolsWithToolAppending,
	resolveLoadableToolDefinition,
	resolveToolLoadingStrategy,
	selectRequestTools,
	ToolEpochError,
	toolLoadingChangeOf,
	toolLoadingDrift,
	type ToolLoadingState,
	type ToolLoadingStrategy,
} from "../tool-loading";
import { toolRegistry } from "../tool-registry";
import type { ResolvedToolDefinition } from "../types";

function tool(name: string): ResolvedToolDefinition {
	return {
		name,
		description: `${name} tool`,
		parameters: z.object({ value: z.string() }),
		execute: async () => ({ output: "", isError: false }),
	} as unknown as ResolvedToolDefinition;
}

const READ = tool("Read");
const EVAL = tool("Eval");
const TERMINAL = tool("Terminal");
const CANDIDATES = [READ, EVAL, TERMINAL];
const MANAGED = new Set(["Eval", "Terminal"]);
const resolveDefinition = (name: string) => CANDIDATES.find((t) => t.name === name) ?? null;

let rowId = 0;
function row(role: DbMessage["role"], text: string, extra: Partial<DbMessage> = {}): DbMessage {
	rowId++;
	return {
		id: `row-${rowId}`,
		role,
		contentJson: [{ type: "text", text }],
		contentText: text,
		parentToolUseId: null,
		messageUuid: null,
		...extra,
	};
}

function notice(kind: "tool_loaded" | "tool_unloaded", toolNames: string[]): DbMessage {
	const text = `[${kind} ${toolNames.join(",")}]`;
	return row("user", text, {
		contentJson: [{ type: kind, toolName: toolNames[0], toolNames, text }],
	});
}

describe("frozen tool definitions", () => {
	test("notice definitions survive registry schema changes and disappearance", () => {
		const message = notice("tool_loaded", ["Eval"]);
		(message.contentJson as Record<string, unknown>[])[0].definitionSnapshots = [
			{
				name: "Eval",
				description: "original",
				parameters: { type: "object", properties: { old: { type: "string" } } },
			},
		];
		const state = deriveToolLoadingState([message], MANAGED, ["Eval"]);
		const projected = projectToolLoadingHistory([message], state, "custom_injection", () => null);
		expect(projected[0].contentText).toContain('"description":"original"');
		expect(projected[0].contentText).toContain('"old"');
	});

	test("projection uses the same candidates and never fills missing ones from the registry", () => {
		const name = "CandidateOnly";
		const candidate = { ...tool(name), description: "candidate view" };
		const message = notice("tool_loaded", [name]);
		toolRegistry.register({ ...candidate, description: "registry view" });
		try {
			for (const candidates of [[candidate], []]) {
				const state = deriveToolLoadingState(
					[message],
					new Set([name]),
					[name],
					undefined,
					candidates,
				);
				expect(state.candidates).toBe(candidates);
				let registryReads = 0;
				const projected = projectToolLoadingHistory(
					[message],
					state,
					"custom_injection",
					(toolName) => {
						registryReads++;
						return resolveLoadableToolDefinition(toolName);
					},
				);
				expect(registryReads).toBe(0);
				expect(projected[0].contentText).not.toContain("registry view");
				if (candidates.length) {
					expect(projected[0].contentText).toContain('"description":"candidate view"');
				} else {
					expect(projected[0]).toBe(message);
				}
			}
		} finally {
			toolRegistry.unregister(name);
		}
	});

	test("epoch base uses frozen JSON even with the legacy replacement strategy", () => {
		const state = deriveToolLoadingState([], MANAGED, ["Eval"], {
			toolNames: ["Eval"],
			definitionSnapshots: [
				{ name: "Eval", description: "frozen", parameters: { type: "object" } },
			],
		});
		expect(
			selectRequestTools(CANDIDATES, state, "custom_injection").tools.find(
				(item) => item.name === "Eval",
			)?.description,
		).toBe("frozen");
		expect(
			selectRequestTools(CANDIDATES, state, "replace_tools").tools.find(
				(item) => item.name === "Eval",
			)?.description,
		).toBe("frozen");
	});
});

describe("prefix tool addition admission", () => {
	const prefix = { contract: "contract-ref", parts: [], tools: "tools-ref" };

	test("initial and legacy loading remain available before a unified baseline", () => {
		expect(classifyToolAdditions(undefined, ["SwitchDevice", "Terminal"])).toEqual({
			allowed: ["SwitchDevice", "Terminal"],
			blocked: [],
		});
		expect(
			classifyToolAdditions({ toolNames: [], strategy: "replace_tools" }, ["Terminal"]),
		).toEqual({
			allowed: ["Terminal"],
			blocked: [],
		});
	});

	test("replacement strategy reports only undeclared names, not unrelated base tools", () => {
		const epoch = {
			prefix,
			toolNames: [],
			baseToolNames: ["Read", "Terminal"],
			strategy: "replace_tools" as const,
		};
		expect(classifyToolAdditions(epoch, ["Terminal", "SwitchDevice", "Read", "WebFetch"])).toEqual({
			allowed: ["Terminal", "Read"],
			blocked: ["SwitchDevice", "WebFetch"],
		});
		expect(classifyToolAdditions({ ...epoch, strategy: undefined }, ["SwitchDevice"])).toEqual({
			allowed: [],
			blocked: ["SwitchDevice"],
		});
	});

	test.each([
		"anthropic_tool_addition",
		"anthropic_deferred_tail",
		"openai_additional_tools",
		"kimi_system_tools",
		"custom_injection",
	] as const)(
		"published compatible strategy %s permits automatic device and resident additions",
		(strategy) => {
			expect(
				classifyToolAdditions({ prefix, toolNames: [], baseToolNames: ["Read"], strategy }, [
					"SwitchDevice",
					"Terminal",
				]),
			).toEqual({
				allowed: ["SwitchDevice", "Terminal"],
				blocked: [],
			});
		},
	);

	test("an explicit empty mode list never gains custom injection as a fallback", () => {
		const target = { protocol: "completions-compatible" as const };
		const enabled = resolveToolLoadingStrategy("glm-5.1", target);
		const disabled = resolveToolLoadingStrategy("glm-5.1", target, []);
		expect(enabled).toBe("custom_injection");
		expect(disabled).toBe("replace_tools");
		expect(
			classifyToolAdditions({ prefix, toolNames: [], strategy: disabled }, ["Terminal"]).blocked,
		).toEqual(["Terminal"]);
	});
});

describe("tool loading strategy resolution", () => {
	test("name defaults honour the documented version floors", () => {
		expect(defaultToolLoadingModes("claude-opus-5-5")).toEqual(["anthropic_tool_addition"]);
		expect(defaultToolLoadingModes("claude-opus-4-8")).toEqual(["anthropic_tool_addition"]);
		expect(defaultToolLoadingModes("claude-opus-4-7")).toEqual([]);
		expect(defaultToolLoadingModes("claude-sonnet-5-5")).toEqual(["anthropic_tool_addition"]);
		expect(defaultToolLoadingModes("claude-sonnet-5")).toEqual([]);
		expect(defaultToolLoadingModes("claude-3-5-sonnet-20241022")).toEqual([]);
		expect(defaultToolLoadingModes("claude-fable-5")).toEqual(["anthropic_tool_addition"]);
		// An id without a parseable version stays enabled.
		expect(defaultToolLoadingModes("claude-custom")).toEqual(["anthropic_tool_addition"]);

		expect(defaultToolLoadingModes("gpt-5.4")).toEqual(["openai_additional_tools"]);
		expect(defaultToolLoadingModes("gpt-5.1-codex")).toEqual([]);
		expect(defaultToolLoadingModes("gpt-4o")).toEqual([]);
		expect(defaultToolLoadingModes("gpt-5.5", { codexBackend: true })).toEqual([]);
		expect(defaultToolLoadingModes("gpt-5.6-sol", { codexBackend: true })).toEqual([
			"openai_additional_tools",
		]);
		expect(defaultToolLoadingModes("gpt-6-astra", { codexBackend: true })).toEqual([
			"openai_additional_tools",
		]);

		// Open-weights gpt-oss is served by third parties and falls to the generic default.
		expect(defaultToolLoadingModes("gpt-oss-120b")).toEqual(["custom_injection"]);

		expect(defaultToolLoadingModes("deepseek-v4-pro")).toEqual(["anthropic_deferred_tail"]);
		expect(defaultToolLoadingModes("anthropic:glm-5.1")).toEqual(["custom_injection"]);

		expect(defaultToolLoadingModes("kimi-k3")).toEqual(["kimi_system_tools", "custom_injection"]);
		expect(defaultToolLoadingModes("moonshot:kimi-k3.5")).toEqual([
			"kimi_system_tools",
			"custom_injection",
		]);
		expect(defaultToolLoadingModes("kimi-for-coding")).toEqual([
			"kimi_system_tools",
			"custom_injection",
		]);
		expect(defaultToolLoadingModes("k3-256k")).toEqual(["kimi_system_tools", "custom_injection"]);
		// K2.x and the highspeed coding model reject a tool-bearing system message.
		expect(defaultToolLoadingModes("kimi-k2.7-code")).toEqual(["custom_injection"]);
		expect(defaultToolLoadingModes("kimi-for-coding-highspeed")).toEqual(["custom_injection"]);
		expect(defaultToolLoadingModes("kimi-latest")).toEqual(["custom_injection"]);
	});

	test("Kimi uses system tools on Chat Completions and injection elsewhere", () => {
		expect(resolveToolLoadingStrategy("kimi-k3", { protocol: "completions-compatible" })).toBe(
			"kimi_system_tools",
		);
		expect(resolveToolLoadingStrategy("kimi-k3", { protocol: "anthropic-messages" })).toBe(
			"custom_injection",
		);
		expect(resolveToolLoadingStrategy("kimi-k3", { protocol: "openai-responses" })).toBe(
			"custom_injection",
		);
	});

	test("a mode is only used on the protocol it targets", () => {
		const anthropic = { protocol: "anthropic-messages" as const };
		const completions = { protocol: "completions-compatible" as const };
		expect(resolveToolLoadingStrategy("claude-opus-5-5", anthropic)).toBe(
			"anthropic_tool_addition",
		);
		expect(resolveToolLoadingStrategy("claude-opus-5-5", completions)).toBe("replace_tools");
		expect(resolveToolLoadingStrategy("glm-5.1", completions)).toBe("custom_injection");
		expect(resolveToolLoadingStrategy("glm-5.1", undefined)).toBe("replace_tools");
		// The gateway's routed name decides the defaults.
		expect(
			resolveToolLoadingStrategy("nug-alias", { protocol: "openai-responses", model: "gpt-5.5" }),
		).toBe("openai_additional_tools");
	});

	test("declared card modes replace the defaults; an empty list disables", () => {
		const anthropic = { protocol: "anthropic-messages" as const };
		expect(resolveToolLoadingStrategy("claude-opus-5-5", anthropic, [])).toBe("replace_tools");
		expect(
			resolveToolLoadingStrategy("claude-opus-5-5", anthropic, [
				"openai_additional_tools",
				"bogus",
				"custom_injection",
			]),
		).toBe("custom_injection");
		expect(resolveToolLoadingStrategy("claude-opus-5-5", anthropic, null)).toBe(
			"anthropic_tool_addition",
		);
	});
});

describe("tool loading state", () => {
	test("tools loaded without a notice row belong to the base set", () => {
		const state = deriveToolLoadingState(
			[row("user", "hi"), notice("tool_loaded", ["Eval"])],
			MANAGED,
			["Eval", "Terminal"],
		);
		expect([...state.base]).toEqual(["Terminal"]);
		expect(state.loaded).toEqual(["Eval"]);
		expect([...state.current].sort()).toEqual(["Eval", "Terminal"]);
	});

	test("an unload inside the history keeps the tool in the base set", () => {
		const state = deriveToolLoadingState(
			[notice("tool_unloaded", ["Terminal"]), notice("tool_loaded", ["Terminal"])],
			MANAGED,
			["Terminal"],
		);
		expect([...state.base]).toEqual(["Terminal"]);
		expect(state.loaded).toEqual(["Terminal"]);
	});

	test("legacy rows naming a routine id expand to its registry tools", () => {
		const legacy = row("user", "loaded", {
			contentJson: [{ type: "tool_loaded", toolName: "Eval", text: "loaded" }],
		});
		const state = deriveToolLoadingState([legacy], MANAGED, ["Eval"]);
		expect(state.loaded).toEqual(["Eval"]);
		expect(state.base.size).toBe(0);
	});
});

function format(tools: ResolvedToolDefinition[]): unknown[] {
	return tools.map((t) => ({ name: t.name }));
}

describe("request tool array", () => {
	const state: ToolLoadingState = deriveToolLoadingState(
		[notice("tool_loaded", ["Eval"])],
		MANAGED,
		["Eval", "Terminal"],
	);

	test("replace_tools follows the currently loaded set", () => {
		expect(formatRequestTools(format, CANDIDATES, state, "replace_tools")).toEqual([
			{ name: "Read" },
			{ name: "Eval" },
			{ name: "Terminal" },
		]);
	});

	test("a unified baseline ignores registry additions, removals and replacement loading", () => {
		const snapshots = [
			{ name: "Read", description: "frozen Read", parameters: { type: "object" } },
			{ name: "Eval", description: "frozen Eval", parameters: { type: "object" } },
		];
		const state = deriveToolLoadingState([], MANAGED, ["Terminal"], {
			toolNames: ["Eval"],
			baseToolNames: ["Read", "Eval"],
			definitionSnapshots: snapshots,
		});
		const changedCandidates = [{ ...EVAL, description: "registry replacement" }, TERMINAL];
		for (const strategy of [
			"replace_tools",
			"custom_injection",
			"openai_additional_tools",
		] as const) {
			const selected = selectRequestTools(changedCandidates, state, strategy);
			expect(selected.tools.map(({ name, description }) => ({ name, description }))).toEqual([
				{ name: "Read", description: "frozen Read" },
				{ name: "Eval", description: "frozen Eval" },
			]);
		}
	});

	test("additive modes keep only the base set", () => {
		for (const strategy of ["openai_additional_tools", "custom_injection"] as const) {
			expect(formatRequestTools(format, CANDIDATES, state, strategy)).toEqual([
				{ name: "Read" },
				{ name: "Terminal" },
			]);
		}
		expect(formatRequestTools(format, CANDIDATES, state, "anthropic_tool_addition")).toEqual([
			{ name: "Read" },
			{ name: "Terminal" },
			DEFERRED_TOOL_PLACEHOLDER,
		]);
	});

	test("the deferred tail appends loaded tools after the placeholder", () => {
		expect(formatRequestTools(format, CANDIDATES, state, "anthropic_deferred_tail")).toEqual([
			{ name: "Read" },
			{ name: "Terminal" },
			DEFERRED_TOOL_PLACEHOLDER,
			{ name: "Eval", defer_loading: true },
		]);
	});

	test("the array is identical before and after a load", () => {
		const before = deriveToolLoadingState([row("user", "hi")], MANAGED, []);
		const after = deriveToolLoadingState(
			[row("user", "hi"), notice("tool_loaded", ["Eval"])],
			MANAGED,
			["Eval"],
		);
		for (const strategy of [
			"anthropic_tool_addition",
			"openai_additional_tools",
			"custom_injection",
		] as const) {
			expect(formatRequestTools(format, CANDIDATES, after, strategy)).toEqual(
				formatRequestTools(format, CANDIDATES, before, strategy),
			);
		}
		// The tail only grows at its end.
		const tailBefore = formatRequestTools(format, CANDIDATES, before, "anthropic_deferred_tail");
		const tailAfter = formatRequestTools(format, CANDIDATES, after, "anthropic_deferred_tail");
		expect(tailAfter.slice(0, tailBefore.length)).toEqual(tailBefore);
	});
});

describe("history projection", () => {
	const rows = () => [
		notice("tool_loaded", ["Eval"]),
		notice("tool_unloaded", ["Eval"]),
		notice("tool_loaded", ["Eval"]),
	];
	const state = (messages: DbMessage[]) => deriveToolLoadingState(messages, MANAGED, ["Eval"]);

	function project(strategy: ToolLoadingStrategy) {
		const messages = rows();
		return projectToolLoadingHistory(messages, state(messages), strategy, resolveDefinition);
	}

	test("inline additions declare once; unload and reload are availability notices", () => {
		const projected = project("anthropic_tool_addition");
		const changes = projected.map(toolLoadingChangeOf);
		expect(changes[0]?.additions.map((a) => [a.name, !!a.definition])).toEqual([["Eval", true]]);
		expect(changes[0]?.removals).toEqual([]);
		expect(changes[1]).toBeUndefined();
		expect(changes[2]).toBeUndefined();
		expect(projected[1].contentText).toBe("[tool_unloaded Eval]");
		expect(projected[2].contentText).toBe("[tool_loaded Eval]");
	});

	test("one notice for several tools declares what a notice each would, in the same order", () => {
		const names = ["Eval", "Terminal"];
		const epoch = { toolNames: [], markerId: undefined };
		const declared = (messages: DbMessage[], strategy: ToolLoadingStrategy) => {
			const loading = deriveToolLoadingState(messages, MANAGED, names, epoch);
			const projected = projectToolLoadingHistory(messages, loading, strategy, resolveDefinition);
			return {
				additions: projected.flatMap((row) => toolLoadingChangeOf(row)?.additions ?? []),
				schemas: projected
					.flatMap((row) => (row.contentText ?? "").split("\n"))
					.filter((line) => line.startsWith('{"name"')),
				drift: toolLoadingDrift(messages, loading),
				tools: formatRequestTools(format, CANDIDATES, loading, strategy),
			};
		};
		for (const strategy of [
			"anthropic_tool_addition",
			"anthropic_deferred_tail",
			"openai_additional_tools",
			"kimi_system_tools",
			"custom_injection",
		] as const) {
			const merged = declared([notice("tool_loaded", names)], strategy);
			expect(merged).toEqual(
				declared(
					names.map((name) => notice("tool_loaded", [name])),
					strategy,
				),
			);
			expect(merged.additions.length + merged.schemas.length).toBe(2);
			expect(merged.drift).toEqual({ loads: [], unloads: [] });
		}
	});

	test("the deferred tail references tools by name and sends no removals", () => {
		const changes = project("anthropic_deferred_tail").map(toolLoadingChangeOf);
		expect(changes[0]?.additions).toEqual([{ name: "Eval" }]);
		expect(changes[1]).toBeUndefined();
		expect(changes[2]).toBeUndefined();
	});

	test("a removal never names a base tool that no longer resolves", () => {
		const messages = [notice("tool_unloaded", ["Terminal"])];
		const loadingState = deriveToolLoadingState(messages, MANAGED, []);
		expect([...loadingState.base]).toEqual(["Terminal"]);
		const projected = projectToolLoadingHistory(
			messages,
			loadingState,
			"anthropic_tool_addition",
			(name) => (name === "Terminal" ? null : resolveDefinition(name)),
		);
		expect(toolLoadingChangeOf(projected[0])).toBeUndefined();
	});

	test("additional_tools declares a tool once per epoch", () => {
		const changes = project("openai_additional_tools").map(toolLoadingChangeOf);
		expect(changes[0]?.additions.map((a) => a.name)).toEqual(["Eval"]);
		expect(changes[1]).toBeUndefined();
		expect(changes[2]).toBeUndefined();
	});

	test("custom injection writes the schema into the first load notice", () => {
		const projected = project("custom_injection");
		expect(projected[0].contentText).toContain("<tool_definitions>");
		expect(projected[0].contentText).toContain('"name":"Eval"');
		expect(projected[1].contentText).not.toContain("<tool_definitions>");
		expect(projected[2].contentText).not.toContain("<tool_definitions>");
		expect((projected[0].contentJson as Array<{ text: string }>)[0].text).toBe(
			projected[0].contentText ?? "",
		);
	});

	test("replace_tools leaves rows untouched", () => {
		const messages = rows();
		const projected = projectToolLoadingHistory(
			messages,
			state(messages),
			"replace_tools",
			resolveDefinition,
		);
		expect(projected).toEqual(messages);
		expect(projected.map(toolLoadingChangeOf)).toEqual([undefined, undefined, undefined]);
	});
});

// === Wire shapes ===

const ORIGINAL_FETCH = globalThis.fetch;
let captured: Array<{ headers: Headers; body: Record<string, unknown> }> = [];

function captureFetch(): void {
	captured = [];
	globalThis.fetch = (async (_input, init) => {
		captured.push({
			headers: new Headers(init?.headers),
			body: JSON.parse(String(init?.body)) as Record<string, unknown>,
		});
		return new Response("upstream unavailable", { status: 500 });
	}) as typeof fetch;
}

afterEach(() => {
	globalThis.fetch = ORIGINAL_FETCH;
	captured = [];
});

async function send(adapter: ProviderAdapter, params: ChatParams) {
	const iterator = adapter.chat(params)[Symbol.asyncIterator]();
	try {
		await iterator.next();
	} catch {
		// The mock always fails after capturing the request.
	}
	return captured[captured.length - 1];
}

/**
 * Build one request the way the runtime does: derive state, project, build, format. The
 * history already ends with the persisted current input, so no separate content is sent.
 */
async function request(
	adapter: ProviderAdapter,
	model: string,
	strategy: ToolLoadingStrategy,
	messages: DbMessage[],
	current: string[],
) {
	const state = deriveToolLoadingState(
		messages,
		MANAGED,
		current,
		latestToolLoadingEpoch(messages),
	);
	const projected = projectToolLoadingHistory(messages, state, strategy, resolveDefinition);
	const built = await adapter.buildHistory(projected, model);
	const tools = formatRequestTools(
		(selected) => adapter.formatTools(selected),
		CANDIDATES,
		state,
		strategy,
	);
	return send(adapter, {
		conversationId: "tool-loading",
		content: "",
		model,
		cwd: process.cwd(),
		history: built.history,
		tools,
		toolResults: [],
		toolLoadingStrategy: strategy,
		signal: new AbortController().signal,
		reasoningEffort: "none",
	} as ChatParams);
}

function stripCache<T>(value: T): T {
	return JSON.parse(
		JSON.stringify(value, (key, child) => (key === "cache_control" ? undefined : child)),
	) as T;
}

describe("anthropic_tool_addition wire", () => {
	const config: AnthropicProviderConfig = {
		id: "tool-loading-anthropic",
		name: "Tool loading",
		prefix: "tl_anthropic",
		apiKey: "sk-test",
		baseUrl: "https://example.invalid/v1",
		defaultModel: "claude-opus-5-5",
		officialApi: false,
	};

	test("a load keeps tools fixed and adds the tool in a system message", async () => {
		captureFetch();
		const provider = new AnthropicProvider(config);
		const model = "tl_anthropic:claude-opus-5-5";
		const first = row("user", "hello");
		const reply = row("assistant", "hi there");
		const loaded = notice("tool_loaded", ["Eval"]);
		const ask = row("user", "run it");

		const before = await request(
			provider,
			model,
			"anthropic_tool_addition",
			[first, reply, row("user", "anything else")],
			[],
		);
		const after = await request(
			provider,
			model,
			"anthropic_tool_addition",
			[first, reply, loaded, ask],
			["Eval"],
		);
		expect(after.body.tools).toEqual(before.body.tools);
		// Terminal is not loaded, and Eval arrives in the history instead.
		expect((after.body.tools as Array<{ name: string }>).map((t) => t.name)).toEqual([
			"Read",
			DEFERRED_TOOL_PLACEHOLDER.name,
		]);
		expect(after.headers.get("anthropic-beta")).toContain("inline-tools-2026-09-15");

		const messages = stripCache(after.body.messages) as Array<{ role: string; content: unknown }>;
		expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "system"]);
		expect(messages[3].content).toEqual([
			{
				type: "tool_addition",
				tool: {
					type: "tool_definition",
					definition: provider.formatTools([EVAL])[0],
				},
			},
		]);

		// The next request after the model answered replays the same prefix.
		const answer = row("assistant", "done");
		const next = await request(
			provider,
			model,
			"anthropic_tool_addition",
			[first, reply, loaded, ask, answer, row("user", "thanks")],
			["Eval"],
		);
		const nextMessages = stripCache(next.body.messages) as unknown[];
		expect(nextMessages.slice(0, messages.length)).toEqual(messages);
		expect(next.body.tools).toEqual(before.body.tools);
	});

	test("a unified baseline survives load, unload and reload with one declaration", async () => {
		captureFetch();
		const provider = new AnthropicProvider(config);
		const model = "tl_anthropic:claude-opus-5-5";
		const baseline = row("system", "", {
			contentJson: [
				{
					type: "epoch",
					epoch: {
						reason: "initial",
						toolNames: [],
						baseToolNames: ["Read"],
						strategy: "anthropic_tool_addition",
						prefix: { contract: "fixture-contract", parts: [], tools: "fixture-tools" },
						definitionSnapshots: [
							{
								name: "Read",
								description: READ.description,
								parameters: { type: "object", properties: { value: { type: "string" } } },
							},
						],
					},
				},
			],
		});
		const first = row("user", "Inspect first");
		const reply = row("assistant", "Ready");
		const initial = await request(
			provider,
			model,
			"anthropic_tool_addition",
			[baseline, first],
			[],
		);
		const loaded = notice("tool_loaded", ["Eval"]);
		(loaded.contentJson as Record<string, unknown>[])[0].definitionSnapshots = [
			{
				name: "Eval",
				description: "first Eval declaration",
				parameters: { type: "object", properties: { old: { type: "string" } } },
			},
		];
		const loadedRows = [baseline, first, reply, loaded, row("user", "Use Eval")];
		const load = await request(provider, model, "anthropic_tool_addition", loadedRows, ["Eval"]);
		const unloadedRows = [
			...loadedRows,
			row("assistant", "Done"),
			notice("tool_unloaded", ["Eval"]),
		];
		const unload = await request(provider, model, "anthropic_tool_addition", unloadedRows, []);
		const reloaded = notice("tool_loaded", ["Eval"]);
		(reloaded.contentJson as Record<string, unknown>[])[0].definitionSnapshots = [
			{
				name: "Eval",
				description: "replacement should not be published",
				parameters: { type: "object", properties: { updated: { type: "number" } } },
			},
		];
		const reload = await request(
			provider,
			model,
			"anthropic_tool_addition",
			[...unloadedRows, row("assistant", "Unavailable"), reloaded, row("user", "Use Eval again")],
			["Eval"],
		);
		for (const sent of [load, unload, reload]) {
			expect(sent.body.tools).toEqual(initial.body.tools);
			const wire = JSON.stringify(stripCache(sent.body.messages));
			expect(wire.match(/"type":"tool_addition"/g)).toHaveLength(1);
			expect(wire).not.toContain('"type":"tool_removal"');
			expect(wire).toContain("first Eval declaration");
			expect(wire).not.toContain("replacement should not be published");
		}
		const loadMessages = stripCache(load.body.messages) as unknown[];
		const unloadMessages = stripCache(unload.body.messages) as unknown[];
		const reloadMessages = stripCache(reload.body.messages) as unknown[];
		expect(unloadMessages.slice(0, loadMessages.length)).toEqual(loadMessages);
		expect(reloadMessages.slice(0, unloadMessages.length)).toEqual(unloadMessages);
		expect(JSON.stringify(unloadMessages)).toContain("tool_unloaded Eval");
	});

	test("an unload is an availability notice, never a native declaration removal", async () => {
		captureFetch();
		const provider = new AnthropicProvider(config);
		const sent = await request(
			provider,
			"tl_anthropic:claude-opus-5-5",
			"anthropic_tool_addition",
			[row("user", "a"), row("assistant", "b"), notice("tool_unloaded", ["Terminal"])],
			[],
		);
		const messages = stripCache(sent.body.messages) as Array<{ role: string; content: unknown }>;
		expect(JSON.stringify(messages)).toContain("tool_unloaded Terminal");
		expect(JSON.stringify(messages)).not.toContain('"type":"tool_removal"');
		// The unloaded tool stays declared within the epoch.
		expect((sent.body.tools as Array<{ name: string }>).map((t) => t.name)).toContain("Terminal");
	});
});

describe("anthropic_deferred_tail wire", () => {
	test("the loaded tool is a deferred tail entry named by reference", async () => {
		captureFetch();
		const provider = new AnthropicProvider({
			id: "tool-loading-deepseek",
			name: "Tool loading DeepSeek",
			prefix: "tl_deepseek",
			apiKey: "sk-test",
			baseUrl: "https://example.invalid/anthropic",
			defaultModel: "deepseek-v4-pro",
			officialApi: false,
		});
		const sent = await request(
			provider,
			"tl_deepseek:deepseek-v4-pro",
			"anthropic_deferred_tail",
			[row("user", "a"), row("assistant", "b"), notice("tool_loaded", ["Eval"]), row("user", "c")],
			["Eval"],
		);
		const tools = sent.body.tools as Array<{ name: string; defer_loading?: boolean }>;
		expect(tools.map((t) => [t.name, t.defer_loading ?? false])).toEqual([
			["Read", false],
			[DEFERRED_TOOL_PLACEHOLDER.name, true],
			["Eval", true],
		]);
		expect(sent.headers.get("anthropic-beta")).toContain(
			"mid-conversation-tool-changes-2026-07-01",
		);
		const messages = stripCache(sent.body.messages) as Array<{ role: string; content: unknown }>;
		expect(messages.at(-1)).toEqual({
			role: "system",
			content: [{ type: "tool_addition", tool: { type: "tool_reference", name: "Eval" } }],
		});
	});
});

describe("openai_additional_tools wire", () => {
	const config: OpenAIProviderConfig = {
		id: "tool-loading-openai",
		name: "Tool loading OpenAI",
		prefix: "tl_openai",
		apiKey: "sk-test",
		baseUrl: "https://example.invalid/v1",
		defaultModel: "gpt-5.5",
		apiMode: "responses",
	};

	test("the load becomes an additional_tools input item before its notice", async () => {
		captureFetch();
		const provider = new OpenAIProvider(config);
		const model = "tl_openai:gpt-5.5";
		const first = row("user", "hello");
		const reply = row("assistant", "hi there");
		const loaded = notice("tool_loaded", ["Eval"]);

		const before = await request(
			provider,
			model,
			"openai_additional_tools",
			[first, reply, row("user", "more")],
			[],
		);
		// The notice is the current turn here, so its item ends the history.
		const current = await request(
			provider,
			model,
			"openai_additional_tools",
			[first, reply, loaded],
			["Eval"],
		);
		const later = await request(
			provider,
			model,
			"openai_additional_tools",
			[first, reply, loaded, row("assistant", "ok"), row("user", "go")],
			["Eval"],
		);
		expect(current.body.tools).toEqual(before.body.tools);
		expect(later.body.tools).toEqual(before.body.tools);
		const item = {
			type: "additional_tools",
			role: "developer",
			tools: provider.formatTools([EVAL]),
		};
		const input = current.body.input as unknown[];
		expect(input.at(-2)).toEqual(item);
		expect(later.body.input as unknown[]).toEqual(expect.arrayContaining([item]));
		// Rebuilt later, the item and notice keep their place: a growing prefix.
		expect((later.body.input as unknown[]).slice(0, input.length)).toEqual(input);
		expect(later.body).not.toHaveProperty("instructions");
	});
});

describe("epochs", () => {
	function marker(toolNames: string[]): DbMessage {
		return row("system", "", {
			contentJson: [{ type: "epoch", epoch: { reason: "cold", target: "t", toolNames } }],
			contentText: null,
		});
	}

	test("an epoch is read from a marker row or a compact element", () => {
		expect(epochRecordOf(marker(["Eval"]).contentJson as unknown[])).toBeUndefined();
		expect(epochRecordOf((marker(["Eval"]).contentJson as unknown[])[0])).toEqual({
			reason: "cold",
			target: "t",
			toolNames: ["Eval"],
		});
		expect(
			epochRecordOf({
				type: "compact",
				status: "compacted",
				summary: "s",
				epoch: { reason: "compact", toolNames: ["Terminal"] },
			}),
		).toEqual({ reason: "compact", toolNames: ["Terminal"] });
		// A compact from before epochs records nothing: its epoch is derived.
		expect(epochRecordOf({ type: "compact", status: "compacted", summary: "s" })).toBeUndefined();
	});

	test("a frozen epoch fixes the array's share; loads before its marker are folded in", () => {
		const opened = marker(["Eval"]);
		const earlier = notice("tool_loaded", ["Eval"]);
		const later = notice("tool_loaded", ["Terminal"]);
		const messages = [
			row("user", "a"),
			earlier,
			row("assistant", "b"),
			opened,
			row("user", "c"),
			later,
		];
		const state = deriveToolLoadingState(
			messages,
			MANAGED,
			["Eval", "Terminal"],
			latestToolLoadingEpoch(messages),
		);
		expect(state).toMatchObject({ epochMarkerId: opened.id, loaded: ["Terminal"] });
		expect([...state.base]).toEqual(["Eval"]);

		const projected = projectToolLoadingHistory(
			messages,
			state,
			"openai_additional_tools",
			resolveDefinition,
		);
		// The earlier epoch's load is plain notice text now; Eval is in the array.
		expect(projected[1]).toBe(earlier);
		expect(toolLoadingChangeOf(projected[1])).toBeUndefined();
		expect(toolLoadingChangeOf(projected[5])?.additions.map((addition) => addition.name)).toEqual([
			"Terminal",
		]);
	});

	test("drift is what the current set says that the epoch's notices do not", () => {
		const messages = [marker(["Eval"]), notice("tool_unloaded", ["Eval"])];
		const epoch = latestToolLoadingEpoch(messages);
		const drifted = deriveToolLoadingState(messages, MANAGED, ["Terminal"], epoch);
		expect(toolLoadingDrift(messages, drifted)).toEqual({ loads: ["Terminal"], unloads: [] });
		const consistent = deriveToolLoadingState(messages, MANAGED, [], epoch);
		expect(toolLoadingDrift(messages, consistent)).toEqual({ loads: [], unloads: [] });
	});

	test("a tool renamed since the epoch was frozen is neither unloaded nor loaded again", () => {
		const managed = new Set(["Canvas"]);
		const base = { toolNames: ["GenUI"], baseToolNames: ["Read", "GenUI"] };
		const read = [{ ...READ }];
		const kept = deriveToolLoadingState([], managed, ["Canvas"], base, read);
		expect(toolLoadingDrift([], kept)).toEqual({ loads: [], unloads: [] });
		const unloaded = deriveToolLoadingState([], managed, [], base, read);
		expect(toolLoadingDrift([], unloaded)).toEqual({ loads: [], unloads: ["Canvas"] });
	});

	test("the marker row never reaches the model", async () => {
		captureFetch();
		const provider = new AnthropicProvider({
			id: "tool-loading-epoch",
			name: "Tool loading",
			prefix: "tl_epoch",
			apiKey: "sk-test",
			baseUrl: "https://example.invalid/v1",
			defaultModel: "claude-opus-5-5",
			officialApi: false,
		});
		const model = "tl_epoch:claude-opus-5-5";
		const first = row("user", "hello");
		const reply = row("assistant", "hi");
		const ask = row("user", "again");
		const without = await request(
			provider,
			model,
			"anthropic_tool_addition",
			[first, reply, ask],
			[],
		);
		const withMarker = await request(
			provider,
			model,
			"anthropic_tool_addition",
			[first, reply, marker([]), ask],
			[],
		);
		expect(stripCache(withMarker.body.messages)).toEqual(stripCache(without.body.messages));
		expect(withMarker.body.tools).toEqual(without.body.tools);
	});
});

describe("kimi_system_tools wire", () => {
	const config: OpenAIProviderConfig = {
		id: "tool-loading-kimi",
		name: "Tool loading Kimi",
		prefix: "tl_kimi",
		apiKey: "sk-test",
		baseUrl: "https://example.invalid/v1",
		defaultModel: "kimi-k3",
		apiMode: "completions",
	};

	test("the load becomes a system message with tools before its notice", async () => {
		captureFetch();
		const provider = new OpenAIProvider(config);
		const model = "tl_kimi:kimi-k3";
		const first = row("user", "hello");
		const reply = row("assistant", "hi there");
		const loaded = notice("tool_loaded", ["Eval"]);

		const before = await request(
			provider,
			model,
			"kimi_system_tools",
			[first, reply, row("user", "more")],
			[],
		);
		// The notice is the current turn here, so its system message ends the history.
		const current = await request(
			provider,
			model,
			"kimi_system_tools",
			[first, reply, loaded],
			["Eval"],
		);
		const later = await request(
			provider,
			model,
			"kimi_system_tools",
			[first, reply, loaded, row("assistant", "ok"), row("user", "go")],
			["Eval"],
		);
		expect(current.body.tools).toEqual(before.body.tools);
		expect(later.body.tools).toEqual(before.body.tools);
		expect(
			(before.body.tools as Array<{ function: { name: string } }>).map((t) => t.function.name),
		).toEqual(["Read"]);
		// The declaration is complete: name, description and parameters, as in `tools`.
		const message = { role: "system", tools: provider.formatTools([EVAL]) };
		const messages = current.body.messages as unknown[];
		expect(messages.at(-2)).toEqual(message);
		expect(messages.at(-1)).toEqual({ role: "user", content: loaded.contentText });
		// Rebuilt later, the declaration and notice keep their place: a growing prefix.
		expect((later.body.messages as unknown[]).slice(0, messages.length)).toEqual(messages);
		// Declared once per epoch.
		const declarations = (later.body.messages as Array<{ tools?: unknown }>).filter((m) => m.tools);
		expect(declarations).toEqual([message]);
	});
});

test("newly available built-ins append declarations without becoming optional execution grants", () => {
	const epoch = { toolNames: [], baseToolNames: [READ.name] };
	const candidates = [READ, TERMINAL];
	const before = deriveToolLoadingState([], new Set(), [], epoch, candidates);
	expect(before.managed.size).toBe(0);
	expect(toolLoadingDrift([], before)).toEqual({ loads: [TERMINAL.name], unloads: [] });
	expect(selectRequestTools(candidates, before, "custom_injection").tools).toEqual([READ]);
	const loaded = notice("tool_loaded", [TERMINAL.name]);
	const after = deriveToolLoadingState([loaded], new Set(), [], epoch, candidates);
	expect(after.managed.size).toBe(0);
	expect(toolLoadingDrift([loaded], after)).toEqual({ loads: [], unloads: [] });
	expect(selectRequestTools(candidates, after, "custom_injection").tools).toEqual([READ]);
	const projected = projectToolLoadingHistory(
		[loaded],
		after,
		"custom_injection",
		resolveDefinition,
	);
	expect(projected[0].contentText).toContain("<tool_definitions>");
	expect(projected[0].contentText).toContain(TERMINAL.name);
});

describe("protocolsWithToolAppending", () => {
	test("DeepSeek keeps the cache only on Anthropic Messages", () => {
		expect(
			protocolsWithToolAppending("opencode:deepseek-v4.1-flash", [
				"anthropic-messages",
				"openai-responses",
				"completions-compatible",
				"gemini-compatible",
			]),
		).toEqual(["anthropic-messages"]);
	});
	test("a model whose defaults inject on any protocol keeps every candidate", () => {
		expect(
			protocolsWithToolAppending("custom:glm-5.1", ["openai-responses", "gemini-compatible"]),
		).toEqual(["openai-responses", "gemini-compatible"]);
	});
});

describe("ToolEpochError public diagnostics", () => {
	test("preserves a public reader error and the fatal epoch marker", () => {
		const cause = new AppError("Model history read-only worker failed");
		const error = new ToolEpochError(cause);
		expect(error).toBeInstanceOf(ToolEpochError);
		expect(error.name).toBe("ToolEpochError");
		expect(error.cause).toBe(cause);
		expect(error.message).toBe(cause.message);
	});
	test("does not expose raw driver details or misdiagnose them as storage unavailability", () => {
		const cause = new Error("driver postgres://user:PRIVATE_PASSWORD@host/db SELECT PRIVATE_SQL");
		const error = new ToolEpochError(cause);
		expect(error.cause).toBe(cause);
		expect(error.message).toBe(
			"Could not prepare tool and context state. See server logs for details.",
		);
		expect(error.message).not.toContain("PRIVATE_");
		expect(error.message).not.toContain("message storage");
	});
	test("identifies cancellation without echoing the caller's private reason", () => {
		const error = new ToolEpochError(new DOMException("PRIVATE_REASON", "AbortError"));
		expect(error.message).toBe("Request preparation cancelled.");
	});
});
