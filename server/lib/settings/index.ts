/**
 * Settings module — barrel re-exports + core load/save logic.
 *
 * All existing `import { ... } from "../lib/settings"` paths continue to work
 * because this index re-exports everything from the sub-modules.
 */
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { isMainThread } from "node:worker_threads";
import { isAggregationValue } from "@shared/aggregation-migration";
import { normalizeMcpLoadingConfig } from "@shared/mcp-loading-mode";
import { normalizeProxyUrl } from "@shared/proxy-settings";
import type { RecordingSettings } from "@shared/request-recording";
import type { StorageRetentionSettings } from "@shared/storage-retention";
import {
	TABLE_RETENTION_SETTING_BOUNDS,
	TABLE_RETENTION_SETTING_FIELDS,
	type TableRetentionSettingField,
	type TableRetentionSettings,
} from "@shared/table-retention";
import { z } from "zod";
import { getBuiltinToolRoutines } from "../builtin-routines";
import { migrateLegacyCodexOAuth } from "../codex-manager";
import { COMMAND_CODE_PREFIX } from "../commandcode-protocol";
import { migrateCredentialFiles } from "../credential-migration";
import { bindDiskSafetySettings } from "../disk-safety";
import { ValidationError } from "../errors";
import { generateShortId } from "../id";
import { logger } from "../logger";
import {
	bindModelCatalogSettings,
	keepModelCatalogSettings,
	migrateModelCatalogSettings,
	rewriteConnectionOverrides,
	startModelCatalogDailyCheck,
} from "../model-catalog";
import { getNarraforkHome } from "../narrafork-home";
import {
	normalizeDefaultNarratorVisibility,
	normalizeDefaultNarratorWriteAudience,
} from "../narrator-audiences";
import { normalizeLegacyPermissionMode, shouldMigrateLegacyPlanMode } from "../permission-modes";
import { getProviderKeyStore } from "../provider-keys";
import { normalizeSearchSettings } from "../search/settings";
import { changeSecretEncryption, setSecretEncryption } from "../secret-store";
import { withSettingsFileLock } from "../settings-file-lock";
import {
	managerFieldsFromSettings,
	type ManagerOwnedFields,
	preserveExternalManagerFields,
	readManagerOwnedFields,
} from "../settings-manager-fields";
import { loadSpeechSettings } from "../speech-settings";
import { settingsUnreadable } from "../startup-status/startup-problems";
import { _bindClaudeCliVersionReader } from "../user-agent";
import { modelRoutingSettingsSchema, routingGrantsSchema } from "../validators/model-routing";
import { normalizeCustomApiProviderSettings } from "./custom-api-providers";
import { DEFAULTS } from "./defaults";
import { _bindSettings } from "./provider";
import {
	absorbProviderKeys,
	hydrateProviderKeys,
	pruneProviderKeys,
	syncProviderKeys,
	withoutProviderKeys,
} from "./provider-keys-projection";
import { getSearchHeaderSecrets } from "./search-header-secrets";
import { initializeTokenDanceModelCollection } from "./tokendance-model-collection";
import type { NarraForkSettings } from "./types";
import { normalizeUpdateSourceSettings } from "./update-source";

export { normalizeProxyUrl } from "@shared/proxy-settings";
export {
	customApiProtocolFromAnthropic,
	customApiProtocolFromOpenAI,
	customApiProtocolToOpenAIApiMode,
	customApiProvidersToAnthropic,
	customApiProvidersToGemini,
	customApiProvidersToOpenAI,
	deriveCustomApiProvidersFromLegacy,
	getProviderPrefixChanges,
	isAnthropicCustomApiProtocol,
	isGeminiCustomApiProtocol,
	isOpenAICustomApiProtocol,
	migrateLegacyCustomApiProtocol,
	migrateProviderPrefixReferences,
	normalizeCustomApiProvider,
	normalizeCustomApiProviderSettings,
	type ProviderPrefixChange,
	rewriteModelReference,
} from "./custom-api-providers";
export { DEFAULTS, SETTING_DOCS } from "./defaults";
export {
	_bindSettings,
	AutoModelUnavailableError,
	anthropicProviderPrefix,
	autoCandidateGroups,
	autoModelDecision,
	autoRoutingSources,
	isAutoSourceAvailable,
	DEFAULT_AUTO_COMPACT_KEEP_PAIRS,
	DEFAULT_CONTEXT_THRESHOLDS,
	DEFAULT_CONTEXT_WINDOW,
	expandAllowedPoolForDisplay,
	FOLLOW_DEFAULT_MODEL,
	FOLLOW_SUMMARY_MODEL,
	geminiProviderPrefix,
	getAnthropicProviderConfig,
	getAutoCompactKeepPairs,
	getBuiltinCodexModels,
	getBuiltinModelContextWindows,
	getCompactMaxRetries,
	getCompactUsePrimaryModel,
	getContextThresholds,
	getFirstNugProvider,
	getGeminiProviderConfig,
	getModelContextWindow,
	getModelMaxCompletionTokens,
	getNugProviderConfig,
	getOpenaiProviderConfig,
	getQueueDuringCompaction,
	getReasoningEffortBlocklist,
	getSubagentVisibleModels,
	getSummaryModelContextWindow,
	getSummaryModelContextWindowDetail,
	getVisibleModels,
	hasConfiguredCommandCodeProvider,
	hasConfiguredGeminiProvider,
	hasConfiguredNugProvider,
	isAnthropicProvider,
	isGeminiProvider,
	LARGE_CONTEXT_BOUNDARY,
	listAutoModelCandidates,
	listAutoModelIds,
	type ModelContextWindowResolution,
	type ModelContextWindowSource,
	modelProtocolKey,
	normalizeAutoModelValueForSave,
	nugProviderPrefix,
	openaiProviderPrefix,
	orderedAutoModelCandidates,
	parseModelId,
	referencePricePerMillion,
	registerAnthropicModelChecker,
	registerAnthropicModelLister,
	registerAutoSourceProbe,
	resolveAutoSourceAfterFailure,
	registerCodexModelChecker,
	registerCodexModelLister,
	registerExtraModelSource,
	registerGeminiModelChecker,
	registerGeminiModelLister,
	registerNugModelChecker,
	registerNugModelLister,
	registerOpenaiModelChecker,
	registerOpenaiModelLister,
	resolveAllowedModelCandidate,
	resolveAllowedModelCandidateMatch,
	resolveAutoModel,
	resolveCodeMode,
	resolveCompactUsePrimaryModel,
	resolveDefaultReasoningEffort,
	resolveEffectiveModel,
	resolveModelContextWindow,
	resolveModelProtocol,
	resolveProvider,
	resolveTranslationModelOverride,
	usesCodexApiMode,
	usesCodexModel,
	usesStatefulApi,
	usesStatefulModel,
} from "./provider";
// Re-export everything from sub-modules so existing imports keep working
export * from "./types";

// ---------------------------------------------------------------------------
// Core settings load / save
// ---------------------------------------------------------------------------

// Keep settings on the same root as the database and other global data so an
// isolated test process cannot touch the developer's real ~/.narrafork.
export const narraforkDir = getNarraforkHome();
const settingsPath = resolve(narraforkDir, "settings.json");

const DANGER_REFLECTION_LEVELS = new Set(["off", "light", "standard", "strict"]);
/** Groups whose settings no longer exist; stored copies are dropped whole. */
const OBSOLETE_TOP_LEVEL_SETTINGS_KEYS: readonly string[] = ["chapters", "containers", "editor"];

/** Retired keys inside groups that remain. Nothing reads them. */
const OBSOLETE_GROUP_SETTINGS_KEYS: Readonly<Record<string, readonly string[]>> = {
	agent: ["defaultPruneEnabled", "minPruneRatio", "autoCompactPruneThreshold"],
	codex: ["defaultReasoningEffort"],
	devices: ["globalDefaultDeviceId", "transfersDir"],
	// The message protocol v1 fallback switch, retired with v1 (P3d): every client speaks v2.
	narratorBlocks: ["wsV2"],
	// An unreleased switch for the retired quota plugin.
	plugins: ["apikeyQuotaEnabled"],
	update: ["autoDownload", "checkIntervalMinutes"],
	workspace: ["treeSnapshotsEnabled"],
};

const PROVIDER_LIST_KEYS = ["customApiProviders", "anthropicProviders", "geminiProviders"] as const;
const OBSOLETE_PROVIDER_KEYS = ["defaultReasoningEffort", "enabledModels"] as const;

/** Pre-unification `agent.*` request dump keys, replaced by `requestEvidence`. */
const LEGACY_REQUEST_DUMP_KEYS = [
	"requestDumpRecordingEnabled",
	"requestDumpRequestBytes",
	"requestDumpResponseBytes",
	"requestDumpEnabled",
	"requestDumpErrorsOnly",
	"requestDumpMaxSize",
] as const;

/**
 * Translate legacy `agent.requestDump*` keys into a `requestEvidence` patch.
 * Returns undefined when none are present. `requestDumpMaxSize` has no successor.
 */
export function requestEvidenceFromLegacyAgent(
	agent: Record<string, unknown> | undefined,
): Partial<RecordingSettings> | undefined {
	if (!agent || !LEGACY_REQUEST_DUMP_KEYS.some((key) => key in agent)) return undefined;
	const patch: Partial<RecordingSettings> = {};
	if (typeof agent.requestDumpRecordingEnabled === "boolean")
		patch.ringEnabled = agent.requestDumpRecordingEnabled;
	if (typeof agent.requestDumpRequestBytes === "number")
		patch.ringRequestBytes = agent.requestDumpRequestBytes;
	if (typeof agent.requestDumpResponseBytes === "number")
		patch.ringResponseBytes = agent.requestDumpResponseBytes;
	if (typeof agent.requestDumpEnabled === "boolean")
		patch.autoPin = agent.requestDumpEnabled
			? agent.requestDumpErrorsOnly === true
				? "errors"
				: "all"
			: "off";
	return patch;
}

/** Remove legacy request dump keys in place; true when anything was removed. */
export function stripLegacyRequestDumpKeys(agent: Record<string, unknown> | undefined): boolean {
	if (!agent) return false;
	let changed = false;
	for (const key of LEGACY_REQUEST_DUMP_KEYS) {
		if (key in agent) {
			delete agent[key];
			changed = true;
		}
	}
	return changed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Remove retired keys in place, from a stored document or an incoming patch; true when changed. */
export function stripObsoleteSettingsKeys(settings: Record<string, unknown>): boolean {
	let changed = false;
	const drop = (target: unknown, keys: readonly string[]) => {
		if (!isRecord(target)) return;
		for (const key of keys) {
			if (!(key in target)) continue;
			delete target[key];
			changed = true;
		}
	};
	drop(settings, OBSOLETE_TOP_LEVEL_SETTINGS_KEYS);
	for (const [group, keys] of Object.entries(OBSOLETE_GROUP_SETTINGS_KEYS)) {
		drop(settings[group], keys);
	}
	for (const list of PROVIDER_LIST_KEYS) {
		const providers = settings[list];
		if (!Array.isArray(providers)) continue;
		for (const provider of providers) drop(provider, OBSOLETE_PROVIDER_KEYS);
	}
	const thresholds = isRecord(settings.agent) ? settings.agent.contextThresholds : undefined;
	if (isRecord(thresholds)) {
		for (const tier of ["standard", "large"]) drop(thresholds[tier], ["pruneStart"]);
	}
	return changed;
}

function normalizeDangerReflectionSettings(
	merged: NarraForkSettings,
	raw: Record<string, unknown>,
): boolean {
	const rawAgent =
		raw.agent && typeof raw.agent === "object" && !Array.isArray(raw.agent)
			? (raw.agent as Record<string, unknown>)
			: undefined;
	const rawLevel = rawAgent?.dangerReflectionLevel;
	const hasValidLevel = typeof rawLevel === "string" && DANGER_REFLECTION_LEVELS.has(rawLevel);
	const nextLevel = hasValidLevel
		? (rawLevel as NarraForkSettings["agent"]["dangerReflectionLevel"])
		: rawAgent?.dangerReflectionEnabled === false
			? "off"
			: "standard";
	let changed = false;
	if (merged.agent.dangerReflectionLevel !== nextLevel) {
		merged.agent.dangerReflectionLevel = nextLevel;
		changed = true;
	}
	const nextEnabled = nextLevel !== "off";
	if (merged.agent.dangerReflectionEnabled !== nextEnabled) {
		merged.agent.dangerReflectionEnabled = nextEnabled;
		changed = true;
	}
	return changed;
}

// dynamic JSON structure
export function deepMerge<T extends Record<string, any>>(
	defaults: T,
	// dynamic JSON structure
	overrides: Record<string, any>,
): T {
	const result = { ...defaults };
	for (const key of Object.keys(overrides)) {
		const val = overrides[key];
		if (val && typeof val === "object" && !Array.isArray(val) && key in defaults) {
			result[key as keyof T] = deepMerge(
				// dynamic JSON structure
				defaults[key as keyof T] as Record<string, any>,
				val,
			) as T[keyof T];
		} else {
			result[key as keyof T] = val;
		}
	}
	return result;
}

/**
 * Load settings from disk, with migrations.
 * After initial load, returns the in-memory cache to avoid repeated disk I/O.
 * Use `reloadSettings()` to force a re-read from disk.
 */
export function loadSettings(): NarraForkSettings {
	if (_cache.current) return _cache.current;
	return loadSettingsFromDisk();
}

/** The settings.json text this process last read or wrote. */
let lastSettingsText: string | undefined;

/**
 * Reload only when settings.json differs from what this process last read or wrote.
 * The file watcher also fires for our own saves; those need no reload.
 */
export function reloadSettingsIfChanged(): boolean {
	let text: string | undefined;
	try {
		text = readFileSync(settingsPath, "utf-8");
	} catch {
		text = undefined;
	}
	if (text !== undefined && text === lastSettingsText) return false;
	reloadSettings();
	return true;
}

/**
 * Force re-read settings from disk, bypassing the in-memory cache.
 * Use this after external modifications to settings.json.
 */
export function reloadSettings(): NarraForkSettings {
	let fresh: NarraForkSettings;
	try {
		fresh = loadSettingsFromDisk();
	} catch (error) {
		// A reload is all-or-nothing: an unreadable or invalid file keeps the running
		// configuration instead of half-applying it. Startup still fails loudly.
		if (!_cache.current) throw error;
		logger.error("Settings reload rejected; keeping the running configuration", {
			error: error instanceof Error ? error.message : String(error),
		});
		return _cache.current;
	}
	settingsRevision++;
	if (_cache.current) {
		const current = _cache.current as unknown as Record<string, unknown>;
		const freshKeys = new Set(Object.keys(fresh));
		for (const key of Object.keys(fresh) as Array<keyof NarraForkSettings>) {
			// dynamic JSON structure
			(_cache.current as any)[key] = fresh[key];
		}
		// Optional groups have no DEFAULTS entry (clientFingerprint among them), so a group
		// the operator deleted from the file is absent from `fresh` and would otherwise
		// survive here — the reader would keep serving a value the file no longer holds.
		for (const key of Object.keys(current)) {
			if (!freshKeys.has(key)) delete current[key];
		}
	} else {
		_cache.current = fresh;
	}
	for (const listener of settingsChangeListeners) listener();
	// guaranteed non-null after assignment above
	return _cache.current!;
}

/**
 * Hand-edited settings often carry a comment or a trailing comma; both are accepted. The file is
 * rewritten as plain JSON on the next save. Anything else unreadable stops startup with a
 * message naming the file.
 */
// dynamic JSON structure, validated by the merge below
export function parseSettingsText(text: string): any {
	let raw: unknown;
	try {
		raw = Bun.JSONC.parse(text);
	} catch (error) {
		const reason = error instanceof Error ? error.message.replace(/^JSONC Parse error: /, "") : "";
		throw settingsUnreadable(settingsPath, reason || String(error));
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw settingsUnreadable(settingsPath, "the top level must be an object");
	}
	return raw;
}

const storageRetentionRulePatchSchema = z
	.strictObject({
		retentionDays: z.number().int().min(1).max(36_500).nullable(),
		autoCleanup: z.boolean(),
	})
	.partial();

export const storageRetentionPatchSchema = z
	.strictObject({
		toolCallPayloads: storageRetentionRulePatchSchema,
		messageHistory: storageRetentionRulePatchSchema,
	})
	.partial();

/** Absence and omitted leaves use safe defaults; malformed persisted policies fail closed. */
function loadStorageRetentionSettings(value: unknown): StorageRetentionSettings {
	const parsed = storageRetentionPatchSchema.safeParse(value === undefined ? {} : value);
	if (!parsed.success) throw new ValidationError("Invalid storage retention settings");
	return {
		toolCallPayloads: {
			...DEFAULTS.storageRetention.toolCallPayloads,
			...parsed.data.toolCallPayloads,
		},
		messageHistory: {
			...DEFAULTS.storageRetention.messageHistory,
			...parsed.data.messageHistory,
		},
	};
}

export const tableRetentionPatchSchema = z
	.strictObject(
		Object.fromEntries(
			TABLE_RETENTION_SETTING_FIELDS.map((field) => {
				const { min, max } = TABLE_RETENTION_SETTING_BOUNDS[field];
				return [field, z.number().int().min(min).max(max)];
			}),
		) as Record<TableRetentionSettingField, z.ZodNumber>,
	)
	.partial();

/** Same contract as storage retention: omitted fields take defaults, malformed ones fail closed. */
function loadTableRetentionSettings(value: unknown): TableRetentionSettings {
	const parsed = tableRetentionPatchSchema.safeParse(value === undefined ? {} : value);
	if (!parsed.success) throw new ValidationError("Invalid table retention settings");
	return { ...DEFAULTS.tableRetention, ...parsed.data };
}

function loadSettingsFromDisk(): NarraForkSettings {
	mkdirSync(narraforkDir, { recursive: true, mode: 0o700 });
	if (process.platform !== "win32") chmodSync(narraforkDir, 0o700);
	// Only the server's own thread creates or rewrites settings.json. Worker entries must not load
	// this module at all (guarded by worker-entry-settings.guard.test.ts); should one ever do, it
	// gets an in-memory view and leaves the file to the server.
	if (isMainThread && !existsSync(settingsPath)) {
		// Only a new installation opts into discovery. Merging these into DEFAULTS
		// would silently change every existing user's explicit manual/resident choices.
		const initial = {
			...DEFAULTS,
			routines: {
				...DEFAULTS.routines,
				toolModes: Object.fromEntries(
					getBuiltinToolRoutines().map((routine) => [routine.id, "auto"]),
				),
			},
		};
		writeFileSync(settingsPath, JSON.stringify(initial, null, 2), { mode: 0o600 });
	}
	const text = existsSync(settingsPath) ? readFileSync(settingsPath, "utf-8") : undefined;
	const raw = text === undefined ? {} : parseSettingsText(text);
	lastSettingsText = text;
	const merged = deepMerge(DEFAULTS, raw);
	// Legacy files are imported on cold startup only, before any provider can run.
	// A live file replacement must not resurrect retired choices in the singleton.
	if (_cache.current && hasLegacyAggregations(merged)) {
		throw new ValidationError("Legacy model aggregation settings require a restart for migration");
	}
	if (merged.agent?.modelRouting !== undefined)
		merged.agent.modelRouting = modelRoutingSettingsSchema.parse(merged.agent.modelRouting);
	if (merged.agent?.modelRoutingGrants !== undefined)
		merged.agent.modelRoutingGrants = routingGrantsSchema.parse(merged.agent.modelRoutingGrants);
	// Do not let the generic defaults merge conceal an invalid partial speech config.
	merged.speech = loadSpeechSettings(raw.speech);
	merged.storageRetention = loadStorageRetentionSettings(raw.storageRetention);
	merged.tableRetention = loadTableRetentionSettings(raw.tableRetention);
	// dynamic JSON migration
	const mergedAny = merged as any;

	const normalizedUpdate = normalizeUpdateSourceSettings(merged, raw);
	merged.update = normalizedUpdate.update;
	let needsSave = normalizedUpdate.needsSave;
	// Old rollout files persisted false forever. Upgrade once on backend startup/reload,
	// without a frontend visit; a versioned operator rollback remains effective afterwards.
	if ((raw.narratorBlocks?.singleCopyDefaultsVersion ?? 0) < 1) {
		merged.narratorBlocks = {
			...merged.narratorBlocks,
			write: true,
			read: true,
			compactJson: true,
			singleCopyDefaultsVersion: 1,
		};
		needsSave = true;
	}
	if (stripObsoleteSettingsKeys(mergedAny)) {
		needsSave = true;
	}

	// Auto-generate JWT secret on first run
	if (!merged.auth.jwtSecret) {
		merged.auth.jwtSecret = randomBytes(32).toString("hex");
		needsSave = true;
	}

	// Migrate editor.legacyEncoding → agent.legacyEncoding
	if (raw.editor?.legacyEncoding === true && !raw.agent?.legacyEncoding) {
		merged.agent.legacyEncoding = true;
		needsSave = true;
	}

	// Migrate legacy YOLO read-only skip setting to danger reflection naming.
	if (
		raw.agent?.yoloSkipReadOnlyConfirmations === true &&
		raw.agent?.dangerSkipReadOnlyConfirmations === undefined
	) {
		merged.agent.dangerSkipReadOnlyConfirmations = true;
		needsSave = true;
	}
	if (raw.agent?.yoloSkipReadOnlyConfirmations !== undefined) {
		delete (merged.agent as Record<string, unknown>).yoloSkipReadOnlyConfirmations;
		needsSave = true;
	}

	if (normalizeDangerReflectionSettings(merged, raw)) {
		needsSave = true;
	}

	// Remove obsolete smart output interruption check setting.
	if (raw.agent?.smartInterruptionCheck !== undefined) {
		delete (merged.agent as Record<string, unknown>).smartInterruptionCheck;
		needsSave = true;
	}

	// Old installs persisted 16, overriding the raised default forever. Record this
	// migration once so an operator can still deliberately choose 16 afterwards.
	if (merged.devices && (raw.devices?.rpcConcurrencyDefaultsVersion ?? 0) < 1) {
		if (raw.devices?.maxConcurrentRpcPerDevice === 16) {
			const next = DEFAULTS.devices?.maxConcurrentRpcPerDevice ?? 64;
			merged.devices.maxConcurrentRpcPerDevice = next;
			// Also catches a deliberate 16 set before this migration existed, so leave
			// a trace; setting 16 again afterwards is preserved.
			logger.info("Migrated devices.maxConcurrentRpcPerDevice to the raised default", {
				from: 16,
				to: next,
			});
		}
		merged.devices.rpcConcurrencyDefaultsVersion = 1;
		needsSave = true;
	}

	// Request dump settings moved from `agent.requestDump*` to `requestEvidence`. An
	// explicit `requestEvidence` section wins; legacy keys are dropped either way.
	const legacyEvidence = requestEvidenceFromLegacyAgent(raw.agent);
	if (legacyEvidence && raw.requestEvidence === undefined) {
		merged.requestEvidence = { ...merged.requestEvidence, ...legacyEvidence };
	}
	if (stripLegacyRequestDumpKeys(merged.agent as unknown as Record<string, unknown>)) {
		needsSave = true;
	}

	const defaultVisibility = normalizeDefaultNarratorVisibility(
		merged.agent.defaultNarratorVisibility,
	);
	if (merged.agent.defaultNarratorVisibility !== defaultVisibility) {
		merged.agent.defaultNarratorVisibility = defaultVisibility;
		needsSave = true;
	}

	const defaultWriteAudience = normalizeDefaultNarratorWriteAudience(
		merged.agent.defaultNarratorWriteAudience,
	);
	if (merged.agent.defaultNarratorWriteAudience !== defaultWriteAudience) {
		merged.agent.defaultNarratorWriteAudience = defaultWriteAudience;
		needsSave = true;
	}

	// Normalize legacy / invalid permission modes. Plan mode is now an independent trait.
	if (raw.agent?.defaultPermissionMode !== undefined) {
		const normalized = normalizeLegacyPermissionMode(raw.agent.defaultPermissionMode, "default");
		if (merged.agent.defaultPermissionMode !== normalized) {
			merged.agent.defaultPermissionMode = normalized;
			needsSave = true;
		}
		if (shouldMigrateLegacyPlanMode(raw.agent.defaultPermissionMode)) {
			merged.agent.defaultStartInPlanMode = true;
			needsSave = true;
		}
	}

	// Migrate legacy single openai config → openaiProviders array
	if (mergedAny.openai?.apiKey && !merged.openaiProviders?.length) {
		const legacyId = generateMigrationId();
		merged.openaiProviders = [
			{
				id: legacyId,
				name: "OpenAI",
				prefix: "openai",
				apiKey: mergedAny.openai.apiKey,
				baseUrl: mergedAny.openai.baseUrl || "",
				defaultModel: mergedAny.openai.defaultModel || "",
				responsesApi: mergedAny.openai.responsesApi,
				apiMode: mergedAny.openai.apiMode,
				codexAccountId: mergedAny.openai.codexAccountId,
			},
		];
		needsSave = true;
	}

	// Migrate providers without prefix field
	if (merged.openaiProviders?.length) {
		let migrated = false;
		for (const p of merged.openaiProviders) {
			if (!p.prefix) {
				p.prefix = "openai";
				migrated = true;
			}
		}
		if (migrated) needsSave = true;
	}

	// Clean up legacy openai field
	if (mergedAny.openai !== undefined) {
		delete mergedAny.openai;
		needsSave = true;
	}

	// Migrate subagentAllowedModels from flat string[] to per-type object
	const rawPool = raw.agent?.subagentAllowedModels;
	if (Array.isArray(rawPool)) {
		merged.agent.subagentAllowedModels = {
			explore: [...rawPool],
			plan: [...rawPool],
			general: [...rawPool],
		};
		needsSave = true;
	}

	// Credential files are written in the form `secrets.encrypt` asks for. A hot reload leaves
	// the switch to the change listener, which also rewrites existing files.
	if (!_cache.current) {
		setSecretEncryption(merged.secrets?.encrypt !== false);
		// Before anything creates a credential owner, which picks its files from the result.
		// Only the server's own thread: a worker that loads settings must not move files
		// under owners the server already created.
		if (isMainThread) migrateCredentialFiles();
	}

	// Migrate legacy per-provider codexOAuth to centralized credential pool
	// migration needs to read removed fields
	const legacyProviders = merged.openaiProviders?.filter((p: any) => p.codexOAuth) as
		| Array<{
				codexOAuth?: {
					refreshToken?: string;
					accessToken?: string;
					expiresAt?: number;
					accountId?: string;
				};
				codexProxy?: string;
		  }>
		| undefined;
	if (legacyProviders?.length) {
		migrateLegacyCodexOAuth(legacyProviders);
		for (const p of merged.openaiProviders ?? []) {
			// migration needs to delete removed fields
			if ((p as any).codexOAuth) {
				// migration needs to delete removed fields
				delete (p as any).codexOAuth;
				// migration needs to delete removed fields
				delete (p as any).codexProxy;
				needsSave = true;
			}
		}
	}

	if (!Array.isArray((raw as { customApiProviders?: unknown }).customApiProviders)) {
		merged.customApiProviders = undefined;
	}
	if (normalizeCustomApiProviderSettings(merged)) {
		needsSave = true;
	}
	// Keys still in settings.json move to the provider key store.
	if (absorbProviderKeys(merged)) {
		needsSave = true;
	}

	// Overrides an older file kept inline move to the catalog's own file; startup and hot
	// reload both pass through this.
	if (migrateModelCatalogSettings(merged)) {
		needsSave = true;
	}

	if (normalizeMcpServerIds(merged)) {
		needsSave = true;
	}

	if (migrateLegacyMcpBehaviors(merged)) {
		needsSave = true;
	}

	if (migrateCommandCodeDisabledFlag(merged)) {
		needsSave = true;
	}

	// Loading settings must not destructively purge model references. Custom API
	// providers and plugin providers are not all represented by the
	// legacy provider arrays (plugins may not even be registered yet at startup).
	// Explicit provider removal cleans up references in the settings PATCH route.

	if (migrateGlobalProxy(merged, raw)) {
		needsSave = true;
	}

	if (migrateBrowserProxy(merged)) {
		needsSave = true;
	}

	if (normalizeSettingsProxyUrls(merged)) {
		needsSave = true;
	}

	if (normalizeSearchSettings(merged, raw)) {
		needsSave = true;
	}
	if (getSearchHeaderSecrets().absorb(merged)) needsSave = true;

	if (initializeTokenDanceModelCollection(merged)) needsSave = true;

	lastDiskManagerFields = managerFieldsFromSettings(merged);
	if (needsSave && isMainThread) saveSettings(merged);

	// Pricing lives in its own module so cost attribution does not have to pull in
	// the settings module graph; push the operator overrides into it on load.

	return merged;
}

/**
 * Feed price overrides into the pricing module from both sources.
 *
 * Two of them exist because `pricing.overrides` predates model cards and had no
 * UI at all — it could only be hand-edited into settings.json. Model cards are
 * that UI, so their `officialPricing` is the way forward, but existing
 * hand-written overrides must keep working.
 *
 * Cards are applied first and `pricing.overrides` second, so a legacy entry
 * still wins. That ordering is deliberate: someone who hand-edited a price did
 * so to correct a specific model, and having a card silently outrank it would
 * revert a correction they cannot see being reverted. New edits go through cards
 * and land in the same place.
 */
// Legacy pricing is imported once by normalizeModelCatalogSettings. New estimates
// read the same effective card as request construction.

/** Simple 8-char random ID for migration (avoids importing nanoid at this level). */
function generateMigrationId(): string {
	return randomBytes(6).toString("base64url").slice(0, 8);
}

type LegacyMcpServerConfig = {
	defaultBehavior?: string;
	toolPermissions?: Array<{ behavior?: string }>;
};

/** Raw settings edits bypass the MCP create route, but every UI action needs a unique string ID. */
export function normalizeMcpServerIds(settings: NarraForkSettings): boolean {
	if (!Array.isArray(settings.mcpServers)) return false;
	const isValidId = (id: unknown): id is string => typeof id === "string" && id.trim().length > 0;
	// Reserve existing IDs before generating replacements so valid references stay intact.
	const reserved = new Set(settings.mcpServers.map((server) => server.id).filter(isValidId));
	const seen = new Set<string>();
	let dirty = false;
	for (const server of settings.mcpServers) {
		if (!isValidId(server.id) || seen.has(server.id)) {
			let id: string;
			do {
				id = generateShortId();
			} while (reserved.has(id));
			server.id = id;
			reserved.add(id);
			dirty = true;
		}
		seen.add(server.id);
		const normalized = normalizeMcpLoadingConfig(server);
		if (server.mode !== normalized.mode || server.enabled !== normalized.enabled) {
			server.mode = normalized.mode;
			server.enabled = normalized.enabled;
			dirty = true;
		}
	}
	return dirty;
}

/**
 * Move a legacy `agent.disabledProviders` entry for Command Code onto its own
 * `commandCode.disabled` flag.
 *
 * Earlier builds treated Command Code as an ordinary prefix in that set. The set
 * still filters models client-side, so leaving the entry behind would hide every
 * Command Code model while the provider itself stayed enabled. The user's intent
 * (it was switched off) is preserved on the flag the provider actually reads.
 */
export function migrateCommandCodeDisabledFlag(settings: NarraForkSettings): boolean {
	const disabled = settings.agent?.disabledProviders;
	if (!disabled?.includes(COMMAND_CODE_PREFIX)) return false;
	settings.agent.disabledProviders = disabled.filter((prefix) => prefix !== COMMAND_CODE_PREFIX);
	settings.commandCode = {
		...settings.commandCode,
		disabled: settings.commandCode?.disabled ?? true,
	};
	return true;
}

/** Migrate pre readOnly/readWrite MCP behavior values. */
export function migrateLegacyMcpBehaviors(settings: NarraForkSettings): boolean {
	let dirty = false;
	const servers = Array.isArray(settings.mcpServers)
		? (settings.mcpServers as LegacyMcpServerConfig[])
		: [];
	for (const server of servers) {
		if (server.defaultBehavior === "allow") {
			server.defaultBehavior = "readWrite";
			dirty = true;
		}
		for (const rule of server.toolPermissions ?? []) {
			if (rule.behavior === "allow") {
				rule.behavior = "readWrite";
				dirty = true;
			}
		}
	}
	return dirty;
}

/**
 * Purge stale model references from agent settings.
 */
export function purgeStaleAgentModelRefs(
	settings: NarraForkSettings,
	isPrefixStale: (prefix: string) => boolean,
): boolean {
	const isStale = (val: string | undefined): boolean => {
		if (!val) return false;
		const prefix = val.split(":")[0];
		return !!prefix && isPrefixStale(prefix);
	};

	let dirty = false;
	if (isStale(settings.agent.defaultModel)) {
		logger.warn("Cleared stale default model reference", {
			previousValue: settings.agent.defaultModel,
			stalePrefix: settings.agent.defaultModel.split(":")[0],
		});
		settings.agent.defaultModel = "";
		dirty = true;
	}
	if (isStale(settings.agent.summaryModel)) {
		logger.warn("Cleared stale summary model reference", {
			previousValue: settings.agent.summaryModel,
			stalePrefix: settings.agent.summaryModel.split(":")[0],
		});
		settings.agent.summaryModel = "";
		dirty = true;
	}
	if (isStale(settings.agent.translationModel)) {
		settings.agent.translationModel = "__summary__";
		dirty = true;
	}
	if (isStale(settings.agent.promptOptimizeModel)) {
		settings.agent.promptOptimizeModel = "__summary__";
		dirty = true;
	}
	for (const key of ["explore", "plan", "search", "review"] as const) {
		if (isStale(settings.agent.subagentModels[key])) {
			settings.agent.subagentModels[key] = "";
			dirty = true;
		}
	}
	const origHidden = settings.agent.hiddenModels ?? [];
	const cleanedHidden = origHidden.filter((m) => !isStale(m));
	if (cleanedHidden.length !== origHidden.length) {
		settings.agent.hiddenModels = cleanedHidden;
		dirty = true;
	}
	rewriteConnectionOverrides((model) => (isStale(model) ? null : model));
	// A removed provider's prefix must not keep a future provider of the same prefix out of auto.
	const origExcluded = settings.agent.autoExcludedProviders ?? [];
	const cleanedExcluded = origExcluded.filter((prefix) => !isPrefixStale(prefix));
	if (cleanedExcluded.length !== origExcluded.length) {
		settings.agent.autoExcludedProviders = cleanedExcluded;
		dirty = true;
	}
	// Legacy custom models may omit the prefix from `value` and keep it in `provider`.
	const origCustom = settings.agent.customModels ?? [];
	const cleanedCustom = origCustom.filter(
		(m) => !isStale(m.value) && !(m.provider && isPrefixStale(m.provider)),
	);
	if (cleanedCustom.length !== origCustom.length) {
		settings.agent.customModels = cleanedCustom;
		dirty = true;
	}
	for (const key of ["disabledProviders", "providerOrder"] as const) {
		const original = settings.agent[key] ?? [];
		const cleaned = original.filter((prefix) => !isPrefixStale(prefix));
		if (cleaned.length !== original.length) {
			settings.agent[key] = cleaned;
			dirty = true;
		}
	}
	for (const key of ["modelProtocols", "modelProtocolOverrides"] as const) {
		const table = settings.agent[key];
		if (!table) continue;
		const staleKeys = Object.keys(table).filter((model) => isStale(model));
		if (!staleKeys.length) continue;
		for (const model of staleKeys) delete table[model];
		dirty = true;
	}
	const routingOverrides = settings.agent.modelRouting?.overrides;
	if (routingOverrides) {
		for (const [modelId, rule] of Object.entries(routingOverrides)) {
			if (rule.mode !== "ordered") continue;
			const sources = rule.sources.filter((value) => !isStale(value));
			if (sources.length === rule.sources.length) continue;
			routingOverrides[modelId] = { ...rule, sources };
			dirty = true;
		}
	}
	return dirty;
}

/** Internal mutable holder. */
const _cache: { current: NarraForkSettings | null } = { current: null };

let settingsRevision = 0;
/** 上次从磁盘加载（或写回）时，管理器可能单独修改的那些字段。 */
let lastDiskManagerFields: ManagerOwnedFields = {};
const settingsChangeListeners = new Set<() => void>();

/** Subscribe to persisted settings after the runtime singleton has been updated. */
export function subscribeSettingsChanges(listener: () => void): () => void {
	settingsChangeListeners.add(listener);
	return () => settingsChangeListeners.delete(listener);
}

export function getSettingsRevision(): number {
	return settingsRevision;
}

/** Model-library writes change the same projections without touching settings.json. */
export function notifyModelLibraryChange(): void {
	settingsRevision++;
	for (const listener of settingsChangeListeners) listener();
}

/** Preserve the formerly shared Browser/WebFetch override once, on settings load. */
export function migrateBrowserProxy(settings: NarraForkSettings): boolean {
	if (settings.agent.browserProxy !== undefined) return false;
	// Persist even the inherited default so later WebFetch edits cannot be mistaken
	// for a legacy shared override on the next restart. Do not alias the objects.
	settings.agent.browserProxy = {
		...(settings.agent.webFetchPolicy?.proxy ?? { mode: "default" }),
	};
	return true;
}

export function normalizeSettingsProxyUrls(settings: NarraForkSettings): boolean {
	let changed = false;
	for (const proxy of [
		settings.proxy,
		settings.agent?.webFetchPolicy?.proxy,
		settings.agent?.browserProxy,
		settings.update?.proxy,
	]) {
		if (!proxy) continue;
		if (proxy.mode !== "custom") {
			if (proxy.url !== undefined) {
				delete proxy.url;
				changed = true;
			}
			continue;
		}
		const before = proxy.url;
		const after = normalizeProxyUrl(before);
		// Preserve unsupported legacy values: silently falling back to direct
		// would bypass an explicitly configured network boundary.
		if (before === after || (before && !after)) continue;
		proxy.url = after;
		changed = true;
	}
	return changed;
}

/**
 * Migrate the legacy per-provider proxy fields to the unified `settings.proxy`
 * policy. Runs once when `raw.proxy` is absent, then clears the old fields.
 *
 * Precedence for a custom URL: legacy WebFetch custom url →
 * codex.proxy → first Anthropic provider's proxy. When no URL is found, the
 * mode defaults to "direct" (no proxy) unless the legacy WebFetch mode was
 * explicitly "system" (follow the OS/env proxy), which is preserved.
 */
export function migrateGlobalProxy(
	settings: NarraForkSettings,
	raw: Record<string, unknown>,
): boolean {
	const rawHasProxy =
		raw.proxy && typeof raw.proxy === "object" && !Array.isArray(raw.proxy) && "mode" in raw.proxy;

	// reading deprecated fields from raw for migration
	const r = raw as any;
	const legacyWebFetch = r.agent?.webFetchPolicy?.proxy as
		{ mode?: string; url?: string } | undefined;
	const legacyCodex = r.codex?.proxy as string | undefined;
	const legacyAnthropic = (Array.isArray(r.anthropicProviders) ? r.anthropicProviders : []).find(
		(p: { proxy?: string }) => p?.proxy,
	)?.proxy as string | undefined;
	const legacyCustomApi = (Array.isArray(r.customApiProviders) ? r.customApiProviders : []).find(
		(p: { proxy?: string }) => p?.proxy,
	)?.proxy as string | undefined;

	// mutating deprecated fields on merged settings
	const s = settings as any;

	let changed = false;

	if (!rawHasProxy) {
		const customUrl = normalizeProxyUrl(
			(legacyWebFetch?.mode === "custom" ? legacyWebFetch.url : undefined) ||
				legacyCodex ||
				legacyAnthropic ||
				legacyCustomApi,
		);
		if (customUrl) {
			settings.proxy = { mode: "custom", url: customUrl };
		} else if (legacyWebFetch?.mode === "system") {
			settings.proxy = { mode: "system" };
		} else {
			settings.proxy = { mode: "direct" };
		}
		changed = true;
	}

	// Clear ONLY the legacy string-form per-location proxy fields. The new
	// per-location ProxyOverride is an object ({ mode, url }); never delete it.
	// probing deprecated field shape
	const isLegacyStringProxy = (obj: any): boolean => typeof obj?.proxy === "string";
	if (s.codex && isLegacyStringProxy(s.codex)) {
		delete s.codex.proxy;
		changed = true;
	}
	if (s.agent?.webFetchPolicy && typeof s.agent.webFetchPolicy.proxy === "string") {
		delete s.agent.webFetchPolicy.proxy;
		changed = true;
	}
	for (const provider of settings.anthropicProviders ?? []) {
		if (isLegacyStringProxy(provider)) {
			// deleting deprecated field
			delete (provider as any).proxy;
			changed = true;
		}
	}
	for (const provider of settings.customApiProviders ?? []) {
		if (isLegacyStringProxy(provider)) {
			// deleting deprecated field
			delete (provider as any).proxy;
			changed = true;
		}
	}

	return changed;
}

function hasLegacyAggregations({ agent, search }: NarraForkSettings): boolean {
	const retired = (value: unknown) => typeof value === "string" && isAggregationValue(value);
	return (
		"modelAggregations" in agent ||
		[
			agent.defaultModel,
			agent.summaryModel,
			agent.translationModel,
			agent.promptOptimizeModel,
		].some(retired) ||
		Object.values(agent.subagentModels ?? {}).some(retired) ||
		Object.values(agent.subagentAllowedModels ?? {}).some(
			(pool) => Array.isArray(pool) && pool.some(retired),
		) ||
		Object.values(agent.subagentModelReasoningEfforts ?? {}).some((pool) =>
			Object.keys(pool ?? {}).some(retired),
		) ||
		agent.hiddenModels?.some(retired) ||
		agent.customModels?.some((entry) => retired(entry.value)) ||
		Object.keys(agent.modelProtocols ?? {}).some(retired) ||
		Object.keys(agent.modelProtocolOverrides ?? {}).some(retired) ||
		!!search?.channels?.some((channel) => retired(channel.model))
	);
}

export function saveSettings(newSettings: NarraForkSettings): void {
	if (!isMainThread) throw new Error("settings.json is written only by the server's main thread");
	// Prefix recovery may still have to save an existing pre-migration document.
	if (
		_cache.current &&
		hasLegacyAggregations(newSettings) &&
		!hasLegacyAggregations(_cache.current)
	)
		throw new ValidationError("Legacy aggregations are retired. Select a model or source instead.");
	// Reject malformed policies before changing the singleton or any credential/config file.
	const storageRetention = loadStorageRetentionSettings(newSettings.storageRetention);
	const tableRetention = loadTableRetentionSettings(newSettings.tableRetention);
	if (newSettings.agent.modelRouting !== undefined)
		modelRoutingSettingsSchema.parse(newSettings.agent.modelRouting);
	if (newSettings.agent.modelRoutingGrants !== undefined)
		routingGrantsSchema.parse(newSettings.agent.modelRoutingGrants);
	stripObsoleteSettingsKeys(newSettings as unknown as Record<string, unknown>);
	normalizeCustomApiProviderSettings(newSettings);
	syncProviderKeys(newSettings);
	hydrateProviderKeys(newSettings);
	normalizeSettingsProxyUrls(newSettings);
	normalizeSearchSettings(newSettings);
	const searchSecrets = getSearchHeaderSecrets();
	searchSecrets.sync(newSettings);
	searchSecrets.hydrate(newSettings);
	normalizeMcpServerIds(newSettings);
	initializeTokenDanceModelCollection(newSettings);
	keepModelCatalogSettings(newSettings);
	mkdirSync(narraforkDir, { recursive: true, mode: 0o700 });
	if (process.platform !== "win32") chmodSync(narraforkDir, 0o700);
	withSettingsFileLock(narraforkDir, () => {
		newSettings.speech = loadSpeechSettings(newSettings.speech);
		newSettings.storageRetention = storageRetention;
		newSettings.tableRetention = tableRetention;
		let disk: unknown = {};
		if (existsSync(settingsPath)) {
			try {
				disk = Bun.JSONC.parse(readFileSync(settingsPath, "utf-8"));
			} catch {
				disk = {};
			}
		}
		preserveExternalManagerFields(newSettings, readManagerOwnedFields(disk), lastDiskManagerFields);
		const tempPath = `${settingsPath}.${process.pid}.${Date.now()}.tmp`;
		try {
			const text = JSON.stringify(searchSecrets.without(withoutProviderKeys(newSettings)), null, 2);
			writeFileSync(tempPath, text, { mode: 0o600 });
			renameSync(tempPath, settingsPath);
			lastSettingsText = text;
		} catch (error) {
			rmSync(tempPath, { force: true });
			throw error;
		}
		lastDiskManagerFields = managerFieldsFromSettings(newSettings);
	});
	if (_cache.current) pruneProviderKeys(_cache.current, newSettings);
	searchSecrets.prune(newSettings);
	settingsRevision++;
	if (_cache.current) {
		stripObsoleteSettingsKeys(_cache.current as unknown as Record<string, unknown>);
		for (const key of Object.keys(_cache.current) as Array<keyof NarraForkSettings>) {
			if (!Object.hasOwn(newSettings, key)) {
				// dynamic JSON structure
				delete (_cache.current as any)[key];
			}
		}
		for (const key of Object.keys(newSettings) as Array<keyof NarraForkSettings>) {
			// dynamic JSON structure
			(_cache.current as any)[key] = newSettings[key];
		}
	}
	for (const listener of settingsChangeListeners) listener();
}

export const settings: NarraForkSettings = loadSettings();
_cache.current = settings;
// Credential files follow `secrets.encrypt`; a change rewrites them in the new form.
settingsChangeListeners.add(() => changeSecretEncryption(settings.secrets?.encrypt !== false));
// Keys added, removed or reordered outside settings (the key list UI) refresh the projection.
getProviderKeyStore().onChange(() => hydrateProviderKeys(settings));
// Bind settings to provider module so it can access the singleton
_bindSettings(settings);
_bindClaudeCliVersionReader(() => settings.clientFingerprint?.claudeCliVersion);
bindModelCatalogSettings(settings, () => saveSettings(settings));
bindDiskSafetySettings(() => settings.diskSafety);
// The hourly catalog check downloads and may write catalog files and settings.json. It belongs
// to the server's own thread only: a worker that ever loads this module must not run it.
if (process.env.NODE_ENV !== "test" && isMainThread) startModelCatalogDailyCheck();

/** Returns a copy of the default settings (for reset / comparison). */
export function getDefaults(): NarraForkSettings {
	return structuredClone(DEFAULTS);
}
