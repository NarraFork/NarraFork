import { parseModelId } from "@shared/model-id";
import type { SubagentModelInheritance } from "@shared/model-inheritance";
import type { RoutingReason } from "@shared/model-routing";
import { MODEL_RUNTIME_MAX_BYTES, type RuntimeModelSummary } from "@shared/model-runtime";
import { FOLLOW_PARENT_MODEL, formatModelSelection } from "@shared/model-selection";
import { isCodexReasoningRoute } from "@shared/reasoning-effort-support";
import { requestContextWindow } from "./agent/request-context-window";
import { codexRouteName } from "./codex-groups";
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
	getModelEditorRevision,
	getModelOptionsCatalogSource,
	withModelMetadataSnapshot,
} from "./model-catalog";
import { codexFastModeTiers } from "./model-fast-mode";
import { resolveNugModelMeta } from "./nug-model-cache";
import { isOpencodeCustomApiProvider, peekOpencodeUsageGeneration } from "./opencode-usage-cache";
import { providerBalanceCache } from "./provider-balance-cache";
import {
	getBuiltinCodexModels,
	getSettingsRevision,
	resolveModelProtocol,
	settings,
} from "./settings";
import {
	configuredModelSelection,
	contextThresholdsForWindow,
	parseRuntimeModelSelection,
} from "./settings/provider";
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
export function configuredConcreteModel(value: string): string | null {
	const selection = configuredModelSelection(value);
	return selection?.kind === "pin" ? formatModelSelection(selection) : null;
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
	if (prefix === "antigravity") {
		return {
			id: prefix,
			prefix,
			name: "Antigravity",
			generation: getSettingsRevision(),
		};
	}
	return { id: prefix, prefix, name: prefix };
}

/** A single concrete profile, under the existing metadata snapshot, projected by whitelist. */
export function buildRuntimeModelSummary(input: {
	selection: string;
	inheritance?: SubagentModelInheritance;
	observation?: RuntimeObservation | null;
	/** `provider:model` of the session's last reply, for an auto selection nobody observed. */
	lastServed?: string;
}): RuntimeModelSummary {
	return withModelMetadataSnapshot(() => {
		const { selection, inheritance } = input;
		if (selection.length > 1024)
			throw new ValidationError("Model selection exceeds summary budget");
		// The record describes the last real execution for this selection, not a promise
		// about future routing. Unrelated settings revisions must not erase that observation.
		const observation = input.observation?.requestedModel === selection ? input.observation : null;
		const observedValue = observation?.concreteValue;
		const target = configuredModelSelection(
			selection === FOLLOW_PARENT_MODEL ? (inheritance?.model ?? selection) : selection,
		);
		const configured = target && target.kind !== "legacy" ? formatModelSelection(target) : null;
		const autoModelId = target?.kind === "auto" ? target.modelId : null;
		const observed = parseRuntimeModelSelection(observedValue);
		const concrete = observed?.kind === "pin" ? observed : target?.kind === "pin" ? target : null;
		const concreteValue = concrete && formatModelSelection(concrete);
		const provider = concrete?.provider ?? null;
		const bareModel = concrete?.model ?? null;
		// A follow reference retains its wire value but can show the target's local name.
		const selectionLabel = autoModelId
			? (catalogModelName(autoModelId) ?? (configured === selection ? autoModelId : selection))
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
			revision: `${getSettingsRevision()}:${getModelOptionsCatalogSource().version}:${getModelEditorRevision()}:${observation?.resolvedAt ?? 0}`,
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
				// NUG bindings carry channel:upstream even while discovery is cold. This
				// identifies the channel, not its protocol (multiple channels can share one).
				const channel = gateway?.channel ?? parseModelId(bareModel ?? undefined).provider;
				if (channel && channel.length <= 128) summary.channel = channel;
			}
			const protocol = provider ? resolveModelProtocol(provider, concreteValue) : undefined;
			const connectionIsCodex = settings.openaiProviders?.some(
				(entry) => !entry.disabled && entry.prefix === provider && entry.apiMode === "codex",
			);
			const codex = isCodexReasoningRoute(
				codexRouteName(settings, provider ?? ""),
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
			if (configured === concreteValue)
				summary.selection.label =
					catalogModelName(profile.card.modelId ?? bareModel ?? "") ??
					(selection === concreteValue ? bareModel : null) ??
					selection;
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
		// The source an auto session last used is where its next request goes, unless routing
		// leaves it. Good enough to size the context by; not evidence of a concrete source.
		const served = autoModelId ? parseRuntimeModelSelection(input.lastServed) : null;
		const measured =
			concrete ??
			(served?.kind === "pin" &&
			getEffectiveModelProfile(formatModelSelection(served)).card.modelId ===
				(canonicalCatalogModelId(autoModelId ?? "") ?? autoModelId)
				? served
				: null);
		const window = measured && requestContextWindow(measured.model, measured.provider);
		if (window) summary.context = { window, ...contextThresholdsForWindow(window) };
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
