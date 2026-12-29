/**
 * Model metadata at runtime: the public catalog, gateway-discovered metadata and the
 * user's overrides, resolved into one card per model value.
 *
 * State lives under `~/.narrafork/model-catalog/`:
 *   - `library.json`  local model ownership and per-source recommendation snapshots;
 *   - `catalog.json`  the downloaded catalog in use (absent = the bundled one);
 *   - `pending.json`  a downloaded catalog waiting to be applied (auto update off);
 *   - `overrides.json` the user's corrections, model-wide and per provider entry.
 * settings.json keeps only `agent.modelCatalog.autoUpdate`. Nothing here takes the
 * settings file lock, and an edit validates only the override it changes.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { isMainThread } from "node:worker_threads";
import { ANTIGRAVITY_PROVIDER, ANTIGRAVITY_THOUGHT_LEVELS } from "@shared/antigravity";
import { type ModelCard, type RawMetadata, validateRawMetadata } from "@shared/model-catalog/card";
import {
	isEmptyOverride,
	mergeOverride,
	type ModelOverride,
	normalizeOverride,
	OverrideValidationError,
	rawToOverride,
} from "@shared/model-catalog/override";
import { type ModelProfile, modelProfile } from "@shared/model-catalog/profile";
import {
	captureCatalogBaseline,
	type CatalogIdentity,
	type CatalogQuery,
	identifyModel,
	type ModelBaseline,
	resolveModelCard,
	resolveSavedModelCard,
} from "@shared/model-catalog/resolve";
import type { CatalogStatus } from "@shared/model-catalog/schema/api";
import type { RawCatalog } from "@shared/model-catalog/schema/catalog";
import { parseModelId } from "@shared/model-id";
import { parseModelSelection } from "@shared/model-selection";
import { bareModelForEffort, resolveRouteReasoning } from "@shared/reasoning-effort-support";
import { TOKENDANCE_PREFIX } from "@shared/tokendance";
import { extraCodexGroups } from "../codex-groups";
import { getCachedCommandCodeModels } from "../commandcode-models";
import { COMMAND_CODE_PREFIX } from "../commandcode-protocol";
import { logger } from "../logger";
import { registerMemoryHolder } from "../memory/holders";
import { getNarraforkHome } from "../narrafork-home";
import { proxiedFetch } from "../net/proxied-fetch";
import { resolveNugModelMeta } from "../nug-model-cache";
import type { NarraForkSettings } from "../settings/types";
import { sanitizeCatalogErrorText } from "./error-text";
import {
	legacyCardMetadata,
	legacyLocalToRaw,
	legacyMetadataToRaw,
	type LegacyModelCard,
	WINDOW_BINDING_PREFIX,
} from "./legacy-v1";
import {
	exportLibrary,
	importLibrary,
	type Inventory,
	libraryInventory,
	libraryModel,
	libraryRevision,
	librarySnapshot,
	previousLibrary,
	publishLibrary,
	rewriteLibrary,
} from "./model-library";
import {
	bundledCatalogError,
	CATALOG_ARCHIVE_BASE,
	CATALOG_REVISION_URL,
	catalogFromArchive,
	decodeBundledCatalog,
	decodeCatalog,
	MAX_CATALOG_BYTES,
	MAX_CATALOG_REVISION_BYTES,
	parseCatalogRevision,
} from "./source";

/** Stored in settings.json. */
export interface ModelCatalogSettings {
	/** Apply a newer public catalog as soon as a check finds one. Default true. */
	autoUpdate: boolean;
}

export type { CatalogQuery } from "@shared/model-catalog/resolve";

/** Built-in providers whose prefix is also the catalog's channel key. */
const PUBLIC_PROVIDER_KEYS = [
	"codex",
	"anthropic",
	"openai",
	"gemini",
	TOKENDANCE_PREFIX,
	COMMAND_CODE_PREFIX,
	ANTIGRAVITY_PROVIDER,
];

export type { CatalogStatus } from "@shared/model-catalog/schema/api";

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

const directory = resolve(getNarraforkHome(), "model-catalog");
const catalogPath = resolve(directory, "catalog.json");
const pendingPath = resolve(directory, "pending.json");
const statusPath = resolve(directory, "status.json");
const overridesPath = resolve(directory, "overrides.json");

function writeJSON(path: string, value: unknown): void {
	const json = JSON.stringify(value);
	if (Buffer.byteLength(json) > MAX_CATALOG_BYTES)
		throw new Error("Model catalog file exceeds size limit");
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, json, { mode: 0o600 });
	renameSync(tmp, path);
}
function readJSON(path: string): unknown {
	if (!existsSync(path)) return undefined;
	if (statSync(path).size > MAX_CATALOG_BYTES)
		throw new Error("Model catalog file exceeds size limit");
	return JSON.parse(readFileSync(path, "utf8"));
}

// ---------------------------------------------------------------------------
// Catalog state
// ---------------------------------------------------------------------------

const bundled = decodeBundledCatalog();
let active = bundled;
let pending: RawCatalog | undefined;
registerMemoryHolder({
	name: "Model catalog",
	read: () => [
		["bundled", bundled],
		["active", active],
		["pending", pending],
	],
});
let lastCheckedAt: string | undefined;
let lastError: string | undefined;
let etag: string | undefined;

function loadCatalog(path: string): RawCatalog | undefined {
	try {
		const value = readJSON(path);
		return value === undefined ? undefined : decodeCatalog(value);
	} catch (error) {
		const label = path === pendingPath ? "Pending" : "Stored";
		lastError = `${label} catalog rejected: ${sanitizeCatalogErrorText(error)}`;
		return undefined;
	}
}
active = loadCatalog(catalogPath) ?? bundled;
pending = loadCatalog(pendingPath);
try {
	const status = readJSON(statusPath) as
		{ lastCheckedAt?: string; lastError?: string; etag?: string } | undefined;
	lastCheckedAt = status?.lastCheckedAt;
	lastError ??= status?.lastError;
	// An ETag alone cannot restore a missing download when the built-in seed also failed.
	etag = active === bundled && bundledCatalogError && !pending ? undefined : status?.etag;
} catch {
	/* A broken status file only costs one unconditional check. */
}
if (pending && pending.catalogVersion === active.catalogVersion) pending = undefined;

function saveStatus(): void {
	try {
		writeJSON(statusPath, { lastCheckedAt, lastError, etag });
	} catch (error) {
		logger.warn("Model catalog status not saved", { error: sanitizeCatalogErrorText(error) });
	}
}

// ---------------------------------------------------------------------------
// Overrides
// ---------------------------------------------------------------------------

export type OverrideScope = "model" | "connection";

/** Immutable: every edit swaps in a new object, so request snapshots can hold a reference. */
interface OverrideState {
	revision: number;
	models: ReadonlyMap<string, ModelOverride>;
	connections: ReadonlyMap<string, ModelOverride>;
}

function parseOverrideMap(value: unknown, label: string): Map<string, ModelOverride> {
	const map = new Map<string, ModelOverride>();
	if (!value || typeof value !== "object") return map;
	for (const [key, raw] of Object.entries(value)) {
		try {
			// Older editors accepted "none" even with an explicit off restriction. Repair
			// only that preference on read; new writes still pass through strict validation.
			const override = normalizeOverride(
				raw?.defaultReasoningLevel === "none" && raw.canDisableReasoning === false
					? { ...raw, defaultReasoningLevel: undefined }
					: raw,
			);
			if (key.trim() && !isEmptyOverride(override)) map.set(key.trim(), override);
		} catch (error) {
			logger.warn("Dropped an unreadable model override", {
				scope: label,
				key,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return map;
}

function loadOverrides(): OverrideState {
	try {
		const stored = readJSON(overridesPath) as
			{ revision?: number; models?: unknown; connections?: unknown } | undefined;
		return {
			revision: Number.isSafeInteger(stored?.revision) ? (stored!.revision as number) : 0,
			models: parseOverrideMap(stored?.models, "model"),
			connections: parseOverrideMap(stored?.connections, "connection"),
		};
	} catch (error) {
		logger.error("Model overrides file is unreadable; starting without overrides", {
			error: sanitizeCatalogErrorText(error),
		});
		return { revision: 0, models: new Map(), connections: new Map() };
	}
}
let overrides = loadOverrides();

function commitOverrides(next: Omit<OverrideState, "revision">): void {
	const state = { ...next, revision: overrides.revision + 1 };
	writeJSON(overridesPath, {
		revision: state.revision,
		models: Object.fromEntries(state.models),
		connections: Object.fromEntries(state.connections),
	});
	overrides = state;
}

/**
 * Tests only: replace the overrides in memory, without touching the overrides file.
 * Values are normalized like saved ones. Returns a function that restores the previous set.
 */
export function replaceModelOverridesForTests(input: {
	models?: Record<string, unknown>;
	connections?: Record<string, unknown>;
}): () => void {
	const previous = overrides;
	overrides = {
		revision: previous.revision + 1,
		models: parseOverrideMap(input.models, "model"),
		connections: parseOverrideMap(input.connections, "connection"),
	};
	return () => {
		overrides = previous;
	};
}

export function getModelOverridesRevision(): number {
	return (requestSnapshots.getStore()?.overrides ?? overrides).revision;
}
export function getModelOverride(scope: OverrideScope, key: string): ModelOverride | undefined {
	const state = requestSnapshots.getStore()?.overrides ?? overrides;
	return (scope === "model" ? state.models : state.connections).get(key.trim());
}

/** Remember both model files, so a multi-file edit that fails part-way can be put back. */
export function modelDataCheckpoint(): () => void {
	const saved = overrides;
	const library = libraryInventory();
	return () => {
		if (overrides !== saved) commitOverrides(saved);
		if (libraryInventory() !== library) publishLibrary(library);
	};
}

/** `from`'s model-wide parameters keep applying under a source or a new model's id. */
export interface CarriedOverride {
	from: string;
	scope: OverrideScope;
	key: string;
}
interface AppliedOverride extends Pick<CarriedOverride, "scope" | "key"> {
	before?: ModelOverride;
	after: ModelOverride;
}
/** Valid for one library revision, like the single library edit that can be undone. */
let carriedByLastEdit: { revision: string; applied: AppliedOverride[] } | undefined;

const editableOverrides = () => ({
	model: new Map(overrides.models),
	connection: new Map(overrides.connections),
});

/** Publish a change of model ownership together with the parameters it would otherwise drop. */
export function publishModelLibrary(
	next: Inventory,
	carried: readonly CarriedOverride[],
	remember = false,
): void {
	const maps = editableOverrides();
	const applied: AppliedOverride[] = [];
	for (const { from, scope, key } of carried) {
		const wide = overrides.models.get(from);
		if (!wide) continue;
		const before = maps[scope].get(key);
		const after = mergeOverride(wide, before);
		maps[scope].set(key, after);
		applied.push({ scope, key, before, after });
	}
	const restore = modelDataCheckpoint();
	try {
		if (applied.length) commitOverrides({ models: maps.model, connections: maps.connection });
		publishLibrary(next, remember);
	} catch (error) {
		restore();
		throw error;
	}
	carriedByLastEdit = remember ? { revision: libraryRevision(), applied } : undefined;
}

/** Undo the last ownership edit and the parameters it carried, unless those were edited since. */
export function undoModelLibrary(): void {
	const previous = previousLibrary();
	if (!previous) return;
	const maps = editableOverrides();
	let changed = false;
	if (carriedByLastEdit?.revision === libraryRevision())
		for (const { scope, key, before, after } of carriedByLastEdit.applied) {
			if (maps[scope].get(key) !== after) continue;
			if (before) maps[scope].set(key, before);
			else maps[scope].delete(key);
			changed = true;
		}
	const restore = modelDataCheckpoint();
	try {
		if (changed) commitOverrides({ models: maps.model, connections: maps.connection });
		publishLibrary(previous);
	} catch (error) {
		restore();
		throw error;
	}
}

// ---------------------------------------------------------------------------
// Settings binding
// ---------------------------------------------------------------------------

let settingsRef: NarraForkSettings | undefined;
let persistSettings: (() => void) | undefined;

/**
 * The update preference. It is owned here, not read back from whatever settings object
 * is saved next: on load and hot reload the document on disk sets it, and only
 * `setModelCatalogAutoUpdate` changes it at runtime.
 */
let preference: boolean | undefined;

export function bindModelCatalogSettings(settings: NarraForkSettings, save: () => void): void {
	settingsRef = settings;
	persistSettings = save;
	const stored = settings.agent.modelCatalog?.autoUpdate;
	if (typeof stored === "boolean") preference = stored;
}

function autoUpdate(): boolean {
	return preference ?? true;
}

/** Merge imported overrides; per key, the incoming value replaces the stored one. */
function mergeOverrides(
	models: Map<string, ModelOverride>,
	connections: Map<string, ModelOverride>,
) {
	if (!models.size && !connections.size) return;
	commitOverrides({
		models: new Map([...overrides.models, ...models]),
		connections: new Map([...overrides.connections, ...connections]),
	});
}

/** An older settings.json kept its overrides as a raw local layer; import what still applies. */
function importLegacyLocal(stored: Record<string, unknown>): void {
	let local = stored.local as Record<string, unknown> | undefined;
	if (!local || typeof local !== "object") return;
	if (stored.schemaVersion === 1) local = legacyLocalToRaw(local as never) as never;
	const models = new Map<string, ModelOverride>();
	const connections = new Map<string, ModelOverride>();
	const add = (map: Map<string, ModelOverride>, key: string, raw: unknown) => {
		if (!key.trim() || !raw || typeof raw !== "object") return;
		const override = { ...map.get(key), ...rawToOverride(raw as RawMetadata) };
		if (!isEmptyOverride(override)) map.set(key.trim(), override);
	};
	for (const entry of (local.overrides as Array<Record<string, unknown>> | undefined) ?? [])
		if (entry.target === "model") add(models, String(entry.targetId), entry.metadata);
	for (const [key, raw] of Object.entries((local.connections as object | undefined) ?? {}))
		add(connections, key, raw);
	// A binding named a provider entry by its connection id; it becomes that entry's override.
	const providers = [
		...(settingsRef?.openaiProviders ?? []),
		...(settingsRef?.anthropicProviders ?? []),
		...(settingsRef?.geminiProviders ?? []),
		...(settingsRef?.nugProviders ?? []),
	];
	for (const binding of (local.bindings as Array<Record<string, unknown>> | undefined) ?? []) {
		// Provider-page windows were once stored as bindings named after the model value.
		const id = String(binding.id ?? "");
		if (id.startsWith(WINDOW_BINDING_PREFIX)) {
			add(connections, id.slice(WINDOW_BINDING_PREFIX.length), binding.overrides);
			continue;
		}
		// Built-in providers were named by their prefix rather than a connection id.
		const providerId = String(binding.providerId ?? "");
		const prefix =
			providers.find((p) => p.id === providerId)?.prefix ??
			(PUBLIC_PROVIDER_KEYS.includes(providerId) ? providerId : undefined);
		// A gateway binding named its channel apart from the bare upstream model.
		const channel = typeof binding.channelId === "string" ? `${binding.channelId}:` : "";
		if (prefix && typeof binding.upstreamModelId === "string")
			add(connections, `${prefix}:${channel}${binding.upstreamModelId}`, binding.overrides);
	}
	const dropped = ["models", "variants"].filter(
		(key) => Array.isArray(local![key]) && (local![key] as unknown[]).length,
	);
	if (dropped.length)
		logger.warn("User-defined catalog models are no longer supported and were not imported", {
			kinds: dropped,
		});
	mergeOverrides(models, connections);
}

/**
 * Import overrides from a stored or backed-up `modelCatalog` value: the current portable
 * form (`overrides`) or an older raw local layer (`local`). Per key, incoming wins.
 * `providers` resolves old bindings, which named a provider entry by its id.
 */
export function importModelCatalogSettings(
	stored: unknown,
	providers: NarraForkSettings | undefined = settingsRef,
): void {
	if (!stored || typeof stored !== "object") return;
	const value = stored as Record<string, unknown>;
	const ref = settingsRef;
	settingsRef = providers ?? ref;
	// Parameters do not depend on the library: an unusable one must not drop them.
	try {
		importLibrary(value.library);
	} catch (error) {
		logger.error(
			"Model library could not be imported; model parameters are imported on their own",
			{
				error: sanitizeCatalogErrorText(error),
			},
		);
	}
	try {
		if (value.local) importLegacyLocal(value);
		if (value.overrides && typeof value.overrides === "object") {
			const incoming = value.overrides as { models?: unknown; connections?: unknown };
			mergeOverrides(
				parseOverrideMap(incoming.models, "model"),
				parseOverrideMap(incoming.connections, "connection"),
			);
		}
	} catch (error) {
		logger.error("Model overrides could not be imported", {
			error: sanitizeCatalogErrorText(error),
		});
	} finally {
		settingsRef = ref;
	}
}

/** A settings file from before the catalog: model cards, price overrides, window map. */
function importPreCatalogSettings(settings: NarraForkSettings): void {
	const models = new Map<string, ModelOverride>();
	const connections = new Map<string, ModelOverride>();
	// A look-alike (prefix/suffix) is a different model; only exact identities migrate.
	const catalogId = (key: string) => {
		const identity = identifyModel(active, { upstreamModelId: key });
		return identity.weak ? undefined : identity.modelId;
	};
	const merge = (map: Map<string, ModelOverride>, key: string, override: ModelOverride) => {
		if (!isEmptyOverride(override)) map.set(key, { ...map.get(key), ...override });
	};
	for (const card of (settings.agent.modelCards ?? []) as LegacyModelCard[]) {
		const id = !card.deleted && catalogId(card.modelKey);
		if (id) merge(models, id, rawToOverride(legacyCardMetadata(card)));
	}
	for (const [key, pricing] of Object.entries(settings.pricing?.overrides ?? {})) {
		const id = catalogId(key);
		const prices = Object.fromEntries(
			Object.entries(pricing ?? {})
				.filter(
					([field, value]) =>
						["input", "output", "cacheRead", "cacheWrite"].includes(field) &&
						typeof value === "number" &&
						Number.isFinite(value) &&
						value >= 0,
				)
				.map(([field, value]) => [field, String(value)]),
		);
		if (id && Object.keys(prices).length) merge(models, id, normalizeOverride({ prices }));
	}
	mergeOverrides(models, connections);
}

/**
 * The per-model window map older builds kept at `agent.modelContextWindows`, beside or
 * before the catalog. Where it disagrees with an imported override it is what the
 * provider page showed, so it wins. Hand-edited numeric strings are accepted.
 */
function importWindowMap(settings: NarraForkSettings): void {
	const windows = (settings.agent as { modelContextWindows?: Record<string, unknown> })
		.modelContextWindows;
	const connections = new Map<string, ModelOverride>();
	for (const [model, raw] of Object.entries(windows ?? {})) {
		const value = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw) : raw;
		try {
			const window = normalizeOverride({ contextWindow: value }).contextWindow;
			const key = model.trim();
			if (window && key.includes(":"))
				connections.set(key, { ...getModelOverride("connection", key), contextWindow: window });
		} catch {
			/* An unusable entry never stops startup. */
		}
	}
	mergeOverrides(new Map(), connections);
	delete (settings.agent as { modelContextWindows?: unknown }).modelContextWindows;
}

/**
 * On load: move overrides an older settings.json kept inline into `overrides.json` and
 * leave only the update preference. Returns true when the document must be rewritten.
 */
export function migrateModelCatalogSettings(settings: NarraForkSettings): boolean {
	const stored = settings.agent.modelCatalog as unknown as Record<string, unknown> | undefined;
	const hasWindowMap = "modelContextWindows" in settings.agent;
	const current =
		stored && Object.keys(stored).length === 1 && typeof stored.autoUpdate === "boolean";
	if (stored && !current) importModelCatalogSettings(stored, settings);
	else if (!stored) importPreCatalogSettings(settings);
	if (hasWindowMap) importWindowMap(settings);
	// A pinned catalog was a request not to move; anything else takes the new default.
	const legacyAuto = typeof stored?.autoApply === "boolean" ? !stored.pinnedVersion : undefined;
	preference = typeof stored?.autoUpdate === "boolean" ? stored.autoUpdate : (legacyAuto ?? true);
	settings.agent.modelCatalog = { autoUpdate: preference };
	return !current || hasWindowMap;
}

/**
 * On save: this module owns `agent.modelCatalog`. A settings draft written by any other
 * page carries whatever it read earlier, so it never changes the catalog preference.
 */
export function keepModelCatalogSettings(next: NarraForkSettings): void {
	if (!settingsRef) return;
	next.agent.modelCatalog = { autoUpdate: autoUpdate() };
	delete (next.agent as { modelContextWindows?: unknown }).modelContextWindows;
}

/** The portable form for backups: the update preference and every override. */
export function exportModelCatalogSettings(): Record<string, unknown> {
	return {
		autoUpdate: autoUpdate(),
		library: exportLibrary(),
		overrides: {
			models: Object.fromEntries(overrides.models),
			connections: Object.fromEntries(overrides.connections),
		},
	};
}

/**
 * Rename or drop provider entries' own overrides, e.g. when a provider prefix changes or
 * its models disappear. `rename` returns the new model value, or null to drop the entry.
 * Throws, before writing anything, when two entries would land on one key. `dryRun`
 * only performs that check.
 */
export function rewriteConnectionOverrides(
	rename: (model: string) => string | null,
	options: { dryRun?: boolean } = {},
): boolean {
	const next = new Map<string, ModelOverride>();
	// Check the union: even a lone old override must not attach to another saved source.
	const origins = new Map<string, string>();
	const checkedTarget = (model: string) => {
		const target = rename(model);
		if (target === null) return null;
		const origin = origins.get(target);
		if (origin !== undefined && origin !== model)
			throw new Error(
				`Provider model overrides for "${origin}" and "${model}" would both become "${target}"`,
			);
		origins.set(target, model);
		return target;
	};
	let changed = false;
	for (const [model, override] of overrides.connections) {
		const target = checkedTarget(model);
		if (target !== model) changed = true;
		if (target !== null) next.set(target, override);
	}
	const libraryChanged = rewriteLibrary(checkedTarget, { dryRun: true });
	if (!options.dryRun) {
		const restore = modelDataCheckpoint();
		try {
			if (libraryChanged) rewriteLibrary(rename, options);
			if (changed) commitOverrides({ models: overrides.models, connections: next });
		} catch (error) {
			restore();
			throw error;
		}
	}
	return changed || libraryChanged;
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

function providerConfigs() {
	return [
		...(settingsRef?.customApiProviders ?? []),
		...(settingsRef?.openaiProviders ?? []),
		...(settingsRef?.anthropicProviders ?? []),
		...(settingsRef?.geminiProviders ?? []),
		...(settingsRef?.nugProviders ?? []),
		...(settingsRef?.tokendance?.apiKey?.trim()
			? [{ id: TOKENDANCE_PREFIX, prefix: TOKENDANCE_PREFIX }]
			: []),
		...(settingsRef?.commandCode?.apiKey?.trim()
			? [{ id: COMMAND_CODE_PREFIX, prefix: COMMAND_CODE_PREFIX }]
			: []),
	];
}

/** Context windows a provider's model listing reports, by full model value. */
type ListingWindows = (model: string) => number | undefined;
const listingWindows: ListingWindows[] = [];
/**
 * For providers whose listing reports an input limit but which have no gateway metadata
 * channel (e.g. Gemini). The value enters resolution as discovered metadata.
 */
export function registerListingWindows(lookup: ListingWindows): void {
	listingWindows.push(lookup);
}

/** The catalog query and any discovered metadata for a full model value. */
export function queryForModel(model: string): {
	query: CatalogQuery;
	discovered?: RawMetadata;
	gatewayEffortLevels?: string[];
} {
	const value = model.trim();
	const config = providerConfigs().find((c) => c.prefix && value.startsWith(`${c.prefix}:`));
	// An extra Codex account group serves the same catalog channel under its own prefix.
	const codexGroup = settingsRef
		? extraCodexGroups(settingsRef).find((group) => value.startsWith(`${group.prefix}:`))
		: undefined;
	// Unlike the public API prefixes, these services need a configured connection.
	// CLI-only Command Code can also identify a model its owner already published;
	// never probe auth.json or refresh a directory from metadata/routing reads.
	const prefix =
		config?.prefix ??
		codexGroup?.prefix ??
		PUBLIC_PROVIDER_KEYS.find(
			(p) =>
				value.startsWith(`${p}:`) &&
				p !== TOKENDANCE_PREFIX &&
				(p !== COMMAND_CODE_PREFIX ||
					getCachedCommandCodeModels(
						settingsRef?.commandCode?.apiKey,
						settingsRef?.commandCode?.baseUrl,
					).some((model) => model.id === value.slice(p.length + 1))),
		);
	const query: CatalogQuery = {
		upstreamModelId: prefix ? value.slice(prefix.length + 1) : value,
		...(codexGroup && prefix === codexGroup.prefix
			? { providerKey: "codex" }
			: prefix && PUBLIC_PROVIDER_KEYS.includes(prefix)
				? { providerKey: prefix }
				: {}),
	};
	if (prefix === ANTIGRAVITY_PROVIDER) {
		if (!identifyModel(active, query).modelId) {
			for (const effort of AGY_EFFORT_FALLBACK_ORDER) {
				const candidate: CatalogQuery = {
					...query,
					upstreamModelId: `${query.upstreamModelId}-${effort}`,
				};
				if (identifyModel(active, candidate).modelId) {
					query.upstreamModelId = candidate.upstreamModelId;
					break;
				}
			}
		}
		return {
			query,
			gatewayEffortLevels: [...ANTIGRAVITY_THOUGHT_LEVELS],
		};
	}
	const nug = settingsRef?.nugProviders?.find((c) => c.id === config?.id);
	if (nug && prefix) {
		try {
			const info = resolveNugModelMeta(nug.id, prefix, value);
			query.providerKey = info.channelType;
			query.upstreamModelId = info.bareModel;
			const discovered: RawMetadata = info.modelCard
				? structuredClone(info.modelCard.metadata)
				: info.metadata?.metadata
					? legacyMetadataToRaw(info.metadata.metadata)
					: {
							...(info.contextWindow ? { legacy_context_window: info.contextWindow } : {}),
							...(info.effortLevels
								? { reasoning_effort_levels: info.effortLevels, reasoning_mode: "levels" }
								: {}),
						};
			// Keep the raw card's declaration for metadata readers; runtime applies the
			// explicit route list separately, ahead of this inherited card.
			if (
				info.effortLevels !== undefined &&
				!Object.hasOwn(discovered, "reasoning_effort_levels")
			) {
				discovered.reasoning_effort_levels = info.effortLevels;
				if (discovered.reasoning_mode == null) discovered.reasoning_mode = "levels";
			}
			if (info.serviceTiers !== undefined) discovered.service_tiers = info.serviceTiers;
			return { query, discovered, gatewayEffortLevels: info.effortLevels };
		} catch {
			/* Old gateway without cache: keep the opaque upstream identity. */
		}
	}
	for (const lookup of listingWindows) {
		const window = lookup(value);
		if (window !== undefined) return { query, discovered: { max_input_tokens: window } };
	}
	return { query };
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

interface Snapshot {
	catalog: RawCatalog;
	library: ReturnType<typeof librarySnapshot>;
	overrides: OverrideState;
	cards: Map<string, { card: ModelCard; lookup: ReturnType<typeof queryForModel> }>;
}
const requestSnapshots = new AsyncLocalStorage<Snapshot>();
const current = (): Snapshot => ({
	catalog: active,
	library: librarySnapshot(),
	overrides,
	cards: new Map(),
});
const currentLibrary = () => requestSnapshots.getStore()?.library ?? librarySnapshot();

export function getModelEditorRevision(): string {
	return `${currentLibrary().revision}:${getModelOverridesRevision()}`;
}

const rejectedDiscoveries = new Set<string>();
function checkedDiscovery(query: CatalogQuery, discovered?: RawMetadata): RawMetadata | undefined {
	if (discovered === undefined) return undefined;
	try {
		return validateRawMetadata(discovered);
	} catch (error) {
		const key = `${query.providerKey ?? ""}:${query.upstreamModelId}`;
		if (!rejectedDiscoveries.has(key)) {
			rejectedDiscoveries.add(key);
			logger.warn("Ignoring invalid gateway model metadata", {
				upstreamModelId: query.upstreamModelId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return undefined;
	}
}

/** Capture only initial recommendations, never effective cards containing local edits. */
export function captureModelBaseline(model: string): ModelBaseline {
	const { query, discovered, gatewayEffortLevels } = queryForModel(model);
	return captureCatalogBaseline(
		active,
		query,
		checkedDiscovery(query, discovered),
		gatewayEffortLevels,
	);
}

/**
 * Resolved cards by library (or catalog before admission) and overrides object. New
 * immutable generations invalidate the corresponding cached resolutions. Every narrator
 * detail read and every model summary resolves its card again, and resolution merges
 * every metadata layer: without this the same card was rebuilt on each request.
 */
const resolvedCards = new WeakMap<object, WeakMap<object, Map<string, ModelCard>>>();
const RESOLVED_CARD_LIMIT = 2048;

/**
 * Resolve a card for a catalog query. `model` is the full model value the query came
 * from: that provider entry's own override applies by that name. `own: false` leaves
 * it out, which is what clearing it would leave.
 */
export function resolveEffectiveModelCard(
	query: CatalogQuery,
	discovered?: RawMetadata,
	model?: string,
	options: { own?: boolean; automatic?: boolean } = {},
): ModelCard {
	const snapshot = requestSnapshots.getStore() ?? current();
	const connection = model?.trim();
	const automatic = options.automatic === true;
	const own = !automatic && options.own !== false;
	const checked = checkedDiscovery(query, discovered);
	const source = connection ? snapshot.library.identity(connection) : undefined;
	// Only an unqualified model query can be a generic lookup. A new binding that
	// resembles a local id still needs its own channel-specific catalog match.
	const generic =
		!query.providerKey && !connection?.includes(":")
			? snapshot.library.model(query.upstreamModelId)
			: undefined;
	const generation = source || generic ? snapshot.library : snapshot.catalog;
	let byOverrides = resolvedCards.get(generation);
	if (!byOverrides) resolvedCards.set(generation, (byOverrides = new WeakMap()));
	let cards = byOverrides.get(snapshot.overrides);
	if (!cards) byOverrides.set(snapshot.overrides, (cards = new Map()));
	const key = JSON.stringify([automatic, own, connection ?? null, query, checked ?? null]);
	const cached = cards.get(key);
	if (cached) return cached;
	const layers = {
		discovered: checked,
		modelOverrides: automatic ? undefined : snapshot.overrides.models,
		connectionOverride:
			connection && own ? snapshot.overrides.connections.get(connection) : undefined,
		connection,
		overridesRevision: automatic ? 0 : snapshot.overrides.revision,
	};
	const identity =
		source ??
		(generic && {
			modelId: generic.id,
			matchedVia: "exact" as const,
			baseline: { catalogVersion: generic.baseline.catalogVersion, model: generic.baseline.model },
		});
	const card = identity
		? resolveSavedModelCard({ ...layers, identity })
		: resolveModelCard({ ...layers, catalog: snapshot.catalog, query });
	if (cards.size >= RESOLVED_CARD_LIMIT) cards.clear();
	cards.set(key, card);
	return card;
}

/** One resolution per model and request snapshot. Callers must not mutate the result. */
function effectiveCard(model: string, options: { own?: boolean; automatic?: boolean } = {}) {
	const value = model.trim();
	const snapshot = requestSnapshots.getStore();
	const cached = snapshot?.cards.get(value);
	// Editing must not replace the request's memoized, fully resolved card.
	const effective = !options.automatic && options.own !== false;
	if (cached && effective) return cached;
	const lookup = cached?.lookup ?? queryForModel(value);
	const card = resolveEffectiveModelCard(lookup.query, lookup.discovered, value, options);
	const result = { card, lookup };
	if (effective) snapshot?.cards.set(value, result);
	return result;
}

export function getEffectiveModelCard(model: string): ModelCard & { resolvedQuery: CatalogQuery } {
	const { card, lookup } = effectiveCard(model);
	return { ...structuredClone(card), resolvedQuery: { ...lookup.query } };
}

/** Typed runtime reads for a full model value (`provider:model`); `card` is read-only. */
export function getEffectiveModelProfile(
	model: string,
	options: { own?: boolean; codex?: boolean; automatic?: boolean } = {},
): ModelProfile & { card: Readonly<ModelCard> } {
	const { card, lookup } = effectiveCard(model, options);
	const profile = modelProfile(card);
	const { query, discovered } = lookup;
	const gatewayEffortLevels =
		lookup.gatewayEffortLevels !== undefined || (discovered && Object.keys(discovered).length)
			? lookup.gatewayEffortLevels
			: currentLibrary().identity(model.trim())?.baseline.gatewayEffortLevels;
	profile.reasoning = resolveRouteReasoning(profile.reasoning, card, {
		codexModel: options.codex
			? bareModelForEffort(
					query.upstreamModelId === model ? parseModelId(model).model : query.upstreamModelId,
				)
			: undefined,
		effortLevels: gatewayEffortLevels,
	});
	return { ...profile, card };
}

/** Generic model defaults for the editor, before channel, discovery or local changes. */
export function getPresetModelProfile(modelId: string): ModelProfile {
	return modelProfile(
		resolveEffectiveModelCard({ upstreamModelId: modelId }, undefined, undefined, {
			automatic: true,
		}),
	);
}

/** Effort suffixes tried when matching bare `antigravity:` IDs to `@antigravity` variants. */
const AGY_EFFORT_FALLBACK_ORDER = ["high", "medium", "low", "xhigh"] as const;

/** Which catalog entry a model value is, without resolving its metadata. */
export function identifyModelValue(model: string): CatalogIdentity {
	return identifyModel(active, queryForModel(model).query);
}

/** Current, non-deprecated upstream model IDs declared for one built-in provider. */
export function getCatalogModelIdsForProvider(providerKey: string): string[] {
	return [
		...new Set(
			active.variants
				.filter((variant) => variant.providerKey === providerKey && variant.status !== "deprecated")
				.map((variant) => variant.modelId),
		),
	];
}

/** Saved ids and redirects win. A historical catalog alias can itself name a redirected
 * model; suffix/prefix matches are too loose to select a model on purpose. */
export function canonicalCatalogModelId(id: string): string | null {
	const key = id.trim();
	const library = currentLibrary();
	const local = library.model(key);
	if (local) return local.id;
	const identity = identifyModel(requestSnapshots.getStore()?.catalog ?? active, {
		upstreamModelId: key,
	});
	return identity.modelId && !identity.weak
		? (library.model(identity.modelId)?.id ?? identity.modelId)
		: null;
}

function modelDetails(id: string) {
	return (
		currentLibrary().model(id) ??
		(requestSnapshots.getStore()?.catalog ?? active).models.find((entry) => entry.id === id)
	);
}

export function catalogModelFamily(modelId: string): string | undefined {
	const family = modelDetails(modelId)?.family;
	return typeof family === "string" && family ? family : undefined;
}

export function catalogModelName(modelId: string): string | undefined {
	return modelDetails(modelId)?.name;
}

/** A worker loads/validates its own catalog; never transfer the complete catalog over IPC. */
export function getModelOptionsCatalogSource(): {
	version: string;
	path: string;
	source: "builtin" | "downloaded";
} {
	return {
		version: active.catalogVersion,
		path: catalogPath,
		source: active === bundled ? "builtin" : "downloaded",
	};
}

/** Freeze library ownership, recommendations, catalog and overrides for one request. */
export function withModelMetadataSnapshot<T>(work: () => T): T {
	const held = requestSnapshots.getStore();
	// Its own copy: an agent loop moving on to its next request must not change this one.
	return requestSnapshots.run(held ? { ...held } : current(), work);
}

/**
 * Move the running agent loop on to what is saved now. Only for the boundary between two
 * provider requests; within one request everything reads the same version. Returns whether
 * anything changed.
 */
export function refreshModelMetadataSnapshot(): boolean {
	const held = requestSnapshots.getStore();
	if (!held) return false;
	const next = current();
	if (
		held.catalog === next.catalog &&
		held.library === next.library &&
		held.overrides === next.overrides
	)
		return false;
	Object.assign(held, next);
	return true;
}

/** For work that outlives the request it was started from, like another session's run. */
export function withoutModelMetadataSnapshot<T>(work: () => T): T {
	return requestSnapshots.exit(work);
}

/** An async generator is lazy: bind every iterator operation, not just creation. */
export function withModelMetadataSnapshotIterator<T, R = unknown, N = unknown>(
	factory: () => AsyncGenerator<T, R, N>,
): AsyncGenerator<T, R, N> {
	const snapshot = current();
	const iterator = requestSnapshots.run(snapshot, factory);
	const wrapped = new Proxy(iterator, {
		get(target, property) {
			if (property === Symbol.asyncIterator) return () => wrapped;
			if (property === "next")
				return (...args: [] | [N]) => requestSnapshots.run(snapshot, () => target.next(...args));
			if (property === "return")
				return (value: R | PromiseLike<R>) =>
					requestSnapshots.run(snapshot, () => target.return(value));
			if (property === "throw")
				return (error: unknown) => requestSnapshots.run(snapshot, () => target.throw(error));
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return wrapped;
}

// ---------------------------------------------------------------------------
// Editing
// ---------------------------------------------------------------------------

/**
 * Set or clear (`null`) one override. A model-wide override needs a current model id;
 * a provider-entry override needs a `provider:model` value. Only this override is
 * validated, against what it would inherit.
 */
export function setModelOverride(
	scope: OverrideScope,
	key: string,
	input: unknown,
): ModelOverride | undefined {
	const target = key.trim();
	if (scope !== "model" && scope !== "connection")
		throw new OverrideValidationError("scope", "Unknown override scope");
	if (!target) throw new OverrideValidationError("key", "Missing model");
	if (scope === "model") {
		const model = libraryModel(target);
		if (model ? model.id !== target : !active.models.some((entry) => entry.id === target))
			throw new OverrideValidationError(
				"key",
				`"${target}" is not a catalog model or current local model`,
			);
	}
	if (scope === "connection") {
		const legacyAutoProvider =
			target.startsWith("auto:") && providerConfigs().some((p) => p.prefix === "auto");
		if (target.length > 1024 || parseModelSelection(target, { legacyAutoProvider })?.kind !== "pin")
			throw new OverrideValidationError("key", "Expected a provider:model value");
	}
	const override = input === null ? undefined : normalizeOverride(input);
	const level = override?.defaultReasoningLevel;
	// Inherited tiers can change independently. A budget/price edit must not rewrite
	// a stored preference that is only temporarily clamped on the effective card.
	const previous = getModelOverride(scope, target);
	const retainingPreference =
		previous &&
		override &&
		level === previous.defaultReasoningLevel &&
		override.canDisableReasoning === previous.canDisableReasoning &&
		override.reasoningLevels?.join() === previous.reasoningLevels?.join();
	if (
		override &&
		level &&
		!retainingPreference &&
		(level === "none" ? override.canDisableReasoning === undefined : !override.reasoningLevels)
	) {
		const inherited =
			scope === "connection"
				? getEffectiveModelProfile(target, { own: false }).reasoning
				: getPresetModelProfile(target).reasoning;
		const levels = override.reasoningLevels ?? inherited.levels;
		if (level === "none") {
			const canDisable = inherited.canDisable ?? levels?.length !== 0;
			if (!canDisable && !override.reasoningLevels?.includes("none"))
				throw new OverrideValidationError(
					"defaultReasoningLevel",
					"Reasoning cannot be turned off",
				);
		} else if (levels && !levels.includes(level)) {
			throw new OverrideValidationError(
				"defaultReasoningLevel",
				`Default reasoning level "${level}" is not one this model offers (${levels.join(", ") || "none"})`,
			);
		}
	}
	const models = new Map(overrides.models);
	const connections = new Map(overrides.connections);
	const map = scope === "model" ? models : connections;
	if (!override || isEmptyOverride(override)) map.delete(target);
	else map.set(target, override);
	commitOverrides({ models, connections });
	return map.get(target);
}

// ---------------------------------------------------------------------------
// Catalog updates
// ---------------------------------------------------------------------------

function shortVersion(catalog: RawCatalog): string {
	// A commit sha or the bundled snapshot's content hash; seven characters identify either.
	return catalog.sourceVersion.replace(/^bundled-/, "").slice(0, 7);
}

function countChanges(next: RawCatalog): { added: number; changed: number } {
	const before = new Map(active.models.map((m) => [m.id, JSON.stringify(m)]));
	let added = 0;
	let changed = 0;
	for (const model of next.models) {
		const previous = before.get(model.id);
		if (previous === undefined) added++;
		else if (previous !== JSON.stringify(model)) changed++;
	}
	return { added, changed };
}

let pendingChanges: { added: number; changed: number } | undefined;
export function getModelCatalogStatus(): CatalogStatus {
	if (pending && !pendingChanges) pendingChanges = countChanges(pending);
	const unavailable = active === bundled && bundledCatalogError;
	const error = lastError ?? unavailable;
	return {
		version: unavailable ? active.sourceVersion : shortVersion(active),
		publishedAt: active.publishedAt,
		source: active === bundled ? "builtin" : "downloaded",
		models: active.models.length,
		autoUpdate: autoUpdate(),
		...(lastCheckedAt ? { lastCheckedAt } : {}),
		...(error ? { lastError: error } : {}),
		...(pending && pendingChanges
			? {
					pending: {
						version: shortVersion(pending),
						publishedAt: pending.publishedAt,
						...pendingChanges,
					},
				}
			: {}),
	};
}

async function boundedDownload(
	url: string,
	max: number,
	kind: "revision" | "archive",
	headers?: Record<string, string>,
): Promise<{ bytes?: Uint8Array; etag?: string }> {
	const response = await proxiedFetch(url, {
		headers: { "User-Agent": "NarraFork", ...headers },
		redirect: "error",
		signal: AbortSignal.timeout(15_000),
	});
	const tooLarge = (size: number) =>
		new Error(`Catalog ${kind} download exceeds size limit (${size} bytes; limit ${max} bytes)`);
	const reader = response.body?.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		if (response.status === 304) return {};
		if (!response.ok) throw new Error(`Catalog ${kind} download failed: HTTP ${response.status}`);
		const declared = Number(response.headers.get("content-length"));
		if (declared > max) throw tooLarge(declared);
		if (!reader) throw new Error(`Catalog ${kind} download returned no body`);
		for (;;) {
			const result = await reader.read();
			if (result.done) break;
			total += result.value.byteLength;
			if (total > max) throw tooLarge(total);
			chunks.push(result.value);
		}
	} finally {
		// Release rejected bodies too; a failing cancel must not hide the real error.
		await reader?.cancel().catch(() => undefined);
	}
	return { bytes: Buffer.concat(chunks), etag: response.headers.get("etag") ?? undefined };
}

function activate(next: RawCatalog): void {
	if (next === bundled) rmSync(catalogPath, { force: true });
	else writeJSON(catalogPath, next);
	active = next;
	pending = undefined;
	pendingChanges = undefined;
	rmSync(pendingPath, { force: true });
}

let checking: Promise<CatalogStatus> | undefined;
/** Look for a newer public catalog; apply it right away when auto update is on. */
export function checkModelCatalogUpdate(): Promise<CatalogStatus> {
	checking ??= (async () => {
		try {
			const revision = await boundedDownload(
				CATALOG_REVISION_URL,
				MAX_CATALOG_REVISION_BYTES,
				"revision",
				etag ? { "If-None-Match": etag } : undefined,
			);
			if (revision.bytes) {
				const { version, publishedAt } = parseCatalogRevision(
					JSON.parse(new TextDecoder().decode(revision.bytes)),
				);
				if (
					!active.catalogVersion.endsWith(version) &&
					!pending?.catalogVersion.endsWith(version)
				) {
					const archive = await boundedDownload(
						`${CATALOG_ARCHIVE_BASE}${version}`,
						MAX_CATALOG_BYTES,
						"archive",
					);
					if (!archive.bytes) throw new Error("Catalog archive was empty");
					const next = await catalogFromArchive(archive.bytes, version, publishedAt);
					if (autoUpdate()) activate(next);
					else {
						pending = next;
						pendingChanges = undefined;
						writeJSON(pendingPath, next);
					}
				}
				etag = revision.etag;
			}
			lastCheckedAt = new Date().toISOString();
			lastError = undefined;
		} catch (error) {
			lastCheckedAt = new Date().toISOString();
			lastError = sanitizeCatalogErrorText(error);
		}
		saveStatus();
		return getModelCatalogStatus();
	})().finally(() => {
		checking = undefined;
	});
	return checking;
}

export function applyModelCatalogUpdate(): CatalogStatus {
	if (!pending) throw new Error("There is no downloaded catalog to apply");
	activate(pending);
	return getModelCatalogStatus();
}

export function restoreBuiltinModelCatalog(): CatalogStatus {
	if (bundledCatalogError) throw new Error(bundledCatalogError);
	activate(bundled);
	etag = undefined;
	saveStatus();
	return getModelCatalogStatus();
}

export function setModelCatalogAutoUpdate(value: boolean): CatalogStatus {
	if (typeof value !== "boolean") throw new Error("autoUpdate must be true or false");
	preference = value;
	if (settingsRef) {
		settingsRef.agent.modelCatalog = { autoUpdate: value };
		persistSettings?.();
	}
	if (value && pending) activate(pending);
	return getModelCatalogStatus();
}

let dailyTimer: ReturnType<typeof setInterval> | undefined;
export function startModelCatalogDailyCheck(): void {
	// The check downloads and may write catalog files and settings: never from a worker thread.
	if (dailyTimer || !isMainThread) return;
	const due = () => !lastCheckedAt || Date.now() - Date.parse(lastCheckedAt) >= 86_400_000;
	dailyTimer = setInterval(() => {
		if (due()) void checkModelCatalogUpdate();
	}, 3_600_000);
	dailyTimer.unref();
}
