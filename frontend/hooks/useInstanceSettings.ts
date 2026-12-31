import { notifications } from "@mantine/notifications";
import { DEFAULT_BRAND_ICON_COLOR } from "@shared/branding";
import { DEFAULT_COMPACT_RETRY_LIMIT, normalizeCompactRetryLimit } from "@shared/compact-settings";
import { cloneDefaultContextThresholds } from "@shared/context-thresholds";
import { type CustomDangerRule, normalizeCustomDangerRule } from "@shared/custom-danger-rules";
import {
	FOLLOW_SUMMARY_MODEL,
	formatModelSelection,
	parseModelSelection,
	UNAVAILABLE_MODEL_PREFIX,
} from "@shared/model-selection";
import {
	DEFAULT_RECORDING_REQUEST_BYTES,
	DEFAULT_RECORDING_RESPONSE_BYTES,
	type RecordingSettings,
	type RequestEvidenceAutoPin,
} from "@shared/request-recording";
import type {
	SubagentAllowedModels,
	SubagentModelReasoningEfforts,
} from "@shared/subagent-model-policy";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { ensurePrefix } from "../components/providers/types";
import { api } from "../lib/api";
import type {
	ApiEntity,
	CommandBlacklistRuleInput,
	CommandWhitelistRuleInput,
	DirectoryBlacklistRuleInput,
	DirectoryWhitelistRuleInput,
} from "../lib/api/types";
import { normalizeRuleTargetSelector } from "../lib/api/types";
import { reportMutationError } from "../lib/query-client";
import { settingsRejectionMessage } from "../lib/settings-rejection";
import { DEFAULT_GITHUB_REPOSITORY, type UpdateSource } from "../lib/update-source";
import { normalizeUrlProtocol } from "../lib/url";
import { PROJECT_DIR_STATUS_QUERY_KEY } from "./useProjectDirStatus";

export type DefaultNarratorVisibility = "auto" | "private" | "public";
export type DefaultNarratorWriteAudience = "auto" | "owner" | "project" | "public";
export type DangerReflectionLevel = "off" | "light" | "standard" | "strict";
export type AutoContinuationMode = "always" | "blockStop" | "protectedOnly" | "off";

export interface InstanceSettingsState {
	// Server
	port: number;
	host: string;
	openBrowser: string;
	projectDir: string;
	// TLS
	tlsEnabled: boolean;
	tlsAutoReissue: boolean;
	tlsCertFile: string;
	tlsKeyFile: string;
	tlsPassphrase: string;
	tlsCaFile: string;
	// Credential files (codex-credentials.json …) encrypted at rest
	encryptSecrets: boolean;
	// Update
	updateSource: UpdateSource;
	updateGithubRepository: string;
	updateServerUrl: string;
	updateChannel: "stable" | "beta";
	// Branding — empty name means "use the NarraFork default".
	brandName: string;
	brandIconColor: string;
	// Agent / Models
	defaultModel: string;
	hiddenModels: string[];
	permissionMode: string;
	summaryModel: string;
	translationModel: string;
	promptOptimizeModel: string;
	promptOptimizeContextMaxMessages: number;
	maxTurns: number;
	subagentExploreModel: string;
	subagentPlanModel: string;
	subagentSearchModel: string;
	subagentReviewModel: string;
	subagentAllowedModels: SubagentAllowedModels;
	subagentModelReasoningEfforts: SubagentModelReasoningEfforts;
	legacyEncoding: boolean;
	freshShellEnv: boolean;
	translateReasoning: boolean;
	ringEnabled: boolean;
	ringRequestBytes: number;
	ringResponseBytes: number;
	autoPin: RequestEvidenceAutoPin;
	defaultNarratorVisibility: DefaultNarratorVisibility;
	defaultNarratorWriteAudience: DefaultNarratorWriteAudience;
	defaultStartInPlanMode: boolean;
	defaultRelaxedPlan: boolean;
	planModeAllowInlinePlan: boolean;
	permissionRuleAutoApprove: boolean;
	computerUseEnabled: boolean;
	computerUseBinaryPath: string;
	planReflectionAutoApprove: boolean;
	planReflectionAllowAutoCompact: boolean;
	questionReflectionEnabled: boolean;
	questionReflectionTimeoutMs: number;
	dangerReflectionLevel: DangerReflectionLevel;
	dangerReflectionRules: CustomDangerRule[];
	dangerSkipReadOnlyConfirmations: boolean;
	autoContinuationMode: AutoContinuationMode;
	/** The file outline replaces Dynamic Spec (`outline.replaceSpec`). */
	outlineReplacesSpec: boolean;
	maxTransientRetries: number;
	maxToolCallsPerResponse: number;
	silentToolCallThreshold: number;
	pipelineUnusedToolCallThreshold: number;
	behaviorFenceInterval: number;
	tasksReminderInterval: number;
	remindEmptyTasks: boolean;
	behaviorFenceAttachTasks: boolean;
	retryBackoffCeilMs: number;
	firstTokenTimeoutMs: number;
	customRetryRules: Array<{
		id: string;
		match?: "error" | "output";
		domain?: string;
		statusCode?: number;
		keyword?: string;
		enabled?: boolean;
		note?: string;
	}>;
	contextThresholds: {
		standard: { compactStart: number };
		large: { compactStart: number };
	};
	autoCompactKeepPairs: number;
	compactMaxRetries: number;
	compactUsePrimaryModel: boolean;
	codeMode: boolean;
	queueDuringCompaction: boolean;
	liveCompactEnabled: boolean;
	liveCompactLocalCut: boolean;
	liveCompactStageFold: boolean;
	liveCompactPreset: string;
	liveCompactIngressMinTokens: number;
	liveCompactMinTokens: number;
	liveCompactKeepRounds: number;
	liveCompactMaxRewriteRatio: number;
	liveCompactMinResultTokens: number;
	agentDefaultReasoningEffort: string;
	/** Models excluded from receiving a reasoning-effort hint. */
	reasoningEffortBlocklist: Array<{ pattern: string; enabled?: boolean }>;
	globalWhitelistDirs: DirectoryWhitelistRuleInput[];
	globalBlacklistDirs: DirectoryBlacklistRuleInput[];
	globalCommandWhitelist: CommandWhitelistRuleInput[];
	globalCommandBlacklist: CommandBlacklistRuleInput[];
}

type Setters = {
	[K in keyof InstanceSettingsState as `set${Capitalize<K>}`]: (
		v: InstanceSettingsState[K],
	) => void;
};

export interface UseInstanceSettingsReturn extends InstanceSettingsState, Setters {
	isDirty: boolean;
	isLoading: boolean;
	isSaving: boolean;
	initialized: boolean;
	settings: ReturnType<typeof api.getSettings> extends Promise<infer T> ? T : unknown;
	/** 保存成功（或没有需要保存的内容）时为 true。 */
	save: () => Promise<boolean>;
	discard: () => void;
	/** 记下服务端已经另行保存的字段（例如签发证书后的路径），不算未保存的更改。 */
	acceptSaved: (fields: Partial<InstanceSettingsState>) => void;
	highlight: boolean;
}

function normalizeSharedRules<
	T extends { selector: ReturnType<typeof normalizeRuleTargetSelector> },
>(rules: Array<Record<string, unknown>> | undefined): T[] {
	return (rules ?? []).map((rule) => ({
		...rule,
		selector: normalizeRuleTargetSelector(rule),
	})) as T[];
}

/** Older servers/configurations omit these fields; zero and false are explicit settings. */
export function readRequestRecordingSettings(
	evidence?: Partial<RecordingSettings>,
): RecordingSettings {
	return {
		ringEnabled: evidence?.ringEnabled ?? true,
		ringRequestBytes: evidence?.ringRequestBytes ?? DEFAULT_RECORDING_REQUEST_BYTES,
		ringResponseBytes: evidence?.ringResponseBytes ?? DEFAULT_RECORDING_RESPONSE_BYTES,
		autoPin: evidence?.autoPin ?? "off",
	};
}

/** Keep empty and unavailable selections distinct from an absent field. Only bare legacy
 * model names need a provider prefix; the shared decoder also heals prefixed sentinels. */
export function normalizeSettingsModelRef(value: string | null | undefined, fallback = ""): string {
	const stored = (value ?? fallback).trim();
	const selection = parseModelSelection(stored);
	if (!selection) return stored;
	return selection.kind === "legacy" ? ensurePrefix(stored) : formatModelSelection(selection);
}

/** Only submit edits. Nested fields replace the whole map, so preserve a migrated
 * restriction in its original slot, never drop it or accept it as a new selection. */
function modelSettingsPatch(state: InstanceSettingsState, saved: InstanceSettingsState) {
	const patch: Record<string, unknown> = {};
	for (const key of [
		"defaultModel",
		"summaryModel",
		"translationModel",
		"promptOptimizeModel",
	] as const) {
		if (state[key] === saved[key]) continue;
		if (state[key] && !parseModelSelection(state[key])) return null;
		patch[key] = state[key];
	}
	const subagentModels = (s: InstanceSettingsState) => ({
		explore: s.subagentExploreModel,
		plan: s.subagentPlanModel,
		search: s.subagentSearchModel,
		review: s.subagentReviewModel,
	});
	const roles = subagentModels(state);
	const previous = subagentModels(saved);
	if (JSON.stringify(roles) !== JSON.stringify(previous)) {
		for (const key of Object.keys(roles) as (keyof typeof roles)[]) {
			const value = roles[key];
			if (!value || parseModelSelection(value)) continue;
			if (!value.startsWith(UNAVAILABLE_MODEL_PREFIX) || value !== previous[key]) return null;
		}
		patch.subagentModels = roles;
	}
	const pools = state.subagentAllowedModels;
	if (JSON.stringify(pools) !== JSON.stringify(saved.subagentAllowedModels)) {
		for (const key of Object.keys(pools) as (keyof typeof pools)[]) {
			for (const value of pools[key] ?? []) {
				if (parseModelSelection(value)) continue;
				if (
					!value.startsWith(UNAVAILABLE_MODEL_PREFIX) ||
					!saved.subagentAllowedModels[key]?.includes(value)
				)
					return null;
			}
		}
		patch.subagentAllowedModels = pools;
	}
	const efforts = state.subagentModelReasoningEfforts;
	if (JSON.stringify(efforts) !== JSON.stringify(saved.subagentModelReasoningEfforts)) {
		for (const levels of Object.values(efforts)) {
			if (Object.keys(levels).some((value) => !parseModelSelection(value))) return null;
		}
		patch.subagentModelReasoningEfforts = efforts;
	}
	if (JSON.stringify(state.hiddenModels) !== JSON.stringify(saved.hiddenModels)) {
		if (state.hiddenModels.some((value) => !parseModelSelection(value))) return null;
		patch.hiddenModels = state.hiddenModels;
	}
	return patch;
}

/** The subset of `agent` settings the form holds as model references. */
interface AgentModelRefSettings {
	defaultModel?: string;
	summaryModel?: string;
	translationModel?: string;
	promptOptimizeModel?: string;
	subagentModels?: Partial<Record<"explore" | "plan" | "search" | "review", string>>;
}

/**
 * Build every model-reference field of the settings form.
 *
 * Kept as one exported function so the mapping stays directly testable: a role
 * that silently loses its sentinel only shows up as an empty Select after a
 * reload, which is exactly the failure this mapping exists to prevent.
 */
export function readInstanceModelRefs(agent?: AgentModelRefSettings) {
	return {
		defaultModel: normalizeSettingsModelRef(agent?.defaultModel),
		summaryModel: normalizeSettingsModelRef(agent?.summaryModel),
		translationModel: normalizeSettingsModelRef(agent?.translationModel, FOLLOW_SUMMARY_MODEL),
		promptOptimizeModel: normalizeSettingsModelRef(
			agent?.promptOptimizeModel,
			FOLLOW_SUMMARY_MODEL,
		),
		subagentExploreModel: normalizeSettingsModelRef(agent?.subagentModels?.explore),
		subagentPlanModel: normalizeSettingsModelRef(agent?.subagentModels?.plan),
		subagentSearchModel: normalizeSettingsModelRef(agent?.subagentModels?.search),
		subagentReviewModel: normalizeSettingsModelRef(agent?.subagentModels?.review),
	};
}

function normalizeDangerReflectionRules(rules: CustomDangerRule[] | undefined): CustomDangerRule[] {
	return (rules ?? []).map((rule) => normalizeCustomDangerRule({ ...rule }));
}

/** 服务端整份替换、又能在别处增删的规则列表。 */
const RULE_LIST_FIELDS = [
	"customRetryRules",
	"dangerReflectionRules",
	"globalWhitelistDirs",
	"globalBlacklistDirs",
	"globalCommandWhitelist",
	"globalCommandBlacklist",
] as const satisfies readonly (keyof InstanceSettingsState)[];

function sameValue(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

/** 有 id 的规则按 id 对应；没有的按目录或命令加适用范围。完全相同的多条按出现次序区分。 */
function keyedRules<T extends object>(rules: readonly T[]): Array<[string, T]> {
	const seen = new Map<string, number>();
	return rules.map((rule) => {
		const { id, path, pattern, selector } = rule as {
			id?: string;
			path?: string;
			pattern?: string;
			selector?: unknown;
		};
		const identity = id ?? JSON.stringify([path ?? pattern, selector]);
		const occurrence = seen.get(identity) ?? 0;
		seen.set(identity, occurrence + 1);
		return [`${identity}#${occurrence}`, rule];
	});
}

/**
 * 把本标签页相对基线的增删改，叠加到服务端最新的规则列表上。
 *
 * 服务端整份替换这些数组；别处在我们加载之后新增的规则不在本地列表里，直接提交本地列表就会
 * 把它们抹掉。这里三方合并：本地删的删、改的改、加的加，其余以服务端为准。
 */
export function mergeRuleLists<T extends object>(
	base: readonly T[],
	local: readonly T[],
	latest: readonly T[],
): T[] {
	const baseByKey = new Map(keyedRules(base));
	const localRules = keyedRules(local);
	const localByKey = new Map(localRules);
	const latestRules = keyedRules(latest);
	const latestKeys = new Set(latestRules.map(([key]) => key));
	const changed = (key: string, rule: T) => !sameValue(rule, baseByKey.get(key));
	return [
		...latestRules
			.filter(([key]) => !baseByKey.has(key) || localByKey.has(key))
			.map(([key, rule]) => {
				const mine = localByKey.get(key);
				return mine && changed(key, mine) ? mine : rule;
			}),
		...localRules
			.filter(([key, rule]) => !latestKeys.has(key) && changed(key, rule))
			.map(([, rule]) => rule),
	];
}

/**
 * 服务端的值更新后重算草稿：没动过的字段采用最新值，动过的保留草稿，规则列表逐条合并。
 * 返回值以 `latest` 为新基线。
 */
export function rebaseInstanceSettings(
	draft: InstanceSettingsState,
	base: InstanceSettingsState,
	latest: InstanceSettingsState,
): InstanceSettingsState {
	const next = { ...latest };
	for (const key of Object.keys(latest) as (keyof InstanceSettingsState)[]) {
		if (sameValue(draft[key], base[key])) continue;
		const merged = (RULE_LIST_FIELDS as readonly string[]).includes(key)
			? mergeRuleLists(base[key] as object[], draft[key] as object[], latest[key] as object[])
			: draft[key];
		Object.assign(next, { [key]: merged });
	}
	return next;
}

function makeDefaults(): InstanceSettingsState {
	return {
		port: 7778,
		host: "localhost",
		openBrowser: "app",
		projectDir: "",
		tlsEnabled: false,
		tlsAutoReissue: true,
		tlsCertFile: "",
		tlsKeyFile: "",
		tlsPassphrase: "",
		tlsCaFile: "",
		encryptSecrets: true,
		updateSource: "github",
		updateGithubRepository: DEFAULT_GITHUB_REPOSITORY,
		updateServerUrl: "",
		updateChannel: "stable",
		brandName: "",
		brandIconColor: DEFAULT_BRAND_ICON_COLOR,
		// Empty until the user picks one (see server defaults): no hardcoded
		// fallback, so an unconfigured instance never displays a model the user
		// never selected as if it were active.
		defaultModel: "",
		hiddenModels: [],
		permissionMode: "bypassPermissions",
		summaryModel: "",
		translationModel: "__summary__",
		promptOptimizeModel: "__summary__",
		promptOptimizeContextMaxMessages: 3,
		maxTurns: 1000,
		subagentExploreModel: "",
		subagentPlanModel: "",
		subagentSearchModel: "",
		subagentReviewModel: "",
		subagentAllowedModels: { explore: [], plan: [], general: [], search: [], review: [] },
		subagentModelReasoningEfforts: {},
		legacyEncoding: false,
		freshShellEnv: false,
		translateReasoning: false,
		...readRequestRecordingSettings(),
		defaultNarratorVisibility: "auto",
		defaultNarratorWriteAudience: "auto",
		defaultStartInPlanMode: false,
		defaultRelaxedPlan: false,
		planModeAllowInlinePlan: true,
		permissionRuleAutoApprove: false,
		computerUseEnabled: false,
		computerUseBinaryPath: "",
		planReflectionAutoApprove: false,
		planReflectionAllowAutoCompact: false,
		questionReflectionEnabled: false,
		questionReflectionTimeoutMs: 300000,
		dangerReflectionLevel: "standard",
		dangerReflectionRules: [],
		dangerSkipReadOnlyConfirmations: false,
		autoContinuationMode: "protectedOnly",
		outlineReplacesSpec: false,
		maxTransientRetries: 10,
		maxToolCallsPerResponse: 32,
		silentToolCallThreshold: 50,
		pipelineUnusedToolCallThreshold: 10,
		behaviorFenceInterval: -1,
		tasksReminderInterval: 15,
		remindEmptyTasks: true,
		behaviorFenceAttachTasks: true,
		retryBackoffCeilMs: 20000,
		firstTokenTimeoutMs: 300000,
		customRetryRules: [],
		contextThresholds: cloneDefaultContextThresholds(),
		autoCompactKeepPairs: 2,
		compactMaxRetries: DEFAULT_COMPACT_RETRY_LIMIT,
		compactUsePrimaryModel: false,
		codeMode: false,
		queueDuringCompaction: true,
		liveCompactEnabled: false,
		liveCompactLocalCut: true,
		liveCompactStageFold: true,
		liveCompactPreset: "latest",
		liveCompactIngressMinTokens: 0,
		liveCompactMinTokens: 0,
		liveCompactKeepRounds: 3,
		liveCompactMaxRewriteRatio: 8,
		liveCompactMinResultTokens: 1000,
		agentDefaultReasoningEffort: "",
		reasoningEffortBlocklist: [],
		globalWhitelistDirs: [],
		globalBlacklistDirs: [],
		globalCommandWhitelist: [],
		globalCommandBlacklist: [],
	};
}

/** 把 GET/PATCH /api/settings 的响应读成表单的值；初始化、刷新基线和保存后都用它。 */
export function readInstanceSettings(settings: ApiEntity): InstanceSettingsState {
	return {
		port: settings.server?.port ?? 7778,
		host: settings.server?.host ?? "localhost",
		openBrowser: settings.server?.openBrowser ?? "app",
		projectDir: settings.paths?.defaultProjectDir ?? "",
		tlsEnabled: settings.server?.tls?.enabled ?? false,
		tlsAutoReissue: settings.server?.tls?.autoReissue ?? true,
		tlsCertFile: settings.server?.tls?.certFile ?? "",
		tlsKeyFile: settings.server?.tls?.keyFile ?? "",
		tlsPassphrase: "",
		tlsCaFile: settings.server?.tls?.caFile ?? "",
		encryptSecrets: settings.secrets?.encrypt !== false,
		updateSource: settings.update?.source ?? "github",
		updateGithubRepository: settings.update?.githubRepository ?? DEFAULT_GITHUB_REPOSITORY,
		updateServerUrl: settings.update?.serverUrl ?? "",
		updateChannel: settings.update?.channel ?? "stable",
		brandName: settings.branding?.name ?? "",
		brandIconColor: settings.branding?.iconColor ?? DEFAULT_BRAND_ICON_COLOR,
		...readInstanceModelRefs(settings.agent),
		hiddenModels: settings.agent?.hiddenModels ?? [],
		permissionMode: settings.agent?.defaultPermissionMode ?? "default",
		defaultNarratorVisibility: settings.agent?.defaultNarratorVisibility ?? "auto",
		defaultNarratorWriteAudience: settings.agent?.defaultNarratorWriteAudience ?? "auto",
		defaultStartInPlanMode: settings.agent?.defaultStartInPlanMode ?? false,
		promptOptimizeContextMaxMessages: settings.agent?.promptOptimizeContextMaxMessages ?? 3,
		maxTurns: settings.agent?.maxTurns ?? 1000,
		subagentAllowedModels: {
			explore: settings.agent?.subagentAllowedModels?.explore ?? [],
			plan: settings.agent?.subagentAllowedModels?.plan ?? [],
			general: settings.agent?.subagentAllowedModels?.general ?? [],
			search: settings.agent?.subagentAllowedModels?.search ?? [],
			review: settings.agent?.subagentAllowedModels?.review ?? [],
		},
		subagentModelReasoningEfforts: settings.agent?.subagentModelReasoningEfforts ?? {},
		legacyEncoding: settings.agent?.legacyEncoding ?? false,
		freshShellEnv: settings.agent?.freshShellEnv ?? false,
		translateReasoning: settings.agent?.translateReasoning ?? false,
		...readRequestRecordingSettings(settings.requestEvidence),
		defaultRelaxedPlan: settings.agent?.defaultRelaxedPlan ?? false,
		planModeAllowInlinePlan: settings.agent?.planModeAllowInlinePlan ?? true,
		permissionRuleAutoApprove: settings.agent?.permissionRuleAutoApprove ?? false,
		computerUseEnabled: settings.agent?.computerUse?.enabled ?? false,
		computerUseBinaryPath: settings.agent?.computerUse?.binaryPath ?? "",
		planReflectionAutoApprove: settings.agent?.planReflectionAutoApprove ?? false,
		planReflectionAllowAutoCompact: settings.agent?.planReflectionAllowAutoCompact ?? false,
		questionReflectionEnabled: settings.agent?.questionReflectionEnabled ?? false,
		questionReflectionTimeoutMs: settings.agent?.questionReflectionTimeoutMs ?? 300000,
		dangerReflectionLevel:
			(settings.agent?.dangerReflectionLevel as DangerReflectionLevel | undefined) ??
			(settings.agent?.dangerReflectionEnabled === false ? "off" : "standard"),
		dangerReflectionRules: normalizeDangerReflectionRules(settings.agent?.dangerReflectionRules),
		dangerSkipReadOnlyConfirmations: settings.agent?.dangerSkipReadOnlyConfirmations ?? false,
		autoContinuationMode:
			(settings.agent?.autoContinuationMode as AutoContinuationMode | undefined) ?? "protectedOnly",
		outlineReplacesSpec: settings.outline?.replaceSpec ?? false,
		maxTransientRetries: settings.agent?.maxTransientRetries ?? 10,
		maxToolCallsPerResponse: settings.agent?.maxToolCallsPerResponse ?? 32,
		silentToolCallThreshold: settings.agent?.silentToolCallThreshold ?? 50,
		pipelineUnusedToolCallThreshold: settings.agent?.pipelineUnusedToolCallThreshold ?? 10,
		behaviorFenceInterval: settings.agent?.behaviorFenceInterval ?? -1,
		tasksReminderInterval: settings.agent?.tasksReminderInterval ?? 15,
		remindEmptyTasks: settings.agent?.remindEmptyTasks ?? true,
		behaviorFenceAttachTasks: settings.agent?.behaviorFenceAttachTasks ?? true,
		retryBackoffCeilMs: settings.agent?.retryBackoffCeilMs ?? 20000,
		firstTokenTimeoutMs: settings.agent?.firstTokenTimeoutMs ?? 300000,
		customRetryRules: settings.agent?.customRetryRules ?? [],
		contextThresholds: settings.agent?.contextThresholds ?? cloneDefaultContextThresholds(),
		autoCompactKeepPairs: settings.agent?.autoCompactKeepPairs ?? 2,
		compactMaxRetries: normalizeCompactRetryLimit(settings.agent?.compactMaxRetries),
		compactUsePrimaryModel: settings.agent?.compactUsePrimaryModel ?? false,
		codeMode: settings.agent?.codeMode ?? false,
		queueDuringCompaction: settings.agent?.queueDuringCompaction ?? true,
		liveCompactEnabled: settings.agent?.liveCompact?.enabled ?? false,
		liveCompactLocalCut: settings.agent?.liveCompact?.localCut ?? true,
		liveCompactStageFold: settings.agent?.liveCompact?.stageFold ?? true,
		liveCompactPreset: settings.agent?.liveCompact?.preset ?? "latest",
		liveCompactIngressMinTokens: settings.agent?.liveCompact?.ingressMinTokens ?? 0,
		liveCompactMinTokens: settings.agent?.liveCompact?.minTokens ?? 0,
		liveCompactKeepRounds: settings.agent?.liveCompact?.keepRounds ?? 3,
		liveCompactMaxRewriteRatio: settings.agent?.liveCompact?.maxRewriteRatio ?? 8,
		liveCompactMinResultTokens: settings.agent?.liveCompact?.minResultTokens ?? 1000,
		agentDefaultReasoningEffort: settings.agent?.defaultReasoningEffort ?? "",
		reasoningEffortBlocklist: settings.agent?.reasoningEffortBlocklist ?? [],
		globalWhitelistDirs: normalizeSharedRules<DirectoryWhitelistRuleInput>(
			settings.agent?.whitelistDirs,
		),
		globalBlacklistDirs: normalizeSharedRules<DirectoryBlacklistRuleInput>(
			settings.agent?.blacklistDirs,
		),
		globalCommandWhitelist: normalizeSharedRules<CommandWhitelistRuleInput>(
			settings.agent?.commandWhitelist,
		),
		globalCommandBlacklist: normalizeSharedRules<CommandBlacklistRuleInput>(
			settings.agent?.commandBlacklist,
		),
	};
}

/** 草稿对应的完整提交内容，不含模型字段（它们有自己的校验，见 modelSettingsPatch）。 */
function instanceSettingsBody(state: InstanceSettingsState) {
	return {
		server: {
			port: state.port,
			host: state.host,
			openBrowser: state.openBrowser,
			// The server replaces this block as a whole and keeps the stored passphrase when
			// none is sent, so any change here sends every other field along.
			tls: {
				enabled: state.tlsEnabled,
				autoReissue: state.tlsAutoReissue,
				certFile: state.tlsCertFile,
				keyFile: state.tlsKeyFile,
				...(state.tlsPassphrase && { passphrase: state.tlsPassphrase }),
				...(state.tlsCaFile && { caFile: state.tlsCaFile }),
			},
		},
		paths: { defaultProjectDir: state.projectDir },
		secrets: { encrypt: state.encryptSecrets },
		branding: {
			// "" means "clear it" for both fields: an omitted key would leave the old value.
			name: state.brandName.trim(),
			iconColor: state.brandIconColor === DEFAULT_BRAND_ICON_COLOR ? "" : state.brandIconColor,
		},
		agent: {
			defaultPermissionMode: state.permissionMode,
			promptOptimizeContextMaxMessages: state.promptOptimizeContextMaxMessages,
			maxTurns: state.maxTurns,
			legacyEncoding: state.legacyEncoding,
			freshShellEnv: state.freshShellEnv,
			translateReasoning: state.translateReasoning,
			defaultNarratorVisibility: state.defaultNarratorVisibility,
			defaultNarratorWriteAudience: state.defaultNarratorWriteAudience,
			defaultStartInPlanMode: state.defaultStartInPlanMode,
			defaultRelaxedPlan: state.defaultRelaxedPlan,
			planModeAllowInlinePlan: state.planModeAllowInlinePlan,
			permissionRuleAutoApprove: state.permissionRuleAutoApprove,
			computerUse: {
				enabled: state.computerUseEnabled,
				binaryPath: state.computerUseBinaryPath.trim(),
			},
			planReflectionAutoApprove: state.planReflectionAutoApprove,
			planReflectionAllowAutoCompact: state.planReflectionAllowAutoCompact,
			questionReflectionEnabled: state.questionReflectionEnabled,
			questionReflectionTimeoutMs: state.questionReflectionTimeoutMs,
			dangerReflectionLevel: state.dangerReflectionLevel,
			dangerReflectionRules: state.dangerReflectionRules,
			dangerSkipReadOnlyConfirmations: state.dangerSkipReadOnlyConfirmations,
			autoContinuationMode: state.autoContinuationMode,
			behaviorFenceInterval: state.behaviorFenceInterval,
			tasksReminderInterval: state.tasksReminderInterval,
			remindEmptyTasks: state.remindEmptyTasks,
			behaviorFenceAttachTasks: state.behaviorFenceAttachTasks,
			// "" is meaningful here ("auto"): the server drops the stored tier.
			defaultReasoningEffort: state.agentDefaultReasoningEffort,
			// Blank patterns are dropped so an empty row left in the editor
			// cannot become a rule that matches every model.
			reasoningEffortBlocklist: state.reasoningEffortBlocklist.filter((r) => r.pattern.trim()),
			maxTransientRetries: state.maxTransientRetries,
			maxToolCallsPerResponse: state.maxToolCallsPerResponse,
			silentToolCallThreshold: state.silentToolCallThreshold,
			pipelineUnusedToolCallThreshold:
				state.pipelineUnusedToolCallThreshold === 0 ? 1 : state.pipelineUnusedToolCallThreshold,
			retryBackoffCeilMs: state.retryBackoffCeilMs,
			firstTokenTimeoutMs: state.firstTokenTimeoutMs,
			customRetryRules: state.customRetryRules,
			contextThresholds: state.contextThresholds,
			autoCompactKeepPairs: state.autoCompactKeepPairs,
			compactMaxRetries: state.compactMaxRetries,
			compactUsePrimaryModel: state.compactUsePrimaryModel,
			codeMode: state.codeMode,
			queueDuringCompaction: state.queueDuringCompaction,
			liveCompact: {
				enabled: state.liveCompactEnabled,
				localCut: state.liveCompactLocalCut,
				stageFold: state.liveCompactStageFold,
				preset: state.liveCompactPreset,
				ingressMinTokens: state.liveCompactIngressMinTokens,
				minTokens: state.liveCompactMinTokens,
				keepRounds: state.liveCompactKeepRounds,
				maxRewriteRatio: state.liveCompactMaxRewriteRatio,
				minResultTokens: state.liveCompactMinResultTokens,
			},
			whitelistDirs: state.globalWhitelistDirs,
			blacklistDirs: state.globalBlacklistDirs,
			commandWhitelist: state.globalCommandWhitelist,
			commandBlacklist: state.globalCommandBlacklist,
		},
		outline: { replaceSpec: state.outlineReplacesSpec },
		requestEvidence: {
			ringEnabled: state.ringEnabled,
			ringRequestBytes: state.ringRequestBytes,
			ringResponseBytes: state.ringResponseBytes,
			autoPin: state.autoPin,
		},
		update: {
			source: state.updateSource,
			githubRepository: state.updateGithubRepository.trim(),
			// "" (not undefined) resets the server back to the built-in default.
			serverUrl: normalizeUrlProtocol(state.updateServerUrl) ?? "",
			channel: state.updateChannel,
		},
	};
}

function changedKeys(
	next: Record<string, unknown>,
	previous: Record<string, unknown>,
): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(next).filter(([key, value]) => !sameValue(value, previous[key])),
	);
}

/**
 * 草稿相对基线改过的内容，按服务端的合并方式组织：每个分区只含改过的键，没改过的分区不出现。
 * 服务端会整个替换的嵌套值（TLS、上下文阈值、规则列表等）任何一处改动都整个发送。
 * 选了不可用的模型时返回 null，不能保存。
 */
export function instanceSettingsPatch(
	draft: InstanceSettingsState,
	saved: InstanceSettingsState,
): Record<string, Record<string, unknown>> | null {
	const modelFields = modelSettingsPatch(draft, saved);
	if (!modelFields) return null;
	const next = instanceSettingsBody(draft);
	const previous = instanceSettingsBody(saved);
	const patch: Record<string, Record<string, unknown>> = {};
	for (const section of Object.keys(next) as (keyof typeof next)[]) {
		const changed = changedKeys(next[section], previous[section]);
		if (section === "agent") {
			Object.assign(changed, modelFields);
			// 开关和路径是两项独立的设置，服务端逐项合并。
			if (changed.computerUse)
				changed.computerUse = changedKeys(next.agent.computerUse, previous.agent.computerUse);
		}
		if (Object.keys(changed).length > 0) patch[section] = changed;
	}
	return patch;
}

/** 当前草稿与它对照的服务端值；两者总是一起更新。 */
interface InstanceSettingsForm {
	draft: InstanceSettingsState;
	base: InstanceSettingsState;
}

export function useInstanceSettings(): UseInstanceSettingsReturn {
	const { t } = useTranslation("settings");
	const { data: settings, isLoading } = useQuery({
		queryKey: ["settings"],
		queryFn: api.getSettings,
	});
	const qc = useQueryClient();
	const updateSettings = useMutation({
		mutationFn: api.updateSettings,
		onSuccess: async (data) => {
			// A read that started before this save must not land after it and bring old values back.
			await qc.cancelQueries({ queryKey: ["settings"], exact: true });
			// Use setQueryData to synchronously update the cache instead of
			// invalidateQueries which triggers cascading refetches.
			qc.setQueryData(["settings"], data);
			void qc.invalidateQueries({ queryKey: ["admin", "settings"] });
			void qc.invalidateQueries({ queryKey: ["settings-runtime"] });
			void qc.invalidateQueries({ queryKey: PROJECT_DIR_STATUS_QUERY_KEY });
			// Drop stale recommendations and cancel in-flight checks, not prepared binaries/status.
			void qc.resetQueries({ queryKey: ["update-check"] });
			void qc.invalidateQueries({ queryKey: ["update-check"], refetchType: "none" });
			// Branding is served by its own public endpoint with a long staleTime,
			// so the tab title / favicon / header would keep the previous values
			// until the next full page load without an explicit invalidation.
			void qc.invalidateQueries({ queryKey: ["branding"] });
		},
		onError: (error) => {
			const message = settingsRejectionMessage(error, t);
			if (message) notifications.show({ message, color: "red" });
			else reportMutationError(error);
		},
	});

	const [form, setFormState] = useState<InstanceSettingsForm>(() => {
		const defaults = makeDefaults();
		return { draft: defaults, base: defaults };
	});
	// 事件处理里要读到刚写入的值（失焦提交后紧接着点保存），所以同步记一份。
	const formRef = useRef(form);
	const setForm = useCallback((next: InstanceSettingsForm) => {
		formRef.current = next;
		setFormState(next);
	}, []);
	const [initialized, setInitialized] = useState(false);
	const [isSaving, setIsSaving] = useState(false);
	const savingRef = useRef(false);
	const [highlight, setHighlight] = useState(false);
	const prevDirty = useRef(false);

	// 其他页面、会话和标签页也会改这些设置：每次收到新值都更新基线，用户没动过的字段跟着更新。
	useEffect(() => {
		if (!settings) return;
		const latest = readInstanceSettings(settings);
		if (!initialized) {
			setForm({ draft: latest, base: latest });
			setInitialized(true);
			return;
		}
		const { draft, base } = formRef.current;
		if (sameValue(latest, base)) return;
		setForm({ draft: rebaseInstanceSettings(draft, base, latest), base: latest });
	}, [settings, initialized, setForm]);

	const isDirty = useMemo(
		() => initialized && !sameValue(form.draft, form.base),
		[initialized, form],
	);

	// Trigger highlight animation when transitioning from clean to dirty
	useEffect(() => {
		if (isDirty && !prevDirty.current) {
			setHighlight(true);
			const timer = setTimeout(() => setHighlight(false), 1500);
			return () => clearTimeout(timer);
		}
		prevDirty.current = isDirty;
	}, [isDirty]);

	const submit = async (): Promise<boolean> => {
		const { draft, base } = formRef.current;
		// 服务端按整份替换规则列表：改了就先取最新的来合并，免得抹掉别处刚加的规则。
		if (RULE_LIST_FIELDS.some((key) => !sameValue(draft[key], base[key]))) {
			const response = await api.getSettings().catch(() => null);
			if (response) {
				const latest = readInstanceSettings(response);
				const current = formRef.current;
				setForm({
					draft: rebaseInstanceSettings(current.draft, current.base, latest),
					base: latest,
				});
			}
		}
		const { draft: submitted, base: saved } = formRef.current;
		const patch = instanceSettingsPatch(submitted, saved);
		if (!patch) {
			notifications.show({ message: t("modelSettingsUnavailable"), color: "red" });
			return false;
		}
		if (
			patch.server?.tls &&
			submitted.tlsEnabled &&
			!(submitted.tlsCertFile.trim() && submitted.tlsKeyFile.trim())
		) {
			notifications.show({ message: t("tlsCertRequired"), color: "red" });
			return false;
		}
		if (Object.keys(patch).length === 0) {
			setForm({ draft: saved, base: saved });
			return true;
		}
		let data: ApiEntity;
		try {
			data = await updateSettings.mutateAsync(patch);
		} catch {
			// onError 已经提示过；草稿保留，改好可以再存。
			return false;
		}
		const latest = readInstanceSettings(data);
		setForm({
			draft: rebaseInstanceSettings(formRef.current.draft, submitted, latest),
			base: latest,
		});
		const resp = data as {
			serverRestarting?: boolean;
			manualRestartRequired?: boolean;
			newUrl?: string;
		};
		if (resp.serverRestarting && resp.newUrl) {
			setTimeout(() => {
				window.location.href = resp.newUrl as string;
			}, 1000);
		} else if (resp.manualRestartRequired) {
			notifications.show({
				message: t("serverRestartRequired"),
				color: "yellow",
			});
		}
		return true;
	};

	const save = async (): Promise<boolean> => {
		if (!initialized || savingRef.current) return false;
		savingRef.current = true;
		setIsSaving(true);
		try {
			return await submit();
		} finally {
			savingRef.current = false;
			setIsSaving(false);
		}
	};

	const discard = () => setForm({ draft: formRef.current.base, base: formRef.current.base });
	const acceptSaved = (fields: Partial<InstanceSettingsState>) =>
		setForm({
			draft: { ...formRef.current.draft, ...fields },
			base: { ...formRef.current.base, ...fields },
		});

	// Build setters dynamically
	const setters = useMemo(() => {
		const result: Record<string, (v: unknown) => void> = {};
		for (const key of Object.keys(makeDefaults())) {
			const setterName = `set${key.charAt(0).toUpperCase()}${key.slice(1)}`;
			result[setterName] = (v: unknown) =>
				setForm({ ...formRef.current, draft: { ...formRef.current.draft, [key]: v } });
		}
		return result;
	}, [setForm]);

	return {
		...form.draft,
		...setters,
		isDirty,
		isLoading,
		isSaving,
		initialized,
		settings,
		save,
		discard,
		acceptSaved,
		highlight,
	} as unknown as UseInstanceSettingsReturn;
}

// --- Context-based singleton for settings layout ---

const InstanceSettingsContext = createContext<UseInstanceSettingsReturn | null>(null);

export const InstanceSettingsProvider = InstanceSettingsContext.Provider;

/** The standalone provider manager may not be inside the settings layout. */
export function useOptionalInstanceSettings() {
	return useContext(InstanceSettingsContext);
}

/**
 * Consume the shared instance settings from the nearest Provider.
 * Must be called inside `<InstanceSettingsProvider>` (i.e. under the settings layout).
 */
export function useInstanceSettingsContext(): UseInstanceSettingsReturn {
	const ctx = useContext(InstanceSettingsContext);
	if (!ctx) {
		throw new Error("useInstanceSettingsContext must be used within InstanceSettingsProvider");
	}
	return ctx;
}
