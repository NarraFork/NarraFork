/**
 * Model card resolution: which catalog entry a model value is, and what its metadata is.
 *
 * Three sources merge, later winning:
 *
 *   catalog (model, then provider variant)  <  discovered (gateway / listing)  <  user override
 *
 * The user override itself has two scopes: model-wide (by saved local owner, or a
 * strong catalog identity before admission) and one provider entry
 * (by the full `provider:model` value). Resolution never throws on a request path:
 * conflicting values are reconciled and reported, not rejected.
 */
import {
	clampReasoningEffort,
	localReasoningEffort,
	REASONING_EFFORT_VALUES,
} from "../reasoning-effort";
import {
	allowsReasoningDefault,
	isRawPriceField,
	type ModelCard,
	modelCardView,
	recommendationMetadata,
} from "./card";
import { type ModelOverride, overrideToRaw } from "./override";
import type {
	FieldSource,
	MatchedVia,
	RawCatalog,
	RawMetadata,
	RawModel,
	RawVariant,
} from "./schema/catalog";

export interface CatalogQuery {
	/** Model id as the upstream names it, without the provider prefix. */
	upstreamModelId: string;
	/** Public channel type (codex, anthropic, openai, gemini, …) for provider variants. */
	providerKey?: string;
}

export interface CatalogIdentity {
	modelId?: string;
	variantId?: string;
	matchedVia: MatchedVia;
	/** A prefix/suffix match only borrows the field groups its entry allows. */
	weak: boolean;
	entry?: RawModel | RawVariant;
}

interface PresetLayer {
	id: string;
	metadata: RawMetadata;
	legacy?: boolean;
}

/** The recommendation captured once on admission. No credentials, matching rules, or
 * user preferences. Only the model layer is used for the generic editor baseline. */
export interface ModelBaseline {
	catalogVersion: string;
	model?: PresetLayer;
	variant?: PresetLayer;
	discovered?: RawMetadata;
	gatewayEffortLevels?: string[];
}

/** Library files and imported backups cross the same boundary as first admission. */
export function parseModelBaseline(value: unknown): ModelBaseline {
	const text = (field: unknown): field is string =>
		typeof field === "string" && !!field.trim() && field.length <= 1024;
	const input = value as Partial<ModelBaseline> | undefined;
	if (!text(input?.catalogVersion)) throw new Error("Invalid model baseline catalog version");
	const baseline: ModelBaseline = { catalogVersion: input.catalogVersion };
	for (const key of ["model", "variant"] as const) {
		const layer = input[key];
		if (layer === undefined) continue;
		if (!text(layer?.id) || (layer.legacy !== undefined && typeof layer.legacy !== "boolean"))
			throw new Error(`Invalid model baseline ${key}`);
		baseline[key] = {
			id: layer.id,
			metadata: recommendationMetadata(layer.metadata),
			...(layer.legacy && { legacy: true }),
		};
	}
	if (input.discovered !== undefined) {
		const discovered = recommendationMetadata(input.discovered);
		if (Object.keys(discovered).length) baseline.discovered = discovered;
	}
	const levels = input.gatewayEffortLevels;
	if (levels !== undefined) {
		if (!Array.isArray(levels) || levels.length > 64 || !levels.every(text))
			throw new Error("Invalid model baseline effort levels");
		baseline.gatewayEffortLevels = [...levels];
	}
	return baseline;
}

/** Group names from the catalog's `matches.fields` vocabulary mapped onto raw keys. */
const groupKeys: Readonly<Record<string, string>> = {
	"limits.maxOutputTokens": "max_output_tokens",
	"modalities.input": "supported_modalities",
	"modalities.output": "supported_output_modalities",
	"nativeSearch.supported": "supports_web_search",
	"reasoning.supported": "supports_reasoning",
	"reasoning.mode": "reasoning_mode",
	"reasoning.levels": "reasoning_effort_levels",
	"reasoning.canDisable": "can_disable_reasoning",
	"reasoning.defaultLevel": "default_reasoning_effort",
	"referencePricing.input": "input_cost_per_token",
	"referencePricing.output": "output_cost_per_token",
	"referencePricing.cacheRead": "cache_read_input_token_cost",
	"referencePricing.cacheWrite": "cache_creation_input_token_cost",
};
const contextKeys = [
	"max_input_tokens",
	"context_window",
	"working_context_tokens",
	"legacy_context_window",
];
const limitKeys = [...contextKeys, "max_output_tokens"];
const longContextKey = (path: string) =>
	/_above_\d+(?:k)?_tokens/.test(path) ||
	path.startsWith("long_context_") ||
	path === "reference_pricing_long_context" ||
	path.startsWith("reference_pricing_long_context.");

/** Whether a raw key belongs to a field group a weak match may borrow. */
export function fieldAllowed(path: string, group: string): boolean {
	if (path === group || path.startsWith(`${group}.`)) return true;
	if (group === "limits") return limitKeys.includes(path);
	if (group === "limits.contextWindow") return contextKeys.includes(path);
	if (group === "referencePricing") return isRawPriceField(path) || path === "currency";
	if (group.startsWith("referencePricing.longContext")) return longContextKey(path);
	if (group === "referencePricing.currency" || group === "referencePricing.unit")
		return path === "currency";
	if ((group === "modalities" || group === "modalities.input") && path === "supports_vision")
		return true;
	if (group === "reasoning.canDisable" && path === "supports_none_reasoning_effort") return true;
	if (group === "reasoning" && path === "supports_none_reasoning_effort") return true;
	return Object.entries(groupKeys).some(
		([leaf, key]) => key === path && (leaf === group || leaf.startsWith(`${group}.`)),
	);
}

/** Only declared volatile suffixes (dates, -latest, -preview) are stripped. */
function volatileBases(id: string): string[] {
	const bases: string[] = [];
	let result = id;
	for (;;) {
		const next = result.replace(
			/(?:-(?:\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|(?:20)?\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|latest|preview))$/,
			"",
		);
		if (next === result) return bases;
		bases.push(next);
		result = next;
	}
}

type Entry = RawModel | RawVariant;
const isVariant = (entry: Entry): entry is RawVariant => "providerKey" in entry;
interface Scope {
	exact: Map<string, Entry>;
	alias: Map<string, Entry>;
	/** Entries that opted into volatile-suffix stripping, by every exact/alias key. */
	suffix: Map<string, Entry>;
	/** Longest first. */
	prefixes: Array<[string, Entry]>;
}
function emptyScope(): Scope {
	return { exact: new Map(), alias: new Map(), suffix: new Map(), prefixes: [] };
}

/** First writer wins, so a tie the catalog validator missed resolves the same way every time. */
function put(map: Map<string, Entry>, key: string, entry: Entry) {
	if (!map.has(key)) map.set(key, entry);
}

function indexCatalog(catalog: RawCatalog) {
	const models = new Map(catalog.models.map((model) => [model.id, model]));
	const scopes = new Map<string, Scope>();
	const scopeOf = (key: string) => {
		let scope = scopes.get(key);
		if (!scope) {
			scope = emptyScope();
			scopes.set(key, scope);
		}
		return scope;
	};
	const sorted: Entry[] = [...catalog.models, ...catalog.variants].sort((a, b) =>
		a.id.localeCompare(b.id),
	);
	for (const entry of sorted) {
		const variant = isVariant(entry) ? entry : undefined;
		const scope = scopeOf(variant?.providerKey ?? "");
		const exact = [entry.id, ...(entry.matches?.ids ?? []), ...(variant?.upstreamModelIds ?? [])];
		const aliases = entry.matches?.aliases ?? [];
		for (const key of exact) put(scope.exact, key, entry);
		for (const key of aliases) put(scope.alias, key, entry);
		if (entry.matches?.volatileSuffixes)
			for (const key of [...exact, ...aliases]) put(scope.suffix, key, entry);
		for (const prefix of entry.matches?.prefixes ?? []) scope.prefixes.push([prefix, entry]);
	}
	for (const scope of scopes.values()) scope.prefixes.sort((a, b) => b[0].length - a[0].length);

	const match = (scope: Scope | undefined, id: string) => {
		if (!scope) return undefined;
		const exact = scope.exact.get(id);
		if (exact) return { entry: exact, via: "exact" as const };
		const alias = scope.alias.get(id);
		if (alias) return { entry: alias, via: "alias" as const };
		for (const base of volatileBases(id)) {
			const entry = scope.suffix.get(base);
			if (entry) return { entry, via: "suffix" as const };
		}
		const prefixed = scope.prefixes.find(([prefix]) => id.startsWith(prefix));
		return prefixed ? { entry: prefixed[1], via: "prefix" as const } : undefined;
	};

	const identifyId = (id: string, providerKey: string | undefined) =>
		(providerKey !== undefined ? match(scopes.get(providerKey), id) : undefined) ??
		match(scopes.get(""), id);

	const identify = (query: CatalogQuery): CatalogIdentity => {
		const id = query.upstreamModelId.trim();
		// Routers often publish `vendor/model`; the catalog names the model alone.
		const found =
			identifyId(id, query.providerKey) ??
			(id.includes("/")
				? identifyId(id.slice(id.lastIndexOf("/") + 1), query.providerKey)
				: undefined);
		if (!found) return { matchedVia: "none", weak: false };
		const { entry, via } = found;
		const variant = isVariant(entry) ? entry : undefined;
		const model = variant ? models.get(variant.modelId) : entry;
		return {
			...(model ? { modelId: model.id } : {}),
			...(variant ? { variantId: variant.id } : {}),
			matchedVia: via,
			weak: via === "prefix" || via === "suffix",
			entry,
		};
	};
	return { identify, models };
}

const indexes = new WeakMap<RawCatalog, ReturnType<typeof indexCatalog>>();
function catalogIndex(catalog: RawCatalog) {
	let index = indexes.get(catalog);
	if (!index) {
		index = indexCatalog(catalog);
		indexes.set(catalog, index);
	}
	return index;
}

/** Identity lookup for one immutable catalog; the index is built once per catalog. */
export function identifyModel(catalog: RawCatalog, query: CatalogQuery): CatalogIdentity {
	return catalogIndex(catalog).identify(query);
}

/** Resolve the catalog layers once, filtering weak matches before they can become
 * independent local models. A later move must never turn a weak match into full metadata. */
function presetLayers(catalog: RawCatalog, identity: CatalogIdentity): ModelBaseline {
	const filters = identity.entry?.matches?.fields;
	const borrowable = (path: string) =>
		filters
			? filters.some((filter) => fieldAllowed(path, filter))
			: identity.matchedVia !== "prefix" || !isRawPriceField(path);
	function filterFields(raw: RawMetadata, prefix = ""): RawMetadata {
		const result: RawMetadata = {};
		for (const [key, item] of Object.entries(raw)) {
			const path = prefix ? `${prefix}.${key}` : key;
			if (item && typeof item === "object" && !Array.isArray(item) && Object.keys(item).length) {
				const child = filterFields(item, path);
				if (Object.keys(child).length) result[key] = child;
			} else if (borrowable(path)) result[key] = item;
		}
		return result;
	}
	const layer = (entry: Entry): PresetLayer => ({
		id: entry.id,
		metadata: identity.weak ? filterFields(entry.metadata) : entry.metadata,
		...((entry.status === "unverified" || entry.status === "legacy-unverified") && {
			legacy: true,
		}),
	});
	const model = identity.modelId && catalogIndex(catalog).models.get(identity.modelId);
	return {
		catalogVersion: catalog.catalogVersion,
		...(model && { model: layer(model) }),
		...(identity.variantId && identity.entry && { variant: layer(identity.entry) }),
	};
}

export function captureCatalogBaseline(
	catalog: RawCatalog,
	query: CatalogQuery,
	discovered?: RawMetadata,
	gatewayEffortLevels?: string[],
): ModelBaseline {
	return parseModelBaseline({
		...presetLayers(catalog, identifyModel(catalog, query)),
		discovered,
		gatewayEffortLevels,
	});
}

/** The one cross-field rule a card must keep: the output fits in a declared total. */
function outputExceedsTotal(metadata: RawMetadata): boolean {
	return (
		typeof metadata.context_window === "number" &&
		typeof metadata.max_output_tokens === "number" &&
		metadata.max_output_tokens > metadata.context_window
	);
}

export interface ResolveInput {
	catalog: RawCatalog;
	query: CatalogQuery;
	/** Metadata a gateway or provider listing reported; caller-validated. */
	discovered?: RawMetadata;
	/** Model-wide user override, by current model id. */
	modelOverrides?: ReadonlyMap<string, ModelOverride>;
	/** This provider entry's own override, by full model value. */
	connectionOverride?: ModelOverride;
	/** The full `provider:model` value the query came from, recorded in provenance. */
	connection?: string;
	/** Revision of the user overrides, recorded on the card. */
	overridesRevision?: number;
}

type CardLayers = Omit<ResolveInput, "catalog" | "query">;

export function resolveModelCard(input: ResolveInput): ModelCard {
	const identity = identifyModel(input.catalog, input.query);
	return resolveLayers(input, identity, presetLayers(input.catalog, identity));
}

/** A saved binding's owner is explicit, including for catalog-unknown or moved sources.
 * Its captured recommendation, not today's catalog or its new siblings, describes the route. */
export function resolveSavedModelCard(
	input: CardLayers & {
		identity: { modelId: string; matchedVia: "exact" | "alias"; baseline: ModelBaseline };
	},
): ModelCard {
	const { identity } = input;
	return resolveLayers(input, identity, identity.baseline);
}

function resolveLayers(
	input: CardLayers,
	identity: Pick<CatalogIdentity, "modelId" | "matchedVia"> & { weak?: boolean },
	baseline: ModelBaseline,
): ModelCard {
	const metadata: RawMetadata = {};
	const provenance: Record<string, FieldSource> = {};
	const clearSources = (path: string) => {
		for (const key of Object.keys(provenance))
			if (key === path || key.startsWith(`${path}.`)) delete provenance[key];
	};
	const merge = (value: RawMetadata | undefined, source: FieldSource) => {
		if (!value) return;
		const walk = (target: RawMetadata, data: RawMetadata, prefix: string) => {
			for (const [key, item] of Object.entries(data)) {
				const path = prefix ? `${prefix}.${key}` : key;
				if (item && typeof item === "object" && !Array.isArray(item) && Object.keys(item).length) {
					const before = target[key];
					const child =
						before && typeof before === "object" && !Array.isArray(before) ? before : {};
					walk(child, item, path);
					if (Object.keys(child).length) {
						delete provenance[path];
						target[key] = child;
					}
					continue;
				}
				clearSources(path);
				target[key] = structuredClone(item);
				provenance[path] = { ...source };
			}
		};
		walk(metadata, value, "");
	};
	const { model, variant, catalogVersion } = baseline;
	const presetSource = (entry: PresetLayer, layer: FieldSource["layer"]): FieldSource => ({
		layer,
		id: entry.id,
		catalogVersion,
		...(entry.legacy && { legacy: true }),
	});
	if (model) merge(model.metadata, presetSource(model, "preset-model"));
	if (variant) merge(variant.metadata, presetSource(variant, "preset-variant"));
	// A live report replaces, rather than patches, the captured one. In particular an
	// old gateway limit must not suppress a newly reported, higher output cap.
	const discovered =
		input.discovered && Object.keys(input.discovered).length
			? input.discovered
			: baseline.discovered;
	// A gateway that contradicts the catalog (an output cap above its total) is ignored as
	// a whole: half of a contradictory report is not more trustworthy than the other half.
	if (discovered && !outputExceedsTotal({ ...metadata, ...discovered }))
		merge(discovered, { layer: "discovered" });
	// A model-wide decision is about that model; a weak match is only a look-alike.
	const wide = identity.modelId && !identity.weak && input.modelOverrides?.get(identity.modelId);
	if (wide)
		merge(overrideToRaw(wide), { layer: "local-model", id: identity.modelId, explicit: true });
	if (input.connectionOverride)
		merge(overrideToRaw(input.connectionOverride), {
			layer: "local-connection",
			...(input.connection ? { id: input.connection } : {}),
			explicit: true,
		});
	// The user's output cap above a declared total is clamped to it rather than rejected.
	if (outputExceedsTotal(metadata)) metadata.max_output_tokens = metadata.context_window as number;
	// A narrower source may exclude a model-wide preference. Clamp that local intent
	// on this card only; don't turn off reasoning or fall through to the global tier.
	if (!allowsReasoningDefault(metadata)) {
		const level = metadata.default_reasoning_effort;
		const desired = localReasoningEffort(
			typeof level === "string" ? level : undefined,
			provenance.default_reasoning_effort?.layer,
		);
		const levels = metadata.reasoning_effort_levels;
		const allowed = Array.isArray(levels)
			? REASONING_EFFORT_VALUES.filter((tier) => tier !== "none" && levels.includes(tier))
			: [];
		if (desired && allowed.length)
			metadata.default_reasoning_effort = clampReasoningEffort(desired, allowed);
		else {
			delete metadata.default_reasoning_effort;
			delete provenance.default_reasoning_effort;
		}
	}
	const card = {
		schemaVersion: 2,
		catalogVersion,
		localRevision: input.overridesRevision ?? 0,
		...(identity.modelId ? { modelId: identity.modelId } : {}),
		...(variant && { variantId: variant.id }),
		matchedVia: identity.matchedVia,
		metadata,
		provenance,
	} as ModelCard;
	// The display view is derived on first read: runtime reads never look at it.
	let view: ModelCard["view"] | undefined;
	Object.defineProperty(card, "view", {
		enumerable: true,
		configurable: true,
		get: () => {
			view ??= modelCardView(card.metadata);
			return view;
		},
	});
	return card;
}
