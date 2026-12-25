import type { AppearanceValues } from "@shared/appearance-preferences";
import type { DataDirectorySecurityStatus } from "@shared/data-directory-security";
import type { ExecutorRoutesResponse } from "@shared/executor-routes";
import type { Locale } from "@shared/i18n-locales";
import type { ProviderReadiness } from "@shared/provider-readiness";
import type { SystemProxyStatus } from "@shared/proxy-settings";
import type {
	PersistedRecentTab,
	RecentTabFolderColor,
	RecentTabFolderIcon,
	RecentTabsMutationResult,
	RecentTabsPageResult,
	RecentTabsRuntimeResult,
	RecentTabsSection,
	RecentTabStateResult,
} from "@shared/recent-tabs";
import type { RuntimeSettings } from "@shared/settings-runtime";
import type { GitIdentity } from "./auth";
import {
	apiBase,
	ApiError,
	authorizedFetch,
	pickRequestOptions,
	readFetchError,
	request,
} from "./client";
import { parseContentDispositionFileName } from "./narrators";
import type { ApiEntity } from "./types";

/** The explicit lightweight UI projection: never add secrets, layouts or command bodies here. */
export interface UIPreferences {
	autoLoadOlderMessages: boolean;
	fastModeDefault: boolean;
	treatAsLocalAccess: boolean;
	language: Locale;
	wordWrapMarkdown: boolean;
	wordWrapCode: boolean;
	wordWrapDiff: boolean;
	replyInUserLanguage: boolean;
	showTokenUsage: boolean;
	showOutputStats: boolean;
	compactAuxiliaryContent: boolean;
	appearancePreferences: AppearanceValues;
	terminalTheme: string;
	terminalFontSize: number;
	narratorFontScalePercent: number;
	narratorLetterSpacingPercent: number;
	narratorLineHeightV2Percent: number;
	narratorParagraphScalePercent: number;
	recentTabsShowDirectory: boolean;
	addSubagentToRecentTabs: boolean;
	recentTabsGroupMode: "flat" | "directory";
	notifyOnDone: boolean;
	notifyOnWaiting: boolean;
	notifyPwaEnabled: boolean;
	notifySoundEnabled: boolean;
	notifySoundType: "builtin" | "custom";
	notifySoundBuiltin: string;
	notifySoundFileId: string | null;
	notifySoundVolume: number;
	notifySoundMaxConcurrent: number;
	notifyDingtalkEnabled: boolean;
	notifyFeishuEnabled: boolean;
	enterQueueMode: "turn" | "tool" | "interrupt";
	ctrlEnterQueueMode: "turn" | "tool" | "interrupt";
	/** Plain-text pastes longer than this become a text attachment; 0 disables it. */
	composerPasteAttachmentChars: number;
	setupWizardCompleted: boolean;
	navLayout: { items: Array<{ id: string; hidden?: boolean }> };
	narratorToolbarLayout: { items: Array<{ id: string }> };
	hiddenPluginOverlays: string[];
	gitIdentityContextMenu: boolean;
	gitIdentityCreateModal: boolean;
	gitIdentityFolderContextMenu: boolean;
}

export type UIPreferencesPatch = Partial<Omit<UIPreferences, "hiddenPluginOverlays">>;

export type SearchChannelKind = "native" | "nug-mcp" | "custom-api" | "subagent" | "plugin";

export interface SearchChannelConfig {
	id: string;
	kind: SearchChannelKind;
	enabled: boolean;
	providerId?: string;
	model?: string;
	reasoningEffort?: "none" | "low" | "medium" | "high" | "xhigh";
	maxTurns?: number;
	timeoutMs?: number;
}

export interface CustomSearchProviderConfig {
	id: string;
	name: string;
	disabled?: boolean;
	protocol: string;
	baseUrl: string;
	apiKey?: string;
	headers?: Record<string, string>;
	options?: Record<string, unknown>;
	timeoutMs?: number;
}

export interface RecentTabsPageResponse {
	items: PersistedRecentTab[];
	nextCursor?: string;
	hasMore: boolean;
	revision: number;
}

export type RecentTabsMutationResponse = RecentTabsMutationResult;
export type RecentTabUpsertInput = PersistedRecentTab & {
	updateOnly?: boolean;
	/** Pin (or unpin) in the same revision as the upsert; omitted keeps the stored pin. */
	pin?: boolean;
	/**
	 * Place the tab relative to an existing one in the SAME revision that creates it.
	 * Mutually exclusive. Only the single-tab endpoint is used with these; the batch
	 * endpoint accepts them too but no caller needs it yet.
	 */
	beforeKey?: string;
	afterKey?: string;
};

/**
 * Where a move lands. `folderId` changes folder membership in the same move: omitted =
 * unchanged, `null` = leave the folder, an id = join that folder (next to the anchor,
 * which must then be a member, or at its end when no anchor is given).
 */
export type RecentTabMoveTarget = (
	| { beforeKey: string }
	| { afterKey: string }
	| { position: "top" | "above_idle" }
	| { toIndex: number }
	| Record<never, never>
) & {
	folderId?: string | null;
	/** A top-level unit dragged across the pin divider takes this pinned state. */
	pinned?: boolean;
};

export interface RecentTabFolderPatch {
	title?: string;
	icon?: RecentTabFolderIcon | null;
	color?: RecentTabFolderColor | null;
}

export type ModelTestNetworkErrorCategory =
	| "http"
	| "dns"
	| "connection_refused"
	| "connection_reset"
	| "timeout"
	| "tls"
	| "proxy"
	| "aborted"
	| "network";

export interface ModelTestErrorDetails {
	name?: string;
	message: string;
	category?: ModelTestNetworkErrorCategory;
	code?: string;
	errno?: string | number;
	syscall?: string;
	path?: string;
	address?: string;
	port?: string | number;
	hostname?: string;
	status?: number;
	reason?: string;
	/** Response content-type, present when the upstream body was not the expected JSON. */
	contentType?: string;
	/** Final URL the body came from, after redirects. */
	responseUrl?: string;
	/** Redacted, bounded excerpt of a non-JSON response body (often an HTML error page). */
	bodyPreview?: string;
	bodyTruncated?: boolean;
	cause?: ModelTestErrorDetails;
}

export interface ModelTestRequestAttempt {
	sequence: number;
	url: string;
	method: string;
	route?: "direct" | "proxy";
	proxyUrl?: string;
	requestBodyBytes?: number;
	verbose?: boolean;
	durationMs?: number;
	outcome?: "success" | "http_error" | "network_error" | "aborted";
	category?: ModelTestNetworkErrorCategory;
	status?: number;
	statusText?: string;
	/** Present only when a redirect took the request somewhere other than `url`. */
	responseUrl?: string;
	responseHeaders?: Record<string, string>;
	error?: ModelTestErrorDetails;
}

export interface ModelTestDiagnostics {
	id: string;
	model: string;
	resolvedProvider: string;
	resolvedModel: string;
	createdAt: string;
	durationMs: number;
	runtime: {
		name: string;
		version: string;
		platform: string;
		arch: string;
	};
	verbose?: {
		enabled: boolean;
		destination: "server_stdout";
		includesSensitiveHeaders: boolean;
		redaction: "safe_allowlist";
	};
	requests: ModelTestRequestAttempt[];
	error?: ModelTestErrorDetails;
}

export interface ModelTestResponse {
	text: string;
	requestUrls?: { url: string; method: string }[];
	diagnostics?: ModelTestDiagnostics;
}

function runtimeRequestOptions(options?: object) {
	const picked = pickRequestOptions(options);
	return {
		...picked,
		maxResponseBytes: 8 * 1024,
		signal: picked.signal
			? AbortSignal.any([picked.signal, AbortSignal.timeout(15_000)])
			: AbortSignal.timeout(15_000),
	};
}

export const settingsApi = {
	getDataDirectorySecurity: (signal?: AbortSignal) =>
		request<DataDirectorySecurityStatus>("/settings/data-directory-security", { signal }),
	repairDataDirectorySecurity: () =>
		request<DataDirectorySecurityStatus>("/settings/data-directory-security/repair", {
			method: "POST",
			body: JSON.stringify({ confirmed: true }),
		}),
	getRuntimeSettings: (options?: object) =>
		request<RuntimeSettings>("/settings/runtime", runtimeRequestOptions(options)),
	getSettings: (options?: object) =>
		request<ApiEntity & { providerReadiness: ProviderReadiness[] }>(
			"/settings",
			pickRequestOptions(options),
		),
	getExecutorRoutes: (options?: object) =>
		request<ExecutorRoutesResponse>("/settings/executor-routes", pickRequestOptions(options)),
	getSystemProxy: (options?: object) =>
		request<SystemProxyStatus>("/settings/system-proxy", pickRequestOptions(options)),
	getContextThresholds: (model: string, provider: string) =>
		request<{ compactStart: number }>(
			`/settings/context-thresholds?model=${encodeURIComponent(model)}&provider=${encodeURIComponent(provider)}`,
		),
	updateRuntimeSettings: (data: Record<string, unknown>, options?: object) =>
		request<RuntimeSettings>("/settings?view=runtime", {
			method: "PATCH",
			body: JSON.stringify(data),
			...runtimeRequestOptions(options),
		}),
	updateSettings: (data: Record<string, unknown>, options?: object) =>
		request<ApiEntity & { providerReadiness: ProviderReadiness[] }>("/settings", {
			method: "PATCH",
			body: JSON.stringify(data),
			...pickRequestOptions(options),
		}),
	generateTlsCert: () =>
		request<{
			certPath: string;
			keyPath: string;
			expiresAt: string;
			newUrl: string;
			serverRestarting: boolean;
			manualRestartRequired?: boolean;
			replacementPid?: number;
		}>("/settings/generate-tls", { method: "POST" }),
	// TLS CA + SAN management (server/routes/tls.ts)
	getTlsStatus: () =>
		request<{
			caExists: boolean;
			caExpiresAt: string | null;
			certExists: boolean;
			certExpiresAt: string | null;
			legacySelfSigned: boolean;
			certSans: string[];
			customSans: string[];
			autoSans: string[];
		}>("/settings/tls/status"),
	saveTlsSans: (customSans: string[]) =>
		request<{ customSans: string[] }>("/settings/tls/sans", {
			method: "PUT",
			body: JSON.stringify({ customSans }),
		}),
	generateTlsWithCa: (customSans?: string[]) =>
		request<{
			certPath: string;
			keyPath: string;
			expiresAt: string;
			effectiveSans: string[];
			customSans: string[];
			autoSans: string[];
			caCreated: boolean;
			caExpiresAt: string;
			newUrl: string;
			serverRestarting: boolean;
		}>("/settings/tls/generate", {
			method: "POST",
			body: JSON.stringify(customSans !== undefined ? { customSans } : {}),
		}),
	regenerateTlsCa: () =>
		request<{
			expiresAt: string;
			effectiveSans: string[];
			caExpiresAt: string;
			serverRestarting: boolean;
		}>("/settings/tls/regenerate-ca", { method: "POST" }),
	/**
	 * Download the root CA certificate for importing into client devices.
	 * Goes through `authorizedFetch` (session-gated route) and hands the bytes
	 * to the browser as a Blob, matching `fsDownload`.
	 */
	downloadTlsCa: async () => {
		const res = await authorizedFetch(`${apiBase()}/settings/tls/ca.pem`);
		if (!res.ok) {
			const error = await readFetchError(res, "CA download failed");
			throw new ApiError(error.message, res.status, error.data);
		}
		return {
			blob: await res.blob(),
			fileName: parseContentDispositionFileName(res.headers.get("content-disposition")),
		};
	},
	addRetryRule: (data: {
		match?: "error" | "output";
		domain?: string;
		statusCode?: number;
		keyword?: string;
		note?: string;
	}) =>
		request<{ id: string }>("/settings/retry-rules", {
			method: "POST",
			body: JSON.stringify(data),
		}),
	fixProviderBaseUrl: (providerId: string) =>
		request<{ ok: boolean; providerId: string; baseUrl: string }>(
			"/settings/fix-provider-baseurl",
			{
				method: "POST",
				body: JSON.stringify({ providerId }),
			},
		),
	/**
	 * Turn off the native image_generation tool for the provider behind `model`
	 * (a prefix or a full `prefix:model` reference). The server resolves whether
	 * that is the built-in Codex adapter or a custom API provider.
	 */
	disableCodexImageGeneration: (model: string) =>
		request<{
			ok: boolean;
			target: "builtin-codex" | "custom-api-provider";
			prefix: string;
			providerName: string;
			changed: boolean;
		}>("/settings/disable-codex-image-generation", {
			method: "POST",
			body: JSON.stringify({ model }),
		}),
	testModel: (model: string, prompt: string) =>
		request<ModelTestResponse>("/settings/test-model", {
			method: "POST",
			body: JSON.stringify({ model, prompt }),
		}),
	testSearchChannel: (data: {
		channelId?: string;
		channel?: SearchChannelConfig;
		customProvider?: CustomSearchProviderConfig;
		query: string;
		purpose?: string;
	}) =>
		request<{ text: string; channelId: string; channelLabel: string; attempts?: unknown[] }>(
			"/settings/search/test",
			{
				method: "POST",
				body: JSON.stringify(data),
			},
		),
	getSearchProtocols: () =>
		request<
			Array<{
				id: string;
				label: { en: string; "zh-CN": string };
				description: { en: string; "zh-CN": string };
				defaultBaseUrl: string;
			}>
		>("/settings/search/protocols"),

	// User Preferences
	getUIPreferences: (options?: { signal?: AbortSignal }) =>
		request<UIPreferences>("/user-preferences/ui", {
			maxResponseBytes: 64 * 1024,
			signal: options?.signal
				? AbortSignal.any([options.signal, AbortSignal.timeout(10_000)])
				: AbortSignal.timeout(10_000),
		}),
	updateUIPreferences: (data: UIPreferencesPatch, options?: { signal?: AbortSignal }) =>
		request<UIPreferences>("/user-preferences/ui", {
			method: "PATCH",
			body: JSON.stringify(data),
			maxResponseBytes: 64 * 1024,
			signal: options?.signal
				? AbortSignal.any([options.signal, AbortSignal.timeout(10_000)])
				: AbortSignal.timeout(10_000),
		}),
	getUserPreferences: (options?: { signal?: AbortSignal }) =>
		request<{
			autoLoadOlderMessages: boolean;
			fastModeDefault: boolean;
			treatAsLocalAccess: boolean;
			language: Locale;
			wordWrapMarkdown: boolean;
			wordWrapCode: boolean;
			wordWrapDiff: boolean;
			replyInUserLanguage: boolean;
			showTokenUsage: boolean;
			showOutputStats: boolean;
			compactAuxiliaryContent: boolean;
			appearancePreferences: AppearanceValues;
			terminalTheme: string;
			terminalFontSize: number;
			/** Narrator transcript typography, as percentages of the built-in defaults. */
			narratorFontScalePercent: number;
			narratorLetterSpacingPercent: number;
			/**
			 * Line height on the current scale (100 = the Mantine ratios × 1.2,
			 * LINE_HEIGHT_BASELINE_PERCENT). The server also returns the old-scale
			 * `narratorLineHeightScalePercent` for older clients; this one never reads it.
			 */
			narratorLineHeightV2Percent: number;
			narratorParagraphScalePercent: number;
			recentTabsShowDirectory: boolean;
			addSubagentToRecentTabs: boolean;
			recentTabsGroupMode: "flat" | "directory";
			gatewayConfig: Record<string, unknown>;
			// Notification preferences
			notifyOnDone: boolean;
			notifyOnWaiting: boolean;
			notifyPwaEnabled: boolean;
			notifySoundEnabled: boolean;
			notifySoundType: "builtin" | "custom";
			notifySoundBuiltin: string;
			notifySoundFileId: string | null;
			notifySoundVolume: number;
			notifySoundMaxConcurrent: number;
			notifyDingtalkEnabled: boolean;
			notifyDingtalkWebhook: string;
			notifyDingtalkSecret: string;
			notifyFeishuEnabled: boolean;
			notifyFeishuWebhook: string;
			notifyFeishuSecret: string;
			/** @deprecated Legacy compatibility window; use getRecentTabsPage() as the data source. */
			recentTabs: PersistedRecentTab[];
			commands: Array<{
				name: string;
				prompt: string;
				description?: string;
				params?: Array<{
					name: string;
					description?: string;
					required?: boolean;
					defaultValue?: string;
				}>;
				modelOverride?: {
					model: string;
					mode: "temporary" | "permanent";
				};
			}>;
			enterQueueMode: "turn" | "tool" | "interrupt";
			ctrlEnterQueueMode: "turn" | "tool" | "interrupt";
			setupWizardCompleted: boolean;
			navLayout: {
				items: Array<{ id: string; hidden?: boolean }>;
			};
			narratorToolbarLayout: {
				items: Array<{ id: string }>;
			};
			/** 大纲标签排布（JSON: { [narratorId]: { order, pinned } }）。 */
			specTabLayout: Record<string, unknown>;
			/** Plugin ids whose overlay views this user has hidden (shown by default). */
			hiddenPluginOverlays: string[];
			/** 提交身份入口的显示位置：会话右键菜单 / 新建会话弹窗（跟账号走）。 */
			gitIdentityContextMenu: boolean;
			gitIdentityCreateModal: boolean;
			/** 侧栏文件夹右键菜单里的身份入口。 */
			gitIdentityFolderContextMenu: boolean;
			/** The outline's daily report (P2 PR 11): IANA zone and `HH:MM`; null is the default. */
			outlineDigestTimeZone: string | null;
			outlineDigestTime: string | null;
			/** What the report uses while the zone is null. */
			outlineDigestServerTimeZone: string;
		}>("/user-preferences", options),
	updateUserPreferences: (
		data: {
			autoLoadOlderMessages?: boolean;
			fastModeDefault?: boolean;
			treatAsLocalAccess?: boolean;
			language?: Locale;
			wordWrapMarkdown?: boolean;
			wordWrapCode?: boolean;
			wordWrapDiff?: boolean;
			replyInUserLanguage?: boolean;
			showTokenUsage?: boolean;
			showOutputStats?: boolean;
			compactAuxiliaryContent?: boolean;
			/** Partial values merge by key; omitted keys remain unchanged on the account. */
			appearancePreferences?: AppearanceValues;
			terminalTheme?: string;
			terminalFontSize?: number;
			narratorFontScalePercent?: number;
			narratorLetterSpacingPercent?: number;
			narratorLineHeightV2Percent?: number;
			narratorParagraphScalePercent?: number;
			recentTabsShowDirectory?: boolean;
			addSubagentToRecentTabs?: boolean;
			recentTabsGroupMode?: "flat" | "directory";
			gatewayConfig?: Record<string, unknown>;
			// Notification preferences
			notifyOnDone?: boolean;
			notifyOnWaiting?: boolean;
			notifyPwaEnabled?: boolean;
			notifySoundEnabled?: boolean;
			notifySoundType?: "builtin" | "custom";
			notifySoundBuiltin?: string;
			notifySoundFileId?: string | null;
			notifySoundVolume?: number;
			notifySoundMaxConcurrent?: number;
			notifyDingtalkEnabled?: boolean;
			notifyDingtalkWebhook?: string;
			notifyDingtalkSecret?: string;
			notifyFeishuEnabled?: boolean;
			notifyFeishuWebhook?: string;
			notifyFeishuSecret?: string;
			// Slash commands
			commands?: Array<{
				name: string;
				prompt: string;
				description?: string;
				params?: Array<{
					name: string;
					description?: string;
					required?: boolean;
					defaultValue?: string;
				}>;
				modelOverride?: {
					model: string;
					mode: "temporary" | "permanent";
				};
			}>;
			// Queue behavior bound to the Enter key / send button
			enterQueueMode?: "turn" | "tool" | "interrupt";
			// Queue behavior bound to the Ctrl/Cmd+Enter key
			ctrlEnterQueueMode?: "turn" | "tool" | "interrupt";
			// Setup wizard
			setupWizardCompleted?: boolean;
			// Sidebar navigation layout (flat ordered ids; a "__divider__" entry marks
			// the boundary — ids after it are tucked into the "More" menu)
			navLayout?: {
				items: Array<{ id: string; hidden?: boolean }>;
			};
			// Narrator header toolbar layout (same flat-ids + "__divider__" shape as
			// navLayout; order is the user's priority, shared by desktop and mobile)
			narratorToolbarLayout?: {
				items: Array<{ id: string }>;
			};
			gitIdentityContextMenu?: boolean;
			gitIdentityCreateModal?: boolean;
			gitIdentityFolderContextMenu?: boolean;
			/** Null goes back to the default (the server's zone, 07:00). */
			outlineDigestTimeZone?: string | null;
			outlineDigestTime?: string | null;
		},
		options?: { signal?: AbortSignal },
	) =>
		request<ApiEntity>("/user-preferences", {
			method: "PATCH",
			body: JSON.stringify(data),
			...options,
		}),

	// === Sidebar folder git identity pick ===
	// Which of MY identities commits inside one of MY sidebar folders. The server looks the
	// folder up in the caller's own recent tabs, so this cannot reach another user's layout.
	getFolderGitIdentity: (folderId: string) =>
		request<{ identities: GitIdentity[]; selectedId: string | null }>(
			`/user-preferences/git-identity/folders/${encodeURIComponent(folderId)}`,
		),
	setFolderGitIdentity: (folderId: string, identityId: string | null) =>
		request<{ ok: boolean }>(
			`/user-preferences/git-identity/folders/${encodeURIComponent(folderId)}`,
			{ method: "PUT", body: JSON.stringify({ identityId }) },
		),

	// Recent Tabs
	getRecentTabsPage: async (
		section: RecentTabsSection,
		params: { limit?: number; cursor?: string; signal?: AbortSignal } = {},
	): Promise<RecentTabsPageResponse> => {
		const search = new URLSearchParams({ section, limit: String(params.limit ?? 50) });
		if (params.cursor) search.set("cursor", params.cursor);
		const { nextCursor, ...page } = await request<RecentTabsPageResult>(
			`/user-preferences/recent-tabs?${search.toString()}`,
			params.signal ? { signal: params.signal } : undefined,
		);
		return nextCursor ? { ...page, nextCursor } : page;
	},
	getRecentTabsRuntime: (keys: string[], signal?: AbortSignal) =>
		request<RecentTabsRuntimeResult>("/user-preferences/recent-tabs/runtime", {
			method: "POST",
			body: JSON.stringify({ keys }),
			signal,
		}),
	upsertRecentTab: (tab: RecentTabUpsertInput) =>
		request<RecentTabsMutationResponse>("/user-preferences/recent-tabs", {
			method: "PUT",
			body: JSON.stringify(tab),
		}),
	upsertRecentTabsBatch: (tabs: RecentTabUpsertInput[]) =>
		request<RecentTabsMutationResponse>("/user-preferences/recent-tabs/batch", {
			method: "POST",
			body: JSON.stringify({ tabs }),
		}),
	/**
	 * Remove one recent tab. `cascade` is for entity-teardown cleanups (a narrator
	 * archived) — it skips minting an undo token so it cannot clobber a pending
	 * user undo with a snapshot that points at already-deleted entities.
	 */
	removeRecentTab: (
		type: PersistedRecentTab["type"],
		id: string,
		options?: { cascade?: boolean; keepEmptyFolder?: boolean },
	) => {
		const params = new URLSearchParams();
		if (options?.cascade) params.set("cascade", "1");
		if (options?.keepEmptyFolder) params.set("keepEmptyFolder", "1");
		const query = params.size > 0 ? `?${params.toString()}` : "";
		return request<RecentTabsMutationResponse>(
			`/user-preferences/recent-tabs/${type}/${id}${query}`,
			{ method: "DELETE" },
		);
	},
	moveRecentTab: (key: string, target: RecentTabMoveTarget, signal?: AbortSignal) =>
		request<RecentTabsMutationResponse>("/user-preferences/recent-tabs/move", {
			method: "PATCH",
			body: JSON.stringify({ key, ...target }),
			signal,
		}),
	/** Whether one tab is in the sidebar and pinned, wherever it sits in the list. */
	getRecentTabState: (type: "project" | "team", id: string, signal?: AbortSignal) =>
		request<RecentTabStateResult>(
			`/user-preferences/recent-tabs/state?${new URLSearchParams({ type, id }).toString()}`,
			signal ? { signal } : undefined,
		),
	pinRecentTab: (key: string, pinned: boolean) =>
		request<RecentTabsMutationResponse>("/user-preferences/recent-tabs/pin", {
			method: "PATCH",
			body: JSON.stringify({ key, pinned }),
		}),
	/**
	 * Create a folder around `targetKey` (taking its slot), with `sourceKey` dropped onto it
	 * as the second member when given.
	 */
	createRecentTabFolder: (
		input: { targetKey: string; sourceKey?: string; title: string },
		signal?: AbortSignal,
	) =>
		request<RecentTabsMutationResponse & { folderId?: string }>(
			"/user-preferences/recent-tabs/folders",
			{ method: "POST", body: JSON.stringify(input), signal },
		),
	updateRecentTabFolder: (folderId: string, patch: RecentTabFolderPatch) =>
		request<RecentTabsMutationResponse>(
			`/user-preferences/recent-tabs/folders/${encodeURIComponent(folderId)}`,
			{ method: "PATCH", body: JSON.stringify(patch) },
		),
	/** Remove a folder, keeping its members in place. */
	dissolveRecentTabFolder: (folderId: string) =>
		request<RecentTabsMutationResponse>(
			`/user-preferences/recent-tabs/folders/${encodeURIComponent(folderId)}/dissolve`,
			{ method: "POST" },
		),
	clearRecentTabs: (scope: "all" | "projects" | "inactive_narrators", keepTabKey?: string) =>
		request<RecentTabsMutationResponse>("/user-preferences/recent-tabs/clear", {
			method: "POST",
			body: JSON.stringify({ scope, keepTabKey }),
		}),
	restoreRecentTabs: (input: { tabs?: PersistedRecentTab[]; token?: string }) =>
		request<RecentTabsMutationResponse>("/user-preferences/recent-tabs/restore", {
			method: "POST",
			body: JSON.stringify(input),
		}),
	/**
	 * 保存某个叙述者的大纲标签排布。服务端按 narratorId 合并写入，
	 * 不会覆盖其他叙述者的记录。
	 */
	getSpecTabLayout: (narratorId: string, options?: { signal?: AbortSignal }) =>
		request<{ order: string[]; pinned: string[] }>(
			`/user-preferences/spec-tab-layout?${new URLSearchParams({ narratorId })}`,
			{
				signal: options?.signal
					? AbortSignal.any([options.signal, AbortSignal.timeout(10_000)])
					: AbortSignal.timeout(10_000),
				maxResponseBytes: 64 * 1024,
			},
		),
	saveSpecTabLayout: (
		narratorId: string,
		layout: { order: string[]; pinned: string[] },
		options?: { signal?: AbortSignal },
	) =>
		request<{ ok: boolean }>("/user-preferences/spec-tab-layout", {
			method: "PATCH",
			body: JSON.stringify({ narratorId, ...layout }),
			signal: options?.signal
				? AbortSignal.any([options.signal, AbortSignal.timeout(10_000)])
				: AbortSignal.timeout(10_000),
			maxResponseBytes: 64 * 1024,
		}),
	/** Show or hide one plugin's overlay views for the current user only. */
	setPluginOverlayHidden: (pluginId: string, hidden: boolean) =>
		request<{ hiddenPluginOverlays: string[] }>("/user-preferences/plugin-overlays", {
			method: "PATCH",
			body: JSON.stringify({ pluginId, hidden }),
		}),
};
