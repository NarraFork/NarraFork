import { MOBILE_VIEWPORT_MEDIA_QUERY } from "@frontend/lib/responsive";
import {
	Affix,
	Alert,
	Box,
	Button,
	Group,
	Skeleton,
	Stack,
	Title,
	Transition,
} from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import type { CodexGroupOption } from "@shared/codex-groups";
import type { TokenDanceLoginChoice, TokenDancePublicConnection } from "@shared/tokendance";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	createFileRoute,
	Outlet,
	useNavigate,
	useRouter,
	useRouterState,
	useSearch,
} from "@tanstack/react-router";
import { nanoid } from "nanoid";
import {
	lazy,
	Suspense,
	useCallback,
	useEffect,
	useMemo,
	useReducer,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useConfirmDialog } from "../../components/common/confirm-dialog-context";
import { AntigravitySection } from "../../components/providers/AntigravitySection";
import { AutoParticipationSwitch } from "../../components/providers/AutoParticipationSwitch";
import { CodexGroupSection } from "../../components/providers/CodexGroupSection";
import { CodexSection } from "../../components/providers/CodexSection";
import { CommandCodeSection } from "../../components/providers/CommandCodeSection";
import { CredentialMigrationAlert } from "../../components/providers/CredentialMigrationAlert";
import {
	CUSTOM_API_PROTOCOL_LABEL_KEYS,
	CustomApiProviderSection,
	isAnthropicProtocol,
	isGeminiProtocol,
} from "../../components/providers/CustomApiProviderSection";
import type { ModelAction } from "../../components/providers/ModelRow";
import { ModelTestDialog } from "../../components/providers/ModelTestDialog";
import { NUGProvidersSection } from "../../components/providers/NUGProvidersSection";
import { PluginProviderSection } from "../../components/providers/PluginProviderSection";
import {
	ProviderAddContext,
	ProviderImportContext,
	TokenDanceAddContext,
} from "../../components/providers/provider-add-context";
import type { AddProviderDraft } from "../../components/providers/provider-add-draft";
import { createProviderAndRefresh } from "../../components/providers/provider-create-flow";
import { affectedProviders } from "../../components/providers/provider-impact";
import { rebaseProviderState } from "../../components/providers/provider-settings-rebase";
import { saveProviderSettings } from "../../components/providers/provider-settings-save";
import { ProviderConfigView } from "../../components/providers/ProviderConfigView";
import { ProviderImpactNotice } from "../../components/providers/ProviderImpactNotice";
import { ProviderOverviewView } from "../../components/providers/ProviderOverviewView";
import {
	createSnapshot,
	initialProvidersState,
	isPlatformProviderPrefix,
	type ProviderKeyTarget,
	providersReducer,
	type ProvidersState,
	providersStateFromSettings,
	rebasePersistedProviderKeySnapshot,
	useIsDirty,
	useProvidersDispatch,
} from "../../components/providers/providers-reducer";
import { relayProviderKey } from "../../components/providers/RelayImport";
import {
	claimTokenDanceDraft,
	clearTokenDanceFlow,
	readTokenDanceFlowMarker,
	restoreTokenDanceDraft,
	setTokenDanceDraftOwner,
	startTokenDanceLogin,
	TOKENDANCE_FLOW_MARKER,
	tokenDanceDraftSnapshot,
	TokenDanceFreshSettingsError,
} from "../../components/providers/tokendance-flow";
import { TokenDanceSection } from "../../components/providers/TokenDanceSection";
import { useCurrentUser } from "../../hooks/useAuth";
import { useOptionalInstanceSettings } from "../../hooks/useInstanceSettings";
import { modelCatalogKeys } from "../../hooks/useModelCatalog";
import { useAllModels } from "../../hooks/useModels";
import {
	useProviderModelRefreshCapability,
	useSettingsFeatureCapability,
} from "../../hooks/usePlatform";
import { invalidateQuotaSnapshots } from "../../hooks/useQuotaSnapshots";
import { useRegisterSettingsDraft } from "../../hooks/useSettingsDraft";
import { api } from "../../lib/api";
import { request } from "../../lib/api/client";
import type { ModelOption } from "../../lib/constants";
import { replaceCurrentHistoryState } from "../../lib/history-entry";
import { SAFE_AREA_INSET_BOTTOM } from "../../lib/safe-area";
import { normalizeUrlProtocol } from "../../lib/url";

export const Route = createFileRoute("/settings/providers")({
	component: SettingsProvidersPage,
});

const ModelPriceModal = lazy(async () => ({
	default: (await import("../../components/narrator/model/ModelPriceModal")).ModelPriceModal,
}));

const PROVIDER_SETTINGS_QUERY_GC_TIME_MS = 60_000;
const PROVIDER_SETTINGS_QUERY_STALE_TIME_MS = 30_000;

function getDirtyProviderIds<T extends { id: string }>(
	currentProviders: T[],
	savedProviders: T[],
): Set<string> {
	const savedById = new Map(savedProviders.map((provider) => [provider.id, provider]));
	const dirtyIds = new Set<string>();

	for (const currentProvider of currentProviders) {
		const savedProvider = savedById.get(currentProvider.id);
		if (!savedProvider || JSON.stringify(currentProvider) !== JSON.stringify(savedProvider)) {
			dirtyIds.add(currentProvider.id);
		}
	}

	return dirtyIds;
}

function prepareProviderSettingsSave(state: ProvidersState) {
	const normalizedCustomApiProviders = state.customApiProviders.map((provider) => ({
		...provider,
		baseUrl: normalizeUrlProtocol(provider.baseUrl) ?? "",
		backupBaseUrls: (provider.backupBaseUrls ?? []).flatMap(
			(url) => normalizeUrlProtocol(url) ?? [],
		),
	}));
	const normalizedNugProviders = state.nugProviders.map((provider) => ({
		...provider,
		baseUrl: normalizeUrlProtocol(provider.baseUrl) ?? "",
	}));
	const normalizedState: ProvidersState = {
		...state,
		customApiProviders: normalizedCustomApiProviders,
		nugProviders: normalizedNugProviders,
	};
	const snapshot = createSnapshot(normalizedState);

	return {
		normalizedState,
		snapshot,
		payload: {
			customApiProviders: normalizedCustomApiProviders,
			nugProviders: normalizedNugProviders,
			commandCode: state.commandCode,
			antigravity: { enabled: state.antigravityEnabled },
			agent: {
				hiddenModels: [...state.hiddenModels],
				customModels: state.customModels,
				providerOrder: state.providerOrder,
				disabledProviders: [...state.disabledProviders],
				autoExcludedProviders: [...state.autoExcludedProviders],
			},
		} satisfies Record<string, unknown>,
	};
}

function SettingsProvidersPage() {
	const { data: user } = useCurrentUser();
	const { t, i18n } = useTranslation("settings");
	const { t: tc } = useTranslation("common");
	const confirm = useConfirmDialog();
	const qc = useQueryClient();
	const settingsFeatureCapability = useSettingsFeatureCapability();
	const nugRefreshCapability = useProviderModelRefreshCapability("nug");
	const isMobile = useMediaQuery(MOBILE_VIEWPORT_MEDIA_QUERY) ?? false;
	const isAddingProvider = useRouterState({
		select: (router) => router.matches.some((match) => match.routeId === "/settings/providers/add"),
	});
	const search = useSearch({ strict: false }) as {
		oauth_success?: string;
		oauth_error?: string;
		provider?: string;
		section?: string;
	};

	const { data: settings, isLoading } = useQuery({
		queryKey: ["admin", "settings"],
		queryFn: api.getSettings,
		enabled: user?.role === "admin",
		staleTime: PROVIDER_SETTINGS_QUERY_STALE_TIME_MS,
		gcTime: PROVIDER_SETTINGS_QUERY_GC_TIME_MS,
	});

	// ── Single reducer ──
	const [state, dispatch] = useReducer(providersReducer, initialProvidersState);
	const dispatchers = useProvidersDispatch(dispatch);
	const stateRef = useRef(state);
	stateRef.current = state;
	const providerPageMountedRef = useRef(true);
	const isAddingRef = useRef(isAddingProvider);
	isAddingRef.current = isAddingProvider;
	const creationIdRef = useRef<string | null>(null);
	useEffect(() => {
		providerPageMountedRef.current = true;
		return () => {
			providerPageMountedRef.current = false;
		};
	}, []);
	useEffect(() => {
		if (!isAddingProvider) creationIdRef.current = null;
	}, [isAddingProvider]);

	const savedSnapshot = useRef(createSnapshot(initialProvidersState));
	const syncPersistedProviderKey = useCallback((target: ProviderKeyTarget, apiKey: string) => {
		const rebased = rebasePersistedProviderKeySnapshot(savedSnapshot.current, target, apiKey);
		savedSnapshot.current = rebased.snapshot;
		dispatch({
			type: "SYNC_PERSISTED_PROVIDER_KEY",
			target,
			apiKey,
			previousApiKey: rebased.previousApiKey,
		});
	}, []);

	useEffect(() => {
		if (settings && !state.initialized) {
			dispatch({ type: "INIT_FROM_SETTINGS", settings: settings as Record<string, unknown> });
		}
	}, [settings, state.initialized]);

	const prevInitialized = useRef(false);
	useEffect(() => {
		if (state.initialized && !prevInitialized.current) {
			savedSnapshot.current = createSnapshot(state);
			prevInitialized.current = true;
		}
	}, [state.initialized, state]);

	const navigate = useNavigate();
	const instance = useOptionalInstanceSettings();
	const isTokenDanceCallback = useRouterState({
		select: (router) =>
			router.matches.some((match) => match.routeId === "/settings/providers/tokendance/callback"),
	});
	const [restoredAddPage, setRestoredAddPage] = useState<Record<string, unknown>>();
	const consumeRestoredAddPage = useCallback(() => setRestoredAddPage(undefined), []);
	const [restoreError, setRestoreError] = useState(false);
	const [restoreFetchError, setRestoreFetchError] = useState(false);
	const [returnEpoch, setReturnEpoch] = useState(0);
	const draftActorRef = useRef(user?.id);
	draftActorRef.current = user?.id;
	useEffect(() => {
		setTokenDanceDraftOwner(user?.id);
	}, [user?.id]);
	useEffect(() => {
		const onReturn = () => setReturnEpoch((value) => value + 1);
		window.addEventListener("pageshow", onReturn);
		return () => window.removeEventListener("pageshow", onReturn);
	}, []);
	useEffect(() => {
		// A pageshow epoch reruns restoration after a bfcache browser return.
		void returnEpoch;
		void user?.id;
		if (!state.initialized || isTokenDanceCallback || user?.role !== "admin" || !user?.id) return;
		let flowId: string | null = null;
		try {
			flowId =
				typeof sessionStorage === "undefined"
					? null
					: sessionStorage.getItem(TOKENDANCE_FLOW_MARKER);
		} catch {
			setRestoreError(true);
			return;
		}
		if (!flowId) return;
		let active = true;
		void claimTokenDanceDraft(flowId, user.id)
			.then(({ restore, fresh }) => {
				if (!active || draftActorRef.current !== user.id) return;
				setRestoreFetchError(false);
				if (restore.status !== "completed")
					notifications.show({ message: t("tokendance.loginFailed"), color: "yellow" });
				const freshState = providersStateFromSettings(fresh);
				if (restore.draftSnapshot) {
					const recovered = restoreTokenDanceDraft(restore.draftSnapshot, fresh);
					// Edits made after this parent mounted take precedence over late restoration.
					const latest = rebaseProviderState(stateRef.current, savedSnapshot.current, {
						...fresh,
						customApiProviders: recovered.customApiProviders,
						nugProviders: recovered.nugProviders,
						tokendance: {
							...(fresh.tokendance as Record<string, unknown>),
							toolResultImages: recovered.tokenDanceToolResultImages,
						},
						agent: { ...(fresh.agent as Record<string, unknown>), ...createSnapshot(recovered) },
					});
					savedSnapshot.current = createSnapshot(freshState);
					dispatch({ type: "RESTORE_FROM_SNAPSHOT", snapshot: createSnapshot(latest) });
					if (restore.draftSnapshot.addPage) {
						setRestoredAddPage(restore.draftSnapshot.addPage);
						if (restore.status !== "completed")
							void navigate({ to: "/settings/providers/add", replace: true });
					}
				} else setRestoreError(true);
				qc.setQueryData(["settings"], fresh);
				qc.setQueryData(["admin", "settings"], fresh);
				clearTokenDanceFlow(flowId);
			})
			.catch((cause) => {
				if (!active || draftActorRef.current !== user.id) return;
				if (cause instanceof TokenDanceFreshSettingsError) {
					setRestoreFetchError(true);
					return;
				}
				setRestoreError(true);
				clearTokenDanceFlow(flowId);
			});
		return () => {
			active = false;
		};
	}, [state.initialized, isTokenDanceCallback, user?.role, user?.id, navigate, qc, returnEpoch, t]);
	const tokenDanceLogin = useCallback(
		(addPage?: Record<string, unknown>, loginChoice?: TokenDanceLoginChoice) =>
			startTokenDanceLogin(
				tokenDanceDraftSnapshot(stateRef.current, savedSnapshot.current, addPage),
				loginChoice,
			),
		[],
	);
	const tokenDance = settings?.tokendance as TokenDancePublicConnection | undefined;
	const refreshTokenDanceSettings = useCallback(async () => {
		const fresh = await api.getSettings();
		qc.setQueryData(["settings"], fresh);
		qc.setQueryData(["admin", "settings"], fresh);
	}, [qc]);

	const savedProviderSnapshot =
		state.initialized && !prevInitialized.current ? createSnapshot(state) : savedSnapshot.current;
	const isDirty = useIsDirty(state, savedProviderSnapshot);
	/** 平台 provider 的开关都在 state 里（见 PLATFORM_PROVIDER_PREFIXES），草稿即真值。 */
	const tokenDanceDisabled = state.tokenDanceDisabled;
	const providerSettingsDirty = isDirty;

	// TokenDance 的连接状态可能被登录/刷新改变：没有草稿时跟服务端保持一致，
	// 有草稿（与快照不同）时留给用户自己保存。
	useEffect(() => {
		if (!state.initialized || !tokenDance) return;
		const serverDisabled = !!tokenDance.disabled;
		if (serverDisabled === state.tokenDanceDisabled) return;
		if (state.tokenDanceDisabled !== savedProviderSnapshot.tokenDanceDisabled) return;
		dispatchers.setPlatformDisabled("tokendance", serverDisabled);
	}, [state.initialized, state.tokenDanceDisabled, tokenDance, savedProviderSnapshot, dispatchers]);

	// OAuth callback handling lives lower in the component so it can call the
	// shared NUG model auto-refresh helper (declared after the reducer wiring).
	const oauthHandledRef = useRef(false);

	// Per-provider dirty checkers
	const customApiDirtyProviderIds = useMemo(
		() => getDirtyProviderIds(state.customApiProviders, savedProviderSnapshot.customApiProviders),
		[state.customApiProviders, savedProviderSnapshot],
	);
	const nugDirtyProviderIds = useMemo(
		() => getDirtyProviderIds(state.nugProviders, savedProviderSnapshot.nugProviders),
		[state.nugProviders, savedProviderSnapshot],
	);
	const isCustomApiProviderDirty = useCallback(
		(providerId: string) => customApiDirtyProviderIds.has(providerId),
		[customApiDirtyProviderIds],
	);
	const isNugProviderDirty = useCallback(
		(providerId: string) => nugDirtyProviderIds.has(providerId),
		[nugDirtyProviderIds],
	);

	// ── Prefix conflict detection ──
	const codexGroups = settings?.codexGroups as CodexGroupOption[] | undefined;
	const RESERVED_PREFIXES = useMemo(
		() =>
			new Set([
				"codex",
				"CommandCode",
				"antigravity",
				...(codexGroups ?? []).map((group) => group.prefix),
			]),
		[codexGroups],
	);
	const allPrefixToId = useMemo(() => {
		const map = new Map<string, string>();
		for (const p of [...state.customApiProviders, ...state.nugProviders]) {
			if (p.prefix) map.set(p.prefix, p.id);
		}
		return map;
	}, [state.customApiProviders, state.nugProviders]);
	const getPrefixError = useCallback(
		(prefix: string, currentProviderId: string): string | undefined => {
			if (!prefix) return undefined;
			// A connection that had this prefix before the built-in provider keeps it while that is off.
			const keepsAgyPrefix =
				prefix === "antigravity" &&
				!state.antigravityEnabled &&
				[...savedProviderSnapshot.customApiProviders, ...savedProviderSnapshot.nugProviders].some(
					(provider) => provider.id === currentProviderId && provider.prefix === prefix,
				);
			if (RESERVED_PREFIXES.has(prefix) && !keepsAgyPrefix) return t("prefixReserved", { prefix });
			const dupId = allPrefixToId.get(prefix);
			if (dupId && dupId !== currentProviderId) return t("prefixDuplicate", { prefix });
			return undefined;
		},
		[RESERVED_PREFIXES, allPrefixToId, savedProviderSnapshot, state.antigravityEnabled, t],
	);

	// Generate a unique prefix derived from a base string. If the base is already
	// taken (by another provider or a reserved prefix), append -2, -3, … until free.
	const getUniquePrefix = useCallback(
		(base: string, currentProviderId: string): string => {
			const taken = (candidate: string): boolean => {
				if (RESERVED_PREFIXES.has(candidate)) return true;
				const ownerId = allPrefixToId.get(candidate);
				return !!ownerId && ownerId !== currentProviderId;
			};
			if (!taken(base)) return base;
			for (let i = 2; ; i++) {
				const candidate = `${base}-${i}`;
				if (!taken(candidate)) return candidate;
			}
		},
		[RESERVED_PREFIXES, allPrefixToId],
	);

	// ── Save / Discard ──
	const updateMutation = useMutation({
		mutationFn: api.updateSettings,
		onSuccess: (data) => {
			// Use setQueryData to synchronously update the cache instead of
			// invalidateQueries which triggers cascading refetches across all
			// mounted components that consume ["settings"].
			qc.setQueryData(["admin", "settings"], data);
			qc.setQueryData(["settings"], data);
			void qc.invalidateQueries({ queryKey: ["admin", "antigravity"] });
		},
		onError: (error) => {
			notifications.show({
				title: tc("operationFailed"),
				message: error instanceof Error ? error.message : tc("unexpectedError"),
				color: "red",
			});
		},
	});
	const handleDiscard = useCallback(() => {
		dispatch({ type: "RESTORE_FROM_SNAPSHOT", snapshot: savedSnapshot.current });
	}, []);

	const saveProvidersState = useCallback(
		async (stateToSave: ProvidersState = state) => {
			if (!settingsFeatureCapability.patchSupported) {
				notifications.show({
					title: t("settingsPatchUnsupportedWarning"),
					message: t("settingsPatchUnsupportedWarningDesc"),
					color: "yellow",
				});
				throw new Error(t("settingsPatchUnsupportedWarningDesc"));
			}
			// Every way to save passes here, so deleting or turning off a provider always asks first.
			const affected = affectedProviders(
				savedSnapshot.current,
				createSnapshot(stateToSave),
				Object.fromEntries((codexGroups ?? []).map((group) => [group.prefix, group.name])),
			);
			if (affected.length > 0) {
				const deleting = affected.some((provider) => provider.change === "removed");
				const accepted = await confirm({
					title: t("providerImpactTitle"),
					message: <ProviderImpactNotice affected={affected} agent={settings?.agent} />,
					confirmLabel: t(deleting ? "providerImpactDelete" : "providerImpactDisable"),
					confirmColor: "red",
				});
				// Callers treat a rejection as "not saved": the draft stays as it is.
				if (!accepted) throw new Error("Save cancelled");
			}
			const connectionChanged =
				stateToSave.tokenDanceDisabled !== savedSnapshot.current.tokenDanceDisabled ||
				stateToSave.tokenDanceToolResultImages !== savedSnapshot.current.tokenDanceToolResultImages;
			const { payload } = prepareProviderSettingsSave(stateToSave);
			const response = await saveProviderSettings(
				() => updateMutation.mutateAsync(payload),
				connectionChanged
					? async () => {
							try {
								return await api.tokenDanceUpdateConnection(
									stateToSave.tokenDanceDisabled,
									undefined,
									stateToSave.tokenDanceToolResultImages ?? "off",
								);
							} catch {
								notifications.show({ message: t("tokendance.operationFailed"), color: "red" });
								throw new Error(t("tokendance.operationFailed"));
							}
						}
					: undefined,
			);
			qc.setQueryData(["admin", "settings"], response);
			qc.setQueryData(["settings"], response);
			// 快照先行、SYNC 随后：快照一变，概览排序（只看快照）在 SYNC 触发的这次
			// 渲染里就重排 —— 不需要额外的信号 state，也不存在时序窗口。
			savedSnapshot.current = createSnapshot(
				providersStateFromSettings(response as Record<string, unknown>),
			);
			dispatch({ type: "SYNC_FROM_SETTINGS", settings: response as Record<string, unknown> });
			// A replaced credential must never retain the previous account's quota while refetching.
			await invalidateQuotaSnapshots(qc);
			void qc.invalidateQueries({ queryKey: ["commandcode", "usage-summary"] });
			// Prefix renames and removed providers move or drop provider-model overrides.
			void qc.invalidateQueries({ queryKey: modelCatalogKeys.all });
			// Joining or leaving auto changes which sources each auto: model has.
			void qc.invalidateQueries({ queryKey: ["settings", "auto-models"] });
		},
		[settingsFeatureCapability.patchSupported, t, updateMutation, state, qc, confirm, settings],
	);

	const handleSave = useCallback(() => {
		void saveProvidersState()
			.then(() => {
				// After a successful manual save, auto-fetch models for the provider
				// currently being edited and silently fill default context windows.
				void autoFetchAndFillRef.current?.();
			})
			.catch(() => {});
	}, [saveProvidersState]);

	useRegisterSettingsDraft({
		path: "/settings/providers",
		dirty: providerSettingsDirty,
		save: () =>
			saveProvidersState().then(
				() => true,
				() => false,
			),
		discard: handleDiscard,
		// The TokenDance sign-in stores this draft on the server and restores it on return.
		survivesUnload: () => readTokenDanceFlowMarker() !== null,
	});

	// Holds the latest auto-fetch implementation so handleSave keeps a stable identity.
	const autoFetchAndFillRef = useRef<(() => Promise<void>) | null>(null);

	/**
	 * 刷新 Command Code 模型。未保存的新 API key 只随这次请求带上，不把整份设置草稿一起提交。
	 * 已保存的 key 则等服务端缓存更新后重新读取设置。
	 */
	const refreshCommandCodeModels = useCallback(async () => {
		const draftKey = state.commandCode.apiKey.trim();
		const savedKey = savedSnapshot.current.commandCode.apiKey.trim();
		const unsavedKey =
			draftKey && draftKey !== savedKey && !draftKey.startsWith("*") ? draftKey : undefined;
		const models = await api.commandCodeRefreshModels(
			unsavedKey ? { apiKey: unsavedKey } : undefined,
		);
		if (unsavedKey) {
			const patch = (current: unknown) =>
				current && typeof current === "object"
					? { ...current, commandcodeModels: models, commandcodeModelsPending: false }
					: current;
			qc.setQueryData(["settings"], patch);
			qc.setQueryData(["admin", "settings"], patch);
			return;
		}
		await qc.invalidateQueries({ queryKey: ["settings"] });
		await qc.invalidateQueries({ queryKey: ["admin", "settings"] });
	}, [state.commandCode.apiKey, qc]);

	// ── UI state ──
	const [highlight, setHighlight] = useState(false);
	const [testingModel, setTestingModel] = useState<string | null>(null);
	const [detailModel, setDetailModel] = useState<ModelOption | null>(null);
	// Details and tests use persisted credentials and IDs, never the provider draft.
	const canManageModels = useCallback(() => {
		if (!providerSettingsDirty && !updateMutation.isPending) return true;
		notifications.show({ color: "yellow", message: t("providerFlowSaveFirst") });
		return false;
	}, [providerSettingsDirty, updateMutation.isPending, t]);
	const handleModelAction = useCallback<ModelAction>(
		(model, action) => {
			if (!canManageModels()) return;
			if (action === "test") setTestingModel(model.value);
			else setDetailModel(model);
		},
		[canManageModels],
	);
	// The open provider lives in the URL (`?provider=`), not in component state, so deep
	// links (model picker, Codex quota, TokenDance recovery), reloads and back/forward all
	// land on the same page. Opening from the overview pushes an entry and closing steps
	// back over it; closing a deep-linked detail replaces its entry with the overview.
	const router = useRouter();
	const setSelectedProvider = useCallback(
		(key: string | null) => {
			if (key) {
				void navigate({
					to: "/settings/providers",
					search: { provider: key },
					state: (prev) => ({ ...prev, providerDetailFromOverview: true }),
				});
				return;
			}
			if (router.state.location.state.providerDetailFromOverview) {
				router.history.back();
				return;
			}
			void navigate({ to: "/settings/providers", search: {}, replace: true });
		},
		[navigate, router],
	);

	useEffect(() => {
		if (providerSettingsDirty) {
			setHighlight(true);
			const timer = setTimeout(() => setHighlight(false), 1500);
			return () => clearTimeout(timer);
		}
	}, [providerSettingsDirty]);

	/** Adopt settings the server changed by itself, keeping the unsaved edits of this page. */
	const applyServerSettings = useCallback(
		(response: Record<string, unknown>) => {
			if (providerPageMountedRef.current) {
				const next = rebaseProviderState(stateRef.current, savedSnapshot.current, response);
				savedSnapshot.current = createSnapshot(providersStateFromSettings(response));
				stateRef.current = next;
				dispatch({ type: "RESTORE_FROM_SNAPSHOT", snapshot: createSnapshot(next) });
			}
			qc.setQueryData(["admin", "settings"], response);
			qc.setQueryData(["settings"], response);
		},
		[qc],
	);
	const refreshCodexGroups = useCallback(async () => {
		applyServerSettings(await api.getSettings());
		await qc.invalidateQueries({ queryKey: ["codex"] });
	}, [applyServerSettings, qc]);

	// ── Add provider ──
	/** Save one provider under `id`, then refresh its models (shared by add and import). */
	const createProvider = useCallback(
		async (id: string, draft: AddProviderDraft) => {
			if (!settingsFeatureCapability.patchSupported)
				throw new Error(t("settingsPatchUnsupportedWarningDesc"));
			const bounded = async <T,>(
				execute: (options: { signal: AbortSignal; maxResponseBytes: number }) => Promise<T>,
			): Promise<T> => {
				const controller = new AbortController();
				const timer = setTimeout(
					() => controller.abort(new Error(t("addProviderRequestTimeout"))),
					30_000,
				);
				try {
					return await execute({ signal: controller.signal, maxResponseBytes: 8 * 1024 * 1024 });
				} finally {
					clearTimeout(timer);
				}
			};
			return createProviderAndRefresh(id, draft, stateRef.current, {
				getSettings: () => bounded((options) => api.getSettings(options)),
				updateSettings: (payload) => bounded((options) => api.updateSettings(payload, options)),
				refreshModels: (providerId, protocol) =>
					bounded<unknown>((options) => {
						switch (protocol) {
							case "nug":
								return api.nugRefreshProviderModels(providerId, options);
							case "gemini-compatible":
								return api.geminiRefreshProviderModels(providerId, options);
							case "anthropic-messages":
								return api.anthropicRefreshProviderModels(providerId, options);
							default:
								return api.openaiRefreshProviderModels(providerId, options);
						}
					}),
				onSaved: applyServerSettings,
				onRefreshed: applyServerSettings,
				messages: {
					invalidDraft: t("addProviderInvalidDraft"),
					prefixConflict: (prefix) =>
						t(
							prefix === "codex" || prefix === "antigravity" ? "prefixReserved" : "prefixDuplicate",
							{ prefix },
						),
					unconfirmedSave: t("addProviderSaveUnconfirmed"),
				},
			});
		},
		[settingsFeatureCapability.patchSupported, applyServerSettings, t],
	);

	const handleAddProvider = useCallback(
		async (draft: AddProviderDraft) => {
			const id = creationIdRef.current ?? nanoid();
			creationIdRef.current = id;
			const result = await createProvider(id, draft);
			const openCreated =
				providerPageMountedRef.current && isAddingRef.current && creationIdRef.current === id;
			if ("refreshError" in result) {
				notifications.show({
					title: t("addProviderSavedRefreshFailed"),
					message:
						result.refreshError instanceof Error
							? result.refreshError.message
							: tc("unexpectedError"),
					color: "yellow",
				});
			} else {
				notifications.show({
					title: t("addProviderSaved"),
					message: t("addProviderModelsRefreshed"),
					color: "green",
				});
			}
			// The add route navigates back with this id, which opens the new provider.
			return openCreated ? result.providerId : undefined;
		},
		[createProvider, t, tc],
	);

	// Each imported provider is a separate creation with its own id; the import
	// panel reports the batch outcome itself, so no per-provider notification.
	const handleImportProvider = useCallback(
		async (draft: AddProviderDraft) => {
			const result = await createProvider(nanoid(), draft);
			return { refreshFailed: "refreshError" in result };
		},
		[createProvider],
	);

	// Existence-only probe of other tools' config directories (reads no file),
	// so the add page offers "import from this machine" only when there is something.
	const canImport = user?.role === "admin";
	const antigravityAccounts = useQuery({
		queryKey: ["admin", "antigravity"],
		queryFn: ({ signal }) =>
			request<{
				accounts: Array<{ id: string; email?: string; note?: string }>;
			}>("/settings/antigravity", { signal }),
		// Asking while it is on reads the system keyring, so an unused provider is never asked.
		enabled: user?.role === "admin" && savedProviderSnapshot.antigravityEnabled,
		staleTime: 30_000,
		retry: false,
	});
	const localDetect = useQuery({
		queryKey: ["provider-import", "local-detect"],
		queryFn: api.detectLocalProviders,
		enabled: canImport && isAddingProvider,
		staleTime: 0,
		gcTime: 60_000,
		retry: false,
	});
	const configuredProviders = useMemo(
		() => new Set(savedProviderSnapshot.customApiProviders.map(relayProviderKey)),
		[savedProviderSnapshot.customApiProviders],
	);
	const importContext = useMemo(
		() =>
			canImport
				? {
						importProvider: handleImportProvider,
						configured: configuredProviders,
						detectedSources: localDetect.data?.sources,
						detecting: localDetect.isPending && localDetect.fetchStatus !== "idle",
					}
				: null,
		[
			canImport,
			handleImportProvider,
			configuredProviders,
			localDetect.data,
			localDetect.isPending,
			localDetect.fetchStatus,
		],
	);

	const confirmSaveBeforeRefresh = useCallback(async () => {
		const confirmed = await confirm({
			title: t("saveBeforeRefreshTitle"),
			message: t("saveBeforeRefreshMessage"),
			confirmLabel: t("saveAndRefresh"),
			cancelLabel: tc("cancel"),
			confirmColor: "indigo",
		});
		if (!confirmed) return false;
		try {
			await saveProvidersState();
			return true;
		} catch {
			return false;
		}
	}, [confirm, saveProvidersState, t, tc]);

	const saveBeforeNugAction = useCallback(async () => {
		try {
			await saveProvidersState();
			return true;
		} catch {
			return false;
		}
	}, [saveProvidersState]);

	// After a NUG login (username/password or OAuth) the provider now has a valid
	// API key, so proactively refresh its model list once. Runs quietly: any
	// failure is ignored because the user can still refresh manually.
	const refreshNugModelsAfterLogin = useCallback(
		async (providerId: string) => {
			if (!nugRefreshCapability.supported) return;
			try {
				await api.nugRefreshProviderModels(providerId);
				await qc.invalidateQueries({ queryKey: ["admin", "settings"] });
				await qc.invalidateQueries({ queryKey: ["settings"] });
				await qc.invalidateQueries({ queryKey: modelCatalogKeys.all });
			} catch {
				// Non-critical — model list can still be refreshed manually.
			}
		},
		[nugRefreshCapability.supported, qc],
	);

	// ── Handle OAuth callback redirect (oauth_success / oauth_error in URL) ──
	useEffect(() => {
		if (oauthHandledRef.current) return;
		if (search.oauth_success) {
			oauthHandledRef.current = true;
			const providerId = search.oauth_success;
			// Force re-fetch settings so the reducer picks up the new OAuth credentials
			qc.invalidateQueries({ queryKey: ["admin", "settings"] });
			qc.invalidateQueries({ queryKey: ["settings"] });
			// Reset reducer so INIT_FROM_SETTINGS re-runs with fresh server data
			prevInitialized.current = false;
			dispatch({ type: "RESET_FOR_REINIT" });
			// Login succeeded and the key is persisted — auto-refresh models once.
			void refreshNugModelsAfterLogin(providerId);
			void navigate({
				to: "/settings/providers",
				search: { provider: providerId, section: "models" },
				replace: true,
			});
		} else if (search.oauth_error) {
			oauthHandledRef.current = true;
			const errorCode = decodeURIComponent(search.oauth_error);
			const errorKey = `nugOAuthError_${errorCode}`;
			// Use specific i18n key if available, otherwise show raw error
			const message = t(errorKey, { defaultValue: "" }) || errorCode;
			notifications.show({
				title: t("nugOAuthError"),
				message,
				color: "red",
			});
			replaceCurrentHistoryState({}, window.location.pathname);
		}
	}, [search.oauth_success, search.oauth_error, qc, t, refreshNugModelsAfterLogin, navigate]);

	const saveNugLoginResult = useCallback(
		async (providerId: string, apiKey: string, username: string) => {
			const nextState: ProvidersState = {
				...state,
				nugProviders: state.nugProviders.map((provider) =>
					provider.id === providerId ? { ...provider, apiKey, nugUsername: username } : provider,
				),
			};
			dispatchers.setNugProviders(nextState.nugProviders);
			try {
				await saveProvidersState(nextState);
				// Login succeeded and the key is persisted — auto-refresh models once.
				void refreshNugModelsAfterLogin(providerId);
				return true;
			} catch {
				return false;
			}
		},
		[dispatchers, saveProvidersState, state, refreshNugModelsAfterLogin],
	);

	// ── Models maps (memoized) ──
	const {
		providerLabels,
		codexModels,
		codexGroupModels,
		commandcodeModels,
		antigravityModels,
		openaiByProvider,
		anthropicByProvider,
		geminiByProvider,
		nugByProvider,
		pluginProviderGroups,
	} = useAllModels();

	const providerModelsMap = useMemo(() => {
		const map: Record<string, ModelOption[]> = {};
		const prefixMap: Record<string, string> = {};
		const groups = (settings?.openaiModelsGrouped ?? []) as Array<{
			providerId: string;
			models: Array<{ id: string }>;
		}>;
		for (const p of (settings?.openaiProviders ?? []) as Array<{
			id: string;
			prefix?: string;
		}>) {
			prefixMap[p.id] = p.prefix ?? "openai";
		}
		for (const group of groups) {
			const prefix = prefixMap[group.providerId] ?? "openai";
			map[group.providerId] = group.models.map((m) => ({
				value: `${prefix}:${m.id}`,
				label: m.id,
				provider: prefix,
			}));
		}
		return map;
	}, [settings?.openaiProviders, settings?.openaiModelsGrouped]);

	const anthropicModelsMap = useMemo(() => {
		const map: Record<string, ModelOption[]> = {};
		const prefixMap: Record<string, string> = {};
		const groups = (settings?.anthropicModelsGrouped ?? []) as Array<{
			providerId: string;
			models: Array<{ id: string }>;
		}>;
		for (const p of (settings?.anthropicProviders ?? []) as Array<{
			id: string;
			prefix?: string;
		}>) {
			prefixMap[p.id] = p.prefix ?? "anthropic";
		}
		for (const group of groups) {
			const prefix = prefixMap[group.providerId] ?? "anthropic";
			map[group.providerId] = group.models.map((m) => ({
				value: `${prefix}:${m.id}`,
				label: m.id,
				provider: prefix,
			}));
		}
		return map;
	}, [settings?.anthropicProviders, settings?.anthropicModelsGrouped]);

	// Reuse the picker projection, including channel pricing, availability and effort levels.
	const nugModelsMap = useMemo(() => {
		const map: Record<string, ModelOption[]> = {};
		for (const group of nugByProvider) {
			if (group.nugProviderId) map[group.nugProviderId] = group.models;
		}
		return map;
	}, [nugByProvider]);

	const geminiModelsMap = useMemo(() => {
		const map: Record<string, ModelOption[]> = {};
		const prefixMap: Record<string, string> = {};
		const groups = (settings?.geminiModelsGrouped ?? []) as Array<{
			providerId: string;
			models: Array<{ id: string; name?: string }>;
		}>;
		for (const p of (settings?.geminiProviders ?? []) as Array<{
			id: string;
			prefix?: string;
		}>) {
			prefixMap[p.id] = p.prefix ?? "gemini";
		}
		for (const group of groups) {
			const prefix = prefixMap[group.providerId] ?? "gemini";
			map[group.providerId] = group.models.map((m) => ({
				value: `${prefix}:${m.id}`,
				label: m.name || m.id,
				provider: prefix,
			}));
		}
		return map;
	}, [settings?.geminiProviders, settings?.geminiModelsGrouped]);

	// ── Build provider groups for overview ──
	const providerSortLocale = i18n.resolvedLanguage;
	const antigravityAccountLabels = useMemo(
		() =>
			(antigravityAccounts.data?.accounts ?? []).map(
				(account) =>
					account.note?.trim() ||
					account.email?.trim() ||
					`${t("antigravity.account", { defaultValue: "Account" })} ${account.id.slice(0, 8)}`,
			),
		[antigravityAccounts.data, t],
	);
	const providerGroups = useMemo(() => {
		const byName = new Intl.Collator(providerSortLocale, { numeric: true, sensitivity: "base" });
		const byPrefix = new Map<string, ModelOption[]>();
		const platformPrefixes = new Set(["codex", "CommandCode"]);
		for (const group of codexGroups ?? []) platformPrefixes.add(group.prefix);
		// An older connection may already use this prefix; then its own card is the one to show.
		const agyPrefixTaken = [...state.customApiProviders, ...state.nugProviders].some(
			(provider) => provider.prefix === "antigravity",
		);
		if (!agyPrefixTaken || state.antigravityEnabled) platformPrefixes.add("antigravity");
		if (tokenDance?.connected) platformPrefixes.add("tokendance");
		// Executable-plugin providers, keyed by prefix. They are presented like platform
		// providers (single instance, not user-addable) but need their own lookup because
		// the detail area has to reach the owning plugin rather than a builtin section.
		const pluginByPrefix = new Map<string, { pluginId?: string; contributionId?: string }>();
		for (const group of pluginProviderGroups ?? []) {
			pluginByPrefix.set(group.prefix, {
				...(group.pluginId ? { pluginId: group.pluginId } : {}),
				...(group.contributionId ? { contributionId: group.contributionId } : {}),
			});
		}

		const getBadgeLabel = (prefix: string): string | undefined => {
			const customApiProvider = state.customApiProviders.find((p) => p.prefix === prefix);
			if (customApiProvider) {
				const protocolLabel = t(CUSTOM_API_PROTOCOL_LABEL_KEYS[customApiProvider.protocol]);
				if (!isGeminiProtocol(customApiProvider.protocol)) return protocolLabel;
				const transportLabel = t(
					(customApiProvider.geminiTransport ?? "generate-content") === "interactions"
						? "geminiTransportInteractionsShort"
						: "geminiTransportGenerateContentShort",
				);
				return `${protocolLabel} · ${transportLabel}`;
			}
			if (state.nugProviders.some((p) => p.prefix === prefix)) return "NUG";
			return t("providerTypeCustom");
		};

		// Discovery may start returning a previously manual ID. Count and preview it once.
		const seen = new Set<string>();
		const addModel = (prefix: string, m: ModelOption) => {
			if (seen.has(m.value)) return;
			seen.add(m.value);
			let arr = byPrefix.get(prefix);
			if (!arr) {
				arr = [];
				byPrefix.set(prefix, arr);
			}
			arr.push(m);
		};
		const ensureEmpty = (prefix: string) => {
			if (!byPrefix.has(prefix)) byPrefix.set(prefix, []);
		};

		if (tokenDance?.connected)
			for (const m of tokenDance.models)
				addModel("tokendance", {
					value: `tokendance:${m.id}`,
					label: m.name || m.id,
					provider: "tokendance",
				});
		for (const m of codexModels) addModel("codex", m);
		for (const g of codexGroupModels ?? []) for (const m of g.models) addModel(g.prefix, m);
		for (const m of commandcodeModels) addModel("CommandCode", m);
		for (const m of antigravityModels) addModel("antigravity", m);
		for (const g of openaiByProvider) for (const m of g.models) addModel(g.prefix, m);
		for (const g of anthropicByProvider) for (const m of g.models) addModel(g.prefix, m);
		for (const g of geminiByProvider) for (const m of g.models) addModel(g.prefix, m);
		for (const g of nugByProvider) for (const m of g.models) addModel(g.prefix, m);

		for (const group of pluginProviderGroups ?? []) {
			for (const m of group.models) addModel(group.prefix, m);
		}
		for (const m of state.customModels) {
			const prefix = m.value.split(":")[0];
			if (prefix) addModel(prefix, m);
		}

		// Ensure platform providers always present
		for (const p of platformPrefixes) ensureEmpty(p);
		// A freshly installed plugin has no model catalog until `listModels` runs, but the
		// card must still appear or the provider looks like it failed to install.
		for (const prefix of pluginByPrefix.keys()) ensureEmpty(prefix);
		// Ensure multi-instance providers always present (even disabled)
		for (const p of state.customApiProviders) ensureEmpty(p.prefix);
		for (const p of state.nugProviders) ensureEmpty(p.prefix);

		// 草稿里被删掉的供应商：服务端下发的模型分组仍带着它们的 prefix，卡片必须跟着消失，
		// 否则「删除」在保存前看不到任何变化。放弃更改时 state 恢复，卡片自然回来。
		const draftPrefixes = new Set(
			[...state.customApiProviders, ...state.nugProviders].map((p) => p.prefix),
		);
		const savedProviders = [
			...savedProviderSnapshot.customApiProviders,
			...savedProviderSnapshot.nugProviders,
		];
		const savedById = new Map(savedProviders.map((provider) => [provider.id, provider]));
		const draftRemoved = new Set(
			savedProviders.map((p) => p.prefix).filter((prefix) => prefix && !draftPrefixes.has(prefix)),
		);

		return [...byPrefix]
			.filter(([prefix]) => !draftRemoved.has(prefix))
			.map(([prefix, models]) => {
				const plugin = pluginByPrefix.get(prefix);
				// Plugin providers sit in the platform column: like the builtins they are single
				// instance and cannot be added or removed from this page.
				const isPlatform = platformPrefixes.has(prefix) || plugin !== undefined;

				// Find provider config for multi-instance providers so local detail toggles
				// (provider.disabled) and overview toggles (disabledProviders) agree immediately.
				const match = !isPlatform
					? (state.customApiProviders.find((p) => p.prefix === prefix) ??
						state.nugProviders.find((p) => p.prefix === prefix))
					: undefined;
				const providerId = match?.id;
				// `disabledProviders` is a plain prefix set, so the overview toggle already
				// governs plugin providers without any extra wiring. Turning one off hides its
				// models; it deliberately does NOT stop the plugin, which may also contribute
				// tools and views.
				// CommandCode carries its own persisted flag (settings.commandCode.disabled,
				// which is what stops the provider server-side), so the overview reads the
				// draft directly and reflects a toggle before it is saved.
				const disabled =
					prefix === "tokendance"
						? tokenDanceDisabled
						: prefix === "CommandCode"
							? state.commandCode.disabled
							: prefix === "antigravity" && isPlatform
								? !state.antigravityEnabled
								: state.disabledProviders.has(prefix) || !!match?.disabled;

				// 开关在草稿中立即更新，排序等保存后再移动卡片。
				const savedMatch = providerId ? savedById.get(providerId) : undefined;
				const inactive =
					prefix === "tokendance"
						? savedProviderSnapshot.tokenDanceDisabled
						: prefix === "CommandCode"
							? savedProviderSnapshot.commandCode.disabled
							: prefix === "antigravity" && isPlatform
								? !savedProviderSnapshot.antigravityEnabled
								: savedProviderSnapshot.disabledProviders.includes(savedMatch?.prefix ?? prefix) ||
									!!savedMatch?.disabled;
				const label = match
					? match.name?.trim() || prefix || match.id
					: providerLabels[prefix]?.trim() || prefix;

				return {
					prefix,
					providerId,
					label:
						prefix === "tokendance" && tokenDance?.connected
							? tokenDance.name?.trim() || "TokenDance"
							: label,
					badgeLabel: plugin
						? t("providerBadgePlugin")
						: isPlatform
							? undefined
							: getBadgeLabel(prefix),
					models,
					disabled,
					autoExcluded: state.autoExcludedProviders.has(prefix),
					inactive,
					isPlatform,
					...(plugin?.pluginId ? { pluginId: plugin.pluginId } : {}),
					...(plugin?.contributionId ? { contributionId: plugin.contributionId } : {}),
					...(prefix === "antigravity" && antigravityAccountLabels.length
						? { accountLabels: antigravityAccountLabels }
						: {}),
				};
			})
			.sort(
				(a, b) =>
					Number(a.inactive) - Number(b.inactive) ||
					byName.compare(a.label, b.label) ||
					a.prefix.localeCompare(b.prefix, providerSortLocale),
			);
	}, [
		codexGroups,
		codexModels,
		codexGroupModels,
		commandcodeModels,
		antigravityModels,
		openaiByProvider,
		anthropicByProvider,
		geminiByProvider,
		nugByProvider,
		pluginProviderGroups,
		providerSortLocale,
		tokenDance,
		state.customModels,
		providerLabels,
		state.disabledProviders,
		state.autoExcludedProviders,
		state.customApiProviders,
		state.nugProviders,
		state.commandCode,
		savedProviderSnapshot,
		tokenDanceDisabled,
		antigravityAccountLabels,
		state.antigravityEnabled,
		t,
	]);

	// Resolve `?provider=` (a provider id or a model prefix) to a key the config view can
	// render: the provider id for multi-instance providers, the prefix for platform and
	// plugin providers. Anything else (an unknown or not-yet-loaded target, or a prefix
	// that only carries custom models) shows the overview rather than an empty detail.
	const selectedProvider = useMemo(() => {
		const target = search.provider;
		if (!target) return null;
		if (target === "tokendance") return tokenDance?.connected ? "tokendance" : null;
		if (target === "codex" || target === "CommandCode") return target;
		if (codexGroups?.some((group) => group.prefix === target)) return target;
		const configured = [...state.customApiProviders, ...state.nugProviders];
		if (
			target === "antigravity" &&
			(state.antigravityEnabled || !configured.some((p) => p.prefix === target))
		)
			return user?.role === "admin" ? target : null;
		const byId = configured.find((p) => p.id === target);
		if (byId) return byId.id;
		const lower = target.toLowerCase();
		const byPrefix =
			configured.find((p) => p.prefix === target) ??
			configured.find((p) => p.prefix?.toLowerCase() === lower);
		if (byPrefix) return byPrefix.id;
		return pluginProviderGroups?.some((group) => group.prefix === target) ? target : null;
	}, [
		search.provider,
		codexGroups,
		tokenDance?.connected,
		user?.role,
		state.antigravityEnabled,
		state.customApiProviders,
		state.nugProviders,
		pluginProviderGroups,
	]);

	// ── Provider label for detail panel ──
	/**
	 * Plugin provider models for the detail area, keyed by prefix.
	 *
	 * `providerModelsMap` is openai-only, so feeding it to a plugin provider's section
	 * always produced an empty list (`?? []`) — the overview cards read
	 * `pluginProviderGroups` correctly, which is exactly why the card showed models while
	 * the detail list below the iframe stayed empty.
	 */
	const pluginModelsByPrefix = useMemo(() => {
		const map: Record<string, ModelOption[]> = {};
		for (const group of pluginProviderGroups ?? []) map[group.prefix] = group.models;
		return map;
	}, [pluginProviderGroups]);

	/**
	 * Owning plugin for the selected provider, or undefined for builtins.
	 *
	 * A plugin provider is addressed by its prefix (it is single-instance, like the
	 * builtins), so this is a prefix lookup against the groups built above.
	 */
	const selectedPluginProvider = useMemo(() => {
		if (!selectedProvider) return undefined;
		const group = providerGroups.find((item) => item.prefix === selectedProvider);
		if (!group?.pluginId || !group.contributionId) return undefined;
		return { pluginId: group.pluginId, contributionId: group.contributionId };
	}, [selectedProvider, providerGroups]);

	const selectedProviderLabel =
		providerGroups.find((group) => (group.providerId ?? group.prefix) === selectedProvider)
			?.label ??
		selectedProvider ??
		"";

	/** Model prefix of the selected provider: multi-instance ones are selected by id. */
	const selectedProviderPrefix = useMemo(() => {
		if (!selectedProvider) return null;
		const configured =
			state.customApiProviders.find((p) => p.id === selectedProvider) ??
			state.nugProviders.find((p) => p.id === selectedProvider);
		return configured ? configured.prefix || null : selectedProvider;
	}, [selectedProvider, state.customApiProviders, state.nugProviders]);

	// ── Auto-fetch models after a manual save ──
	// Triggered by handleSave (only when a provider is being edited). Refreshes the
	// model list for the selected provider. Windows are not filled in here: the model
	// catalog supplies them, and a stored value would pin this provider entry for good.
	const autoFetchAndFill = useCallback(async () => {
		const providerId = selectedProvider;
		if (!providerId) return;
		// Platform providers (codex / commandcode) manage their own model lists.
		if (["codex", "CommandCode"].includes(providerId)) return;
		if (codexGroups?.some((group) => group.prefix === providerId)) return;

		const customApi = state.customApiProviders.find((p) => p.id === providerId);
		const nug = state.nugProviders.find((p) => p.id === providerId);
		const isGemini = customApi ? isGeminiProtocol(customApi.protocol) : false;

		try {
			if (customApi) {
				if (!customApi.apiKey) return;
				if (isGemini) {
					await api.geminiRefreshProviderModels(providerId);
				} else if (isAnthropicProtocol(customApi.protocol)) {
					await api.anthropicRefreshProviderModels(providerId);
				} else {
					await api.openaiRefreshProviderModels(providerId);
				}
			} else if (nug) {
				if (!nug.apiKey || !nug.baseUrl) return;
				await api.nugRefreshProviderModels(providerId);
			} else {
				return;
			}
		} catch {
			// Refresh failed (network/credentials) — skip auto-fill silently.
			return;
		}

		// The refreshed listing changes model lists and the windows their rows show.
		await qc.invalidateQueries({ queryKey: ["admin", "settings"] });
		await qc.invalidateQueries({ queryKey: ["settings"] });
		await qc.invalidateQueries({ queryKey: modelCatalogKeys.all });
	}, [selectedProvider, state, qc]);
	autoFetchAndFillRef.current = autoFetchAndFill;

	if (isTokenDanceCallback) return <Outlet />;
	if (isLoading) {
		return (
			<Stack gap="md" p="md" aria-busy="true" data-testid="providers-settings-skeleton">
				<Group justify="space-between">
					<Title order={2}>{t(isAddingProvider ? "addProvider" : "providersTitle")}</Title>
					{isAddingProvider && (
						<Button
							variant="subtle"
							onClick={() =>
								void navigate({ to: "/settings/providers", search: {}, replace: true })
							}
						>
							{t("addProviderBack")}
						</Button>
					)}
				</Group>
				<Skeleton height={42} />
				<Skeleton height={180} />
				<Skeleton height={240} />
			</Stack>
		);
	}

	if (isAddingProvider) {
		return (
			<TokenDanceAddContext
				value={
					user?.role === "admin"
						? { login: tokenDanceLogin, restoredAddPage, consumeRestoredAddPage }
						: null
				}
			>
				<ProviderAddContext value={handleAddProvider}>
					<ProviderImportContext value={importContext}>
						{restoreFetchError && (
							<Alert color="yellow">
								{t("tokendance.settingsUnavailable")}
								<Button
									size="xs"
									variant="light"
									onClick={() => setReturnEpoch((value) => value + 1)}
								>
									{t("tokendance.retryRestore")}
								</Button>
							</Alert>
						)}
						<Outlet />
					</ProviderImportContext>
				</ProviderAddContext>
			</TokenDanceAddContext>
		);
	}

	// ── Render overview or config view ──
	const renderContent = () => {
		if (selectedProvider === "antigravity") {
			return (
				<ProviderConfigView
					providerLabel="Antigravity"
					onClose={() => setSelectedProvider(null)}
					header={
						<AutoParticipationSwitch
							prefix="antigravity"
							participates={!state.autoExcludedProviders.has("antigravity")}
							savedParticipates={
								!savedProviderSnapshot.autoExcludedProviders.includes("antigravity")
							}
							onChange={(participates) => dispatchers.setAutoExcluded("antigravity", !participates)}
						/>
					}
				>
					<AntigravitySection
						enabled={state.antigravityEnabled}
						savedEnabled={savedProviderSnapshot.antigravityEnabled}
						onToggleEnabled={(enabled) => dispatchers.setPlatformDisabled("antigravity", !enabled)}
						hiddenModels={state.hiddenModels}
						onToggleHidden={dispatchers.toggleHidden}
					/>
				</ProviderConfigView>
			);
		}
		if (selectedProvider) {
			return (
				<ProviderConfigView
					// The Codex page links straight to a group: start that page at the top.
					key={
						codexGroups?.some((g) => g.prefix === selectedProvider) ? selectedProvider : undefined
					}
					providerLabel={selectedProviderLabel}
					initialSection={
						providerGroups.some((group) => group.providerId === selectedProvider)
							? search.section === "models"
								? "models"
								: "connection"
							: undefined
					}
					onClose={() => setSelectedProvider(null)}
					header={
						selectedProviderPrefix ? (
							<AutoParticipationSwitch
								prefix={selectedProviderPrefix}
								participates={!state.autoExcludedProviders.has(selectedProviderPrefix)}
								savedParticipates={
									!savedProviderSnapshot.autoExcludedProviders.includes(selectedProviderPrefix)
								}
								onChange={(participates) =>
									dispatchers.setAutoExcluded(selectedProviderPrefix, !participates)
								}
							/>
						) : undefined
					}
				>
					{selectedProvider === "tokendance" && tokenDance?.connected ? (
						<TokenDanceSection
							connection={tokenDance}
							toolResultImages={state.tokenDanceToolResultImages}
							onToolResultImagesChange={(value) =>
								dispatch({ type: "SET_TOKENDANCE_TOOL_IMAGES", value })
							}
							enabled={!tokenDanceDisabled}
							onToggleEnabled={() =>
								dispatchers.setPlatformDisabled("tokendance", !tokenDanceDisabled)
							}
							hiddenModels={state.hiddenModels}
							onToggleHidden={dispatchers.toggleHidden}
							onBatchToggleHidden={dispatchers.batchToggleHidden}
							onModelAction={handleModelAction}
							onLogin={(choice) => tokenDanceLogin(undefined, choice)}
							onChanged={refreshTokenDanceSettings}
							onDeleted={() => setSelectedProvider(null)}
						/>
					) : (
						<ProviderSectionContent
							providerKey={selectedProvider}
							pluginProvider={selectedPluginProvider}
							codexGroups={codexGroups}
							codexModelIds={settings?.codexModels ?? []}
							onCodexGroupsChanged={refreshCodexGroups}
							onOpenProvider={setSelectedProvider}
							state={state}
							dispatchers={dispatchers}
							onPersistedKeyChanged={syncPersistedProviderKey}
							providerModelsMap={providerModelsMap}
							commandcodeModels={commandcodeModels}
							pluginModelsByPrefix={pluginModelsByPrefix}
							anthropicModelsMap={anthropicModelsMap}
							nugModelsMap={nugModelsMap}
							geminiModelsMap={geminiModelsMap}
							isCustomApiProviderDirty={isCustomApiProviderDirty}
							isNugProviderDirty={isNugProviderDirty}
							getPrefixError={getPrefixError}
							getUniquePrefix={getUniquePrefix}
							onModelAction={handleModelAction}
							onSaveBeforeRefresh={confirmSaveBeforeRefresh}
							onSaveBeforeNugAction={saveBeforeNugAction}
							onNugLoginSuccess={saveNugLoginResult}
							onRefreshCommandCodeModels={refreshCommandCodeModels}
						/>
					)}
				</ProviderConfigView>
			);
		}

		return (
			<ProviderOverviewView
				groups={providerGroups}
				hiddenModels={state.hiddenModels}
				onToggleProviderDisabled={(prefix) => {
					// 平台集成（codex / Command Code / TokenDance）的开关一律写成草稿，
					// 由底部保存条统一提交 —— 见 PLATFORM_PROVIDER_PREFIXES 的约定。
					const group = providerGroups.find((item) => item.prefix === prefix);
					if (group?.isPlatform && isPlatformProviderPrefix(prefix)) {
						dispatchers.setPlatformDisabled(prefix, !group.disabled);
						return;
					}
					dispatchers.toggleProviderDisabled(prefix);
				}}
				onOpenProviderConfig={setSelectedProvider}
				claudeCliVersion={
					// dynamic JSON structure
					(settings as any)?.clientFingerprint?.claudeCliVersion
				}
				// dynamic JSON structure
				defaultClaudeCliVersion={(settings as any)?.defaultClaudeCliVersion}
			/>
		);
	};

	return (
		<>
			{restoreFetchError && (
				<Alert color="yellow">
					{t("tokendance.settingsUnavailable")}
					<Button size="xs" variant="light" onClick={() => setReturnEpoch((value) => value + 1)}>
						{t("tokendance.retryRestore")}
					</Button>
				</Alert>
			)}
			{restoreError && (
				<Alert color="yellow" onClose={() => setRestoreError(false)} withCloseButton>
					{t("tokendance.draftUnavailable")}
				</Alert>
			)}
			<Box
				style={{
					height: isMobile ? undefined : "calc(100vh - 80px)",
					display: "flex",
					flexDirection: "column",
					overflow: "hidden",
				}}
			>
				<Stack
					gap="md"
					style={{
						flex: 1,
						padding: "var(--mantine-spacing-md)",
						minHeight: 0,
						overflow: "hidden",
					}}
				>
					<Group gap="xs" justify="space-between">
						<Title order={2}>{t("providersTitle")}</Title>
						<Button
							size="xs"
							variant="subtle"
							onClick={() => {
								if (canManageModels()) void navigate({ to: "/settings/models" });
							}}
						>
							{t("providerFlowSettings")}
						</Button>
					</Group>
					<CredentialMigrationAlert settings={settings} />
					{!settingsFeatureCapability.patchSupported && (
						<Alert color="yellow" variant="light" title={t("settingsPatchUnsupportedWarning")}>
							{t("settingsPatchUnsupportedWarningDesc")}
						</Alert>
					)}

					<Box style={{ flex: 1, overflowY: "auto", overflowX: "hidden", minHeight: 0 }}>
						{renderContent()}
					</Box>
				</Stack>
			</Box>

			<Affix position={{ bottom: `calc(24px + ${SAFE_AREA_INSET_BOTTOM})`, right: 24 }}>
				<Transition transition="slide-up" mounted={providerSettingsDirty}>
					{(styles) => (
						<Group
							gap="xs"
							style={{
								...styles,
								boxShadow: "0 4px 14px rgba(0, 0, 0, 0.25)",
								borderRadius: 8,
							}}
						>
							<Button variant="subtle" size="md" onClick={handleDiscard}>
								{t("unsavedDiscard")}
							</Button>
							<Button
								onClick={handleSave}
								loading={updateMutation.isPending}
								disabled={!settingsFeatureCapability.patchSupported}
								title={
									!settingsFeatureCapability.patchSupported
										? t("settingsPatchUnsupportedWarningDesc")
										: undefined
								}
								size="md"
								style={{
									animation: highlight ? "providersPulse 1.5s ease" : undefined,
								}}
							>
								{t("unsavedSave")}
							</Button>
						</Group>
					)}
				</Transition>
			</Affix>

			<style>{`
				@keyframes providersPulse {
					0% { box-shadow: 0 0 0 0 var(--mantine-color-indigo-5); }
					40% { box-shadow: 0 0 0 10px transparent; }
					100% { box-shadow: 0 4px 14px rgba(0, 0, 0, 0.25); }
				}
			`}</style>
			{detailModel && (
				<Suspense fallback={<Skeleton height={36} />}>
					<ModelPriceModal
						model={detailModel}
						opened
						onClose={() => setDetailModel(null)}
						defaultModel={instance?.defaultModel}
						summaryModel={instance?.summaryModel}
						hasUnsavedChanges={instance?.isDirty}
						onSetAsDefaultModel={
							instance?.initialized
								? (value) => {
										instance.setDefaultModel(value);
										void navigate({ to: "/settings/models" });
									}
								: undefined
						}
						onSetAsSummaryModel={
							instance?.initialized
								? (value) => {
										instance.setSummaryModel(value);
										void navigate({ to: "/settings/models" });
									}
								: undefined
						}
					/>
				</Suspense>
			)}
			<ModelTestDialog
				opened={testingModel !== null}
				onClose={() => setTestingModel(null)}
				modelValue={testingModel ?? ""}
			/>
		</>
	);
}

// ── Provider Section Content ──
// providerKey is either a platform prefix (codex) or a provider ID

interface ProviderSectionContentProps {
	providerKey: string;
	/**
	 * Owning plugin when the selected provider comes from a plugin. Matched by prefix in
	 * `providerGroups`, because `providerKey` for a plugin provider IS its prefix (plugin
	 * providers are single-instance, like the builtins).
	 */
	pluginProvider?: { pluginId: string; contributionId: string };
	codexGroups?: CodexGroupOption[];
	codexModelIds: string[];
	/** Codex groups are saved at once, outside this page's draft. */
	onCodexGroupsChanged: () => Promise<void>;
	onOpenProvider: (key: string | null) => void;
	state: ProvidersState;
	dispatchers: ReturnType<typeof useProvidersDispatch>;
	onPersistedKeyChanged: (target: ProviderKeyTarget, apiKey: string) => void;
	providerModelsMap: Record<string, ModelOption[]>;
	/** Command Code 的模型（已带 `CommandCode:` 前缀），由后端从 Provider API 拉取并缓存。 */
	commandcodeModels: ModelOption[];
	/** Plugin provider models keyed by prefix (the detail area's source for plugin providers). */
	pluginModelsByPrefix: Record<string, ModelOption[]>;
	anthropicModelsMap: Record<string, ModelOption[]>;
	nugModelsMap: Record<string, ModelOption[]>;
	geminiModelsMap: Record<string, ModelOption[]>;
	isCustomApiProviderDirty: (id: string) => boolean;
	isNugProviderDirty: (id: string) => boolean;
	getPrefixError: (prefix: string, id: string) => string | undefined;
	getUniquePrefix: (base: string, id: string) => string;
	onModelAction: ModelAction;
	onSaveBeforeRefresh: () => Promise<boolean>;
	onSaveBeforeNugAction: () => Promise<boolean>;
	onNugLoginSuccess: (providerId: string, apiKey: string, username: string) => Promise<boolean>;
	/** 刷新 Command Code 的模型列表（草稿未保存时由页面负责先落盘）。 */
	onRefreshCommandCodeModels: () => Promise<void>;
}

function ProviderSectionContent({
	providerKey,
	pluginProvider,
	codexGroups,
	codexModelIds,
	onCodexGroupsChanged,
	onOpenProvider,
	state,
	dispatchers,
	onPersistedKeyChanged,
	providerModelsMap,
	commandcodeModels,
	pluginModelsByPrefix,
	anthropicModelsMap,
	nugModelsMap,
	geminiModelsMap,
	isCustomApiProviderDirty,
	isNugProviderDirty,
	getPrefixError,
	getUniquePrefix,
	onModelAction,
	onSaveBeforeRefresh,
	onSaveBeforeNugAction,
	onNugLoginSuccess,
	onRefreshCommandCodeModels,
}: ProviderSectionContentProps) {
	// Platform providers: matched by prefix
	if (providerKey === "CommandCode") {
		return (
			<CommandCodeSection
				value={state.commandCode}
				onChange={dispatchers.setCommandCode}
				onPersistedKeyChanged={(apiKey) => onPersistedKeyChanged({ kind: "command-code" }, apiKey)}
				onToggleDisabled={() =>
					dispatchers.setPlatformDisabled("CommandCode", !state.commandCode.disabled)
				}
				models={commandcodeModels}
				hiddenModels={state.hiddenModels}
				onToggleHidden={dispatchers.toggleHidden}
				onBatchToggleHidden={dispatchers.batchToggleHidden}
				customModels={state.customModels}
				onCustomModelsChange={dispatchers.setCustomModels}
				onModelAction={onModelAction}
				onRefreshModels={onRefreshCommandCodeModels}
			/>
		);
	}

	const codexGroup = codexGroups?.find((group) => group.prefix === providerKey);
	if (codexGroup) {
		return (
			<CodexGroupSection
				key={codexGroup.id}
				group={codexGroup}
				modelIds={codexModelIds}
				onChanged={onCodexGroupsChanged}
				onDeleted={() => onOpenProvider(null)}
				hiddenModels={state.hiddenModels}
				onToggleHidden={dispatchers.toggleHidden}
				onBatchToggleHidden={dispatchers.batchToggleHidden}
				customModels={state.customModels}
				onCustomModelsChange={dispatchers.setCustomModels}
				onModelAction={onModelAction}
			/>
		);
	}

	if (providerKey === "codex") {
		return (
			<CodexSection
				onGroupsChanged={onCodexGroupsChanged}
				onOpenGroup={onOpenProvider}
				hiddenModels={state.hiddenModels}
				onToggleHidden={dispatchers.toggleHidden}
				customModels={state.customModels}
				onCustomModelsChange={dispatchers.setCustomModels}
				onModelAction={onModelAction}
			/>
		);
	}

	// Plugin providers: the plugin either ships its own `provider-settings` view or falls
	// back to the host's schema-driven form. Checked before the multi-instance lookups
	// because a plugin prefix can never be a custom-API or NUG provider id.
	if (pluginProvider) {
		return (
			<PluginProviderSection
				pluginId={pluginProvider.pluginId}
				contributionId={pluginProvider.contributionId}
				// Model controls are host state, so they are threaded in exactly as they are for
				// the builtin sections above. Without this a plugin provider had no way to hide a
				// model, override a context window or run the model tester: those live behind
				// `/api/settings`, which the plugin's sandboxed iframe cannot reach.
				models={{
					// `providerKey` is the provider's prefix for a plugin provider — the key of
					// `pluginModelsByPrefix` and of every model value inside it.
					prefix: providerKey,
					models: pluginModelsByPrefix[providerKey] ?? [],
					hiddenModels: state.hiddenModels,
					onToggleHidden: dispatchers.toggleHidden,
					onBatchToggleHidden: dispatchers.batchToggleHidden,
					customModels: state.customModels,
					onCustomModelsChange: dispatchers.setCustomModels,
					onModelAction,
				}}
			/>
		);
	}

	// Multi-instance providers: matched by ID (immutable, survives prefix edits)
	const customApiMatch = state.customApiProviders.find((p) => p.id === providerKey);
	if (customApiMatch) {
		return (
			<CustomApiProviderSection
				provider={customApiMatch}
				onProvidersChange={dispatchers.setCustomApiProviders}
				onPersistedKeyChanged={(apiKey) =>
					onPersistedKeyChanged({ kind: "custom", id: customApiMatch.id }, apiKey)
				}
				openAIProviderModelsMap={providerModelsMap}
				anthropicProviderModelsMap={anthropicModelsMap}
				geminiProviderModelsMap={geminiModelsMap}
				hiddenModels={state.hiddenModels}
				onToggleHidden={dispatchers.toggleHidden}
				onBatchToggleHidden={dispatchers.batchToggleHidden}
				isProviderDirty={isCustomApiProviderDirty}
				customModels={state.customModels}
				onCustomModelsChange={dispatchers.setCustomModels}
				getPrefixError={getPrefixError}
				getUniquePrefix={getUniquePrefix}
				onModelAction={onModelAction}
				onSaveBeforeRefresh={onSaveBeforeRefresh}
				onToggleProviderDisabled={dispatchers.toggleProviderDisabled}
			/>
		);
	}
	const nugMatch = state.nugProviders.find((p) => p.id === providerKey);
	if (nugMatch) {
		return (
			<NUGProvidersSection
				providers={[nugMatch]}
				onProvidersChange={dispatchers.setNugProviders}
				onPersistedKeyChanged={(id, apiKey) => onPersistedKeyChanged({ kind: "nug", id }, apiKey)}
				providerModelsMap={nugModelsMap}
				hiddenModels={state.hiddenModels}
				onToggleHidden={dispatchers.toggleHidden}
				isProviderDirty={isNugProviderDirty}
				customModels={state.customModels}
				onCustomModelsChange={dispatchers.setCustomModels}
				getPrefixError={getPrefixError}
				getUniquePrefix={getUniquePrefix}
				onModelAction={onModelAction}
				onSaveBeforeRefresh={onSaveBeforeRefresh}
				onSaveBeforeNugAction={onSaveBeforeNugAction}
				onLoginSuccess={onNugLoginSuccess}
			/>
		);
	}
	return null;
}
