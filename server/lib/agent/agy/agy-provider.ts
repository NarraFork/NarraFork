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
import type { ToolLoadingTarget } from "../tool-loading";
import { resolveToolJsonSchema } from "../tool-registry";
import type { ResolvedToolDefinition } from "../types";
import { type AgyAccounts, agyAccounts, isQuotaExhaustedError } from "./agy-accounts";
import { buildAgyHistory, extractAgyHistory, injectAgySystemPrompt } from "./agy-history";
import { AGY_MCP_WIRE_PREFIX, type AgyToolInput } from "./agy-mcp-bridge";
import { cachedAgyModels } from "./agy-models";
import { refreshAgyQuota } from "./agy-quota";
import { type AgySessionPool, getAgySessionPool } from "./agy-session-pool";
import { AGY_PROVIDER_PREFIX } from "./agy-settings";
import { mapReasoningEffortToAgyThoughtLevel } from "./agy-thought-level";

const MAX_AUTO_FAILOVER_ATTEMPTS = 8;

function resolveBareAgyModel(rawModel: string): string {
	const parsed = parseModelId(rawModel);
	const candidate = parsed.provider === AGY_PROVIDER_PREFIX ? parsed.model : rawModel.trim();
	if (candidate && candidate !== "default") return candidate;
	const configured = settings.antigravity?.defaultModel?.trim();
	if (configured) return configured;
	const firstCached = cachedAgyModels(undefined, {
		disabled: settings.antigravity?.disabled,
		configuredPath: settings.antigravity?.executablePath,
	})[0]?.id;
	return firstCached ?? "gemini-4-neon";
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
		return tools.map(
			(tool): AgyToolInput => ({
				name: tool.name,
				description: tool.description,
				inputSchema: resolveToolJsonSchema(tool),
			}),
		);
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
		_model: string,
		narratorId?: string,
	): Promise<BuiltHistory> {
		return buildAgyHistory(dbMessages, narratorId);
	}

	injectSystemPrompt(history: unknown[], systemPrompt: string): void {
		injectAgySystemPrompt(history, systemPrompt);
	}

	private requireExecutable(): string {
		if (
			settings.antigravity?.disabled ||
			settings.agent.disabledProviders?.includes(AGY_PROVIDER_PREFIX)
		) {
			throw new Error("Antigravity 供应商已停用");
		}
		const executable = this.pool.resolveExecutable();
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

	private async tryAutoFailover(
		executable: string,
		failedAccountId: string | undefined,
		tried: Set<string>,
		signal?: AbortSignal,
	): Promise<string | null> {
		if (!settings.antigravity?.autoSwitchAccount) return null;
		if (signal?.aborted) return null;
		if (failedAccountId) tried.add(failedAccountId);

		const next = await this.accounts.nextFailoverAccount(tried).catch(() => null);
		if (!next) return null;

		logger.info("Antigravity quota exhausted; auto-switching account", {
			from: failedAccountId,
			to: next.id,
		});

		await this.pool.changeAccount(async () => {
			if (failedAccountId) {
				// Best-effort refresh of outgoing account's quota snapshot before switching away.
				await refreshAgyQuota(executable, failedAccountId, { force: true, signal }).catch(
					() => undefined,
				);
			}
			await this.accounts.switchTo(next.id);
		}, signal);

		void refreshAgyQuota(executable, next.id, { force: true }).catch(() => undefined);
		return next.id;
	}

	async *chat(params: ChatParams): AsyncGenerator<ParsedStreamEvent> {
		const executable = this.requireExecutable();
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
						text: params.content || ".",
						images: [],
					},
				],
			});
		}
		if (params.diagnosticFork?.suffix) {
			turns.push({
				kind: "input",
				items: [
					{
						envelopeId: `diag_${turns.length}`,
						role: "user",
						text: params.diagnosticFork.suffix,
						images: [],
					},
				],
			});
		}

		let systemPrompt = injectedSystemPrompt ?? "";
		const allTools = (params.tools ?? []) as AgyToolInput[];
		let tools = allTools;
		if (params.reflectionAllowedTools?.length) {
			const allowed = new Set(params.reflectionAllowedTools);
			const scoped = allTools.filter((tool) => allowed.has(tool.name));
			if (scoped.length > 0) {
				tools = scoped;
			}
			const wireNames = tools.map((tool) => `${AGY_MCP_WIRE_PREFIX}${tool.name}`).join(", ");
			const gateNotice = [
				"<reflection_gate>",
				`You are executing an internal NarraFork reflection review gate. Only these decision tools are declared in this session: ${wireNames}.`,
				"Workspace, shell, search, and file tools are intentionally absent here. Even when a custom reflection rule asks you to check or verify conditions, judge strictly from the conversation history and pending operation details — do not attempt to run commands or inspect files. Call exactly one allowed decision tool above.",
				"</reflection_gate>",
			].join("\n");
			systemPrompt = systemPrompt ? `${systemPrompt}\n\n${gateNotice}` : gateNotice;
		}
		const sessionKey = params.transportSessionKey || params.stickySessionKey;
		const triedAccounts = new Set<string>();

		for (let attempt = 0; attempt <= MAX_AUTO_FAILOVER_ATTEMPTS; attempt++) {
			const accountId = await this.currentAccountId();
			let emittedVisibleOutput = false;

			try {
				for await (const event of this.pool.runChatStep({
					executable,
					bareModel,
					thoughtLevel,
					systemPrompt,
					tools,
					turns,
					accountId,
					sessionKey,
					resetUpstreamSession: params.resetUpstreamSession || attempt > 0,
					ephemeral: Boolean(
						params.diagnostic || params.transportSessionKey?.startsWith("reflection:"),
					),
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
				if (
					!emittedVisibleOutput &&
					!params.signal.aborted &&
					isQuotaExhaustedError(err) &&
					attempt < MAX_AUTO_FAILOVER_ATTEMPTS
				) {
					const switched = await this.tryAutoFailover(
						executable,
						accountId,
						triedAccounts,
						params.signal,
					);
					if (switched) continue;
				}
				throw err;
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
		const executable = this.requireExecutable();
		const bareModel = resolveBareAgyModel(model);
		const triedAccounts = new Set<string>();

		for (let attempt = 0; attempt <= MAX_AUTO_FAILOVER_ATTEMPTS; attempt++) {
			const accountId = await this.currentAccountId();
			try {
				return await this.pool.runGenerate({
					executable,
					bareModel,
					text,
					systemInstruction,
					accountId,
					options,
				});
			} catch (err) {
				if (
					!options?.signal?.aborted &&
					isQuotaExhaustedError(err) &&
					attempt < MAX_AUTO_FAILOVER_ATTEMPTS
				) {
					const switched = await this.tryAutoFailover(
						executable,
						accountId,
						triedAccounts,
						options?.signal,
					);
					if (switched) continue;
				}
				throw err;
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
		const executable = this.requireExecutable();
		const accountId = await this.currentAccountId();
		return this.pool.runGenerateImage({
			executable,
			request: params,
			accountId,
		});
	}
}
