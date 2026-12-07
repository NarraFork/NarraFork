/**
 * Session pool & isolated runtime manager for `AntigravityProvider`.
 *
 * Responsibilities:
 * 1. Create isolated runtime directories under `~/.narrafork/antigravity/runtime/<id>`
 *    with custom agent `.agents/agents/nf-bridge.md` (`tools: []`), `PreToolUse` deny hook
 *    for the 3 residual internal tools (`manage_task|list_resources|read_resource`), and
 *    `PreInvocation` mid-turn injection hook. Never touches the user's workspace directory.
 * 2. Keep persistent `agy acp --process-per-session` sessions keyed by `stickySessionKey` /
 *    `transportSessionKey` so multi-step tool loops and multi-turn conversations reuse KV
 *    prefix cache (~95%+ cached reads).
 * 3. Detect concurrent calls on a busy/suspended session (e.g. DangerReflection,
 *    ExitPlanReflection, TaskReflection, or concurrent ContextAsk sharing the same
 *    `narratorId`) and route them to isolated ephemeral workers so the suspended parent
 *    session is never deadlocked or corrupted.
 * 4. Coordinate serialized account switches (`changeAccount`), tearing down active `agy`
 *    processes so the next turn starts cleanly under the newly written OS keyring entry.
 * 5. Provide ephemeral runners for `generateText`, `generateStructured`, and `generateImage`.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type { AntigravityThoughtLevel } from "@shared/antigravity";
import { registerUpstreamSessionResetHook } from "../../../services/narrator-session-state";
import { logger } from "../../logger";
import { getNarraforkHome } from "../../narrafork-home";
import { isCompiledRuntime } from "../../runtime-target";
import { settings } from "../../settings";
import { buildUsageDataFromSnapshot } from "../../usage-tracking";
import type { NeutralTurn } from "../projection/turns";
import type {
	AgentToolUse,
	ChatParams,
	GenerateMetaResult,
	GenerateOptions,
	ImageGenerationRequest,
	ImageGenerationResponse,
	ParsedStreamEvent,
} from "../provider";
import type {
	AcpPromptContentBlock,
	AcpSessionPromptResult,
	AcpSessionUpdate,
} from "./acp-protocol";
import { AgyTransportError } from "./acp-transport";
import { agyAccounts } from "./agy-accounts";
import { AgyAcpClient } from "./agy-client";
import {
	computeAgyInputCharacters,
	extractTrailingToolContinuation,
	historyPrefixFingerprint,
	renderHistoryReplayPrompt,
	renderInputItemsToPromptBlocks,
	renderMidTurnInjectionText,
} from "./agy-history";
import { AGY_DENY_INTERNAL_PAYLOAD, AGY_HOOK_CLI_FLAG } from "./agy-hook-cli";
import { resolveAgyExecutable } from "./agy-locate";
import {
	AGY_MCP_WIRE_PREFIX,
	AgyMcpBridge,
	type AgyToolInput,
	canonicalizeToolArgs,
	cleanAgyToolArgs,
	compileAgyToolSet,
	createStructuredOutputBridge,
	type IncomingBridgeToolCall,
	STRUCTURED_OUTPUT_TOOL_NAME,
} from "./agy-mcp-bridge";
import { type AgyProbeResult, peekAgyProbe, probeAgyModels } from "./agy-models";
import { refreshAgyQuota } from "./agy-quota";
import { AGY_PROVIDER_PREFIX } from "./agy-settings";
import { mapReasoningEffortToAgyThoughtLevel } from "./agy-thought-level";
import { AgyTranscriptReader, agyBrainDir } from "./agy-transcript";

const AGENT_BRIDGE_NAME = "nf-bridge";
const AGENT_IMAGEGEN_NAME = "nf-imagegen";
const IDLE_SESSION_TTL_MS = 30 * 60_000;
const STALE_RUNTIME_TTL_MS = 24 * 60 * 60_000;
const CANCEL_SETTLE_TIMEOUT_MS = 1_500;
const MAX_PERSISTENT_SESSIONS = 16;

function runtimeRoot(): string {
	return join(getNarraforkHome(), "antigravity", "runtime");
}

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function buildBridgeAgentMarkdown(systemPrompt: string, toolDocs: string): string {
	const body = systemPrompt.trim() || "You are a helpful AI assistant.";
	const parts = [
		"---",
		`name: ${AGENT_BRIDGE_NAME}`,
		"description: NarraFork bridged execution agent",
		"tools: []",
		"mainAgent: true",
		"subagent: false",
		"---",
		"",
		body,
	];
	if (toolDocs.trim()) {
		parts.push("", toolDocs.trim());
	}
	return `${parts.join("\n")}\n`;
}

function buildImageGenAgentMarkdown(): string {
	return [
		"---",
		`name: ${AGENT_IMAGEGEN_NAME}`,
		"description: NarraFork image generation helper",
		"tools:",
		"  - generate_image",
		"mainAgent: true",
		"subagent: false",
		"---",
		"",
		'You are an image generation bridge. Call the `generate_image` tool exactly once using the prompt and specifications provided by the user. Do not ask follow-up questions. Once the image is generated, reply briefly with "Done.".',
		"",
	].join("\n");
}

const DENY_INTERNAL_SCRIPT = [
	`console.log(${JSON.stringify(AGY_DENY_INTERNAL_PAYLOAD)});`,
	"",
].join("\n");

const PRE_INVOKE_SCRIPT = [
	'const fs = require("node:fs");',
	'const path = require("node:path");',
	'const file = path.join(__dirname, "pending-injection.json");',
	"try {",
	'  const raw = fs.readFileSync(file, "utf8");',
	"  fs.unlinkSync(file);",
	"  const data = JSON.parse(raw);",
	'  if (data && typeof data.text === "string" && data.text.trim()) {',
	"    console.log(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: data.text } }] }));",
	"    process.exit(0);",
	"  }",
	"} catch {}",
	'console.log("{}");',
	"",
].join("\n");

function quoteCmdArg(value: string): string {
	return `"${value.replace(/"/g, '\\"')}"`;
}

/**
 * Build the `PreToolUse` and `PreInvocation` hook commands for `hooks.json`.
 *
 * In compiled builds (`narrafork.exe`), `process.execPath` is the bundled app executable
 * rather than `bun`, so hooks MUST pass `--agy-hook` so `server/index.ts` handles them
 * synchronously without entering the Windows desktop manager (which would otherwise activate
 * the NarraFork browser window on every model turn).
 */
export function buildAgyHookCommands(options: {
	compiled: boolean;
	execPath: string;
	denyScript: string;
	preInvokeScript: string;
	injectionFile: string;
}): { denyCommand: string; preInvokeCommand: string } {
	const exe = quoteCmdArg(options.execPath);
	if (options.compiled) {
		return {
			denyCommand: `${exe} ${AGY_HOOK_CLI_FLAG} deny`,
			preInvokeCommand: `${exe} ${AGY_HOOK_CLI_FLAG} pre-invoke ${quoteCmdArg(options.injectionFile)}`,
		};
	}
	return {
		denyCommand: `${exe} ${quoteCmdArg(options.denyScript)}`,
		preInvokeCommand: `${exe} ${quoteCmdArg(options.preInvokeScript)}`,
	};
}

async function prepareBridgeRuntimeDir(
	systemPrompt: string,
	toolDocs: string,
): Promise<{ runtimeDir: string; injectionFile: string }> {
	const runtimeDir = join(runtimeRoot(), `s-${randomUUID()}`);
	const agentsDir = join(runtimeDir, ".agents", "agents");
	const hooksDir = join(runtimeDir, ".agents");
	await mkdir(agentsDir, { recursive: true });

	const denyScript = join(hooksDir, "deny-internal.js");
	const preInvokeScript = join(hooksDir, "pre-invoke.js");
	const injectionFile = join(hooksDir, "pending-injection.json");
	const compiled = isCompiledRuntime();
	const { denyCommand, preInvokeCommand } = buildAgyHookCommands({
		compiled,
		execPath: process.execPath,
		denyScript,
		preInvokeScript,
		injectionFile,
	});

	const hooksConfig = {
		hooks: {
			PreToolUse: [
				{
					matcher: "manage_task|list_resources|read_resource",
					command: denyCommand,
					timeout: 10,
				},
			],
			PreInvocation: [
				{
					command: preInvokeCommand,
					timeout: 10,
				},
			],
		},
	};

	const writes: Array<Promise<void>> = [
		writeFile(
			join(agentsDir, `${AGENT_BRIDGE_NAME}.md`),
			buildBridgeAgentMarkdown(systemPrompt, toolDocs),
			"utf8",
		),
		writeFile(join(hooksDir, "hooks.json"), JSON.stringify(hooksConfig, null, 2), "utf8"),
	];
	if (!compiled) {
		writes.push(
			writeFile(denyScript, DENY_INTERNAL_SCRIPT, "utf8"),
			writeFile(preInvokeScript, PRE_INVOKE_SCRIPT, "utf8"),
		);
	}
	await Promise.all(writes);

	return { runtimeDir, injectionFile };
}

async function prepareImageGenRuntimeDir(): Promise<string> {
	const runtimeDir = join(runtimeRoot(), `img-${randomUUID()}`);
	const agentsDir = join(runtimeDir, ".agents", "agents");
	await mkdir(agentsDir, { recursive: true });
	await writeFile(
		join(agentsDir, `${AGENT_IMAGEGEN_NAME}.md`),
		buildImageGenAgentMarkdown(),
		"utf8",
	);
	return runtimeDir;
}

class AsyncEventQueue<T> {
	private readonly items: T[] = [];
	private readonly waiters: Array<(item: T | null) => void> = [];
	private ended = false;

	push(item: T): void {
		if (this.ended) return;
		const waiter = this.waiters.shift();
		if (waiter) waiter(item);
		else this.items.push(item);
	}

	end(): void {
		if (this.ended) return;
		this.ended = true;
		while (this.waiters.length > 0) {
			this.waiters.shift()?.(null);
		}
	}

	async next(): Promise<T | null> {
		if (this.items.length > 0) return this.items.shift() ?? null;
		if (this.ended) return null;
		return new Promise<T | null>((resolve) => {
			this.waiters.push(resolve);
		});
	}
}

interface SuspendedToolSlot {
	toolUseId: string;
	nfName: string;
	canonicalArgs: string;
	liveCallId?: string;
}

interface ActivePromptState {
	promise: Promise<AcpSessionPromptResult>;
	settled: boolean;
	result?: AcpSessionPromptResult;
	error?: unknown;
	onUpdate?: (update: AcpSessionUpdate) => void;
	onSettled?: () => void;
}

class AgyManagedSession {
	readonly id = randomUUID();
	readonly client: AgyAcpClient;
	readonly bridge: AgyMcpBridge;
	readonly transcript: AgyTranscriptReader;
	readonly runtimeDir: string;
	readonly injectionFile: string;
	readonly sessionId: string;
	readonly accountId?: string;
	readonly systemPromptHash: string;
	readonly toolSetHash: string;
	model: string;
	thoughtLevel?: AntigravityThoughtLevel;
	supportedThoughtLevels: AntigravityThoughtLevel[];
	contextWindow?: number;
	activePrompt?: ActivePromptState;
	readonly suspendedBatch = new Map<string, SuspendedToolSlot>();
	lastInputTurnCount = 0;
	lastInputPrefixHash = "";
	lastAssistantText = "";
	busy = false;
	lastUsedAt = Date.now();
	closed = false;

	constructor(init: {
		client: AgyAcpClient;
		bridge: AgyMcpBridge;
		runtimeDir: string;
		injectionFile: string;
		sessionId: string;
		accountId?: string;
		model: string;
		thoughtLevel?: AntigravityThoughtLevel;
		supportedThoughtLevels: AntigravityThoughtLevel[];
		systemPromptHash: string;
		toolSetHash: string;
	}) {
		this.client = init.client;
		this.bridge = init.bridge;
		this.transcript = new AgyTranscriptReader(init.sessionId);
		this.runtimeDir = init.runtimeDir;
		this.injectionFile = init.injectionFile;
		this.sessionId = init.sessionId;
		this.accountId = init.accountId;
		this.model = init.model;
		this.thoughtLevel = init.thoughtLevel;
		this.supportedThoughtLevels = init.supportedThoughtLevels;
		this.systemPromptHash = init.systemPromptHash;
		this.toolSetHash = init.toolSetHash;
	}

	isAlive(): boolean {
		return !this.closed && !this.client.isClosed;
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.suspendedBatch.clear();
		this.bridge.close();
		await this.client.closeSession(this.sessionId).catch(() => undefined);
		await this.client.close().catch(() => undefined);
		await rm(this.runtimeDir, { recursive: true, force: true }).catch(() => undefined);
	}
}

export interface ChatStepInput {
	executable: string;
	bareModel: string;
	thoughtLevel?: AntigravityThoughtLevel;
	systemPrompt: string;
	tools: readonly AgyToolInput[];
	turns: readonly NeutralTurn[];
	accountId?: string;
	sessionKey?: string;
	resetUpstreamSession?: boolean;
	ephemeral?: boolean;
	signal: AbortSignal;
	onRequestStart?: ChatParams["onRequestStart"];
	onInputCharacters?: ChatParams["onInputCharacters"];
	requestDump?: ChatParams["requestDump"];
}

function promptUsageToStreamUsage(
	usage: AcpSessionPromptResult["usage"],
): ParsedStreamEvent["usage"] | undefined {
	if (!usage) return undefined;
	const nonCachedInput = usage.inputTokens ?? 0;
	const cached = usage.cachedReadTokens ?? 0;
	const creation = usage.cachedWriteTokens ?? 0;
	const output = usage.outputTokens ?? 0;
	const reasoning = usage.thoughtTokens ?? 0;
	if (nonCachedInput === 0 && cached === 0 && output === 0 && reasoning === 0) return undefined;
	return {
		promptTokens: nonCachedInput + cached + creation,
		inputTokens: nonCachedInput,
		completionTokens: output,
		cachedInputTokens: cached,
		...(creation > 0 ? { cacheCreationInputTokens: creation } : {}),
		...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
		cacheReported: usage.cachedReadTokens !== undefined,
	};
}

function findImageFilesInDir(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const results: string[] = [];
	const allowed = new Set([".png", ".jpg", ".jpeg", ".webp"]);
	const walk = (current: string, depth: number) => {
		if (depth > 3) return;
		let entries: string[];
		try {
			entries = readdirSync(current);
		} catch {
			return;
		}
		for (const name of entries) {
			if (name.startsWith(".")) continue;
			const full = join(current, name);
			let st: ReturnType<typeof statSync>;
			try {
				st = statSync(full);
			} catch {
				continue;
			}
			if (st.isDirectory()) walk(full, depth + 1);
			else if (st.isFile() && allowed.has(extname(name).toLowerCase())) {
				results.push(full);
			}
		}
	};
	walk(dir, 0);
	return results;
}

export class AgySessionPool {
	private readonly sessions = new Map<string, AgyManagedSession>();
	private readonly ephemeralSessions = new Set<AgyManagedSession>();
	private accountQueue: Promise<unknown> = Promise.resolve();
	private sweptStale = false;

	resolveExecutable(): string | null {
		if (
			settings.antigravity?.disabled ||
			settings.agent.disabledProviders?.includes(AGY_PROVIDER_PREFIX)
		) {
			return null;
		}
		return resolveAgyExecutable(settings.antigravity?.executablePath);
	}

	async probe(signal?: AbortSignal, force = false): Promise<AgyProbeResult> {
		const executable = resolveAgyExecutable(settings.antigravity?.executablePath);
		if (!executable) {
			return {
				state: "unavailable",
				error: "agy executable not found",
				checkedAt: new Date().toISOString(),
			};
		}
		return probeAgyModels(executable, { force, signal });
	}

	/**
	 * Serialize account mutations (login, switch, capture, remove) and tear down cached
	 * `agy` processes so subsequent requests spawn fresh processes reading the new keyring.
	 */
	async changeAccount<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		const run = async (): Promise<T> => {
			signal?.throwIfAborted();
			await this.disposeAll();
			signal?.throwIfAborted();
			return work();
		};
		const next = this.accountQueue.then(run, run);
		this.accountQueue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	/** Close and clean up a specific sticky session key. */
	async closeSession(sessionKey: string): Promise<void> {
		const existing = this.sessions.get(sessionKey);
		if (!existing) return;
		this.sessions.delete(sessionKey);
		await existing.close();
	}

	/** Close all persistent and ephemeral sessions (e.g. on account switch or shutdown). */
	async disposeAll(): Promise<void> {
		const all = [...this.sessions.values(), ...this.ephemeralSessions];
		this.sessions.clear();
		this.ephemeralSessions.clear();
		await Promise.all(all.map((s) => s.close().catch(() => undefined)));
	}

	private sweepStaleDirsOnce(): void {
		if (this.sweptStale) return;
		this.sweptStale = true;
		const root = runtimeRoot();
		if (!existsSync(root)) return;
		const now = Date.now();
		try {
			for (const name of readdirSync(root)) {
				const full = join(root, name);
				try {
					const st = statSync(full);
					if (now - st.mtimeMs > STALE_RUNTIME_TTL_MS) {
						void rm(full, { recursive: true, force: true }).catch(() => undefined);
					}
				} catch {
					// Ignore individual stat failures.
				}
			}
		} catch {
			// Ignore root read failure.
		}
	}

	private evictIdleSessions(): void {
		const now = Date.now();
		for (const [key, session] of this.sessions) {
			if (!session.isAlive() || (!session.busy && now - session.lastUsedAt > IDLE_SESSION_TTL_MS)) {
				this.sessions.delete(key);
				void session.close().catch(() => undefined);
			}
		}
		if (this.sessions.size > MAX_PERSISTENT_SESSIONS) {
			const idle = [...this.sessions.entries()]
				.filter(([, s]) => !s.busy && !s.activePrompt)
				.sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
			while (this.sessions.size > MAX_PERSISTENT_SESSIONS && idle.length > 0) {
				const oldest = idle.shift();
				if (!oldest) break;
				this.sessions.delete(oldest[0]);
				void oldest[1].close().catch(() => undefined);
			}
		}
	}

	private async createManagedSession(params: {
		executable: string;
		bareModel: string;
		thoughtLevel?: AntigravityThoughtLevel;
		systemPrompt: string;
		tools: readonly AgyToolInput[];
		accountId?: string;
		signal?: AbortSignal;
	}): Promise<AgyManagedSession> {
		this.sweepStaleDirsOnce();
		const bridge = new AgyMcpBridge(params.tools);
		const { runtimeDir, injectionFile } = await prepareBridgeRuntimeDir(
			params.systemPrompt,
			bridge.compiled.documentationMarkdown,
		);
		const client = new AgyAcpClient({
			executable: params.executable,
			args: [
				"--process-per-session",
				"--include-default-customizations=false",
				"--agent",
				AGENT_BRIDGE_NAME,
				"--dangerously-skip-permissions",
				"--disable-telemetry",
			],
			cwd: runtimeDir,
		});

		try {
			await client.initialize(params.signal);
			const created = await client.newSession(
				{
					cwd: runtimeDir,
					mcpServers: params.tools.length > 0 ? [bridge.acpMcpServerConfig] : [],
				},
				params.signal,
			);

			const modelOpt = created.configOptions?.find((opt) => opt.id === "model");
			const thoughtOpt = created.configOptions?.find((opt) => opt.id === "thought_level");
			const supportedThoughtLevels: AntigravityThoughtLevel[] = [];
			for (const item of thoughtOpt?.options ?? []) {
				if (
					item.value === "low" ||
					item.value === "medium" ||
					item.value === "high" ||
					item.value === "xhigh"
				) {
					supportedThoughtLevels.push(item.value);
				}
			}

			let activeModel = modelOpt?.currentValue ?? params.bareModel;
			if (params.bareModel && params.bareModel !== activeModel) {
				await client.setConfigOption(created.sessionId, "model", params.bareModel, params.signal);
				activeModel = params.bareModel;
			}

			const effectiveThought = params.thoughtLevel
				? mapReasoningEffortToAgyThoughtLevel(
						params.thoughtLevel,
						undefined,
						supportedThoughtLevels,
					)
				: undefined;
			let activeThought = thoughtOpt?.currentValue as AntigravityThoughtLevel | undefined;
			if (effectiveThought && effectiveThought !== activeThought) {
				await client.setConfigOption(
					created.sessionId,
					"thought_level",
					effectiveThought,
					params.signal,
				);
				activeThought = effectiveThought;
			}

			return new AgyManagedSession({
				client,
				bridge,
				runtimeDir,
				injectionFile,
				sessionId: created.sessionId,
				accountId: params.accountId,
				model: activeModel,
				thoughtLevel: activeThought,
				supportedThoughtLevels,
				systemPromptHash: sha256(params.systemPrompt),
				toolSetHash: bridge.compiled.toolSetHash,
			});
		} catch (err) {
			bridge.close();
			await client.close().catch(() => undefined);
			await rm(runtimeDir, { recursive: true, force: true }).catch(() => undefined);
			throw err;
		}
	}

	private matchesSuspendedBatch(
		session: AgyManagedSession,
		results: readonly { wireId: string }[],
	): boolean {
		if (!session.activePrompt || session.activePrompt.settled) return false;
		if (session.suspendedBatch.size === 0 || results.length === 0) return false;
		return results.some((r) => session.suspendedBatch.has(r.wireId));
	}

	private canReuseIdleSession(
		session: AgyManagedSession,
		input: ChatStepInput,
		systemPromptHash: string,
		toolSetHash: string,
	): { reuse: true; deltaInputs: AcpPromptContentBlock[] } | { reuse: false } {
		if (!session.isAlive() || session.busy || session.activePrompt) return { reuse: false };
		if (input.resetUpstreamSession) return { reuse: false };
		if (session.accountId !== input.accountId) return { reuse: false };
		if (session.systemPromptHash !== systemPromptHash) return { reuse: false };
		if (session.toolSetHash !== toolSetHash) return { reuse: false };
		if (session.lastInputTurnCount <= 0) return { reuse: false };

		// Expect: [0..lastInputTurnCount-1] unchanged, [lastInputTurnCount] = assistant, [lastInputTurnCount+1..] = input(s).
		if (input.turns.length < session.lastInputTurnCount + 2) return { reuse: false };
		if (
			historyPrefixFingerprint(input.turns, session.lastInputTurnCount) !==
			session.lastInputPrefixHash
		) {
			return { reuse: false };
		}
		const prevAssistant = input.turns[session.lastInputTurnCount];
		if (prevAssistant?.kind !== "assistant") return { reuse: false };

		const tail = input.turns.slice(session.lastInputTurnCount + 1);
		if (tail.length === 0 || !tail.every((t) => t.kind === "input")) return { reuse: false };

		const items = tail.flatMap((t) => (t.kind === "input" ? t.items : []));
		return { reuse: true, deltaInputs: renderInputItemsToPromptBlocks(items) };
	}

	/**
	 * Execute a single `ProviderAdapter.chat()` step, yielding `ParsedStreamEvent`s.
	 *
	 * Handles:
	 * - Resuming a suspended persistent session with tool results (+ optional mid-turn injection)
	 * - Isolating concurrent calls (DangerReflection / PlanReflection / TaskReflection / ContextAsk)
	 *   into ephemeral workers without disturbing the parent session
	 * - Reusing an idle persistent session across user turns with incremental prompts
	 * - Rebuilding cleanly with full history replay after compact, rewind, toolset change, or failover
	 */
	async *runChatStep(input: ChatStepInput): AsyncGenerator<ParsedStreamEvent> {
		this.evictIdleSessions();
		const systemPromptHash = sha256(input.systemPrompt);
		const compiledMeta = compileAgyToolSet(input.tools);
		const toolSetHash = compiledMeta.toolSetHash;
		const toolDocsForCount = compiledMeta.documentationMarkdown;

		const existing = input.sessionKey ? this.sessions.get(input.sessionKey) : undefined;
		const trailingTools = extractTrailingToolContinuation(input.turns);

		let session: AgyManagedSession;
		let isEphemeral = Boolean(input.ephemeral || !input.sessionKey);
		let mode: "resume" | "incremental" | "replay" = "replay";
		let promptBlocks: AcpPromptContentBlock[] | undefined;

		if (
			existing?.isAlive() &&
			!existing.busy &&
			!input.resetUpstreamSession &&
			existing.accountId === input.accountId &&
			existing.systemPromptHash === systemPromptHash &&
			existing.toolSetHash === toolSetHash &&
			trailingTools &&
			this.matchesSuspendedBatch(existing, trailingTools.results) &&
			trailingTools.trailingInputs.every((item) => item.role === "sys" && item.images.length === 0)
		) {
			// Case 1: Resume our suspended tool-call turn (with optional text-only sys context injection).
			// If user guidance (role === "user") or images arrived after tool results, we fall through
			// to Case 4 so the user's guidance is delivered as a genuine first-class user turn rather
			// than a lower-priority "not actually sent by the user" PreInvocation hook.
			session = existing;
			isEphemeral = false;
			mode = "resume";
		} else if (existing?.busy) {
			// Case 2: Another step is actively streaming on `existing` concurrently (e.g. parallel
			// ContextAsk sharing the same sticky key). Isolate into an ephemeral worker so we never
			// disturb the in-flight parent stream.
			isEphemeral = true;
			mode = "replay";
			session = await this.createManagedSession({
				executable: input.executable,
				bareModel: input.bareModel,
				thoughtLevel: input.thoughtLevel,
				systemPrompt: input.systemPrompt,
				tools: input.tools,
				accountId: input.accountId,
				signal: input.signal,
			});
			this.ephemeralSessions.add(session);
			promptBlocks = renderHistoryReplayPrompt(input.turns);
		} else if (existing) {
			const reuseCheck = this.canReuseIdleSession(existing, input, systemPromptHash, toolSetHash);
			if (reuseCheck.reuse && !isEphemeral) {
				// Case 3: Reuse idle persistent session across user turns (preserving KV cache).
				session = existing;
				mode = "incremental";
				promptBlocks = reuseCheck.deltaInputs;
				if (input.bareModel && input.bareModel !== session.model) {
					await session.client.setConfigOption(
						session.sessionId,
						"model",
						input.bareModel,
						input.signal,
					);
					session.model = input.bareModel;
				}
				const targetThought = input.thoughtLevel
					? mapReasoningEffortToAgyThoughtLevel(
							input.thoughtLevel,
							undefined,
							session.supportedThoughtLevels,
						)
					: undefined;
				if (targetThought && targetThought !== session.thoughtLevel) {
					await session.client.setConfigOption(
						session.sessionId,
						"thought_level",
						targetThought,
						input.signal,
					);
					session.thoughtLevel = targetThought;
				}
			} else {
				// Case 4: Rebuild persistent session cleanly (user guidance / urgent guidance after
				// suspended tool, compact, clear-context, rewind, edit, toolset change, or failover).
				// Cancel any suspended prompt first so no zombie agy subprocess lingers.
				if (input.sessionKey) this.sessions.delete(input.sessionKey);
				if (existing.activePrompt) {
					await this.cancelActivePrompt(existing).catch(() => undefined);
				}
				await existing.close();
				session = await this.createManagedSession({
					executable: input.executable,
					bareModel: input.bareModel,
					thoughtLevel: input.thoughtLevel,
					systemPrompt: input.systemPrompt,
					tools: input.tools,
					accountId: input.accountId,
					signal: input.signal,
				});
				if (!isEphemeral && input.sessionKey) this.sessions.set(input.sessionKey, session);
				else this.ephemeralSessions.add(session);
				mode = "replay";
				promptBlocks = renderHistoryReplayPrompt(input.turns);
			}
		} else {
			// Case 5: Brand new session.
			session = await this.createManagedSession({
				executable: input.executable,
				bareModel: input.bareModel,
				thoughtLevel: input.thoughtLevel,
				systemPrompt: input.systemPrompt,
				tools: input.tools,
				accountId: input.accountId,
				signal: input.signal,
			});
			if (!isEphemeral && input.sessionKey) this.sessions.set(input.sessionKey, session);
			else this.ephemeralSessions.add(session);
			mode = "replay";
			promptBlocks = renderHistoryReplayPrompt(input.turns);
		}

		session.busy = true;
		session.lastUsedAt = Date.now();

		// Report input character counts and request start metadata to NarraFork's telemetry/dump.
		await input.onInputCharacters?.(
			computeAgyInputCharacters(input.systemPrompt, input.turns, toolDocsForCount),
		);
		input.onRequestStart?.({ credentialId: input.accountId });
		input.requestDump?.setRequest({
			transport: "acp-mcp-bridge",
			url: "acp://antigravity/session/prompt",
			method: mode === "resume" ? "mcp/tools/result" : "session/prompt",
			body: {
				provider: "antigravity",
				mode,
				model: session.model,
				thoughtLevel: session.thoughtLevel,
				sessionId: session.sessionId,
				toolCount: input.tools.length,
				turnCount: input.turns.length,
				compactionLevel: compiledMeta.compactionLevel,
				mcpToolsBytes: compiledMeta.wirePayloadBytes,
			},
		});

		type QueueSignal =
			| { kind: "event"; event: ParsedStreamEvent }
			| { kind: "tool_arrived"; call: IncomingBridgeToolCall }
			| { kind: "prompt_settled" }
			| { kind: "aborted" };

		const queue = new AsyncEventQueue<QueueSignal>();
		const arrivedCalls: IncomingBridgeToolCall[] = [];
		let accumulatedText = "";
		let keepSessionAfterStep = !isEphemeral;
		let destroySessionOnFailure = false;

		const onUpdate = (update: AcpSessionUpdate) => {
			if (update.sessionUpdate === "agent_thought_chunk") {
				const text = update.content?.text;
				if (typeof text === "string" && text) {
					queue.push({ kind: "event", event: { reasoning: text } });
				}
			} else if (update.sessionUpdate === "agent_message_chunk") {
				const text = update.content?.text;
				if (typeof text === "string" && text) {
					accumulatedText += text;
					input.requestDump?.appendResponseText(text);
					queue.push({ kind: "event", event: { text } });
				}
			} else if (update.sessionUpdate === "usage_update") {
				if (typeof update.size === "number" && Number.isFinite(update.size) && update.size > 0) {
					session.contextWindow = update.size;
				}
			}
		};

		const onToolCall = (call: IncomingBridgeToolCall) => {
			arrivedCalls.push(call);
			queue.push({ kind: "tool_arrived", call });
		};

		const onAbort = () => {
			queue.push({ kind: "aborted" });
		};
		input.signal.addEventListener("abort", onAbort, { once: true });

		try {
			session.bridge.setOnToolCall(onToolCall);

			if (mode === "resume" && session.activePrompt && trailingTools) {
				// Attach our listeners to the still-running ACP prompt.
				session.activePrompt.onUpdate = onUpdate;
				session.activePrompt.onSettled = () => queue.push({ kind: "prompt_settled" });

				// Queue any mid-turn context_update / guidance via the PreInvocation hook file.
				if (trailingTools.trailingInputs.length > 0) {
					const injectionText = renderMidTurnInjectionText(trailingTools.trailingInputs);
					if (injectionText) {
						await writeFile(
							session.injectionFile,
							JSON.stringify({ text: injectionText }),
							"utf8",
						).catch(() => undefined);
					}
				}

				// Resolve suspended live calls and enqueue precomputed results for any parallel siblings.
				const oldBatch = new Map(session.suspendedBatch);
				session.suspendedBatch.clear();
				for (const res of trailingTools.results) {
					const slot = oldBatch.get(res.wireId);
					const bridgeResult = {
						text: res.text,
						isError: res.isError,
						images: res.images,
					};
					if (slot?.liveCallId && session.bridge.hasSuspendedCall(slot.liveCallId)) {
						session.bridge.resolveSuspendedCall(slot.liveCallId, bridgeResult);
					} else if (slot) {
						session.bridge.enqueuePrecomputedResult(slot.nfName, slot.canonicalArgs, bridgeResult);
					} else {
						session.bridge.enqueuePrecomputedResult(res.name, "", bridgeResult);
					}
				}

				// If any leftover unclaimed live calls arrived earlier, feed them immediately.
				for (const unclaimed of session.bridge.drainUnclaimedCalls()) {
					arrivedCalls.push(unclaimed);
					queue.push({ kind: "tool_arrived", call: unclaimed });
				}
				if (session.activePrompt.settled) {
					queue.push({ kind: "prompt_settled" });
				}
			} else {
				// Start a fresh `session/prompt` on this session.
				session.bridge.clearPrecomputedResults();
				session.suspendedBatch.clear();
				// Drain any stale transcript rows before prompting.
				session.transcript.readNewSteps();

				const active: ActivePromptState = {
					promise: undefined as unknown as Promise<AcpSessionPromptResult>,
					settled: false,
					onUpdate,
					onSettled: () => queue.push({ kind: "prompt_settled" }),
				};
				session.activePrompt = active;

				active.promise = session.client
					.prompt(session.sessionId, promptBlocks ?? [{ type: "text", text: "Continue." }], {
						onUpdate: (upd) => active.onUpdate?.(upd),
					})
					.then(
						(result) => {
							active.settled = true;
							active.result = result;
							active.onSettled?.();
							return result;
						},
						(error) => {
							active.settled = true;
							active.error = error;
							active.onSettled?.();
							throw error;
						},
					);
				// Prevent unhandled rejection if caller stops before settling.
				active.promise.catch(() => undefined);
			}

			// Consume streaming events until tool suspension, prompt completion, or abort.
			for (;;) {
				const item = await queue.next();
				if (!item) break;

				if (item.kind === "event") {
					yield item.event;
					continue;
				}

				if (item.kind === "aborted") {
					await this.cancelActivePrompt(session);
					throw input.signal.reason instanceof Error
						? input.signal.reason
						: new Error("Antigravity request aborted");
				}

				if (item.kind === "tool_arrived") {
					// Briefly poll `transcript_full.jsonl` for the full parallel tool_calls batch & usage.
					const steps = await session.transcript.waitForNewSteps({
						maxWaitMs: 150,
						intervalMs: 25,
						predicate: (rows) => rows.some((r) => r.toolCalls.length > 0),
					});

					// Pick the latest step with toolCalls (if any).
					const stepWithTools = [...steps].reverse().find((r) => r.toolCalls.length > 0);
					const usageStep = [...steps].reverse().find((r) => r.usage !== undefined);

					// Build normalized tool batch from transcript when available & matching; else from live calls.
					const toolUses: AgentToolUse[] = [];
					const unmatchedLive = [...arrivedCalls];

					const claimLiveMatch = (
						nfName: string,
						canonicalArgs: string,
					): IncomingBridgeToolCall | undefined => {
						const exactIdx = unmatchedLive.findIndex(
							(c) => c.nfName === nfName && c.canonicalArgs === canonicalArgs,
						);
						if (exactIdx >= 0) return unmatchedLive.splice(exactIdx, 1)[0];
						const nameIdx = unmatchedLive.findIndex((c) => c.nfName === nfName);
						if (nameIdx >= 0) return unmatchedLive.splice(nameIdx, 1)[0];
						return undefined;
					};

					const transcriptBridgeCalls = (stepWithTools?.toolCalls ?? [])
						.filter((tc) => tc.rawName.startsWith(AGY_MCP_WIRE_PREFIX))
						.map((tc) => {
							const nfName = session.bridge.resolveNfToolName(tc.rawName);
							const args = cleanAgyToolArgs(tc.args, session.bridge.allowedKeysFor(nfName));
							return { nfName, args, canonicalArgs: canonicalizeToolArgs(args) };
						});

					const transcriptMatchesArrived =
						transcriptBridgeCalls.length > 0 &&
						arrivedCalls.every((live) =>
							transcriptBridgeCalls.some((tc) => tc.nfName === live.nfName),
						);

					if (transcriptMatchesArrived) {
						for (const tc of transcriptBridgeCalls) {
							const live = claimLiveMatch(tc.nfName, tc.canonicalArgs);
							const toolUseId = `agy_call_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
							toolUses.push({
								toolUseId,
								name: tc.nfName,
								input: live ? live.args : tc.args,
								streamStartedAt: live?.arrivedAt ?? Date.now(),
								streamCompletedAt: Date.now(),
							});
							session.suspendedBatch.set(toolUseId, {
								toolUseId,
								nfName: tc.nfName,
								canonicalArgs: live ? live.canonicalArgs : tc.canonicalArgs,
								liveCallId: live?.callId,
							});
						}
					} else {
						for (const live of unmatchedLive) {
							const toolUseId = `agy_call_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
							toolUses.push({
								toolUseId,
								name: live.nfName,
								input: live.args,
								streamStartedAt: live.arrivedAt,
								streamCompletedAt: Date.now(),
							});
							session.suspendedBatch.set(toolUseId, {
								toolUseId,
								nfName: live.nfName,
								canonicalArgs: live.canonicalArgs,
								liveCallId: live.callId,
							});
						}
					}

					// Detach step callbacks while suspended so any background arrivals queue in bridge.
					if (session.activePrompt) {
						session.activePrompt.onUpdate = undefined;
						session.activePrompt.onSettled = undefined;
					}
					session.bridge.setOnToolCall(undefined);

					if (usageStep?.usage) {
						yield {
							usage: {
								...usageStep.usage,
								...(session.contextWindow ? { contextWindow: session.contextWindow } : {}),
							},
						};
					}
					yield {
						toolUses,
						stopReason: "tool_use",
						conversationId: session.sessionId,
						...(input.accountId ? { credentialId: input.accountId } : {}),
					};

					// If this was an ephemeral worker (e.g. a nested reflection loop that unexpectedly
					// requested a tool), keep it alive in the pool under a temporary key? No: reflections
					// run with tools=[] or read-only tools inside their own loop, so if an ephemeral worker
					// yields toolUses, promote it into `sessions`? Wait: nested reflection loops pass
					// `stickySessionKey = narratorId` (which is already occupied by the parent!). If a
					// reflection loop calls tools over multiple steps, keeping the parent untouched is still
					// fine because the reflection loop passes the full history on step 2 (replaying tool result).
					// So closing the ephemeral session cleanly after yielding is safe and leak-free!
					if (isEphemeral) {
						session.bridge.abortAllSuspended("Ephemeral step completed");
					}
					return;
				}

				if (item.kind === "prompt_settled") {
					const active = session.activePrompt;
					session.activePrompt = undefined;
					session.suspendedBatch.clear();
					session.bridge.setOnToolCall(undefined);

					if (active?.error) {
						destroySessionOnFailure = true;
						throw active.error;
					}

					const steps = await session.transcript.waitForNewSteps({
						maxWaitMs: 120,
						intervalMs: 25,
						predicate: (rows) => rows.some((r) => r.usage !== undefined),
					});
					const transcriptUsage = [...steps].reverse().find((r) => r.usage !== undefined)?.usage;
					const finalUsage = transcriptUsage ?? promptUsageToStreamUsage(active?.result?.usage);

					// Record committed history prefix so the next user turn reuses KV cache!
					session.lastInputTurnCount = input.turns.length;
					session.lastInputPrefixHash = historyPrefixFingerprint(input.turns, input.turns.length);
					session.lastAssistantText = accumulatedText;

					if (finalUsage) {
						yield {
							usage: {
								...finalUsage,
								...(session.contextWindow ? { contextWindow: session.contextWindow } : {}),
							},
						};
					}
					yield {
						stopReason: active?.result?.stopReason ?? "end_turn",
						conversationId: session.sessionId,
						...(input.accountId ? { credentialId: input.accountId } : {}),
					};
					return;
				}
			}
		} catch (err) {
			input.requestDump?.setResponseError(err);
			if (!session.isAlive() || destroySessionOnFailure) {
				keepSessionAfterStep = false;
			}
			throw err;
		} finally {
			input.signal.removeEventListener("abort", onAbort);
			session.bridge.setOnToolCall(undefined);
			if (session.activePrompt) {
				session.activePrompt.onUpdate = undefined;
				session.activePrompt.onSettled = undefined;
			}
			session.busy = false;
			session.lastUsedAt = Date.now();

			if (isEphemeral || !keepSessionAfterStep) {
				this.ephemeralSessions.delete(session);
				if (input.sessionKey && this.sessions.get(input.sessionKey) === session) {
					this.sessions.delete(input.sessionKey);
				}
				await session.close().catch(() => undefined);
			}
		}
	}

	private async cancelActivePrompt(session: AgyManagedSession): Promise<void> {
		const active = session.activePrompt;
		session.suspendedBatch.clear();
		session.bridge.abortAllSuspended("Cancelled by user");
		if (!active || active.settled) {
			session.activePrompt = undefined;
			return;
		}
		try {
			session.client.cancel(session.sessionId);
		} catch {
			// Ignore cancel errors on already-dead transport.
		}
		const settled = await Promise.race([
			active.promise.then(
				() => true,
				() => true,
			),
			new Promise<boolean>((resolve) => setTimeout(() => resolve(false), CANCEL_SETTLE_TIMEOUT_MS)),
		]);
		session.activePrompt = undefined;
		if (!settled) {
			// Did not cancel cleanly in time — tear down so no zombie session lingers.
			await session.close().catch(() => undefined);
		}
	}

	/** Ephemeral text or JSON-Schema structured generation for `generate` / `generateWithMeta`. */
	async runGenerate(params: {
		executable: string;
		bareModel: string;
		text: string;
		systemInstruction?: string;
		accountId?: string;
		options?: GenerateOptions;
	}): Promise<GenerateMetaResult> {
		this.sweepStaleDirsOnce();
		const responseFormat = params.options?.responseFormat;
		const signal = params.options?.signal;

		const structuredBridge = responseFormat
			? createStructuredOutputBridge(responseFormat.schema, responseFormat.name, () => {
					void params.options?.onGenerationProgress?.();
				})
			: undefined;

		const systemBase = params.systemInstruction?.trim() || "You are a helpful AI assistant.";
		const systemPrompt = responseFormat
			? `${systemBase}\n\nIMPORTANT: You MUST return your final answer by calling the tool \`${AGY_MCP_WIRE_PREFIX}${STRUCTURED_OUTPUT_TOOL_NAME}\` exactly once with a JSON object matching its schema. Do not answer with plain text instead of calling the tool.`
			: systemBase;

		const { runtimeDir } = await prepareBridgeRuntimeDir(systemPrompt, "");
		const client = new AgyAcpClient({
			executable: params.executable,
			args: [
				"--process-per-session",
				"--include-default-customizations=false",
				"--agent",
				AGENT_BRIDGE_NAME,
				"--dangerously-skip-permissions",
				"--disable-telemetry",
			],
			cwd: runtimeDir,
		});

		try {
			await client.initialize(signal);
			const created = await client.newSession(
				{
					cwd: runtimeDir,
					mcpServers: structuredBridge ? [structuredBridge.acpMcpServerConfig] : [],
				},
				signal,
			);

			const modelOpt = created.configOptions?.find((opt) => opt.id === "model");
			const thoughtOpt = created.configOptions?.find((opt) => opt.id === "thought_level");
			const supportedLevels: AntigravityThoughtLevel[] = [];
			for (const opt of thoughtOpt?.options ?? []) {
				if (
					opt.value === "low" ||
					opt.value === "medium" ||
					opt.value === "high" ||
					opt.value === "xhigh"
				) {
					supportedLevels.push(opt.value);
				}
			}

			if (params.bareModel && params.bareModel !== modelOpt?.currentValue) {
				await client.setConfigOption(created.sessionId, "model", params.bareModel, signal);
			}
			const targetThought = mapReasoningEffortToAgyThoughtLevel(
				params.options?.reasoningEffort,
				settings.antigravity?.defaultThoughtLevel,
				supportedLevels,
			);
			if (targetThought && targetThought !== thoughtOpt?.currentValue) {
				await client.setConfigOption(created.sessionId, "thought_level", targetThought, signal);
			}

			const transcript = new AgyTranscriptReader(created.sessionId);
			let text = "";
			const onAbort = () => client.cancel(created.sessionId);
			signal?.addEventListener("abort", onAbort, { once: true });

			let promptResult: AcpSessionPromptResult;
			try {
				promptResult = await client.prompt(
					created.sessionId,
					[{ type: "text", text: params.text }],
					{
						onUpdate: (update) => {
							if (update.sessionUpdate === "agent_thought_chunk") {
								const delta = update.content?.text;
								if (typeof delta === "string" && delta) {
									void params.options?.onReasoningDelta?.(delta);
								}
							} else if (update.sessionUpdate === "agent_message_chunk") {
								const delta = update.content?.text;
								if (typeof delta === "string" && delta) {
									text += delta;
									if (!responseFormat) {
										void params.options?.onTextDelta?.(delta);
									}
								}
							}
						},
					},
				);
			} finally {
				signal?.removeEventListener("abort", onAbort);
			}

			signal?.throwIfAborted();
			const steps = await transcript.waitForNewSteps({ maxWaitMs: 120, intervalMs: 25 });
			const usageSnap =
				[...steps].reverse().find((s) => s.usage !== undefined)?.usage ??
				promptUsageToStreamUsage(promptResult.usage);
			const usage = buildUsageDataFromSnapshot(usageSnap);

			if (responseFormat) {
				const captured = structuredBridge?.captured();
				if (captured) {
					const summaryField = responseFormat.summaryField;
					const rawSummary = summaryField ? captured[summaryField] : undefined;
					const reasoningSummary =
						typeof rawSummary === "string" && rawSummary.trim() ? rawSummary.trim() : undefined;
					return {
						text: JSON.stringify(captured),
						structured: captured,
						...(reasoningSummary ? { reasoningSummary } : {}),
						usage,
						...(params.accountId ? { credentialId: params.accountId } : {}),
					};
				}
				// Fallback: check if model replied with valid raw JSON in text.
				try {
					const trimmed = text.trim();
					const jsonMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
					const candidate = (jsonMatch ? jsonMatch[1] : trimmed)?.trim() ?? "";
					const parsed = JSON.parse(candidate) as Record<string, unknown>;
					if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
						const summaryField = responseFormat.summaryField;
						const rawSummary = summaryField ? parsed[summaryField] : undefined;
						const reasoningSummary =
							typeof rawSummary === "string" && rawSummary.trim() ? rawSummary.trim() : undefined;
						return {
							text: JSON.stringify(parsed),
							structured: parsed,
							...(reasoningSummary ? { reasoningSummary } : {}),
							usage,
							...(params.accountId ? { credentialId: params.accountId } : {}),
						};
					}
				} catch {
					// Not valid JSON; explicitly report degradation per ProviderAdapter contract.
				}
				return {
					text,
					usage,
					...(params.accountId ? { credentialId: params.accountId } : {}),
					responseFormatDegraded: `Model did not invoke ${STRUCTURED_OUTPUT_TOOL_NAME} or emit valid JSON`,
				};
			}

			return {
				text,
				usage,
				...(params.accountId ? { credentialId: params.accountId } : {}),
			};
		} finally {
			structuredBridge?.close();
			await client.close().catch(() => undefined);
			await rm(runtimeDir, { recursive: true, force: true }).catch(() => undefined);
		}
	}

	/**
	 * Generate an image via `agy`'s built-in `generate_image` tool and return an OpenAI
	 * Images API-compatible synthetic `Response` (`{ data: [{ b64_json }] }`).
	 */
	async runGenerateImage(params: {
		executable: string;
		request: ImageGenerationRequest;
		accountId?: string;
	}): Promise<ImageGenerationResponse> {
		this.sweepStaleDirsOnce();
		const runtimeDir = await prepareImageGenRuntimeDir();
		const client = new AgyAcpClient({
			executable: params.executable,
			args: [
				"--process-per-session",
				"--include-default-customizations=false",
				"--agent",
				AGENT_IMAGEGEN_NAME,
				"--dangerously-skip-permissions",
				"--disable-telemetry",
			],
			cwd: runtimeDir,
		});

		try {
			await client.initialize(params.request.signal);
			const created = await client.newSession(
				{ cwd: runtimeDir, mcpServers: [] },
				params.request.signal,
			);

			const instructions = [
				`Generate an image with the following prompt:\n${params.request.prompt}`,
			];
			if (params.request.size)
				instructions.push(`Requested dimensions / size: ${params.request.size}`);
			if (params.request.quality) instructions.push(`Requested quality: ${params.request.quality}`);
			if (params.request.transparentBackground) {
				instructions.push("Use a transparent background (PNG).");
			}

			const discoveredPaths = new Set<string>();
			let assistantText = "";
			const extractPaths = (value: unknown) => {
				if (typeof value === "string") {
					for (const match of value.matchAll(
						/(?:[A-Za-z]:\\|\/)[^\s"'<>|]+\.(?:png|jpg|jpeg|webp)/gi,
					)) {
						discoveredPaths.add(match[0]);
					}
				} else if (Array.isArray(value)) {
					for (const item of value) extractPaths(item);
				} else if (value && typeof value === "object") {
					for (const v of Object.values(value as Record<string, unknown>)) extractPaths(v);
				}
			};

			const onAbort = () => client.cancel(created.sessionId);
			params.request.signal.addEventListener("abort", onAbort, { once: true });
			try {
				await client.prompt(
					created.sessionId,
					[{ type: "text", text: instructions.join("\n\n") }],
					{
						onUpdate: (update) => {
							if (update.sessionUpdate === "tool_call_update") {
								extractPaths(update.rawOutput);
								extractPaths(update.rawInput);
							} else if (update.sessionUpdate === "agent_message_chunk") {
								const delta = update.content?.text;
								if (typeof delta === "string" && delta) assistantText += delta;
							}
						},
					},
				);
			} finally {
				params.request.signal.removeEventListener("abort", onAbort);
			}

			params.request.signal.throwIfAborted();

			// Search discovered paths, brain session dir, and runtime dir for the generated image file.
			const candidates: string[] = [];
			for (const p of discoveredPaths) {
				if (existsSync(p)) candidates.push(p);
			}
			for (const p of findImageFilesInDir(agyBrainDir(created.sessionId))) {
				if (!candidates.includes(p)) candidates.push(p);
			}
			for (const p of findImageFilesInDir(runtimeDir)) {
				if (!candidates.includes(p)) candidates.push(p);
			}

			// Pick the most recently modified image file.
			candidates.sort((a, b) => {
				try {
					return statSync(b).mtimeMs - statSync(a).mtimeMs;
				} catch {
					return 0;
				}
			});

			const imageFile = candidates[0];
			if (!imageFile) {
				const detail = assistantText.trim().slice(0, 400);
				const status = /503|unavailable|no capacity/i.test(detail) ? 503 : 502;
				logger.warn("Antigravity generate_image completed without producing an image file", {
					sessionId: created.sessionId,
					detail: detail || undefined,
				});
				return {
					response: Response.json(
						{
							error: {
								message: detail || "Antigravity did not produce a generated image file",
							},
						},
						{ status },
					),
					...(params.accountId ? { credentialId: params.accountId } : {}),
				};
			}

			const bytes = await readFile(imageFile);
			const b64 = bytes.toString("base64");
			return {
				response: Response.json({ data: [{ b64_json: b64 }] }, { status: 200 }),
				...(params.accountId ? { credentialId: params.accountId } : {}),
			};
		} catch (err) {
			if (params.request.signal.aborted) throw err;
			const message = err instanceof Error ? err.message : String(err);
			return {
				response: Response.json({ error: { message } }, { status: 502 }),
				...(params.accountId ? { credentialId: params.accountId } : {}),
			};
		} finally {
			await client.close().catch(() => undefined);
			await rm(runtimeDir, { recursive: true, force: true }).catch(() => undefined);
		}
	}

	/** Return cached probe info synchronously for UI/readiness queries. */
	peekProbe(): AgyProbeResult {
		return peekAgyProbe(this.resolveExecutable());
	}
}

let singletonPool: AgySessionPool | null = null;
let resetHookRegistered = false;

export function getAgySessionPool(): AgySessionPool {
	if (!singletonPool) singletonPool = new AgySessionPool();
	if (!resetHookRegistered) {
		resetHookRegistered = true;
		registerUpstreamSessionResetHook((narratorId) => {
			if (singletonPool) {
				void singletonPool.closeSession(narratorId).catch(() => undefined);
			}
		});
	}
	return singletonPool;
}

export function resetAgySessionPoolForTest(pool?: AgySessionPool): void {
	if (singletonPool) {
		void singletonPool.disposeAll().catch(() => undefined);
	}
	singletonPool = pool ?? null;
}

/** Tear down all active `agy` subprocesses on graceful server shutdown without instantiating a new pool. */
export async function disposeAgySessionPool(): Promise<void> {
	if (!singletonPool) return;
	await singletonPool.disposeAll().catch(() => undefined);
}

/**
 * Best-effort non-blocking startup warmup when `agy` is installed and enabled:
 * syncs the active keyring account, probes the model catalog if uncached, and
 * refreshes the active account's subscription quota snapshot.
 */
export async function warmupAgyOnStartup(): Promise<void> {
	const pool = getAgySessionPool();
	const executable = pool.resolveExecutable();
	if (!executable) return;
	const state = await agyAccounts.syncCurrent().catch(() => agyAccounts.state());
	const probe = await pool.probe(undefined, false).catch(() => null);
	if (probe?.state === "ready") {
		await refreshAgyQuota(executable, state.activeId ?? "default").catch(() => undefined);
	}
}

export function isRetryableAgyError(err: unknown): boolean {
	if (!(err instanceof AgyTransportError)) return false;
	return /exited unexpectedly|timed out|ECONNRESET|EPIPE/i.test(err.message);
}

export function getActiveAgyAccountId(): Promise<string | undefined> {
	return agyAccounts
		.state()
		.then((s) => s.activeId)
		.catch(() => undefined);
}
