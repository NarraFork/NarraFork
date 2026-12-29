/**
 * Session pool & isolated runtime manager for `AntigravityProvider`.
 *
 * Responsibilities:
 * 1. Create isolated runtime directories under `~/.narrafork/antigravity/runtime/<id>`
 *    with custom agent `.agents/agents/nf-bridge.md` (`tools: []`), a `PreToolUse` hook that
 *    denies every tool except the ones bridged from NarraFork, and a `PreInvocation` mid-turn
 *    injection hook. Never touches the user's workspace directory.
 * 2. Keep persistent `agy acp --process-per-session` sessions keyed by `stickySessionKey` so
 *    multi-step tool loops and multi-turn conversations reuse KV prefix cache (~95%+ cached
 *    reads). A timer closes sessions nobody uses any more.
 * 3. Detect concurrent calls on a busy/suspended session (e.g. DangerReflection,
 *    ExitPlanReflection, TaskReflection, or concurrent ContextAsk sharing the same
 *    `narratorId`) and route them to isolated ephemeral workers so the suspended parent
 *    session is never deadlocked or corrupted.
 * 4. Coordinate serialized account switches (`changeAccount`): new steps wait, running steps
 *    get time to finish, then every `agy` process is closed so the next turn starts cleanly
 *    under the newly written OS keyring entry.
 * 5. Provide ephemeral runners for `generateText`, `generateStructured`, and `generateImage`.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type { AntigravityThoughtLevel } from "@shared/antigravity";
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
import { onUpstreamSessionReset } from "../upstream-session-reset";
import type {
	AcpPromptContentBlock,
	AcpSessionPromptResult,
	AcpSessionUpdate,
} from "./acp-protocol";
import { AgyTransportError } from "./acp-transport";
import { type AgyAccountIndex, agyAccounts } from "./agy-accounts";
import { AgyAcpClient } from "./agy-client";
import {
	computeAgyInputCharacters,
	extractTrailingToolContinuation,
	historyPrefixFingerprint,
	renderHistoryReplayPrompt,
	renderInputItemsToPromptBlocks,
	renderMidTurnInjectionText,
} from "./agy-history";
import { AGY_HOOK_CLI_FLAG } from "./agy-hook-cli";
import { peekAgyExecutable } from "./agy-locate";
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
import { type AgyProbeResult, detectAgy, peekAgyProbe, probeAgyModels } from "./agy-models";
import { refreshAgyQuota } from "./agy-quota";
import { isAgyEnabled } from "./agy-settings";
import { mapReasoningEffortToAgyThoughtLevel } from "./agy-thought-level";
import { agyBrainDir, AgyTranscriptReader, removeAgySessionRecords } from "./agy-transcript";

const AGENT_BRIDGE_NAME = "nf-bridge";
const AGENT_IMAGEGEN_NAME = "nf-imagegen";
const IDLE_SESSION_TTL_MS = 30 * 60_000;
/** A session waiting for a tool result (a long command, an approval) is kept longer. */
const SUSPENDED_SESSION_TTL_MS = 2 * 60 * 60_000;
const IDLE_SWEEP_INTERVAL_MS = 60_000;
/** How long an account change waits for running steps before it closes them. */
const ACCOUNT_DRAIN_TIMEOUT_MS = 30_000;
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

/** Development runtime only: compiled builds answer the hook through `--agy-hook`. */
function toolGateScript(): string {
	const hookModule = join(import.meta.dir, "agy-hook-cli.ts");
	return `process.exit(require(${JSON.stringify(hookModule)}).runAgyHookCli(["tool-gate", process.argv[2]]));\n`;
}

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
	/** The only tools this agent may call: an exact name, or every name with this prefix. */
	allowedTool: string;
	gateScript: string;
	preInvokeScript: string;
	injectionFile: string;
}): { gateCommand: string; preInvokeCommand: string } {
	const exe = quoteCmdArg(options.execPath);
	if (options.compiled) {
		return {
			gateCommand: `${exe} ${AGY_HOOK_CLI_FLAG} tool-gate ${options.allowedTool}`,
			preInvokeCommand: `${exe} ${AGY_HOOK_CLI_FLAG} pre-invoke ${quoteCmdArg(options.injectionFile)}`,
		};
	}
	return {
		gateCommand: `${exe} ${quoteCmdArg(options.gateScript)} ${options.allowedTool}`,
		preInvokeCommand: `${exe} ${quoteCmdArg(options.preInvokeScript)}`,
	};
}

/**
 * Regular expression for every tool name that does not start with `prefix`.
 *
 * `agy` matches hooks with RE2, which has no negative lookahead, so the complement is spelled
 * out. Allowed calls then never start a hook process, which would add its startup time to
 * every tool call.
 */
export function toolNamesOutsidePrefix(prefix: string): string {
	const chars = [...prefix];
	const alternatives = chars.flatMap((char, index) => {
		const head = prefix.slice(0, index);
		return [head, `${head}[^${char}].*`];
	});
	return `^(${alternatives.join("|")})$`;
}

async function prepareRuntimeDir(options: {
	idPrefix: string;
	agentName: string;
	agentMarkdown: string;
	allowedTool: string;
}): Promise<{ runtimeDir: string; injectionFile: string }> {
	const runtimeDir = join(runtimeRoot(), `${options.idPrefix}-${randomUUID()}`);
	const agentsDir = join(runtimeDir, ".agents", "agents");
	const hooksDir = join(runtimeDir, ".agents");
	await mkdir(agentsDir, { recursive: true });

	const gateScript = join(hooksDir, "tool-gate.js");
	const preInvokeScript = join(hooksDir, "pre-invoke.js");
	const injectionFile = join(hooksDir, "pending-injection.json");
	const compiled = isCompiledRuntime();
	const { gateCommand, preInvokeCommand } = buildAgyHookCommands({
		compiled,
		execPath: process.execPath,
		allowedTool: options.allowedTool,
		gateScript,
		preInvokeScript,
		injectionFile,
	});

	// One named hook set. Tool events nest their handlers under a matcher; the others list
	// handlers directly (https://antigravity.google/docs/hooks).
	const hooksConfig = {
		narrafork: {
			PreToolUse: [
				{
					matcher: toolNamesOutsidePrefix(options.allowedTool),
					hooks: [{ type: "command", command: gateCommand, timeout: 10 }],
				},
			],
			PreInvocation: [{ type: "command", command: preInvokeCommand, timeout: 10 }],
		},
	};

	const writes: Array<Promise<void>> = [
		writeFile(join(agentsDir, `${options.agentName}.md`), options.agentMarkdown, "utf8"),
		writeFile(join(hooksDir, "hooks.json"), JSON.stringify(hooksConfig, null, 2), "utf8"),
	];
	if (!compiled) {
		writes.push(
			writeFile(gateScript, toolGateScript(), "utf8"),
			writeFile(preInvokeScript, PRE_INVOKE_SCRIPT, "utf8"),
		);
	}
	await Promise.all(writes);

	return { runtimeDir, injectionFile };
}

function prepareBridgeRuntimeDir(systemPrompt: string, toolDocs: string) {
	return prepareRuntimeDir({
		idPrefix: "s",
		agentName: AGENT_BRIDGE_NAME,
		agentMarkdown: buildBridgeAgentMarkdown(systemPrompt, toolDocs),
		allowedTool: AGY_MCP_WIRE_PREFIX,
	});
}

function prepareImageGenRuntimeDir() {
	return prepareRuntimeDir({
		idPrefix: "img",
		agentName: AGENT_IMAGEGEN_NAME,
		agentMarkdown: buildImageGenAgentMarkdown(),
		allowedTool: "generate_image",
	});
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
		await removeAgySessionRecords(this.sessionId);
	}

	/** Waiting for NarraFork to run the tools it asked for. */
	get suspended(): boolean {
		return Boolean(this.activePrompt && !this.activePrompt.settled && this.suspendedBatch.size);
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

/**
 * Pair the batch recorded in the transcript with the calls that already arrived over HTTP.
 * Equal arguments decide first; only then may a call pair by name alone, because the same
 * arguments can be written differently in the two places. Pairing by name in one pass would
 * give `Read /a` the call that asked for `/b`.
 */
export function pairTranscriptCalls<
	T extends { nfName: string; canonicalArgs: string },
	L extends { nfName: string; canonicalArgs: string },
>(recorded: readonly T[], arrived: readonly L[]): Array<[T, L | undefined]> {
	const left = [...arrived];
	const take = (matches: (live: L) => boolean) => {
		const index = left.findIndex(matches);
		return index >= 0 ? left.splice(index, 1)[0] : undefined;
	};
	const exact = recorded.map((call) =>
		take((live) => live.nfName === call.nfName && live.canonicalArgs === call.canonicalArgs),
	);
	return recorded.map((call, index) => [
		call,
		exact[index] ?? take((live) => live.nfName === call.nfName),
	]);
}

/** Stop waiting for `work` when `signal` aborts; `work` itself keeps running. */
async function raceAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return work;
	signal.throwIfAborted();
	const aborted = Promise.withResolvers<never>();
	const onAbort = () => aborted.reject(signal.reason);
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([work, aborted.promise]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

export class AgySessionPool {
	private readonly sessions = new Map<string, AgyManagedSession>();
	private readonly ephemeralSessions = new Set<AgyManagedSession>();
	private accountQueue: Promise<unknown> = Promise.resolve();
	/** Requests that read the active account and may still use its `agy` process. */
	private readonly activeSteps = new Set<object>();
	private readonly drainWaiters = new Set<() => void>();
	private idleSweep?: ReturnType<typeof setInterval>;
	private sweptStale = false;

	/** The located `agy`, or `null` while the provider is off or `agy` is missing. */
	resolveExecutable(): string | null {
		if (!isAgyEnabled(settings.antigravity)) return null;
		return peekAgyExecutable(settings.antigravity?.executablePath) ?? null;
	}

	/** Like `resolveExecutable`, but looks `agy` up when nothing is known or it was missing. */
	async ensureExecutable(): Promise<string | null> {
		if (!isAgyEnabled(settings.antigravity)) return null;
		return this.resolveExecutable() ?? (await detectAgy(settings.antigravity?.executablePath));
	}

	async probe(signal?: AbortSignal, force = false): Promise<AgyProbeResult> {
		// Look again: this is the explicit refresh, so it also picks up an upgraded `agy`.
		const executable = isAgyEnabled(settings.antigravity)
			? await detectAgy(settings.antigravity?.executablePath)
			: null;
		if (!executable) {
			return {
				state: "unavailable",
				error: "agy executable not found",
				checkedAt: new Date().toISOString(),
			};
		}
		return probeAgyModels(executable, { force, signal });
	}

	/** Serialize work that reads or writes the shared `agy` keyring entry. */
	withAccountLock<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		const run = async (): Promise<T> => {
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

	/**
	 * Serialize an account mutation (login, switch, remove) and close cached `agy` processes
	 * first, so later requests spawn fresh processes reading the new keyring entry.
	 */
	changeAccount<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		return this.withAccountLock(async () => {
			await this.drainAndDispose(signal);
			return work();
		}, signal);
	}

	/**
	 * Wait until no account change is pending, then count this request as using the current
	 * account. The caller must release it, and must not hold it while changing the account.
	 */
	async beginStep(signal?: AbortSignal): Promise<() => void> {
		signal?.throwIfAborted();
		for (;;) {
			const pending = this.accountQueue;
			await raceAbort(pending, signal);
			if (pending === this.accountQueue) break;
		}
		const step = {};
		this.activeSteps.add(step);
		return () => {
			if (!this.activeSteps.delete(step) || this.activeSteps.size > 0) return;
			for (const wake of this.drainWaiters) wake();
		};
	}

	/**
	 * Let running requests finish on the account they started with, for a bounded time, then
	 * close every session. Sessions waiting for a tool result are closed too: their next step
	 * replays the history on the new account.
	 */
	async drainAndDispose(signal?: AbortSignal, timeoutMs = ACCOUNT_DRAIN_TIMEOUT_MS): Promise<void> {
		if (this.activeSteps.size > 0) {
			const drained = Promise.withResolvers<void>();
			const timer = setTimeout(drained.resolve, timeoutMs);
			this.drainWaiters.add(drained.resolve);
			try {
				await raceAbort(drained.promise, signal);
			} finally {
				clearTimeout(timer);
				this.drainWaiters.delete(drained.resolve);
			}
		}
		signal?.throwIfAborted();
		await this.disposeAll();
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
		this.stopIdleSweep();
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

	/** Keep a session under its sticky key; the sweep closes it even if no request follows. */
	private keepSession(key: string, session: AgyManagedSession): void {
		this.sessions.set(key, session);
		if (this.idleSweep) return;
		this.idleSweep = setInterval(() => this.evictIdleSessions(), IDLE_SWEEP_INTERVAL_MS);
		this.idleSweep.unref();
	}

	private stopIdleSweep(): void {
		clearInterval(this.idleSweep);
		this.idleSweep = undefined;
	}

	evictIdleSessions(now = Date.now()): void {
		for (const [key, session] of this.sessions) {
			const ttl = session.suspended ? SUSPENDED_SESSION_TTL_MS : IDLE_SESSION_TTL_MS;
			if (!session.isAlive() || (!session.busy && now - session.lastUsedAt > ttl)) {
				this.sessions.delete(key);
				void session.close().catch(() => undefined);
			}
		}
		if (this.sessions.size === 0) this.stopIdleSweep();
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

		let createdSessionId: string | undefined;
		try {
			await client.initialize(params.signal);
			const created = await client.newSession(
				{
					cwd: runtimeDir,
					mcpServers: params.tools.length > 0 ? [bridge.acpMcpServerConfig] : [],
				},
				params.signal,
			);
			createdSessionId = created.sessionId;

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
			await removeAgySessionRecords(createdSessionId);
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

		// A one-off request never touches the persistent session of the narrator it belongs to.
		const sessionKey = input.ephemeral ? undefined : input.sessionKey;
		const existing = sessionKey ? this.sessions.get(sessionKey) : undefined;
		const trailingTools = extractTrailingToolContinuation(input.turns);

		let session: AgyManagedSession;
		let isEphemeral = !sessionKey;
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
				if (sessionKey) this.sessions.delete(sessionKey);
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
				if (sessionKey) this.keepSession(sessionKey, session);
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
			if (sessionKey) this.keepSession(sessionKey, session);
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
						for (const [tc, live] of pairTranscriptCalls(transcriptBridgeCalls, unmatchedLive)) {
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
								...(session.contextWindow
									? { contextWindow: session.contextWindow, contextWindowReported: true }
									: {}),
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
								...(session.contextWindow
									? { contextWindow: session.contextWindow, contextWindowReported: true }
									: {}),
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
				if (sessionKey && this.sessions.get(sessionKey) === session) {
					this.sessions.delete(sessionKey);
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

		let sessionId: string | undefined;
		try {
			await client.initialize(signal);
			const created = await client.newSession(
				{
					cwd: runtimeDir,
					mcpServers: structuredBridge ? [structuredBridge.acpMcpServerConfig] : [],
				},
				signal,
			);
			sessionId = created.sessionId;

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
			await removeAgySessionRecords(sessionId);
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
		const { runtimeDir } = await prepareImageGenRuntimeDir();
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

		let sessionId: string | undefined;
		try {
			await client.initialize(params.request.signal);
			const created = await client.newSession(
				{ cwd: runtimeDir, mcpServers: [] },
				params.request.signal,
			);
			sessionId = created.sessionId;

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
			await removeAgySessionRecords(sessionId);
		}
	}

	/**
	 * Read the live keyring entry into the account index. While an account change is pending
	 * the saved index is returned instead of waiting for it.
	 */
	async syncAccounts(): Promise<AgyAccountIndex> {
		const queued = this.accountQueue;
		const idle = await Promise.race([
			queued.then(() => true),
			new Promise<boolean>((resolve) => setTimeout(resolve, 0, false)),
		]);
		if (!idle) return agyAccounts.state();
		return this.withAccountLock(() => agyAccounts.syncCurrent()).catch(() => agyAccounts.state());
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
		onUpstreamSessionReset((narratorId) => {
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
 * Best-effort background preparation once an administrator has turned Antigravity on (server
 * start or the settings change itself): finds `agy`, records the signed-in account, reads the
 * model list if it is not cached, and refreshes the subscription quota. Does nothing at all
 * while the provider is off.
 */
export async function warmupAgy(): Promise<void> {
	if (!isAgyEnabled(settings.antigravity)) return;
	const pool = getAgySessionPool();
	const executable = await detectAgy(settings.antigravity?.executablePath);
	if (!executable) return;
	const state = await pool.syncAccounts();
	const probe = await pool.probe(undefined, false).catch(() => null);
	if (probe?.state === "ready") {
		await refreshAgyQuota(executable, state.activeId ?? "default").catch(() => undefined);
	}
}

/** Follow the switch in the settings: prepare on enable, close every process on disable. */
export function applyAgyEnabledChange(before: boolean, after: boolean): void {
	if (before === after) return;
	void (after ? warmupAgy() : disposeAgySessionPool()).catch((error) =>
		logger.warn("Applying the Antigravity switch failed", { error: String(error) }),
	);
}
