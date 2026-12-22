import { parseAutoModelValue } from "@shared/auto-model";
import { FOLLOW_PARENT_MODEL, type SubagentModelInheritance } from "@shared/model-inheritance";
import type { RoutingReason } from "@shared/model-routing";
import { MODEL_RUNTIME_MAX_BYTES, type RuntimeModelSummary } from "@shared/model-runtime";
import { isCodexReasoningRoute } from "@shared/reasoning-effort-support";
import { getCustomApiCachedQuota } from "./custom-api-quota-cache";
import {
	isDeepSeekCustomApiProvider,
	peekDeepSeekBalanceGeneration,
} from "./deepseek-balance-cache";
import { ValidationError } from "./errors";
import { isKimiCustomApiProvider } from "./kimi-usage-cache";
import {
	canonicalCatalogModelId,
	catalogModelName,
	getEffectiveModelProfile,
	getModelOptionsCatalogSource,
	getModelOverridesRevision,
	withModelMetadataSnapshot,
} from "./model-catalog";
import { codexFastModeTiers } from "./model-fast-mode";
import { resolveNugModelMeta } from "./nug-model-cache";
import { isOpencodeCustomApiProvider, peekOpencodeUsageGeneration } from "./opencode-usage-cache";
import { providerBalanceCache } from "./provider-balance-cache";
import {
	FOLLOW_DEFAULT_MODEL,
	FOLLOW_SUMMARY_MODEL,
	getBuiltinCodexModels,
	getSettingsRevision,
	parseAggModelValue,
	resolveModelProtocol,
	settings,
} from "./settings";
import { getTokenDanceRuntimeConfig } from "./tokendance-runtime";

export interface RuntimeObservation {
	requestedModel: string;
	provider: string;
	model: string;
	concreteValue?: string;
	resolvedAt: number;
	settingsRevision?: number;
	routeReason?: RoutingReason;
}

/** Unwrap configuration references only. Never invoke the execution routing resolver. */
function configuredSelection(value: string, seen = new Set<string>()): string | null {
	if (!value || seen.has(value) || seen.size >= 8) return null;
	seen.add(value);
	if (value === FOLLOW_DEFAULT_MODEL) return configuredSelection(settings.agent.defaultModel, seen);
	if (value === FOLLOW_SUMMARY_MODEL) {
		const summary = settings.agent.summaryModel?.trim();
		return configuredSelection(
			!summary || summary === FOLLOW_SUMMARY_MODEL ? FOLLOW_DEFAULT_MODEL : summary,
			seen,
		);
	}
	if (value === FOLLOW_PARENT_MODEL) return null;
	const aggregation = parseAggModelValue(value);
	if (aggregation)
		return aggregation.pinnedModel ? configuredSelection(aggregation.pinnedModel, seen) : null;
	const colon = value.indexOf(":");
	return colon > 0 && colon < value.length - 1 ? value : null;
}

export function configuredConcreteModel(value: string): string | null {
	const configured = configuredSelection(value);
	return parseAutoModelValue(configured) ? null : configured;
}

export function runtimeProvider(prefix: string): RuntimeModelSummary["provider"] {
	const nug = settings.nugProviders?.find(
		(entry) => entry.prefix === prefix || entry.id === prefix,
	);
	if (nug)
		return {
			id: nug.id,
			prefix: nug.prefix,
			name: nug.name,
			quotaKind: "nug",
			generation: getSettingsRevision(),
		};
	const custom = settings.customApiProviders?.find(
		(entry) => entry.prefix === prefix || entry.id === prefix,
	);
	if (custom) {
		const quotaKind = isKimiCustomApiProvider(custom)
			? "kimi"
			: isOpencodeCustomApiProvider(custom)
				? "opencode"
				: isDeepSeekCustomApiProvider(custom)
					? "deepseek"
					: "provider";
		const generation =
			quotaKind === "opencode"
				? peekOpencodeUsageGeneration(custom.id)
				: quotaKind === "deepseek"
					? peekDeepSeekBalanceGeneration(custom.id)
					: providerBalanceCache.peekGeneration(custom.id);
		const pushed = getCustomApiCachedQuota(custom.id);
		return {
			id: custom.id,
			prefix: custom.prefix,
			name: custom.name,
			quotaKind,
			generation,
			...(pushed && {
				pushedQuota: {
					quotaBalance: pushed.quotaBalance,
					detailedQuotaBalance: pushed.detailedQuotaBalance,
				},
			}),
		};
	}
	for (const entries of [
		settings.openaiProviders,
		settings.anthropicProviders,
		settings.geminiProviders,
	]) {
		const entry = entries?.find((item) => item.prefix === prefix || item.id === prefix);
		if (entry) return { id: entry.id, prefix: entry.prefix, name: entry.name };
	}
	if (prefix === "tokendance") {
		const connection = getTokenDanceRuntimeConfig();
		return {
			id: prefix,
			prefix,
			name: "TokenDance",
			quotaKind: "tokendance",
			generation: connection?.disabled ? undefined : connection?.generation,
		};
	}
	return { id: prefix, prefix, name: prefix };
}

/** A single concrete profile, under the existing metadata snapshot, projected by whitelist. */
export function buildRuntimeModelSummary(input: {
	selection: string;
	inheritance?: SubagentModelInheritance;
	observation?: RuntimeObservation | null;
}): RuntimeModelSummary {
	return withModelMetadataSnapshot(() => {
		const { selection, inheritance } = input;
		if (selection.length > 1024)
			throw new ValidationError("Model selection exceeds summary budget");
		// The record describes the last real execution for this selection, not a promise
		// about future routing. Unrelated settings revisions must not erase that observation.
		const observation = input.observation?.requestedModel === selection ? input.observation : null;
		const observedValue = observation?.concreteValue;
		const configured = configuredSelection(
			selection === FOLLOW_PARENT_MODEL ? (inheritance?.model ?? selection) : selection,
		);
		const autoModelId = parseAutoModelValue(configured);
		const concreteValue =
			observedValue && configuredConcreteModel(observedValue) === observedValue
				? observedValue
				: autoModelId
					? null
					: configured;
		const colon = concreteValue?.indexOf(":") ?? -1;
		const provider = concreteValue && colon > 0 ? concreteValue.slice(0, colon) : null;
		const bareModel = concreteValue && colon > 0 ? concreteValue.slice(colon + 1) : null;
		const aggregation = parseAggModelValue(selection);
		const selectionLabel = aggregation
			? (settings.agent.modelAggregations?.find((entry) => entry.id === aggregation.aggId)?.name ??
				selection)
			: selection.startsWith("auto:")
				? (catalogModelName(selection.slice(5)) ?? selection.slice(5))
				: selection;
		const summary: RuntimeModelSummary = {
			selection: { value: selection, label: selectionLabel },
			state:
				observedValue && concreteValue === observedValue
					? "observed"
					: concreteValue
						? "configured"
						: "not-observed",
			concreteValue,
			settingsRevision: getSettingsRevision(),
			resolvedProvider: provider,
			resolvedBareModel: bareModel,
			revision: `${getSettingsRevision()}:${getModelOptionsCatalogSource().version}:${getModelOverridesRevision()}:${observation?.resolvedAt ?? 0}`,
			reasoning: {},
		};
		if (summary.state === "observed" && observation) {
			summary.observedAt = observation.resolvedAt;
			// A previous observation need not carry a decision. Never replay today's rules to
			// explain it, even when the same provider would happen to be selected again.
			if (
				observation.routeReason &&
				observation.provider === provider &&
				(observation.model === bareModel || observation.model === concreteValue)
			) {
				summary.routeReason = observation.routeReason;
			}
		}
		if (provider) summary.provider = runtimeProvider(provider);
		if (concreteValue) {
			let gateway: ReturnType<typeof resolveNugModelMeta> | undefined;
			const nug = summary.provider?.quotaKind === "nug" ? summary.provider : undefined;
			if (nug) {
				try {
					gateway = resolveNugModelMeta(nug.id, nug.prefix, concreteValue);
				} catch {
					/* Unknown gateway channel: keep the concrete source without guessing capabilities. */
				}
			}
			const protocol = provider ? resolveModelProtocol(provider, concreteValue) : undefined;
			const connectionIsCodex = settings.openaiProviders?.some(
				(entry) => !entry.disabled && entry.prefix === provider && entry.apiMode === "codex",
			);
			const codex = isCodexReasoningRoute(
				provider ?? "",
				!!connectionIsCodex,
				gateway?.channelType,
				protocol,
			);
			const channelType = codex
				? "codex"
				: protocol === "openai-responses"
					? "responses"
					: protocol === "completions-compatible"
						? "openai"
						: protocol === "anthropic-messages"
							? "anthropic"
							: protocol === "gemini-compatible"
								? "gemini"
								: gateway?.channelType;
			const profile = getEffectiveModelProfile(concreteValue, { codex });
			if (codex) summary.fastModeTiers = codexFastModeTiers(profile.card.metadata);
			if (selection === concreteValue)
				summary.selection.label =
					catalogModelName(profile.card.modelId ?? bareModel ?? "") ?? bareModel ?? selection;
			summary.reasoning = profile.reasoning;
			summary.effortLevels = profile.reasoning.levels;
			summary.capabilities = {
				channelType,
				bareModel: gateway?.bareModel ?? bareModel ?? undefined,
				contextWindow: profile.contextWindow,
				maxOutputTokens: profile.maxOutputTokens,
				nativeSearch: profile.nativeSearch,
				inputModalities: profile.inputModalities,
				toolLoadingModes: profile.toolLoadingModes,
			};
			summary.provenance = {
				reasoning: profile.card.provenance.reasoning_effort_levels?.layer,
				reasoningDefault: profile.card.provenance.default_reasoning_effort?.layer,
				contextWindow: profile.contextWindowSource?.layer,
			};
		}
		// Auto's logical model determines the menu even if the last gateway supports
		// only a subset. The actual adapter filters the selection on each request.
		if (autoModelId) {
			const id = canonicalCatalogModelId(autoModelId) ?? autoModelId;
			if (getBuiltinCodexModels().includes(id)) {
				const { card } = getEffectiveModelProfile(`codex:${id}`, { own: false });
				summary.fastModeTiers = codexFastModeTiers(card.metadata);
			}
		}
		let scalarBudget = MODEL_RUNTIME_MAX_BYTES;
		const serialized = JSON.stringify(summary, (key, value) => {
			scalarBudget -= key.length + 3 + (typeof value === "string" ? value.length : 0);
			if (scalarBudget < 0)
				throw new ValidationError(
					"Model summary exceeds scalar budget; use the model detail endpoint",
				);
			return value;
		});
		const encoder = new TextEncoder();
		const bytes = encoder.encode(serialized).byteLength;
		if (bytes > MODEL_RUNTIME_MAX_BYTES)
			throw new ValidationError("Model summary exceeds byte budget; use the model detail endpoint");
		// A long follow target must not push an otherwise valid summary over its byte limit.
		if (configured && configured !== selection && configured.length <= 1024) {
			const extra = encoder.encode(`,"target":${JSON.stringify(configured)}`).byteLength;
			if (bytes + extra <= MODEL_RUNTIME_MAX_BYTES) summary.selection.target = configured;
		}
		return summary;
	});
}
