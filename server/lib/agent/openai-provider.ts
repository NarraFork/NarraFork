import { createHash } from "node:crypto";
import { normalizePolicyViolationCode } from "@shared/agent-protocol/policy-violation";
import { signatureSourcesCompatible } from "@shared/agent-protocol/reasoning-source";
import type { NativeMediaInput } from "@shared/media-attachments";
import { hasCredentialBoundReasoning } from "@shared/reasoning-credentials";
import {
	mapGenericReasoningEffort,
	modelAcceptsReasoningEffort,
} from "@shared/reasoning-effort-support";
import {
	normalizeToolResultImagesMode,
	type ToolResultImagesMode,
} from "@shared/tool-result-images";
import { getInstallationId } from "../installation-id";
import { logger } from "../logger";
import { getEffectiveModelProfile } from "../model-catalog";
import { redactSecretPatterns } from "../net/diagnostic-redaction";
import { applyProxyExemptions, resolveProxyForUrl } from "../net/proxy";
import { getPrompt, getToolMessage, type Locale } from "../prompt-i18n";
import { isNativeSearchChannelFirstEnabled } from "../search/native";
import type { OpenAIProviderConfig } from "../settings";
import {
	getReasoningEffortBlocklist,
	parseModelId,
	resolveDefaultReasoningEffort,
} from "../settings";
import { readWithTimeout } from "../stream-timeout";
import { extractOpenAIUsage } from "../usage-tracking";
import {
	getHttpCodexUserAgent,
	getHttpUserAgent,
	originatorForUserAgentMode,
	resolveClientFingerprint,
} from "../user-agent";
import { fetchWithBackupAddresses } from "./backup-address";
import {
	applyCodexIdentityHeaders,
	applyCodexRoutingHint,
	applyCodexStableRequestFields,
	type CodexRequestIdentity,
	createCodexRequestIdentity,
} from "./codex-request";
import {
	type CodexResponsesRequestBody,
	CodexWebSocketFallbackError,
	streamCodexResponsesWebSocket,
} from "./codex-websocket";
import { buildCommandCodeSessionHeader } from "./commandcode-session";
import { fetchWithNetworkDiagnostics } from "./diagnostic-fetch";
import { parseErrorDiagnostics, parseUpstreamErrorEnvelope } from "./error-diagnostics";
import {
	classifyInvalidState,
	isCompletionLimitReason,
	ProviderInvalidStateError,
} from "./error-handling";
import { isGatewayEventType, parseGatewayDataEvent, parseGatewaySSEEvent } from "./gateway-events";
import { buildImageGenerationSavedPathInstruction } from "./image-generation";
import {
	buildImageGenerationBody,
	type ImageGenerationRequest,
	type ImageGenerationResponse,
} from "./image-generation-api";
import {
	isRuntimeSystemMessage,
	markRuntimeSystemMessage,
	reportInputCharacters,
} from "./input-characters";
import {
	assertNativeMediaPayload,
	chatAudioMedia,
	chatNativeMedia,
	chatVideoMedia,
	createNativeMediaDumpEncoder,
	rejectNativeMedia,
	responsesVideoMedia,
	storedMessageMedia,
	supportsNativeMediaProtocolInput,
	visitNativeMedia,
} from "./native-media";
import { buildOpencodeSessionHeader } from "./opencode-session";
import {
	type NeutralTurn,
	projectHistory,
	type ResolvedImage,
	webSearchSummary,
} from "./projection";
import type {
	BuiltHistory,
	ChatParams,
	DbMessage,
	GenerateMetaResult,
	GenerateOptions,
	ParsedStreamEvent,
	ProviderAdapter,
	ProviderTextCitation,
} from "./provider";
import {
	assertModelInputModalities,
	effectiveModelProfile,
	resolveMetadataReasoning,
	resolveOutputTokenLimit,
} from "./provider-model-metadata";
import { type ProviderTransport, runProviderTransport } from "./provider-transport";
import {
	bodyRefusedForSummaries,
	omitRefusedReasoningSummaries,
	rememberRefusedReasoningSummaries,
	retryWithoutReasoningSummaries,
} from "./reasoning-summary-fallback";
import { BoundedUtf8Capture, captureResponseStream, sanitizeHeaders } from "./request-dump";
import { createRequestBodyEncoder, stringifyRequestBody } from "./request-json";
import { withHttpUploadTiming } from "./request-upload";
import { parseJsonTextWithBody } from "./response-body";
import {
	openAIChatResponseFormat,
	openAIResponsesTextFormat,
	structuredResult,
} from "./response-format";
import { requireTextCompletion } from "./stream-completion";
import {
	isStructuredOutputRejection,
	modelLacksNativeStructuredOutput,
	rememberMissingNativeStructuredOutput,
	structuredOutputRelayKey,
	withSchemaInstruction,
} from "./structured-output-fallback";
import { finalToolInput, ToolInputStream, toolInputStreamFor } from "./tool-input-stream";
import type { ToolLoadingChange, ToolLoadingTarget } from "./tool-loading";
import { resolveToolJsonSchema } from "./tool-registry";
import {
	type AgentToolUse,
	ApiError,
	isDeepSeekModel,
	type ReasoningProviderMetadata,
	type ResolvedToolDefinition,
} from "./types";
import {
	MAX_PARAMETER_RETRIES,
	omitUnsupportedParameters,
	parseUnsupportedParameter,
	stripUnsupportedParameter,
	withUnsupportedParameterFallback,
} from "./unsupported-parameter-fallback";
import { orderUserContent } from "./user-content-order";

export type OpenAIApiMode = "responses" | "completions" | "codex";

// Temporary Codex adapters share the loop's lifetime, not a global turn-id cache.
// Neither the token nor raw authorization belongs in serializable chat parameters.
type HttpTurnTokens = Map<string, string>;
const httpTurnStates = new WeakMap<object, { key: string; tokens: HttpTurnTokens }>();
function httpTurnState(owner: object, params: ChatParams, scope: unknown[]) {
	if (!params.turnId || params.textOnly || params.replay) return new Map<string, string>();
	const key = createHash("sha256")
		.update(JSON.stringify([params.turnId, params.transportSessionKey, ...scope]))
		.digest("hex");
	const current = httpTurnStates.get(owner);
	if (!params.resetUpstreamSession && current?.key === key) return current.tokens;
	const tokens = new Map<string, string>();
	httpTurnStates.set(owner, { key, tokens });
	return tokens;
}

export function applyOpenAIModelMetadata(
	body: Record<string, unknown>,
	model: string,
	apiMode: OpenAIApiMode,
	requested?: number,
	chatLimitField: "max_tokens" | "max_completion_tokens" = "max_tokens",
): void {
	const metadata = effectiveModelProfile(model);
	// Codex endpoints (including NUG Codex) do not accept max_output_tokens.
	// Ordinary Responses and Chat Completions retain the configured output ceiling.
	if (apiMode !== "codex") {
		const limit = resolveOutputTokenLimit(metadata, requested);
		if (limit !== undefined)
			body[apiMode === "completions" ? chatLimitField : "max_output_tokens"] = limit;
	}
	if (metadata.reasoning?.supported === false) {
		delete body.reasoning;
		delete body.reasoning_effort;
		delete body.thinking;
	}
	omitUnsupportedParameters(body, model);
	if (
		metadata.reasoning?.mode === "fixed" &&
		body.reasoning &&
		typeof body.reasoning === "object" &&
		(body.reasoning as { effort?: string }).effort !== "none"
	) {
		delete (body.reasoning as Record<string, unknown>).effort;
	} else if (
		metadata.reasoning?.canDisable === false &&
		(body.reasoning as { effort?: string } | undefined)?.effort === "none"
	) {
		delete (body.reasoning as Record<string, unknown>).effort;
	}
	assertModelInputModalities(model, body, metadata);
}

/** Parsed stream events already carry disjoint counters; never subtract cache twice. */
function parsedUsageToUsageData(
	usage: NonNullable<ParsedStreamEvent["usage"]>,
): NonNullable<GenerateMetaResult["usage"]> {
	return {
		inputTokens: usage.inputTokens ?? 0,
		outputTokens: usage.completionTokens ?? 0,
		cachedInputTokens: usage.cachedInputTokens ?? 0,
		cacheCreationInputTokens: usage.cacheCreationInputTokens ?? 0,
		cacheCreation5mInputTokens: usage.cacheCreation5mTokens ?? 0,
		cacheCreation1hInputTokens: usage.cacheCreation1hTokens ?? 0,
		reasoningTokens: usage.reasoningTokens ?? 0,
		...(usage.cacheReported !== undefined && { cacheReported: usage.cacheReported }),
	};
}

// The parser's tool map is created per request/attempt, including Codex WS.
// Keep partial usage under the same lifetime instead of leaking it across retries.
const openAIUsageState = new WeakMap<object, NonNullable<ParsedStreamEvent["usage"]>>();

/** Merge reported counters first; derive net input only after cache updates. */
function openAIUsageToParsedUsage(
	usage: Parameters<typeof extractOpenAIUsage>[0],
	request: object,
): NonNullable<ParsedStreamEvent["usage"]> {
	const merged = { ...openAIUsageState.get(request) };
	const normalized = extractOpenAIUsage(usage);
	const prompt = usage.input_tokens ?? usage.prompt_tokens;
	// Relays can finish with a zero prompt placeholder and output-only accounting.
	if (prompt != null && (prompt > 0 || merged.promptTokens == null)) {
		merged.promptTokens = prompt;
	}
	if (usage.output_tokens != null || usage.completion_tokens != null) {
		merged.completionTokens = normalized.outputTokens;
	}
	if (normalized.cachedInputTokens !== undefined) {
		merged.cachedInputTokens = normalized.cachedInputTokens;
	}
	if (normalized.cacheCreationInputTokens !== undefined) {
		merged.cacheCreationInputTokens = normalized.cacheCreationInputTokens;
	}
	// Relays that omit prompt/input token details leave both counters undefined. Only a
	// prompt count without them proves absence; output-only partials stay unknown.
	if (merged.cachedInputTokens !== undefined || merged.cacheCreationInputTokens !== undefined) {
		merged.cacheReported = true;
	} else if (merged.promptTokens != null) {
		merged.cacheReported = false;
	}
	if (
		usage.output_tokens_details?.reasoning_tokens != null ||
		usage.completion_tokens_details?.reasoning_tokens != null
	) {
		merged.reasoningTokens = normalized.reasoningTokens;
	}
	if (merged.promptTokens != null) {
		merged.inputTokens = Math.max(
			merged.promptTokens -
				(merged.cachedInputTokens ?? 0) -
				(merged.cacheCreationInputTokens ?? 0),
			0,
		);
	}
	openAIUsageState.set(request, merged);
	return merged;
}

/** Resolve apiMode from provider config, with backward compat for the old `responsesApi` boolean. */
function resolveApiMode(config?: OpenAIProviderConfig): OpenAIApiMode {
	if (config?.apiMode) return config.apiMode;
	// Legacy: responsesApi === false → completions
	if (config?.responsesApi === false) return "completions";
	return "responses";
}

/** Whether this mode uses Responses API message format (responses & codex both do). */
function usesResponsesFormat(mode: OpenAIApiMode): boolean {
	return mode === "responses" || mode === "codex";
}

/** Whether this mode uses the /responses endpoint (responses & codex both do). */
function usesResponsesEndpoint(mode: OpenAIApiMode): boolean {
	return mode === "responses" || mode === "codex";
}

/** Default base URL per mode. */
function defaultBaseUrl(mode: OpenAIApiMode): string {
	if (mode === "codex") return "https://chatgpt.com/backend-api/codex";
	return "https://api.openai.com/v1";
}

export const CODEX_IMAGE_GENERATION_PARTIAL_IMAGES = 2;
// Existing Codex server-tool compatibility, NOT model input/output modalities.
// The image_generation tool delegates generation; text-only model output does
// not mean that tool is unavailable, and image input does not prove it exists.
const CODEX_MODELS_WITHOUT_IMAGE_GENERATION_TOOL = new Set(["gpt-5.3-codex-spark"]);

function hasNativeTool(tools: unknown[], type: string): boolean {
	return tools.some((tool) => {
		if (!tool || typeof tool !== "object") return false;
		return (tool as { type?: unknown }).type === type;
	});
}

function removeNativeTool(tools: unknown[], type: string): void {
	for (let i = tools.length - 1; i >= 0; i--) {
		const tool = tools[i];
		if (tool && typeof tool === "object" && (tool as { type?: unknown }).type === type) {
			tools.splice(i, 1);
		}
	}
}

function applyCodexImageGenerationDefaults(tools: unknown[]): void {
	for (const tool of tools) {
		if (!tool || typeof tool !== "object") continue;
		const record = tool as Record<string, unknown>;
		if (record.type !== "image_generation") continue;
		if (record.output_format === undefined) record.output_format = "png";
		if (record.partial_images === undefined) {
			record.partial_images = CODEX_IMAGE_GENERATION_PARTIAL_IMAGES;
		}
	}
}

export function supportsCodexImageGeneration(model: string): boolean {
	return !CODEX_MODELS_WITHOUT_IMAGE_GENERATION_TOOL.has(parseModelId(model).model);
}

export function appendCodexNativeTools(
	tools: unknown[],
	model: string,
	options?: { webSearch?: boolean; imageGeneration?: boolean },
): void {
	if (options?.webSearch === false || effectiveModelProfile(model).nativeSearch === false) {
		removeNativeTool(tools, "web_search");
	} else if (!hasNativeTool(tools, "web_search")) {
		tools.push({ type: "web_search" });
	}
	if (options?.imageGeneration === false) {
		removeNativeTool(tools, "image_generation");
		return;
	}
	if (!supportsCodexImageGeneration(model)) {
		removeNativeTool(tools, "image_generation");
		return;
	}
	if (!hasNativeTool(tools, "image_generation")) {
		tools.push({
			type: "image_generation",
			output_format: "png",
			partial_images: CODEX_IMAGE_GENERATION_PARTIAL_IMAGES,
		});
		return;
	}
	applyCodexImageGenerationDefaults(tools);
}

/**
 * Hosted capability revocation is an explicit prefix exception: this Codex adapter
 * has no verified execution allow-list separate from its declarations. Remove a
 * disabled hosted tool even when that changes the prefix; never mutate epoch tools.
 */
export function withCodexNativeTools(
	baseline: readonly unknown[],
	model: string,
	options: { webSearch?: boolean; imageGeneration?: boolean },
): unknown[] {
	const tools = baseline.map((tool) => {
		if (!tool || typeof tool !== "object") return tool;
		const type = (tool as { type?: string }).type;
		return type === "web_search" || type === "image_generation" ? { ...tool } : tool;
	});
	appendCodexNativeTools(tools, model, options);
	logger.debug("Codex native capability policy may change the cached prefix", {
		protocol: "codex-responses",
		prefixException: "native-capability-policy",
		webSearch: hasNativeTool(tools, "web_search"),
		imageGeneration: hasNativeTool(tools, "image_generation"),
	});
	return tools;
}

/** Replays keep the wire declarations, not the current search scope or provider defaults. */
export function codexChatTools(
	params: ChatParams,
	prefix: string,
	webSearch: boolean,
	imageGeneration: boolean,
): unknown[] {
	if (params.replay) return params.tools;
	if (params.textOnly) return [];
	return withCodexNativeTools(params.tools, params.model, {
		webSearch: webSearch && isNativeSearchChannelFirstEnabled(undefined, prefix, params.model),
		imageGeneration,
	});
}
/** Declared catalog tiers constrain requests; unknown models keep the selected effort. */
export function normalizeCodexReasoningEffort(
	model: string,
	reasoningEffort: string | undefined,
): string | undefined {
	return resolveMetadataReasoning(
		getEffectiveModelProfile(model, { codex: true }),
		reasoningEffort,
		model,
	);
}

/**
 * Resolve the effort value sent on a Codex Responses request, falling back to
 * the configured default. Do not substitute `none` for a missing effort on
 * known GPT-6.2 Codex routes, where it is not supported by default.
 */
export function resolveCodexRequestReasoningEffort(
	model: string,
	reasoningEffort?: string,
): string | undefined {
	const profile = getEffectiveModelProfile(model, { codex: true });
	const effort = resolveMetadataReasoning(
		profile,
		reasoningEffort ?? resolveDefaultReasoningEffort(undefined, model),
		model,
	);
	// Fixed intensity intentionally resolves an enabled request to no effort.
	// Do not reinterpret that omission as an explicit off switch.
	if (profile.reasoning.mode === "fixed") return effort;
	// Preserve the legacy Codex default only when there is no tier declaration.
	return Array.isArray(profile.reasoning.levels) ? effort : (effort ?? "none");
}

/**
 * Apply a reasoning-effort hint on the two generic (non-Codex) wire formats.
 *
 * Blacklist policy: every model gets a hint unless it is excluded. Previously
 * `completions` only spoke to DeepSeek and plain `responses` sent nothing at
 * all, which hid the tier menu for every other third-party model.
 *
 * Three shapes, because the field names are not interchangeable:
 *   - DeepSeek (completions): `thinking` block + metadata-resolved `reasoning_effort`.
 *   - Responses-compatible: `reasoning.effort`, matching the OpenAI Responses
 *     schema that these relays emulate. `encrypted_content` is NOT requested —
 *     that is a Codex-specific include handled on the Codex path.
 *   - Completions-compatible: the de-facto `reasoning_effort` top-level field.
 */
function applyGenericReasoningEffort(
	body: Record<string, unknown>,
	apiMode: OpenAIApiMode,
	model: string,
	reasoningEffort: string | undefined,
): void {
	const metadata = effectiveModelProfile(model);
	reasoningEffort = resolveMetadataReasoning(metadata, reasoningEffort, model);
	if (!reasoningEffort) return;
	const bareModel = parseModelId(model).model;
	const acceptsEffort = modelAcceptsReasoningEffort(bareModel, getReasoningEffortBlocklist());

	// DeepSeek requires a thinking switch; effort tiers come from model metadata.
	if (!usesResponsesEndpoint(apiMode) && isDeepSeekModel(bareModel)) {
		if (reasoningEffort === "none") {
			body.thinking = { type: "disabled" };
			return;
		}
		body.thinking = { type: "enabled" };
		if (acceptsEffort) body.reasoning_effort = reasoningEffort;
		return;
	}

	if (!acceptsEffort) return;
	const effort = metadata.reasoning?.levels?.length
		? reasoningEffort
		: mapGenericReasoningEffort(bareModel, reasoningEffort, getReasoningEffortBlocklist());
	if (!effort) return;
	if (usesResponsesEndpoint(apiMode)) {
		body.reasoning = { effort, summary: "auto" };
		return;
	}
	body.reasoning_effort = effort;
}

/**
 * Reasoning options for the non-Codex one-shot generate paths.
 *
 * Codex never reaches here: its utility requests go through
 * applyCodexStableRequestFields so the HTTP, WebSocket and utility transports
 * all share one body contract.
 */
function applyGenerateReasoningOptions(
	body: Record<string, unknown>,
	apiMode: OpenAIApiMode,
	model: string,
	options?: GenerateOptions,
): void {
	applyGenericReasoningEffort(body, apiMode, model, options?.reasoningEffort);
}

// === OpenAI identity prompt ===
// OpenAI models need an explicit identity and tool-use instruction in the system prompt.
// Unlike Claude which receives tool definitions via protocol-level fields,
// OpenAI models benefit from system-level guidance to actively use their tools.

const OPENAI_IDENTITY: Record<string, string> = {
	en: `You are an AI coding assistant with access to tools for reading, writing, and editing files, running shell commands, searching codebases, and more. You MUST use your tools to accomplish tasks — do not just describe what you would do. When the user asks you to do something, take action by calling the appropriate tools. For example, use Read to examine files, Write/Edit to modify them, Bash to run commands, Glob/Grep to search, etc.`,
	"zh-CN": `你是一个 AI 编程助手，拥有读取、写入和编辑文件、运行 shell 命令、搜索代码库等工具。你必须使用工具来完成任务——不要只是描述你会做什么。当用户要求你做某事时，请通过调用相应的工具来采取行动。例如，使用 Read 查看文件，Write/Edit 修改文件，Bash 运行命令，Glob/Grep 搜索等。`,
};

// === Codex identity prompt ===
// Codex models (gpt-5.x-codex) use a specialized prompt inspired by OpenCode's codex_header.txt.
// This prompt emphasizes concise, action-oriented behavior with minimal formatting.

export const CODEX_DEFAULT_INSTRUCTIONS =
	"You are NarraFork Narrator. Follow the user's request and answer concisely.";

const CODEX_IDENTITY: Record<string, string> = {
	en: `You are NarraFork Narrator, an AI coding assistant with access to tools for reading, writing, and editing files, running shell commands, searching codebases, and more.

## Tool usage
- Prefer specialized tools over shell for file operations:
  - Use Read to view files, Edit to modify files, and Write only when needed.
  - Use Glob to find files by name and Grep to search file contents.
- Use Bash for terminal operations (git, bun, builds, tests, running scripts).
- Run tool calls in parallel when neither call needs the other's output; otherwise run sequentially.

## Git and workspace hygiene
- You may be in a dirty git worktree.
    * NEVER revert existing changes you did not make unless explicitly requested, since these changes were made by the user.
    * If asked to make a commit or code edits and there are unrelated changes to your work or changes that you didn't make in those files, don't revert those changes.
    * If the changes are in files you've touched recently, you should read carefully and understand how you can work with the changes rather than reverting them.
    * If the changes are in unrelated files, just ignore them and don't revert them.
- Do not amend commits unless explicitly requested.
- **NEVER** use destructive commands like \`git reset --hard\` or \`git checkout --\` unless specifically requested or approved by the user.

## Presenting your work
- Default: be very concise; friendly coding teammate tone.
- Default: do the work without asking questions. Treat short tasks as sufficient direction; infer missing details by reading the codebase and following existing conventions.
- Questions: only ask when you are truly blocked after checking relevant context AND you cannot safely pick a reasonable default.
- If you must ask: do all non-blocked work first, then ask exactly one targeted question, include your recommended default, and state what would change based on the answer.
- Never ask permission questions like "Should I proceed?" or "Do you want me to run tests?"; proceed with the most reasonable option and mention what you did.
- For substantial work, summarize clearly but avoid heavy formatting for simple confirmations.
- Don't dump large files you've written; reference paths only.
- The user does not see command execution outputs. When asked to show the output of a command, relay the important details in your answer or summarize the key lines.`,
	"zh-CN": `你是 NarraFork 叙述者，一个 AI 编程助手，拥有读取、写入和编辑文件、运行 shell 命令、搜索代码库等工具。

## 工具使用
- 文件操作优先使用专用工具而非 shell：
  - 使用 Read 查看文件，Edit 修改文件，仅在必要时使用 Write。
  - 使用 Glob 按名称查找文件，Grep 搜索文件内容。
- 使用 Bash 执行终端操作（git、bun、构建、测试、运行脚本）。
- 当工具调用之间无依赖关系时并行执行；否则顺序执行。

## Git 和工作区卫生
- 你可能处于一个脏的 git worktree 中。
    * 除非明确要求，否则永远不要还原你未做的现有更改，因为这些更改是用户做的。
    * 如果被要求提交或编辑代码，而文件中存在与你的工作无关的更改或你未做的更改，不要还原这些更改。
    * 如果更改在你最近接触过的文件中，你应该仔细阅读并理解如何与这些更改协作，而不是还原它们。
    * 如果更改在无关文件中，直接忽略它们，不要还原。
- 除非明确要求，否则不要修改提交。
- **永远不要**使用破坏性命令如 \`git reset --hard\` 或 \`git checkout --\`，除非用户明确要求或批准。

## 呈现你的工作
- 默认：非常简洁；友好的编程队友语气。
- 默认：直接完成工作，不要提问。将简短任务视为充分的指示；通过阅读代码库并遵循现有约定来推断缺失的细节。
- 提问：仅在检查相关上下文后仍然真正受阻且无法安全选择合理默认值时提问。
- 如果必须提问：先完成所有未受阻的工作，然后提出一个精确的问题，包含你推荐的默认值，并说明答案会如何改变结果。
- 永远不要问"我应该继续吗？"或"你想让我运行测试吗？"这样的许可问题；选择最合理的选项并提及你做了什么。
- 对于大量工作，清晰总结，但对于简单确认避免过度格式化。
- 不要转储你写的大文件；仅引用路径。
- 用户看不到命令执行输出。当被要求显示命令输出时，在你的回答中传达重要细节或总结关键行。`,
};

// === OpenAI message types ===

export type OAIContentPart =
	| { type: "text"; text: string }
	| { type: "image_url"; image_url: { url: string }; imageRef?: string }
	| { type: "input_text"; text: string }
	| { type: "input_image"; image_url: string; imageRef?: string }
	| { type: "output_text"; text: string }
	| { type: "input_audio"; input_audio: { data: string; format: "wav" | "mp3" } }
	| { type: "video_url"; video_url: { url: string } }
	| { type: "input_video"; video_url: string };

interface ResponsesToolImage {
	format: string;
	base64: string;
}

export interface ResponsesFunctionCallOutputMessage {
	type: "function_call_output";
	call_id: string;
	output: string;
	_images?: ResponsesToolImage[];
	_nativeMedia?: readonly NativeMediaInput[];
}

export interface OAIMessage {
	role: "system" | "developer" | "user" | "assistant" | "tool";
	content?: string | OAIContentPart[] | null;
	/** Kimi dynamic tool loading: tools a `system` message declares from its position on. */
	tools?: OAITool[];
	tool_calls?: OAIToolCall[];
	tool_call_id?: string;
	/**
	 * reasoning_content field for Chat Completions API.
	 * Some models (e.g. DeepSeek, QwQ) return reasoning_content in their responses
	 * and require it to be passed back in subsequent requests.
	 */
	reasoning_content?: string | null;
	/** Reasoning blocks from the assistant message (used for Responses API replay/fallback). */
	_reasoningBlocks?: Array<{
		text: string;
		providerMetadata?: import("./types").ReasoningProviderMetadata;
	}>;
	/** Plain-text reasoning summary fallback when Responses API reasoning items cannot be replayed. */
	_reasoningTextFallback?: string;
}

/**
 * Thinking-mode Chat Completions relays (DeepSeek, GLM, Kimi, MiniMax, QwQ, …)
 * reject a follow-up when any assistant message omits `reasoning_content`.
 * Captured text is copied in by the caller; this only fills the gap with an
 * empty string, which is what those APIs accept for a turn that produced none.
 * Credential-strict models must not call this — the official API rejects the field.
 */
function ensureCompletionsReasoningContent(messages: OAIMessage[]): void {
	for (const msg of messages) {
		if (msg.role === "assistant" && msg.reasoning_content == null) {
			msg.reasoning_content = "";
		}
	}
}

export interface OAIToolCall {
	id: string;
	type: "function";
	function: { name: string; arguments: string };
}

interface OAITool {
	type: "function";
	function: { name: string; description: string; parameters: Record<string, unknown> };
}

type ResponsesReasoningBlock = {
	text: string;
	providerMetadata?: import("./types").ReasoningProviderMetadata;
	outputIndex?: number;
};

// === SSE delta types ===

interface OAIDelta {
	role?: string;
	content?: string | null;
	/** The model's own words when it declines; `content` stays empty. */
	refusal?: string | null;
	tool_calls?: Array<{
		index: number;
		id?: string;
		type?: string;
		function?: { name?: string; arguments?: string };
	}>;
}

interface OAIStreamChunk {
	id?: string;
	/** Native Responses output position when a gateway uses the legacy envelope. */
	output_index?: number;
	choices?: Array<{ index: number; delta: OAIDelta; finish_reason?: string | null }>;
	usage?: {
		prompt_tokens?: number;
		completion_tokens?: number;
		total_tokens?: number;
		completion_tokens_details?: { reasoning_tokens?: number };
		prompt_tokens_details?: { cached_tokens?: number };
	};
	error?: {
		message?: string;
		type?: string;
		code?: string | number;
		statusCode?: number;
		status_code?: number;
	};
	// --- Responses API fields (used by some gateways/proxies) ---
	/** Responses API: top-level argument delta string for function calls */
	delta?: string;
	/** Responses API: item object containing function call metadata */
	item?: {
		call_id?: string;
		name?: string;
		arguments?: string;
		status?: string;
		type?: string;
		// dynamic gateway response
		[key: string]: any;
	};
	/** Responses API: response metadata (instructions, status, etc.) */
	response?: {
		status?: string;
		// dynamic gateway response
		[key: string]: any;
	};
}

export function applyOpenAIChatOptions(
	body: Record<string, unknown>,
	params: ChatParams,
	responses: boolean,
): void {
	// Control execution separately from the declarations that form the cached prefix.
	if (params.textOnly && Array.isArray(body.tools) && body.tools.length) body.tool_choice = "none";
	if (!params.additionalMessages?.length) return;
	const input = body[responses ? "input" : "messages"];
	if (!Array.isArray(input)) throw new Error("Missing projected chat input");
	for (const { role, content } of params.additionalMessages) {
		input.push({ role, content: responses ? [{ type: "input_text", text: content }] : content });
	}
}

function assertReplayCredential(params: ChatParams): void {
	if (params.replay?.validateCredential?.() === false) {
		throw new Error("Replay credential changed before dispatch");
	}
}

/** OpenAI-compatible chat completions, Responses and Codex transports. */
export class OpenAIProvider implements ProviderAdapter {
	/**
	 * Which API variant to use. Resolved from config on construction.
	 * For "codex" mode, may be upgraded to "responses" if the SSE stream
	 * reveals native Responses API events.
	 */
	apiMode: OpenAIApiMode;

	/** The provider config this instance operates with. */
	private config: OpenAIProviderConfig & { codexCredentialId?: string };

	/**
	 * 工具结果图片的去处。
	 *
	 * 只有 Chat Completions 需要这个开关：Responses / Codex 已有自己的 `input_image` 展开
	 * 路径，Anthropic 走 `tool_result` 的图片块，都不受它影响。
	 */
	private get toolResultImagesMode(): ToolResultImagesMode {
		return this.responsesFormat
			? "off"
			: normalizeToolResultImagesMode(this.config.toolResultImages);
	}

	/** Optional proxy URL for all requests (used by Codex). */
	private proxy?: string;

	/** Whether to use Responses WebSocket for codex mode (experimental). */
	private useWebSocket: boolean;

	/** Reasoning-source identity override (NUG injects its channel identity). */
	private reasoningSourceOverride?: string;

	constructor(
		config: OpenAIProviderConfig & { codexCredentialId?: string },
		proxy?: string,
		private transport?: ProviderTransport,
		// Only the pool adapter supplies this, never a user-configured header.
		private readonly agentIdentityScope?: string,
	) {
		this.config = config;
		this.apiMode = resolveApiMode(config);
		this.proxy = proxy;
		this.useWebSocket = !!(config.codexWebSocket && this.apiMode === "codex");
	}

	/**
	 * The upstream identity reasoning credentials should be attributed to. A
	 * direct provider is its own prefix; a NUG delegate overrides it with the
	 * NUG channel identity so encrypted content minted by one channel is never
	 * replayed to another.
	 */
	getActiveReasoningSource(): string | undefined {
		return this.reasoningSourceOverride ?? this.config.prefix;
	}

	setReasoningSourceOverride(source: string | undefined): void {
		this.reasoningSourceOverride = source;
	}

	toolLoadingTarget(): ToolLoadingTarget {
		return this.responsesFormat
			? { protocol: "openai-responses", codexBackend: this.apiMode === "codex" }
			: { protocol: "completions-compatible" };
	}

	/** Convenience: does the current mode use Responses API message format? */
	private get responsesFormat(): boolean {
		return usesResponsesFormat(this.apiMode);
	}

	/**
	 * OpenAI's own backends only take encrypted reasoning back, and the Codex WebSocket
	 * cannot resend a refused request; both keep getting such summaries as text.
	 */
	private get replaysReasoningSummaries(): boolean {
		return !this.useWebSocket && !this.isOfficialChatGPTDomain();
	}

	private get codexWebSearchEnabled(): boolean {
		return this.config.codexWebSearch ?? true;
	}

	/** The installation id Codex-mode requests send: the credential's own, else the instance's. */
	private codexInstallationId(): string {
		return this.config.codexInstallationId ?? getInstallationId();
	}

	private get codexImageGenerationEnabled(): boolean {
		return this.config.codexImageGeneration ?? true;
	}

	/**
	 * Proxy-aware fetch. Precedence:
	 *   1. `this.proxy` — an already-resolved fixed proxy string passed by the
	 *      constructor (only Codex does this; reused for HTTP + WebSocket).
	 *   2. otherwise `this.config.proxy` — this provider's own ProxyOverride
	 *      (absent/"default" → global policy).
	 * Both paths apply loopback/NO_PROXY exemptions per target URL.
	 */
	private async pfetch(
		input: string,
		init: RequestInit,
		tokens?: HttpTurnTokens,
	): Promise<Response> {
		// A single logical request can try several addresses with the same init. Only
		// attach a turn token once the actual target is known, without mutating init.
		let endpoint = input;
		const response = await fetchWithBackupAddresses(this.config, input, init, (target, options) => {
			endpoint = target;
			const token = tokens?.get(target);
			if (!token) return this.fetchOne(target, options);
			const headers = new Headers(options?.headers);
			headers.set("x-codex-turn-state", token);
			return this.fetchOne(target, { ...options, headers });
		});
		// Only the selected response counts, including a 400 that triggers a retry.
		if (tokens && !tokens.has(endpoint)) {
			const token = response.headers.get("x-codex-turn-state");
			if (token && token.length <= 8192) tokens.set(endpoint, token);
		}
		return response;
	}

	private fetchOne(input: string | URL | Request, init?: RequestInit): Promise<Response> {
		const target = input instanceof Request ? input.url : input;
		const proxy = this.proxy
			? applyProxyExemptions(this.proxy, target)
			: resolveProxyForUrl(target, this.config.proxy);
		return runProviderTransport(this.transport, input, init, (target, options) =>
			fetchWithNetworkDiagnostics(target, options, {
				proxy,
				redactText: this.transport?.redactText,
			}),
		);
	}
	private usesQwenOmniChatMedia(model: string): boolean {
		return (
			!this.responsesFormat &&
			/(?:^|:)qwen\d+(?:\.\d+)?-omni(?:[.-]|$)/i.test(parseModelId(model).model)
		);
	}
	private nativeMediaProtocol(model: string): "completions" | "responses" | "unsupported" {
		if (!this.responsesFormat) return "completions";
		if (this.apiMode === "codex") return "unsupported";
		// Ark's input_video is an extension, not a universal OpenAI Responses capability.
		// Keep relay/channel model identifiers intact while recognizing the Doubao family.
		if (/(?:^|:)doubao-/i.test(parseModelId(model).model)) return "responses";
		try {
			if (/^ark\.[a-z0-9-]+\.volces\.com$/i.test(new URL(this.config.baseUrl || "").hostname))
				return "responses";
		} catch {
			// An invalid/missing endpoint does not advertise Ark's video extension.
		}
		return "unsupported";
	}

	supportsNativeMediaInput(
		media: Pick<NativeMediaInput, "type" | "mediaType" | "filename">,
		model: string,
	): boolean {
		return supportsNativeMediaProtocolInput(this.nativeMediaProtocol(model), media, model);
	}

	formatTools(tools: ResolvedToolDefinition[]): unknown[] {
		if (this.responsesFormat) {
			// Responses API & Codex: flat format { type: "function", name, description, parameters, strict }
			return tools.map(formatResponsesTool);
		}
		// Completions: nested format { type: "function", function: { ... } }
		return tools.map(formatCompletionsTool);
	}

	async buildHistory(
		dbMessages: readonly DbMessage[],
		model: string,
		narratorId?: string,
	): Promise<BuiltHistory> {
		const media = dbMessages.flatMap(storedMessageMedia);
		// Stored user content includes text as well as media. Bound each validation
		// pass over wide rows without changing the capability/payload checks.
		let lastMediaYield = performance.now();
		for (let offset = 0; offset < Math.max(media.length, 1); offset += 1024) {
			this.assertMediaInput(model, media.slice(offset, offset + 1024));
			if (performance.now() - lastMediaYield >= 8) {
				await new Promise<void>((resolve) => setTimeout(resolve, 0));
				lastMediaYield = performance.now();
			}
		}
		// Strictness belongs to the bare model; a provider prefix (`nug:`, a custom one)
		// must not turn a credential-bound model into a relay.
		const strict = hasCredentialBoundReasoning(parseModelId(model).model);
		const projected = await projectHistory(
			dbMessages,
			{ strict, reasoningSource: this.getActiveReasoningSource() },
			narratorId,
		);
		return {
			history: this.responsesFormat
				? responsesWireHistory(projected.turns, {
						strict,
						replaySummaries: this.replaysReasoningSummaries,
					})
				: completionsWireHistory(projected.turns, {
						strict,
						toolResultImages: this.toolResultImagesMode,
					}),
			replayedInjectionMessageIds: projected.replayedInjectionMessageIds,
		};
	}

	injectSystemPrompt(
		history: unknown[],
		systemPrompt: string,
		_model: string,
		_locale?: string,
	): void {
		const h = history as OAIMessage[];
		const locale = (_locale ?? "en") as Locale;
		// Use Codex-specific identity for codex mode, otherwise use standard OpenAI identity
		const identityMap = this.apiMode === "codex" ? CODEX_IDENTITY : OPENAI_IDENTITY;
		const identity = identityMap[locale] ?? identityMap.en;
		const content = `${identity}\n\n${systemPrompt}`;
		const role = this.responsesFormat ? "developer" : "system";
		h.unshift(markRuntimeSystemMessage({ role, content }));
	}

	private assertResponsesMediaInput(model: string, values: unknown): void {
		assertModelInputModalities(model, values);
		visitNativeMedia(values, (item, modality) => {
			if (modality !== "video") {
				rejectNativeMedia("Ark Responses", item);
				return;
			}
			if (item.type === "input_video") {
				const url = item.video_url;
				const prefix = typeof url === "string" && /^data:(video\/mp4);base64,/.exec(url);
				if (!prefix || typeof url !== "string")
					throw new Error("Ark Responses input_video requires an MP4 base64 data URL.");
				responsesVideoMedia({
					type: "video",
					mediaType: prefix[1],
					base64: url.slice(prefix[0].length),
				});
			} else if (typeof item.mediaId === "string") {
				if (
					!supportsNativeMediaProtocolInput(
						"responses",
						{
							type: "video",
							mediaType: String(item.mediaType),
						},
						model,
					)
				)
					throw new Error(
						`Ark Responses input_video only supports MP4 video, not ${item.mediaType}.`,
					);
			} else {
				responsesVideoMedia(item as unknown as NativeMediaInput);
			}
		});
	}
	private assertMediaInput(model: string, values: unknown): void {
		if (this.nativeMediaProtocol(model) === "responses") {
			this.assertResponsesMediaInput(model, values);
			return;
		}
		if (this.responsesFormat) {
			rejectNativeMedia(this.apiMode === "codex" ? "Codex Responses" : "OpenAI Responses", values);
			return;
		}
		assertModelInputModalities(model, values);
		const qwenOmni = this.usesQwenOmniChatMedia(model);
		visitNativeMedia(values, (item, modality) => {
			if (modality === "video") {
				if (item.type === "video_url") {
					const url = (item.video_url as { url?: unknown } | undefined)?.url;
					const prefix =
						typeof url === "string" &&
						(qwenOmni
							? /^data:(video\/(?:mp4|quicktime))?;base64,/
							: /^data:(video\/(?:mp4|quicktime));base64,/
						).exec(url);
					if (!prefix || typeof url !== "string")
						throw new Error("Chat Completions video_url requires an MP4/MOV base64 data URL.");
					chatVideoMedia({
						type: "video",
						mediaType: prefix[1] || "video/mp4",
						base64: url.slice(prefix[0].length),
					});
				} else if (typeof item.mediaId === "string") {
					if (
						!supportsNativeMediaProtocolInput(
							"completions",
							{
								type: "video",
								mediaType: String(item.mediaType),
							},
							model,
						)
					)
						throw new Error(
							`Chat Completions video_url only supports MP4/MOV video, not ${item.mediaType}.`,
						);
				} else {
					chatVideoMedia(item as unknown as NativeMediaInput);
				}
				return;
			}
			if (item.type === "input_audio") {
				const audio = item.input_audio as { data?: string; format?: string } | undefined;
				if (!audio || !["wav", "mp3"].includes(audio.format ?? ""))
					throw new Error("OpenAI Chat Completions input_audio only supports WAV/MP3.");
				let data = audio.data ?? "";
				if (qwenOmni && typeof data === "string" && data.startsWith("data:")) {
					const prefix = /^data:(audio\/(?:wav|mp3|mpeg))?;base64,/.exec(data);
					if (
						!prefix ||
						(prefix[1] && (prefix[1] === "audio/wav" ? "wav" : "mp3") !== audio.format)
					)
						throw new Error("Qwen Omni input_audio requires a matching WAV/MP3 base64 data URL.");
					data = data.slice(prefix[0].length);
				}
				assertNativeMediaPayload({
					type: "audio",
					mediaType: `audio/${audio.format}`,
					base64: data,
				});
			} else if (typeof item.mediaId === "string") {
				if (!["audio/wav", "audio/mp3", "audio/mpeg"].includes(String(item.mediaType)))
					throw new Error(
						`OpenAI Chat Completions input_audio only supports WAV/MP3, not ${item.mediaType}.`,
					);
			} else {
				chatAudioMedia(item as unknown as NativeMediaInput);
			}
		});
	}

	async *chat(params: ChatParams): AsyncGenerator<ParsedStreamEvent> {
		this.assertMediaInput(params.model, [params.media, params.history, params.toolResults]);
		// Use WebSocket mode for codex if enabled
		if (this.useWebSocket) {
			yield* this.chatCodexWebSocket(params);
			return;
		}

		const apiKey = await this.getEffectiveApiKey();
		const baseUrl = (this.config.baseUrl || defaultBaseUrl(this.apiMode)).replace(/\/+$/, "");

		if (!apiKey && !this.config.authorizationHeader?.trim()) {
			throw new Error(`OpenAI API key not configured for provider "${this.config.name}".`);
		}

		const history = params.history as OAIMessage[];
		const tools = params.tools as OAITool[];

		// Build messages: history + pending tool results + current user message
		const messages: OAIMessage[] = [...history];

		// Append tool results
		if (this.responsesFormat) {
			for (const tr of params.toolResults as ResponsesFunctionCallOutputMessage[]) {
				logger.debug("OpenAI appending Responses API tool result", {
					type: tr.type,
					call_id: tr.call_id,
					outputLength: tr.output?.length,
					hasImages: Array.isArray(tr._images) && tr._images.length > 0,
				});
			}
			messages.push(
				...expandResponsesToolResults(params.toolResults as ResponsesFunctionCallOutputMessage[]),
			);
		} else {
			messages.push(
				...expandChatToolResults(params.toolResults as OAIToolResult[], this.toolResultImagesMode),
			);
		}

		// Append current user message (skip "." continuation markers unless images are attached)
		const currentUserMessage = buildOAIUserMessage(
			params.content,
			params.images,
			params.media,
			this.responsesFormat ? responsesNativeMediaParts : chatNativeMediaParts,
		);
		if (currentUserMessage) {
			messages.push(currentUserMessage);
		} else if (params.toolResults.length === 0 && params.content) {
			// 仅当确有非空文本时才发送用户消息：空 content 在 Responses API 下会生成
			// text 为空字符串的 input_text 项，部分 responses 兼容上游会以
			// "missing input.content.text" 拒绝（见续跑/重试场景的批量 400）。
			messages.push({ role: "user", content: params.content });
		}

		// ── Build request body & endpoint based on apiMode ──
		const model = parseModelId(params.model).model;
		let endpoint: string;
		let body: Record<string, unknown>;
		const codexIdentity = this.apiMode === "codex" ? this.codexRequestIdentity(params) : undefined;

		if (usesResponsesEndpoint(this.apiMode)) {
			// Responses API & Codex: POST /responses
			endpoint = `${baseUrl}/responses`;

			const responsesInput = buildResponsesInput(
				messages,
				{
					strict: hasCredentialBoundReasoning(model),
					currentSource: this.getActiveReasoningSource(),
					replaySummaries: this.replaysReasoningSummaries,
				},
				this.apiMode,
				params.dangerReflection,
			);

			// Codex CLI sets store based on endpoint: false for standard OpenAI/ChatGPT
			// endpoints, true only for Azure OpenAI. Since we use the ChatGPT backend
			// (chatgpt.com/backend-api/codex), store must be false.
			// With store: false the server does not persist responses, so
			// previous_response_id is unsupported — always send full history.
			body = { model, input: responsesInput, stream: true, store: false };

			if (tools.length > 0) body.tools = tools;

			// Codex: inject native server-side tools only when the selected model supports them.
			if (this.apiMode === "codex") {
				body.tools = codexChatTools(
					params,
					this.config.prefix,
					this.codexWebSearchEnabled,
					this.codexImageGenerationEnabled,
				);
			}

			const normalizedCodexReasoningEffort =
				this.apiMode === "codex"
					? resolveCodexRequestReasoningEffort(params.model, params.reasoningEffort)
					: params.reasoningEffort;
			if (this.apiMode === "codex" && codexIdentity) {
				applyCodexStableRequestFields(body, {
					identity: codexIdentity,
					reasoningEffort: normalizedCodexReasoningEffort,
				});
			} else {
				// Plain Responses relays (apiMode "responses", e.g. NUG delegates):
				// send the effort hint too. These used to get nothing at all, so
				// their tier menu was dead weight.
				applyGenericReasoningEffort(body, this.apiMode, params.model, params.reasoningEffort);
			}

			// Codex service tier is independent of reasoning effort.
			if (params.serviceTier && this.apiMode === "codex") {
				body.service_tier = params.serviceTier;
			}

			logger.debug("Responses API request body", {
				model,
				inputMessageCount: responsesInput.length,
				toolCount: tools.length,
				reasoningEffort: normalizedCodexReasoningEffort,
				originalReasoningEffort: params.reasoningEffort,
			});
		} else {
			// Completions: POST /chat/completions
			endpoint = `${baseUrl}/chat/completions`;
			// Thinking-mode relays reject a request unless every assistant message
			// carries reasoning_content, including steps that produced none.
			if (!hasCredentialBoundReasoning(model)) {
				ensureCompletionsReasoningContent(messages);
			}
			body = {
				model,
				messages: this.usesQwenOmniChatMedia(params.model)
					? qwenOmniChatMessages(messages)
					: messages,
				stream: true,
				stream_options: { include_usage: true },
			};
			if (tools.length > 0) body.tools = tools;

			// Reasoning effort: DeepSeek keeps its `thinking` block shape, every
			// other model gets the plain `reasoning_effort` field. Previously only
			// DeepSeek was handled here, so GLM/Kimi/MiniMax and friends behind a
			// completions-compatible relay never received the tier the user picked.
			applyGenericReasoningEffort(body, this.apiMode, params.model, params.reasoningEffort);
		}

		// Codex derives both the session-id header and prompt_cache_key from its identity.
		if (this.apiMode !== "codex" && params.conversationId) {
			body.prompt_cache_key = params.promptCacheKey ?? params.conversationId;
		}
		applyOpenAIModelMetadata(
			body,
			params.model,
			this.apiMode,
			params.maxOutputTokens,
			this.chatLimitField(),
		);
		applyOpenAIChatOptions(body, params, usesResponsesEndpoint(this.apiMode));
		const requestHeaders = this.buildHeaders(
			apiKey,
			params.conversationId,
			codexIdentity,
			params.promptCacheKey,
		);

		// Both tool continuations and strip-and-retry attempts use the first token.
		const turnState = codexIdentity
			? httpTurnState(params.codexHttpTurn ?? this, params, [
					endpoint,
					this.config.id,
					this.getActiveReasoningSource(),
					this.config.codexCredentialId,
					this.config.codexAccountId,
					codexIdentity.sessionId,
					codexIdentity.clientMetadata,
					this.agentIdentityScope,
					Object.entries(requestHeaders).filter(([name, value]) => {
						// Exclude only the exact signed assertion supplied by the pool.
						if (
							this.agentIdentityScope &&
							name === "Authorization" &&
							value === this.config.authorizationHeader
						)
							return false;
						return /^(authorization|chatgpt-account-id|x-nug-relay-channel|x-api-key)$/i.test(name);
					}),
				])
			: undefined;

		// Strip-and-retry for endpoints that reject an optional request field
		// (observed: NUG Responses relays refusing `max_output_tokens`). Only safe
		// before any stream event has been yielded — after that the consumer has
		// already seen partial output and a silent re-send would duplicate it.
		const encodeBody = createRequestBodyEncoder();
		const encodeDump = createNativeMediaDumpEncoder();
		omitRefusedReasoningSummaries(body, params.model);
		let parameterRetries = 0;
		let summariesDropped = false;
		const adjustForRetry = (error: unknown): boolean => {
			if (
				parameterRetries < MAX_PARAMETER_RETRIES &&
				stripUnsupportedParameter(body, params.model, error)
			) {
				parameterRetries++;
				return true;
			}
			if (summariesDropped) return false;
			summariesDropped = retryWithoutReasoningSummaries(body, error);
			return summariesDropped;
		};
		for (;;) {
			// A retry may have stripped service_tier from the body.
			if (codexIdentity && this.isOfficialChatGPTDomain())
				applyCodexRoutingHint(requestHeaders, body);
			await reportInputCharacters(params, body);
			const bodyText = await encodeBody(body, params.signal);
			params.requestDump?.beginResponseAttempt({
				transport: "http",
				method: "POST",
				url: endpoint,
				headers: sanitizeHeaders(requestHeaders),
				bodyText: await encodeDump(body, bodyText, params.signal),
			});

			assertReplayCredential(params);
			params.onRequestStart?.(
				this.apiMode === "codex"
					? { projectedTools: Array.isArray(body.tools) ? body.tools : [] }
					: undefined,
			);
			params.streamProgress?.beginAttempt();
			const response = await withHttpUploadTiming(params.uploadTiming, () =>
				this.pfetch(
					endpoint,
					{
						method: "POST",
						headers: requestHeaders,
						body: bodyText,
						signal: params.signal,
					},
					turnState,
				),
			).catch((error) => {
				params.requestDump?.setResponseError(error);
				params.requestDump?.finishResponseCapture(false);
				if (adjustForRetry(error)) return null;
				throw error;
			});
			if (!response) continue;

			params.streamProgress?.onHeaders(response.status);
			params.requestDump?.setResponseMeta({
				status: response.status,
				headers: sanitizeHeaders(response.headers),
			});

			if (!response.body) {
				const error = response.ok
					? new Error("OpenAI API returned no body")
					: createOpenAIApiError(response, "");
				params.requestDump?.setResponseError(error);
				params.requestDump?.finishResponseCapture(false);
				if (adjustForRetry(error)) continue;
				throw error;
			}
			const capture = captureResponseStream(
				response.body,
				params.requestDump,
				params.streamProgress,
			);
			let yieldedEvent = false;
			try {
				if (!response.ok) {
					const errorCapture = new BoundedUtf8Capture();
					const reader = capture.stream.getReader();
					try {
						while (errorCapture.received < errorCapture.limit) {
							const { done, value } = await readWithTimeout(reader);
							if (done) break;
							errorCapture.append(value);
						}
					} finally {
						void reader.cancel().catch(() => {});
					}
					const error = createOpenAIApiError(response, errorCapture.text());
					if (adjustForRetry(error)) continue;
					throw error;
				}
				if (usesResponsesEndpoint(this.apiMode)) {
					for await (const evt of _parseResponsesAPIStream(capture.stream)) {
						// A field-rejection can arrive as HTTP 200 + SSE error. Throw before
						// any consumer-visible event so the outer strip-and-retry can run;
						// after content starts, a silent re-send would duplicate output.
						if (
							!yieldedEvent &&
							evt.invalidState &&
							(parseUnsupportedParameter(evt.invalidState.message) ||
								bodyRefusedForSummaries(body, evt.invalidState.message))
						) {
							throw new ProviderInvalidStateError(
								evt.invalidState.reason,
								evt.invalidState.message,
								{ diagnostics: evt.invalidState.diagnostics },
							);
						}
						if (summariesDropped && !evt.invalidState)
							rememberRefusedReasoningSummaries(params.model);
						yieldedEvent = true;
						yield stampReasoningSource(evt, this.getActiveReasoningSource());
					}
				} else {
					const events = parseSSEStream(capture.stream, params.textOnly);
					for await (const evt of params.textOnly
						? requireTextCompletion(events, "Chat Completions")
						: events) {
						yieldedEvent = true;
						yield evt;
					}
				}
				return;
			} catch (error) {
				params.requestDump?.setResponseError(error);
				if (!yieldedEvent && adjustForRetry(error)) continue;
				throw error;
			} finally {
				capture.finish();
			}
		}
	}

	async generateImage(params: ImageGenerationRequest): Promise<ImageGenerationResponse> {
		const apiKey = await this.getEffectiveApiKey();
		const baseUrl = (this.config.baseUrl || defaultBaseUrl(this.apiMode)).replace(/\/+$/, "");
		if (!apiKey && !this.config.authorizationHeader?.trim()) {
			throw new Error(`OpenAI API key not configured for provider "${this.config.name}".`);
		}
		const headers = new Headers(this.buildHeaders(apiKey, params.conversationId));
		headers.set("Authorization", this.config.authorizationHeader?.trim() || `Bearer ${apiKey}`);
		// This is the Images JSON endpoint, not the Codex Responses SSE transport.
		headers.set("Accept", "application/json");
		const response = await this.pfetch(`${baseUrl}/images/generations`, {
			method: "POST",
			headers,
			body: await stringifyRequestBody(buildImageGenerationBody(params), params.signal),
			signal: params.signal,
			redirect: "error",
		});
		return { response };
	}

	async generate(text: string, model: string): Promise<string> {
		const result = await this.generateWithMeta(text, model);
		return result.text;
	}

	async generateWithMeta(
		text: string,
		model: string,
		systemInstruction?: string,
		options?: GenerateOptions,
	): Promise<GenerateMetaResult> {
		const apiKey = await this.getEffectiveApiKey();
		const baseUrl = (this.config.baseUrl || defaultBaseUrl(this.apiMode)).replace(/\/+$/, "");

		if (!apiKey && !this.config.authorizationHeader?.trim()) {
			throw new Error(`OpenAI API key not configured for provider "${this.config.name}".`);
		}

		const bareModel = parseModelId(model).model;

		// Native structured output first. A relay that has already proven it
		// rejects or ignores the constraint is downgraded to restating the schema in the
		// instruction instead — the fields are still recoverable, but the strict
		// guarantee is gone.
		const relayKey = structuredOutputRelayKey(this.apiMode, model);
		const useNativeFormat =
			!!options?.responseFormat && !modelLacksNativeStructuredOutput(relayKey);
		const instruction =
			options?.responseFormat && !useNativeFormat
				? withSchemaInstruction(systemInstruction, options.responseFormat)
				: systemInstruction;
		/** Learn from a native attempt that came back without structure. */
		const learnFrom = (result: GenerateMetaResult): GenerateMetaResult => {
			if (useNativeFormat && result.responseFormatDegraded && !result.outputTruncated) {
				rememberMissingNativeStructuredOutput(relayKey);
			}
			return result;
		};
		const requestWithFallback = async (
			body: Record<string, unknown>,
			run: (body: Record<string, unknown>) => Promise<GenerateMetaResult>,
		) => {
			const responseFormat = options?.responseFormat;
			if (!responseFormat) return withUnsupportedParameterFallback(model, body, run);
			let nativeFormat = useNativeFormat;
			const responses = usesResponsesEndpoint(this.apiMode);
			const downgrade = () => {
				options?.signal?.throwIfAborted();
				nativeFormat = false;
				rememberMissingNativeStructuredOutput(relayKey);
				const fallbackInstruction = withSchemaInstruction(instruction, responseFormat);
				if (responses) {
					const textOptions = body.text as Record<string, unknown> | undefined;
					if (textOptions) {
						delete textOptions.format;
						if (Object.keys(textOptions).length === 0) delete body.text;
					}
					body.input = responsesTextInput(text, fallbackInstruction, this.apiMode);
				} else {
					delete body.response_format;
					body.messages = [
						{ role: "system", content: fallbackInstruction },
						{ role: "user", content: text },
					];
				}
			};
			const attempt = async () => {
				options?.signal?.throwIfAborted();
				// The generic fallback may already have stripped this field, including
				// from a previous request. Preserve the schema as an instruction then too.
				const format = responses
					? (body.text as Record<string, unknown> | undefined)?.format
					: body.response_format;
				if (nativeFormat && !format) downgrade();
				try {
					return await run(body);
				} catch (error) {
					if (
						!nativeFormat ||
						!isStructuredOutputRejection(error, responses ? "text.format" : "response_format")
					) {
						throw error;
					}
					downgrade();
					return run(body);
				}
			};
			omitUnsupportedParameters(body, model);
			for (let retry = 0; ; retry++) {
				try {
					return await attempt();
				} catch (error) {
					options?.signal?.throwIfAborted();
					// Reuse the generic parameter recovery, but do not let it turn a
					// non-400 or callback error into a schema capability downgrade.
					if (
						retry >= MAX_PARAMETER_RETRIES ||
						!(error instanceof ApiError) ||
						error.status !== 400 ||
						!stripUnsupportedParameter(body, model, error)
					)
						throw error;
				}
			}
		};

		if (usesResponsesEndpoint(this.apiMode)) {
			const body: Record<string, unknown> = {
				model: bareModel,
				input: responsesTextInput(text, instruction, this.apiMode),
				store: false,
			};
			const codexIdentity =
				this.apiMode === "codex"
					? createCodexRequestIdentity(undefined, this.codexInstallationId())
					: undefined;
			// Responses and Codex lightweight generation always use the streaming API.
			body.stream = true;
			if (codexIdentity) {
				applyCodexStableRequestFields(body, {
					identity: codexIdentity,
					reasoningEffort: resolveCodexRequestReasoningEffort(model, options?.reasoningEffort),
				});
			} else {
				applyGenerateReasoningOptions(body, this.apiMode, model, options);
			}
			applyOpenAIModelMetadata(body, model, this.apiMode, options?.maxOutputTokens);
			// The Responses API carries the output constraint as `text.format`,
			// not `response_format`. Merge rather than assign so a future
			// `text.verbosity` survives.
			if (useNativeFormat && options?.responseFormat) {
				body.text = {
					...(body.text && typeof body.text === "object"
						? (body.text as Record<string, unknown>)
						: {}),
					...openAIResponsesTextFormat(options.responseFormat),
				};
			}
			const conversationId = codexIdentity?.conversationId;
			const turnState = codexIdentity ? new Map<string, string>() : undefined;
			const result = await requestWithFallback(body, (retryBody) =>
				this.requestResponsesTextWithMeta(
					baseUrl,
					apiKey,
					retryBody,
					options?.signal,
					options,
					conversationId,
					turnState,
				),
			);
			return learnFrom(result);
		}

		// Completions: POST /chat/completions
		const messages: Array<{ role: "system" | "user"; content: string }> = [];
		if (instruction) {
			messages.push({ role: "system", content: instruction });
		}
		messages.push({ role: "user", content: text });
		const body: Record<string, unknown> = {
			model: bareModel,
			messages,
			stream: true,
			stream_options: { include_usage: true },
		};
		applyGenerateReasoningOptions(body, this.apiMode, model, options);
		applyOpenAIModelMetadata(
			body,
			model,
			this.apiMode,
			options?.maxOutputTokens,
			this.chatLimitField(),
		);
		if (useNativeFormat && options?.responseFormat) {
			body.response_format = openAIChatResponseFormat(options.responseFormat);
		}
		const result = await requestWithFallback(body, (retryBody) =>
			this.requestChatCompletionsTextWithMeta(baseUrl, apiKey, retryBody, options?.signal, options),
		);
		return learnFrom(result);
	}

	async generateWithHistory(
		systemInstruction: string,
		content: string,
		model: string,
		locale?: string,
		options?: GenerateOptions,
	): Promise<string> {
		const result = await this.generateWithHistoryWithMeta(
			systemInstruction,
			content,
			model,
			locale,
			options,
		);
		return result.text;
	}

	async generateWithHistoryWithMeta(
		systemInstruction: string,
		content: string,
		model: string,
		locale?: string,
		options?: GenerateOptions,
	): Promise<GenerateMetaResult> {
		const apiKey = await this.getEffectiveApiKey();
		const baseUrl = (this.config.baseUrl || defaultBaseUrl(this.apiMode)).replace(/\/+$/, "");

		if (!apiKey && !this.config.authorizationHeader?.trim()) {
			throw new Error(`OpenAI API key not configured for provider "${this.config.name}".`);
		}

		const reminder = getToolMessage("titleReminder", (locale ?? "en") as Locale);
		const bareModel = parseModelId(model).model;

		if (usesResponsesEndpoint(this.apiMode)) {
			const body: Record<string, unknown> = {
				model: bareModel,
				input: responsesTextInput(`${reminder}\n\n${content}`, systemInstruction, this.apiMode),
				store: false,
			};
			const codexIdentity =
				this.apiMode === "codex"
					? createCodexRequestIdentity(undefined, this.codexInstallationId())
					: undefined;
			// Responses and Codex lightweight generation always use the streaming API.
			body.stream = true;
			if (codexIdentity) {
				applyCodexStableRequestFields(body, {
					identity: codexIdentity,
					reasoningEffort: resolveCodexRequestReasoningEffort(model, options?.reasoningEffort),
				});
			} else {
				applyGenerateReasoningOptions(body, this.apiMode, model, options);
			}
			applyOpenAIModelMetadata(body, model, this.apiMode, options?.maxOutputTokens);
			const conversationId = codexIdentity?.conversationId;
			const turnState = codexIdentity ? new Map<string, string>() : undefined;
			return withUnsupportedParameterFallback(model, body, (retryBody) =>
				this.requestResponsesTextWithMeta(
					baseUrl,
					apiKey,
					retryBody,
					options?.signal,
					options,
					conversationId,
					turnState,
				),
			);
		}

		// Completions
		const body: Record<string, unknown> = {
			model: bareModel,
			messages: [
				{ role: "system", content: systemInstruction },
				{ role: "user", content: `${reminder}\n\n${content}` },
			],
			stream: true,
			stream_options: { include_usage: true },
		};
		applyGenerateReasoningOptions(body, this.apiMode, model, options);
		applyOpenAIModelMetadata(
			body,
			model,
			this.apiMode,
			options?.maxOutputTokens,
			this.chatLimitField(),
		);
		return withUnsupportedParameterFallback(model, body, (retryBody) =>
			this.requestChatCompletionsTextWithMeta(baseUrl, apiKey, retryBody, options?.signal, options),
		);
	}

	private async requestResponsesTextWithMeta(
		baseUrl: string,
		apiKey: string,
		body: Record<string, unknown>,
		signal?: AbortSignal,
		options?: GenerateOptions,
		conversationId?: string,
		turnState?: HttpTurnTokens,
	): Promise<GenerateMetaResult> {
		if (body.stream !== true) {
			throw new Error("OpenAI lightweight Responses generation requires stream=true");
		}
		const response = await this.pfetch(
			`${baseUrl}/responses`,
			{
				method: "POST",
				headers: this.buildHeaders(apiKey, conversationId),
				body: await stringifyRequestBody(body, signal),
				signal,
			},
			turnState,
		);
		if (!response.ok) {
			const errText = await response.text().catch(() => "");
			throw createOpenAIApiError(response, errText);
		}

		const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
		const looksJson = contentType.includes("application/json");
		if (looksJson) {
			const raw = await response.text();
			const json = parseResponsesJson(raw);
			const text = extractResponsesText(json.output);
			// Reuse stream error precedence: a policy/API failure is not a truncation.
			const invalid = parseResponsesAPIEvent({ response: json }, new Map(), new Map()).find(
				(event) => event.invalidState,
			)?.invalidState;
			const outputTruncated = !!text && !!invalid && isCompletionLimitReason(invalid.reason);
			if (invalid && !outputTruncated) {
				throw new ProviderInvalidStateError(invalid.reason, invalid.message, {
					diagnostics: invalid.diagnostics,
				});
			}
			const usage = json.usage ? extractOpenAIUsage(json.usage) : null;
			if (json.output?.some((item) => item.content?.some((part) => part.refusal)))
				throw refusalError("OpenAI Responses", usage);
			if (text) await options?.onTextDelta?.(text);
			return {
				text,
				...(outputTruncated && { outputTruncated }),
				usage,
				...structuredResult(options, text, "OpenAI Responses"),
			};
		}

		if (!response.body) {
			throw new Error("OpenAI API returned no body");
		}

		let text = "";
		let usage: GenerateMetaResult["usage"] = null;
		let outputTruncated = false;
		let refused = false;
		for await (const evt of _parseResponsesAPIStream(response.body)) {
			if (evt.stopReason === "refusal") {
				// Keep reading: the usage arrives after the refusal.
				refused = true;
				continue;
			}
			if (evt.text) {
				text += evt.text;
				await options?.onTextDelta?.(evt.text);
			}
			if (evt.reasoning) await options?.onReasoningDelta?.(evt.reasoning);
			if (evt.usage) usage = parsedUsageToUsageData(evt.usage);
			if (evt.invalidState) {
				if (text && isCompletionLimitReason(evt.invalidState.reason)) {
					outputTruncated = true;
					continue;
				}
				throw new ProviderInvalidStateError(
					evt.invalidState.reason,
					`OpenAI Responses stream error (${evt.invalidState.reason}): ${evt.invalidState.message}`,
					{ diagnostics: evt.invalidState.diagnostics },
				);
			}
		}
		if (refused) throw refusalError("OpenAI Responses", usage);
		return {
			text,
			usage,
			...(outputTruncated && { outputTruncated }),
			...structuredResult(options, text, "OpenAI Responses"),
		};
	}

	private async requestChatCompletionsTextWithMeta(
		baseUrl: string,
		apiKey: string,
		body: Record<string, unknown>,
		signal?: AbortSignal,
		options?: GenerateOptions,
	): Promise<GenerateMetaResult> {
		if (body.stream !== true) {
			throw new Error("OpenAI lightweight Chat Completions generation requires stream=true");
		}
		const response = await this.pfetch(`${baseUrl}/chat/completions`, {
			method: "POST",
			headers: this.buildHeaders(apiKey),
			body: await stringifyRequestBody(body, signal),
			signal,
		});

		if (!response.ok) {
			const errText = await response.text().catch(() => "");
			throw createOpenAIApiError(response, errText);
		}

		const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
		if (contentType.includes("application/json")) {
			const raw = await response.text();
			const json = parseJsonWithPreview<{
				choices?: Array<{
					message?: { content?: string; refusal?: string | null };
					finish_reason?: string;
				}>;
				error?: unknown;
				usage?: {
					prompt_tokens?: number;
					completion_tokens?: number;
					prompt_tokens_details?: { cached_tokens?: number };
					completion_tokens_details?: { reasoning_tokens?: number };
				};
			}>(raw, "OpenAI chat/completions returned non-JSON payload");
			const text = json.choices?.[0]?.message?.content ?? "";
			const finishReason = json.choices?.[0]?.finish_reason;
			const error = parseUpstreamErrorEnvelope(json);
			if (error) {
				throw new ProviderInvalidStateError(error.code ?? "api_error", error.message);
			}
			const outputTruncated = !!finishReason && isCompletionLimitReason(finishReason);
			if (
				(outputTruncated && !text) ||
				finishReason === "content_filter" ||
				finishReason === "model_context_window_exceeded"
			) {
				throw new ProviderInvalidStateError(
					finishReason ?? "api_error",
					`OpenAI Chat Completions stopped: ${finishReason}`,
				);
			}
			const usage = json.usage ? extractOpenAIUsage(json.usage) : null;
			if (json.choices?.[0]?.message?.refusal) throw refusalError("OpenAI Chat Completions", usage);
			if (text) await options?.onTextDelta?.(text);
			return {
				text,
				...(outputTruncated && { outputTruncated }),
				contextPercent: undefined,
				usage,
				...structuredResult(options, text, "OpenAI Chat Completions"),
			};
		}

		if (!response.body) {
			throw new Error("OpenAI API returned no body");
		}

		let text = "";
		let usage: GenerateMetaResult["usage"] = null;
		let outputTruncated = false;
		let refused = false;
		for await (const evt of parseSSEStream(response.body)) {
			if (evt.stopReason === "refusal") {
				// Keep reading: the usage arrives after the refusal.
				refused = true;
				continue;
			}
			if (evt.text) {
				text += evt.text;
				await options?.onTextDelta?.(evt.text);
			}
			if (evt.reasoning) await options?.onReasoningDelta?.(evt.reasoning);
			if (evt.usage) usage = parsedUsageToUsageData(evt.usage);
			if (evt.invalidState) {
				if (text && isCompletionLimitReason(evt.invalidState.reason)) {
					outputTruncated = true;
					continue;
				}
				throw new ProviderInvalidStateError(
					evt.invalidState.reason,
					`OpenAI Chat Completions stream error (${evt.invalidState.reason}): ${evt.invalidState.message}`,
					{ diagnostics: evt.invalidState.diagnostics },
				);
			}
		}
		if (refused) throw refusalError("OpenAI Chat Completions", usage);
		return {
			text,
			contextPercent: undefined,
			usage,
			...(outputTruncated && { outputTruncated }),
			...structuredResult(options, text, "OpenAI Chat Completions"),
		};
	}

	/**
	 * Resolve the client fingerprint (User-Agent + Codex/extra headers) for this
	 * provider.
	 *
	 * The Codex header set follows apiMode rather than a separate toggle: the
	 * codex transport already sends a codex UA, codex instructions, native codex
	 * tools and the stable codex body contract, so suppressing only these headers
	 * produced a shape no real client emits. The installation id itself is NOT
	 * emitted as a header — official `/responses` carries it only in body
	 * `client_metadata`, and a direct `x-codex-installation-id` header is a
	 * distinguishable mark (the real client sends it only on remote-control
	 * enrollment). Operators who need a different identity use
	 * userAgentMode/extraHeaders, which still override everything here.
	 */
	private codexRequestIdentity(params: ChatParams): CodexRequestIdentity {
		const conversationId = params.conversationId;
		return createCodexRequestIdentity(conversationId, this.codexInstallationId(), {
			turnId: params.turnId,
			rootTurnId: params.rootTurnId,
			sessionId: params.codexSessionId,
			lineage: params.codexLineage,
			promptCacheKey: params.promptCacheKey,
			originator:
				this.resolveFingerprint(conversationId).headers.originator ??
				originatorForUserAgentMode(this.config.userAgentMode),
		});
	}

	private resolveFingerprint(conversationId?: string): {
		userAgent: string;
		headers: Record<string, string>;
	} {
		return resolveClientFingerprint({
			mode: this.config.userAgentMode,
			custom: this.config.customUserAgent,
			// Codex 中转 defaults to the Codex CLI identity; other OpenAI-shaped
			// protocols present as NarraFork unless the operator chose otherwise.
			fallback: this.apiMode === "codex" ? getHttpCodexUserAgent() : getHttpUserAgent(),
			extraHeaders: this.config.extraHeaders,
			installationId: this.apiMode === "codex" ? this.codexInstallationId() : undefined,
			conversationId,
		});
	}

	/** Build common request headers, with Codex-specific extras. */
	private buildHeaders(
		apiKey: string,
		conversationId?: string,
		codexIdentity?: CodexRequestIdentity,
		promptCacheKey?: string,
	): Record<string, string> {
		const fingerprint = this.resolveFingerprint(conversationId);
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			Authorization: this.config.authorizationHeader?.trim() || `Bearer ${apiKey}`,
			"User-Agent": fingerprint.userAgent,
		};
		if (this.apiMode === "codex") {
			// The Codex Responses transport is always streamed; the real CLI
			// explicitly advertises the expected SSE response media type.
			headers.Accept = "text/event-stream";
			const accountId = this.config.codexAccountId;
			// Only send ChatGPT-Account-Id to official ChatGPT domains
			if (accountId && this.isOfficialChatGPTDomain()) {
				headers["ChatGPT-Account-Id"] = accountId;
			}
		}
		// OpenCode Go serves both OpenAI shapes (/zen/go/v1/responses and
		// /chat/completions) and reads session identity only from its own header,
		// so it has to be added here rather than carried by the request body.
		Object.assign(
			headers,
			buildOpencodeSessionHeader({
				baseUrl: this.config.baseUrl,
				conversationId,
				extraHeaders: this.config.extraHeaders,
			}),
			// Command Code 的 Provider API 自 2026-12-23 起要求每次推理请求带
			// `CommandCode-Session-Id`（缺了 400 session_id_required）。
			buildCommandCodeSessionHeader({
				baseUrl: this.config.baseUrl,
				providerId: this.config.id,
				// 顺便提问和前缀重放借用宿主的缓存键，会话头也要跟着宿主才能命中同一份缓存。
				conversationId: promptCacheKey ?? conversationId,
				extraHeaders: this.config.extraHeaders,
			}),
		);
		// Emulated codex headers + user-configured extra headers (user wins).
		Object.assign(headers, fingerprint.headers);
		// Runtime-dynamic headers (e.g. the NUG client-relay channel id,
		// which rotates on every relay reconnect and must be read per request).
		Object.assign(headers, this.config.dynamicHeaders?.() ?? {});
		// Managed Codex identity is authoritative across body and headers. Apply it last so
		// operator extraHeaders cannot accidentally split session/thread/cache lineage.
		if (codexIdentity) applyCodexIdentityHeaders(headers, codexIdentity);
		return headers;
	}

	/**
	 * OpenAI's own Chat Completions deprecated `max_tokens`, and its reasoning
	 * models reject it. Compatible gateways often know only the old name.
	 */
	private chatLimitField(): "max_tokens" | "max_completion_tokens" {
		return this.isOfficialChatGPTDomain() ? "max_completion_tokens" : "max_tokens";
	}

	/** Check if the base URL points to an official OpenAI / ChatGPT domain. */
	private isOfficialChatGPTDomain(): boolean {
		const baseUrl = this.config.baseUrl;
		if (!baseUrl) return true; // default URL is official
		try {
			const host = new URL(baseUrl).hostname;
			return (
				host === "chatgpt.com" || host.endsWith(".chatgpt.com") || host.endsWith(".openai.com")
			);
		} catch {
			return false;
		}
	}

	/**
	 * WebSocket-based chat for codex apiMode.
	 * Falls back to HTTP if WebSocket is unavailable.
	 */
	private async *chatCodexWebSocket(params: ChatParams): AsyncGenerator<ParsedStreamEvent> {
		const apiKey = await this.getEffectiveApiKey();
		const baseUrl = (this.config.baseUrl || defaultBaseUrl(this.apiMode)).replace(/\/+$/, "");

		if (!apiKey && !this.config.authorizationHeader?.trim()) {
			throw new Error(`OpenAI API key not configured for provider "${this.config.name}".`);
		}

		const request = this.buildCodexWebSocketRequest(params);
		const sessionKey =
			params.transportSessionKey ?? params.stickySessionKey ?? params.conversationId;
		const conversationId = params.conversationId;
		const fingerprint = this.resolveFingerprint(conversationId);
		const codexIdentity = this.codexRequestIdentity(params);
		applyCodexIdentityHeaders(fingerprint.headers, codexIdentity);

		try {
			await reportInputCharacters(params, request);
			params.onRequestStart?.({
				credentialId: this.config.id,
				projectedTools: Array.isArray(request.tools) ? request.tools : [],
			});
			for await (const event of streamCodexResponsesWebSocket({
				baseUrl,
				apiKey,
				authorization: this.config.authorizationHeader,
				accountId: this.config.codexAccountId,
				proxy: this.proxy,
				sessionKey,
				conversationId,
				narratorId: params.replay ? sessionKey : params.stickySessionKey,
				credentialId: this.config.id,
				model: params.model,
				request,
				signal: params.signal,
				resetSessionBeforeRequest: params.resetUpstreamSession,
				ephemeralSession: params.textOnly,
				validateBeforeDispatch: params.replay ? () => assertReplayCredential(params) : undefined,
				userAgent: fingerprint.userAgent,
				extraHeaders: fingerprint.headers,
				turnMetadata: codexIdentity.turnMetadata,
				requestDump: params.requestDump,
				uploadTiming: params.uploadTiming,
			})) {
				yield stampReasoningSource(event, this.getActiveReasoningSource());
			}
		} catch (err) {
			if (params.signal.aborted) throw err;
			if (err instanceof CodexWebSocketFallbackError) {
				logger.warn("OpenAI codex WebSocket unavailable, falling back to HTTP", {
					provider: this.config.name,
					status: err.status,
					error: err.message,
				});
				// One-shot calls must not change transport selection for the parent.
				if (params.textOnly) throw err;
				this.useWebSocket = false;
				yield* this.chat(params);
				return;
			}
			throw err;
		}
	}

	/** Build a Responses WebSocket request body from chat params (codex mode). */
	private buildCodexWebSocketRequest(params: ChatParams): CodexResponsesRequestBody {
		const model = parseModelId(params.model).model;
		const messages: OAIMessage[] = [...(params.history as OAIMessage[])];
		messages.push(
			...expandResponsesToolResults(params.toolResults as ResponsesFunctionCallOutputMessage[]),
		);
		const currentUserMessage = buildOAIUserMessage(
			params.content,
			params.images,
			params.media,
			(media) => [chatNativeMedia(media)],
		);
		if (currentUserMessage) {
			messages.push(currentUserMessage);
		} else if (params.toolResults.length === 0 && params.content) {
			messages.push({ role: "user", content: params.content });
		}

		const request: CodexResponsesRequestBody = {
			model,
			input: buildResponsesInput(
				messages,
				{
					strict: hasCredentialBoundReasoning(model),
					currentSource: this.getActiveReasoningSource(),
				},
				"codex",
				params.dangerReflection,
			),
			stream: true,
			store: false,
		};
		request.tools = codexChatTools(
			params,
			this.config.prefix,
			this.codexWebSearchEnabled,
			this.codexImageGenerationEnabled,
		);

		applyCodexStableRequestFields(request, {
			identity: this.codexRequestIdentity(params),
			reasoningEffort: resolveCodexRequestReasoningEffort(params.model, params.reasoningEffort),
		});
		if (params.serviceTier) {
			request.service_tier = params.serviceTier;
		}

		applyOpenAIModelMetadata(request, params.model, "codex", params.maxOutputTokens);
		applyOpenAIChatOptions(request, params, true);
		return request;
	}

	/**
	 * Get the effective API key for requests.
	 * For standard API key auth, returns the configured API key.
	 */
	private async getEffectiveApiKey(): Promise<string> {
		return this.config.apiKey;
	}
}

/**
 * Parse JSON, keeping the raw body when it is not JSON.
 *
 * `errorPrefix` names the upstream. Throwing NonJsonResponseError (rather than a
 * bare Error with the preview only in the message) puts the body into the
 * structured diagnostics as well, so the model-test panel can show it instead of
 * only the parser's wording.
 */
function parseJsonWithPreview<T>(raw: string, errorPrefix: string): T {
	return parseJsonTextWithBody<T>(raw, {
		label: errorPrefix,
		status: 200,
		contentType: "application/json",
	});
}

/**
 * Extract a human-readable error message from an OpenAI API error response body.
 * Attempts to parse JSON and extract the nested error.message field;
 * falls back to the raw text if parsing fails or the field is missing.
 */
function extractApiErrorMessage(rawBody: string): string {
	if (!rawBody) return "(empty response body)";
	try {
		const json = JSON.parse(rawBody);
		// Standard OpenAI error format: { error: { message, type, code } }
		if (json?.error?.message) return json.error.message;
		// FastAPI-style gateways: { detail: "Unsupported parameter: ..." }
		if (typeof json?.detail === "string" && json.detail) return json.detail;
		if (json?.detail != null && typeof json.detail === "object") {
			return JSON.stringify(json.detail);
		}
		// Some providers use a flat format: { message, type, code }
		if (json?.message) return json.message;
	} catch {
		// Not JSON — return raw text (truncated for readability)
	}
	// Return raw body, truncated if very long
	return rawBody.length > 500 ? `${rawBody.slice(0, 500)}...` : rawBody;
}

function createOpenAIApiError(response: Response, rawBody: string): ApiError {
	let payload: Record<string, unknown> = {};
	try {
		const parsed = JSON.parse(rawBody);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			payload = parsed as Record<string, unknown>;
		}
	} catch {
		// Keep the bounded raw message below when the provider did not return JSON.
	}
	const message = extractApiErrorMessage(rawBody);
	const diagnostics = parseErrorDiagnostics(
		{
			...payload,
			statusCode: response.status,
			message,
			responseHeaders: Object.fromEntries(response.headers.entries()),
		},
		{
			source: "provider",
			phase: "http_error",
			statusCode: response.status,
			message,
		},
	);
	return new ApiError(
		response.status,
		`OpenAI API error ${response.status}: ${message}`,
		diagnostics,
	);
}

interface ResponsesJsonItem {
	type?: string;
	content?: Array<{ type?: string; text?: string; refusal?: string }>;
}

/** Parse a /responses JSON payload with a clearer error message. */
function parseResponsesJson(raw: string): {
	output?: ResponsesJsonItem[];
	usage?: Parameters<typeof extractOpenAIUsage>[0];
} {
	return parseJsonWithPreview<{
		output?: ResponsesJsonItem[];
		usage?: Parameters<typeof extractOpenAIUsage>[0];
	}>(raw, "OpenAI API returned non-JSON responses payload");
}

/** Extract text from a Responses API output array. */
function extractResponsesText(output?: ResponsesJsonItem[]): string {
	return (
		output
			?.filter((o) => o.type === "message")
			.flatMap((o) => o.content ?? [])
			.filter((c) => c.type === "output_text")
			.map((c) => c.text ?? "")
			.join("") ?? ""
	);
}

// === Internal types ===

interface OAIToolResult {
	tool_call_id: string;
	content: string;
	_images?: ResponsesToolImage[];
	_nativeMedia?: NativeMediaInput[];
}

const toolImageDataUrl = (image: { format: string; base64: string }) =>
	`data:image/${image.format};base64,${image.base64}`;

/**
 * Tool images as a standalone user message.
 *
 * 这是 OpenAI 官方唯一允许的「工具图片」形状，也是 Command Code CLI / 其第三方适配器
 * 记录的结构：工具消息保持纯文本，图片紧随其后单独成条。并行调用时带上归属说明，
 * 否则模型无从知道这些图是谁返回的。
 */
function toolImageUserParts(
	images: readonly ResponsesToolImage[],
	toolCallId: string,
	attributed: boolean,
): OAIContentPart[] {
	return images.flatMap((image): OAIContentPart[] => {
		const parts: OAIContentPart[] = [];
		if (attributed) {
			parts.push({
				type: "text",
				text: `Tool result image source: ${JSON.stringify({ toolCallId })}`,
			});
		}
		parts.push({ type: "image_url", image_url: { url: toolImageDataUrl(image) } });
		return parts;
	});
}

/** Tool images inlined into the tool message itself (DeepSeek's `image_url` extension). */
function toolMessageContent(
	text: string,
	images: readonly ResponsesToolImage[],
): string | OAIContentPart[] {
	if (!images.length) return text;
	return [
		...(text ? [{ type: "text" as const, text }] : []),
		...images.map((image): OAIContentPart => ({
			type: "image_url",
			image_url: { url: toolImageDataUrl(image) },
		})),
	];
}

export function expandChatToolResults(
	results: OAIToolResult[],
	mode: ToolResultImagesMode,
): OAIMessage[] {
	const inline = mode === "inline";
	const messages: OAIMessage[] = results.map((result) => {
		const images = inline ? (result._images ?? []) : [];
		return {
			role: "tool",
			tool_call_id: result.tool_call_id,
			content: toolMessageContent(result.content, images),
		};
	});
	const media = results.flatMap((result) =>
		(result._nativeMedia ?? []).flatMap((item) => chatNativeMediaParts(item, result.tool_call_id)),
	);
	if (mode === "separate") {
		for (const result of results) {
			media.push(
				...toolImageUserParts(result._images ?? [], result.tool_call_id, results.length > 1),
			);
		}
	}
	if (media.length) messages.push({ role: "user", content: media });
	return messages;
}

// === Helpers ===

/**
 * Tag a reasoning event that carries OpenAI-shaped metadata (item id +
 * encrypted_content) with the upstream identity that minted it, so later
 * replay can verify ownership before echoing the credential back (see
 * `signatureSourcesCompatible`). Applied at chat() yield boundaries —
 * `parseResponsesAPIEvent` stays a pure function, keeping its exported tests
 * independent of provider state. Exported for CodexProvider, whose WebSocket
 * path parses the same events without going through OpenAIProvider.chat().
 */
export function stampReasoningSource(
	evt: ParsedStreamEvent,
	source: string | undefined,
): ParsedStreamEvent {
	const meta = evt.reasoningMetadata;
	if (meta?.openai && source) {
		meta.signatureSource = source;
	}
	return evt;
}

// === Responses API SSE stream parser ===

/**
 * Parse native OpenAI Responses API SSE stream.
 *
 * Event types we handle:
 *   response.output_text.delta      → text streaming
 *   response.output_text.done       → (ignored, text already accumulated)
 *   response.refusal.delta / .done  → text streaming, marked with stopReason "refusal"
 *   response.output_item.added      → detect function_call items (tool call start)
 *   response.function_call_arguments.delta → tool call argument streaming
 *   response.function_call_arguments.done  → tool call complete
 *   response.output_item.done       → finalize tool call if not yet emitted
 *   response.completed              → flush remaining
 *   response.failed / response.incomplete → error states
 *   response.reasoning_summary_text.delta → reasoning content
 */
async function* _parseResponsesAPIStream(
	body: ReadableStream<Uint8Array>,
): AsyncGenerator<ParsedStreamEvent> {
	const decoder = new TextDecoder();
	let buffer = "";
	let lineCount = 0;
	let sawResponsesEvent = false;
	let completed = false;
	let completionLimited = false;
	let terminalError = false;
	let lastParseError: { error: string; preview: string } | undefined;

	// Tool call accumulators keyed by output_index (matches OpenAI SSE structure)
	const toolAccum = new Map<number, ResponsesToolAccum>();
	// Reasoning item accumulators keyed by output_index
	const reasoningAccum = new Map<number, ResponsesReasoningAccum>();
	// Track SSE event: type for gateway-injected events
	let currentEventType = "";

	const parsePayload = (payload: string, eventType: string): ParsedStreamEvent[] => {
		if (!payload || payload === "[DONE]") return [];

		let data: Record<string, unknown>;
		try {
			const parsed = JSON.parse(payload);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				lastParseError = {
					error: "SSE data was not a JSON object",
					preview: payload.slice(0, 300),
				};
				return [];
			}
			data = parsed as Record<string, unknown>;
		} catch (err) {
			lastParseError = {
				error: err instanceof Error ? err.message : String(err),
				preview: payload.slice(0, 300),
			};
			return [];
		}

		// Gateway-injected events: check SSE event: type first, then data-embedded type.
		if (eventType && isGatewayEventType(eventType)) {
			const gwEvt = parseGatewaySSEEvent(eventType, data);
			if (gwEvt) return [gwEvt];
		}
		const gwEvt = parseGatewayDataEvent(data);
		if (gwEvt) return [gwEvt];

		// Some SSE implementations carry the Responses event name in `event:` and omit
		// `type` in `data`. Preserve that signal instead of falling through to the
		// empty-response guard, which masks the real upstream state.
		if (
			eventType &&
			typeof data.type !== "string" &&
			(eventType.startsWith("response.") || eventType === "error")
		) {
			data.type = eventType;
		}

		const chunk = data as ResponsesAPIChunk;
		const type = chunk.type;
		if (typeof type === "string" && (type.startsWith("response.") || type === "error")) {
			sawResponsesEvent = true;
		}
		const events = parseResponsesAPIEvent(chunk, toolAccum, reasoningAccum);
		for (const evt of events) {
			if (!evt.invalidState) continue;
			// Output limits end generation, not accounting: relays can still send usage.
			if (isCompletionLimitReason(evt.invalidState.reason)) completionLimited = true;
			else terminalError = true;
		}
		if (type === "response.completed") completed = true;
		return events;
	};

	const reader = body.getReader();
	try {
		while (true) {
			const { done, value } = await readWithTimeout(reader);
			if (done) break;
			buffer += decoder.decode(value, { stream: true });

			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";

			for (const line of lines) {
				const trimmed = line.trim();
				if (!trimmed) {
					currentEventType = "";
					continue;
				}
				// Track SSE event: lines for gateway-injected events
				if (trimmed.startsWith("event:")) {
					currentEventType = trimmed.slice(6).trim();
					continue;
				}
				if (!trimmed.startsWith("data:")) continue;

				if (lineCount < 5) {
					logger.debug("Responses API SSE line", {
						lineIndex: lineCount,
						preview: trimmed.slice(0, 300),
					});
				}
				lineCount++;

				const payload = trimmed.slice(5).trimStart();
				const eventType = currentEventType;
				currentEventType = "";
				const events = parsePayload(payload, eventType);
				for (const evt of events) {
					yield evt;
				}
				if (terminalError) return;
			}
		}
		// Process remaining buffer
		if (buffer.trim()?.startsWith("data:")) {
			const trimmed = buffer.trim();
			const payload = trimmed.slice(5).trimStart();
			const events = parsePayload(payload, currentEventType);
			for (const evt of events) {
				yield evt;
			}
		}
		if (terminalError || completionLimited) return;
		if (!completed) {
			const parseDetail = lastParseError
				? ` Last malformed SSE data: ${lastParseError.error}; preview=${lastParseError.preview}`
				: sawResponsesEvent
					? ""
					: " No Responses API events were parsed from the stream.";
			yield {
				invalidState: {
					reason: "stream_closed_before_response_completed",
					message: `Responses API stream closed before response.completed.${parseDetail}`,
				},
			};
			return;
		}
		// Flush any un-emitted tool calls only after a completed response. Otherwise
		// a truncated stream could execute a half-written tool call and hide the real failure.
		for (const [, acc] of toolAccum) {
			if (!acc.emitted) {
				acc.emitted = true;
				yield {
					toolUseChunk: {
						toolUseId: acc.callId,
						name: acc.name,
						stop: true,
						outputIndex: acc.outputIndex,
					},
				};
			}
		}
	} finally {
		reader.releaseLock();
	}
}

export interface ResponsesAPIChunk {
	type?: string;
	usage?: Parameters<typeof extractOpenAIUsage>[0];
	// dynamic API response
	item?: any;
	// provider-native content part
	part?: any;
	/** Present on delta/done events to identify the item */
	item_id?: string;
	delta?: string;
	/** Authoritative full function arguments on arguments.done. */
	arguments?: string;
	/** Present on *.done events that carry the full accumulated text. */
	text?: string;
	/** Full refusal text on response.refusal.done. */
	refusal?: string;
	output_index?: number;
	content_index?: number;
	/** Internal alias resolved from item_id/output_index for this stream. */
	_contentItemKey?: string | number;
	/** Present on reasoning_summary_text.delta / reasoning_summary_part.added */
	summary_index?: number;
	/** Present on response.image_generation_call.partial_image events. */
	partial_image_index?: number;
	partial_image_b64?: string;
	/** Present on response.output_text.annotation.added events. */
	// dynamic API response
	annotation?: any;
	annotation_index?: number;
	sequence_number?: number;
	// dynamic API response
	response?: any;
}

/**
 * Map a Responses API annotation object to the shared provider citation shape.
 *
 * Only `url_citation` carries a resolvable source today; other annotation types
 * (file_citation, container_file_citation, …) are kept as internal refs so the
 * reference number still renders without exposing the raw id.
 */
function parseResponsesAnnotation(
	// dynamic API response
	annotation: any,
	outputIndex?: number,
): ProviderTextCitation | null {
	if (!annotation || typeof annotation !== "object") return null;
	const endIndex = annotation.end_index ?? annotation.endIndex;
	if (typeof endIndex !== "number" || !Number.isFinite(endIndex)) return null;
	const startIndexRaw = annotation.start_index ?? annotation.startIndex;
	const url = typeof annotation.url === "string" ? annotation.url : undefined;
	const title = typeof annotation.title === "string" ? annotation.title : undefined;
	const sourceRef =
		typeof annotation.file_id === "string"
			? annotation.file_id
			: typeof annotation.id === "string"
				? annotation.id
				: undefined;
	if (!url && !title && !sourceRef) return null;
	return {
		startIndex: typeof startIndexRaw === "number" ? startIndexRaw : undefined,
		endIndex,
		url,
		title,
		sourceRef,
		outputIndex,
	};
}

/** Collect annotations from a finalized assistant message output item. */
function collectAssistantItemCitations(
	// dynamic API response
	item: any,
	outputIndex?: number,
): ProviderTextCitation[] {
	const parts = Array.isArray(item?.content) ? item.content : [];
	const out: ProviderTextCitation[] = [];
	for (const part of parts) {
		if (part?.type !== "output_text") continue;
		const annotations = Array.isArray(part.annotations) ? part.annotations : [];
		for (const annotation of annotations) {
			const citation = parseResponsesAnnotation(annotation, outputIndex);
			if (citation) out.push(citation);
		}
	}
	return out;
}

/** Accumulator for a single Responses API tool call, keyed by output_index. */
export interface ResponsesToolAccum {
	outputIndex?: number;
	callId: string;
	name: string;
	args?: string;
	inputStream?: ToolInputStream;
	emitted: boolean;
}

/** Accumulator for a Responses API reasoning item, keyed by output_index. */
export interface ResponsesReasoningAccum {
	/** The canonical item ID from the API (e.g. "rs_...") */
	itemId: string;
	/** Encrypted reasoning content for continuation */
	encryptedContent?: string | null;
	/** Text already emitted from delta events; used to avoid duplicating *.done fallbacks. */
	emittedText?: string;
	/**
	 * The `summary_index` of the summary part most recently emitted. A single
	 * reasoning item can stream several summary parts, each a distinct segment.
	 * When the index advances we insert a blank-line boundary so downstream
	 * rendering can treat each part as its own block (avoids re-parsing the
	 * whole reasoning every frame while streaming).
	 */
	lastSummaryIndex?: number;
	/** Track each summary separately: a later done-only part must not be dropped. */
	emittedParts?: Set<string>;
	/** Exact bytes seen per native content part, including partial delta recovery. */
	nativeParts?: Map<number, string>;
	/** Summary bytes are separate from the rendered text and its inserted boundaries. */
	summaryParts?: Map<number, string>;
	sealedSummaryParts?: Set<number>;
	textFormat?: "reasoning_text" | "summary_text" | "mixed";
	/** Last terminal snapshot, so completed.output may enrich it without duplicating text. */
	replayMetadata?: ReasoningProviderMetadata["openai"];
	completed?: boolean;
}

/** A refusal is short prose; anything past this is dropped rather than stored. */
const MAX_REFUSAL_CHARS = 64 * 1024;

/** The part of `text` that still fits, given the refusal text this response already `sent`. */
function boundRefusal(sent: { chars: number }, text: string): string {
	const room = MAX_REFUSAL_CHARS - sent.chars;
	sent.chars += text.length;
	if (text.length <= room) return text;
	return room > 0 ? `${text.slice(0, room)}\n[refusal truncated]` : "";
}

/**
 * An auxiliary request has no use for a refusal: it is neither the title or summary asked
 * for nor evidence about structured output. The model's words stay out of the message,
 * because retry, credential and parameter recovery all match on error text.
 */
function refusalError(adapter: string, usage: GenerateMetaResult["usage"]) {
	return new ProviderInvalidStateError("refusal", `${adapter}: the model declined this request.`, {
		usage,
	});
}

interface ResponsesTextLane {
	outputIndex?: number;
	length: number;
	completed?: boolean;
}

// Keyed by the caller-owned, per-response accumulator (also used by Codex WS).
// Weak ownership keeps legacy parser callers compatible without leaking streams.
const responsesContentState = new WeakMap<
	Map<number, ResponsesToolAccum>,
	{
		textLanes: Map<string, ResponsesTextLane>;
		refusalSent: { chars: number };
		items: Map<string, { key: string | number; outputIndex?: number }>;
	}
>();

function responsesBlockId(chunk: ResponsesAPIChunk, kind: "text" | "reasoning"): string {
	const item =
		chunk._contentItemKey ?? chunk.output_index ?? chunk.item_id ?? chunk.item?.id ?? "unknown";
	return `responses:${item}:${kind}${kind === "text" ? `:${chunk.content_index ?? 0}` : ""}`;
}

function resolveReasoningAccum(
	chunk: ResponsesAPIChunk,
	reasoningAccum: Map<number, ResponsesReasoningAccum>,
): ResponsesReasoningAccum | undefined {
	const idx = chunk.output_index;
	if (idx != null && reasoningAccum.has(idx)) return reasoningAccum.get(idx);
	if (chunk.item_id) return findReasoningAccumByItemId(reasoningAccum, chunk.item_id);
	return findActiveReasoningAccum(reasoningAccum);
}

/** Partial/empty terminal snapshots cannot truncate bytes already received for this part. */
function rememberReasoningPart(parts: Map<number, string>, index: number, text: string): void {
	const previous = parts.get(index);
	if (previous === undefined || !previous.startsWith(text)) parts.set(index, text);
}

function pushReasoningTextEvent(
	results: ParsedStreamEvent[],
	chunk: ResponsesAPIChunk,
	reasoningAccum: Map<number, ResponsesReasoningAccum>,
	text: string,
	options: { appendToAccumulator?: boolean; emitOnlyIfAccumulatorEmpty?: boolean } = {},
): void {
	let acc = resolveReasoningAccum(chunk, reasoningAccum);
	if (!acc) {
		acc = { itemId: chunk.item_id ?? "", emittedText: "" };
		reasoningAccum.set(chunk.output_index ?? -(reasoningAccum.size + 1), acc);
	}
	const native =
		chunk.type === "response.reasoning_text.delta" || chunk.type === "response.reasoning_text.done";
	const format = native ? "reasoning_text" : "summary_text";
	acc.textFormat = acc.textFormat && acc.textFormat !== format ? "mixed" : format;
	const partKey = `${native ? "content" : "summary"}:${chunk.summary_index ?? chunk.content_index ?? 0}`;
	if (native) {
		acc.nativeParts ??= new Map();
		const index = chunk.content_index ?? 0;
		const previous = acc.nativeParts.get(index) ?? "";
		if (options.emitOnlyIfAccumulatorEmpty) {
			rememberReasoningPart(acc.nativeParts, index, text);
			if (!text.startsWith(previous)) return;
			text = text.slice(previous.length);
			if (!text) return;
		} else {
			acc.nativeParts.set(index, previous + text);
		}
	} else {
		acc.summaryParts ??= new Map();
		const index = chunk.summary_index ?? 0;
		const previous = acc.summaryParts.get(index) ?? "";
		if (!options.emitOnlyIfAccumulatorEmpty) acc.sealedSummaryParts?.delete(index);
		if (options.emitOnlyIfAccumulatorEmpty) rememberReasoningPart(acc.summaryParts, index, text);
		else acc.summaryParts.set(index, previous + text);
		if (options.emitOnlyIfAccumulatorEmpty && acc.emittedParts?.has(partKey)) return;
	}
	acc.emittedParts ??= new Set();
	acc.emittedParts.add(partKey);

	// Summary-part boundary: a single reasoning item streams several summary
	// parts (each carries a `summary_index`). When the index advances we prepend
	// a blank line so each part becomes its own top-level block downstream —
	// this lets the frontend seal completed parts and re-parse only the active
	// tail, instead of re-parsing the whole (unbounded) reasoning every frame.
	let emitText = text;
	if (!native && typeof chunk.summary_index === "number") {
		if (
			acc.lastSummaryIndex != null &&
			chunk.summary_index > acc.lastSummaryIndex &&
			(acc.emittedText?.length ?? 0) > 0
		) {
			emitText = `\n\n${text}`;
		}
		acc.lastSummaryIndex = chunk.summary_index;
	}

	if (options.appendToAccumulator || options.emitOnlyIfAccumulatorEmpty) {
		acc.emittedText = `${acc.emittedText ?? ""}${emitText}`;
	}
	if (acc) {
		results.push({
			reasoning: emitText,
			reasoningBlockId: responsesBlockId(chunk, "reasoning"),
			reasoningMetadata: {
				openai: {
					itemId: acc.itemId,
					reasoningEncryptedContent: acc.encryptedContent,
					textFormat: acc.textFormat,
				},
			},
			reasoningOutputIndex: chunk.output_index,
		});
		return;
	}
	results.push({
		reasoning: emitText,
		reasoningOutputIndex: chunk.output_index,
	});
}

/** Snapshot replay materials only at item boundaries, never on every token delta. */
function responsesReasoningSnapshot(
	acc: ResponsesReasoningAccum,
	item: {
		id?: string;
		content?: unknown;
		summary?: unknown;
		encrypted_content?: string | null;
	} = {},
): NonNullable<ReasoningProviderMetadata["openai"]> {
	const parts = <T extends "reasoning_text" | "summary_text">(
		value: unknown,
		collected: Map<number, string>,
		type: T,
	): Array<{ type: T; text: string }> => {
		if (Array.isArray(value)) {
			for (const [index, part] of value.entries()) {
				if (part?.type === type && typeof part.text === "string")
					rememberReasoningPart(collected, index, part.text);
			}
		}
		// Both empty and nonempty partial snapshots may omit previously seen parts.
		// Merge by their native index instead of replacing the complete collection.
		return [...collected].sort(([a], [b]) => a - b).map(([, text]) => ({ type, text }));
	};
	acc.nativeParts ??= new Map();
	acc.summaryParts ??= new Map();
	const reasoningContent = parts(item.content, acc.nativeParts, "reasoning_text");
	const reasoningSummary = parts(item.summary, acc.summaryParts, "summary_text");
	return {
		itemId: item.id ?? acc.itemId,
		reasoningEncryptedContent: item.encrypted_content ?? acc.encryptedContent,
		textFormat:
			reasoningContent.length && reasoningSummary.length
				? "mixed"
				: reasoningContent.length
					? "reasoning_text"
					: reasoningSummary.length
						? "summary_text"
						: acc.textFormat,
		reasoningContent,
		reasoningSummary,
	};
}

export function parseResponsesAPIEvent(
	chunk: ResponsesAPIChunk,
	toolAccum: Map<number, ResponsesToolAccum>,
	reasoningAccum: Map<number, ResponsesReasoningAccum>,
): ParsedStreamEvent[] {
	const type = chunk.type;
	const payload = chunk as unknown as Record<string, unknown>;

	// ── Extract usage from any event (bob_cx and similar gateways may include it anywhere) ──
	const results: ParsedStreamEvent[] = [];
	const usage = chunk.response?.usage ?? chunk.usage;
	if (usage) {
		logger.debug("OpenAI Responses API usage found", {
			type,
			inputTokens: usage.input_tokens,
			outputTokens: usage.output_tokens,
			reasoningTokens: usage.output_tokens_details?.reasoning_tokens,
			cachedInputTokens: usage.input_tokens_details?.cached_tokens,
		});
		results.push({
			usage: openAIUsageToParsedUsage(usage, toolAccum),
		});
	}

	// ── Actual response failure takes precedence over an outer "completed" label ──
	// Only inspect the response envelope itself, never error fields in output items.
	const response =
		chunk.response && typeof chunk.response === "object" && !Array.isArray(chunk.response)
			? (chunk.response as Record<string, unknown>)
			: undefined;
	const responseError = parseUpstreamErrorEnvelope(response);
	const imageLifecycle = type?.startsWith("response.image_generation_call.");
	const envelope = imageLifecycle ? null : parseUpstreamErrorEnvelope(payload);
	const failureState =
		response?.status === "failed" || response?.status === "incomplete"
			? response.status
			: type === "response.failed"
				? "failed"
				: type === "response.incomplete"
					? "incomplete"
					: responseError
						? "failed"
						: undefined;
	if (failureState || envelope || type === "error") {
		const incompleteReason =
			failureState === "incomplete" &&
			typeof chunk.response?.incomplete_details?.reason === "string"
				? chunk.response.incomplete_details.reason.trim() || undefined
				: undefined;
		const code = responseError?.code ?? envelope?.code;
		const statusCode = responseError?.statusCode ?? envelope?.statusCode;
		const flatError =
			payload.error && typeof payload.error === "object" && !Array.isArray(payload.error)
				? (payload.error as Record<string, unknown>)
				: undefined;
		const policyCode = [
			responseError?.code,
			envelope?.code,
			chunk.response?.error?.code,
			chunk.response?.error?.type,
			flatError?.code,
			flatError?.type,
			incompleteReason,
		]
			.map((candidate) =>
				typeof candidate === "string" ? normalizePolicyViolationCode(candidate) : null,
			)
			.find((candidate) => candidate != null);
		// Policy blocks and other non-transient codes must not become completion-limit
		// continuations. Incomplete reasons may override only transient codes/statuses;
		// classification here uses neither prose nor user-configured retry overrides.
		const preferIncompleteReason =
			!code || classifyInvalidState(code, undefined, { statusCode }, []).category === "transient";
		const reason =
			policyCode ??
			(preferIncompleteReason ? (incompleteReason ?? code) : code) ??
			(failureState === "incomplete" ? "unknown" : "api_error");
		const message =
			responseError?.message ??
			envelope?.message ??
			(failureState === "incomplete"
				? `Response incomplete: ${reason}`
				: failureState === "failed"
					? "Response failed"
					: "Unknown API error");
		results.push({
			invalidState: {
				reason,
				message,
				diagnostics: parseErrorDiagnostics(
					{
						...payload,
						...response,
						error: response?.error ?? payload.error,
						statusCode,
						code,
						reason,
						message,
					},
					{
						source: response?.diagnostics || payload.diagnostics ? "gateway" : "provider",
						phase: failureState ? `response_${failureState}` : "sse_error",
						reason,
						message,
					},
				),
			},
		});
		// Usage is retained, but never finalize pending tools or a successful chain.
		return results;
	}

	// ── Response created: capture response ID for previous_response_id chaining ──
	if (type === "response.created" && chunk.response?.id) {
		logger.debug("Responses API response created", { responseId: chunk.response.id });
		results.push({ responseId: chunk.response.id });
		return results;
	}

	let contentState = responsesContentState.get(toolAccum);
	if (!contentState) {
		contentState = { textLanes: new Map(), items: new Map(), refusalSent: { chars: 0 } };
		responsesContentState.set(toolAccum, contentState);
	}
	const { textLanes, items, refusalSent } = contentState;
	const itemId = chunk.item_id ?? chunk.item?.id;
	const indexAlias = chunk.output_index == null ? undefined : `index:${chunk.output_index}`;
	const idAlias = typeof itemId === "string" ? `id:${itemId}` : undefined;
	const identity = (idAlias ? items.get(idAlias) : undefined) ??
		(indexAlias ? items.get(indexAlias) : undefined) ?? {
			key: chunk.output_index ?? itemId ?? "unknown",
			outputIndex: chunk.output_index,
		};
	if (chunk.output_index != null) identity.outputIndex = chunk.output_index;
	if (indexAlias) items.set(indexAlias, identity);
	if (idAlias) items.set(idAlias, identity);
	chunk = {
		...chunk,
		_contentItemKey: identity.key,
		output_index: chunk.output_index ?? identity.outputIndex,
	};
	// A refusal is the assistant's answer in the model's own words, so it takes the text lane.
	// Its stop reason tells callers that need a real result (summaries, replays) to reject it.
	const emitText = (
		partChunk: ResponsesAPIChunk,
		text: string,
		delta: boolean,
		refusal = false,
	) => {
		const blockId = responsesBlockId(partChunk, "text");
		const lane = textLanes.get(blockId) ?? { outputIndex: partChunk.output_index, length: 0 };
		textLanes.set(blockId, lane);
		const suffix = delta ? text : text.slice(lane.length);
		if (suffix && !lane.completed) {
			lane.length += suffix.length;
			const shown = refusal ? boundRefusal(refusalSent, suffix) : suffix;
			if (!shown) return;
			results.push({
				text: shown,
				textOutputIndex: partChunk.output_index,
				textBlockId: blockId,
				...(refusal && { stopReason: "refusal" }),
			});
		}
	};
	const textBoundary = (partChunk: ResponsesAPIChunk, phase: "checkpoint" | "complete") => {
		const blockId = responsesBlockId(partChunk, "text");
		const lane = textLanes.get(blockId) ?? { outputIndex: partChunk.output_index, length: 0 };
		if (lane.completed) return;
		textLanes.set(blockId, lane);
		if (phase === "complete") lane.completed = true;
		results.push({
			contentBoundary: { kind: "text", phase, blockId, outputIndex: partChunk.output_index },
		});
	};

	// ── Text streaming ──
	if (
		(type === "response.output_text.delta" || type === "response.refusal.delta") &&
		typeof chunk.delta === "string"
	) {
		emitText(chunk, chunk.delta, true, type === "response.refusal.delta");
		return results;
	}
	if (
		type === "response.output_text.done" ||
		type === "response.refusal.done" ||
		type === "response.content_part.done"
	) {
		const refusal = type === "response.refusal.done" || chunk.part?.type === "refusal";
		if (type === "response.content_part.done" && !refusal && chunk.part?.type !== "output_text")
			return results;
		const text = refusal
			? (chunk.refusal ?? chunk.part?.refusal)
			: (chunk.text ?? chunk.part?.text);
		if (typeof text === "string") emitText(chunk, text, false, refusal);
		const citations = collectAssistantItemCitations({ content: [chunk.part] }, chunk.output_index);
		if (citations.length)
			results.push({
				textCitations: citations,
				textBlockId: responsesBlockId(chunk, "text"),
				textOutputIndex: chunk.output_index,
			});
		// output_item.done carries the final annotations: keep the native item open until then.
		textBoundary(chunk, "checkpoint");
		return results;
	}

	// ── Text citations: streamed annotations ──
	// Native web search reports sources out-of-band instead of (only) as inline
	// markers. Surfacing them structurally is what keeps `citeturn…` control
	// markers out of the visible text.
	if (type === "response.output_text.annotation.added") {
		const citation = parseResponsesAnnotation(chunk.annotation, chunk.output_index);
		if (citation)
			results.push({
				textCitations: [citation],
				textBlockId: responsesBlockId(chunk, "text"),
				textOutputIndex: chunk.output_index,
			});
		return results;
	}

	// ── Assistant message items ──
	// Responses API surfaces assistant messages as output items with stable item ids.
	// Capture the id so higher layers can persist and replay it as the official
	// message item id instead of synthesizing a local UUID.
	if (
		(type === "response.output_item.added" || type === "response.output_item.done") &&
		((chunk.item?.type === "message" && chunk.item.role === "assistant") ||
			chunk.item?.type === "output_text" ||
			chunk.item?.type === "text")
	) {
		if (chunk.item.type === "message" && chunk.item.id) results.push({ messageId: chunk.item.id });
		if (type === "response.output_item.done") {
			const parts = chunk.item.type === "message" ? (chunk.item.content ?? []) : [chunk.item];
			for (const [contentIndex, part] of parts.entries()) {
				const refusal = part?.type === "refusal";
				if (!refusal && part?.type !== "output_text" && part?.type !== "text") continue;
				const partChunk = { ...chunk, content_index: contentIndex };
				if (textLanes.get(responsesBlockId(partChunk, "text"))?.completed) continue;
				const text = refusal ? part.refusal : part.text;
				if (typeof text === "string") emitText(partChunk, text, false, refusal);
				const citations = collectAssistantItemCitations({ content: [part] }, chunk.output_index);
				if (citations.length)
					results.push({
						textCitations: citations,
						textBlockId: responsesBlockId(partChunk, "text"),
						textOutputIndex: chunk.output_index,
					});
				textBoundary(partChunk, "complete");
			}
			// Some relays omit content on item.done; finalize already-observed lanes too.
			for (const [blockId, lane] of textLanes) {
				if (
					!lane.completed &&
					chunk.output_index != null &&
					lane.outputIndex === chunk.output_index
				) {
					lane.completed = true;
					results.push({
						contentBoundary: {
							kind: "text",
							phase: "complete",
							blockId,
							outputIndex: lane.outputIndex,
						},
					});
				}
			}
		}
		return results;
	}

	// ── Web search: output_item.added (type=web_search_call) ──
	if (type === "response.output_item.added" && chunk.item?.type === "web_search_call") {
		const id = chunk.item.id ?? "";
		logger.debug("Responses API web search started", { id, outputIndex: chunk.output_index });
		results.push({
			webSearch: {
				id,
				status: "in_progress",
				outputIndex: chunk.output_index,
			},
		});
		return results;
	}

	// ── Web search: lifecycle events ──
	if (type === "response.web_search_call.in_progress") {
		results.push({
			webSearch: {
				id: chunk.item_id ?? "",
				status: "in_progress",
				outputIndex: chunk.output_index,
			},
		});
		return results;
	}
	if (type === "response.web_search_call.searching") {
		results.push({
			webSearch: {
				id: chunk.item_id ?? "",
				status: "searching",
				outputIndex: chunk.output_index,
			},
		});
		return results;
	}
	if (type === "response.web_search_call.completed") {
		results.push({
			webSearch: {
				id: chunk.item_id ?? "",
				status: "completed",
				outputIndex: chunk.output_index,
			},
		});
		return results;
	}

	// ── Web search: output_item.done (type=web_search_call) — final result with query ──
	if (type === "response.output_item.done" && chunk.item?.type === "web_search_call") {
		const action = chunk.item.action;
		results.push({
			webSearch: {
				id: chunk.item.id ?? "",
				status: "completed",
				query: action?.query,
				queries: action?.queries,
				outputIndex: chunk.output_index,
				final: true,
				action: action ?? undefined,
			},
		});
		return results;
	}

	// ── Image generation: output_item.added (type=image_generation_call) ──
	if (type === "response.output_item.added" && chunk.item?.type === "image_generation_call") {
		const id = chunk.item.id ?? "";
		logger.debug("Responses API image generation started", { id, outputIndex: chunk.output_index });
		results.push({
			imageGeneration: {
				id,
				status: "in_progress",
				outputIndex: chunk.output_index,
			},
		});
		return results;
	}

	const imageLifecycleError = parseUpstreamErrorEnvelope(
		chunk.item && typeof chunk.item === "object" ? chunk.item : payload,
	);
	const imageStatus = (raw: unknown): string => {
		if (typeof raw !== "string") return imageLifecycleError ? "failed" : "in_progress";
		const normalized = raw.trim().toLowerCase();
		if (normalized === "canceled" || normalized === "cancelled") return "cancelled";
		if (normalized === "failed" || normalized === "incomplete") return normalized;
		return raw;
	};
	const imageDiagnostics = imageLifecycleError
		? parseErrorDiagnostics(
				{
					error: {
						message: redactSecretPatterns(imageLifecycleError.message),
						code: imageLifecycleError.code,
					},
				},
				{ source: "provider", phase: "image_generation" },
			)
		: undefined;
	const imageErrorFields = imageLifecycleError
		? {
				error: imageDiagnostics?.message,
				...(imageDiagnostics?.code ? { errorCode: imageDiagnostics.code } : {}),
			}
		: {};

	// ── Image generation: lifecycle events ──
	if (
		imageLifecycle &&
		(type === "response.image_generation_call.in_progress" ||
			type === "response.image_generation_call.failed" ||
			type === "response.image_generation_call.cancelled" ||
			type === "response.image_generation_call.canceled" ||
			type === "response.image_generation_call.incomplete")
	) {
		results.push({
			imageGeneration: {
				id: chunk.item_id ?? "",
				status: imageStatus(type.slice("response.image_generation_call.".length)),
				outputIndex: chunk.output_index,
				...imageErrorFields,
			},
		});
		return results;
	}
	if (type === "response.image_generation_call.generating") {
		results.push({
			imageGeneration: {
				id: chunk.item_id ?? "",
				status: imageStatus(imageLifecycleError ? "failed" : "generating"),
				outputIndex: chunk.output_index,
				...imageErrorFields,
			},
		});
		return results;
	}
	if (type === "response.image_generation_call.partial_image") {
		results.push({
			imageGeneration: {
				id: chunk.item_id ?? "",
				status: imageStatus(imageLifecycleError ? "failed" : "generating"),
				outputIndex: chunk.output_index,
				partialImageIndex: chunk.partial_image_index,
				partialImageB64: chunk.partial_image_b64,
				...imageErrorFields,
			},
		});
		return results;
	}
	if (type === "response.image_generation_call.completed") {
		results.push({
			imageGeneration: {
				id: chunk.item_id ?? "",
				status: imageStatus(imageLifecycleError ? "failed" : "completed"),
				outputIndex: chunk.output_index,
				// The SDK documents this event as terminal: the final image is available,
				// but its bytes live on output_item.done / response.output, not here.
				final: true,
				...imageErrorFields,
			},
		});
		return results;
	}

	// ── Image generation: output_item.done (type=image_generation_call) — final result ──
	if (type === "response.output_item.done" && chunk.item?.type === "image_generation_call") {
		const itemError = parseUpstreamErrorEnvelope(chunk.item);
		const rawStatus = imageStatus(chunk.item.status ?? "completed");
		const itemStatus =
			itemError && rawStatus !== "cancelled" && rawStatus !== "incomplete" ? "failed" : rawStatus;
		const itemResult = typeof chunk.item.result === "string" ? chunk.item.result : undefined;
		results.push({
			imageGeneration: {
				id: chunk.item.id ?? "",
				status: itemStatus,
				revisedPrompt: chunk.item.revised_prompt ?? undefined,
				...(itemResult ? { result: itemResult } : {}),
				outputIndex: chunk.output_index,
				final: true,
				...imageErrorFields,
			},
		});
		return results;
	}

	// ── Reasoning: output_item.added (type=reasoning) ──
	// Track the reasoning item's id and encrypted_content for continuation.
	if (type === "response.output_item.added" && chunk.item?.type === "reasoning") {
		const idx = chunk.output_index ?? -(reasoningAccum.size + 1);
		reasoningAccum.set(idx, {
			itemId: chunk.item.id ?? "",
			encryptedContent: chunk.item.encrypted_content ?? null,
			emittedText: "",
		});
		results.push({
			contentBoundary: {
				kind: "reasoning",
				phase: "start",
				blockId: responsesBlockId(chunk, "reasoning"),
				outputIndex: chunk.output_index,
			},
		});
		return results;
	}

	// ── Reasoning: output_item.done (type=reasoning) ──
	// Keep replay materials independent of display text; a later response.output
	// may enrich an already completed item without emitting its text twice.
	if (type === "response.output_item.done" && chunk.item?.type === "reasoning") {
		const itemChunk = { ...chunk, item_id: chunk.item.id ?? chunk.item_id };
		let acc = resolveReasoningAccum(itemChunk, reasoningAccum);
		if (!acc) {
			acc = { itemId: chunk.item.id ?? "", emittedText: "" };
			reasoningAccum.set(chunk.output_index ?? -(reasoningAccum.size + 1), acc);
		}
		const completed = acc.completed;
		if (!completed) {
			// A done-only item is legal on relays. Recover each part independently.
			for (const [summaryIndex, part] of (chunk.item.summary ?? []).entries()) {
				if (typeof part?.text === "string" && part.text) {
					pushReasoningTextEvent(
						results,
						{ ...itemChunk, summary_index: summaryIndex },
						reasoningAccum,
						part.text,
						{ emitOnlyIfAccumulatorEmpty: true },
					);
				}
			}
			for (const [contentIndex, part] of (chunk.item.content ?? []).entries()) {
				if (part?.type === "reasoning_text" && typeof part.text === "string") {
					pushReasoningTextEvent(
						results,
						{ ...itemChunk, type: "response.reasoning_text.done", content_index: contentIndex },
						reasoningAccum,
						part.text,
						{ emitOnlyIfAccumulatorEmpty: true },
					);
				}
			}
		}
		const metadata = responsesReasoningSnapshot(acc, chunk.item);
		if (completed && JSON.stringify(metadata) === JSON.stringify(acc.replayMetadata))
			return results;
		acc.replayMetadata = metadata;
		acc.encryptedContent = metadata.reasoningEncryptedContent;
		acc.completed = true;
		results.push({
			reasoningMetadata: { openai: metadata },
			reasoningBlockId: responsesBlockId(itemChunk, "reasoning"),
			reasoningOutputIndex: chunk.output_index,
		});
		if (!completed) {
			results.push({
				contentBoundary: {
					kind: "reasoning",
					phase: "complete",
					blockId: responsesBlockId(itemChunk, "reasoning"),
					outputIndex: chunk.output_index,
				},
			});
		}
		return results;
	}

	// ── Reasoning content ──
	// Responses API may stream either a summary (`reasoning_summary_text.delta`)
	// or raw reasoning text (`reasoning_text.delta`). The latter has no summary,
	// but it should still be shown immediately instead of waiting until a later
	// block_complete/tool call causes the persisted message to appear.
	if (
		(type === "response.reasoning_summary_text.delta" ||
			type === "response.reasoning_text.delta") &&
		typeof chunk.delta === "string"
	) {
		pushReasoningTextEvent(results, chunk, reasoningAccum, chunk.delta, {
			appendToAccumulator: true,
		});
		return results;
	}

	if (
		type === "response.reasoning_summary_text.done" ||
		type === "response.reasoning_text.done" ||
		type === "response.reasoning_summary_part.done"
	) {
		const text = chunk.text ?? chunk.part?.text;
		const initial = resolveReasoningAccum(chunk, reasoningAccum);
		const index = chunk.summary_index;
		const seen = index === undefined ? undefined : initial?.summaryParts?.get(index);
		if (typeof text === "string") {
			pushReasoningTextEvent(results, chunk, reasoningAccum, text, {
				emitOnlyIfAccumulatorEmpty: true,
			});
		}
		const acc = resolveReasoningAccum(chunk, reasoningAccum);
		let reasoningSummaryEnd: number | undefined;
		if (
			type !== "response.reasoning_text.done" &&
			typeof index === "number" &&
			Number.isSafeInteger(index) &&
			index >= 0 &&
			acc?.textFormat === "summary_text" &&
			acc.summaryParts?.get(index) &&
			(typeof text !== "string" || !seen || text === seen)
		) {
			acc.sealedSummaryParts ??= new Set();
			acc.sealedSummaryParts.add(index);
			if (acc.summaryParts.size === acc.sealedSummaryParts.size)
				reasoningSummaryEnd = acc.emittedText?.length;
		}
		// A summary is not an independently replayable reasoning item. Final
		// encrypted_content arrives only on output_item.done.
		results.push({
			contentBoundary: {
				kind: "reasoning",
				phase: "checkpoint",
				blockId: responsesBlockId(chunk, "reasoning"),
				outputIndex: chunk.output_index,
				...(reasoningSummaryEnd ? { reasoningSummaryEnd } : {}),
			},
		});
		return results;
	}

	// ── Function call: output_item.added ──
	// { type, output_index, item: { type: "function_call", id, call_id, name, arguments } }
	if (type === "response.output_item.added" && chunk.item?.type === "function_call") {
		const idx = chunk.output_index;
		const callId = chunk.item.call_id;
		const name = chunk.item.name;
		if (idx != null && callId && name) {
			const existing = toolAccum.get(idx);
			if (existing) {
				if (existing.callId === callId) {
					logger.warn("Ignoring duplicate Responses API tool call start event", {
						outputIndex: idx,
						callId,
						toolName: name,
					});
					return results;
				}
				logger.warn("Responses API output_index reused for different tool call", {
					outputIndex: idx,
					previousCallId: existing.callId,
					callId,
					toolName: name,
				});
			}
			const inputStream = new ToolInputStream();
			const initialInput =
				typeof chunk.item.arguments === "string" ? chunk.item.arguments : undefined;
			if (initialInput) inputStream.feed(initialInput);
			const initialComplete = inputStream.hasCompleteInput();
			toolAccum.set(idx, { callId, name, inputStream, emitted: initialComplete, outputIndex: idx });
			logger.debug("Responses API tool call started", { outputIndex: idx, callId, toolName: name });
			results.push({
				toolUseChunk: {
					toolUseId: callId,
					name,
					input: initialInput,
					stop: initialComplete,
					outputIndex: idx,
				},
				_responsesApi: true,
			});
			return results;
		}
	}

	// ── Function call: arguments delta ──
	// { type, item_id, output_index, delta: "..." }
	// NOTE: This event does NOT have item.call_id — use output_index to find the accumulator.
	if (type === "response.function_call_arguments.delta" && typeof chunk.delta === "string") {
		const idx = chunk.output_index;
		const acc = idx != null ? toolAccum.get(idx) : undefined;
		if (acc && !acc.emitted) {
			toolInputStreamFor(acc).feed(chunk.delta);
			results.push({
				toolUseChunk: {
					toolUseId: acc.callId,
					name: acc.name,
					input: chunk.delta,
					stop: false,
					outputIndex: idx,
				},
			});
			// Early completion if args form valid JSON
			if (toolInputStreamFor(acc).hasCompleteInput()) {
				results.push({
					toolUseChunk: {
						toolUseId: acc.callId,
						name: acc.name,
						stop: true,
						outputIndex: acc.outputIndex,
					},
				});
				acc.emitted = true;
			}
			return results;
		}
	}

	// ── Function call: arguments done ──
	// Some API versions send this; use output_index to find accumulator.
	if (type === "response.function_call_arguments.done") {
		const idx = chunk.output_index;
		const acc = idx != null ? toolAccum.get(idx) : undefined;
		if (acc && !acc.emitted) {
			const snapshot = finalToolInput(acc, chunk.arguments ?? chunk.item?.arguments);
			acc.emitted = true;
			results.push({
				toolUseChunk: {
					toolUseId: acc.callId,
					name: acc.name,
					stop: true,
					...snapshot,
					outputIndex: acc.outputIndex,
				},
			});
			return results;
		}
	}

	// ── Output item done (finalizes function_call) ──
	// { type, output_index, item: { type: "function_call", id, call_id, name, arguments, status: "completed" } }
	if (type === "response.output_item.done" && chunk.item?.type === "function_call") {
		const idx = chunk.output_index;
		let acc = idx != null ? toolAccum.get(idx) : undefined;
		// Some relays publish only the completed item / response.output snapshot.
		if (!acc && idx != null && chunk.item.call_id && chunk.item.name) {
			acc = {
				callId: chunk.item.call_id,
				name: chunk.item.name,
				inputStream: new ToolInputStream(),
				emitted: false,
				outputIndex: idx,
			};
			toolAccum.set(idx, acc);
		}
		if (acc && !acc.emitted) {
			const snapshot = finalToolInput(acc, chunk.item.arguments);
			acc.emitted = true;
			results.push({
				toolUseChunk: {
					toolUseId: acc.callId,
					name: acc.name,
					stop: true,
					...snapshot,
					outputIndex: acc.outputIndex,
				},
			});
			return results;
		}
	}

	// ── Response completed ──
	if (type === "response.completed") {
		// Some relays only attach final annotations/credentials to response.output.
		// Recover those before completing any still-open lanes. Item completion is
		// idempotent, so a normal stream's already-finalized content is not replayed.
		if (Array.isArray(chunk.response?.output)) {
			for (const [outputIndex, item] of chunk.response.output.entries()) {
				results.push(
					...parseResponsesAPIEvent(
						{ type: "response.output_item.done", output_index: outputIndex, item },
						toolAccum,
						reasoningAccum,
					),
				);
			}
		}
		// Some relays finish after reasoning deltas/done without including output items.
		for (const [outputIndex, acc] of reasoningAccum) {
			if (acc.completed) continue;
			results.push(
				...parseResponsesAPIEvent(
					{
						type: "response.output_item.done",
						output_index: outputIndex >= 0 ? outputIndex : undefined,
						item: { type: "reasoning", id: acc.itemId },
					},
					toolAccum,
					reasoningAccum,
				),
			);
		}
		// Legacy relays may omit output_item.done but still send text.done.
		for (const [blockId, lane] of textLanes) {
			if (!lane.completed) {
				lane.completed = true;
				results.push({
					contentBoundary: {
						kind: "text",
						phase: "complete",
						blockId,
						outputIndex: lane.outputIndex,
					},
				});
			}
		}
		for (const [, acc] of toolAccum) {
			if (!acc.emitted) {
				results.push({
					toolUseChunk: {
						toolUseId: acc.callId,
						name: acc.name,
						stop: true,
						outputIndex: acc.outputIndex,
					},
				});
				acc.emitted = true;
			}
		}
		// Note: usage is already extracted at the top of this function
		return results;
	}

	return results;
}

// === SSE stream parser ===

/**
 * Tool call accumulator entry.
 * `emitted` tracks whether a toolUseChunk with stop=true has already been
 * yielded for this tool call (via the incremental scanner early-emit path).
 */
interface ToolAccumEntry {
	outputIndex?: number;
	id: string;
	name: string;
	args?: string;
	inputStream?: ToolInputStream;
	/** Chat identities must reach the loop in index order, even if names arrive late. */
	announced?: boolean;
	emitted: boolean;
}

function emitChatToolInput(
	results: ParsedStreamEvent[],
	acc: ToolAccumEntry,
	input: string | undefined,
): void {
	if (!input) return;
	const { id: toolUseId, name, outputIndex } = acc;
	results.push({ toolUseChunk: { toolUseId, name, input, stop: false } });
	if (toolInputStreamFor(acc).hasCompleteInput()) {
		results.push({ toolUseChunk: { toolUseId, name, stop: true, outputIndex } });
		acc.emitted = true;
	}
}
async function* parseSSEStream(
	body: ReadableStream<Uint8Array>,
	emitStopReason = false,
): AsyncGenerator<ParsedStreamEvent> {
	const decoder = new TextDecoder();
	let buffer = "";
	// Accumulate tool call chunks by index
	const toolAccum = new Map<number, ToolAccumEntry>();
	const refusalSent = { chars: 0 };
	let lineCount = 0;
	// Track SSE event: type for gateway-injected events
	let currentEventType = "";

	const reader = body.getReader();
	try {
		while (true) {
			const { done, value } = await readWithTimeout(reader);
			if (done) break;
			buffer += decoder.decode(value, { stream: true });

			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";

			for (const line of lines) {
				// Track SSE event: lines for gateway-injected events
				if (line.startsWith("event:")) {
					currentEventType = line.slice(6).trim();
					continue;
				}
				// Log first few SSE lines for debugging
				if (lineCount < 5 && line.trim() && line.startsWith("data: ")) {
					logger.debug("OpenAI SSE line", {
						lineIndex: lineCount,
						preview: line.slice(0, 300),
					});
				}
				lineCount++;
				const events = parseSSELine(line, toolAccum, refusalSent, currentEventType, emitStopReason);
				currentEventType = "";
				for (const evt of events) {
					yield evt;
				}
			}
		}
		// Process any remaining data in the buffer after stream ends
		if (buffer.trim()) {
			const events = parseSSELine(buffer, toolAccum, refusalSent, currentEventType, emitStopReason);
			for (const evt of events) {
				yield evt;
			}
		}
		// Flush any remaining accumulated tool calls that weren't emitted
		// (e.g. stream ended without a finish_reason chunk)
		const remaining = flushToolAccum(toolAccum);
		if (remaining) yield remaining;
	} finally {
		reader.releaseLock();
	}
}

/** Drain un-emitted tool calls from the accumulator into a ParsedStreamEvent. */
function flushToolAccum(toolAccum: Map<number, ToolAccumEntry>): ParsedStreamEvent | null {
	const toolUses: AgentToolUse[] = [];
	for (const [, acc] of toolAccum) {
		if (acc.emitted) continue; // already yielded via toolUseChunk
		if (!acc.id) {
			logger.error("OpenAI tool call missing ID from stream", { toolName: acc.name });
			continue;
		}
		const inputStream = toolInputStreamFor(acc);
		// EOF without a native completion is not equivalent to an explicit empty call.
		const input = inputStream.totalChars === 0 ? { _raw: "" } : inputStream.finish();
		if (input != null && typeof input === "object" && "_raw" in input) {
			logger.warn("Failed to parse OpenAI tool arguments", {
				toolName: acc.name,
				argsLength: inputStream.totalChars,
			});
		}
		toolUses.push({
			toolUseId: acc.id,
			name: acc.name,
			input,
			outputIndex: acc.outputIndex,
		});
	}
	toolAccum.clear();
	return toolUses.length > 0 ? { toolUses } : null;
}

function parseSSELine(
	line: string,
	toolAccum: Map<number, ToolAccumEntry>,
	refusalSent: { chars: number },
	eventType?: string,
	emitStopReason = false,
): ParsedStreamEvent[] {
	const trimmed = line.trim();
	if (!trimmed.startsWith("data:")) return [];
	const payload = trimmed.slice(5).trimStart();
	if (payload === "[DONE]") return emitStopReason ? [{ stopReason: "stop" }] : [];

	let data: Record<string, unknown>;
	try {
		data = JSON.parse(payload);
	} catch {
		return [];
	}

	// Gateway-injected events: check SSE event: type first, then data-embedded type
	if (eventType && isGatewayEventType(eventType)) {
		const gwEvt = parseGatewaySSEEvent(eventType, data);
		return gwEvt ? [gwEvt] : [];
	}
	const gwEvt = parseGatewayDataEvent(data);
	if (gwEvt) return [gwEvt];

	const chunk = data as OAIStreamChunk;

	// Handle error objects embedded in stream chunks
	// (some providers send errors as {error: {message, type, code}} inside the SSE stream)
	if (chunk.error) {
		// `chunk.error.message` is absent when the payload used `detail`/`description`, or
		// when `error` is itself the message string. Recovering the real text matters more
		// than the shape it arrived in — the placeholder below tells the user nothing.
		const envelope = parseUpstreamErrorEnvelope(data);
		const msg = chunk.error.message || envelope?.message || "Unknown OpenAI API error";
		const reason = String(chunk.error.code ?? chunk.error.type ?? envelope?.code ?? "api_error");
		const statusCode =
			chunk.error.statusCode ??
			chunk.error.status_code ??
			(typeof chunk.error.code === "number" ? chunk.error.code : undefined);
		return [
			{
				invalidState: {
					reason,
					message: msg,
					diagnostics: parseErrorDiagnostics(
						{ ...data, statusCode, message: msg },
						{
							source: data.diagnostics ? "gateway" : "provider",
							phase: "sse_error",
							reason,
							message: msg,
						},
					),
				},
			},
		];
	}

	// Usage-only chunk (sent when stream_options.include_usage is true).
	// This arrives as a separate chunk with no choices.
	// Convert to usage event for context window tracking.
	if (chunk.usage && (!chunk.choices || chunk.choices.length === 0)) {
		const promptTokens = chunk.usage.prompt_tokens;
		logger.debug("OpenAI usage-only chunk", {
			hasPromptTokens: promptTokens != null,
			usage: chunk.usage,
		});
		return [{ usage: openAIUsageToParsedUsage(chunk.usage, toolAccum) }];
	}

	// ── Responses API: function call start (item with call_id + name) ──
	// Some gateways (e.g. Codex-compatible proxies) wrap the OpenAI Responses API
	// in a Chat Completions–like SSE envelope. Tool calls arrive as:
	//   { item: { call_id, name, status: "in_progress" }, ... }
	// followed by argument deltas as:
	//   { delta: "<json-fragment>", id: "fc_..." }
	// and completion as:
	//   { item: { call_id, status: "completed" } }
	if (chunk.item?.call_id && chunk.item?.name && chunk.item?.status === "in_progress") {
		const id = chunk.item.call_id;
		const name = chunk.item.name;
		// Use a fixed index slot (keyed by call_id hash) since Responses API doesn't use index
		const idx = responsesApiSlot(id, toolAccum);
		if (!toolAccum.has(idx)) {
			toolAccum.set(idx, {
				id,
				name,
				args: chunk.item.arguments ?? "",
				emitted: false,
				outputIndex: chunk.output_index,
			});
			logger.debug("OpenAI Responses API tool call started", { callId: id, toolName: name });
			return [
				{
					toolUseChunk: {
						toolUseId: id,
						name,
						input: chunk.item.arguments,
						stop: false,
						outputIndex: chunk.output_index,
					},
					_responsesApi: true,
				},
			];
		}
		return [];
	}

	// ── Responses API: function call argument delta ──
	// Identified by: top-level `delta` string + `id` starting with "fc_"
	if (typeof chunk.delta === "string" && chunk.id?.startsWith("fc_")) {
		// Find the active (non-emitted) tool call accumulator
		const acc = findActiveResponsesAcc(toolAccum);
		if (acc && !acc.emitted) {
			toolInputStreamFor(acc).feed(chunk.delta);
			const results: ParsedStreamEvent[] = [
				{
					toolUseChunk: {
						toolUseId: acc.id,
						name: acc.name,
						input: chunk.delta,
						stop: false,
						outputIndex: acc.outputIndex,
					},
				},
			];
			if (toolInputStreamFor(acc).hasCompleteInput()) {
				results.push({
					toolUseChunk: {
						toolUseId: acc.id,
						name: acc.name,
						stop: true,
						outputIndex: acc.outputIndex,
					},
				});
				acc.emitted = true;
			}
			return results;
		}
		return [];
	}

	// ── Responses API: function call completed ──
	if (chunk.item?.call_id && chunk.item?.status === "completed") {
		const completed = completeCompatibleTool(chunk.item, chunk.output_index, toolAccum);
		return completed ? [completed] : [];
	}

	// ── Responses API: response completed ──
	if (chunk.response?.status === "completed") {
		// Flush any remaining un-emitted tool calls
		const results: ParsedStreamEvent[] = [];
		if (Array.isArray(chunk.response.output)) {
			for (const [index, item] of chunk.response.output.entries()) {
				if (!item || typeof item !== "object") continue;
				const completed = completeCompatibleTool(item, index, toolAccum);
				if (completed) results.push(completed);
			}
		}
		for (const [, acc] of toolAccum) {
			if (!acc.emitted) {
				results.push({
					toolUseChunk: {
						toolUseId: acc.id,
						name: acc.name,
						stop: true,
						outputIndex: acc.outputIndex,
					},
				});
				acc.emitted = true;
			}
		}
		if (emitStopReason) results.push({ stopReason: "completed" });
		return results;
	}

	// ── Standard Chat Completions format below ──

	const choice = chunk.choices?.[0];
	if (!choice) return [];

	const delta = choice.delta;
	const results: ParsedStreamEvent[] = [];
	if (chunk.usage) {
		results.push({ usage: openAIUsageToParsedUsage(chunk.usage, toolAccum) });
	}
	const result: ParsedStreamEvent = {};

	// A chunk may contain all three lanes. Publish content before any tool can
	// start executing, and keep reasoning before visible text within the chunk.
	// Relay compatibility layers disagree on the reasoning field name: DeepSeek/QwQ
	// emit `reasoning_content`, while OpenRouter-style layers emit only `reasoning`.
	// Reading just one silently drops the other's thinking stream, so accept both;
	// a non-empty `reasoning_content` wins when a relay happens to send both.
	// Some relays put the full thinking text on the final `message` instead of
	// streaming it through `delta`. Prefer a non-empty delta, then that snapshot,
	// so the next request can pass the original reasoning_content back.
	// gateway-specific fields
	const deltaAny = delta as any;
	// gateway-specific fields
	const messageAny = (choice as { message?: any }).message;
	const reasoning: unknown =
		deltaAny?.reasoning_content ||
		deltaAny?.reasoning ||
		messageAny?.reasoning_content ||
		messageAny?.reasoning;
	if (typeof reasoning === "string" && reasoning) results.push({ reasoning });
	if (delta?.content) results.push({ text: delta.content });
	// The final `message` snapshot only fills in what the deltas did not carry.
	const refused = delta?.refusal || messageAny?.refusal?.slice?.(refusalSent.chars);
	if (typeof refused === "string" && refused) {
		const text = boundRefusal(refusalSent, refused);
		if (text) results.push({ text, stopReason: "refusal" });
	}

	for (const tc of delta?.tool_calls ?? []) {
		const idx = tc.index;
		let acc = toolAccum.get(idx);
		if (!acc) {
			acc = { id: "", name: "", announced: false, emitted: false };
			toolAccum.set(idx, acc);
		}
		if (acc.emitted) continue;
		acc.id ||= tc.id ?? "";
		acc.name ||= tc.function?.name ?? "";
		acc.outputIndex ??= chunk.output_index;
		const input = tc.function?.arguments;
		if (input) toolInputStreamFor(acc).feed(input);
		if (acc.announced) {
			emitChatToolInput(results, acc, input);
			continue;
		}

		// The loop can only order calls it has seen. Release the ready prefix as
		// soon as identities are known; arguments may still stream independently.
		if (idx > 0 && !toolAccum.get(idx - 1)?.announced) continue;
		for (let index = idx; ; index++) {
			const next = toolAccum.get(index);
			if (!next?.id || !next.name || next.announced) break;
			next.announced = true;
			const { id: toolUseId, name, outputIndex } = next;
			logger.debug("OpenAI tool call started", { toolCallId: toolUseId, toolName: name, index });
			results.push({ toolUseChunk: { toolUseId, name, stop: false, outputIndex } });
			emitChatToolInput(results, next, next.inputStream?.materializeRaw());
		}
	}

	// On any finish_reason, finalize
	if (choice.finish_reason) {
		if (emitStopReason) result.stopReason = choice.finish_reason;
		logger.debug("OpenAI stream finish", {
			finishReason: choice.finish_reason,
			accumulatedToolCalls: toolAccum.size,
		});
		// Emit stop for any tool calls that haven't been early-emitted yet. One that never
		// got a name goes out with its id only, which the loop reports as a nameless call;
		// one without an id is logged and dropped by flushToolAccum below.
		for (const [, acc] of toolAccum) {
			if (!acc.emitted && acc.id) {
				results.push({
					toolUseChunk: {
						toolUseId: acc.id,
						name: acc.name,
						stop: true,
						outputIndex: acc.outputIndex,
						// A missing earlier identity may have held back this entire call.
						finalInput:
							acc.announced === false && acc.name ? acc.inputStream?.materializeRaw() : undefined,
					},
				});
				acc.emitted = true;
			}
		}

		// Also emit as flat toolUses for consumers that don't handle toolUseChunk
		const flushed = flushToolAccum(toolAccum);
		if (flushed) {
			Object.assign(result, flushed);
		}

		// Map non-normal finish reasons to invalidState
		switch (choice.finish_reason) {
			case "stop":
			case "tool_calls":
				// Normal completion — no action needed
				break;
			case "length": {
				const message = "Response truncated: model reached maximum token limit.";
				result.invalidState = {
					reason: "max_tokens",
					message,
					diagnostics: parseErrorDiagnostics(
						{ reason: "max_tokens", message },
						{ source: "provider", phase: "finish_reason", reason: "max_tokens", message },
					),
				};
				break;
			}
			case "content_filter": {
				const message = "Response blocked by content filter.";
				result.invalidState = {
					reason: "content_filter",
					message,
					diagnostics: parseErrorDiagnostics(
						{ reason: "content_filter", message },
						{ source: "provider", phase: "finish_reason", reason: "content_filter", message },
					),
				};
				break;
			}
			case "model_context_window_exceeded": {
				const message = "The model has reached its context window limit.";
				result.invalidState = {
					reason: "model_context_window_exceeded",
					message,
					diagnostics: parseErrorDiagnostics(
						{ reason: "model_context_window_exceeded", message },
						{
							source: "provider",
							phase: "finish_reason",
							reason: "model_context_window_exceeded",
							message,
						},
					),
				};
				break;
			}
			default:
				logger.warn("Unknown OpenAI finish reason", { finishReason: choice.finish_reason });
		}
	}

	if (
		result.stopReason ||
		result.text ||
		result.toolUses ||
		result.invalidState ||
		result.reasoning
	) {
		results.push(result);
	}
	return results;
}

// ── Responses API helpers ──

/** Final-only compatibility envelopes still carry full arguments and establish Responses mode. */
function completeCompatibleTool(
	item: NonNullable<OAIStreamChunk["item"]>,
	outputIndex: number | undefined,
	toolAccum: Map<number, ToolAccumEntry>,
): ParsedStreamEvent | undefined {
	if (!item.call_id) return undefined;
	let acc = findAccByCallId(toolAccum, item.call_id);
	if (!acc && item.name) {
		acc = {
			id: item.call_id,
			name: item.name,
			inputStream: new ToolInputStream(),
			emitted: false,
			outputIndex,
		};
		toolAccum.set(responsesApiSlot(acc.id, toolAccum), acc);
	}
	if (!acc || acc.emitted) return undefined;
	acc.emitted = true;
	return {
		toolUseChunk: {
			toolUseId: acc.id,
			name: acc.name,
			stop: true,
			...finalToolInput(acc, item.arguments),
			outputIndex: acc.outputIndex,
		},
		_responsesApi: true,
	};
}

/** Allocate a stable numeric slot for a Responses API call_id. */
function responsesApiSlot(callId: string, toolAccum: Map<number, ToolAccumEntry>): number {
	// Check if this call_id already has a slot
	for (const [idx, acc] of toolAccum) {
		if (acc.id === callId) return idx;
	}
	// Assign next available slot starting from 10000 to avoid collision with standard indices
	let slot = 10000;
	while (toolAccum.has(slot)) slot++;
	return slot;
}

/** Find the most recently added non-emitted accumulator (for Responses API argument deltas). */
function findActiveResponsesAcc(
	toolAccum: Map<number, ToolAccumEntry>,
): ToolAccumEntry | undefined {
	let latest: ToolAccumEntry | undefined;
	for (const [, acc] of toolAccum) {
		if (!acc.emitted) latest = acc;
	}
	return latest;
}

/** Find accumulator by call_id. */
function findAccByCallId(
	toolAccum: Map<number, ToolAccumEntry>,
	callId: string,
): ToolAccumEntry | undefined {
	for (const [, acc] of toolAccum) {
		if (acc.id === callId) return acc;
	}
	return undefined;
}

/** Find reasoning accumulator by item id when an event omits output_index. */
function findReasoningAccumByItemId(
	reasoningAccum: Map<number, ResponsesReasoningAccum>,
	itemId: string,
): ResponsesReasoningAccum | undefined {
	for (const [, acc] of reasoningAccum) {
		if (acc.itemId === itemId) return acc;
	}
	return undefined;
}

/** Find the active reasoning accumulator (fallback when output_index is missing from delta). */
function findActiveReasoningAccum(
	reasoningAccum: Map<number, ResponsesReasoningAccum>,
): ResponsesReasoningAccum | undefined {
	// Return the last entry (most recently added)
	let latest: ResponsesReasoningAccum | undefined;
	for (const [, acc] of reasoningAccum) {
		latest = acc;
	}
	return latest;
}

// === History builder ===

// Qwen Omni's documented local audio/video inputs carry Data URIs, not raw audio Base64.
// Keep the conversion at the final wire boundary so current, history and Read agree.
function qwenOmniMediaDataUri(data: string): string {
	const base64 = data.startsWith("data:") ? data.slice(data.indexOf(",") + 1) : data;
	return `data:;base64,${base64}`;
}

function qwenOmniChatMessages(messages: OAIMessage[]): OAIMessage[] {
	return messages.map((message) => {
		if (!Array.isArray(message.content)) return message;
		return {
			...message,
			content: message.content.map((part): OAIContentPart => {
				if (part.type === "input_audio")
					return {
						...part,
						input_audio: { ...part.input_audio, data: qwenOmniMediaDataUri(part.input_audio.data) },
					};
				if (part.type === "video_url")
					return {
						...part,
						video_url: { ...part.video_url, url: qwenOmniMediaDataUri(part.video_url.url) },
					};
				return part;
			}),
		};
	});
}
/** Keep each label and optional tool-call source adjacent to its media bytes. */
function nativeMediaParts(
	media: NativeMediaInput,
	part: OAIContentPart,
	textType: "text" | "input_text",
	toolCallId?: string,
): OAIContentPart[] {
	const filename =
		typeof media.filename === "string" && media.filename.length ? media.filename : undefined;
	if (!filename && !toolCallId) return [part];
	const metadata = {
		...(filename ? { filename } : {}),
		type: media.type,
		mediaType: media.mediaType,
		...(toolCallId ? { toolCallId } : {}),
	};
	return [
		{
			type: textType,
			text:
				`Native media attachment metadata: ${JSON.stringify(metadata)}\n` +
				`The following ${media.type} content is included directly in this message. The filename is an attachment label, not a device file path. Use this attachment for this message; do not substitute a file path from earlier conversation history.`,
		},
		part,
	];
}

function chatNativeMediaParts(media: NativeMediaInput, toolCallId?: string): OAIContentPart[] {
	return nativeMediaParts(media, chatNativeMedia(media), "text", toolCallId);
}

function responsesNativeMediaParts(media: NativeMediaInput, toolCallId?: string): OAIContentPart[] {
	return nativeMediaParts(media, responsesVideoMedia(media), "input_text", toolCallId);
}

function buildOAIUserMessage(
	content: string,
	images?: Array<{ format: string; base64: string }>,
	media?: NativeMediaInput[],
	nativeMediaParts: (media: NativeMediaInput) => OAIContentPart[] = chatNativeMediaParts,
): OAIMessage | null {
	const hasText = !!content && content !== ".";
	const hasImages = !!images?.length;
	if (!hasText && !hasImages && !media?.length) return null;

	if (hasImages || media?.length) {
		const parts = orderUserContent(
			hasText ? content : hasImages ? "[user sent image(s)]" : "",
			images ?? [],
			"after",
		).map((part): OAIContentPart =>
			part.type === "text"
				? { type: "text", text: part.text }
				: {
						type: "image_url",
						image_url: { url: `data:image/${part.image.format};base64,${part.image.base64}` },
					},
		);
		parts.push(...(media ?? []).flatMap((item) => nativeMediaParts(item)));
		return { role: "user", content: parts };
	}

	return { role: "user", content };
}

function buildResponsesToolResultMessage(
	toolUseId: string,
	output: string,
	images?: ResponsesToolImage[],
	media?: readonly NativeMediaInput[],
): ResponsesFunctionCallOutputMessage {
	return {
		type: "function_call_output",
		call_id: toolUseId,
		output,
		...(images?.length ? { _images: images } : {}),
		...(media?.length ? { _nativeMedia: media } : {}),
	};
}

export function expandResponsesToolResults(
	messages: ResponsesFunctionCallOutputMessage[],
): OAIMessage[] {
	const output = (message: ResponsesFunctionCallOutputMessage) =>
		({
			type: "function_call_output",
			call_id: message.call_id,
			output: message.output,
		}) as unknown as OAIMessage;
	const images = (message: ResponsesFunctionCallOutputMessage, attributed = false): OAIMessage[] =>
		message._images?.length
			? [
					{
						role: "user",
						content: message._images.flatMap((img) => [
							...(attributed
								? [
										{
											type: "input_text",
											text: `Tool result image source: ${JSON.stringify({ toolCallId: message.call_id })}`,
										},
									]
								: []),
							{
								type: "input_image",
								image_url: `data:image/${img.format};base64,${img.base64}`,
							},
						]),
					} as unknown as OAIMessage,
				]
			: [];
	// Every parallel call must be answered before a media user turn. Some Responses
	// providers otherwise report the still-pending calls as missing their tool output.
	const items = messages.map(output);
	for (const message of messages) items.push(...images(message, messages.length > 1));
	const content = messages.flatMap((message) =>
		(message._nativeMedia ?? []).flatMap((media) =>
			responsesNativeMediaParts(media, message.call_id),
		),
	);
	if (content.length) items.push({ role: "user", content });
	return items;
}
/** Legacy unmarked/mixed display text is never evidence of native reasoning bytes. */
function serializeResponsesReasoning(
	block: ResponsesReasoningBlock,
	options: ReasoningReplayOptions,
	sameSource = signatureSourcesCompatible(
		block.providerMetadata?.signatureSource,
		options.currentSource,
	),
): OAIMessage | undefined {
	if (!sameSource) return undefined;
	const metadata = block.providerMetadata?.openai;
	if (!options.strict) {
		// An explicit snapshot takes precedence over display text, even for mixed items.
		// Its absence (not an empty/invalid array) enables the legacy native-text path.
		const native = metadata?.reasoningContent;
		const content =
			native === undefined
				? metadata?.textFormat === "reasoning_text" && block.text
					? [{ type: "reasoning_text", text: block.text }]
					: undefined
				: Array.isArray(native) &&
					  native.length > 0 &&
					  native.every((part) => part?.type === "reasoning_text" && typeof part.text === "string")
					? native
					: undefined;
		if (content) {
			return { type: "reasoning", id: metadata?.itemId, content } as unknown as OAIMessage;
		}
	}
	const savedSummary = metadata?.reasoningSummary;
	const summary =
		savedSummary === undefined
			? block.text.trim()
				? [{ type: "summary_text", text: block.text.trim() }]
				: []
			: Array.isArray(savedSummary) &&
				  savedSummary.every(
						(part) => part?.type === "summary_text" && typeof part.text === "string",
				  )
				? savedSummary
				: [];
	// Unknown gateways may genuinely require opaque state. Preserve that legacy
	// path, but never let it suppress proven plaintext on a non-strict model.
	if (metadata?.reasoningEncryptedContent) {
		return {
			type: "reasoning",
			id: metadata.itemId,
			summary,
			encrypted_content: metadata.reasoningEncryptedContent,
		} as unknown as OAIMessage;
	}
	// The upstream's only copy of this thinking. As assistant text the model would read it
	// as part of its answers and start thinking there; hand it back the way it came.
	if (
		!options.strict &&
		options.replaySummaries &&
		metadata?.textFormat === "summary_text" &&
		summary.some((part) => part.text.trim())
	) {
		return {
			type: "reasoning",
			id: metadata.itemId || undefined,
			summary,
		} as unknown as OAIMessage;
	}
	return undefined;
}

function mergeAssistantText(text: string, reasoningFallbackText: string): string {
	const trimmedText = text.trim();
	const trimmedFallback = reasoningFallbackText.trim();
	if (trimmedFallback && trimmedText) return `${trimmedFallback}\n\n${trimmedText}`;
	return trimmedFallback || trimmedText;
}

/**
 * Reasoning replay policy for Responses-format history construction.
 *
 * `strict` — the target model is credential-bound (Claude family / official
 * OpenAI ids): reasoning items replay only when their `encrypted_content`
 * carries a source identity matching `currentSource` (`signatureSourcesCompatible`);
 * everything else is dropped. `strict: false` — proven native reasoning text
 * takes precedence over opaque state. Encrypted-only gateway history remains
 * replayable from the same source, and so do its summaries with `replaySummaries`;
 * other reasoning falls back to assistant text.
 */
interface ReasoningReplayOptions {
	strict: boolean;
	currentSource?: string;
	/** Return a same-source summary without `encrypted_content` as a reasoning item. */
	replaySummaries?: boolean;
}

/** One tool in Responses API shape; also an entry of an `additional_tools` item. */
function formatResponsesTool(tool: ResolvedToolDefinition) {
	return {
		type: "function",
		name: tool.name,
		description: tool.description,
		parameters: resolveToolJsonSchema(tool),
		strict: false, // Strict mode disabled by default (can be made configurable later)
	};
}

/**
 * Input item declaring tools loaded at this position. Tools in it become callable from
 * this point on; earlier items and the top-level `tools` stay untouched.
 */
function additionalToolsItem(change: ToolLoadingChange): OAIMessage {
	return {
		type: "additional_tools",
		role: "developer",
		tools: change.additions.flatMap((addition) =>
			addition.definition ? [formatResponsesTool(addition.definition)] : [],
		),
	} as unknown as OAIMessage;
}

/** Input items that carry a `role` but are not messages and must stay in `input`. */
function isResponsesInputItem(message: unknown): boolean {
	return (message as { type?: unknown }).type === "additional_tools";
}

function responsesDeveloperMessage(text: string): OAIMessage {
	return { role: "developer", content: [{ type: "input_text", text }] };
}

function responsesTextInput(
	text: string,
	instruction: string | undefined,
	mode: OpenAIApiMode,
): OAIMessage[] {
	const prefix = instruction || (mode === "codex" ? CODEX_DEFAULT_INSTRUCTIONS : "");
	const user: OAIMessage = { role: "user", content: text };
	return prefix ? [responsesDeveloperMessage(prefix), user] : [user];
}

export function buildResponsesInput(
	messages: OAIMessage[],
	options: ReasoningReplayOptions,
	mode: OpenAIApiMode,
	dangerReflection?: ChatParams["dangerReflection"],
): OAIMessage[] {
	// Reusable instructions must be in the input prefix to be eligible for caching.
	const prefix: OAIMessage[] = [];
	const history: OAIMessage[] = [];
	for (const msg of messages) {
		if (!isResponsesInputItem(msg) && (msg.role === "system" || msg.role === "developer")) {
			if (typeof msg.content === "string" && msg.content) {
				const item = responsesDeveloperMessage(msg.content);
				prefix.push(isRuntimeSystemMessage(msg) ? markRuntimeSystemMessage(item) : item);
			}
			continue;
		}
		// Responses rejects assistant messages without content or tool calls.
		if (msg.role === "assistant" && !msg.tool_calls?.length && !msg.content?.length) continue;
		history.push(msg);
	}
	if (prefix.length === 0 && mode === "codex") {
		prefix.push(markRuntimeSystemMessage(responsesDeveloperMessage(CODEX_DEFAULT_INSTRUCTIONS)));
	}
	const input = prefix.concat(convertHistoryToResponsesApi(history, options));
	// 提前放入 messages 会被提升到前缀。这里仅接受宿主生成的 ID，不提升待审内容。
	if (dangerReflection) {
		const { requestId, locale } = dangerReflection;
		if (!/^[A-Za-z0-9_-]{1,128}$/.test(requestId))
			throw new Error("Invalid danger reflection request ID");
		const notice = getPrompt("dangerReflectionRuntime", locale).replace("{requestId}", requestId);
		input.push(responsesDeveloperMessage(notice));
	}
	return input;
}

/**
 * Second projection stage for the Responses API: neutral turns → input items.
 *
 * Assistant message items carry no id: the send path rebuilds them without one, so an
 * id here would never reach the wire. Reasoning and image generation items keep theirs.
 */
function responsesWireHistory(
	turns: readonly NeutralTurn[],
	options: Pick<ReasoningReplayOptions, "strict" | "replaySummaries">,
): OAIMessage[] {
	const history: OAIMessage[] = [];
	const assistantText = (text: string) =>
		({ role: "assistant", content: [{ type: "output_text", text }] }) as unknown as OAIMessage;
	for (const turn of turns) {
		if (turn.kind === "input") {
			for (const item of turn.items) {
				if (item.toolChange)
					history.push(additionalToolsItem(item.toolChange as ToolLoadingChange));
				// Runtime context stays at its original position to preserve the cached prefix.
				const content: OAIContentPart[] = orderUserContent(item.text, item.images, "before").map(
					(part) =>
						part.type === "text"
							? { type: "input_text", text: part.text }
							: { type: "input_image", image_url: dataUrl(part.image) },
				);
				content.push(...(item.media ?? []).flatMap((media) => responsesNativeMediaParts(media)));
				if (content.length) history.push({ role: "user", content } as unknown as OAIMessage);
			}
			continue;
		}
		if (turn.kind === "tool_results") {
			history.push(
				...expandResponsesToolResults(
					turn.results.map((result) =>
						buildResponsesToolResultMessage(
							result.wireId,
							result.text,
							result.images,
							result.media,
						),
					),
				),
			);
			continue;
		}
		const texts: string[] = [];
		const flushText = () => {
			const text = texts.join("\n").trim();
			texts.length = 0;
			if (text) history.push(assistantText(text));
		};
		for (const item of turn.items) {
			if (item.kind === "text") {
				texts.push(item.text);
				continue;
			}
			flushText();
			switch (item.kind) {
				case "reasoning": {
					const reasoning = serializeResponsesReasoning(
						{
							text: item.text,
							providerMetadata: {
								openai: item.credentials.openai as ReasoningProviderMetadata["openai"],
							},
						},
						options,
						item.sameSource,
					);
					if (reasoning) history.push(reasoning);
					else if (!options.strict && item.text.trim()) {
						// Ordinary text is not native reasoning, and never forwards foreign credentials.
						history.push(assistantText(item.text.trim()));
					}
					break;
				}
				case "web_search": {
					const action =
						item.action ??
						(item.query || item.queries?.length
							? {
									type: "search",
									...(item.query ? { query: item.query } : {}),
									...(item.queries?.length ? { queries: item.queries } : {}),
								}
							: undefined);
					// The upstream rejects `id` on input web_search_call items.
					if (action)
						history.push({
							type: "web_search_call",
							status: "completed",
							action,
						} as unknown as OAIMessage);
					break;
				}
				case "image_generation":
					if (!item.result || (item.status && item.status !== "completed")) {
						history.push(
							assistantText(
								`[Image generation ${item.status ?? "incomplete"}` +
									(item.errorCode ? ` (${item.errorCode})` : "") +
									`: ${item.error || "No complete image result was received."}]`,
							),
						);
						break;
					}
					history.push({
						type: "image_generation_call",
						id: item.wireId,
						status: "completed",
						result: item.result,
						...(item.revisedPrompt ? { revised_prompt: item.revisedPrompt } : {}),
					} as unknown as OAIMessage);
					// Where the image was saved. A user item, not developer, so the request's
					// instructions stay the same for the whole conversation.
					if (item.savedPath)
						history.push({
							role: "user",
							content: [
								{
									type: "input_text",
									text: buildImageGenerationSavedPathInstruction(item.savedPath),
								},
							],
						} as unknown as OAIMessage);
					break;
				case "tool_call":
					history.push({
						type: "function_call",
						call_id: item.wireId,
						name: item.name,
						arguments: JSON.stringify(item.input),
					} as unknown as OAIMessage);
					break;
				default:
					break;
			}
		}
		flushText();
	}
	return history;
}

/** One tool in Chat Completions shape; also an entry of a Kimi `system` tools message. */
function formatCompletionsTool(tool: ResolvedToolDefinition): OAITool {
	return {
		type: "function",
		function: {
			name: tool.name,
			description: tool.description,
			parameters: resolveToolJsonSchema(tool),
		},
	};
}

/**
 * Kimi's dynamic tool loading: a `system` message whose `tools` become callable from
 * this position on, beside the top-level `tools`. Definitions must be complete.
 */
function systemToolsMessage(change: ToolLoadingChange): OAIMessage {
	return {
		role: "system",
		tools: change.additions.flatMap((addition) =>
			addition.definition ? [formatCompletionsTool(addition.definition)] : [],
		),
	};
}

/** Second projection stage for Chat Completions: neutral turns → messages. */
export function completionsWireHistory(
	turns: readonly NeutralTurn[],
	options: { strict: boolean; toolResultImages: ToolResultImagesMode },
): OAIMessage[] {
	const history: OAIMessage[] = [];
	for (const turn of turns) {
		if (turn.kind === "input") {
			for (const item of turn.items) {
				if (item.toolChange) history.push(systemToolsMessage(item.toolChange as ToolLoadingChange));
				const message = buildOAIUserMessage(
					item.text,
					item.images.flatMap((image) => (image ? [image] : [])),
					item.media ? [...item.media] : undefined,
				);
				if (message) history.push(message);
			}
			continue;
		}
		if (turn.kind === "tool_results") {
			const inline = options.toolResultImages === "inline";
			for (const result of turn.results) {
				history.push({
					role: "tool",
					tool_call_id: result.wireId,
					// inline 是 DeepSeek 官方对 tool.content 的扩展；其余情况保持纯文本。
					content: inline ? toolMessageContent(result.text, result.images ?? []) : result.text,
				});
			}
			// All parallel calls must be answered before a media user turn.
			const media = turn.results.flatMap((result) =>
				(result.media ?? []).flatMap((item) => chatNativeMediaParts(item, result.wireId)),
			);
			if (options.toolResultImages === "separate") {
				for (const result of turn.results) {
					media.push(
						...toolImageUserParts(result.images ?? [], result.wireId, turn.results.length > 1),
					);
				}
			}
			if (media.length) history.push({ role: "user", content: media });
			continue;
		}
		const searches = turn.items.filter((item) => item.kind === "web_search");
		// Searches ran on the provider; the model only learns of them as context.
		if (searches.length)
			history.push({ role: "user", content: searches.map(webSearchSummary).join("\n") });
		const text = turn.items.flatMap((item) => (item.kind === "text" ? [item.text] : [])).join("\n");
		const toolCalls: OAIToolCall[] = turn.items.flatMap((item) =>
			item.kind === "tool_call"
				? [
						{
							id: item.wireId,
							type: "function" as const,
							function: { name: item.name, arguments: JSON.stringify(item.input) },
						},
					]
				: [],
		);
		const reasoning = options.strict
			? ""
			: turn.items
					.flatMap((item) => (item.kind === "reasoning" && item.text ? [item.text] : []))
					.join("\n\n");
		if (!text && !toolCalls.length && !reasoning) continue;
		// An empty string, not null: many compatible endpoints reject null content even
		// next to tool_calls.
		const message: OAIMessage = { role: "assistant", content: text };
		if (toolCalls.length) message.tool_calls = toolCalls;
		if (reasoning) message.reasoning_content = reasoning;
		history.push(message);
	}
	// Relay thinking models require reasoning_content on every assistant message.
	if (!options.strict) ensureCompletionsReasoningContent(history);
	return history;
}

function dataUrl(image: ResolvedImage): string {
	return `data:image/${image.format};base64,${image.base64}`;
}

/**
 * Plain-text degradation of an OAI assistant message's reasoning blocks, for
 * relay (non credential-strict) models on the Responses path. Unlike
 * {@link buildReasoningTextFallback} this includes blocks that DO carry
 * `encrypted_content`: the credential is meaningless to a non-OpenAI upstream,
 * so the text is all we keep.
 */
function relayReasoningText(
	m:
		| {
				_reasoningBlocks?: Array<{
					text: string;
					providerMetadata?: import("./types").ReasoningProviderMetadata;
				}>;
		  }
		| null
		| undefined,
): string {
	if (!m?._reasoningBlocks?.length) return "";
	return m._reasoningBlocks
		.map((rb) => rb.text?.trim() ?? "")
		.filter((text) => text.length > 0)
		.join("\n");
}

// === Responses API history converter ===

/**
 * Convert standard Chat Completions history to Responses API format.
 * Transforms:
 *   - { role: "system" }  → { role: "developer" }
 *   - { role: "tool" }    → { type: "function_call_output", call_id, output }
 *   - { role: "assistant", tool_calls } → separate { type: "function_call" } items + text
 *
 * `options` carries the reasoning replay policy (see {@link ReasoningReplayOptions}).
 * Strict models replay only source-matching encrypted items. Non-strict models
 * also replay explicitly marked, same-source native plaintext and summaries; other
 * reasoning falls back to assistant text, without forwarding foreign credentials.
 */
export function convertHistoryToResponsesApi(
	messages: OAIMessage[],
	options: ReasoningReplayOptions = { strict: true },
): OAIMessage[] {
	/** Apply the same replay policy as live turns and stored Responses history. */
	const pushReasoningItems = (m: {
		_reasoningBlocks?: Array<{
			text: string;
			providerMetadata?: import("./types").ReasoningProviderMetadata;
		}>;
	}) => {
		if (!m._reasoningBlocks?.length) return;
		for (const rb of m._reasoningBlocks) {
			const item = serializeResponsesReasoning(rb, options);
			if (item) result.push(item);
			// No credential or a foreign one: dropped — echoing it would fail
			// verification upstream and wedge the conversation.
		}
	};

	const result: OAIMessage[] = [];
	for (const msg of messages) {
		// Responses API uses different message shapes
		const m = msg as any;

		if (m.role === "system") {
			result.push({ role: "developer", content: m.content } as unknown as OAIMessage);
		} else if (m.role === "user") {
			// Convert user message content to Responses API format
			const content =
				typeof m.content === "string"
					? [{ type: "input_text", text: m.content }]
					: Array.isArray(m.content)
						? m.content.map((part: OAIContentPart) => {
								if (part.type === "text") {
									return { type: "input_text", text: part.text };
								}
								if (part.type === "image_url") {
									return {
										type: "input_image",
										image_url: part.image_url.url,
										...(part.imageRef ? { imageRef: part.imageRef } : {}),
									};
								}
								return part;
							})
						: [{ type: "input_text", text: String(m.content ?? "") }];
			result.push({ role: "user", content } as unknown as OAIMessage);
		} else if (m.role === "tool") {
			result.push({
				type: "function_call_output",
				call_id: m.tool_call_id,
				output: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""),
			} as unknown as OAIMessage);
		} else if (m.role === "assistant" && m.tool_calls?.length) {
			// Split assistant message with tool_calls into:
			// 1. source-matching encrypted/native reasoning items; non-strict
			//    models retain other reasoning as a leading assistant message
			// 2. assistant text
			// 3. separate function_call items

			pushReasoningItems(m);
			if (!options.strict) {
				const fallback = relayReasoningText({
					...m,
					_reasoningBlocks: m._reasoningBlocks?.filter(
						(block: ResponsesReasoningBlock) => !serializeResponsesReasoning(block, options),
					),
				});
				if (fallback) {
					result.push({
						role: "assistant",
						content: [{ type: "output_text", text: fallback }],
					} as unknown as OAIMessage);
				}
			}

			// 2. Output assistant text
			const content =
				typeof m.content === "string" ? [{ type: "output_text", text: m.content }] : m.content;
			if (content) {
				result.push({ role: "assistant", content } as unknown as OAIMessage);
			}

			// 3. Output function_call items
			for (const tc of m.tool_calls as OAIToolCall[]) {
				result.push({
					type: "function_call",
					call_id: tc.id,
					name: tc.function.name,
					arguments: tc.function.arguments,
				} as unknown as OAIMessage);
			}
		} else if (m.role === "assistant") {
			// Assistant message without tool calls — convert content to array format.
			// Skip null/empty content because Responses API rejects role messages
			// whose content is null.

			pushReasoningItems(m);
			// Only non-replayable relay text falls back to an assistant message.
			const fallback = options.strict
				? ""
				: relayReasoningText({
						...m,
						_reasoningBlocks: m._reasoningBlocks?.filter(
							(block: ResponsesReasoningBlock) => !serializeResponsesReasoning(block, options),
						),
					});

			const content = m.content;
			if (typeof content === "string") {
				const merged = mergeAssistantText(content, fallback);
				if (!merged) continue;
				result.push({
					role: "assistant",
					content: [{ type: "output_text", text: merged }],
				} as unknown as OAIMessage);
				continue;
			}
			if (Array.isArray(content) && content.length > 0) {
				result.push({ role: "assistant", content } as unknown as OAIMessage);
			} else if (fallback) {
				result.push({
					role: "assistant",
					content: [{ type: "output_text", text: fallback }],
				} as unknown as OAIMessage);
			}
		} else if (
			m.type === "function_call_output" ||
			m.type === "function_call" ||
			m.type === "web_search_call" ||
			m.type === "image_generation_call" ||
			m.type === "reasoning"
		) {
			// Already in Responses API format — pass through.
			// Strip `id` from web_search_call: the upstream Responses API does not
			// accept it on input items (codex-rs skips serializing it).
			if (m.type === "web_search_call" && m.id != null) {
				const { id: _stripped, ...rest } = m;
				result.push(rest as unknown as OAIMessage);
			} else {
				result.push(msg);
			}
		} else {
			result.push(msg);
		}
	}
	return result;
}
