/**
 * Provider resolution, model parsing, context window management, and model registry.
 * Extracted from the monolithic settings/index.ts.
 */
import { ANTIGRAVITY_PROVIDER } from "@shared/antigravity";
import { type AutoCandidateInput, autoCandidates, autoModelValue } from "@shared/auto-model";
import {
	canServe,
	decideAutoRoute,
	inputLimitedValues,
	orderAutoCandidates,
} from "@shared/auto-route-strategy";
import { normalizeCompactRetryLimit } from "@shared/compact-settings";
import { DEFAULT_CONTEXT_THRESHOLDS } from "@shared/context-thresholds";
import { ERROR_CATALOG } from "@shared/error-catalog";
import { modelProfile } from "@shared/model-catalog/profile";
import { parseModelId } from "@shared/model-id";
import { type RoutingDecision, routingRule, type RoutingSource } from "@shared/model-routing";
import {
	FOLLOW_DEFAULT_MODEL,
	FOLLOW_SUMMARY_MODEL,
	formatModelSelection,
	type ModelSelection,
	parseModelSelection,
} from "@shared/model-selection";
import { localReasoningEffort, type ReasoningEffort } from "@shared/reasoning-effort";
import { selectTokenDanceProtocol } from "@shared/tokendance";
import { cachedAgyModels } from "../agent/agy/agy-models";
import { CODEX_PREFIX, codexAccountScope, extraCodexGroups, isCodexPrefix } from "../codex-groups";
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
import { libraryBindings, libraryIdentity, libraryModel } from "../model-catalog/model-library";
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
		...new Set([
			...getCatalogModelIdsForProvider("codex"),
			...libraryBindings("codex").map((value) => value.slice(6)),
			...FALLBACK_BUILTIN_CODEX_MODELS,
		]),
	];
}

/** `codex` and the prefixes of the extra account groups. */
function codexPrefixes(): string[] {
	return [CODEX_PREFIX, ...extraCodexGroups(s()).map((group) => group.prefix)];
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
registerCodexModelLister(() =>
	codexPrefixes().flatMap((prefix) =>
		getCodexManager().hasConfiguredCredentials(codexAccountScope(s(), prefix))
			? getBuiltinCodexModels().map((m) => `${prefix}:${m}`)
			: [],
	),
);

// The options Worker loads Codex catalog variants itself; only send the tiny compatibility floor.
registerModelOptionsCapture("codex", (group) =>
	captureModelOptionsArray(FALLBACK_BUILTIN_CODEX_MODELS, (id) => optionInput(group, id)),
);
registerModelOptionsCapture("command-code", (group) =>
	captureCommandCodeModelOptions(group, s().commandCode?.apiKey, s().commandCode?.baseUrl),
);
registerModelOptionsCapture("antigravity", (group) =>
	captureModelOptionsArray(cachedAgyModels(s().antigravity), (model) =>
		optionInput(group, model.id, model.name),
	),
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
registerModelListReader("antigravity", () =>
	cachedAgyModels(s().antigravity).map((model) => ({ id: model.id })),
);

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

export { FOLLOW_DEFAULT_MODEL, FOLLOW_SUMMARY_MODEL, parseModelId };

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

/** User-confirmed identities take precedence. Unseen bindings may only join via a
 * strong catalog match while the directory owner is publishing their initial defaults. */
export function autoCandidateGroups(
	onlyModelId?: string,
	onIdentity?: (value: string, modelId: string) => void,
) {
	const excluded = new Set(s().agent.autoExcludedProviders ?? []);
	const groups = new Map<string, { inputs: AutoCandidateInput[]; manual: string[] }>();
	for (const value of getVisibleModels()) {
		const { provider } = parseModelId(value);
		if (!provider || autoModelIdOf(value) !== null) continue;
		const binding = libraryIdentity(value);
		const { modelId, matchedVia } = binding ?? identifyModelValue(value);
		if (modelId) onIdentity?.(value, modelId);
		if (
			!modelId ||
			(onlyModelId && onlyModelId !== modelId) ||
			(matchedVia !== "exact" && matchedVia !== "alias")
		)
			continue;
		let group = groups.get(modelId);
		if (!group) {
			group = { inputs: [], manual: [] };
			groups.set(modelId, group);
		}
		if (binding?.automatic === false || excluded.has(provider)) group.manual.push(value);
		else group.inputs.push({ value, provider, modelId, matchedVia, managed: !!binding });
	}
	return groups;
}

export function listAutoModelCandidates(modelId: string): string[] {
	modelId = libraryModel(modelId)?.id ?? modelId;
	const inputs = autoCandidateGroups(modelId).get(modelId)?.inputs ?? [];
	return autoCandidates(modelId, inputs).map((c) => c.value);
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
) => Pick<RoutingSource, "available" | "unreachable" | "subscription" | "recoversAt">;
let autoSourceProbe: AutoSourceProbe | null = null;
export function registerAutoSourceProbe(probe: AutoSourceProbe | null): void {
	autoSourceProbe = probe;
}

function autoSourceFactsFor(value: string): ReturnType<AutoSourceProbe> {
	return (
		autoSourceProbe?.(parseModelId(value).provider as string, value) ?? {
			available: true,
			subscription: false,
		}
	);
}

/** Whether a concrete binding can serve a request right now. */
export function isAutoSourceAvailable(value: string): boolean {
	const { available, unreachable } = autoSourceFactsFor(value);
	return available && !unreachable;
}

/** Read each profile once: ordering and the picker must see the same capability and price data. */
function routingMetadata(value: string) {
	try {
		const { referencePricing, inputModalities } = getEffectiveModelProfile(value);
		const input = Number(referencePricing?.input ?? NaN),
			output = Number(referencePricing?.output ?? NaN);
		const referencePrice = Number.isFinite(input + output) ? input + output : undefined;
		return { referencePrice, inputModalities };
	} catch {
		return {};
	}
}

/** Reference input + output price per million tokens, when known. */
export function referencePricePerMillion(value: string): number | undefined {
	return routingMetadata(value).referencePrice;
}

/** Facts for one model; preview and request resolution use the same signals. */
export function autoRoutingSources(
	modelId: string,
	candidates = listAutoModelCandidates(modelId),
): RoutingSource[] {
	const inputs = new Map<string, readonly string[]>();
	const sources: RoutingSource[] = candidates.map((value) => {
		const provider = parseModelId(value).provider as string;
		const facts = autoSourceFactsFor(value);
		const { referencePrice: price, inputModalities } = routingMetadata(value);
		if (inputModalities) inputs.set(value, inputModalities);
		return {
			value,
			provider,
			available: facts.available,
			...(facts.unreachable && { unreachable: true }),
			subscription: facts.subscription,
			...(facts.recoversAt !== undefined && { recoversAt: facts.recoversAt }),
			...(price !== undefined && { referencePrice: price }),
		};
	});
	if (inputs.size > 1) {
		const limited = inputLimitedValues(inputs);
		for (const source of sources) if (limited.has(source.value)) source.inputLimited = true;
	}
	return sources;
}

export function orderedAutoModelCandidates(modelId: string): string[] {
	modelId = libraryModel(modelId)?.id ?? modelId;
	return orderAutoCandidates(
		autoRoutingSources(modelId),
		routingRule(s().agent.modelRouting, modelId),
	);
}

/** Every model that at least one provider can serve through `auto:`. */
export function listAutoModelIds(): string[] {
	return [...autoCandidateGroups()].flatMap(([id, group]) => (group.inputs.length ? [id] : []));
}

/**
 * An installation that already had a provider prefixed `auto` keeps its values working
 * until the provider is renamed; such values are not `auto:` routing.
 */
function legacyAutoPrefixInUse(source = s()): boolean {
	return !!(
		source.customApiProviders?.some((provider) => provider.prefix === "auto") ||
		source.nugProviders?.some((provider) => provider.prefix === "auto")
	);
}

/** The sole settings-dependent wire exception: a pre-existing provider named `auto`. */
export function parseRuntimeModelSelection(
	value: string | null | undefined,
	source?: NarraForkSettings,
): ModelSelection | null {
	const selection = parseModelSelection(value);
	return selection?.kind === "auto" && legacyAutoPrefixInUse(source)
		? parseModelSelection(value, { legacyAutoProvider: true })
		: selection;
}

export function requireModelSelection(value: string): ModelSelection {
	const selection = parseRuntimeModelSelection(value);
	if (!selection) {
		throw new ValidationError(
			"Invalid or retired model selection. Choose a model or a specific source again.",
		);
	}
	return selection;
}

function autoModelIdOf(value: string | null | undefined): string | null {
	const selection = parseRuntimeModelSelection(value);
	return selection?.kind === "auto" ? selection.modelId : null;
}

type OnAutoDecision = (decision: RoutingDecision) => void;
export function autoModelDecision(modelId: string, stickyProvider?: string): RoutingDecision {
	modelId = libraryModel(modelId)?.id ?? modelId;
	return decideAutoRoute(
		autoRoutingSources(modelId),
		routingRule(s().agent.modelRouting, modelId),
		stickyProvider,
	);
}

/**
 * Where an `auto:` selection goes after `failed` (a full binding) refused a request: `failed`
 * itself while it still counts as able to serve (an ordinary error never switches; repeated
 * failures to connect do, see sourcing/source-outage.ts), or when nothing else can. A short recovery does not hold it: the caller has already ruled out waiting.
 */
export function resolveAutoSourceAfterFailure(modelRef: string, failed: string): string {
	const autoId = autoModelIdOf(modelRef);
	if (!autoId) return failed;
	const modelId = libraryModel(autoId)?.id ?? autoId;
	const sources = autoRoutingSources(modelId).map((source) => ({
		...source,
		recoversAt: undefined,
	}));
	if (sources.some((it) => it.value === failed && canServe(it))) return failed;
	const rule = routingRule(s().agent.modelRouting, modelId);
	return decideAutoRoute(sources, rule, failed).value ?? failed;
}

/** Only successful resolution publishes a decision. In particular a missing summary target
 * must not be reported as the source when the default model actually served it. */
export function resolveAutoModel(
	modelId: string,
	stickyProvider?: string,
	onAutoDecision?: OnAutoDecision,
): string | null {
	const decision = autoModelDecision(modelId, stickyProvider);
	if (decision.value) onAutoDecision?.(decision);
	return decision.value;
}

/** An `auto:` value names a model no provider serves right now. */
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
 * Reject invalid selections and canonicalize automatic aliases to stable local model IDs.
 * Do not require a live account: a temporary outage must not make saved settings uneditable.
 * Only call for model values the user is writing or changing.
 */
export function normalizeAutoModelValueForSave<T extends string | null | undefined>(
	value: T,
): T | string {
	if (!value?.trim()) return value;
	const selection = requireModelSelection(value);
	if (selection.kind !== "auto") return formatModelSelection(selection);
	const { modelId } = selection;
	const canonical = canonicalCatalogModelId(modelId);
	if (!canonical) {
		throw new ValidationError(
			`"${modelId}" is not a known model, so auto cannot route it. ` +
				"Choose a configured model or a provider explicitly.",
		);
	}
	return autoModelValue(canonical);
}

/** An unset or self-referential summary follows the default. An invalid value does not. */
function summaryReference(source: NarraForkSettings): string {
	const value = source.agent.summaryModel?.trim();
	const selection = parseModelSelection(value);
	return !value || (selection?.kind === "follow" && selection.target === "summary")
		? FOLLOW_DEFAULT_MODEL
		: value;
}

/** Unwrap settings references only, never run routing. There are at most two hops:
 * summary → default → selection. Parent following requires a separate ACL decision. */
export function configuredModelSelection(value: string, source = s()) {
	let selection = parseRuntimeModelSelection(value, source);
	if (selection?.kind === "follow" && selection.target === "summary")
		selection = parseRuntimeModelSelection(summaryReference(source), source);
	if (selection?.kind === "follow" && selection.target === "default")
		selection = parseRuntimeModelSelection(source.agent.defaultModel, source);
	return selection?.kind === "follow" ? null : selection;
}

/**
 * The model reference reasoning translation should use, or `undefined` when it
 * follows `agent.summaryModel`.
 *
 * `undefined` rather than a resolved concrete model on purpose: callers pass it
 * as `summaryGenerate`'s `modelOverride`, and an override pins the value at call
 * time. Returning the summary model here would freeze that binding, defeating
 * the "follow the summary model dynamically" contract of the `__summary__`
 * sentinel. Other references are resolved inside the generate path.
 */
export function resolveTranslationModelOverride(): string | undefined {
	const configured = s().agent.translationModel?.trim();
	if (!configured) return undefined;
	const selection = requireModelSelection(configured);
	return selection.kind === "follow" && selection.target === "summary" ? undefined : configured;
}

/**
 * Strip a trailing human-readable display annotation from a model reference,
 * e.g. "default (currently S2A:gpt-5.5)" -> "default" or
 * "auto:abc (→ x, y)" -> "auto:abc". This lets a caller pass back either
 * the bare sentinel/token or the full annotated string shown in descriptions.
 */
function stripModelDisplayAnnotation(model: string): string {
	return model.replace(/\s*\((?:currently|→)[^)]*\)\s*$/i, "").trim();
}

/** Agent and Send can return the annotated token from their allowed-pool description. */
export function normalizeSubagentModelArgument(model: string): string {
	const ref = normalizeModelReference(model);
	if (!ref) throw new ValidationError("A valid model selection is required");
	return normalizeAutoModelValueForSave(ref);
}

function normalizeModelReference(model: string | null | undefined): string | null {
	const trimmed = stripModelDisplayAnnotation(model?.trim() ?? "");
	if (!trimmed) return null;
	if (trimmed === "default") return FOLLOW_DEFAULT_MODEL;
	if (trimmed === "summary") return FOLLOW_SUMMARY_MODEL;
	const selection = parseRuntimeModelSelection(trimmed);
	return selection && formatModelSelection(selection);
}

function isMetaModelReference(model: string): boolean {
	const selection = parseRuntimeModelSelection(model);
	return !selection || selection.kind === "follow" || selection.kind === "auto";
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

	if (normalized === FOLLOW_DEFAULT_MODEL || normalized === FOLLOW_SUMMARY_MODEL) {
		const target =
			normalized === FOLLOW_DEFAULT_MODEL ? s().agent.defaultModel : summaryReference(s());
		for (const value of expandModelReferenceForMatching(target, seen)) values.add(value);
	} else {
		const autoId = autoModelIdOf(normalized);
		if (autoId) for (const value of listAutoModelCandidates(autoId)) values.add(value);
	}
	return values;
}

function findConcreteIntersection(left: Set<string>, right: Set<string>): string | null {
	for (const value of left) {
		if (right.has(value) && !isMetaModelReference(value)) return value;
	}
	return null;
}

/** Check the allowed-model pool without dispatching a request or freezing its source. */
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

	// An exact entry (including a named reference) owns its metadata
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
 * reference order. Expansion does not choose a source or run the routing strategy.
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
 *   - automatic selection      -> "auto:<id> (currently <sources>)"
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
		const concrete = listConcreteModelsForReference(normalized);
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
	onAutoDecision?: OnAutoDecision,
): string {
	let selection = requireModelSelection(model?.trim() || FOLLOW_DEFAULT_MODEL);
	if (selection.kind === "follow" && selection.target === "summary") {
		selection = requireModelSelection(summaryReference(s()));
		// Keep the summary-only fallback. Explicit auto choices never change logical model.
		if (selection.kind === "auto") {
			const resolved = resolveAutoModel(selection.modelId, stickyProvider, onAutoDecision);
			if (resolved) return resolved;
			selection = { kind: "follow", target: "default" };
		}
	}
	if (selection.kind === "follow") {
		if (selection.target === "parent") {
			throw new ValidationError("Follow-parent model must be resolved in a subagent context");
		}
		const configured = s().agent.defaultModel?.trim();
		if (!configured) throw new DefaultModelNotConfiguredError();
		selection = requireModelSelection(configured);
		if (selection.kind === "follow") throw new DefaultModelNotConfiguredError();
	}
	if (selection.kind === "auto") {
		const resolved = resolveAutoModel(selection.modelId, stickyProvider, onAutoDecision);
		if (!resolved) throw new AutoModelUnavailableError(selection.modelId);
		return resolved;
	}
	return formatModelSelection(selection);
}

/** Published directory only; settings/model-list management owns auth checks and refreshes. */
function listCommandCodeModelValues(): string[] {
	const config = s().commandCode;
	if (config?.disabled) return [];
	return getCachedCommandCodeModels(config?.apiKey, config?.baseUrl).map(
		(model) => `${COMMAND_CODE_PREFIX}:${model.id}`,
	);
}

function listAntigravityModelValues(): string[] {
	return cachedAgyModels(s().antigravity).map((model) => `${ANTIGRAVITY_PROVIDER}:${model.id}`);
}

/**
 * Get all available model values (provider:id format), excluding hidden models
 * and models from disabled providers.
 */
export function getVisibleModels(includeHidden = false): string[] {
	const hidden = new Set(includeHidden ? [] : (s().agent.hiddenModels ?? []));
	const disabledPrefixes = getDisabledProviderPrefixes();
	const openai = openaiModelLister?.() ?? [];
	const anthropic = anthropicModelLister?.() ?? [];
	const codex = codexModelLister?.() ?? [];
	const nug = nugModelLister?.() ?? [];
	const gemini = geminiModelLister?.() ?? [];
	const commandCode = listCommandCodeModelValues();
	const antigravity = listAntigravityModelValues();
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
		...antigravity,
		...custom,
		...extra,
	]) {
		if (seen.has(v) || hidden.has(v)) continue;
		const selection = parseRuntimeModelSelection(v);
		if (!selection || selection.kind === "follow" || selection.kind === "auto") continue;
		if (selection.kind === "pin" && disabledPrefixes.has(selection.provider)) continue;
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
	if (isCodexPrefix(s(), prefix)) return true;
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
	if (isCodexPrefix(s(), prefix)) return true;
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

function hasConfiguredCodexProvider(prefix: string): boolean {
	if (!s().codex) return false;
	try {
		return getCodexManager().countAvailable(codexAccountScope(s(), prefix)) > 0;
	} catch {
		return false;
	}
}

/** Command Code 的凭据可以来自设置页手填的 API key，或 CLI 落盘的 auth.json。 */
export function hasConfiguredCommandCodeProvider(): boolean {
	const config = s().commandCode;
	return !config?.disabled && !!resolveCommandCodeToken(config?.apiKey).credential;
}

/** Antigravity 就绪与否以本地自检缓存的可用模型为准；没有开启时一律没有。 */
export function hasConfiguredAntigravityProvider(): boolean {
	return cachedAgyModels(s().antigravity).length > 0;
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
	for (const prefix of codexPrefixes()) {
		if (hasConfiguredCodexProvider(prefix)) available.add(prefix);
	}
	if (hasConfiguredCommandCodeProvider()) {
		available.add("CommandCode");
	}
	if (hasConfiguredAntigravityProvider()) {
		available.add(ANTIGRAVITY_PROVIDER);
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
	const selection = model?.trim() ? requireModelSelection(model) : null;
	if (selection?.kind === "pin") return selection.provider;
	if (selection?.kind === "auto") {
		const first = orderedAutoModelCandidates(selection.modelId)[0];
		if (!first) throw new AutoModelUnavailableError(selection.modelId);
		return parseModelId(first).provider as string;
	}
	const bare = selection?.kind === "legacy" ? selection.model : "";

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

/** Read-only estimate for budgets. Do not invent a binding or change the selection. */
function resolveMetaModelForLookup(model: string): string | null {
	const selection = configuredModelSelection(model);
	if (!selection) return null;
	if (selection.kind !== "auto") return formatModelSelection(selection);
	const first = orderedAutoModelCandidates(selection.modelId)[0];
	if (first) return first;
	// Match the existing summary-only generation fallback, not an explicit override.
	const reference = parseModelSelection(model);
	return reference?.kind === "follow" && reference.target === "summary"
		? resolveMetaModelForLookup(FOLLOW_DEFAULT_MODEL)
		: null;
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
	"user" | "card" | "provider" | "catalog" | "builtin" | "fallback";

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
	// Callers may pass a full wire value or the already split provider and upstream ID.
	// Never reinterpret a channel segment inside a pin as a separate selection.
	const reconstructed =
		provider && !model.startsWith(`${provider}:`) ? `${provider}:${model}` : model;
	if (isMetaModelReference(reconstructed)) {
		const concrete = resolveMetaModelForLookup(reconstructed);
		if (!concrete) return { contextWindow: DEFAULT_CONTEXT_WINDOW, source: "fallback" };
		const parsed = parseModelId(concrete);
		return resolveModelContextWindow(parsed.model, parsed.provider ?? "", options);
	}

	if (provider === "tokendance" && getTokenDanceRuntimeConfig()) {
		const bareModel = parseModelId(reconstructed).model;
		const user = getEffectiveModelProfile(reconstructed, options);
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

	const profile = getEffectiveModelProfile(reconstructed, options);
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
 * the default model (see `summaryReference`), so this lookup must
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
	const concrete = resolveMetaModelForLookup(modelOverride?.trim() || FOLLOW_SUMMARY_MODEL);
	if (!concrete) {
		return { contextWindow: DEFAULT_CONTEXT_WINDOW, source: "fallback" };
	}

	const parsed = parseModelId(concrete);
	const prov = parsed.provider ?? "anthropic";
	const resolved = resolveModelContextWindow(parsed.model, prov);
	return { contextWindow: resolved.contextWindow, source: resolved.source };
}

export function getContextThresholds(model: string, provider: string): { compactStart: number } {
	return contextThresholdsForWindow(
		getModelContextWindow(model, provider) ?? DEFAULT_CONTEXT_WINDOW,
	);
}

export function contextThresholdsForWindow(contextWindow: number): { compactStart: number } {
	const tier = contextWindow > LARGE_CONTEXT_BOUNDARY ? "large" : "standard";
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

/** Whether a session is offered the Script tool (programs that call the other tools). */
export function resolveCodeMode(override?: "inherit" | "on" | "off" | null): boolean {
	if (override === "on") return true;
	if (override === "off") return false;
	return s().agent.codeMode ?? false;
}

export function getModelMaxCompletionTokens(model: string, provider: string): number | null {
	const full = provider && !model.startsWith(`${provider}:`) ? `${provider}:${model}` : model;
	return getEffectiveModelProfile(full).maxOutputTokens ?? null;
}
