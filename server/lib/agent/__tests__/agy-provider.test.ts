import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod/v4";
import { settings } from "../../settings";
import { AgyTransportError } from "../agy/acp-transport";
import { type AgyAccountIndex, AgyAccounts, type AgyAccountStorage } from "../agy/agy-accounts";
import { AntigravityProvider } from "../agy/agy-provider";
import { AgySessionPool, type ChatStepInput } from "../agy/agy-session-pool";
import type { ChatParams, ParsedStreamEvent } from "../provider";
import type { ResolvedToolDefinition } from "../types";

function makeAccountEnv() {
	let index: AgyAccountIndex = {
		accounts: [
			{ id: "acc-1", email: "one@example.com", updatedAt: new Date().toISOString() },
			{ id: "acc-2", email: "two@example.com", updatedAt: new Date().toISOString() },
		],
		activeId: "acc-1",
	};
	const creds = new Map<string, { userName: string; value: string }>([
		[
			"live",
			{
				userName: "antigravity",
				value: JSON.stringify({
					id_token_email: "one@example.com",
					token: { refresh_token: "r1" },
				}),
			},
		],
		[
			"acc-1",
			{
				userName: "antigravity",
				value: JSON.stringify({
					id_token_email: "one@example.com",
					token: { refresh_token: "r1" },
				}),
			},
		],
		[
			"acc-2",
			{
				userName: "antigravity",
				value: JSON.stringify({
					id_token_email: "two@example.com",
					token: { refresh_token: "r2" },
				}),
			},
		],
	]);
	const storage: AgyAccountStorage = {
		isSupported: async () => true,
		load: async () => structuredClone(index),
		save: async (next) => {
			index = structuredClone(next);
		},
		readCredential: async (id) => {
			const c = creds.get(id ?? "live");
			return c ? { ...c } : null;
		},
		writeCredential: async (cred, id) => {
			creds.set(id ?? "live", { ...cred });
		},
		deleteCredential: async (id) => {
			creds.delete(id ?? "live");
		},
	};
	return { accounts: new AgyAccounts(storage), getIndex: () => index };
}

const LOOKUP: ResolvedToolDefinition = {
	name: "Lookup",
	description: "Lookup a value by key",
	parameters: z.object({ key: z.string() }),
	execute: async () => ({ output: "" }),
};

/** The parts of the pool that every request goes through. */
const stubPoolBase = {
	ensureExecutable: async () => "/fake/agy",
	beginStep: async () => () => {},
	withAccountLock: async <T>(work: () => Promise<T>) => work(),
	drainAndDispose: async () => {},
};

describe("AntigravityProvider", () => {
	const originalAntigravity = settings.antigravity;
	afterEach(() => {
		settings.antigravity = originalAntigravity;
	});

	test("formatTools converts Zod parameters to JSON Schema and toolLoadingTarget forces replace_tools", () => {
		const provider = new AntigravityProvider();
		expect(provider.toolLoadingTarget()).toBeUndefined();
		expect(provider.getActiveReasoningSource()).toBe("antigravity");

		const tool: ResolvedToolDefinition = {
			name: "CustomEcho",
			description: "Echo input text",
			parameters: z.object({ message: z.string(), count: z.number().optional() }),
			execute: async () => ({ output: "" }),
		};
		const formatted = provider.formatTools([tool]) as Array<{
			name: string;
			description: string;
			inputSchema: Record<string, unknown>;
		}>;
		expect(formatted).toHaveLength(1);
		expect(formatted[0]?.name).toBe("CustomEcho");
		expect(formatted[0]?.inputSchema.type).toBe("object");
		expect(
			Object.keys((formatted[0]?.inputSchema.properties ?? {}) as Record<string, unknown>),
		).toEqual(["message", "count"]);
	});

	test("chat() forwards inline content/images, streams reasoning/text/toolUses/usage, and fails over cleanly on quota exhaustion", async () => {
		settings.antigravity = { enabled: true, autoSwitchAccount: true, defaultThoughtLevel: "high" };
		const { accounts } = makeAccountEnv();
		// Align account IDs with identifyCredential hashes so switchTo verifies cleanly.
		await accounts.captureCurrent();
		const captured1 = (await accounts.state()).activeId ?? "";
		expect(captured1).toBeTruthy();

		// Seed a second valid account by switching live storage manually through a stubbed accounts adapter.
		let active = captured1;
		const switchedTo: string[] = [];
		const stubAccounts = {
			state: async () => ({
				accounts: [
					{ id: "acc-1", email: "one@example.com", updatedAt: "" },
					{ id: "acc-2", email: "two@example.com", updatedAt: "" },
				],
				activeId: active,
			}),
			nextFailoverAccount: async (exclude: ReadonlySet<string>) =>
				exclude.has("acc-2") ? null : { id: "acc-2", email: "two@example.com", updatedAt: "" },
			switchTo: async (id: string) => {
				active = id;
				switchedTo.push(id);
			},
		} as unknown as AgyAccounts;

		const seenInputs: ChatStepInput[] = [];
		let callCount = 0;
		const stubPool = {
			...stubPoolBase,
			runChatStep: async function* (input: ChatStepInput): AsyncGenerator<ParsedStreamEvent> {
				seenInputs.push(input);
				callCount += 1;
				if (callCount === 1) {
					throw new AgyTransportError("Quota exhausted", { data: { reason: "QUOTA_EXHAUSTED" } });
				}
				yield { reasoning: "Checking..." };
				yield { text: "All good" };
				yield {
					usage: {
						promptTokens: 100,
						inputTokens: 20,
						cachedInputTokens: 80,
						completionTokens: 12,
						cacheReported: true,
					},
				};
				yield { stopReason: "end_turn", credentialId: input.accountId };
			},
		} as unknown as AgySessionPool;

		const provider = new AntigravityProvider({ pool: stubPool, accounts: stubAccounts });
		const history: unknown[] = [];
		provider.injectSystemPrompt(history, "System instructions");

		const events: ParsedStreamEvent[] = [];
		for await (const ev of provider.chat({
			conversationId: "c1",
			content: "Analyze this screenshot",
			images: [{ format: "png", base64: "iVBORw0KGgo=" }],
			model: "antigravity:gemini-4-neon",
			cwd: "/repo",
			history,
			tools: [],
			toolResults: [],
			reasoningEffort: "max",
			stickySessionKey: "narrator-1",
			signal: new AbortController().signal,
		})) {
			events.push(ev);
		}

		expect(callCount).toBe(2);
		expect(switchedTo).toEqual(["acc-2"]);
		expect(seenInputs[0]?.accountId).toBe(captured1);
		expect(seenInputs[1]?.accountId).toBe("acc-2");
		expect(seenInputs[1]?.resetUpstreamSession).toBe(true);
		expect(seenInputs[0]?.bareModel).toBe("gemini-4-neon");
		expect(seenInputs[0]?.thoughtLevel).toBe("xhigh");
		expect(seenInputs[0]?.systemPrompt).toBe("System instructions");
		expect(seenInputs[0]?.turns).toHaveLength(1);
		expect(seenInputs[0]?.turns[0]?.kind).toBe("input");

		expect(events.map((e) => e.reasoning ?? e.text ?? e.stopReason)).toContain("Checking...");
		expect(events.map((e) => e.reasoning ?? e.text ?? e.stopReason)).toContain("All good");
		expect(events.find((e) => e.usage)?.usage?.cachedInputTokens).toBe(80);
		expect(events.find((e) => e.credentialId)?.credentialId).toBe("acc-2");
	});

	test("generateWithMeta and generateImage delegate cleanly to session pool", async () => {
		settings.antigravity = { enabled: true };
		const stubAccounts = {
			state: async () => ({ accounts: [], activeId: "acc-1" }),
		} as unknown as AgyAccounts;
		const stubPool = {
			...stubPoolBase,
			runGenerate: async () => ({
				text: JSON.stringify({ verdict: "allow", summary: "Safe read" }),
				structured: { verdict: "allow", summary: "Safe read" },
				reasoningSummary: "Safe read",
				credentialId: "acc-1",
				usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, cacheReported: true },
			}),
			runGenerateImage: async () => ({
				response: Response.json({ data: [{ b64_json: "QUJD" }] }),
				credentialId: "acc-1",
			}),
		} as unknown as AgySessionPool;

		const provider = new AntigravityProvider({ pool: stubPool, accounts: stubAccounts });
		const meta = await provider.generateWithMeta(
			"check command",
			"antigravity:claude-sonnet-5-5",
			"sys",
			{
				responseFormat: {
					type: "json_schema",
					name: "check",
					schema: {
						type: "object",
						properties: { verdict: { type: "string" }, summary: { type: "string" } },
					},
					summaryField: "summary",
				},
			},
		);
		expect(meta.structured).toEqual({ verdict: "allow", summary: "Safe read" });
		expect(meta.reasoningSummary).toBe("Safe read");
		expect(meta.credentialId).toBe("acc-1");

		const imgRes = await provider.generateImage({
			prompt: "a red square",
			model: "antigravity:image",
			signal: new AbortController().signal,
		});
		expect(imgRes.credentialId).toBe("acc-1");
		const imgJson = (await imgRes.response.json()) as { data: Array<{ b64_json: string }> };
		expect(imgJson.data[0]?.b64_json).toBe("QUJD");
	});

	test("chat() scopes reflection loop tools to reflectionAllowedTools and adds reflection_gate directive", async () => {
		settings.antigravity = { enabled: true };
		const seenInputs: ChatStepInput[] = [];
		const stubAccounts = {
			state: async () => ({ accounts: [], activeId: "acc-1" }),
		} as unknown as AgyAccounts;
		const stubPool = {
			...stubPoolBase,
			async *runChatStep(input: ChatStepInput): AsyncGenerator<ParsedStreamEvent> {
				seenInputs.push(input);
				yield {
					toolUses: [{ toolUseId: "agy_1", name: "DangerConfirm", input: { reflection: "Safe" } }],
					stopReason: "tool_use",
				};
			},
		} as unknown as AgySessionPool;

		const provider = new AntigravityProvider({ pool: stubPool, accounts: stubAccounts });
		const formattedTools = provider.formatTools([
			{
				name: "Bash",
				description: "Run shell commands",
				parameters: z.object({ command: z.string() }),
				execute: async () => ({ output: "" }),
			},
			{
				name: "Read",
				description: "Read files",
				parameters: z.object({ path: z.string() }),
				execute: async () => ({ output: "" }),
			},
			{
				name: "DangerConfirm",
				description: "Confirm dangerous operation",
				parameters: z.object({
					confirm: z.literal(true).optional(),
					reflection: z.string().optional(),
				}),
				execute: async () => ({ output: "" }),
			},
			{
				name: "DangerCancel",
				description: "Cancel dangerous operation",
				parameters: z.object({
					confirm: z.literal(true).optional(),
					reason: z.string().optional(),
				}),
				execute: async () => ({ output: "" }),
			},
		]);

		const history: unknown[] = [];
		provider.injectSystemPrompt(history, "Parent coding system prompt");

		const events: ParsedStreamEvent[] = [];
		for await (const ev of provider.chat({
			conversationId: "",
			content: "Danger reflection pause with custom rule: verify command safety.",
			model: "antigravity:gemini-4-neon",
			cwd: "/workspace",
			history,
			tools: formattedTools,
			toolResults: [],
			stickySessionKey: "narrator-1",
			reflectionAllowedTools: ["DangerConfirm", "DangerCancel"],
			signal: new AbortController().signal,
		})) {
			events.push(ev);
		}

		expect(seenInputs).toHaveLength(1);
		expect(seenInputs[0]?.ephemeral).toBe(true);
		expect(seenInputs[0]?.sessionKey).toBeUndefined();
		expect(seenInputs[0]?.tools.map((t) => t.name)).toEqual(["DangerConfirm", "DangerCancel"]);
		expect(seenInputs[0]?.systemPrompt).toContain("<reflection_gate>");
		expect(seenInputs[0]?.systemPrompt).toContain("mcp_n_DangerConfirm, mcp_n_DangerCancel");
		expect(events[0]?.toolUses?.[0]?.name).toBe("DangerConfirm");
	});

	/** A provider over a stub pool, with `accounts` active one after another. */
	function harness(
		runChatStep: (input: ChatStepInput) => AsyncGenerator<ParsedStreamEvent>,
		ids = ["acc-1", "acc-2", "acc-3"],
	) {
		let active = ids[0];
		const switches: string[] = [];
		const seen: ChatStepInput[] = [];
		const accounts = {
			state: async () => ({ accounts: [], activeId: active }),
			nextFailoverAccount: async (tried: ReadonlySet<string>) => {
				const id = ids.find((candidate) => candidate !== active && !tried.has(candidate));
				return id ? { id, updatedAt: "" } : null;
			},
			switchTo: async (id: string) => {
				active = id;
				switches.push(id);
			},
		} as unknown as AgyAccounts;
		// The real queue and step counting; only the `agy` process is replaced.
		const pool = new AgySessionPool();
		pool.ensureExecutable = async () => "/fake/agy";
		pool.runChatStep = (input) => {
			seen.push(input);
			return runChatStep(input);
		};
		const provider = new AntigravityProvider({ pool, accounts });
		const chat = async (extra: Partial<ChatParams> = {}) => {
			let text = "";
			for await (const event of provider.chat({
				conversationId: "c1",
				content: "Current input",
				model: "antigravity:gemini-4-neon",
				cwd: "/repo",
				history: [],
				tools: provider.formatTools([LOOKUP]),
				toolResults: [],
				stickySessionKey: "narrator-1",
				signal: new AbortController().signal,
				...extra,
			})) {
				text += event.text ?? "";
			}
			return text;
		};
		return { chat, seen, switches };
	}

	const userTexts = (input: ChatStepInput | undefined) =>
		(input?.turns ?? []).flatMap((turn) =>
			turn.kind === "input" ? turn.items.map((item) => item.text) : [],
		);

	test("a text-only replay runs beside the conversation, without tools, on its own account", async () => {
		settings.antigravity = { enabled: true, autoSwitchAccount: true };
		const { chat, seen, switches } = harness(async function* () {
			yield { text: "Brief" };
			yield { stopReason: "end_turn" };
		});
		const replay = {
			textOnly: true,
			transportSessionKey: "cached-fork:1",
			resetUpstreamSession: true,
			additionalMessages: [
				{ role: "user" as const, content: "First extra" },
				{ role: "user" as const, content: "Second extra" },
			],
		};
		expect(await chat({ ...replay, replay: { credentialId: "acc-1" } })).toBe("Brief");
		expect(userTexts(seen[0])).toEqual(["Current input", "First extra", "Second extra"]);
		expect(seen[0]).toMatchObject({ tools: [], ephemeral: true });
		expect(seen[0]?.sessionKey).toBeUndefined();

		await expect(chat({ ...replay, replay: { credentialId: "acc-2" } })).rejects.toThrow(
			"account changed",
		);
		await expect(
			chat({ ...replay, replay: { credentialId: "acc-1", validateCredential: () => false } }),
		).rejects.toThrow("account changed");
		expect(seen).toHaveLength(1);
		expect(switches).toEqual([]);
	});

	test("a replay does not change the account when the quota is used up", async () => {
		settings.antigravity = { enabled: true, autoSwitchAccount: true };
		// biome-ignore lint/correctness/useYield: the request fails before any output
		const { chat, switches } = harness(async function* () {
			throw new AgyTransportError("Quota exhausted", { data: { reason: "QUOTA_EXHAUSTED" } });
		});
		await expect(chat({ textOnly: true, replay: { credentialId: "acc-1" } })).rejects.toThrow(
			"Quota exhausted",
		);
		expect(switches).toEqual([]);
	});

	test("conversations that run out of quota together switch once and all go on", async () => {
		settings.antigravity = { enabled: true, autoSwitchAccount: true };
		let delay = 0;
		const { chat, seen, switches } = harness(async function* (input) {
			delay += 15;
			await Bun.sleep(delay);
			if (input.accountId === "acc-1") {
				throw new AgyTransportError("Quota exhausted", { data: { reason: "QUOTA_EXHAUSTED" } });
			}
			yield { text: `from ${input.accountId}` };
			yield { stopReason: "end_turn" };
		});
		const replies = await Promise.all([chat(), chat(), chat()]);
		expect(replies).toEqual(["from acc-2", "from acc-2", "from acc-2"]);
		expect(switches).toEqual(["acc-2"]);
		expect(seen).toHaveLength(6);
	});
});
