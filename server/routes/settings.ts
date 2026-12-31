import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { ANTIGRAVITY_PROVIDER } from "@shared/antigravity";
import { BRAND_ICON_COLOR_PATTERN, BRAND_NAME_MAX_LENGTH } from "@shared/branding";
import {
	MAX_CUSTOM_DANGER_NAME_CHARS,
	MAX_CUSTOM_DANGER_PATTERN_CHARS,
	MAX_CUSTOM_DANGER_PROMPT_CHARS,
	MAX_CUSTOM_DANGER_RULES,
} from "@shared/custom-danger-rules";
import { renderErrorMessage } from "@shared/error-catalog";
import {
	executorRouteSettingsSchema,
	type ExecutorRoutesResponse,
	mergeExecutorRouteSettings,
} from "@shared/executor-routes";
import { parseModelId } from "@shared/model-id";
import { parseModelSelection } from "@shared/model-selection";
import { PROMPT_OPTIMIZE_CONTEXT_MESSAGES } from "@shared/prompt-optimize";
import {
	noProxyRulesSchema,
	proxyOverrideSchema,
	proxyUrlSchema as webFetchProxyUrlSchema,
} from "@shared/proxy-settings";
import { MAX_BACKUP_BASE_URLS, providerAddressSchema } from "@shared/relay-import";
import {
	MAX_RECORDING_REQUEST_BYTES,
	MAX_RECORDING_RESPONSE_BYTES,
	MIN_RECORDING_WINDOW_BYTES,
	REQUEST_EVIDENCE_AUTO_PIN_VALUES,
} from "@shared/request-recording";
import { stripErrorDisplayPrefix } from "@shared/retry-rule-keyword";
import type { SubagentPoolType } from "@shared/subagent-model-policy";
import { updateSettingsKey } from "@shared/update-settings";
import { Hono } from "hono";
import { z } from "zod";
import { activeDatabaseBackend } from "../db";
import { agentGenerateWithMetaResolved } from "../lib/agent";
import { cachedAgyModels } from "../lib/agent/agy/agy-models";
import { applyAgyEnabledChange } from "../lib/agent/agy/agy-session-pool";
import { agyPrefixOwner, isAgyEnabled } from "../lib/agent/agy/agy-settings";
import { serializeDiagnosticError } from "../lib/agent/diagnostic-fetch";
import { listProviderReadiness, resolveProviderAndModel } from "../lib/agent/provider";
import { type CapturedRequest, createUrlCapture } from "../lib/agent/request-url-tracker";
import { switchableModelProtocols } from "../lib/agent/switchable-protocols";
import { maskAuthSettings, maskSecret } from "../lib/auth-settings";
import { normalizeBrandingSettings } from "../lib/branding";
import { codexAccountScope, extraCodexGroups } from "../lib/codex-groups";
import { getCodexManager } from "../lib/codex-manager";
import { peekCommandCodeModels } from "../lib/commandcode-models";
import { closeAllComputerUseSessions } from "../lib/computer-use/session";
import { getCredentialMigrationConflicts } from "../lib/credential-migration";
import { purgeCustomApiQuotaCache } from "../lib/custom-api-quota-cache";
import {
	refreshAllDeepSeekBalances,
	syncDeepSeekBalanceCache,
} from "../lib/deepseek-balance-cache";
import { ValidationError } from "../lib/errors";
import { generateShortId } from "../lib/id";
import { purgeKimiUsageCache, refreshAllKimiUsages } from "../lib/kimi-usage-cache";
import { executorRouteStatuses } from "../lib/local-executor/routes";
import { logger } from "../lib/logger";
import { redactDiagnosticText } from "../lib/net/diagnostic-redaction";
import { getLanAddresses } from "../lib/net/lan-addresses";
import { describeSystemProxy } from "../lib/net/proxy";
import { getNugCachedModelsGrouped } from "../lib/nug-model-cache";
import { reconcileNugRelayClients } from "../lib/nug-relay/manager";
import { refreshAllOpencodeUsages, syncOpencodeUsageCache } from "../lib/opencode-usage-cache";
import { legacyPermissionModeSchema } from "../lib/permission-modes";
import { getHome } from "../lib/platform";
import {
	discoverPendingProviderBalances,
	getProviderBalanceGenerations,
	syncProviderBalanceCache,
} from "../lib/provider-balance-cache";
import { getProviderKeyStore } from "../lib/provider-keys";
import { PROTOCOL_REGISTRY } from "../lib/search/adapters/index";
import { listSearchChannels, testSearchChannel } from "../lib/search/router";
import { normalizeSearchSettings } from "../lib/search/settings";
import { restartServerForResponse } from "../lib/server-restart";
import {
	customApiProvidersToAnthropic,
	customApiProvidersToGemini,
	customApiProvidersToOpenAI,
	deriveCustomApiProvidersFromLegacy,
	getBuiltinCodexModels,
	getBuiltinModelContextWindows,
	getContextThresholds,
	getProviderPrefixChanges,
	hasConfiguredCommandCodeProvider,
	isAnthropicCustomApiProtocol,
	isGeminiCustomApiProtocol,
	isOpenAICustomApiProtocol,
	migrateProviderPrefixReferences,
	type NarraForkSettings,
	normalizeAutoModelValueForSave,
	normalizeCustomApiProvider,
	normalizeCustomApiProviderSettings,
	purgeStaleAgentModelRefs,
	requestEvidenceFromLegacyAgent,
	saveSettings,
	settings,
	storageRetentionPatchSchema,
	stripLegacyRequestDumpKeys,
	stripObsoleteSettingsKeys,
	tableRetentionPatchSchema,
} from "../lib/settings";
import { regularSettingsView, regularTokenDanceView } from "../lib/settings/regular-view";
import { buildRuntimeSettings } from "../lib/settings/runtime";
import { isSensitiveHeaderName } from "../lib/settings/search-header-secrets";
import { isLegacyTokenDancePrefixAllowed } from "../lib/settings/tokendance-prefix";
import { MODEL_PROTOCOLS } from "../lib/settings/types";
import { updateSourceSettingsSchema } from "../lib/settings/update-source";
import { settingsUpdateLock } from "../lib/settings/write-lock";
import { mergeSpeechSettingsPatch, redactSpeechSettings } from "../lib/speech-settings";
import { DEFAULT_CLAUDE_CLI_VERSION, isValidClaudeCliVersion } from "../lib/user-agent";
import {
	blacklistDirEntrySchema,
	codexTierOrderSchema,
	commandBlacklistEntrySchema,
	commandWhitelistEntrySchema,
	trustedProxyCidrsSchema,
	whitelistDirEntrySchema,
} from "../lib/validators";
import {
	defaultNarratorVisibilitySchema,
	defaultNarratorWriteAudienceSchema,
	diagnosticsSettingsSchema,
	diskSafetySettingsSchema,
} from "../lib/validators/settings";
import { speechSettingsPatchSchema } from "../lib/validators/speech";
import { subagentModelReasoningEffortsSchema } from "../lib/validators/subagent-models";
import { startVNetUdpRendezvous } from "../lib/vnet/udp-rendezvous";
import { requireAdmin } from "../middleware/auth";
import {
	CodexImageGenerationFixError,
	disableCodexImageGenerationForPrefix,
} from "../services/codex-image-generation-fix";
import { clearOAuthWsTickets } from "../services/oauth-ws-ticket-service";
import { listPluginProviderModelGroups } from "../services/plugin-provider-model-source";
import { pluginProviderRegistry } from "../services/plugin-provider-registry";
import { getProjectDirStatus } from "../services/project-dir";
import {
	commitProviderPrefixMigration,
	planProviderPrefixNarratorMigration,
} from "../services/provider-prefix-migration-service";
import { tableRetentionDefaults } from "../services/table-retention-policy";
import { getTokenDanceConnection } from "../services/tokendance-service";
import { closeAllExternalNarratorConnections } from "../websocket/oauth-connection-registry";
import { closeVNetConnections } from "../websocket/vnet-ws";
import { getAnthropicCachedModelsGrouped, purgeAnthropicProviderCache } from "./anthropic";
import { antigravityRoutes } from "./antigravity";
import { dataDirectorySecurityRoutes } from "./data-directory-security";
import { getGeminiCachedModelsGrouped, purgeGeminiProviderCache } from "./gemini";
import { purgeNugProviderCache } from "./nug";
import {
	getOpenaiCachedModels,
	getOpenaiCachedModelsGrouped,
	purgeOpenaiProviderCache,
} from "./openai";

const modelReferenceSchema = z.string().refine((value) => !!parseModelSelection(value), {
	message: "Invalid or retired model reference. Select a model or source.",
});

const modelOptionSchema = z.object({
	value: modelReferenceSchema,
	label: z.string().min(1),
	provider: z.string().optional(),
	channel: z.string().optional(),
	channelType: z.string().optional(),
});

const dangerReflectionLevelSchema = z.enum(["off", "light", "standard", "strict"]);

// Accepts the current 4 protocols plus the 4 removed legacy values; inbound
// payloads are normalized (legacy → current) before persistence/derivation.
const customApiProtocolSchema = z.enum([
	"anthropic-messages",
	"openai-responses",
	"completions-compatible",
	"gemini-compatible",
	// Legacy values, migrated by normalizeCustomApiProvider.
	"anthropic-official",
	"anthropic-compatible",
	"codex-native",
	"responses-compatible",
]);

const userAgentModeSchema = z.enum(["narrafork", "claude-code", "codex", "custom"]).optional();
const customUserAgentSchema = z.string().max(500).optional();
const extraHeadersSchema = z.record(z.string(), z.string().max(2048)).optional();

/** 工具结果图片的去处（Chat Completions 通道），见 shared/tool-result-images.ts。 */
const toolResultImagesSchema = z.enum(["off", "inline", "separate"]).optional();

const backupBaseUrlsSchema = z.array(providerAddressSchema).max(MAX_BACKUP_BASE_URLS).optional();

const customApiProviderSchema = z.object({
	id: z.string().min(1),
	name: z.string(),
	prefix: z.string().trim().min(1),
	apiKey: z.string(),
	baseUrl: z.string(),
	backupBaseUrls: backupBaseUrlsSchema,
	defaultModel: z.union([z.literal(""), modelReferenceSchema]),
	protocol: customApiProtocolSchema,
	geminiTransport: z.enum(["generate-content", "interactions"]).optional(),
	defaultContextWindow: z.number().int().min(1).optional(),
	proxy: proxyOverrideSchema,
	tlsRejectUnauthorized: z.boolean().optional(),
	nativeSearch: z.boolean().optional(),
	codexAccountId: z.string().optional(),
	codexWebSocket: z.boolean().optional(),
	codexWebSearch: z.boolean().optional(),
	codexImageGeneration: z.boolean().optional(),
	toolResultImages: toolResultImagesSchema,
	userAgentMode: userAgentModeSchema,
	customUserAgent: customUserAgentSchema,
	extraHeaders: extraHeadersSchema,
	quotaSiteUrl: z.string().max(2048).optional(),
	quotaAccessToken: z.string().max(4096).optional(),
	quotaUserId: z.string().max(128).optional(),
	disabled: z.boolean().optional(),
});

const openaiProviderSchema = z.object({
	id: z.string().min(1),
	name: z.string(),
	prefix: z.string().trim().min(1),
	apiKey: z.string(),
	baseUrl: z.string(),
	backupBaseUrls: backupBaseUrlsSchema,
	defaultModel: z.union([z.literal(""), modelReferenceSchema]),
	responsesApi: z.boolean().optional(),
	apiMode: z.enum(["responses", "completions", "codex"]).optional(),
	codexAccountId: z.string().optional(),
	codexWebSocket: z.boolean().optional(),
	codexWebSearch: z.boolean().optional(),
	codexImageGeneration: z.boolean().optional(),
	toolResultImages: toolResultImagesSchema,
	defaultContextWindow: z.number().int().min(1).optional(),
	proxy: proxyOverrideSchema,
	userAgentMode: userAgentModeSchema,
	customUserAgent: customUserAgentSchema,
	extraHeaders: extraHeadersSchema,
	disabled: z.boolean().optional(),
});

const anthropicProviderSchema = z.object({
	id: z.string().min(1),
	name: z.string(),
	prefix: z.string().trim().min(1),
	apiKey: z.string(),
	baseUrl: z.string(),
	backupBaseUrls: backupBaseUrlsSchema,
	defaultModel: z.union([z.literal(""), modelReferenceSchema]),
	proxy: proxyOverrideSchema,
	tlsRejectUnauthorized: z.boolean().optional(),
	officialApi: z.boolean().optional(),
	nativeSearch: z.boolean().optional(),
	userAgentMode: userAgentModeSchema,
	customUserAgent: customUserAgentSchema,
	extraHeaders: extraHeadersSchema,
	disabled: z.boolean().optional(),
});

const nugProviderSchema = z.object({
	toolResultImages: toolResultImagesSchema,
	id: z.string().min(1),
	name: z.string(),
	prefix: z.string().trim().min(1),
	apiKey: z.string(),
	baseUrl: z.string(),
	defaultModel: z.union([z.literal(""), modelReferenceSchema]),
	nugUsername: z.string().optional(),
	nugUserId: z.string().optional(),
	oauthClientId: z.string().optional(),
	oauthClientSecret: z.string().optional(),
	oauthDeviceId: z.string().optional(),
	oauthCallbackUrl: z.string().optional(),
	proxy: proxyOverrideSchema,
	egressMode: z.enum(["nug", "local-direct", "local-proxy"]).optional(),
	egressProxyUrl: z.string().optional(),
	egressAllowDirectFallback: z.boolean().optional(),
	disabled: z.boolean().optional(),
});

const geminiProviderSchema = z.object({
	userAgentMode: userAgentModeSchema,
	customUserAgent: customUserAgentSchema,
	extraHeaders: extraHeadersSchema,
	id: z.string().min(1),
	name: z.string(),
	prefix: z.string().trim().min(1),
	apiKey: z.string(),
	baseUrl: z.string(),
	backupBaseUrls: backupBaseUrlsSchema,
	defaultModel: z.union([z.literal(""), modelReferenceSchema]),
	geminiTransport: z.enum(["generate-content", "interactions"]).optional(),
	defaultContextWindow: z.number().int().min(1).optional(),
	proxy: proxyOverrideSchema,
	disabled: z.boolean().optional(),
});

const searchChannelSchema = z.object({
	id: z.string().min(1),
	kind: z.enum(["native", "nug-mcp", "custom-api", "subagent", "plugin"]),
	enabled: z.boolean(),
	providerId: z.string().optional(),
	model: z.string().optional(),
	reasoningEffort: z.enum(["none", "low", "medium", "high", "xhigh"]).optional(),
	maxTurns: z.number().int().min(1).max(10).optional(),
	timeoutMs: z.number().int().min(1000).max(300000).optional(),
});

const customSearchProviderProtocolSchema = z.string().min(1);

const customSearchProviderSchema = z.object({
	id: z.string().min(1),
	name: z.string(),
	disabled: z.boolean().optional(),
	protocol: customSearchProviderProtocolSchema,
	baseUrl: z.string(),
	apiKey: z.string().optional(),
	headers: z.record(z.string(), z.string()).optional(),
	options: z.record(z.string(), z.unknown()).optional(),
	timeoutMs: z.number().int().min(1000).max(300000).optional(),
});

const searchSettingsSchema = z
	.object({
		channels: z.array(searchChannelSchema).max(100).optional(),
		customProviders: z.array(customSearchProviderSchema).max(50).optional(),
		defaultTimeoutMs: z.number().int().min(1000).max(300000).optional(),
		maxOutputChars: z.number().int().min(1000).max(100000).optional(),
	})
	.partial();

const externalWebSocketOriginSchema = z
	.string()
	.trim()
	.min(1)
	.max(2048)
	.refine((value) => {
		try {
			const url = new URL(value);
			return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value;
		} catch {
			return false;
		}
	}, "Origin must be an exact HTTP(S) origin without a path");

/**
 * Merge a validated `proxy` patch into the stored policy.
 *
 * `settings.proxy` is replaced wholesale on PATCH (so switching mode drops a stale
 * custom URL). The no_proxy rule list is independent of the mode and shared by
 * every proxied channel, so a patch that omits it keeps the stored rules — only an
 * explicit array (including `[]`) replaces them. Exported for tests because that
 * asymmetry is easy to regress and expensive to notice in production.
 */
export function mergeProxySettingsPatch(
	current: NarraForkSettings["proxy"],
	patch: NonNullable<NarraForkSettings["proxy"]>,
): NonNullable<NarraForkSettings["proxy"]> {
	const next = { ...patch };
	if (next.noProxyRules === undefined && current?.noProxyRules !== undefined) {
		next.noProxyRules = current.noProxyRules;
	}
	return next;
}

/**
 * Instance-wide settings that only admins may change (enforced by `requireAdmin`
 * on the PATCH route). Per-user preferences live in `/api/user-preferences`, so
 * every field here is shared state. `auth.jwtSecret` stays excluded regardless.
 *
 * Exported for tests: `update.serverUrl` is a code-delivery origin, so its https gate
 * is a security boundary rather than input hygiene and is asserted directly.
 */
import { remoteAccessSettingsSchema } from "../lib/remote-access-config";

const MAX_RETRY_RULES = 100;
const retryRuleFields = z.object({
	match: z.enum(["error", "output"]).optional(),
	domain: z.string().max(2048).optional(),
	statusCode: z.number().int().min(100).max(599).optional(),
	keyword: z.string().max(2048).optional(),
	note: z.string().max(200).optional(),
});
const retryRuleInput = retryRuleFields.extend({
	id: z.string().min(1),
	enabled: z.boolean().optional(),
});
const retryRuleSchema = retryRuleInput
	.transform((rule) => {
		// Only error cards carry display prefixes. Output rules match literal reply text.
		if (rule.match === "output") {
			return { ...rule, domain: undefined, statusCode: undefined, keyword: rule.keyword?.trim() };
		}
		return {
			...rule,
			domain: stripErrorDisplayPrefix(rule.domain ?? "") || undefined,
			keyword: stripErrorDisplayPrefix(rule.keyword ?? "") || undefined,
		};
	})
	.refine((rule) => Boolean(rule.domain || rule.statusCode || rule.keyword), {
		message:
			"Output rules require a keyword; error rules require at least one of domain, statusCode, or keyword",
	});

// The settings form resends every rule even when editing unrelated fields. Old POSTs
// had no length or count cap. Grandfather exact error-rule copies only, once per
// saved occurrence; an over-limit list can shrink but cannot acquire new entries.
const patchRetryRuleInput = retryRuleInput.extend({
	domain: z.string().optional(),
	keyword: z.string().optional(),
});
type RetryRuleInput = z.input<typeof retryRuleInput>;
const retryRuleKeys = Object.keys(retryRuleInput.shape) as (keyof RetryRuleInput)[];
function retryRuleIdentity(rule: RetryRuleInput) {
	return JSON.stringify(retryRuleKeys.map((key) => rule[key]));
}
const patchRetryRulesSchema = z.array(patchRetryRuleInput).transform((rules, ctx) => {
	const saved = settings.agent.customRetryRules ?? [];
	const overLimit = rules.length > MAX_RETRY_RULES;
	if (overLimit && rules.length > saved.length) {
		ctx.addIssue({ code: "custom", message: `At most ${MAX_RETRY_RULES} retry rules are allowed` });
		return z.NEVER;
	}
	const remaining = new Map<string, number>();
	for (const rule of saved) {
		const key = retryRuleIdentity(rule);
		remaining.set(key, (remaining.get(key) ?? 0) + 1);
	}
	return rules.map((rule, index) => {
		const key = retryRuleIdentity(rule);
		const count = remaining.get(key) ?? 0;
		if (count > 0) {
			remaining.set(key, count - 1);
			if (rule.match !== "output") return rule;
		} else if (overLimit) {
			ctx.addIssue({
				code: "custom",
				message: `At most ${MAX_RETRY_RULES} retry rules are allowed`,
			});
			return z.NEVER;
		}
		const parsed = retryRuleSchema.safeParse(rule);
		if (parsed.success) return parsed.data;
		ctx.addIssue({ code: "custom", path: [index], message: parsed.error.issues[0].message });
		return z.NEVER;
	});
});

export const updateSettingsSchema = z
	.object({
		// Optional request precondition, never a persisted setting.
		expectedUpdateSettingsKey: z.string().max(2048).optional(),
		// One concrete binding, applied under settingsUpdateLock without rewriting other rows.
		modelProtocolChange: z
			.object({
				model: modelReferenceSchema.trim().min(3).max(1024),
				protocol: z.enum(MODEL_PROTOCOLS).nullable(),
				expected: z.enum(MODEL_PROTOCOLS).nullable(),
			})
			.optional(),
		secrets: z.object({ encrypt: z.boolean().optional() }).optional(),
		server: z
			.object({
				port: z.number().int().min(1).max(65535),
				host: z.string().min(1).max(255),
				openBrowser: z.enum(["off", "browser", "app"]),
				tls: z
					.object({
						enabled: z.boolean(),
						autoReissue: z.boolean().default(true),
						certFile: z.string(),
						keyFile: z.string(),
						passphrase: z.string().optional(),
						caFile: z.string().optional(),
					})
					.optional(),
			})
			.partial()
			.optional(),
		proxy: z
			.object({
				mode: z.enum(["system", "direct", "custom"]),
				url: webFetchProxyUrlSchema,
				/**
				 * Targets that bypass the proxy. Omitted = keep the stored list
				 * (see the merge in the PATCH handler); `[]` clears it.
				 */
				noProxyRules: noProxyRulesSchema,
			})
			.superRefine((value, ctx) => {
				if (value.mode === "custom" && !value.url) {
					ctx.addIssue({
						code: "custom",
						path: ["url"],
						message: "Custom proxy mode requires a valid HTTP or HTTPS URL",
					});
				}
			})
			.optional(),
		diskSafety: diskSafetySettingsSchema.optional(),
		diagnostics: diagnosticsSettingsSchema.optional(),
		paths: z
			.object({
				// "" = unset; a non-empty value must name an existing directory (checked on save).
				defaultProjectDir: z.string().trim(),
				/**
				 * Extra roots the in-browser editor may write to.
				 *
				 * Absolute paths only, and rejected otherwise rather than resolved against
				 * the server's cwd: a relative entry would name a directory the admin cannot
				 * predict, and this list is a write allow-list. Bounded in length because it
				 * is consulted on every save (each entry costs a `realpath` walk).
				 *
				 * Containment, symlink resolution and the credential deny-list are enforced
				 * at write time by `checkWriteBoundary`, not here — an entry that looks
				 * reasonable can still stop being safe once a link inside it changes.
				 */
				extraWritableDirs: z
					.array(z.string().min(1).refine(isAbsolute, "must be an absolute path"))
					.max(32),
			})
			.partial()
			.optional(),
		/**
		 * Per-instance branding. Validated STRICTLY here even though every read path
		 * falls back to defaults: an admin who typed a malformed colour should be told
		 * so, rather than saving a value that silently renders as NarraFork indigo.
		 *
		 * Both fields accept "" to mean "clear it" — the UI must send the empty string
		 * rather than omitting the key, since `.partial()` reads an absent key as
		 * "leave unchanged".
		 */
		branding: z
			.object({
				name: z.string().trim().max(BRAND_NAME_MAX_LENGTH),
				iconColor: z.union([z.literal(""), z.string().trim().regex(BRAND_ICON_COLOR_PATTERN)]),
			})
			.partial()
			.optional(),
		agent: z
			.object({
				defaultModel: z.string().trim().min(1),
				defaultPermissionMode: legacyPermissionModeSchema,
				defaultNarratorVisibility: defaultNarratorVisibilitySchema,
				defaultNarratorWriteAudience: defaultNarratorWriteAudienceSchema,
				defaultStartInPlanMode: z.boolean(),
				summaryModel: z.string(),
				translationModel: z.string(),
				promptOptimizeModel: z.string(),
				promptOptimizeContextMaxMessages: z
					.number()
					.int()
					.min(PROMPT_OPTIMIZE_CONTEXT_MESSAGES.min)
					.max(PROMPT_OPTIMIZE_CONTEXT_MESSAGES.max),
				customModels: z.array(modelOptionSchema),
				hiddenModels: z.array(modelReferenceSchema),
				/** 逐模型的协议覆盖，键为带前缀的完整模型 ID。 */
				modelProtocols: z
					.record(
						modelReferenceSchema,
						z.enum([
							"anthropic-messages",
							"openai-responses",
							"completions-compatible",
							"gemini-compatible",
						]),
					)
					.optional(),
				/** 「编辑此连接覆盖」里单独保存的协议，优先级高于 modelProtocols。 */
				modelProtocolOverrides: z
					.record(
						modelReferenceSchema,
						z.enum([
							"anthropic-messages",
							"openai-responses",
							"completions-compatible",
							"gemini-compatible",
						]),
					)
					.optional(),
				maxTurns: z.number().int().min(1).max(1000),
				subagentModels: z
					.object({
						explore: z.string(),
						plan: z.string(),
						search: z.string(),
						review: z.string(),
					})
					.partial(),
				subagentModelReasoningEfforts: subagentModelReasoningEffortsSchema,
				subagentAllowedModels: z
					.object({
						explore: z.array(z.string()),
						plan: z.array(z.string()),
						general: z.array(z.string()),
						search: z.array(z.string()),
						review: z.array(z.string()),
					})
					.partial(),
				legacyEncoding: z.boolean(),
				freshShellEnv: z.boolean(),
				translateReasoning: z.boolean(),
				defaultRelaxedPlan: z.boolean(),
				planModeAllowInlinePlan: z.boolean(),
				planReflectionAutoApprove: z.boolean(),
				planReflectionAllowAutoCompact: z.boolean(),
				questionReflectionEnabled: z.boolean(),
				permissionRuleAutoApprove: z.boolean(),
				questionReflectionTimeoutMs: z.number().int().min(10000).max(3600000),
				dangerReflectionLevel: dangerReflectionLevelSchema,
				dangerReflectionRules: z
					.array(
						z.object({
							id: z.string().min(1).max(128),
							name: z.string().max(MAX_CUSTOM_DANGER_NAME_CHARS).optional(),
							pattern: z.string().min(1).max(MAX_CUSTOM_DANGER_PATTERN_CHARS),
							severity: z.enum(["low", "medium", "high", "critical"]),
							prompt: z.string().min(1).max(MAX_CUSTOM_DANGER_PROMPT_CHARS),
							enabled: z.boolean(),
						}),
					)
					.max(MAX_CUSTOM_DANGER_RULES)
					.optional(),
				dangerReflectionEnabled: z.boolean(),
				dangerSkipReadOnlyConfirmations: z.boolean(),
				autoContinuationMode: z.enum(["always", "blockStop", "protectedOnly", "off"]),
				// "" means "auto" (fall back to the built-in default). Accepting the
				// empty string lets the UI clear an explicitly configured tier.
				defaultReasoningEffort: z
					.enum(["none", "low", "medium", "high", "xhigh", "max", ""])
					.optional(),
				// Models that must NOT receive an effort hint. Effort is sent by
				// default, so this list is the only user-facing escape hatch for an
				// upstream that rejects the parameter.
				reasoningEffortBlocklist: z
					.array(
						z.object({
							pattern: z.string().max(200),
							enabled: z.boolean().optional(),
						}),
					)
					.max(100)
					.optional(),
				maxTransientRetries: z.number().int().min(-1).max(100),
				maxToolCallsPerResponse: z.number().int().min(1).max(128),
				silentToolCallThreshold: z.number().int().min(-1).max(1000),
				pipelineUnusedToolCallThreshold: z
					.number()
					.int()
					.min(-1)
					.max(1000)
					.refine((v) => v === -1 || v >= 1, {
						message: "Pipeline threshold must be -1 or at least 1",
					}),
				behaviorFenceInterval: z
					.number()
					.int()
					.min(-1)
					.max(1000)
					.refine((v) => v === -1 || v >= 5, {
						message: "Interval must be -1 or at least 5",
					}),
				tasksReminderInterval: z
					.number()
					.int()
					.min(-1)
					.max(1000)
					.refine((v) => v === -1 || v >= 5, {
						message: "Interval must be -1 or at least 5",
					}),
				remindEmptyTasks: z.boolean(),
				behaviorFenceAttachTasks: z.boolean(),
				retryBackoffCeilMs: z.number().int().min(1000).max(300000),
				firstTokenTimeoutMs: z.number().int().min(0).max(600000),
				customRetryRules: patchRetryRulesSchema.optional(),
				// Windows are edited through the model catalog now. A page loaded before the
				// upgrade still sends its old map; reject it rather than drop its edits silently.
				modelContextWindows: z.unknown().refine(() => false, {
					message:
						"Context windows are now saved from each model row; reload the page and set them again",
				}),
				whitelistDirs: z.array(whitelistDirEntrySchema).max(50),
				blacklistDirs: z.array(blacklistDirEntrySchema).max(50),
				commandWhitelist: z.array(commandWhitelistEntrySchema).max(50),
				commandBlacklist: z.array(commandBlacklistEntrySchema).max(50),
				contextThresholds: z
					.object({
						standard: z.object({
							compactStart: z.number().min(50).max(100),
						}),
						large: z.object({
							compactStart: z.number().min(10).max(100),
						}),
					})
					.optional(),
				autoCompactKeepPairs: z.number().int().min(1).max(25).optional(),
				compactMaxRetries: z.number().int().min(-1),
				queueDuringCompaction: z.boolean().optional(),
				compactUsePrimaryModel: z.boolean().optional(),
				codeMode: z.boolean().optional(),
				liveCompact: z
					.object({
						enabled: z.boolean().optional(),
						localCut: z.boolean().optional(),
						stageFold: z.boolean().optional(),
						preset: z.enum(["latest", "paper-v1", "experimental"]).optional(),
						ingressMinTokens: z.number().int().min(0).max(10_000_000).optional(),
						minTokens: z.number().int().min(0).max(10_000_000).optional(),
						keepRounds: z.number().int().min(0).max(100).optional(),
						maxRewriteRatio: z.number().int().min(0).max(1000).optional(),
						minResultTokens: z.number().int().min(1).max(10_000_000).optional(),
					})
					.optional(),
				browserProxy: proxyOverrideSchema,
				computerUse: z
					.object({ enabled: z.boolean().optional(), binaryPath: z.string().max(4096).optional() })
					.optional(),
				notificationPolicy: z.object({ allowSend: z.boolean().optional() }).optional(),
				webFetchPolicy: z
					.object({
						allowAll: z.boolean().optional(),
						whitelist: z
							.array(
								z.object({
									pattern: z.string(),
									enabled: z.boolean().optional(),
								}),
							)
							.optional(),
						blacklist: z
							.array(
								z.object({
									pattern: z.string(),
									enabled: z.boolean().optional(),
								}),
							)
							.optional(),
						proxy: proxyOverrideSchema,
					})
					.optional(),
				defaultSystemPrompt: z.string().max(50000).optional(),
				// Do not let Zod silently strip a retired field and report a successful edit.
				modelAggregations: z.never().optional(),
				providerOrder: z.array(z.string()).max(50).optional(),
				disabledProviders: z.array(z.string()).max(200).optional(),
				autoExcludedProviders: z.array(z.string().min(1).max(100)).max(200).optional(),
			})
			.partial()
			.optional(),
		requestEvidence: z
			.object({
				ringEnabled: z.boolean(),
				ringRequestBytes: z
					.number()
					.int()
					.min(0)
					.max(MAX_RECORDING_REQUEST_BYTES)
					.refine(
						(value) => value === 0 || value >= MIN_RECORDING_WINDOW_BYTES,
						"Use 0 to disable recording, or at least 1024 bytes",
					),
				ringResponseBytes: z
					.number()
					.int()
					.min(0)
					.max(MAX_RECORDING_RESPONSE_BYTES)
					.refine(
						(value) => value === 0 || value >= MIN_RECORDING_WINDOW_BYTES,
						"Use 0 to disable recording, or at least 1024 bytes",
					),
				autoPin: z.enum(REQUEST_EVIDENCE_AUTO_PIN_VALUES),
			})
			.partial()
			.optional(),
		storageRetention: storageRetentionPatchSchema.optional(),
		tableRetention: tableRetentionPatchSchema.optional(),
		workspace: z
			.object({
				localExecutor: z.boolean(),
				executorRoutes: executorRouteSettingsSchema,
			})
			.partial()
			.optional(),
		outline: z.object({ enabled: z.boolean(), replaceSpec: z.boolean() }).partial().optional(),
		narratorBlocks: z
			.object({
				write: z.boolean(),
				read: z.boolean(),
				compactJson: z.boolean(),
			})
			.partial()
			.optional(),
		auth: z
			.object({
				registrationOpen: z.boolean(),
				trustedProxyCidrs: trustedProxyCidrsSchema,
			})
			.partial()
			.optional(),
		oauth: z
			.object({
				externalWebSocket: z
					.object({
						ticketTtlMs: z.number().int().min(30_000).max(60_000),
						maxTickets: z.number().int().min(1).max(10_000),
						maxFrameBytes: z.number().int().min(4_096).max(262_144),
						allowedOrigins: z.array(externalWebSocketOriginSchema).max(32),
						maxSubscriptionsPerFrame: z.number().int().min(1).max(100),
						maxSubscriptionsPerConnection: z.number().int().min(1).max(200),
						maxGlobalConnections: z.number().int().min(1).max(5_000),
						maxConnectionsPerToken: z.number().int().min(1).max(32),
						maxConnectionsPerGrant: z.number().int().min(1).max(128),
						maxConnectionsPerClient: z.number().int().min(1).max(1_000),
						maxConnectionsPerUser: z.number().int().min(1).max(128),
						maxBufferedAmount: z.number().int().min(65_536).max(8_388_608),
					})
					.partial(),
			})
			.partial()
			.optional(),
		customApiProviders: z.array(customApiProviderSchema).optional(),
		openaiProviders: z.array(openaiProviderSchema).optional(),
		anthropicProviders: z.array(anthropicProviderSchema).optional(),
		nugProviders: z.array(nugProviderSchema).optional(),
		geminiProviders: z.array(geminiProviderSchema).optional(),
		commandCode: z
			.object({
				disabled: z.boolean().optional(),
				apiKey: z.string().optional(),
				baseUrl: z.string().optional(),
				endpoints: z
					.record(z.string(), z.enum(["messages", "completions", "responses"]))
					.optional(),
				proxy: proxyOverrideSchema,
				userAgentMode: userAgentModeSchema,
				customUserAgent: customUserAgentSchema,
				extraHeaders: extraHeadersSchema,
				toolResultImages: toolResultImagesSchema,
			})
			.partial()
			.optional(),
		// Everything else about Antigravity is saved through /settings/antigravity.
		antigravity: z.object({ enabled: z.boolean().optional() }).optional(),
		codex: z
			.object({
				proxy: proxyOverrideSchema,
				loadBalancingMode: z.enum(["priority", "balanced", "tier-balanced"]).optional(),
				tierOrder: codexTierOrderSchema.shape.tierOrder.optional(),
				useWebSearch: z.boolean().optional(),
				useImageGeneration: z.boolean().optional(),
				userAgentMode: userAgentModeSchema,
				customUserAgent: customUserAgentSchema,
				extraHeaders: extraHeadersSchema,
			})
			.partial()
			.optional(),
		clientFingerprint: z
			.object({
				installationId: z.string().uuid().optional(),
				// "" clears the override and falls back to the built-in default.
				claudeCliVersion: z
					.string()
					.trim()
					.refine((value) => value === "" || isValidClaudeCliVersion(value), {
						message: "Claude Code CLI version must look like 2.1.280",
					})
					.optional(),
			})
			.partial()
			.optional(),
		speech: speechSettingsPatchSchema.optional(),
		search: searchSettingsSchema.optional(),
		routines: z
			.object({
				disabledRoutines: z.array(z.string()),
				enabledRoutines: z.array(z.string()),
				toolModes: z.record(z.string(), z.enum(["manual", "auto", "resident"])),
			})
			.partial()
			.optional(),
		update: updateSourceSettingsSchema,
		vnet: z
			.object({
				enabled: z.boolean(),
				relayToken: z.string().optional(),
				allowAnonymousRelay: z.boolean(),
				maxPeersPerNetwork: z.number().int().min(1).max(1024),
				maxMessageBytes: z
					.number()
					.int()
					.min(1024)
					.max(64 * 1024 * 1024),
				udp: z
					.object({
						enabled: z.boolean(),
						host: z.string().min(1).max(255),
						port: z.number().int().min(0).max(65535),
					})
					.partial()
					.optional(),
			})
			.partial()
			.optional(),
		remoteAccess: remoteAccessSettingsSchema.optional(),
		shares: z
			.object({
				defaultExpiryHours: z.number().int().min(1),
				maxFileSizeMb: z.number().int().min(1),
			})
			.partial()
			.optional(),
		/*
		 * Only the enrollment opt-in is patchable here. The rest of `devices` (transfer
		 * concurrency, verify mode) has no UI and is left to the config
		 * file rather than exposed speculatively.
		 *
		 * This one has to be reachable over the API because the UI names it in the
		 * refusal it shows when automatic key delivery is unavailable — and this schema
		 * is `.strict()`, so before being listed the whole PATCH was rejected, making
		 * that instruction impossible to follow without hand-editing settings.json.
		 */
		devices: z
			.object({ allowPlaintextEnrollmentOnPrivateNetwork: z.boolean() })
			.partial()
			.optional(),
	})
	.strict();

export function normalizeLegacySettingsPatch(body: unknown): unknown {
	if (!body || typeof body !== "object" || Array.isArray(body)) return body;
	const draft = { ...(body as Record<string, unknown>) };
	stripObsoleteSettingsKeys(draft);
	const rawAgent = draft.agent;
	if (rawAgent && typeof rawAgent === "object" && !Array.isArray(rawAgent)) {
		const agent = { ...(rawAgent as Record<string, unknown>) };
		if (agent.defaultPermissionMode === "plan") {
			agent.defaultPermissionMode = "default";
			agent.defaultStartInPlanMode = true;
		}
		if (!("dangerSkipReadOnlyConfirmations" in agent) && "yoloSkipReadOnlyConfirmations" in agent) {
			agent.dangerSkipReadOnlyConfirmations = agent.yoloSkipReadOnlyConfirmations;
		}
		if ("dangerReflectionLevel" in agent) {
			agent.dangerReflectionEnabled = agent.dangerReflectionLevel !== "off";
		} else if ("dangerReflectionEnabled" in agent) {
			agent.dangerReflectionLevel = agent.dangerReflectionEnabled === false ? "off" : "standard";
		}
		// Legacy clients still send `agent.requestDump*`; an explicit section wins.
		const legacyEvidence = requestEvidenceFromLegacyAgent(agent);
		if (legacyEvidence) {
			const explicit =
				draft.requestEvidence && typeof draft.requestEvidence === "object"
					? (draft.requestEvidence as Record<string, unknown>)
					: {};
			draft.requestEvidence = { ...legacyEvidence, ...explicit };
			stripLegacyRequestDumpKeys(agent);
		}
		draft.agent = agent;
	}
	return draft;
}

export const settingsRoutes = new Hono();
settingsRoutes.route("/data-directory-security", dataDirectorySecurityRoutes);
settingsRoutes.route("/antigravity", antigravityRoutes);

/** Mask an API key for safe display (show last 4 chars). */
function maskApiKey(key?: string): string {
	return maskSecret(key);
}

function maskVNetSettings(vnet: NarraForkSettings["vnet"]): NarraForkSettings["vnet"] {
	if (!vnet) return undefined;
	return {
		...vnet,
		relayToken: vnet.relayToken ? maskApiKey(vnet.relayToken) : "",
	};
}

function maskSearchProviderBaseUrl(
	provider: NonNullable<NarraForkSettings["search"]>["customProviders"][number],
): string {
	if (provider.protocol !== "tavily-mcp" || !provider.baseUrl) return provider.baseUrl;
	try {
		const url = new URL(provider.baseUrl);
		const key = url.searchParams.get("tavilyApiKey");
		if (key) url.searchParams.set("tavilyApiKey", maskApiKey(key));
		return url.toString();
	} catch {
		return provider.baseUrl;
	}
}

function restoreMaskedSearchProviderBaseUrl(
	provider: NonNullable<NarraForkSettings["search"]>["customProviders"][number],
	existing: NonNullable<NarraForkSettings["search"]>["customProviders"][number] | undefined,
): void {
	if (provider.protocol !== "tavily-mcp" || !provider.baseUrl || !existing?.baseUrl) return;
	try {
		const nextUrl = new URL(provider.baseUrl);
		const nextKey = nextUrl.searchParams.get("tavilyApiKey");
		if (!nextKey?.startsWith("*")) return;
		const existingUrl = new URL(existing.baseUrl);
		const existingKey = existingUrl.searchParams.get("tavilyApiKey");
		if (!existingKey) return;
		nextUrl.searchParams.set("tavilyApiKey", existingKey);
		provider.baseUrl = nextUrl.toString();
	} catch {
		// Leave malformed URLs untouched; validation/normalization handles them later.
	}
}

function restoreMaskedSearchProvider(
	provider: NonNullable<NarraForkSettings["search"]>["customProviders"][number],
	existing: NonNullable<NarraForkSettings["search"]>["customProviders"][number] | undefined,
): void {
	if (provider.apiKey?.startsWith("*")) provider.apiKey = existing?.apiKey ?? "";
	const headers = provider.headers;
	if (headers) {
		for (const [key, value] of Object.entries(headers)) {
			if (isSensitiveHeaderName(key) && value.startsWith("*")) {
				headers[key] = existing?.headers?.[key] ?? "";
			}
		}
	}
	restoreMaskedSearchProviderBaseUrl(provider, existing);
}

function maskSearchSettings(search: NarraForkSettings["search"]): NarraForkSettings["search"] {
	if (!search) return undefined;
	return {
		...search,
		customProviders: (search.customProviders ?? []).map((provider) => ({
			...provider,
			baseUrl: maskSearchProviderBaseUrl(provider),
			apiKey: provider.apiKey ? maskApiKey(provider.apiKey) : "",
			headers: Object.fromEntries(
				Object.entries(provider.headers ?? {}).map(([key, value]) => [
					key,
					isSensitiveHeaderName(key) && value ? maskApiKey(value) : value,
				]),
			),
		})),
	};
}

function isWildcardListenHost(host: string): boolean {
	return host === "0.0.0.0" || host === "::" || host === "[::]";
}

function formatUrlHost(host: string): string {
	const normalized = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
	return normalized.includes(":") ? `[${normalized}]` : normalized;
}

export function buildServerRestartUrl(
	requestUrl: string,
	host: string,
	port: number,
	tlsEnabled: boolean,
): string {
	// host/port/protocol must come from the actual listener, never from configured auto-lan intent.
	const redirectHost = isWildcardListenHost(host) ? new URL(requestUrl).hostname : host;
	return `${tlsEnabled ? "https" : "http"}://${formatUrlHost(redirectHost)}:${port}`;
}

/**
 * Check whether the configured summary model's provider is available.
 * Uses a lightweight check (no actual API call) — just verifies the provider
 * can be resolved and instantiated.
 */
function checkSummaryModelAvailable(summaryModel: string): boolean {
	if (!summaryModel) return false;
	try {
		resolveProviderAndModel(summaryModel);
		return true;
	} catch {
		return false;
	}
}

/**
 * The `auth` block of the settings response: `maskAuthSettings` without the LDAP
 * directory, which the authentication page reads from `GET /api/admin/auth-config`.
 */
function publicAuthSettings(auth: NarraForkSettings["auth"]) {
	const { ldap: _directory, ...rest } = maskAuthSettings(auth);
	return rest;
}

/**
 * The fingerprint group as the settings page should read it.
 *
 * The disk loader merges the settings file without applying the PATCH schema, so a
 * hand-edited file can carry a version that is not a string. The request path already
 * falls back for such a value; report the same state here (absent) so the page shows the
 * built-in default instead of a value the wire never uses — and never hands a non-string
 * to the editor, which would fail to render.
 */
function normalizeClientFingerprintForResponse(
	fingerprint: NarraForkSettings["clientFingerprint"],
): NarraForkSettings["clientFingerprint"] {
	if (!fingerprint || typeof fingerprint !== "object") return undefined;
	const { claudeCliVersion, ...rest } = fingerprint as Record<string, unknown>;
	return {
		...rest,
		...(isValidClaudeCliVersion(claudeCliVersion)
			? { claudeCliVersion: claudeCliVersion.trim() }
			: {}),
	} as NarraForkSettings["clientFingerprint"];
}

/** Discovered models and availability per connection: the model lists every view carries. */
async function buildModelListFields(source: NarraForkSettings) {
	const commandCodeCatalog = peekCommandCodeModels(
		source.commandCode?.apiKey,
		source.commandCode?.baseUrl,
	);
	const antigravityModels = cachedAgyModels(source.antigravity).map((model) => model.id);
	return {
		providerReadiness: await listProviderReadiness(),
		// Executable-plugin providers, grouped per provider prefix. Read straight from
		// the in-memory registry; no plugin process is started to build this.
		pluginProviderModelsGrouped: listPluginProviderModelGroups(pluginProviderRegistry),
		openaiModels: getOpenaiCachedModels(),
		openaiModelsGrouped: getOpenaiCachedModelsGrouped(),
		anthropicModelsGrouped: getAnthropicCachedModelsGrouped(),
		nugModelsGrouped: getNugCachedModelsGrouped(source.nugProviders ?? []),
		geminiModelsGrouped: getGeminiCachedModelsGrouped(),
		codexAvailable: getCodexManager().hasAvailableCredentials(codexAccountScope(source, "codex")),
		codexGroups: extraCodexGroups(source).map(({ id, prefix, name }) => ({
			id,
			prefix,
			name,
			available: getCodexManager().hasAvailableCredentials(codexAccountScope(source, prefix)),
		})),
		codexModels: getBuiltinCodexModels(),
		commandcodeAvailable: hasConfiguredCommandCodeProvider(),
		commandcodeModels: commandCodeCatalog.models,
		commandcodeModelsPending: commandCodeCatalog.pending,
		antigravityAvailable: antigravityModels.length > 0,
		antigravityModels,
	};
}

/**
 * GET /api/settings for regular users: the listed stored fields plus the model lists.
 * Fields are named one by one here and in {@link regularSettingsView}.
 */
async function buildRegularSettingsResponse(source: NarraForkSettings) {
	return {
		...regularSettingsView(source),
		...(await buildModelListFields(source)),
		tokendance: regularTokenDanceView(getTokenDanceConnection()),
	};
}

/** The administrator's view: the settings forms read it and write it back. */
async function buildSettingsResponse(
	source: NarraForkSettings,
	extra?: { serverRestarting?: boolean; newUrl?: string },
) {
	const safeSource = { ...source } as NarraForkSettings & Record<string, unknown>;
	// The picker receives only the applicable rule; stored exceptions and undo data are admin-only.
	safeSource.agent = { ...safeSource.agent };
	delete safeSource.agent.modelRouting;
	delete safeSource.agent.modelRoutingGrants;
	// Never expose pending migration data, even if the file could not yet be saved.
	if ("modelAggregations" in safeSource.agent) delete safeSource.agent.modelAggregations;
	// MCP servers have their own routes and view (routes/mcp.ts).
	delete safeSource.mcpServers;
	stripObsoleteSettingsKeys(safeSource);
	return {
		...safeSource,
		...(await buildModelListFields(source)),
		// Explicit override prevents backend credentials leaking through the spread.
		tokendance: getTokenDanceConnection(),
		providerBalanceGenerations: getProviderBalanceGenerations(),
		// Credentials that stopped the move to credentials.json; the providers page lists them.
		credentialMigrationConflicts: getCredentialMigrationConflicts(),
		// Mask TLS passphrase
		server: {
			...source.server,
			tls: source.server.tls
				? {
						...source.server.tls,
						passphrase: source.server.tls.passphrase ? "********" : undefined,
					}
				: undefined,
		},
		auth: publicAuthSettings(source.auth),
		// Multi-provider — mask all keys
		customApiProviders: (source.customApiProviders ?? []).map((p) => ({
			...p,
			apiKey: p.apiKey ? maskApiKey(p.apiKey) : "",
			quotaAccessToken: p.quotaAccessToken ? maskApiKey(p.quotaAccessToken) : "",
		})),
		openaiProviders: (source.openaiProviders ?? []).map((p) => ({
			...p,
			apiKey: p.apiKey ? maskApiKey(p.apiKey) : "",
		})),
		anthropicProviders: (source.anthropicProviders ?? []).map((p) => ({
			...p,
			apiKey: p.apiKey ? maskApiKey(p.apiKey) : "",
		})),
		nugProviders: (source.nugProviders ?? []).map((p) => ({
			...p,
			apiKey: p.apiKey ? maskApiKey(p.apiKey) : "",
			oauthClientSecret: p.oauthClientSecret ? maskApiKey(p.oauthClientSecret) : "",
		})),
		// 与其它 provider 一致：只回传脱敏值，前端据此提示"已保存"。
		commandCode: {
			...source.commandCode,
			apiKey: source.commandCode?.apiKey ? maskApiKey(source.commandCode.apiKey) : "",
		},
		geminiProviders: (source.geminiProviders ?? []).map((p) => ({
			...p,
			apiKey: p.apiKey ? maskApiKey(p.apiKey) : "",
		})),
		vnet: maskVNetSettings(source.vnet),
		speech: redactSpeechSettings(source.speech),
		search: maskSearchSettings(source.search),
		clientFingerprint: normalizeClientFingerprintForResponse(source.clientFingerprint),
		// Background table cleanup windows at their defaults, for the reset/"default" hints.
		tableRetentionDefaults: tableRetentionDefaults(),
		// The cleanup job runs on SQLite only, so on PostgreSQL the windows are stored but unused.
		tableRetentionActive: activeDatabaseBackend === "sqlite",
		// The built-in CLI version, so the settings page can show what an empty
		// `clientFingerprint.claudeCliVersion` falls back to.
		defaultClaudeCliVersion: DEFAULT_CLAUDE_CLI_VERSION,
		// Label and availability for every channel, including plugin-contributed ones whose
		// names the frontend cannot derive from settings alone. Synchronous registry reads.
		searchChannelInfo: listSearchChannels().map((channel) => ({
			id: channel.id,
			kind: channel.kind,
			label: channel.label,
			available: channel.available,
		})),
		builtinModelContextWindows: getBuiltinModelContextWindows(getBuiltinCodexModels(), "codex"),
		lanAddresses: getLanAddresses(),
		summaryModelAvailable: checkSummaryModelAvailable(source.agent.summaryModel),
		...(extra?.serverRestarting && {
			serverRestarting: true,
			newUrl: extra.newUrl,
		}),
	};
}

/** Return IDs present in `oldList` but absent from `newList`. */
function getRemovedProviderIds(
	oldList: { id: string }[] | undefined,
	newList: { id: string }[] | undefined,
): string[] {
	const newIds = new Set((newList ?? []).map((p) => p.id));
	return (oldList ?? []).filter((p) => !newIds.has(p.id)).map((p) => p.id);
}

function uniqueIds(ids: string[]): string[] {
	return [...new Set(ids.filter(Boolean))];
}

function getCustomApiProviderIdsLeavingFamily(
	prev: NarraForkSettings["customApiProviders"],
	next: NarraForkSettings["customApiProviders"],
	family: "openai" | "anthropic" | "gemini",
): string[] {
	const inFamily = (
		protocol: NonNullable<NarraForkSettings["customApiProviders"]>[number]["protocol"],
	) => {
		if (family === "openai") return isOpenAICustomApiProtocol(protocol);
		if (family === "anthropic") return isAnthropicCustomApiProtocol(protocol);
		return isGeminiCustomApiProtocol(protocol);
	};
	const nextById = new Map((next ?? []).map((provider) => [provider.id, provider]));
	return (prev ?? [])
		.filter((provider) => {
			const nextProvider = nextById.get(provider.id);
			if (!nextProvider) return false;
			return inFamily(provider.protocol) && !inFamily(nextProvider.protocol);
		})
		.map((provider) => provider.id);
}

function getGeminiTransportChangedProviderIds(
	prev: NarraForkSettings["customApiProviders"],
	next: NarraForkSettings["customApiProviders"],
): string[] {
	const nextById = new Map((next ?? []).map((provider) => [provider.id, provider]));
	return (prev ?? [])
		.filter((provider) => {
			if (!isGeminiCustomApiProtocol(provider.protocol)) return false;
			const nextProvider = nextById.get(provider.id);
			if (!nextProvider || !isGeminiCustomApiProtocol(nextProvider.protocol)) return false;
			return (
				(provider.geminiTransport ?? "generate-content") !==
				(nextProvider.geminiTransport ?? "generate-content")
			);
		})
		.map((provider) => provider.id);
}

/**
 * Custom API providers whose KIMI USAGE identity changed.
 *
 * Narrower than the quota test: the usage endpoint is addressed by `baseUrl` and
 * authenticated by `apiKey`, and nothing else affects what it returns. `disabled`
 * counts too — a disabled provider stops being refreshed, so leaving its numbers
 * cached would show a quota that is no longer being updated.
 */
function getCustomApiProviderIdsWithKimiIdentityChanges(
	prev: NarraForkSettings["customApiProviders"],
	next: NarraForkSettings["customApiProviders"],
): string[] {
	const nextById = new Map((next ?? []).map((provider) => [provider.id, provider]));
	return (prev ?? [])
		.filter((provider) => {
			const nextProvider = nextById.get(provider.id);
			if (!nextProvider) return false;
			return (
				provider.baseUrl !== nextProvider.baseUrl ||
				provider.apiKey !== nextProvider.apiKey ||
				Boolean(provider.disabled) !== Boolean(nextProvider.disabled)
			);
		})
		.map((provider) => provider.id);
}

function getCustomApiProviderIdsWithQuotaIdentityChanges(
	prev: NarraForkSettings["customApiProviders"],
	next: NarraForkSettings["customApiProviders"],
): string[] {
	const nextById = new Map((next ?? []).map((provider) => [provider.id, provider]));
	return (prev ?? [])
		.filter((provider) => {
			const nextProvider = nextById.get(provider.id);
			if (!nextProvider) return false;
			return (
				provider.prefix !== nextProvider.prefix ||
				provider.baseUrl !== nextProvider.baseUrl ||
				provider.apiKey !== nextProvider.apiKey ||
				provider.protocol !== nextProvider.protocol ||
				provider.geminiTransport !== nextProvider.geminiTransport ||
				provider.codexAccountId !== nextProvider.codexAccountId
			);
		})
		.map((provider) => provider.id);
}

/**
 * After settings are saved, detect providers that were removed and purge their
 * in-memory + on-disk model caches so no stale data lingers.
 */
function purgeRemovedProviderCaches(prev: NarraForkSettings, next: NarraForkSettings): void {
	const removedCustomApiIds = getRemovedProviderIds(
		prev.customApiProviders,
		next.customApiProviders,
	);
	const staleOpenaiCustomApiIds = uniqueIds([
		...removedCustomApiIds,
		...getCustomApiProviderIdsLeavingFamily(
			prev.customApiProviders,
			next.customApiProviders,
			"openai",
		),
	]);
	const staleAnthropicCustomApiIds = uniqueIds([
		...removedCustomApiIds,
		...getCustomApiProviderIdsLeavingFamily(
			prev.customApiProviders,
			next.customApiProviders,
			"anthropic",
		),
	]);
	const staleGeminiCustomApiIds = uniqueIds([
		...removedCustomApiIds,
		...getCustomApiProviderIdsLeavingFamily(
			prev.customApiProviders,
			next.customApiProviders,
			"gemini",
		),
		...getGeminiTransportChangedProviderIds(prev.customApiProviders, next.customApiProviders),
	]);
	const purges: Array<{ type: string; ids: string[]; fn: (ids: string[]) => void }> = [
		{
			type: "openai",
			ids: staleOpenaiCustomApiIds,
			fn: purgeOpenaiProviderCache,
		},
		{
			type: "anthropic",
			ids: staleAnthropicCustomApiIds,
			fn: purgeAnthropicProviderCache,
		},
		{
			type: "nug",
			ids: getRemovedProviderIds(prev.nugProviders, next.nugProviders),
			fn: purgeNugProviderCache,
		},
		{
			type: "gemini",
			ids: staleGeminiCustomApiIds,
			fn: purgeGeminiProviderCache,
		},
	];

	for (const { type, ids, fn } of purges) {
		if (ids.length) {
			fn(ids);
			logger.info("Purged provider model cache", { type, removedIds: ids });
		}
	}
	const staleCustomApiQuotaIds = uniqueIds([
		...removedCustomApiIds,
		...getCustomApiProviderIdsWithQuotaIdentityChanges(
			prev.customApiProviders,
			next.customApiProviders,
		),
	]);
	if (staleCustomApiQuotaIds.length) {
		purgeCustomApiQuotaCache(staleCustomApiQuotaIds);
		logger.info("Purged custom API quota cache", { providerIds: staleCustomApiQuotaIds });
	}
	// Quota purge resolves the first credential id before a deleted provider loses its keys.
	for (const id of removedCustomApiIds) getProviderKeyStore().removeProvider(id);
	// Kimi usage keys off (baseUrl, apiKey) only, so it uses its OWN staleness test
	// rather than the quota one: that set also fires on `protocol`,
	// `geminiTransport` and `codexAccountId`, none of which changes what the usage
	// endpoint returns — throwing the cache away for them just forces a needless
	// upstream refetch.
	const staleKimiUsageIds = uniqueIds([
		...removedCustomApiIds,
		...getCustomApiProviderIdsWithKimiIdentityChanges(
			prev.customApiProviders,
			next.customApiProviders,
		),
	]);
	if (staleKimiUsageIds.length) {
		purgeKimiUsageCache(staleKimiUsageIds);
	}

	// Collect prefixes of removed providers — needed to purge agent-level fields
	// (summaryModel, hiddenModels, provider-model overrides, customModels) that reference stale models.
	const removedPrefixes = new Set<string>();
	const removedProviderGroups = [
		{ ids: removedCustomApiIds, providers: prev.customApiProviders },
		{
			ids: getRemovedProviderIds(prev.nugProviders, next.nugProviders),
			providers: prev.nugProviders,
		},
	];
	for (const { ids, providers } of removedProviderGroups) {
		if (!ids.length) continue;
		const idSet = new Set(ids);
		for (const p of providers ?? []) {
			if (idSet.has(p.id)) removedPrefixes.add(p.prefix ?? "");
		}
	}
	// Don't purge empty-prefix entries (would match everything)
	removedPrefixes.delete("");
	if (removedPrefixes.size === 0) return;

	if (purgeStaleAgentModelRefs(next, (prefix) => removedPrefixes.has(prefix))) {
		logger.info("Purged stale agent references to removed providers", {
			prefixes: [...removedPrefixes],
		});
	}
}

settingsRoutes.get("/", async (c) => {
	return c.get("user").role === "admin"
		? c.json(await buildSettingsResponse(settings))
		: c.json(await buildRegularSettingsResponse(settings));
});

settingsRoutes.get("/runtime", (c) =>
	c.json(buildRuntimeSettings(settings, c.get("user").role === "admin")),
);

// Where each local capability runs (workspace.executorRoutes) and how often it fell back.
settingsRoutes.get("/executor-routes", requireAdmin, (c) => {
	const response: ExecutorRoutesResponse = {
		localExecutor: settings.workspace?.localExecutor !== false,
		routes: executorRouteStatuses(),
	};
	return c.json(response);
});

// What "follow the system proxy" resolves to, for the proxy page.
settingsRoutes.get("/system-proxy", requireAdmin, async (c) => c.json(await describeSystemProxy()));

settingsRoutes.get("/context-thresholds", (c) => {
	const model = c.req.query("model") ?? "";
	const provider = c.req.query("provider") ?? "";
	const thresholds = getContextThresholds(model, provider);
	return c.json(thresholds);
});

// --- Test model endpoint ---

const testModelSchema = z.object({
	model: modelReferenceSchema,
	prompt: z.string().min(1).max(10000),
});

function buildModelTestDiagnostics(options: {
	diagnosticId: string;
	model: string;
	resolvedProvider: string;
	resolvedModel: string;
	startedAt: number;
	requests: CapturedRequest[];
	verbose: boolean;
	error?: unknown;
}) {
	return {
		id: options.diagnosticId,
		model: options.model,
		resolvedProvider: options.resolvedProvider,
		resolvedModel: options.resolvedModel,
		createdAt: new Date().toISOString(),
		durationMs: Math.max(0, Date.now() - options.startedAt),
		runtime: {
			name: "Bun",
			version: Bun.version,
			platform: process.platform,
			arch: process.arch,
		},
		verbose: {
			enabled: options.verbose,
			destination: "server_stdout",
			includesSensitiveHeaders: false,
			redaction: "safe_allowlist",
		},
		requests: options.requests,
		error: options.error === undefined ? undefined : serializeDiagnosticError(options.error),
	};
}

settingsRoutes.post("/test-model", requireAdmin, async (c) => {
	const body = await c.req.json();
	const parsed = testModelSchema.safeParse(body);
	if (!parsed.success) {
		throw new ValidationError(parsed.error.issues.map((i) => i.message).join(", "));
	}
	const { model, prompt } = parsed.data;

	let resolved: ReturnType<typeof resolveProviderAndModel>;
	try {
		resolved = resolveProviderAndModel(model);
	} catch (err) {
		return c.json(
			{
				error: redactDiagnosticText(
					err instanceof Error ? err.message : "Unknown provider or model",
				),
			},
			400,
		);
	}

	const capture = createUrlCapture({ verbose: true });
	const diagnosticId = generateShortId();
	const startedAt = Date.now();
	logger.info("Model test verbose trace starting", {
		diagnosticId,
		model,
		resolvedProvider: resolved.provider,
		resolvedModel: resolved.model,
		userId: c.get("user").sub,
		verbose: capture.verbose,
	});
	try {
		const result = await capture.run(() =>
			agentGenerateWithMetaResolved(prompt, resolved, undefined, undefined, {
				kind: "settings_test",
				userId: c.get("user").sub,
			}),
		);
		const diagnostics = buildModelTestDiagnostics({
			diagnosticId,
			model,
			resolvedProvider: resolved.provider,
			resolvedModel: resolved.model,
			startedAt,
			requests: capture.requests,
			verbose: capture.verbose,
		});
		logger.info("Model test verbose trace completed", {
			diagnosticId,
			model,
			resolvedProvider: resolved.provider,
			resolvedModel: resolved.model,
			durationMs: diagnostics.durationMs,
			requestCount: diagnostics.requests.length,
		});
		return c.json({
			text: result.text,
			requestUrls: capture.requests.map(({ url, method }) => ({ url, method })),
			diagnostics,
		});
	} catch (err) {
		const message = redactDiagnosticText(err instanceof Error ? err.message : String(err));
		const diagnostics = buildModelTestDiagnostics({
			diagnosticId,
			model,
			resolvedProvider: resolved.provider,
			resolvedModel: resolved.model,
			startedAt,
			requests: capture.requests,
			verbose: capture.verbose,
			error: err,
		});
		logger.warn("Model test failed", {
			diagnosticId,
			model,
			resolvedProvider: resolved.provider,
			resolvedModel: resolved.model,
			durationMs: diagnostics.durationMs,
			error: diagnostics.error,
			requests: diagnostics.requests,
		});
		return c.json(
			{
				error: message,
				requestUrls: capture.requests.map(({ url, method }) => ({ url, method })),
				diagnostics,
			},
			502,
		);
	}
});

const testSearchSchema = z.object({
	query: z.string().min(2).max(1000),
	purpose: z.string().max(1000).optional(),
	channelId: z.string().optional(),
	channel: searchChannelSchema
		.extend({ model: z.union([z.literal(""), modelReferenceSchema]).optional() })
		.optional(),
	customProvider: customSearchProviderSchema.optional(),
});

settingsRoutes.post("/search/test", requireAdmin, async (c) => {
	const body = await c.req.json();
	const parsed = testSearchSchema.safeParse(body);
	if (!parsed.success) {
		throw new ValidationError(parsed.error.issues.map((i) => i.message).join(", "));
	}
	const customProvider = parsed.data.customProvider;
	if (customProvider) {
		restoreMaskedSearchProvider(
			customProvider,
			settings.search?.customProviders.find((item) => item.id === customProvider.id),
		);
	}
	try {
		const result = await testSearchChannel(
			{
				query: parsed.data.query,
				purpose: parsed.data.purpose,
				channelId: parsed.data.channelId,
				locale: "zh-CN",
				signal: c.req.raw.signal,
				userId: c.get("user").sub,
			},
			{ channel: parsed.data.channel, customProvider: parsed.data.customProvider },
		);
		return c.json(result);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		logger.warn("Search channel test failed", { error: message, channelId: parsed.data.channelId });
		return c.json({ error: message }, 502);
	}
});

settingsRoutes.get("/search/protocols", (c) => {
	return c.json(PROTOCOL_REGISTRY);
});

/**
 * Check and canonicalize the `auto:` model values a settings patch writes. Only values that
 * differ from what is saved are checked: the UI sends the whole agent section, and a value
 * saved before a catalog change must not make every later save fail.
 */
function normalizeChangedAutoModelValues(
	patch: {
		defaultModel?: string;
		summaryModel?: string;
		translationModel?: string;
		promptOptimizeModel?: string;
		subagentModels?: Partial<Record<string, string>>;
		subagentAllowedModels?: Partial<Record<string, string[]>>;
	},
	saved: NarraForkSettings["agent"],
): void {
	for (const key of [
		"defaultModel",
		"summaryModel",
		"translationModel",
		"promptOptimizeModel",
	] as const) {
		const value = patch[key];
		if (value !== undefined && value !== saved[key]) {
			patch[key] = normalizeAutoModelValueForSave(value);
		}
	}
	const savedSubagent = (saved.subagentModels ?? {}) as Partial<Record<string, string>>;
	for (const [type, value] of Object.entries(patch.subagentModels ?? {})) {
		if (value !== undefined && value !== savedSubagent[type] && patch.subagentModels) {
			patch.subagentModels[type] = normalizeAutoModelValueForSave(value);
		}
	}
	const savedPools = (saved.subagentAllowedModels ?? {}) as Partial<Record<string, string[]>>;
	for (const [type, pool] of Object.entries(patch.subagentAllowedModels ?? {})) {
		if (!pool || !patch.subagentAllowedModels) continue;
		const before = new Set(savedPools[type] ?? []);
		patch.subagentAllowedModels[type] = pool.map((entry) =>
			before.has(entry) ? entry : normalizeAutoModelValueForSave(entry),
		);
	}
}

const MAX_REPORTED_SETTINGS_ISSUES = 3;

/**
 * Name the rejected fields: the settings page saves several pages at once, so "which one" is
 * what the user needs. Only paths and Zod's messages are reported, never the submitted values.
 */
function rejectedSettingsError(
	issues: readonly { path: PropertyKey[]; message: string }[],
): ValidationError {
	const reported = issues
		.slice(0, MAX_REPORTED_SETTINGS_ISSUES)
		.map(({ path, message }) => ({ path: path.map(String).join("."), message }));
	const detail = reported
		.map(({ path, message }) => (path ? `${path}: ${message}` : message))
		.join("; ");
	return new ValidationError(
		renderErrorMessage("VALIDATION_FAILED", { detail }),
		"VALIDATION_ERROR",
		{ messageCode: "VALIDATION_FAILED", messageParams: { detail } },
		{ issues: reported },
	);
}

settingsRoutes.patch("/", requireAdmin, async (c) => {
	const requestStartedAt = performance.now();
	return settingsUpdateLock.acquire("settings", async () => {
		const lockAcquiredAt = performance.now();
		const body = normalizeLegacySettingsPatch(await c.req.json());
		const parsed = updateSettingsSchema.safeParse(body);
		if (!parsed.success) {
			// Never serialize speech credential-bearing validation paths or rejected input.
			if (parsed.error.issues.some((issue) => issue.path[0] === "speech")) {
				throw new ValidationError("Invalid speech settings patch");
			}
			throw rejectedSettingsError(parsed.error.issues);
		}

		const current = structuredClone(settings);
		const { expectedUpdateSettingsKey, modelProtocolChange, ...validated } = parsed.data;
		if (modelProtocolChange) {
			const { model, protocol, expected } = modelProtocolChange;
			const { provider, model: bare } = parseModelId(model);
			if (
				!provider ||
				!bare.trim() ||
				validated.agent?.modelProtocols ||
				validated.agent?.modelProtocolOverrides
			)
				throw new ValidationError("Expected a single provider:model protocol change");
			const agent = current.agent;
			const previous =
				agent.modelProtocolOverrides?.[model] ?? agent.modelProtocols?.[model] ?? null;
			if (previous !== expected)
				return c.json(
					{
						error: "Model protocol changed. Reopen model settings and try again.",
						code: "MODEL_PROTOCOL_CHANGED",
					},
					409,
				);
			if (protocol !== null && !switchableModelProtocols(provider, model).includes(protocol))
				throw new ValidationError("Unsupported protocol for this model");
			// Migrate just the binding being edited. Clearing it must not expose a hidden legacy value.
			delete agent.modelProtocolOverrides?.[model];
			if (protocol === null) delete agent.modelProtocols?.[model];
			else {
				agent.modelProtocols ??= {};
				agent.modelProtocols[model] = protocol;
			}
		}
		// Check inside the same lock as the save; a preceding GET cannot prevent races.
		if (
			expectedUpdateSettingsKey !== undefined &&
			expectedUpdateSettingsKey !== updateSettingsKey(current.update)
		) {
			return c.json(
				{ error: "Update settings changed. Check again.", code: "UPDATE_SOURCE_CHANGED" },
				409,
			);
		}

		const effectiveCustomApiProviders =
			validated.customApiProviders ??
			deriveCustomApiProvidersFromLegacy(
				validated.openaiProviders ?? current.openaiProviders,
				validated.anthropicProviders ?? current.anthropicProviders,
				validated.geminiProviders ?? current.geminiProviders,
			);

		// Validate provider prefix conflicts — reserved prefixes and cross-provider duplicates
		{
			// `auto` selects a source for `auto:<model>` values (shared/auto-model.ts).
			const RESERVED_PREFIXES = new Set([
				"codex",
				...extraCodexGroups(current).map((group) => group.prefix),
				"tokendance",
				"auto",
				ANTIGRAVITY_PROVIDER,
				"__agg__",
				"__unavailable__",
			]);
			// A connection that had this prefix before the built-in provider existed keeps it until
			// that provider is turned on.
			const agyOwnerId =
				(validated.antigravity?.enabled ?? isAgyEnabled(current.antigravity))
					? undefined
					: agyPrefixOwner(current)?.id;
			const allPrefixes: Array<{
				prefix: string;
				source: string;
				legacyTokenDance?: boolean;
				legacyAgy?: boolean;
			}> = [];
			const previousCustomProviders = [
				...(current.customApiProviders ?? []),
				...(current.openaiProviders ?? []),
				...(current.anthropicProviders ?? []),
				...(current.geminiProviders ?? []),
			];
			for (const p of effectiveCustomApiProviders) {
				if (p.prefix) {
					allPrefixes.push({
						prefix: p.prefix,
						source: `Custom API "${p.name || p.id}"`,
						legacyAgy: p.prefix === ANTIGRAVITY_PROVIDER && p.id === agyOwnerId,
						legacyTokenDance: isLegacyTokenDancePrefixAllowed(
							p,
							previousCustomProviders,
							!!current.tokendance?.apiKey,
						),
					});
				}
			}
			for (const p of validated.nugProviders ?? current.nugProviders ?? []) {
				if (p.prefix)
					allPrefixes.push({
						prefix: p.prefix,
						source: `NUG "${p.name || p.id}"`,
						legacyAgy: p.prefix === ANTIGRAVITY_PROVIDER && p.id === agyOwnerId,
						legacyTokenDance: isLegacyTokenDancePrefixAllowed(
							p,
							current.nugProviders ?? [],
							!!current.tokendance?.apiKey,
						),
					});
			}
			// Check reserved prefix conflicts
			for (const { prefix, source, legacyTokenDance, legacyAgy } of allPrefixes) {
				if (RESERVED_PREFIXES.has(prefix) && !legacyTokenDance && !legacyAgy) {
					throw new ValidationError(
						`Provider prefix "${prefix}" is reserved (built-in provider). ` +
							`Please choose a different prefix for ${source}.`,
					);
				}
			}
			// Check cross-provider duplicate prefixes
			const seen = new Map<string, string>();
			for (const { prefix, source } of allPrefixes) {
				const existing = seen.get(prefix);
				if (existing) {
					throw new ValidationError(
						`Duplicate provider prefix "${prefix}" found in ${existing} and ${source}. ` +
							`Each provider must have a unique prefix.`,
					);
				}
				seen.set(prefix, source);
			}
		}

		const oldHost = current.server.host;
		const oldPort = current.server.port;
		const oldTls = current.server.tls;
		const oldVNet = current.vnet;

		if (validated.agent) normalizeChangedAutoModelValues(validated.agent, current.agent);
		// The switch and the executable path are separate settings: a patch naming one keeps the other.
		if (validated.agent?.computerUse) {
			validated.agent.computerUse = {
				...current.agent.computerUse,
				...validated.agent.computerUse,
			};
		}
		// Likewise the fetch proxy (proxy page) and the URL rules (tool permissions page).
		if (validated.agent?.webFetchPolicy) {
			validated.agent.webFetchPolicy = {
				...current.agent.webFetchPolicy,
				...validated.agent.webFetchPolicy,
			};
		}
		for (const [type, pool] of Object.entries(
			validated.agent?.subagentModelReasoningEfforts ?? {},
		)) {
			const saved = current.agent.subagentModelReasoningEfforts?.[type as SubagentPoolType];
			for (const [model, effort] of Object.entries(pool ?? {})) {
				if (saved?.[model] !== effort && !parseModelSelection(model))
					throw new ValidationError("Choose a valid model for the subagent reasoning effort.");
			}
		}
		for (const channel of validated.search?.channels ?? []) {
			if (
				channel.model &&
				!parseModelSelection(channel.model) &&
				!current.search?.channels.some(
					(saved) => saved.id === channel.id && saved.model === channel.model,
				)
			)
				throw new ValidationError("Choose a valid search model.");
		}

		// An explicit "" from the UI means "auto" — drop the stored tier instead of
		// persisting an invalid empty value.
		if (validated.agent && "defaultReasoningEffort" in validated.agent) {
			if (validated.agent.defaultReasoningEffort === "") {
				validated.agent.defaultReasoningEffort = undefined;
				delete current.agent.defaultReasoningEffort;
			}
		}

		// Preserve TLS passphrase if masked or empty (don't overwrite with placeholder)
		if (validated.server?.tls) {
			if (!validated.server.tls.passphrase || validated.server.tls.passphrase === "********") {
				validated.server.tls.passphrase = oldTls?.passphrase;
			}
		}

		// Preserve real VNet relay token when the client sends a masked display value.
		if (validated.vnet?.relayToken?.startsWith("*")) {
			validated.vnet.relayToken = current.vnet?.relayToken;
		}

		// A newly chosen default project directory must already exist: nothing creates it,
		// and a missing default leaves every new session without a working directory.
		// Re-saving an unchanged value is allowed even if it has since disappeared, so an
		// unrelated settings save never fails on it.
		const nextProjectDir = validated.paths?.defaultProjectDir;
		if (nextProjectDir && nextProjectDir !== current.paths.defaultProjectDir) {
			const status = getProjectDirStatus(nextProjectDir, getHome());
			if (status.state !== "valid") {
				throw new ValidationError(
					`Default project directory is not an existing directory: ${status.path ?? nextProjectDir}`,
					"PROJECT_DIR_NOT_FOUND",
				);
			}
		}

		// Validate TLS cert/key files exist when enabling TLS
		if (validated.server?.tls?.enabled) {
			const { certFile, keyFile } = validated.server.tls;
			if (!certFile || !existsSync(certFile)) {
				throw new ValidationError(`TLS certificate file not found: ${certFile || "(empty)"}`);
			}
			if (!keyFile || !existsSync(keyFile)) {
				throw new ValidationError(`TLS private key file not found: ${keyFile || "(empty)"}`);
			}
			if (validated.server.tls.caFile && !existsSync(validated.server.tls.caFile)) {
				throw new ValidationError(
					`TLS CA certificate file not found: ${validated.server.tls.caFile}`,
				);
			}
		}

		const currentCustomApiProviders =
			current.customApiProviders ??
			deriveCustomApiProvidersFromLegacy(
				current.openaiProviders,
				current.anthropicProviders,
				current.geminiProviders,
			);
		const findExistingCustomApiKey = (id: string): string =>
			currentCustomApiProviders.find((p) => p.id === id)?.apiKey ??
			current.openaiProviders?.find((p) => p.id === id)?.apiKey ??
			current.anthropicProviders?.find((p) => p.id === id)?.apiKey ??
			current.geminiProviders?.find((p) => p.id === id)?.apiKey ??
			"";

		// Preserve real API keys for unified custom API providers. Inbound protocols
		// are normalized first so legacy values migrate before storage/derivation.
		if (validated.customApiProviders) {
			const normalizedCustomApiProviders = validated.customApiProviders.map((p) =>
				normalizeCustomApiProvider(p),
			);
			for (const p of normalizedCustomApiProviders) {
				if (p.apiKey?.startsWith("*")) {
					p.apiKey = findExistingCustomApiKey(p.id);
				}
				// The site access token is a credential of its own: a masked display value must
				// keep the stored token instead of overwriting it with the mask.
				if (p.quotaAccessToken?.startsWith("*")) {
					p.quotaAccessToken =
						currentCustomApiProviders.find((candidate) => candidate.id === p.id)
							?.quotaAccessToken ?? "";
				}
			}
			validated.customApiProviders = normalizedCustomApiProviders;
			validated.openaiProviders = customApiProvidersToOpenAI(normalizedCustomApiProviders);
			validated.anthropicProviders = customApiProvidersToAnthropic(normalizedCustomApiProviders);
			validated.geminiProviders = customApiProvidersToGemini(normalizedCustomApiProviders);
		}

		// Preserve real API keys for OpenAI-compatible providers.
		if (validated.openaiProviders) {
			for (const p of validated.openaiProviders) {
				if (p.apiKey?.startsWith("*")) {
					p.apiKey = findExistingCustomApiKey(p.id);
				}
			}
		}

		// Preserve real API keys for Anthropic providers.
		if (validated.anthropicProviders) {
			for (const p of validated.anthropicProviders) {
				if (p.apiKey?.startsWith("*")) {
					p.apiKey = findExistingCustomApiKey(p.id);
				}
			}
		}

		// Preserve real API keys for Gemini providers before deriving the unified array.
		if (validated.geminiProviders) {
			const currentProviders = current.geminiProviders ?? [];
			for (const provider of validated.geminiProviders) {
				if (provider.apiKey?.startsWith("*")) {
					const existing = currentProviders.find((candidate) => candidate.id === provider.id);
					provider.apiKey = existing?.apiKey ?? findExistingCustomApiKey(provider.id);
				}
			}
		}

		if (
			!validated.customApiProviders &&
			(validated.openaiProviders || validated.anthropicProviders || validated.geminiProviders)
		) {
			// Backward compatibility for older frontends that still submit split arrays.
			// Preserve families omitted by the old client, including Gemini providers and their real keys.
			validated.customApiProviders = deriveCustomApiProvidersFromLegacy(
				validated.openaiProviders ?? current.openaiProviders,
				validated.anthropicProviders ?? current.anthropicProviders,
				validated.geminiProviders ?? current.geminiProviders,
			);
		}

		// Preserve real API keys and OAuth secrets for NUG providers
		if (validated.nugProviders) {
			const currentProviders = current.nugProviders ?? [];
			for (const p of validated.nugProviders) {
				if (p.apiKey?.startsWith("*")) {
					const existing = currentProviders.find((cp) => cp.id === p.id);
					p.apiKey = existing?.apiKey ?? "";
				}
				// Preserve OAuth client secret when masked
				if (p.oauthClientSecret?.startsWith("*")) {
					const existing = currentProviders.find((cp) => cp.id === p.id);
					p.oauthClientSecret = existing?.oauthClientSecret ?? "";
				}
			}
		}

		// Preserve the real Command Code API key when the client echoes back the masked
		// display value (the settings page submits the whole draft, edited or not).
		if (validated.commandCode?.apiKey?.startsWith("*")) {
			validated.commandCode.apiKey = current.commandCode?.apiKey ?? "";
		}

		// Preserve real API keys and sensitive headers for custom search providers.
		if (validated.search?.customProviders) {
			const currentProviders = current.search?.customProviders ?? [];
			for (const p of validated.search.customProviders) {
				const existing = currentProviders.find((cp) => cp.id === p.id);
				restoreMaskedSearchProvider(p, existing);
			}
		}

		// Deep merge from an isolated snapshot so validation/migration cannot mutate the singleton.
		const merged = structuredClone(current) as NarraForkSettings;
		// An emptied version field means "use the built-in default". Remember it here and
		// drop the key after the merge below, which would otherwise carry the old value
		// forward from `current`.
		const clearClaudeCliVersion = validated.clientFingerprint?.claudeCliVersion === "";
		for (const key of Object.keys(validated) as Array<keyof typeof validated>) {
			const val = validated[key];
			if (
				key === "customApiProviders" ||
				key === "openaiProviders" ||
				key === "anthropicProviders" ||
				key === "nugProviders" ||
				key === "geminiProviders"
			) {
				// Array — replace entirely, don't merge
				// dynamic JSON structure
				(merged as any)[key] = val;
			} else if (key === "storageRetention") {
				const patch = validated.storageRetention;
				merged.storageRetention = {
					toolCallPayloads: {
						...current.storageRetention.toolCallPayloads,
						...patch?.toolCallPayloads,
					},
					messageHistory: {
						...current.storageRetention.messageHistory,
						...patch?.messageHistory,
					},
				};
			} else if (key === "speech") {
				merged.speech = mergeSpeechSettingsPatch(current.speech, val);
			} else if (key === "proxy") {
				// Replace entirely so switching modes drops the stale custom url; the
				// shared no_proxy list survives a patch that does not mention it.
				const proxyPatch = val as NonNullable<NarraForkSettings["proxy"]>;
				// dynamic JSON structure
				(merged as any).proxy = mergeProxySettingsPatch(current.proxy, proxyPatch);
			} else if (key === "vnet" && val && typeof val === "object" && !Array.isArray(val)) {
				const vnetPatch = val as NonNullable<NarraForkSettings["vnet"]>;
				merged.vnet = {
					...current.vnet,
					...vnetPatch,
					udp: vnetPatch.udp ? { ...current.vnet?.udp, ...vnetPatch.udp } : current.vnet?.udp,
				} as NarraForkSettings["vnet"];
			} else if (key === "oauth" && val && typeof val === "object" && !Array.isArray(val)) {
				const oauthPatch = val as NonNullable<NarraForkSettings["oauth"]>;
				merged.oauth = {
					...current.oauth,
					...oauthPatch,
					externalWebSocket: oauthPatch.externalWebSocket
						? {
								...current.oauth?.externalWebSocket,
								...oauthPatch.externalWebSocket,
							}
						: current.oauth?.externalWebSocket,
				};
			} else if (key === "workspace" && val && typeof val === "object") {
				// Each executor route is its own setting: a patch names the ones it changes,
				// so two admins editing different routes never undo each other.
				const patch = val as NonNullable<typeof current.workspace>;
				merged.workspace = {
					...current.workspace,
					...patch,
					...(patch.executorRoutes
						? {
								executorRoutes: mergeExecutorRouteSettings(
									current.workspace?.executorRoutes,
									patch.executorRoutes,
								),
							}
						: {}),
				};
			} else if (val && typeof val === "object" && !Array.isArray(val)) {
				// dynamic JSON structure
				(merged as any)[key] = { ...(current as any)[key], ...val };
			} else {
				// dynamic JSON structure
				(merged as any)[key] = val;
			}
		}
		if (clearClaudeCliVersion && merged.clientFingerprint) {
			delete merged.clientFingerprint.claudeCliVersion;
		}

		const agyWasEnabled = isAgyEnabled(current.antigravity);
		const oauthExternalWebSocketChanged =
			JSON.stringify(current.oauth?.externalWebSocket ?? {}) !==
			JSON.stringify(merged.oauth?.externalWebSocket ?? {});

		normalizeCustomApiProviderSettings(merged);
		normalizeSearchSettings(merged);
		normalizeBrandingSettings(merged);

		const prefixChanges = getProviderPrefixChanges(
			[currentCustomApiProviders, current.nugProviders],
			[merged.customApiProviders, merged.nugProviders],
		);
		if (migrateProviderPrefixReferences(merged, prefixChanges)) {
			logger.info("Migrated model references after provider prefix changes", {
				changes: prefixChanges,
			});
		}
		// This also removes stale settings references; the final save below persists them.
		purgeRemovedProviderCaches(current, merged);
		const prefixPlan = await planProviderPrefixNarratorMigration(prefixChanges);

		const vnetChanged = JSON.stringify(oldVNet ?? null) !== JSON.stringify(merged.vnet ?? null);

		let migratedNarrators: Awaited<
			ReturnType<typeof planProviderPrefixNarratorMigration>
		>["narrators"] = [];
		const persistStartedAt = performance.now();
		if (prefixChanges.length > 0) {
			migratedNarrators = await commitProviderPrefixMigration(current, merged, prefixPlan);
		} else {
			saveSettings(merged);
		}
		applyAgyEnabledChange(agyWasEnabled, isAgyEnabled(merged.antigravity));
		// Invalidate account/transport identities immediately after a successful save.
		syncDeepSeekBalanceCache();
		syncProviderBalanceCache();
		if (validated.customApiProviders || validated.proxy) {
			void refreshAllDeepSeekBalances().catch(() => {});
			discoverPendingProviderBalances();
		}
		const persistFinishedAt = performance.now();
		// Reconcile client-egress relay channels with the saved NUG provider
		// configs: new local-egress providers connect immediately, removed or
		// reverted providers are torn down (docs/CODEX_CLIENT_RELAY.md).
		reconcileNugRelayClients(merged.nugProviders ?? []);
		if (merged.agent.computerUse?.enabled) {
			if (!current.agent.computerUse?.enabled) {
				const { releaseComputerUseRequests } = await import("../services/narrator-permission");
				void releaseComputerUseRequests();
			}
		} else void closeAllComputerUseSessions("turned off");
		if (oauthExternalWebSocketChanged) {
			clearOAuthWsTickets();
			closeAllExternalNarratorConnections(1001, "external WebSocket settings changed");
		}
		if (migratedNarrators.length > 0) {
			const { updateNarratorModel } = await import("../services/narrator-session");
			for (const row of migratedNarrators) {
				if (row.beforeModel !== row.afterModel && row.afterModel) {
					updateNarratorModel(row.id, row.afterModel);
				}
			}
		}

		// Refresh Kimi usage caches when the provider list changed, so a newly
		// added kimi.com/kimi.ai provider shows its quota without waiting for the
		// periodic scheduler. Fire-and-forget: a slow upstream must not delay the
		// settings response.
		if (validated.customApiProviders) {
			void refreshAllKimiUsages().catch(() => {});
		}

		// Invalidate account/transport identities immediately after a successful
		// save, then warm the new ones so a freshly added (or replaced) OpenCode Go
		// provider shows its allowance without waiting for the next staleness window.
		syncOpencodeUsageCache();
		if (validated.customApiProviders || validated.proxy) {
			void refreshAllOpencodeUsages().catch(() => {});
		}

		if (vnetChanged) {
			const closedConnections = closeVNetConnections("vnet settings changed");
			const status = await startVNetUdpRendezvous(merged.vnet);
			logger.info("Applied VNet runtime settings", { status, closedConnections });
		}

		// Detect host/port/TLS changes and schedule a server restart
		const newHost = merged.server.host;
		const newPort = merged.server.port;
		const newTls = merged.server.tls;
		const serverAddressChanged = newHost !== oldHost || newPort !== oldPort;
		// autoReissue only affects the next startup, not the running TLS listener.
		// Disabled and absent TLS configs are equivalent.
		const oldTlsEffective = oldTls?.enabled ? { ...oldTls, autoReissue: undefined } : undefined;
		const newTlsEffective = newTls?.enabled ? { ...newTls, autoReissue: undefined } : undefined;
		const tlsChanged = JSON.stringify(oldTlsEffective) !== JSON.stringify(newTlsEffective);
		const needsRestart = serverAddressChanged || tlsChanged;

		const address = needsRestart ? await restartServerForResponse(newHost, newPort) : undefined;
		const newUrl = address
			? buildServerRestartUrl(c.req.url, address.host, address.port, address.protocol === "https")
			: undefined;

		// Observability: record who changed the instance-wide summary model and to
		// what. This setting has been silently rewritten in the field (provider
		// purge, prefix migration, or an admin picker), so log every transition
		// against the admin that triggered the PATCH. `current.agent.summaryModel`
		// is the pre-merge snapshot; `merged.agent.summaryModel` is what landed.
		if (current.agent.summaryModel !== merged.agent.summaryModel) {
			logger.info("Summary model changed via settings PATCH", {
				from: current.agent.summaryModel,
				to: merged.agent.summaryModel,
				userId: c.get("user").sub,
			});
		}

		const responseStartedAt = performance.now();
		const response =
			c.req.query("view") === "runtime"
				? c.json(buildRuntimeSettings(merged, true))
				: c.json(
						await buildSettingsResponse(merged, {
							serverRestarting: needsRestart,
							newUrl,
						}),
					);
		const finishedAt = performance.now();
		if (finishedAt - requestStartedAt >= 500) {
			// Timings only: never log settings contents or provider credentials.
			logger.warn("Slow settings PATCH", {
				totalMs: Math.round(finishedAt - requestStartedAt),
				lockWaitMs: Math.round(lockAcquiredAt - requestStartedAt),
				prepareMs: Math.round(persistStartedAt - lockAcquiredAt),
				persistMs: Math.round(persistFinishedAt - persistStartedAt),
				runtimeMs: Math.round(responseStartedAt - persistFinishedAt),
				responseMs: Math.round(finishedAt - responseStartedAt),
			});
		}
		return response;
	});
});

// Generate a TLS certificate and enable HTTPS.
//
// Compatibility shim over the CA flow in routes/tls.ts: existing clients (and
// the setup wizard) still call this endpoint, so it now issues a CA-signed
// certificate exactly like POST /api/settings/tls/generate, keeping the
// original response shape plus the new SAN fields.
settingsRoutes.post("/generate-tls", requireAdmin, async (c) => {
	const { ensureCa, issueServerCert } = await import("../lib/tls");
	const ca = await ensureCa();
	const result = await issueServerCert();

	// Update settings to enable TLS with generated cert paths
	const current = settings;
	const merged = {
		...current,
		server: {
			...current.server,
			tls: {
				enabled: true,
				certFile: result.certPath,
				keyFile: result.keyPath,
			},
		},
	};
	saveSettings(merged);

	const address = await restartServerForResponse(merged.server.host, merged.server.port);
	const newUrl = address
		? buildServerRestartUrl(c.req.url, address.host, address.port, address.protocol === "https")
		: undefined;
	return c.json({
		certPath: result.certPath,
		keyPath: result.keyPath,
		expiresAt: result.expiresAt,
		effectiveSans: result.effectiveSans,
		customSans: result.customSans,
		autoSans: result.autoSans,
		caCreated: ca.created,
		caExpiresAt: ca.expiresAt,
		newUrl,
		serverRestarting: true,
	});
});

const addRetryRuleSchema = retryRuleFields
	.transform((fields): z.input<typeof retryRuleSchema> => ({
		...fields,
		id: generateShortId(),
		enabled: true,
	}))
	.pipe(retryRuleSchema);

settingsRoutes.post("/retry-rules", requireAdmin, async (c) => {
	const body = await c.req.json();
	const parsed = addRetryRuleSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);

	const rule = parsed.data;
	const current = settings;
	if ((current.agent.customRetryRules?.length ?? 0) >= MAX_RETRY_RULES) {
		throw new ValidationError(`At most ${MAX_RETRY_RULES} retry rules are allowed`);
	}
	const rules = [...(current.agent.customRetryRules ?? []), rule];
	const merged = {
		...current,
		agent: { ...current.agent, customRetryRules: rules },
	};
	saveSettings(merged);

	return c.json(rule, 201);
});

const fixProviderBaseUrlSchema = z.object({
	providerId: z.string().min(1),
});

/**
 * Append a `/v1` suffix to a custom API provider's base URL.
 *
 * Triggered from the frontend when a `/v1` fallback succeeded at runtime
 * (broadcast `provider_baseurl_fix_suggested`). The provider is located by its
 * stable `providerId`; the suggested URL is recomputed server-side from the
 * provider's CURRENT base URL (we never trust a client-supplied URL). Persists
 * to `customApiProviders` and re-derives the legacy openai/anthropic arrays so
 * all three stay consistent.
 */
settingsRoutes.post("/fix-provider-baseurl", requireAdmin, async (c) => {
	const body = await c.req.json();
	const parsed = fixProviderBaseUrlSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);

	const current = settings;
	const customApiProviders =
		current.customApiProviders ??
		deriveCustomApiProvidersFromLegacy(
			current.openaiProviders,
			current.anthropicProviders,
			current.geminiProviders,
		);

	const target = customApiProviders.find((p) => p.id === parsed.data.providerId);
	if (!target) {
		throw new ValidationError(`Provider "${parsed.data.providerId}" not found.`);
	}

	const normalized = (target.baseUrl || "").replace(/\/+$/, "");
	if (/\/v1\/?$/i.test(normalized)) {
		// Already has /v1 — nothing to fix (idempotent).
		return c.json({ ok: true, providerId: target.id, baseUrl: target.baseUrl });
	}
	const newBaseUrl = `${normalized}/v1`;

	// Backup addresses share the main one's path layout.
	const backupBaseUrls = target.backupBaseUrls?.map((url) => {
		const address = url.replace(/\/+$/, "");
		return /\/v1$/i.test(address) ? address : `${address}/v1`;
	});
	const nextCustomApiProviders = customApiProviders.map((p) =>
		p.id === target.id ? { ...p, baseUrl: newBaseUrl, backupBaseUrls } : p,
	);

	const merged: NarraForkSettings = {
		...current,
		customApiProviders: nextCustomApiProviders,
		openaiProviders: customApiProvidersToOpenAI(nextCustomApiProviders),
		anthropicProviders: customApiProvidersToAnthropic(nextCustomApiProviders),
		geminiProviders: customApiProvidersToGemini(nextCustomApiProviders),
	};
	saveSettings(merged);
	syncProviderBalanceCache();
	discoverPendingProviderBalances();

	logger.info("Provider base URL fixed with /v1 suffix", {
		providerId: target.id,
		prefix: target.prefix,
		oldBaseUrl: target.baseUrl,
		newBaseUrl,
	});

	return c.json({ ok: true, providerId: target.id, baseUrl: newBaseUrl });
});

const disableCodexImageGenerationSchema = z.object({
	/**
	 * The provider prefix, or a full `prefix:model` reference (the failing
	 * narrator's runtime model). Never the flag value: the target is resolved and
	 * the write decided server-side.
	 */
	model: modelReferenceSchema.max(200),
});

/**
 * Turn off the native `image_generation` tool for the provider that just failed
 * with "Image generation is not enabled".
 *
 * Offered as a one-click fix on the narrator error card: NarraFork injects that
 * server-side tool by default, so on an upstream that does not license it every
 * turn dies before producing a token, and the setting that fixes it is buried in
 * provider settings. See `services/codex-image-generation-fix.ts` for why the
 * target cannot simply be a settings path.
 */
settingsRoutes.post("/disable-codex-image-generation", requireAdmin, async (c) => {
	const body = await c.req.json();
	const parsed = disableCodexImageGenerationSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);

	try {
		const result = disableCodexImageGenerationForPrefix(parsed.data.model);
		return c.json({ ok: true, ...result });
	} catch (err) {
		if (err instanceof CodexImageGenerationFixError) {
			throw new ValidationError(err.message);
		}
		throw err;
	}
});
