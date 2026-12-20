/**
 * Provider resolution, model parsing, context window management, and model registry.
 * Extracted from the monolithic settings/index.ts.
 */
import {
	type AutoCandidateInput,
	autoCandidates,
	autoModelValue,
	parseAutoModelValue,
} from "@shared/auto-model";
import { orderAutoCandidates } from "@shared/auto-route-strategy";
import { normalizeCompactRetryLimit } from "@shared/compact-settings";
import { DEFAULT_CONTEXT_THRESHOLDS } from "@shared/context-thresholds";
import { ERROR_CATALOG } from "@shared/error-catalog";
import { modelProfile } from "@shared/model-catalog/profile";
import { parseModelId } from "@shared/model-id";
import { FOLLOW_PARENT_MODEL } from "@shared/model-inheritance";
import { localReasoningEffort, type ReasoningEffort } from "@shared/reasoning-effort";
import { selectTokenDanceProtocol } from "@shared/tokendance";
import { getCodexManager } from "../codex-manager";
import { resolveCommandCodeToken } from "../commandcode-manager";
import {
	captureCommandCodeModelOptions,
	getCachedCommandCodeModel,
	getCachedCommandCodeModels,
	peekCommandCodeModels,
} from "../commandcode-models";
import { COMMAND_CODE_PREFIX } from "../commandcode-protocol";
import { AppError, ValidationError } from "../errors";
import {
	canonicalCatalogModelId,
	getCatalogModelIdsForProvider,
	getEffectiveModelProfile,
	identifyModelValue,
	resolveEffectiveModelCard,
} from "../model-catalog";
import {
	captureModelOptionsArray,
	optionInput,
	registerModelOptionsCapture,
} from "../model-options-contract";
import { isNugCachedModelAvailable, resolveNugModelMeta } from "../nug-model-cache";
import { registerModelListReader } from "../sourcing/model-list-readers";
import { getTokenDanceCatalogModels, getTokenDanceRuntimeConfig } from "../tokendance-runtime";
import type {
	AnthropicProviderConfig,
	GeminiProviderConfig,
	ModelAggregation,
	ModelProtocol,
	NarraForkSettings,
	NUGProviderConfig,
	OpenAIProviderConfig,
} from "./types";

// The settings singleton is imported lazily to avoid circular dependency.
// All functions that need settings receive it via the module-level getter.
let _settings: NarraForkSettings | null = null;
export function _bindSettings(s: NarraForkSettings): void {
	_settings = s;
}
function s(): NarraForkSettings {
	if (!_settings) throw new Error("settings not initialized — call _bindSettings first");
	return _settings;
}

// ---------------------------------------------------------------------------
// Built-in model lists
// ---------------------------------------------------------------------------

// Compatibility floor for models missing from older/bundled catalogs. New Codex
// models arrive through catalog updates instead of requiring a narrafork release.
const FALLBACK_BUILTIN_CODEX_MODELS = [
	"gpt-6-astra",
	"gpt-6.1-sol",
	"gpt-6-sol",
	"gpt-6-luna",
	"gpt-5.6-sol",
	"gpt-5.6-terra",
	"gpt-5.6-luna",
	"gpt-5.5",
];

/** Built-in Codex model IDs (without provider prefix), led by the active catalog. */
export function getBuiltinCodexModels(): string[] {
	return [
		...new Set([...getCatalogModelIdsForProvider("codex"), ...FALLBACK_BUILTIN_CODEX_MODELS]),
	];
}

// ---------------------------------------------------------------------------
// Model checker / lister registry (avoids circular imports)
// ---------------------------------------------------------------------------

let openaiModelChecker: ((model: string) => boolean) | null = null;
let anthropicModelChecker: ((model: string) => boolean) | null = null;
let codexModelChecker: ((model: string) => boolean) | null = null;
let nugModelChecker: ((model: string) => boolean) | null = null;
let geminiModelChecker: ((model: string) => string | undefined) | null = null;
let openaiModelLister: (() => string[]) | null = null;
let anthropicModelLister: (() => string[]) | null = null;
let codexModelLister: (() => string[]) | null = null;
let nugModelLister: (() => string[]) | null = null;
let geminiModelLister: (() => string[]) | null = null;

/**
 * Extra model sources contributed at runtime, e.g. by executable plugin providers.
 *
 * Unlike the per-provider listers above this is a list, because the number of plugin
 * providers is not known at build time. Sources must be synchronous and cheap:
 * they are consulted on request paths (`getVisibleModels`, provider resolution).
 */
const extraModelSources = new Map<
	string,
	{ listModels: () => string[]; resolveProvider?: (bareModel: string) => string | undefined }
>();

/**
 * Register (or replace) a named model source.
 *
 * Returns a disposer so a subsystem can withdraw its models when it shuts down.
 * Registering the same name twice replaces the previous source rather than stacking,
 * which keeps repeated wiring idempotent.
 */
export function registerExtraModelSource(
	name: string,
	source: {
		listModels: () => string[];
		resolveProvider?: (bareModel: string) => string | undefined;
	},
): () => void {
	extraModelSources.set(name, source);
	return () => {
		if (extraModelSources.get(name) === source) extraModelSources.delete(name);
	};
}

function listExtraModels(): string[] {
	const values: string[] = [];
	for (const [name, source] of extraModelSources) {
		try {
			values.push(...source.listModels());
		} catch {
			// A broken source must not blank out the whole model list; skip it.
			void name;
		}
	}
	return values;
}

function resolveExtraProvider(bareModel: string): string | undefined {
	for (const source of extraModelSources.values()) {
		try {
			const prefix = source.resolveProvider?.(bareModel);
			if (prefix) return prefix;
		} catch {
			// Ignore and try the next source.
		}
	}
	return undefined;
}

registerExtraModelSource("tokendance", {
	listModels: () => {
		const config = getTokenDanceRuntimeConfig();
		return config && !config.disabled
			? getTokenDanceCatalogModels()
					.filter((m) => selectTokenDanceProtocol(m.supported_protocols))
					.map((m) => `tokendance:${m.id}`)
			: [];
	},
});

// Register codex model checker and lister immediately
registerCodexModelChecker((model) => getBuiltinCodexModels().includes(model));
registerCodexModelLister(() => getBuiltinCodexModels().map((m) => `codex:${m}`));

// The options Worker loads Codex catalog variants itself; only send the tiny compatibility floor.
registerModelOptionsCapture("codex", (group) =>
	captureModelOptionsArray(FALLBACK_BUILTIN_CODEX_MODELS, (id) => optionInput(group, id)),
);
registerModelOptionsCapture("command-code", (group) =>
	captureCommandCodeModelOptions(group, s().commandCode?.apiKey, s().commandCode?.baseUrl),
);
registerModelOptionsCapture("tokendance", (group) => {
	const source = getTokenDanceRuntimeConfig() ? s().tokendance?.models : undefined;
	const capture = captureModelOptionsArray(source, (model) => optionInput(group, model.id));
	return {
		...capture,
		readSlice: (offset, limit) => {
			const rows = capture.readSlice(offset, limit);
			return rows.filter((_, index) =>
				selectTokenDanceProtocol(source?.[offset + index]?.supported_protocols ?? []),
			);
		},
	};
});
registerModelListReader("codex", () => getBuiltinCodexModels().map((id) => ({ id })));
registerModelListReader("tokendance", () => getTokenDanceCatalogModels());
// Keep Command Code's existing stale-while-revalidate semantics in its catalog owner.
registerModelListReader("command-code", () => {
	const config = s().commandCode;
	return peekCommandCodeModels(config?.apiKey, config?.baseUrl).models.map(
		(id) => getCachedCommandCodeModel(id) ?? { id },
	);
});

export function registerOpenaiModelChecker(checker: (model: string) => boolean): void {
	openaiModelChecker = checker;
}
export function registerOpenaiModelLister(lister: () => string[]): void {
	openaiModelLister = lister;
}
export function registerAnthropicModelChecker(checker: (model: string) => boolean): void {
	anthropicModelChecker = checker;
}
export function registerAnthropicModelLister(lister: () => string[]): void {
	anthropicModelLister = lister;
}
export function registerCodexModelChecker(checker: (model: string) => boolean): void {
	codexModelChecker = checker;
}
export function registerCodexModelLister(lister: () => string[]): void {
	codexModelLister = lister;
}
export function registerNugModelChecker(checker: (model: string) => boolean): void {
	nugModelChecker = checker;
}
export function registerNugModelLister(lister: () => string[]): void {
	nugModelLister = lister;
}
export function registerGeminiModelChecker(checker: (model: string) => string | undefined): void {
	geminiModelChecker = checker;
}
export function registerGeminiModelLister(lister: () => string[]): void {
	geminiModelLister = lister;
}

// ---------------------------------------------------------------------------
// Model ID parsing & effective model resolution
// ---------------------------------------------------------------------------

/**
 * Sentinel value stored in `narrators.model` to indicate "follow the default model from settings".
 */
export const FOLLOW_DEFAULT_MODEL = "__default__";

/**
 * Sentinel value indicating "follow the summary model from settings"
 * (`settings.agent.summaryModel`). Like FOLLOW_DEFAULT_MODEL it is a meta
 * reference that resolves dynamically, so it keeps following the user's
 * summary-model setting rather than being pinned to a concrete model.
 */
export const FOLLOW_SUMMARY_MODEL = "__summary__";

/**
 * Raised when the default model cannot be resolved to a concrete model.
 *
 * There is deliberately NO hardcoded fallback model. A fallback looks harmless
 * but is actively misleading: it names a provider the user may never have
 * configured, so the failure surfaces later as "provider X is not
 * configured" from a model the user never chose — during setup that arrives as
 * a phantom model in a session the user asked to run on their own
 * provider. Failing here instead points at the real problem: no default model
 * is configured.
 *
 * Catalog-backed (503 + `DEFAULT_MODEL_NOT_CONFIGURED`) rather than a bare
 * Error, because a bare Error falls through the global Hono handler as an
 * opaque 500 "Internal server error" — which throws away the one thing the
 * operator needs to know. `name` is pinned because `isProviderUnavailableError`
 * matches on it to keep this out of the transient-retry path.
 */
export class DefaultModelNotConfiguredError extends AppError {
	constructor() {
		const entry = ERROR_CATALOG.DEFAULT_MODEL_NOT_CONFIGURED;
		super(entry.en, entry.status, entry.code, {
			messageCode: "DEFAULT_MODEL_NOT_CONFIGURED",
		});
		this.name = "DefaultModelNotConfiguredError";
	}
}

/**
 * Prefix for model aggregation values stored in narrators.model.
 * Format: "__agg__:{aggId}" for auto mode, "__agg__:{aggId}:{provider:model}" for pinned provider.
 */
export const AGG_MODEL_PREFIX = "__agg__:";

/**
 * Parse a model string that may contain a "provider:" prefix.
 *
 * Re-exported from `@shared/model-id` so bundled plugin code can parse model
 * values without pulling this module's settings/Codex/NUG dependency graph.
 */
export { parseModelId };

/**
 * Parse an aggregation model value.
 * Returns null if the value is not an aggregation.
 */
export function parseAggModelValue(raw?: string | null): {
	aggId: string;
	pinnedModel?: string;
} | null {
	if (!raw?.startsWith(AGG_MODEL_PREFIX)) return null;
	const rest = raw.slice(AGG_MODEL_PREFIX.length);
	// rest is either "aggId" or "aggId:provider:model"
	const firstColon = rest.indexOf(":");
	if (firstColon < 0) return { aggId: rest };
	const aggId = rest.slice(0, firstColon);
	const pinnedModel = rest.slice(firstColon + 1);
	return { aggId, pinnedModel: pinnedModel || undefined };
}

/**
 * Build an aggregation model value string.
 */
export function buildAggModelValue(aggId: string, pinnedModel?: string): string {
	if (pinnedModel) return `${AGG_MODEL_PREFIX}${aggId}:${pinnedModel}`;
	return `${AGG_MODEL_PREFIX}${aggId}`;
}

/**
 * Get an aggregation config by ID.
 */
export function getAggregation(aggId: string): ModelAggregation | undefined {
	return (s().agent.modelAggregations ?? []).find((a) => a.id === aggId);
}

function getDisabledProviderPrefixes(): Set<string> {
	const disabled = new Set(s().agent.disabledProviders ?? []);
	const tokenDance = getTokenDanceRuntimeConfig();
	if (tokenDance?.disabled) disabled.add("tokendance");
	for (const provider of [
		...(s().customApiProviders ?? []),
		...(s().openaiProviders ?? []),
		...(s().anthropicProviders ?? []),
		...(s().nugProviders ?? []),
		...(s().geminiProviders ?? []),
	]) {
		if (provider.disabled && provider.prefix) disabled.add(provider.prefix);
	}
	return disabled;
}

function isModelProviderDisabled(modelValue: string): boolean {
	const { provider } = parseModelId(modelValue);
	return !!provider && getDisabledProviderPrefixes().has(provider);
}

// ---------------------------------------------------------------------------
// auto:<model> (docs/PROVIDER-SOURCING-DESIGN.md §4.1)
// ---------------------------------------------------------------------------

/**
 * The provider models that can serve `auto:<modelId>`, in provider order: visible,
 * enabled, taking part in auto routing, and a strong catalog match for the model.
 */
export function listAutoModelCandidates(modelId: string): string[] {
	const excluded = new Set(s().agent.autoExcludedProviders ?? []);
	const inputs: AutoCandidateInput[] = [];
	for (const value of getVisibleModels()) {
		const { provider } = parseModelId(value);
		if (!provider || excluded.has(provider) || autoModelIdOf(value) !== null) continue;
		const identity = identifyModelValue(value);
		inputs.push({
			value,
			provider,
			...(identity.modelId ? { modelId: identity.modelId } : {}),
			matchedVia: identity.matchedVia,
		});
	}
	return autoCandidates(modelId, inputs).map((candidate) => candidate.value);
}

/**
 * Live facts about a source for ordering `auto:` candidates: can it serve now, and is it a
 * subscription. Registered by agent/auto-route-signals.ts, which may reach the Codex manager,
 * the key pool and usage caches that this settings module must not import. Without it every
 * source counts as available and pay-per-use.
 */
/** `value` is the full `<prefix>:<model>` candidate (NUG availability is per gateway model). */
export type AutoSourceProbe = (
	provider: string,
	value?: string,
) => { available: boolean; subscription: boolean };
let autoSourceProbe: AutoSourceProbe | null = null;
export function registerAutoSourceProbe(probe: AutoSourceProbe | null): void {
	autoSourceProbe = probe;
}

/** Reference input + output price per million tokens (the catalog's unit), when known. */
export function referencePricePerMillion(value: string): number | undefined {
	try {
		// Decimal strings; missing or null means unknown.
		const pricing = getEffectiveModelProfile(value).referencePricing;
		const input = Number(pricing?.input ?? Number.NaN);
		const output = Number(pricing?.output ?? Number.NaN);
		return Number.isFinite(input) && Number.isFinite(output) ? input + output : undefined;
	} catch {
		return undefined;
	}
}

/** Declared input modalities of one provider value; undefined when nothing is declared. */
function declaredInputModalities(value: string): ReadonlySet<string> | undefined {
	try {
		const inputs = getEffectiveModelProfile(value).inputModalities;
		return Array.isArray(inputs) ? new Set(inputs) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Candidates that declare fewer input kinds than another candidate of the same model (an image
 * model behind a text-only relay). Adapters reject media a model does not accept, history
 * included, so such a source is ordered with the unavailable ones: it is used only when
 * nothing else can serve. A candidate that declares nothing is not counted as limited.
 */
function inputLimitedCandidates(values: readonly string[]): Set<string> {
	const declared = new Map(values.map((value) => [value, declaredInputModalities(value)]));
	const widest = new Set<string>();
	for (const inputs of declared.values()) for (const kind of inputs ?? []) widest.add(kind);
	const limited = new Set<string>();
	for (const [value, inputs] of declared) {
		if (inputs && [...widest].some((kind) => !inputs.has(kind))) limited.add(value);
	}
	return limited;
}

/** `auto:` candidates in routing order (shared/auto-route-strategy.ts). */
export function orderedAutoModelCandidates(modelId: string): string[] {
	const candidates = listAutoModelCandidates(modelId);
	if (candidates.length < 2) return candidates;
	const limited = inputLimitedCandidates(candidates);
	return orderAutoCandidates(
		candidates.map((value) => {
			const provider = parseModelId(value).provider as string;
			const facts = autoSourceProbe?.(provider, value) ?? { available: true, subscription: false };
			const price = referencePricePerMillion(value);
			return {
				value,
				...facts,
				available: facts.available && !limited.has(value),
				...(price !== undefined ? { referencePrice: price } : {}),
			};
		}),
	);
}

/** Every catalog model that at least one provider can serve through `auto:`. */
export function listAutoModelIds(): string[] {
	const excluded = new Set(s().agent.autoExcludedProviders ?? []);
	const ids = new Set<string>();
	for (const value of getVisibleModels()) {
		const { provider } = parseModelId(value);
		if (!provider || excluded.has(provider)) continue;
		const identity = identifyModelValue(value);
		if (identity.modelId && (identity.matchedVia === "exact" || identity.matchedVia === "alias")) {
			ids.add(identity.modelId);
		}
	}
	return [...ids];
}

/**
 * An installation that already had a provider prefixed `auto` keeps its values working
 * until the provider is renamed; such values are not `auto:` routing.
 */
function legacyAutoPrefixInUse(): boolean {
	return [...(s().customApiProviders ?? []), ...(s().nugProviders ?? [])].some(
		(provider) => provider.prefix === "auto",
	);
}

/** The `auto:` catalog model id, unless `auto` is still a configured provider prefix. */
function autoModelIdOf(value: string | null | undefined): string | null {
	const modelId = parseAutoModelValue(value);
	return modelId && !legacyAutoPrefixInUse() ? modelId : null;
}

/**
 * The concrete `<prefix>:<model>` an `auto:` value resolves to now.
 *
 * A session stays on the provider it already uses (`stickyProvider`) while that provider can
 * still serve, so a turn keeps its upstream cache (§4.3 "within an epoch"). When it cannot,
 * the best candidate in routing order takes over (§4.3 "forced switch"). Returns null when no
 * provider serves the model.
 */
export function resolveAutoModel(modelId: string, stickyProvider?: string): string | null {
	const candidates = orderedAutoModelCandidates(modelId);
	if (!stickyProvider) return candidates[0] ?? null;
	const sticky = candidates.find((value) => parseModelId(value).provider === stickyProvider);
	if (!sticky) return candidates[0] ?? null;
	const limited = inputLimitedCandidates(candidates);
	const canServe = (value: string) =>
		!limited.has(value) &&
		(autoSourceProbe?.(parseModelId(value).provider as string, value).available ?? true);
	if (canServe(sticky)) return sticky;
	// Moving only helps when the next source can serve. When none can, the session stays where
	// it is, so the cache is not given up for a source that would fail the same way.
	return candidates.find((value) => value !== sticky && canServe(value)) ?? sticky;
}

/** An `auto:` value names a catalog model no provider serves right now. */
export class AutoModelUnavailableError extends AppError {
	constructor(readonly modelId: string) {
		super(
			`No configured provider serves "${modelId}" for auto routing. ` +
				"Choose another model, or a provider explicitly.",
			409,
			"AUTO_MODEL_UNAVAILABLE",
		);
		this.name = "AutoModelUnavailableError";
	}
}

/**
 * Check an `auto:` value being saved, and write it the catalog's way (`auto:<alias>` becomes
 * `auto:<id>`). Other values come back unchanged. Only the catalog is consulted: whether some
 * provider serves the model right now is a runtime question, and a saved value must survive a
 * provider being briefly off. Callers check only values the user is writing or changing, so a
 * catalog update never makes settings that are already saved unsaveable.
 */
export function normalizeAutoModelValueForSave<T extends string | null | undefined>(
	value: T,
): T | string {
	const modelId = autoModelIdOf(value?.trim());
	if (!modelId) return value;
	const canonical = canonicalCatalogModelId(modelId);
	if (!canonical) {
		throw new ValidationError(
			`"${modelId}" is not a model in the catalog, so auto cannot route it. ` +
				"Choose a catalog model, or a provider explicitly.",
		);
	}
	return autoModelValue(canonical);
}

/** Round-robin counter for balanced aggregation routing. */
const aggRoundRobin = new Map<string, number>();

/** Shared eligibility only: inspecting a window must not consume a balanced turn. */
function eligibleAggregationModels(agg: ModelAggregation): string[] {
	const candidates = agg.models.filter((model) => !isModelProviderDisabled(model));
	const available = candidates.filter((model) => !isKnownUnavailableNugConcreteModel(model));
	return available.length > 0 ? available : candidates;
}

/**
 * Resolve an aggregation to a concrete model value.
 * @param aggId - The aggregation ID
 * @param stickyProvider - Provider prefix from the last successful call in this session
 * @returns The concrete "provider:model" value, or null if no member is available
 */
export function resolveAggregation(aggId: string, stickyProvider?: string): string | null {
	const agg = getAggregation(aggId);
	if (!agg) return null;
	const pool = eligibleAggregationModels(agg);
	if (pool.length === 0) return null;

	if (agg.routingMode === "balanced") {
		// Balanced: the member order sets the round-robin starting sequence, and the
		// sticky provider keeps a given session pinned to the member it landed on so
		// its cache/context stays warm across turns.
		if (stickyProvider) {
			const stickyMatch = pool.find((m) => parseModelId(m).provider === stickyProvider);
			if (stickyMatch) return stickyMatch;
		}
		const idx = aggRoundRobin.get(aggId) ?? 0;
		const model = pool[idx % pool.length];
		aggRoundRobin.set(aggId, idx + 1);
		return model;
	}

	// Priority mode: always honor the configured order and return the first enabled
	// member. Intentionally ignores stickyProvider so the "topmost model is tried
	// first" contract holds — reordering members (or re-enabling a higher-priority
	// one) takes effect on the next request instead of being pinned to whatever the
	// session happened to use last.
	return pool[0];
}

/**
 * Resolve the effective model string. If the stored value is null, undefined,
 * or the `__default__` sentinel (including accidental `provider:__default__` values),
 * fall back to the configured default model. If that default is itself a sentinel,
 * use a hard fallback so the placeholder is never sent upstream.
 * If the value is an aggregation (`__agg__:id` or `__agg__:id:provider:model`),
 * resolve to the pinned model or delegate to aggregation routing.
 */
function isFollowDefaultModelValue(model: string): boolean {
	if (model === FOLLOW_DEFAULT_MODEL) return true;
	const parsed = parseModelId(model);
	return !!parsed.provider && parsed.model === FOLLOW_DEFAULT_MODEL;
}

function isFollowSummaryModelValue(model: string): boolean {
	if (model === FOLLOW_SUMMARY_MODEL) return true;
	const parsed = parseModelId(model);
	return !!parsed.provider && parsed.model === FOLLOW_SUMMARY_MODEL;
}

/**
 * The model reference reasoning translation should use, or `undefined` when it
 * follows `agent.summaryModel`.
 *
 * `undefined` rather than a resolved concrete model on purpose: callers pass it
 * as `summaryGenerate`'s `modelOverride`, and an override pins the value at call
 * time. Returning the summary model here would freeze that binding, defeating
 * the "follow the summary model dynamically" contract of the `__summary__`
 * sentinel. Aggregations and `__default__` pass through untouched —
 * `resolveEffectiveModel` inside the generate path resolves them.
 */
export function resolveTranslationModelOverride(): string | undefined {
	const configured = s().agent.translationModel?.trim();
	if (!configured || isFollowSummaryModelValue(configured)) return undefined;
	return configured;
}

/**
 * Normalize a resolved candidate. Returns null when the candidate is empty or
 * still self-referential — callers decide whether that is fatal, so a broken
 * value never silently becomes a concrete model nobody selected.
 */
function sanitizeResolvedModelCandidate(model: string | null | undefined): string | null {
	const trimmed = model?.trim();
	if (!trimmed) return null;
	if (isFollowDefaultModelValue(trimmed)) return null;
	return trimmed;
}

function resolveConfiguredDefaultModel(stickyProvider?: string): string {
	const configured = s().agent.defaultModel?.trim();
	if (!configured || isFollowDefaultModelValue(configured)) {
		throw new DefaultModelNotConfiguredError();
	}

	const agg = parseAggModelValue(configured);
	if (agg) {
		const candidate = agg.pinnedModel
			? sanitizeResolvedModelCandidate(agg.pinnedModel)
			: sanitizeResolvedModelCandidate(resolveAggregation(agg.aggId, stickyProvider));
		if (!candidate) throw new DefaultModelNotConfiguredError();
		return candidate;
	}
	const autoId = autoModelIdOf(configured);
	if (autoId) {
		const candidate = resolveAutoModel(autoId, stickyProvider);
		if (!candidate) throw new AutoModelUnavailableError(autoId);
		return candidate;
	}

	return configured;
}

function resolveConfiguredSummaryModel(stickyProvider?: string): string {
	const configured = s().agent.summaryModel?.trim();
	// Fall back to the default model when summary is unset/self-referential.
	if (!configured || isFollowSummaryModelValue(configured)) {
		return resolveConfiguredDefaultModel(stickyProvider);
	}
	if (isFollowDefaultModelValue(configured)) return resolveConfiguredDefaultModel(stickyProvider);

	const agg = parseAggModelValue(configured);
	if (agg) {
		// An empty/broken summary aggregation falls back to the default model,
		// mirroring the "unset summary follows default" rule above. The default
		// resolver throws if it too is unconfigured, so nothing invents a model.
		const candidate = agg.pinnedModel
			? sanitizeResolvedModelCandidate(agg.pinnedModel)
			: sanitizeResolvedModelCandidate(resolveAggregation(agg.aggId, stickyProvider));
		return candidate ?? resolveConfiguredDefaultModel(stickyProvider);
	}
	// Same rule for auto: a summary model nobody serves follows the default model.
	const autoId = autoModelIdOf(configured);
	if (autoId) return resolveAutoModel(autoId, stickyProvider) ?? resolveConfiguredDefaultModel();

	return configured;
}

/**
 * Strip a trailing human-readable display annotation from a model reference,
 * e.g. "default (currently S2A:gpt-5.5)" -> "default" or
 * "__agg__:abc (→ x, y)" -> "__agg__:abc". This lets a caller pass back either
 * the bare sentinel/token or the full annotated string shown in descriptions.
 */
function stripModelDisplayAnnotation(model: string): string {
	return model.replace(/\s*\((?:currently|→)[^)]*\)\s*$/i, "").trim();
}

function normalizeModelReference(model: string | null | undefined): string | null {
	const trimmed = stripModelDisplayAnnotation(model?.trim() ?? "");
	if (!trimmed) return null;
	if (trimmed === "default") return FOLLOW_DEFAULT_MODEL;
	if (trimmed === "summary") return FOLLOW_SUMMARY_MODEL;
	return trimmed;
}

function isMetaModelReference(model: string): boolean {
	return (
		model === FOLLOW_PARENT_MODEL ||
		isFollowDefaultModelValue(model) ||
		isFollowSummaryModelValue(model) ||
		!!parseAggModelValue(model) ||
		autoModelIdOf(model) !== null
	);
}

function expandModelReferenceForMatching(
	model: string | null | undefined,
	seen = new Set<string>(),
): Set<string> {
	const normalized = normalizeModelReference(model);
	const values = new Set<string>();
	if (!normalized) return values;

	values.add(normalized);
	if (seen.has(normalized)) return values;
	seen.add(normalized);

	if (isFollowDefaultModelValue(normalized)) {
		for (const value of expandModelReferenceForMatching(s().agent.defaultModel, seen)) {
			values.add(value);
		}
		return values;
	}

	if (isFollowSummaryModelValue(normalized)) {
		for (const value of expandModelReferenceForMatching(s().agent.summaryModel, seen)) {
			values.add(value);
		}
		return values;
	}

	// auto:<model> stands for every provider model that may serve it.
	const autoId = autoModelIdOf(normalized);
	if (autoId) {
		for (const value of listAutoModelCandidates(autoId)) values.add(value);
		return values;
	}

	const agg = parseAggModelValue(normalized);
	if (!agg) return values;

	if (agg.pinnedModel) {
		for (const value of expandModelReferenceForMatching(agg.pinnedModel, seen)) {
			values.add(value);
		}
		return values;
	}

	for (const member of getAggregation(agg.aggId)?.models ?? []) {
		for (const value of expandModelReferenceForMatching(member, seen)) {
			values.add(value);
		}
	}
	return values;
}

function findConcreteIntersection(left: Set<string>, right: Set<string>): string | null {
	for (const value of left) {
		if (right.has(value) && !isMetaModelReference(value)) return value;
	}
	return null;
}

/**
 * Resolve a candidate model against an allowed-model pool without triggering
 * aggregation routing. This is important for balanced aggregations: validation
 * should not advance round-robin state before the model is actually selected.
 */
export function resolveAllowedModelCandidate(
	candidate: string | null | undefined,
	allowedPool: string[],
): string | null {
	return resolveAllowedModelCandidateMatch(candidate, allowedPool)?.model ?? null;
}

/** Keep the legacy model choice while retaining the pool reference that owns its metadata. */
export function resolveAllowedModelCandidateMatch(
	candidate: string | null | undefined,
	allowedPool: string[],
): { model: string; poolIndex?: number } | null {
	const raw = normalizeModelReference(candidate);
	if (!raw) return null;
	if (allowedPool.length === 0) return { model: raw };

	// A concrete entry (or explicitly named sentinel/aggregation) owns its metadata
	// ahead of overlapping references. This must NOT reorder the model search itself.
	const exactIndex = allowedPool.findIndex((entry) => normalizeModelReference(entry) === raw);
	const candidateValues = expandModelReferenceForMatching(raw);
	for (const [index, allowedRaw] of allowedPool.entries()) {
		const allowed = normalizeModelReference(allowedRaw);
		if (!allowed) continue;

		const allowedValues = expandModelReferenceForMatching(allowed);
		const model = allowedValues.has(raw)
			? raw
			: findConcreteIntersection(candidateValues, allowedValues);
		if (model) return { model, poolIndex: exactIndex === -1 ? index : exactIndex };
	}

	return null;
}

/**
 * List the concrete models a (possibly meta) model reference can reach, in
 * reference order. Expansion reads settings only and never advances
 * aggregation routing, so callers can match by provider before selecting.
 */
export function listConcreteModelsForReference(model: string | null | undefined): string[] {
	const result: string[] = [];
	for (const value of expandModelReferenceForMatching(model)) {
		if (!isMetaModelReference(value) && !isModelProviderDisabled(value)) result.push(value);
	}
	return result;
}

/**
 * Format a pool of (possibly meta) model references for human/agent display.
 *
 * Meta references are kept as their token to preserve their "follow" semantics,
 * but annotated with what they currently resolve to so the agent can pick
 * correctly without guessing:
 *   - follow-default sentinel  -> "default (currently <model>)"
 *   - aggregation              -> "__agg__:<id> (currently <models>)"
 * Concrete models are shown as-is. Order is preserved; duplicate tokens removed.
 *
 * Pass the resulting string (or just the bare token, e.g. "default") back as a
 * model argument — `normalizeModelReference` strips the annotation.
 */
export function expandAllowedPoolForDisplay(pool: string[]): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const raw of pool) {
		const normalized = normalizeModelReference(raw);
		if (!normalized || seen.has(normalized)) continue;
		seen.add(normalized);

		if (!isMetaModelReference(normalized)) {
			result.push(normalized);
			continue;
		}

		// Meta reference: keep the token, annotate the current concrete target(s).
		const concrete: string[] = [];
		const concreteSeen = new Set<string>();
		for (const value of expandModelReferenceForMatching(normalized)) {
			if (!isMetaModelReference(value) && !concreteSeen.has(value)) {
				concreteSeen.add(value);
				concrete.push(value);
			}
		}
		const token =
			normalized === FOLLOW_DEFAULT_MODEL
				? "default"
				: normalized === FOLLOW_SUMMARY_MODEL
					? "summary"
					: normalized;
		result.push(concrete.length > 0 ? `${token} (currently ${concrete.join(", ")})` : token);
	}
	return result;
}

export function resolveEffectiveModel(
	model: string | null | undefined,
	stickyProvider?: string,
): string {
	const raw = model?.trim();
	if (raw === FOLLOW_PARENT_MODEL) {
		throw new ValidationError("Follow-parent model must be resolved in a subagent context");
	}
	if (!raw || isFollowDefaultModelValue(raw)) return resolveConfiguredDefaultModel(stickyProvider);
	if (isFollowSummaryModelValue(raw)) return resolveConfiguredSummaryModel(stickyProvider);

	const agg = parseAggModelValue(raw);
	if (agg) {
		// Pinned to a specific provider within the aggregation
		if (agg.pinnedModel) {
			return (
				sanitizeResolvedModelCandidate(agg.pinnedModel) ??
				resolveConfiguredDefaultModel(stickyProvider)
			);
		}
		// Auto mode — resolve via aggregation routing
		const resolved = sanitizeResolvedModelCandidate(resolveAggregation(agg.aggId, stickyProvider));
		if (resolved) return resolved;
		// Fallback to default if aggregation has no members
		return resolveConfiguredDefaultModel(stickyProvider);
	}
	// auto:<model> never falls back to another model: the caller chose this model.
	const autoId = autoModelIdOf(raw);
	if (autoId) {
		const resolved = resolveAutoModel(autoId, stickyProvider);
		if (!resolved) throw new AutoModelUnavailableError(autoId);
		return resolved;
	}

	return raw;
}

/** Published directory only; settings/model-list management owns auth checks and refreshes. */
function listCommandCodeModelValues(): string[] {
	const config = s().commandCode;
	if (config?.disabled) return [];
	return getCachedCommandCodeModels(config?.apiKey, config?.baseUrl).map(
		(model) => `${COMMAND_CODE_PREFIX}:${model.id}`,
	);
}

/**
 * Get all available model values (provider:id format), excluding hidden models
 * and models from disabled providers.
 */
export function getVisibleModels(): string[] {
	const hidden = new Set(s().agent.hiddenModels ?? []);
	const disabledPrefixes = getDisabledProviderPrefixes();
	const openai = openaiModelLister?.() ?? [];
	const anthropic = anthropicModelLister?.() ?? [];
	const codex = codexModelLister?.() ?? [];
	const nug = nugModelLister?.() ?? [];
	const gemini = geminiModelLister?.() ?? [];
	const commandCode = listCommandCodeModelValues();
	const custom = (s().agent.customModels ?? []).map((m) => {
		const value = m.value ?? "";
		return value.includes(":") ? value : `${m.provider ?? "openai"}:${value}`;
	});
	// Plugin providers come last so a plugin can never displace a builtin model value
	// in the dedupe below, matching how provider resolution prefers builtins.
	const extra = listExtraModels();
	const seen = new Set<string>();
	const result: string[] = [];
	for (const v of [
		...openai,
		...anthropic,
		...codex,
		...nug,
		...gemini,
		...commandCode,
		...custom,
		...extra,
	]) {
		if (seen.has(v) || hidden.has(v)) continue;
		const colonIdx = v.indexOf(":");
		if (colonIdx > 0 && disabledPrefixes.has(v.slice(0, colonIdx))) continue;
		seen.add(v);
		result.push(v);
	}
	return result;
}

/**
 * Models that may be exposed to the subagent tool. Unlike the regular picker,
 * subagents should not be offered NUG models explicitly marked unavailable.
 * Unknown cache state remains visible for compatibility with legacy gateways.
 */
function isKnownUnavailableNugConcreteModel(model: string): boolean {
	const colon = model.indexOf(":");
	if (colon <= 0) return false;
	const prefix = model.slice(0, colon);
	const config = getNugProviderConfig(prefix);
	if (!config) return false;
	return isNugCachedModelAvailable(config.id, model.slice(colon + 1)) === false;
}

export function getSubagentVisibleModels(): string[] {
	const concrete = getVisibleModels().filter((model) => !isKnownUnavailableNugConcreteModel(model));
	// Every auto:<model> some provider serves now, so subagents may name it and pools may hold it.
	const auto = legacyAutoPrefixInUse() ? [] : listAutoModelIds().map(autoModelValue);
	return [...auto, ...concrete];
}

// ---------------------------------------------------------------------------
// Provider config getters
// ---------------------------------------------------------------------------

export function getOpenaiProviderConfig(prefix?: string): OpenAIProviderConfig | undefined {
	const providers = (s().openaiProviders ?? []).filter((p) => !p.disabled);
	if (!prefix) return providers[0];
	return providers.find((p) => p.prefix === prefix);
}

export function usesCodexApiMode(prefix?: string): boolean {
	if (!prefix) return false;
	if (prefix === "codex") return true;
	return getOpenaiProviderConfig(prefix)?.apiMode === "codex";
}

function resolveNugChannelType(prefix?: string, model?: string): string | undefined {
	if (!prefix || !model) return undefined;
	const config = getNugProviderConfig(prefix);
	if (!config) return undefined;
	try {
		return resolveNugModelMeta(config.id, config.prefix, model).channelType;
	} catch {
		return undefined;
	}
}

export function usesCodexModel(prefix?: string, model?: string): boolean {
	if (usesCodexApiMode(prefix)) return true;
	return resolveNugChannelType(prefix, model) === "codex";
}

export function usesStatefulApi(prefix?: string): boolean {
	if (!prefix) return false;
	if (prefix === "codex") return true;
	const mode = getOpenaiProviderConfig(prefix)?.apiMode;
	return mode === "codex" || mode === "responses";
}

export function usesStatefulModel(prefix?: string, model?: string): boolean {
	if (prefix === "tokendance" && getTokenDanceRuntimeConfig()) {
		const rawModel = model?.startsWith("tokendance:") ? model.slice("tokendance:".length) : model;
		const catalog = getTokenDanceCatalogModels().find((m) => m.id === rawModel);
		if (!catalog) return false;
		const protocol =
			resolveModelProtocol("tokendance", model) ??
			selectTokenDanceProtocol(catalog.supported_protocols);
		return protocol === "openai-responses";
	}
	if (usesStatefulApi(prefix)) return true;
	if (usesCodexModel(prefix, model)) return true;
	// NUG "responses" channel models use the stateful /responses endpoint too.
	return resolveNugChannelType(prefix, model) === "responses";
}

export function isAnthropicProvider(prefix?: string): boolean {
	if (!prefix) return false;
	return !!getAnthropicProviderConfig(prefix);
}

export function isGeminiProvider(prefix?: string): boolean {
	if (!prefix) return false;
	return !!getGeminiProviderConfig(prefix);
}

/** Resolve after routing. Adapters clamp the desired tier against this source at request time. */
export function resolveDefaultReasoningEffort(provider?: string, model?: string): ReasoningEffort {
	if (model) {
		const value = provider && !model.includes(":") ? `${provider}:${model}` : model;
		const { card, reasoning } = getEffectiveModelProfile(value);
		const local = localReasoningEffort(
			reasoning.defaultLevel,
			card.provenance.default_reasoning_effort?.layer,
		);
		if (local) return local;
	}
	return s().agent.defaultReasoningEffort ?? "max";
}

/**
 * User-configured models that must NOT receive a reasoning-effort hint.
 *
 * Effort is sent to every model by default; this list plus the built-in
 * pre-4.6-Claude rule are the only exclusions. Read through
 * `modelAcceptsReasoningEffort` from @shared/reasoning-effort-support rather
 * than matched directly, so frontend and backend share one decision.
 */
export function getReasoningEffortBlocklist(): Array<{ pattern: string; enabled?: boolean }> {
	return s().agent.reasoningEffortBlocklist ?? [];
}

export function openaiProviderPrefix(config: OpenAIProviderConfig): string {
	return config.prefix;
}

export function getAnthropicProviderConfig(prefix?: string): AnthropicProviderConfig | undefined {
	const providers = (s().anthropicProviders ?? []).filter((p) => !p.disabled);
	if (!prefix) return providers[0];
	return providers.find((p) => p.prefix === prefix);
}

export function anthropicProviderPrefix(config: AnthropicProviderConfig): string {
	return config.prefix;
}

export function getNugProviderConfig(prefix?: string): NUGProviderConfig | undefined {
	const providers = (s().nugProviders ?? []).filter((p) => !p.disabled);
	if (!prefix) return providers[0];
	return providers.find((p) => p.prefix === prefix);
}

export function nugProviderPrefix(config: NUGProviderConfig): string {
	return config.prefix;
}

export function getGeminiProviderConfig(prefix?: string): GeminiProviderConfig | undefined {
	const providers = (s().geminiProviders ?? []).filter((p) => !p.disabled);
	if (!prefix) return providers[0];
	return providers.find((p) => p.prefix === prefix);
}

export function geminiProviderPrefix(config: GeminiProviderConfig): string {
	return config.prefix;
}

export function hasConfiguredGeminiProvider(): boolean {
	const providers = s().geminiProviders ?? [];
	return providers.some((p) => !p.disabled && !!p.apiKey);
}

function hasConfiguredOpenaiProvider(): boolean {
	const providers = s().openaiProviders ?? [];
	return providers.some((p) => !p.disabled && !!p.apiKey);
}

function hasConfiguredAnthropicProvider(): boolean {
	const providers = s().anthropicProviders ?? [];
	return providers.some((p) => !p.disabled && !!p.apiKey);
}

function hasConfiguredCodexProvider(): boolean {
	if (!s().codex) return false;
	try {
		return getCodexManager().availableCount > 0;
	} catch {
		return false;
	}
}

/** Command Code 的凭据可以来自设置页手填的 API key，或 CLI 落盘的 auth.json。 */
export function hasConfiguredCommandCodeProvider(): boolean {
	const config = s().commandCode;
	return !config?.disabled && !!resolveCommandCodeToken(config?.apiKey).credential;
}

/**
 * 逐模型协议：`modelProtocolOverrides`（「编辑此连接覆盖」里单独保存的那层）优先于
 * `modelProtocols`（设置页模型行写的 provider 层）；两层都没有时由各 provider 的默认规则决定。
 */
/**
 * 协议表的键是带前缀的完整模型 id（`openai:gpt-4o`）。
 * 调用方有时传入裸模型名，有时传入已经带前缀的 id；两种都收成同一把键。
 */
export function modelProtocolKey(prefix: string, model: string): string {
	const parsed = parseModelId(model);
	const bare = !parsed.provider || parsed.provider === prefix ? parsed.model : model;
	return `${prefix}:${bare}`;
}

export function resolveModelProtocol(prefix: string, model?: string): ModelProtocol | undefined {
	if (!model) return undefined;
	const key = modelProtocolKey(prefix, model);
	const agent = s().agent;
	return agent?.modelProtocolOverrides?.[key] ?? agent?.modelProtocols?.[key];
}

export function hasConfiguredNugProvider(): boolean {
	const providers = s().nugProviders ?? [];
	return providers.some((p) => !p.disabled && !!p.apiKey && !!p.baseUrl);
}

export function getFirstNugProvider(): NUGProviderConfig | undefined {
	return (s().nugProviders ?? []).find((p) => !p.disabled && !!p.apiKey && !!p.baseUrl);
}

// ---------------------------------------------------------------------------
// Provider resolution
// ---------------------------------------------------------------------------

function getConfiguredProviderCandidates(): string[] {
	const available = new Set<string>();
	const tokenDance = getTokenDanceRuntimeConfig();
	if (tokenDance && !tokenDance.disabled) available.add("tokendance");
	if (hasConfiguredOpenaiProvider()) {
		for (const p of s().openaiProviders ?? []) {
			if (!p.disabled && p.apiKey) available.add(p.prefix || "openai");
		}
	}
	if (hasConfiguredAnthropicProvider()) {
		for (const p of s().anthropicProviders ?? []) {
			if (!p.disabled && p.apiKey) available.add(p.prefix || "anthropic");
		}
	}
	if (hasConfiguredCodexProvider()) {
		available.add("codex");
	}
	if (hasConfiguredCommandCodeProvider()) {
		available.add("CommandCode");
	}
	if (hasConfiguredNugProvider()) {
		for (const p of s().nugProviders ?? []) {
			if (!p.disabled && p.apiKey && p.baseUrl) available.add(p.prefix || "nug");
		}
	}
	if (hasConfiguredGeminiProvider()) {
		for (const p of s().geminiProviders ?? []) {
			if (!p.disabled && p.apiKey) available.add(p.prefix || "gemini");
		}
	}
	const result: string[] = [];

	const preferredOpenai = (s().openaiProviders ?? []).find((p) => p.apiKey)?.prefix;
	if (preferredOpenai && available.has(preferredOpenai)) {
		result.push(preferredOpenai);
	}

	const preferredAnthropic = (s().anthropicProviders ?? []).find((p) => p.apiKey)?.prefix;
	if (preferredAnthropic && available.has(preferredAnthropic)) {
		result.push(preferredAnthropic);
	}

	if (available.has("codex")) {
		result.push("codex");
	}

	for (const provider of available) {
		if (!result.includes(provider)) result.push(provider);
	}
	return result;
}

/** Resolve provider name for a given model (supports "provider:model" prefix). */
export function resolveProvider(model?: string): string {
	// `auto` is not a provider: name the one the value resolves to now, side-effect free.
	const autoId = autoModelIdOf(model);
	if (autoId) {
		const first = orderedAutoModelCandidates(autoId)[0];
		if (first) return parseModelId(first).provider as string;
	}
	const { provider: explicit, model: bare } = parseModelId(model);
	if (explicit) return explicit;

	if (bare) {
		if (getBuiltinCodexModels().includes(bare)) return "codex";

		const custom = s().agent.customModels ?? [];
		const found = custom.find((m) => m.value === bare || m.value === model);
		if (found?.provider) return found.provider;

		if (openaiModelChecker?.(bare)) return "openai";
		if (anthropicModelChecker?.(bare)) return "anthropic";
		if (codexModelChecker?.(bare)) return "codex";
		if (nugModelChecker?.(bare)) return "nug";
		const geminiPrefix = geminiModelChecker?.(bare);
		if (geminiPrefix) return geminiPrefix;
		// Consulted only after every builtin declined, so a plugin cannot shadow a
		// builtin model id. Plugin models normally carry an explicit prefix; this
		// covers values that lost theirs.
		const extraPrefix = resolveExtraProvider(bare);
		if (extraPrefix) return extraPrefix;
	}

	const configured = getConfiguredProviderCandidates();
	if (configured.length > 0) {
		return configured[0];
	}

	return "anthropic";
}

// ---------------------------------------------------------------------------
// Context window sizes
// ---------------------------------------------------------------------------

/**
 * Resolve a meta-model reference (follow-default sentinel or aggregation value)
 * to a representative concrete "provider:model" for capability/context-window
 * lookups. Unlike `resolveEffectiveModel`/`resolveAggregation`, this is side
 * effect free: balanced aggregations resolve to their first eligible member instead of
 * advancing the round-robin counter, since lookups must not perturb routing.
 * Concrete or unknown values pass through unchanged.
 */
function resolveMetaModelForLookup(model: string, seen = new Set<string>()): string {
	const raw = model?.trim();
	if (!raw || seen.has(raw)) return raw ?? "";
	seen.add(raw);

	if (isFollowDefaultModelValue(raw)) {
		const configured = s().agent.defaultModel?.trim();
		// No default configured: return the sentinel unchanged rather than naming
		// a model nobody selected. This is a metadata lookup (context window,
		// capabilities), so the caller detects "did not resolve" and uses its own
		// tier default — it must not throw, and it must not fabricate a model
		// whose context window would then be reported as fact.
		if (!configured || isFollowDefaultModelValue(configured)) return raw;
		return resolveMetaModelForLookup(configured, seen);
	}

	const autoId = autoModelIdOf(raw);
	if (autoId) return orderedAutoModelCandidates(autoId)[0] ?? raw;

	const agg = parseAggModelValue(raw);
	if (!agg) return raw;

	if (agg.pinnedModel) return resolveMetaModelForLookup(agg.pinnedModel, seen);

	const group = getAggregation(agg.aggId);
	const first = group && eligibleAggregationModels(group)[0];
	return resolveMetaModelForLookup(first ?? FOLLOW_DEFAULT_MODEL, seen);
}

/**
 * Drop a leading channel segment from an id (`anthropic:GLM-5.1` → `GLM-5.1`).
 * Gateway-routed ids keep that segment after the provider prefix is stripped.
 */
function stripChannelSegment(model: string): string {
	const idx = model.indexOf(":");
	if (idx > 0 && idx < model.length - 1) return model.slice(idx + 1);
	return model;
}

/** The catalog's window for a bare upstream id, independent of any provider binding. */
function catalogContextWindow(upstreamModelId: string): number | null {
	for (const id of new Set([upstreamModelId, stripChannelSegment(upstreamModelId)])) {
		try {
			const window = modelProfile(resolveEffectiveModelCard({ upstreamModelId: id })).contextWindow;
			if (typeof window === "number") return window;
		} catch {
			/* An ambiguous or invalid identity has no seed window. */
		}
	}
	return null;
}

/**
 * Seed windows for a list of models, used to prefill the per-model override
 * inputs in the provider settings UI. The name is kept because several call
 * sites and the settings API response field use it.
 */
export function getBuiltinModelContextWindows(
	models: string[],
	provider: string,
): Record<string, number> {
	const result: Record<string, number> = {};
	for (const model of models) {
		const bareModel = parseModelId(model).model;
		const contextWindow = bareModel ? catalogContextWindow(bareModel) : null;
		if (contextWindow) result[provider ? `${provider}:${bareModel}` : model] = contextWindow;
	}
	return result;
}

/**
 * Where an effective context window came from, in descending priority.
 *
 * - `user`: an explicit binding/per-model override (including migrated settings)
 * - `card`: model/variant metadata the USER set (an edited or newly created card)
 * - `catalog`: model metadata reported by a gateway (NUG model catalog)
 * - `provider`: the provider's own `defaultContextWindow` field
 * - `builtin`: a model card field seeded by NarraFork and left untouched
 * - `fallback`: nothing matched, the {@link DEFAULT_CONTEXT_WINDOW} default
 *
 * Callers that apply a capability floor (e.g. Anthropic's 1M official-API
 * window) must skip the floor for `user` / `provider` / `card` so an explicitly
 * configured smaller window is not silently overridden.
 *
 * `card` and `builtin` both come from the card layer and differ ONLY in who set
 * the value — and that difference is load-bearing, not cosmetic. The floor
 * applies to `builtin`, which is why `claude-sonnet-4-5` (a 200k card row, but a
 * member of the Sonnet 4 family whose official path sends the 1M beta header)
 * still reports 1M exactly as it did before cards existed. Reporting `card` for
 * builtin values would skip the floor and silently drop those models to 200k.
 */
export type ModelContextWindowSource =
	| "user"
	| "card"
	| "provider"
	| "catalog"
	| "builtin"
	| "fallback";

export interface ModelContextWindowResolution {
	contextWindow: number;
	source: ModelContextWindowSource;
}

export function resolveModelContextWindow(
	model: string,
	provider: string,
	/** `own: false` skips this binding. `automatic` skips both local scopes. */
	options: { own?: boolean; automatic?: boolean } = {},
): ModelContextWindowResolution {
	// Defensive: callers may pass a meta-model reference instead of a concrete
	// model — either the follow-default sentinel or an aggregation value. When an
	// aggregation value (`__agg__:<id>`) is split into provider/model halves by a
	// caller, it arrives as provider="__agg__", model="<id>". Resolve such meta
	// references to a representative concrete model first, otherwise the lookup
	// matches nothing and silently falls back to the default context window (wrong tier for
	// large-context models). Resolution here is side-effect free: it does not
	// advance balanced-aggregation round-robin state.
	const reconstructed =
		provider && !model.startsWith(`${provider}:`) ? `${provider}:${model}` : model;
	const metaRef = isMetaModelReference(reconstructed)
		? reconstructed
		: isMetaModelReference(model)
			? model
			: null;
	if (metaRef) {
		const concrete = resolveMetaModelForLookup(metaRef);
		if (concrete && concrete !== metaRef) {
			const parsed = parseModelId(concrete);
			return resolveModelContextWindow(parsed.model, parsed.provider ?? "", options);
		}
	}

	const bareModel =
		provider === "tokendance" && getTokenDanceRuntimeConfig()
			? model.startsWith("tokendance:")
				? model.slice("tokendance:".length)
				: model
			: parseModelId(model).model;
	const fullModelValue = provider ? `${provider}:${bareModel}` : model;

	if (provider === "tokendance" && getTokenDanceRuntimeConfig()) {
		const user = getEffectiveModelProfile(fullModelValue, options);
		if (
			typeof user.contextWindow === "number" &&
			user.contextWindowSource?.layer.startsWith("local-")
		)
			return {
				contextWindow: user.contextWindow,
				source: user.contextWindowSource.layer === "local-model" ? "card" : "user",
			};
		const catalog = getTokenDanceCatalogModels().find((m) => m.id === bareModel);
		if (catalog && catalog.context_length > 0)
			return { contextWindow: catalog.context_length, source: "catalog" };
		return { contextWindow: DEFAULT_CONTEXT_WINDOW, source: "fallback" };
	}

	const metadataModel =
		provider && !model.startsWith(`${provider}:`) ? `${provider}:${model}` : model;
	const profile = getEffectiveModelProfile(metadataModel, options);
	const window = profile.contextWindow;
	const layer = profile.contextWindowSource?.layer;
	// Explicit unknown blocks every lower fallback.
	if (window === null) return { contextWindow: DEFAULT_CONTEXT_WINDOW, source: "fallback" };
	if (window !== undefined && (layer?.startsWith("local-") || layer === "discovered"))
		return {
			contextWindow: window,
			source: layer === "local-connection" ? "user" : layer === "discovered" ? "catalog" : "card",
		};
	// A provider's explicit budget outranks presets, but not local model/binding
	// decisions or the gateway's discovered window.
	const configured =
		getOpenaiProviderConfig(provider)?.defaultContextWindow ??
		getAnthropicProviderConfig(provider)?.defaultContextWindow ??
		getGeminiProviderConfig(provider)?.defaultContextWindow;
	if (configured) return { contextWindow: configured, source: "provider" };
	return window !== undefined
		? { contextWindow: window, source: "builtin" }
		: { contextWindow: DEFAULT_CONTEXT_WINDOW, source: "fallback" };
}

export function getModelContextWindow(model: string, provider: string): number | null {
	return resolveModelContextWindow(model, provider).contextWindow;
}

/**
 * Fallback context window when a model has no configured, catalog, or card value.
 * Kept deliberately generous so unknown modern models do not compact too early.
 */
export const DEFAULT_CONTEXT_WINDOW = 272_000;

/** Threshold above which a model is considered "large context". */
export const LARGE_CONTEXT_BOUNDARY = 600_000;

// Re-exported from the shared single source of truth so existing importers
// (settings/index, narrator-event-handler) keep working unchanged.
export { DEFAULT_CONTEXT_THRESHOLDS };

export const DEFAULT_AUTO_COMPACT_KEEP_PAIRS = 2;

/**
 * Resolve the summary model's effective context window (tokens).
 * Uses the built-in card table when the provider has no explicit setting.
 *
 * The summary model is left EMPTY by design on a fresh install and then follows
 * the default model (see `resolveConfiguredSummaryModel`), so this lookup must
 * follow the same rule. Parsing the raw setting instead handed `""` to the
 * model catalog, whose query validation threw "Invalid string at
 * ModelQuery.upstreamModelId" — before compact ever reached `summaryGenerate`,
 * which already resolved the empty value correctly.
 *
 * This is a metadata lookup: when nothing resolves (no default model either) it
 * returns the tier default instead of throwing, and leaves reporting "no model
 * configured" to the generate call that actually needs one.
 */
export function getSummaryModelContextWindow(modelOverride?: string): number {
	return getSummaryModelContextWindowDetail(modelOverride).contextWindow;
}

/**
 * Resolve the summary model's context window WITH its provenance, so compact can
 * tell "user filled this in" apart from "nothing matched, using the tier default".
 *
 * Compact packing must be more conservative on `fallback`: a custom model with an
 * empty window would otherwise be packed as if it had `DEFAULT_CONTEXT_WINDOW`
 * and the summary request hangs with zero streamed chars until the stall watchdog.
 */
export function getSummaryModelContextWindowDetail(modelOverride?: string): {
	contextWindow: number;
	source: ModelContextWindowSource;
} {
	const configured = s().agent.summaryModel?.trim();
	const summaryRef =
		!configured || isFollowSummaryModelValue(configured) ? FOLLOW_DEFAULT_MODEL : configured;
	const override = modelOverride?.trim();
	const requested = !override || isFollowSummaryModelValue(override) ? summaryRef : override;

	let concrete = resolveMetaModelForLookup(requested);
	// A broken/empty aggregation falls back to the default model, mirroring
	// `resolveEffectiveModel` / `resolveConfiguredSummaryModel`.
	if (isMetaModelReference(concrete)) concrete = resolveMetaModelForLookup(FOLLOW_DEFAULT_MODEL);
	if (!concrete || isMetaModelReference(concrete)) {
		return { contextWindow: DEFAULT_CONTEXT_WINDOW, source: "fallback" };
	}

	const parsed = parseModelId(concrete);
	const prov = parsed.provider ?? "anthropic";
	const resolved = resolveModelContextWindow(parsed.model, prov);
	return { contextWindow: resolved.contextWindow, source: resolved.source };
}

export function getContextThresholds(model: string, provider: string): { compactStart: number } {
	const ctxWin = getModelContextWindow(model, provider) ?? DEFAULT_CONTEXT_WINDOW;
	const tier = ctxWin > LARGE_CONTEXT_BOUNDARY ? "large" : "standard";
	const userThresholds = s().agent.contextThresholds;
	const cfg = userThresholds?.[tier] ?? DEFAULT_CONTEXT_THRESHOLDS[tier];
	return {
		compactStart: cfg.compactStart ?? DEFAULT_CONTEXT_THRESHOLDS[tier].compactStart,
	};
}

export function getAutoCompactKeepPairs(): number {
	const configured = s().agent.autoCompactKeepPairs;
	if (typeof configured !== "number" || !Number.isFinite(configured)) {
		return DEFAULT_AUTO_COMPACT_KEEP_PAIRS;
	}
	return Math.max(1, Math.min(25, Math.floor(configured)));
}

export function getCompactMaxRetries(): number {
	return normalizeCompactRetryLimit(s().agent.compactMaxRetries);
}

/**
 * Whether a newly-sent user message should wait for an in-progress context
 * compaction to finish before being sent. Default false = send immediately.
 */
export function getQueueDuringCompaction(): boolean {
	return s().agent.queueDuringCompaction ?? false;
}

/**
 * Whether context compaction should fork the narrator's primary model cached prefix
 * instead of calling the configured summary model. Default false.
 */
export function getCompactUsePrimaryModel(): boolean {
	return s().agent.compactUsePrimaryModel ?? false;
}

export function resolveCompactUsePrimaryModel(override?: "inherit" | "on" | "off" | null): boolean {
	if (override === "on") return true;
	if (override === "off") return false;
	return getCompactUsePrimaryModel();
}

export function getModelMaxCompletionTokens(model: string, provider: string): number | null {
	const full = provider && !model.startsWith(`${provider}:`) ? `${provider}:${model}` : model;
	return getEffectiveModelProfile(full).maxOutputTokens ?? null;
}
