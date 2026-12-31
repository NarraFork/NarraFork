/**
 * True `ProviderAdapter` implementation for Antigravity (`antigravity:<model>`).
 *
 * Runs completely inside NarraFork's native `AgentLoop`:
 * - Every NF tool (built-in, dynamic `/load`, external MCP, plugins) is bridged through
 *   an isolated `agy acp --process-per-session` custom agent (`tools: []`) + suspendable
 *   loopback Streamable HTTP MCP bridge.
 * - Permissions, DangerReflection, ExitPlanReflection, TaskReflection, AskUserQuestion,
 *   usage history (`api_requests`), cost estimates, context meter, and subagents all work
 *   identically to Codex.
 * - Supports multi-account automatic failover on quota exhaustion with seamless NF history
 *   replay when `settings.antigravity.autoSwitchAccount` is enabled.
 */

import { parseModelId } from "@shared/model-id";
import { logger } from "../../logger";
import { settings } from "../../settings";
import type { NeutralTurn, ResolvedImage } from "../projection/turns";
import type {
	BuiltHistory,
	ChatParams,
	DbMessage,
	GenerateMetaResult,
	GenerateOptions,
	ImageGenerationRequest,
	ImageGenerationResponse,
	ParsedStreamEvent,
	ProviderAdapter,
} from "../provider";
import { requireTextCompletion } from "../stream-completion";
import type { ToolLoadingTarget } from "../tool-loading";
import { resolveToolJsonSchema } from "../tool-registry";
import type { ResolvedToolDefinition } from "../types";
import { type AgyAccounts, agyAccounts, isQuotaExhaustedError } from "./agy-accounts";
import { buildAgyHistory, extractAgyHistory, injectAgySystemPrompt } from "./agy-history";
import { AGY_MCP_WIRE_PREFIX, type AgyToolInput } from "./agy-mcp-bridge";
import { cachedAgyModels } from "./agy-models";
import { refreshAgyQuota } from "./agy-quota";
import { type AgySessionPool, type ChatStepInput, getAgySessionPool } from "./agy-session-pool";
import { AGY_PROVIDER_PREFIX, isAgyEnabled } from "./agy-settings";
import { mapReasoningEffortToAgyThoughtLevel } from "./agy-thought-level";

const MAX_AUTO_FAILOVER_ATTEMPTS = 8;
/** Reading the exhausted account's final quota is nice to have; others wait behind it. */
const OUTGOING_QUOTA_TIMEOUT_MS = 5_000;

function resolveBareAgyModel(rawModel: string): string {
	const parsed = parseModelId(rawModel);
	const candidate = parsed.provider === AGY_PROVIDER_PREFIX ? parsed.model : rawModel.trim();
	if (candidate && candidate !== "default") return candidate;
	const configured = settings.antigravity?.defaultModel?.trim();
	if (configured) return configured;
	const firstCached = cachedAgyModels(settings.antigravity)[0]?.id;
	return firstCached ?? "gemini-4-neon";
}

/** A replay must reach the account that served the request it repeats. */
function assertReplayRoute(replay: ChatParams["replay"], accountId: string | undefined): void {
	if (!replay) return;
	if (
		replay.validateCredential?.() === false ||
		(replay.credentialId !== undefined && replay.credentialId !== accountId)
	) {
		throw new Error("Antigravity replay account changed before dispatch");
	}
}

export interface AntigravityProviderDeps {
	pool?: AgySessionPool;
	accounts?: AgyAccounts;
}

export class AntigravityProvider implements ProviderAdapter {
	private readonly pool: AgySessionPool;
	private readonly accounts: AgyAccounts;

	constructor(deps?: AntigravityProviderDeps) {
		this.pool = deps?.pool ?? getAgySessionPool();
		this.accounts = deps?.accounts ?? agyAccounts;
	}

	/**
	 * Convert NF's `ResolvedToolDefinition[]` into normalized `{ name, description, inputSchema }`
	 * entries via `resolveToolJsonSchema`. The MCP bridge then sanitizes and compacts wire schemas
	 * to `<= 42KB` while embedding full verbatim `<tool_documentation>` in `nf-bridge.md`.
	 */
	formatTools(tools: ResolvedToolDefinition[]): unknown[] {
		return tools.map((tool): AgyToolInput => ({
			name: tool.name,
			description: tool.description,
			inputSchema: resolveToolJsonSchema(tool),
		}));
	}

	/**
	 * Return `undefined` so dynamic tool loads (`/load`, `ToolSearch`) trigger NF's
	 * `replace_tools` rebaseline, cleanly rebuilding the `agy` MCP tool list on change.
	 */
	toolLoadingTarget(): ToolLoadingTarget | undefined {
		return undefined;
	}

	getActiveReasoningSource(): string {
		return AGY_PROVIDER_PREFIX;
	}

	async buildHistory(
		dbMessages: DbMessage[],
		model: string,
		narratorId?: string,
	): Promise<BuiltHistory> {
		return buildAgyHistory(dbMessages, narratorId, model);
	}

	injectSystemPrompt(history: unknown[], systemPrompt: string): void {
		injectAgySystemPrompt(history, systemPrompt);
	}

	private async requireExecutable(): Promise<string> {
		if (!isAgyEnabled(settings.antigravity)) throw new Error("Antigravity 供应商未启用");
		const executable = await this.pool.ensureExecutable();
		if (!executable) {
			throw new Error("未找到可用的 agy 可执行文件，请在供应商设置中安装或配置路径");
		}
		return executable;
	}

	private async currentAccountId(): Promise<string | undefined> {
		try {
			return (await this.accounts.state()).activeId;
		} catch {
			return undefined;
		}
	}

	/**
	 * Move to another saved account after `failedAccountId` ran out of quota. Returns whether
	 * the request should be tried again. The caller must have released its step: running
	 * requests of other conversations are awaited before the account changes.
	 */
	private async tryAutoFailover(
		executable: string,
		failedAccountId: string | undefined,
		tried: Set<string>,
		signal?: AbortSignal,
	): Promise<boolean> {
		if (!settings.antigravity?.autoSwitchAccount || signal?.aborted) return false;
		if (failedAccountId) tried.add(failedAccountId);
		try {
			return await this.pool.withAccountLock(async () => {
				// Several conversations usually hit the limit together. The first one switches;
				// the others only need to try again on the account that is active now.
				const activeId = await this.currentAccountId();
				if (activeId && activeId !== failedAccountId && !tried.has(activeId)) return true;
				const next = await this.accounts.nextFailoverAccount(tried);
				if (!next) return false;
				logger.info("Antigravity quota exhausted; auto-switching account", {
					from: failedAccountId,
					to: next.id,
				});
				await this.pool.drainAndDispose(signal);
				if (failedAccountId) {
					await refreshAgyQuota(executable, failedAccountId, {
						force: true,
						signal: AbortSignal.timeout(OUTGOING_QUOTA_TIMEOUT_MS),
					}).catch(() => undefined);
				}
				await this.accounts.switchTo(next.id);
				void refreshAgyQuota(executable, next.id, { force: true }).catch(() => undefined);
				return true;
			}, signal);
		} catch (error) {
			// The caller reports the quota error, which says more than a failed switch.
			if (!signal?.aborted) {
				logger.warn("Antigravity automatic account switch failed", { error: String(error) });
			}
			return false;
		}
	}

	async *chat(params: ChatParams): AsyncGenerator<ParsedStreamEvent> {
		const executable = await this.requireExecutable();
		const bareModel = resolveBareAgyModel(params.model);
		const thoughtLevel = mapReasoningEffortToAgyThoughtLevel(
			params.reasoningEffort,
			settings.antigravity?.defaultThoughtLevel,
		);
		const { injectedSystemPrompt, turns: baseTurns } = extractAgyHistory(params.history);
		const turns: NeutralTurn[] = [...baseTurns];

		// Append any non-persisted current user content / images (e.g. DangerReflection,
		// ExitPlanReflection, TaskReflection, or diagnostic turns).
		const hasContent = Boolean(params.content && params.content !== ".");
		const directImages: ResolvedImage[] = (params.images ?? []).map((img) => {
			const fmt = img.format || "png";
			const mediaType = fmt.includes("/") ? fmt : `image/${fmt === "jpg" ? "jpeg" : fmt}`;
			const base64 = img.base64.replace(/^data:[^;]+;base64,/i, "");
			return { format: fmt, mediaType, base64 };
		});
		if (hasContent || directImages.length > 0) {
			turns.push({
				kind: "input",
				items: [
					{
						envelopeId: `inline_${turns.length}`,
						role: "user",
						text: hasContent ? params.content : "",
						images: directImages,
					},
				],
			});
		} else if (turns.length === 0) {
			turns.push({
				kind: "input",
				items: [
					{
						envelopeId: "inline_0",
						role: "user",
						text: params.content || params.compactContinuation || ".",
						images: [],
					},
				],
			});
		}
		for (const message of params.additionalMessages ?? []) {
			turns.push({
				kind: "input",
				items: [
					{
						envelopeId: `extra_${turns.length}`,
						role: "user",
						text: message.content,
						images: [],
					},
				],
			});
		}

		let systemPrompt = injectedSystemPrompt ?? "";
		// A text-only request must not run tools, so it is not offered any.
		let tools = params.textOnly ? [] : ((params.tools ?? []) as AgyToolInput[]);
		if (params.reflectionAllowedTools?.length) {
			const allowed = new Set(params.reflectionAllowedTools);
			tools = tools.filter((tool) => allowed.has(tool.name));
			const wireNames = tools.map((tool) => `${AGY_MCP_WIRE_PREFIX}${tool.name}`).join(", ");
			const gateNotice = [
				"<reflection_gate>",
				`You are executing an internal NarraFork reflection review gate. Only these decision tools are declared in this session: ${wireNames}.`,
				"Workspace, shell, search, and file tools are intentionally absent here. Even when a custom reflection rule asks you to check or verify conditions, judge strictly from the conversation history and pending operation details — do not attempt to run commands or inspect files. Call exactly one allowed decision tool above.",
				"</reflection_gate>",
			].join("\n");
			systemPrompt = systemPrompt ? `${systemPrompt}\n\n${gateNotice}` : gateNotice;
		}
		// Reflections and text forks run beside the conversation: its own process may be waiting
		// for the tool under review, and neither may advance the conversation.
		const oneOff = Boolean(params.textOnly || params.reflectionAllowedTools?.length);
		const events = this.runChat(params, {
			executable,
			bareModel,
			thoughtLevel,
			systemPrompt,
			tools,
			turns,
			sessionKey: oneOff ? undefined : (params.transportSessionKey ?? params.stickySessionKey),
			ephemeral: oneOff,
		});
		yield* params.textOnly ? requireTextCompletion(events, "Antigravity") : events;
	}

	/** Run one step, moving to another account when the current one is out of quota. */
	private async *runChat(
		params: ChatParams,
		request: Pick<
			ChatStepInput,
			| "executable"
			| "bareModel"
			| "thoughtLevel"
			| "systemPrompt"
			| "tools"
			| "turns"
			| "sessionKey"
			| "ephemeral"
		>,
	): AsyncGenerator<ParsedStreamEvent> {
		const triedAccounts = new Set<string>();
		for (let attempt = 0; attempt <= MAX_AUTO_FAILOVER_ATTEMPTS; attempt++) {
			let accountId: string | undefined;
			let emittedVisibleOutput = false;
			let failure: unknown;

			const endStep = await this.pool.beginStep(params.signal);
			try {
				accountId = await this.currentAccountId();
				assertReplayRoute(params.replay, accountId);
				for await (const event of this.pool.runChatStep({
					...request,
					accountId,
					resetUpstreamSession: params.resetUpstreamSession || attempt > 0,
					signal: params.signal,
					onRequestStart: params.onRequestStart,
					onInputCharacters: params.onInputCharacters,
					requestDump: params.requestDump,
				})) {
					if (event.text || event.reasoning || event.toolUses?.length) {
						emittedVisibleOutput = true;
					}
					yield event;
				}
				return;
			} catch (err) {
				failure = err;
			} finally {
				endStep();
			}

			const mayRetry =
				!emittedVisibleOutput &&
				!params.signal.aborted &&
				// A replay belongs to the account its prefix was cached under.
				!params.replay &&
				isQuotaExhaustedError(failure) &&
				attempt < MAX_AUTO_FAILOVER_ATTEMPTS;
			if (
				!mayRetry ||
				!(await this.tryAutoFailover(request.executable, accountId, triedAccounts, params.signal))
			) {
				throw failure;
			}
		}
	}

	async generate(text: string, model: string): Promise<string> {
		const res = await this.generateWithMeta(text, model);
		return res.text;
	}

	async generateWithMeta(
		text: string,
		model: string,
		systemInstruction?: string,
		options?: GenerateOptions,
	): Promise<GenerateMetaResult> {
		const executable = await this.requireExecutable();
		const bareModel = resolveBareAgyModel(model);
		const triedAccounts = new Set<string>();

		for (let attempt = 0; attempt <= MAX_AUTO_FAILOVER_ATTEMPTS; attempt++) {
			let accountId: string | undefined;
			let failure: unknown;
			const endStep = await this.pool.beginStep(options?.signal);
			try {
				accountId = await this.currentAccountId();
				return await this.pool.runGenerate({
					executable,
					bareModel,
					text,
					systemInstruction,
					accountId,
					options,
				});
			} catch (err) {
				failure = err;
			} finally {
				endStep();
			}
			if (
				options?.signal?.aborted ||
				!isQuotaExhaustedError(failure) ||
				attempt >= MAX_AUTO_FAILOVER_ATTEMPTS ||
				!(await this.tryAutoFailover(executable, accountId, triedAccounts, options?.signal))
			) {
				throw failure;
			}
		}
		throw new Error("Antigravity 账号额度均已耗尽");
	}

	async generateWithHistory(
		systemInstruction: string,
		content: string,
		model: string,
		_locale?: string,
		options?: GenerateOptions,
	): Promise<string> {
		const res = await this.generateWithMeta(content, model, systemInstruction, options);
		return res.text;
	}

	async generateWithHistoryWithMeta(
		systemInstruction: string,
		content: string,
		model: string,
		_locale?: string,
		options?: GenerateOptions,
	): Promise<GenerateMetaResult> {
		return this.generateWithMeta(content, model, systemInstruction, options);
	}

	async generateImage(params: ImageGenerationRequest): Promise<ImageGenerationResponse> {
		const executable = await this.requireExecutable();
		const endStep = await this.pool.beginStep(params.signal);
		try {
			const accountId = await this.currentAccountId();
			return await this.pool.runGenerateImage({ executable, request: params, accountId });
		} finally {
			endStep();
		}
	}
}
