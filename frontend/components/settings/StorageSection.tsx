import {
	Accordion,
	Alert,
	Badge,
	Button,
	Divider,
	Group,
	Loader,
	Modal,
	Paper,
	Progress,
	Select,
	Stack,
	Tabs,
	Text,
	Tooltip,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { STORAGE_CATEGORY_KEYS } from "@shared/storage-categories";
import {
	IconAlertTriangle,
	IconBox,
	IconCamera,
	IconDatabase,
	IconFileCode,
	IconGitBranch,
	IconLock,
	IconPaperclip,
	IconPhoto,
	IconRefresh,
	IconShare,
	IconTrash,
} from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	useDatabaseCapability,
	useStorageCapability,
	useStorageCleanupOperationCapabilities,
	useStorageDatabaseCleanupCapabilities,
	useStorageDatabasePreviewCapability,
} from "../../hooks/usePlatform";
import {
	api,
	type DatabaseCleanupBlockedItem,
	type DatabaseCleanupNarratorSample,
	type DatabaseCleanupPreviewResult,
	type DatabaseCleanupTarget,
	type DatabaseStorageBreakdown,
	type DatabaseVacuumResult,
	type StorageCategoryJobState,
	type StorageCategoryKey,
	type StorageCategoryResult,
	type StorageScanJobState,
	type StorageScanResult,
} from "../../lib/api";
import { formatLocaleDateTime, formatLocaleTime } from "../../lib/intl-format";
import { useConfirmDialog } from "../common/confirm-dialog-context";
import { SESSION_CLEANUP_QUERY_KEY, SessionCleanupCard } from "./SessionCleanupCard";

function formatBytes(bytes: number): string {
	if (bytes === 0) return "0 B";
	const units = ["B", "KB", "MB", "GB", "TB"];
	const i = Math.floor(Math.log(bytes) / Math.log(1024));
	const val = bytes / 1024 ** i;
	return `${val.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatDateTime(value: string | null | undefined): string {
	if (!value) return "—";
	return formatLocaleDateTime(value);
}

function fallbackDiagnosticMessage(value?: {
	reason?: string;
	message?: string;
	error?: string;
	code?: string;
}): string | undefined {
	return value?.reason ?? value?.message ?? value?.error ?? value?.code;
}

function getDatabaseBreakdown(category?: StorageCategoryResult): DatabaseStorageBreakdown | null {
	const details = category?.details as Partial<DatabaseStorageBreakdown> | undefined;
	if (!details) return null;
	if (
		typeof details.mainBytes !== "number" ||
		typeof details.walBytes !== "number" ||
		typeof details.shmBytes !== "number" ||
		typeof details.cleanupCandidates !== "object"
	) {
		return null;
	}
	return details as DatabaseStorageBreakdown;
}

/** The file sets beside the main database that hold something; none from servers that predate them. */
function separateStores(details: DatabaseStorageBreakdown | null) {
	const bytes = (store: DatabaseStorageBreakdown["searchIndexStore"]) =>
		store ? store.mainBytes + store.walBytes + store.shmBytes : 0;
	return [
		{
			bytes: bytes(details?.searchIndexStore),
			line: "storageDatabaseSearchIndexStore",
			title: "storageDatabaseUsageSearchIndexStore",
			stats: "storageDatabaseUsageSearchIndexStoreStats",
		},
		{
			bytes: bytes(details?.prefixSnapshotStore),
			line: "storageDatabasePrefixSnapshotStore",
			title: "storageDatabaseUsagePrefixSnapshotStore",
			stats: "storageDatabaseUsagePrefixSnapshotStoreStats",
		},
	].filter((store) => store.bytes > 0);
}

function isNarratorSample(
	sample: DatabaseCleanupPreviewResult["samples"][number],
): sample is DatabaseCleanupNarratorSample {
	return sample.type === "narrator";
}

const CATEGORY_ICONS: Record<string, React.ReactNode> = {
	database: <IconDatabase size={18} />,
	uploads: <IconPhoto size={18} />,
	chatAttachments: <IconPaperclip size={18} />,
	shares: <IconShare size={18} />,
	worktrees: <IconGitBranch size={18} />,
	treeSnapshots: <IconCamera size={18} />,
	requestRecordings: <IconFileCode size={18} />,
	savedRequestRecordings: <IconFileCode size={18} />,
	dormantIgnored: <IconLock size={18} />,
	containers: <IconBox size={18} />,
};

const CATEGORY_COLORS: Record<string, string> = {
	database: "blue",
	uploads: "grape",
	chatAttachments: "pink",
	shares: "teal",
	worktrees: "orange",
	treeSnapshots: "violet",
	requestRecordings: "blue",
	savedRequestRecordings: "grape",
	dormantIgnored: "yellow",
	containers: "cyan",
};
/**
 * Categories rendered as cards, in display order. Must cover every category the
 * scan reports, otherwise a category's bytes land in the total with no card to
 * explain them.
 */
const DISPLAYED_CATEGORY_KEYS = STORAGE_CATEGORY_KEYS;

function categoryMessageKey(key: string): string {
	return `storage${key.charAt(0).toUpperCase()}${key.slice(1)}`;
}

function formatScanDetail(
	detail: { done: number; total: number | null } | null,
	filesVisited: (count: number) => string,
): string {
	if (!detail) return "";
	if (detail.total == null) return ` (${filesVisited(detail.done)})`;
	return ` (${detail.done}/${detail.total})`;
}

// Nested rows need a subtle tint that differs from the card body in both color schemes.
const NESTED_ROW_BG = "light-dark(var(--mantine-color-gray-0), var(--mantine-color-dark-6))";

type SessionCleanupTarget = Extract<DatabaseCleanupTarget, "archivedSessions" | "staleSessions">;

const STALE_SESSION_DEFAULT_DAYS = 90;
const STALE_SESSION_DAY_OPTIONS = ["30", "90", "180", "365"];

interface CleanupTarget {
	key: string;
	target: "uploads" | "chatAttachments" | "shares" | "containers";
	labelKey: string;
}

const CLEANUP_TARGETS: CleanupTarget[] = [
	{ key: "uploads", target: "uploads", labelKey: "storageCleanupUploads" },
	{
		key: "chatAttachments",
		target: "chatAttachments",
		labelKey: "storageCleanupChatAttachments",
	},
	{ key: "shares", target: "shares", labelKey: "storageCleanupShares" },
	{ key: "containers", target: "containers", labelKey: "storageCleanupContainers" },
];

export function StorageSection({ refreshToken = 0 }: { refreshToken?: number }) {
	const { t } = useTranslation("settings");
	const confirm = useConfirmDialog();
	const rawDatabaseCapability = useDatabaseCapability();
	const {
		scanSupported,
		scanReason,
		cachedSupported,
		vacuumSupported,
		vacuumReason,
		healthState: storageHealthState,
		healthReady: storageHealthReady,
		healthError: storageHealthError,
		healthFetching: storageHealthFetching,
		refetchHealth,
	} = useStorageCapability();
	const storageHealthLoadingMessage = t("storageHealthLoading");
	const storageHealthErrorMessage = storageHealthError?.message?.trim() || t("storageHealthError");
	const storageHealthDisabledReason =
		storageHealthState === "loading"
			? storageHealthLoadingMessage
			: storageHealthState === "error"
				? storageHealthErrorMessage
				: undefined;
	const databaseCapability = storageHealthReady ? rawDatabaseCapability : undefined;
	const databaseUnsupportedReason = databaseCapability?.reason;
	const databaseCompatibilityInfo = databaseCapability
		? t("storageDatabaseCompatibilityInfo", {
				owner: databaseCapability.mainSchemaOwner ?? "—",
				ftsRepair: t(databaseCapability.ftsRepair ? "yes" : "no", { ns: "common" }),
			})
		: null;
	const databasePreviewDisabledReason =
		storageHealthDisabledReason ?? t("storageDatabasePreviewUnsupported");
	const rawCleanupOperationCapabilities = useStorageCleanupOperationCapabilities();
	// Derived from the capability map rather than hand-enumerated. The previous
	// literal listed each target explicitly, which means a newly added target keeps
	// `supported: true` while health is still loading — i.e. its cleanup button is
	// live before the backend has confirmed anything, and nothing fails to compile to
	// say so.
	const cleanupOperationCapabilities = useMemo(
		() =>
			storageHealthReady
				? rawCleanupOperationCapabilities
				: (Object.fromEntries(
						Object.entries(rawCleanupOperationCapabilities).map(([key, capability]) => [
							key,
							{ ...capability, supported: false, reason: storageHealthDisabledReason },
						]),
					) as typeof rawCleanupOperationCapabilities),
		[rawCleanupOperationCapabilities, storageHealthDisabledReason, storageHealthReady],
	);
	const rawDatabaseCleanupCapabilities = useStorageDatabaseCleanupCapabilities();
	const databaseCleanupCapabilities = storageHealthReady
		? rawDatabaseCleanupCapabilities
		: {
				archivedSessions: {
					...rawDatabaseCleanupCapabilities.archivedSessions,
					supported: false,
					reason: storageHealthDisabledReason,
				},
				staleSessions: {
					...rawDatabaseCleanupCapabilities.staleSessions,
					supported: false,
					reason: storageHealthDisabledReason,
				},
			};
	const rawDatabasePreviewCapability = useStorageDatabasePreviewCapability();
	const databasePreviewCapability = storageHealthReady
		? rawDatabasePreviewCapability
		: { supported: false };
	const scanDisabledReason =
		storageHealthDisabledReason ?? scanReason ?? t("storageScanUnsupported");
	const [scanResult, setScanResult] = useState<StorageScanResult | null>(null);
	const refreshedToken = useRef(0);
	const [tab, setTab] = useState<string>("summary");
	const [categoryJobs, setCategoryJobs] = useState<StorageCategoryJobState[]>([]);
	const toastedErrors = useRef(new Set<string>());
	const [cleaningTarget, setCleaningTarget] = useState<string | null>(null);
	const queryClient = useQueryClient();
	const [databaseTarget, setDatabaseTarget] = useState<SessionCleanupTarget | null>(null);
	const [databaseOlderThanDays, setDatabaseOlderThanDays] = useState(STALE_SESSION_DEFAULT_DAYS);
	const [databasePreview, setDatabasePreview] = useState<DatabaseCleanupPreviewResult | null>(null);
	const [databasePreviewLoading, setDatabasePreviewLoading] = useState(false);
	const [databasePreviewMeasuring, setDatabasePreviewMeasuring] = useState(false);
	const [databasePreviewError, setDatabasePreviewError] = useState<string | null>(null);
	const [databaseCleaning, setDatabaseCleaning] = useState(false);
	const [databaseVacuuming, setDatabaseVacuuming] = useState(false);
	const [legacyDumpsClearing, setLegacyDumpsClearing] = useState(false);
	// Aborts only the status-polling fetches on unmount. The scan itself is a server-side
	// background job: leaving this page neither cancels nor restarts it.
	const pollAbortRef = useRef<AbortController | null>(null);
	const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	/**
	 * False once this component has unmounted.
	 *
	 * Needed because the unmount cleanup can run WHILE a request is in flight, and a
	 * `.then` that lands afterwards would start a fresh 500ms polling chain with no
	 * cleanup left to stop it — it then runs until the job reaches a terminal state.
	 * Bounded, but it keeps fetching (and calling setState on an unmounted tree) for
	 * as long as the scan lasts. Both async entry points check this before starting
	 * to poll.
	 */
	const mountedRef = useRef(true);

	const applyJobState = (state: StorageScanJobState) => {
		const jobs = state.categoryJobs ?? [];
		setCategoryJobs(jobs);
		if (state.result) {
			setScanResult(state.result);
		} else if (state.categories.length > 0) {
			for (const cat of state.categories) upsertCategory(cat);
		}
		for (const job of jobs) {
			if (job.status !== "error" || !job.error) continue;
			const token = `${job.key}:${job.finishedAt ?? job.error}`;
			if (toastedErrors.current.has(token)) continue;
			toastedErrors.current.add(token);
			console.error("Storage scan failed:", job.error);
			notifications.show({
				color: "red",
				message: job.error || t("storageScanFailed"),
			});
		}
		return !jobs.some((job) => job.status === "running");
	};

	const jobFor = (key: string) => categoryJobs.find((job) => job.key === key);
	const categoryRunning = (key: string) => jobFor(key)?.status === "running";
	const anyRunning = categoryJobs.some((job) => job.status === "running");

	const stopPolling = () => {
		if (pollTimerRef.current) {
			clearTimeout(pollTimerRef.current);
			pollTimerRef.current = null;
		}
		pollAbortRef.current?.abort();
		pollAbortRef.current = null;
	};

	const pollScanStatus = () => {
		stopPolling();
		const controller = new AbortController();
		pollAbortRef.current = controller;
		const tick = async () => {
			try {
				const res = await api.getStorageScanStatus(controller.signal);
				const finished = applyJobState(res.state);
				if (!finished && !controller.signal.aborted) {
					pollTimerRef.current = setTimeout(() => void tick(), 500);
				}
			} catch (err) {
				if ((err as Error).name !== "AbortError") {
					// Transient polling failures shouldn't kill the scan indicator; retry once per tick.
					pollTimerRef.current = setTimeout(() => void tick(), 1000);
				}
			}
		};
		void tick();
	};

	// unmount-only cleanup; stopPolling is stable
	useEffect(() => {
		// StrictMode replays this effect: cleanup sets the flag false, and the replay
		// must set it true again. Otherwise the flag stays false for the life of the
		// page and every scan response is dropped.
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			stopPolling();
		};
	}, []);

	// Resume an in-flight background scan after remounting (navigating away and back).
	// mount-only resume; handlers are stable
	useEffect(() => {
		let active = true;
		api
			.getStorageScanStatus()
			.then((res) => {
				if (!active || !mountedRef.current) return;
				if (res.state.categoryJobs?.some((job) => job.status === "running")) {
					applyJobState(res.state);
					pollScanStatus();
					return;
				}
				// A terminal state is also worth applying: a scan that finished while this
				// page was closed used to be ignored, so the reader came back to empty rows.
				applyJobState(res.state);
			})
			.catch(() => {});
		return () => {
			active = false;
		};
	}, []);

	useEffect(() => {
		if (!cachedSupported) return;
		let cancelled = false;
		api
			.getCachedStorage()
			.then((res) => {
				if (cancelled || !res.cached || !res.data) return;
				// The job state is newer for any category it already holds. A cache
				// response that arrives later must not replace those with a partial set.
				setScanResult((current) => {
					if (!current) return res.data ?? null;
					const byKey = new Map(res.data?.categories.map((cat) => [cat.key, cat]) ?? []);
					for (const cat of current.categories) byKey.set(cat.key, cat);
					const categories = [...byKey.values()];
					return {
						categories,
						totalBytes: categories
							.filter((cat) => !cat.unavailable)
							.reduce((sum, cat) => sum + cat.sizeBytes, 0),
						scannedAt: Math.max(current.scannedAt, res.data?.scannedAt ?? 0),
					};
				});
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [cachedSupported]);

	useEffect(() => {
		if (!databaseTarget) return;
		if (!databasePreviewCapability.supported) {
			setDatabasePreview(null);
			setDatabasePreviewLoading(false);
			setDatabasePreviewError(databasePreviewDisabledReason);
			return;
		}
		const controller = new AbortController();
		const { signal } = controller;
		const input = {
			target: databaseTarget,
			olderThanDays: databaseTarget === "archivedSessions" ? undefined : databaseOlderThanDays,
			sampleLimit: 8,
		};
		setDatabasePreviewLoading(true);
		setDatabasePreviewMeasuring(false);
		setDatabasePreviewError(null);
		void (async () => {
			let plan: DatabaseCleanupPreviewResult;
			try {
				plan = await api.previewDatabaseCleanup({ ...input, statistics: false }, signal);
			} catch (error) {
				if (signal.aborted) return;
				setDatabasePreview(null);
				setDatabasePreviewError(
					error instanceof Error ? error.message : t("storageDatabasePreviewFailed"),
				);
				setDatabasePreviewLoading(false);
				return;
			}
			if (signal.aborted) return;
			setDatabasePreview(plan);
			setDatabasePreviewLoading(false);
			if (plan.counts.sessions === 0) return;
			// Sizing reads everything the cleanup would delete. The plan can be confirmed without it.
			setDatabasePreviewMeasuring(true);
			let measured: DatabaseCleanupPreviewResult;
			try {
				measured = await api.previewDatabaseCleanup(input, signal);
			} catch {
				measured = {
					...plan,
					warningCodes: [...plan.warningCodes, "statisticsUnavailable"],
				};
			}
			if (signal.aborted) return;
			setDatabasePreview(measured);
			setDatabasePreviewMeasuring(false);
		})();
		return () => controller.abort();
	}, [
		databaseTarget,
		databaseOlderThanDays,
		databasePreviewCapability.supported,
		databasePreviewDisabledReason,
		t,
	]);

	const handleStorageHealthRetry = async () => {
		try {
			await refetchHealth();
		} catch {
			// The query remains in its error state and keeps the retry affordance visible.
		}
	};

	const upsertCategory = (cat: StorageCategoryResult) => {
		setScanResult((prev) => {
			const categories = prev ? [...prev.categories] : [];
			const idx = categories.findIndex((c) => c.key === cat.key);
			if (idx >= 0) categories[idx] = cat;
			else categories.push(cat);
			return {
				categories,
				totalBytes: categories.reduce((s, c) => s + c.sizeBytes, 0),
				scannedAt: Date.now(),
			};
		});
	};

	const handleScan = async (categories?: StorageCategoryKey[]) => {
		if (!storageHealthReady || !scanSupported) return;
		const keys = categories ?? [...DISPLAYED_CATEGORY_KEYS];
		if (keys.every((key) => categoryRunning(key))) return;
		setCategoryJobs((prev) => {
			const next = [...prev];
			for (const key of keys) {
				if (next.some((job) => job.key === key && job.status === "running")) continue;
				const idx = next.findIndex((job) => job.key === key);
				const running: StorageCategoryJobState = {
					key,
					status: "running",
					progressMessage: null,
					progressDetail: null,
					result: idx >= 0 ? next[idx].result : null,
					error: null,
					startedAt: Date.now(),
					finishedAt: null,
				};
				if (idx >= 0) next[idx] = running;
				else next.push(running);
			}
			return next;
		});

		try {
			const res = await api.startStorageScan(categories);
			// The unmount cleanup may already have run during this await; starting the
			// poll chain now would leave it with nothing to stop it.
			if (!mountedRef.current) return;
			// started=false means each requested category was already in flight.
			const finished = applyJobState(res.state);
			if (!finished) pollScanStatus();
		} catch (err) {
			console.error("Storage scan failed:", err);
			notifications.show({
				color: "red",
				message: err instanceof Error && err.message ? err.message : t("storageScanFailed"),
			});
			setCategoryJobs((prev) =>
				prev.map((job) =>
					keys.includes(job.key) && job.status === "running"
						? { ...job, status: "error", error: null, finishedAt: Date.now() }
						: job,
				),
			);
		}
	};

	// A retention job can finish while this page is open or away. Refresh only the
	// database category; cleanup itself never depends on having scanned it first.
	// handleScan is the current render's handler; the token is the trigger
	useEffect(() => {
		if (!refreshToken || refreshedToken.current === refreshToken) return;
		if (!storageHealthReady || !scanSupported || categoryRunning("database")) return;
		refreshedToken.current = refreshToken;
		void handleScan(["database"]);
	}, [refreshToken, storageHealthReady, scanSupported, categoryJobs]);

	const handleCancelScan = async (categories?: StorageCategoryKey[]) => {
		try {
			const res = await api.cancelStorageScan(categories);
			if (!mountedRef.current) return;
			const finished = applyJobState(res.state);
			if (finished) stopPolling();
		} catch (err) {
			console.error("Cancel storage scan failed:", err);
		}
	};

	const cleanupConfirmation = ({ key, target }: CleanupTarget) => {
		const category = getCategory(key);
		const size = formatBytes(category?.sizeBytes ?? 0);
		const confirmLabel = t("storageCleanupDelete");
		switch (target) {
			case "uploads":
				return {
					title: t("storageCleanupUploadsTitle"),
					message: t("storageCleanupUploadsConfirm", { size }),
					confirmLabel,
				};
			case "chatAttachments":
				return {
					title: t("storageCleanupChatAttachmentsTitle"),
					message: t("storageCleanupChatAttachmentsConfirm", { size }),
					confirmLabel,
				};
			case "shares":
				return {
					title: t("storageCleanupSharesTitle"),
					message: t("storageCleanupSharesConfirm", {
						count: Number(category?.details?.shareCount ?? 0),
						size,
					}),
					confirmLabel,
				};
			case "containers":
				return {
					title: t("storageCleanupContainersTitle"),
					message: t("storageCleanupContainersConfirm"),
					confirmLabel,
				};
		}
	};

	const handleCleanup = async (target: CleanupTarget) => {
		if (!storageHealthReady) return;
		const cleanupCap = cleanupOperationCapabilities[target.target];
		if (cleanupCap.supported === false) return;
		if (target.target === "uploads" && cleanupCap.preservesMessageImageRefs === false) return;
		if (!(await confirm({ ...cleanupConfirmation(target), confirmColor: "red" }))) return;
		setCleaningTarget(target.key);
		try {
			const res = await api.cleanupStorage(target.target);
			if (res.ok) {
				if (target.target === "containers") {
					notifications.show({
						message: t("storageCleanupContainersSuccess"),
						color: "green",
					});
				} else if (res.removed !== undefined && res.freedBytes !== undefined) {
					notifications.show({
						message: t("storageCleanupSuccess", {
							count: res.removed,
							size: formatBytes(res.freedBytes),
						}),
						color: "green",
					});
				}
				void handleScan([target.target]);
			}
		} catch (err) {
			console.error("Cleanup failed:", err);
			notifications.show({
				color: "red",
				message: err instanceof Error && err.message ? err.message : t("storageCleanupFailed"),
			});
		} finally {
			setCleaningTarget(null);
		}
	};

	const handleClearLegacyRequestDumps = async () => {
		if (!storageHealthReady) return;
		if (
			!(await confirm({
				title: t("storageDatabaseLegacyDumpsConfirmTitle"),
				message: t("storageDatabaseLegacyDumpsConfirm"),
				confirmLabel: t("storageDatabaseLegacyDumpsClear"),
				confirmColor: "red",
			}))
		) {
			return;
		}
		setLegacyDumpsClearing(true);
		try {
			const result = await api.clearLegacyRequestDumps();
			notifications.show({
				color: "green",
				message: t("storageDatabaseLegacyDumpsCleared", { count: result.cleared }),
			});
			void handleScan(["database"]);
		} catch (err) {
			console.error("Clearing legacy request dumps failed:", err);
			notifications.show({
				color: "red",
				message:
					err instanceof Error && err.message ? err.message : t("storageDatabaseLegacyDumpsFailed"),
			});
		} finally {
			setLegacyDumpsClearing(false);
		}
	};

	const handleDatabaseVacuum = async () => {
		if (!storageHealthReady || !vacuumSupported) return;
		if (
			!(await confirm({
				title: t("storageDatabaseVacuumConfirmTitle"),
				message: t("storageDatabaseVacuumConfirm"),
				confirmLabel: t("storageDatabaseVacuumConfirmLabel"),
				confirmColor: "red",
			}))
		) {
			return;
		}
		setDatabaseVacuuming(true);
		try {
			const result: DatabaseVacuumResult = await api.vacuumDatabase();
			notifications.show({
				color: result.freedBytes > 0 ? "green" : "blue",
				message: t("storageDatabaseVacuumSuccess", {
					size: formatBytes(result.freedBytes),
					freeBefore: formatBytes(result.freelistBeforeBytes),
					duration: (result.durationMs / 1000).toFixed(1),
				}),
			});
			void handleScan(["database"]);
		} catch (err) {
			console.error("Database VACUUM failed:", err);
			notifications.show({
				color: "red",
				// Surface the backend reason: a VACUUM blocked by a concurrent reader now returns an
				// actionable conflict message instead of a bare 500.
				message:
					err instanceof Error && err.message ? err.message : t("storageDatabaseVacuumFailed"),
			});
		} finally {
			setDatabaseVacuuming(false);
		}
	};

	const openDatabasePreview = (target: SessionCleanupTarget) => {
		if (!storageHealthReady || !databasePreviewCapability.supported) {
			notifications.show({ color: "yellow", message: databasePreviewDisabledReason });
			return;
		}
		setDatabaseTarget(target);
		setDatabasePreview(null);
		setDatabasePreviewError(null);
		if (target === "staleSessions") {
			setDatabaseOlderThanDays(STALE_SESSION_DEFAULT_DAYS);
		}
	};

	const closeDatabasePreview = () => {
		setDatabaseTarget(null);
		setDatabasePreview(null);
		setDatabasePreviewError(null);
		setDatabasePreviewLoading(false);
		setDatabasePreviewMeasuring(false);
		setDatabaseCleaning(false);
	};

	const handleDatabaseCleanup = async () => {
		if (!storageHealthReady || !databaseTarget) return;
		const targetCapability = databaseCleanupCapabilities[databaseTarget];
		if (targetCapability.supported === false) {
			notifications.show({
				color: "yellow",
				message: targetCapability.reason ?? t("storageDatabaseCleanupUnsupported"),
			});
			return;
		}
		setDatabaseCleaning(true);
		try {
			const { started, job } = await api.startSessionCleanup({
				target: databaseTarget,
				olderThanDays: databaseTarget === "archivedSessions" ? undefined : databaseOlderThanDays,
			});
			// The card above the tabs takes over from here; an older poll must not hide the new job.
			await queryClient.cancelQueries({ queryKey: SESSION_CLEANUP_QUERY_KEY });
			queryClient.setQueryData(SESSION_CLEANUP_QUERY_KEY, { job });
			if (!started) {
				notifications.show({ color: "yellow", message: t("storageSessionCleanupBusy") });
			}
			closeDatabasePreview();
		} catch (err) {
			console.error("Database cleanup failed:", err);
			notifications.show({
				color: "red",
				message:
					err instanceof Error && err.message ? err.message : t("storageDatabaseCleanupFailed"),
			});
		} finally {
			setDatabaseCleaning(false);
		}
	};

	const getCategory = (key: string): StorageCategoryResult | undefined =>
		jobFor(key)?.result ?? scanResult?.categories.find((c) => c.key === key);

	const getCategorySubtext = (cat: StorageCategoryResult): string | null => {
		const d = cat.details;
		if (!d) return null;
		switch (cat.key) {
			case "database": {
				const details = getDatabaseBreakdown(cat);
				if (!details) return null;
				const files = t("storageDatabaseFiles", {
					main: formatBytes(details.mainBytes),
					wal: formatBytes(details.walBytes),
					shm: formatBytes(details.shmBytes),
				});
				const stores = separateStores(details).map((store) =>
					t(store.line, { size: formatBytes(store.bytes) }),
				);
				return [files, ...stores].join(" · ");
			}
			case "uploads": {
				const dirs = t("storageNarratorDirs", { count: Number(d.narratorDirs ?? 0) });
				// Avatars are excluded from this category's size and from its cleanup, so name
				// them explicitly rather than leaving the gap unexplained.
				const avatarBytes = Number(d.avatarBytes ?? 0);
				if (avatarBytes <= 0) return dirs;
				return `${dirs} · ${t("storageUploadsAvatarsExcluded", {
					size: formatBytes(avatarBytes),
				})}`;
			}
			case "chatAttachments":
				return t("storageChatAttachmentRoomCount", { count: Number(d.roomDirs ?? 0) });
			case "shares":
				return t("storageShareCount", { count: Number(d.shareCount ?? 0) });
			case "worktrees":
				return t("storageWorktreeCount", { count: Number(d.worktreeCount ?? 0) });
			case "treeSnapshots":
				return t("storageTreeSnapshotRepoCount", { count: Number(d.repoCount ?? 0) });
			case "requestRecordings":
			case "savedRequestRecordings":
				return t("storageRequestDumpFileCount", { count: Number(d.fileCount ?? 0) });
			case "dormantIgnored": {
				const archives = t("storageIgnoredArchiveCount", {
					count: Number(d.archiveCount ?? 0),
				});
				const orphans = Number(d.orphanCount ?? 0);
				// Orphans are called out because they are the actionable part: these archives
				// were left by dormant chapters, which no longer exist, so nothing will ever
				// restore them — they are untracked secrets the user may want to review.
				if (orphans <= 0) return archives;
				return `${archives} · ${t("storageIgnoredArchiveOrphans", { count: orphans })}`;
			}
			case "containers":
				if (d.available === false) return t("storageContainersUnavailable");
				return null;
			default:
				return null;
		}
	};

	const cleanupCapability = (target: CleanupTarget | undefined) => {
		if (!target) {
			return {
				supported: true,
				reason: undefined,
				mode: undefined,
				alternative: undefined,
				preservesMessageImageRefs: undefined,
			};
		}
		return cleanupOperationCapabilities[target.target];
	};

	const canCleanup = (key: string, target?: CleanupTarget): boolean => {
		const cat = getCategory(key);
		if (!cat) return false;
		const cleanupCap = cleanupCapability(target);
		if (cleanupCap.supported === false) return false;
		if (target?.target === "uploads" && cleanupCap.preservesMessageImageRefs === false)
			return false;
		if (key === "containers" && cat.details?.available === false) return false;
		return cat.sizeBytes > 0;
	};

	const databaseCategory = getCategory("database");
	const databaseDetails = getDatabaseBreakdown(databaseCategory);
	const databaseUnreleasedBytes =
		(databaseDetails?.freelistBytes ?? 0) + (databaseDetails?.walBytes ?? 0);
	const canVacuumDatabase = Boolean(databaseDetails) && databaseUnreleasedBytes > 0;
	// Tables the backend could not measure (typically lock contention with VACUUM). Their zeroes are
	// unknowns, so the report understates real usage and must say so instead of looking clean.
	const databaseReadFailures = databaseDetails?.readFailures;
	const databaseReadFailureCount = databaseReadFailures?.tableCount ?? 0;
	const databaseReadFailureNames = (databaseReadFailures?.tableNames ?? []).slice(0, 5).join(", ");
	const databaseUsageCategories =
		databaseDetails?.categories?.filter((category) => category.totalBytes > 0) ?? [];
	const databaseTopTables =
		databaseDetails?.topTables?.filter((table) => table.totalBytes > 0) ?? [];
	const databaseStores = separateStores(databaseDetails);
	const databaseRows = databaseDetails
		? [
				{
					target: "archivedSessions" as const,
					summary: databaseDetails.cleanupCandidates.archivedSessions,
					description: t("storageDatabaseArchivedSessionsDesc"),
				},
				{
					target: "staleSessions" as const,
					summary: databaseDetails.cleanupCandidates.staleSessions,
					description: t("storageDatabaseStaleSessionsDesc", {
						days: databaseDetails.cleanupCandidates.staleSessions.retentionDays ?? 90,
					}),
				},
			]
		: [];

	const retentionOptions = STALE_SESSION_DAY_OPTIONS.map((days) => ({
		value: days,
		label: t("storageDatabaseOlderThanDaysOption", { days }),
	}));

	const databasePreviewMeasured =
		!databasePreviewMeasuring && !databasePreview?.warningCodes.includes("statisticsUnavailable");
	const databasePreviewCount = databasePreview?.counts.sessions ?? 0;
	const databaseCleanupCapability = databaseTarget
		? databaseCleanupCapabilities[databaseTarget]
		: undefined;
	const databaseCleanupDisabledReason =
		databaseCleanupCapability?.supported === false
			? (databaseCleanupCapability.reason ?? t("storageDatabaseCleanupUnsupported"))
			: undefined;
	const vacuumDisabledReason =
		storageHealthDisabledReason ?? vacuumReason ?? t("storageDatabaseVacuumDisabled");
	const scannedCategoryCount = DISPLAYED_CATEGORY_KEYS.filter((key) => getCategory(key)).length;
	const visibleTotal = DISPLAYED_CATEGORY_KEYS.reduce((sum, key) => {
		const cat = getCategory(key);
		if (!cat || cat.unavailable) return sum;
		return sum + cat.sizeBytes;
	}, 0);
	const databaseScanRunning = categoryRunning("database");

	return (
		<>
			<Stack gap="md">
				{storageHealthState === "loading" && (
					<Alert color="blue" variant="light">
						<Group gap="xs" wrap="nowrap">
							<Loader size="sm" />
							<Text size="sm">{storageHealthLoadingMessage}</Text>
						</Group>
					</Alert>
				)}

				{storageHealthState === "error" && (
					<Alert color="red" variant="light" title={t("storageHealthErrorTitle")}>
						<Stack gap="xs" align="flex-start">
							<Text size="sm">{storageHealthErrorMessage}</Text>
							<Button
								size="xs"
								variant="light"
								leftSection={<IconRefresh size={14} />}
								loading={storageHealthFetching}
								onClick={() => void handleStorageHealthRetry()}
							>
								{t("storageHealthRetry")}
							</Button>
						</Stack>
					</Alert>
				)}

				{databaseUnsupportedReason && (
					<Alert color="yellow" variant="light" title={t("storageDatabaseOwnershipTitle")}>
						{databaseUnsupportedReason}
					</Alert>
				)}
				{databaseCompatibilityInfo && (
					<Text size="xs" c="dimmed">
						{databaseCompatibilityInfo}
					</Text>
				)}

				{storageHealthReady && !scanSupported && (
					<Alert color="yellow" variant="light" title={t("storageScanUnsupportedTitle")}>
						{scanDisabledReason}
					</Alert>
				)}

				{databasePreviewCapability.supported && (
					<SessionCleanupCard onSettled={() => void handleScan(["database"])} />
				)}
				<Tabs value={tab} onChange={(value) => setTab(value ?? "summary")} keepMounted={false}>
					<Tabs.List style={{ flexWrap: "nowrap", overflowX: "auto" }}>
						<Tabs.Tab value="summary">{t("storageTabSummary")}</Tabs.Tab>
						{DISPLAYED_CATEGORY_KEYS.map((key) => (
							<Tabs.Tab key={key} value={key}>
								<Group gap={6} wrap="nowrap">
									<span>{t(categoryMessageKey(key) as never)}</span>
									{categoryRunning(key) ? <Loader size={12} /> : null}
								</Group>
							</Tabs.Tab>
						))}
					</Tabs.List>

					<Tabs.Panel value="summary" pt="md">
						<Stack gap="md">
							<Group justify="space-between" align="center">
								<div>
									{scannedCategoryCount > 0 && (
										<>
											<Text size="sm" c="dimmed">
												{scannedCategoryCount < DISPLAYED_CATEGORY_KEYS.length
													? t("storagePartialTotal")
													: t("storageTotal")}
											</Text>
											<Text fw={600} size="lg">
												{formatBytes(visibleTotal)}
											</Text>
											{scannedCategoryCount < DISPLAYED_CATEGORY_KEYS.length && (
												<Text size="xs" c="dimmed">
													{t("storagePartialTotalNote")}
												</Text>
											)}
										</>
									)}
								</div>
								<Group gap="xs">
									{scanResult && scannedCategoryCount > 0 && (
										<Text size="xs" c="dimmed">
											{t("storageLastScanned", {
												time: formatLocaleTime(scanResult.scannedAt),
											})}
										</Text>
									)}
									<Button
										size="xs"
										variant="light"
										color={anyRunning ? "red" : undefined}
										leftSection={anyRunning ? <Loader size={14} /> : <IconRefresh size={14} />}
										onClick={() => void (anyRunning ? handleCancelScan() : handleScan())}
										disabled={!anyRunning && (!storageHealthReady || !scanSupported)}
										title={
											anyRunning
												? undefined
												: !storageHealthReady || !scanSupported
													? scanDisabledReason
													: undefined
										}
									>
										{anyRunning
											? t("storageScanCancel")
											: scannedCategoryCount > 0
												? t("storageRescan")
												: t("storageScanAll")}
									</Button>
								</Group>
							</Group>

							{storageHealthReady && scannedCategoryCount === 0 && !anyRunning && (
								<Text size="sm" c="dimmed" ta="center" py="md">
									{t("storageNotScanned")}
								</Text>
							)}

							<Stack gap="xs">
								{DISPLAYED_CATEGORY_KEYS.map((key) => {
									const cat = getCategory(key);
									const job = jobFor(key);
									const running = job?.status === "running";
									const color = CATEGORY_COLORS[key] ?? "gray";
									const pct =
										cat && !cat.unavailable && visibleTotal > 0
											? (cat.sizeBytes / visibleTotal) * 100
											: 0;
									return (
										<Paper
											key={key}
											data-storage-category={key}
											p="sm"
											radius="sm"
											withBorder
											style={{ cursor: "pointer" }}
											onClick={() => setTab(key)}
										>
											<Group justify="space-between" align="center" wrap="nowrap">
												<Group gap="sm" wrap="nowrap" style={{ flex: 1, minWidth: 0 }}>
													{CATEGORY_ICONS[key]}
													<div style={{ flex: 1, minWidth: 0 }}>
														<Group gap="xs" align="center" wrap="wrap">
															<Text size="sm" fw={500}>
																{t(categoryMessageKey(key) as never)}
															</Text>
															{cat && !cat.unavailable && (
																<Badge size="xs" variant="light" color={color}>
																	{formatBytes(cat.sizeBytes)}
																</Badge>
															)}
															{running && <Loader size={12} />}
														</Group>
														{running && (
															<Text size="xs" c="dimmed">
																{job?.progressMessage
																	? t(`storageScanProgress_${job.progressMessage}`, {
																			defaultValue: job.progressMessage,
																		})
																	: t("storageScanning")}
																{formatScanDetail(job?.progressDetail ?? null, (count) =>
																	t("storageScanFilesVisited", { count }),
																)}
															</Text>
														)}
														{cat && getCategorySubtext(cat) && (
															<Text size="xs" c="dimmed">
																{getCategorySubtext(cat)}
															</Text>
														)}
														{cat && (
															<Text size="xs" c="dimmed">
																{t(`${categoryMessageKey(key)}Desc` as never)}
															</Text>
														)}
														{!cat && !running && (
															<Text size="xs" c="dimmed">
																{t("storageCategoryNotScanned")}
															</Text>
														)}
														{cat && (
															<Progress value={pct} color={color} size="xs" mt={4} radius="xl" />
														)}
													</div>
												</Group>
											</Group>
										</Paper>
									);
								})}
							</Stack>
						</Stack>
					</Tabs.Panel>

					{DISPLAYED_CATEGORY_KEYS.map((key) => {
						const cat = getCategory(key);
						const job = jobFor(key);
						const running = job?.status === "running";
						const categoryScanButton = (
							<Group justify="flex-end">
								<Button
									size="xs"
									variant="light"
									color={running ? "red" : undefined}
									leftSection={running ? <Loader size={14} /> : <IconRefresh size={14} />}
									onClick={() => void (running ? handleCancelScan([key]) : handleScan([key]))}
									disabled={!running && (!storageHealthReady || !scanSupported)}
									title={
										running
											? undefined
											: !storageHealthReady || !scanSupported
												? scanDisabledReason
												: undefined
									}
								>
									{running
										? t("storageScanCancel")
										: cat
											? t("storageRescan")
											: t("storageScanThisCategory")}
								</Button>
							</Group>
						);
						const categoryProgress = running ? (
							<Text size="xs" c="dimmed">
								{job?.progressMessage
									? t(`storageScanProgress_${job.progressMessage}`, {
											defaultValue: job.progressMessage,
										})
									: t("storageScanning")}
								{formatScanDetail(job?.progressDetail ?? null, (count) =>
									t("storageScanFilesVisited", { count }),
								)}
							</Text>
						) : null;
						if (!cat) {
							return (
								<Tabs.Panel key={key} value={key} pt="md">
									<Stack gap="sm">
										{categoryScanButton}
										{categoryProgress}
										{storageHealthReady && !running && (
											<Text size="sm" c="dimmed" ta="center" py="xl">
												{t("storageCategoryNotScanned")}
											</Text>
										)}
									</Stack>
								</Tabs.Panel>
							);
						}
						const color = CATEGORY_COLORS[key] ?? "gray";
						const pct =
							!cat.unavailable && visibleTotal > 0 ? (cat.sizeBytes / visibleTotal) * 100 : 0;
						const subtext = getCategorySubtext(cat);
						const cleanupTarget = CLEANUP_TARGETS.find((ct) => ct.key === key);
						const cleanupCap = cleanupCapability(cleanupTarget);
						const cleanupUnsafeReason =
							cleanupTarget?.target === "uploads" && cleanupCap.preservesMessageImageRefs === false
								? (cleanupCap.reason ?? t("storageCleanupUploadsUnsafe"))
								: null;
						const cleanupUnsupportedReason =
							cleanupCap.supported === false
								? (cleanupCap.reason ?? t("storageCleanupUnsupported"))
								: cleanupUnsafeReason;

						const cleanupDisabled = !canCleanup(key, cleanupTarget) || cleaningTarget === key;
						const isDatabase = key === "database";

						return (
							<Tabs.Panel key={key} value={key} pt="md">
								<Stack gap="sm">
									{categoryScanButton}
									{categoryProgress}
									<Paper data-storage-detail={key} p="sm" radius="sm" withBorder>
										<Stack gap="sm">
											<Group justify="space-between" align="center" wrap="wrap">
												<Group gap="sm" wrap="nowrap" style={{ flex: "1 1 240px", minWidth: 0 }}>
													{CATEGORY_ICONS[key]}
													<div style={{ flex: 1, minWidth: 0 }}>
														<Group gap="xs" align="center" wrap="wrap">
															<Text size="sm" fw={500}>
																{t(`storage${key.charAt(0).toUpperCase() + key.slice(1)}` as never)}
															</Text>
															<Badge size="xs" variant="light" color={color}>
																{formatBytes(cat.sizeBytes)}
															</Badge>
														</Group>
														{subtext && (
															<Text size="xs" c="dimmed">
																{subtext}
															</Text>
														)}
														<Text size="xs" c="dimmed">
															{t(
																`storage${key.charAt(0).toUpperCase() + key.slice(1)}Desc` as never,
															)}
														</Text>
														{key === "worktrees" && (
															<Text size="xs" c="dimmed">
																{t("storageWorktreesRemoveHint")}
															</Text>
														)}
														<Progress value={pct} color={color} size="xs" mt={4} radius="xl" />
													</div>
												</Group>
												{cleanupTarget && (
													<Tooltip
														label={cleanupUnsupportedReason}
														disabled={!cleanupUnsupportedReason}
													>
														<span style={{ marginLeft: "auto" }}>
															<Button
																variant="light"
																color="red"
																size="compact-xs"
																leftSection={<IconTrash size={14} />}
																disabled={cleanupDisabled}
																loading={cleaningTarget === key}
																onClick={() => handleCleanup(cleanupTarget)}
															>
																{t(cleanupTarget.labelKey as never)}
															</Button>
														</span>
													</Tooltip>
												)}
											</Group>

											{isDatabase && databaseDetails && (
												<>
													<Divider />
													{databaseReadFailureCount > 0 && (
														<Alert
															color="yellow"
															variant="light"
															icon={<IconAlertTriangle size={16} />}
															title={t("storageDatabaseIncompleteTitle")}
														>
															{databaseReadFailureNames
																? t("storageDatabaseIncompleteWithTables", {
																		count: databaseReadFailureCount,
																		tables: databaseReadFailureNames,
																	})
																: t("storageDatabaseIncomplete", {
																		count: databaseReadFailureCount,
																	})}
														</Alert>
													)}
													{databaseDetails.legacyRequestDumps?.retained && (
														<Alert
															color="yellow"
															variant="light"
															icon={<IconAlertTriangle size={16} />}
															title={t("storageDatabaseLegacyDumpsTitle")}
														>
															<Stack gap="xs" align="flex-start">
																<Text size="sm">{t("storageDatabaseLegacyDumpsDesc")}</Text>
																<Button
																	size="xs"
																	variant="light"
																	color="orange"
																	loading={legacyDumpsClearing}
																	disabled={databaseScanRunning}
																	onClick={handleClearLegacyRequestDumps}
																>
																	{t("storageDatabaseLegacyDumpsClear")}
																</Button>
															</Stack>
														</Alert>
													)}
													{databaseUsageCategories.length > 0 && (
														<Stack gap="xs">
															<Group justify="space-between" align="center" gap="xs">
																<Text size="sm" fw={500}>
																	{t("storageDatabaseUsageTitle")}
																</Text>
																<Group gap="xs">
																	{databaseDetails.scanMode && (
																		<Badge size="xs" variant="outline" color="gray">
																			{t(
																				`storageDatabaseScanMode_${databaseDetails.scanMode}` as never,
																			)}
																		</Badge>
																	)}
																	{vacuumSupported ? (
																		<Button
																			size="xs"
																			variant="light"
																			color="orange"
																			loading={databaseVacuuming}
																			disabled={!canVacuumDatabase || databaseScanRunning}
																			onClick={handleDatabaseVacuum}
																		>
																			{t("storageDatabaseVacuum")}
																		</Button>
																	) : (
																		<Tooltip label={vacuumDisabledReason}>
																			<span>
																				<Button size="xs" variant="light" color="orange" disabled>
																					{t("storageDatabaseVacuum")}
																				</Button>
																			</span>
																		</Tooltip>
																	)}
																</Group>
															</Group>

															{databaseDetails.objectBytes != null && (
																<Text size="xs" c="dimmed">
																	{t("storageDatabaseUsageDesc", {
																		objects: formatBytes(databaseDetails.objectBytes),
																		free: formatBytes(databaseDetails.freelistBytes ?? 0),
																	})}
																</Text>
															)}
															<Stack gap={6}>
																{databaseUsageCategories.map((category) => (
																	<Paper
																		key={category.key}
																		p="xs"
																		radius="sm"
																		bg={NESTED_ROW_BG}
																		withBorder
																	>
																		<Group
																			justify="space-between"
																			align="flex-start"
																			gap="xs"
																			wrap="nowrap"
																		>
																			<div style={{ flex: 1, minWidth: 0 }}>
																				<Text size="sm" fw={500}>
																					{t(
																						`storageDatabaseUsageCategory_${category.key}` as never,
																					)}
																				</Text>
																				<Text size="xs" c="dimmed">
																					{category.key === "free"
																						? t("storageDatabaseUsageFreeStats")
																						: t("storageDatabaseUsageCategoryStats", {
																								tables: category.tableCount,
																								indexes: formatBytes(category.indexBytes),
																							})}
																				</Text>
																			</div>
																			<Badge variant="light" color="blue">
																				{formatBytes(category.totalBytes)}
																			</Badge>
																		</Group>
																	</Paper>
																))}
																{databaseStores.map((store) => (
																	<Paper
																		key={store.title}
																		p="xs"
																		radius="sm"
																		bg={NESTED_ROW_BG}
																		withBorder
																	>
																		<Group
																			justify="space-between"
																			align="flex-start"
																			gap="xs"
																			wrap="nowrap"
																		>
																			<div style={{ flex: 1, minWidth: 0 }}>
																				<Text size="sm" fw={500}>
																					{t(store.title)}
																				</Text>
																				<Text size="xs" c="dimmed">
																					{t(store.stats)}
																				</Text>
																			</div>
																			<Badge variant="light" color="blue">
																				{formatBytes(store.bytes)}
																			</Badge>
																		</Group>
																	</Paper>
																))}
															</Stack>
															{databaseTopTables.length > 0 && (
																<Text size="xs" c="dimmed">
																	{t("storageDatabaseTopTables", {
																		tables: databaseTopTables
																			.slice(0, 5)
																			.map(
																				(table) => `${table.name} ${formatBytes(table.totalBytes)}`,
																			)
																			.join(" · "),
																	})}
																</Text>
															)}
														</Stack>
													)}
													<Accordion variant="default">
														<Accordion.Item value="legacy-sessions">
															<Accordion.Control>
																{t("storageRetentionSessionMaintenance")}
															</Accordion.Control>
															<Accordion.Panel>
																<Stack gap="xs">
																	{databaseRows.map((row) => (
																		<Paper
																			key={row.target}
																			p="xs"
																			radius="sm"
																			bg={NESTED_ROW_BG}
																			withBorder
																		>
																			<Group
																				justify="space-between"
																				align="flex-start"
																				gap="sm"
																				wrap="nowrap"
																			>
																				<div style={{ flex: 1, minWidth: 0 }}>
																					<Group gap="xs" wrap="wrap">
																						<Text size="sm" fw={500}>
																							{getDatabaseTargetLabel(row.target)}
																						</Text>
																						<Badge size="xs" variant="light" color="blue">
																							{formatBytes(row.summary.approxBytes)}
																						</Badge>
																					</Group>
																					<Text size="xs" c="dimmed">
																						{row.description}
																					</Text>
																					<Group gap="xs" mt={4} wrap="wrap">
																						<Text size="xs" c="dimmed">
																							{t("storageDatabaseSummarySessions", {
																								count: row.summary.count,
																							})}
																						</Text>
																						{row.summary.oldestAt && (
																							<Text size="xs" c="dimmed">
																								{t("storageDatabaseSummaryOldest", {
																									time: formatDateTime(row.summary.oldestAt),
																								})}
																							</Text>
																						)}
																						{row.summary.blockedCount > 0 && (
																							<Text size="xs" c="yellow">
																								{t("storageDatabaseSummaryBlocked", {
																									count: row.summary.blockedCount,
																								})}
																							</Text>
																						)}
																					</Group>
																				</div>
																				<Button
																					size="xs"
																					variant="light"
																					onClick={() => openDatabasePreview(row.target)}
																					disabled={!databasePreviewCapability.supported}
																					title={
																						!databasePreviewCapability.supported
																							? databasePreviewDisabledReason
																							: undefined
																					}
																				>
																					{t("storageDatabasePreview")}
																				</Button>
																			</Group>
																		</Paper>
																	))}
																</Stack>
															</Accordion.Panel>
														</Accordion.Item>
													</Accordion>
												</>
											)}
										</Stack>
									</Paper>
								</Stack>
							</Tabs.Panel>
						);
					})}
				</Tabs>
			</Stack>

			<Modal
				opened={!!databaseTarget}
				onClose={closeDatabasePreview}
				title={
					databaseTarget
						? t("storageDatabaseCleanupPreviewTitle", {
								target: getDatabaseTargetLabel(databaseTarget),
							})
						: t("storageDatabasePreview")
				}
				size="lg"
				centered
			>
				<Stack gap="md">
					{databaseTarget === "staleSessions" && (
						<Select
							label={t("storageDatabaseOlderThanDays")}
							data={retentionOptions}
							value={String(databaseOlderThanDays)}
							onChange={(value) => {
								if (!value) return;
								setDatabaseOlderThanDays(Number(value));
							}}
						/>
					)}

					{databaseCleanupDisabledReason && (
						<Alert color="yellow" title={t("storageDatabaseCleanupUnsupportedTitle")}>
							{databaseCleanupDisabledReason}
						</Alert>
					)}

					{!databasePreviewCapability.supported && (
						<Alert color="yellow" title={t("storageDatabasePreviewUnsupportedTitle")}>
							{databasePreviewDisabledReason}
						</Alert>
					)}

					{databasePreview?.warningCodes.includes("deletesUsageHistory") && (
						<Alert color="orange" icon={<IconAlertTriangle size={16} />}>
							{t("storageDatabaseWillDeleteUsageHistory")}
						</Alert>
					)}

					{databasePreview?.warningCodes.includes("statisticsUnavailable") && (
						<Alert color="yellow" icon={<IconAlertTriangle size={16} />}>
							{t("storageDatabaseStatisticsUnavailable")}
						</Alert>
					)}

					{databasePreview?.fallback && fallbackDiagnosticMessage(databasePreview) && (
						<Alert color="yellow" icon={<IconAlertTriangle size={16} />}>
							{fallbackDiagnosticMessage(databasePreview)}
						</Alert>
					)}

					{databasePreviewLoading ? (
						<Group justify="center" py="xl">
							<Loader size="sm" />
							<Text size="sm" c="dimmed">
								{t("storageDatabasePreviewLoading")}
							</Text>
						</Group>
					) : databasePreviewError ? (
						<Alert color="red">{databasePreviewError}</Alert>
					) : databasePreview ? (
						<Stack gap="md">
							<Group gap="xs" wrap="wrap">
								{databasePreviewMeasuring && (
									<Group gap={6}>
										<Loader size={12} />
										<Text size="xs" c="dimmed">
											{t("storageDatabasePreviewMeasuring")}
										</Text>
									</Group>
								)}
								{databasePreviewMeasured && (
									<Badge variant="light" color="blue">
										{formatBytes(databasePreview.approxBytes)}
									</Badge>
								)}
								{databasePreview.oldestAt && (
									<Badge variant="light" color="gray">
										{t("storageDatabaseSummaryOldest", {
											time: formatDateTime(databasePreview.oldestAt),
										})}
									</Badge>
								)}
								{databasePreview.blockedCount > 0 && (
									<Badge variant="light" color="yellow">
										{t("storageDatabaseSummaryBlocked", {
											count: databasePreview.blockedCount,
										})}
									</Badge>
								)}
							</Group>

							<Group gap="xs" wrap="wrap">
								<Text size="sm" c="dimmed">
									{t("storageDatabaseCountsSessions", {
										count: databasePreview.counts.sessions,
									})}
								</Text>
								<Text size="sm" c="dimmed">
									{t("storageDatabaseCountsNarrators", {
										count: databasePreview.counts.narrators,
									})}
								</Text>
								{databasePreviewMeasured && (
									<>
										<Text size="sm" c="dimmed">
											{t("storageDatabaseCountsMessages", {
												count: databasePreview.counts.messages,
											})}
										</Text>
										<Text size="sm" c="dimmed">
											{t("storageDatabaseCountsToolCalls", {
												count: databasePreview.counts.toolCalls,
											})}
										</Text>
										<Text size="sm" c="dimmed">
											{t("storageDatabaseCountsApiRequests", {
												count: databasePreview.counts.apiRequests,
											})}
										</Text>
									</>
								)}
								{databasePreview.counts.descendantNarrators > 0 && (
									<Text size="sm" c="dimmed">
										{t("storageDatabaseCountsDescendants", {
											count: databasePreview.counts.descendantNarrators,
										})}
									</Text>
								)}
							</Group>

							<Divider />

							{databasePreview.samples.length > 0 ? (
								<Stack gap="xs">
									<Text fw={500} size="sm">
										{t("storageDatabaseSampleSessions")}
									</Text>
									<Stack gap="xs" style={{ maxHeight: 260, overflow: "auto" }}>
										{databasePreview.samples.map((sample) =>
											isNarratorSample(sample) ? (
												<Paper key={sample.id} p="xs" withBorder>
													<Group justify="space-between" align="flex-start" wrap="nowrap">
														<div style={{ flex: 1, minWidth: 0 }}>
															<Text size="sm" fw={500} truncate>
																{sample.title || sample.id.slice(0, 8)}
															</Text>
															<Group gap="xs" wrap="wrap" mt={4}>
																<Text size="xs" c="dimmed">
																	{t("storageDatabaseLastActivity", {
																		time: formatDateTime(sample.lastActivityAt),
																	})}
																</Text>
																<Text size="xs" c="dimmed">
																	{t("storageDatabaseMessageCount", {
																		count: sample.messageCount ?? 0,
																	})}
																</Text>
																{sample.descendantNarratorCount > 0 && (
																	<Text size="xs" c="dimmed">
																		{t("storageDatabaseDescendantCount", {
																			count: sample.descendantNarratorCount,
																		})}
																	</Text>
																)}
															</Group>
															{fallbackDiagnosticMessage(sample) && (
																<Text size="xs" c="orange" mt={4}>
																	{fallbackDiagnosticMessage(sample)}
																</Text>
															)}
														</div>
														{databasePreviewMeasured && (
															<Badge variant="light" color="blue">
																{formatBytes(sample.approxBytes ?? 0)}
															</Badge>
														)}
													</Group>
												</Paper>
											) : null,
										)}
									</Stack>
								</Stack>
							) : (
								<Text size="sm" c="dimmed">
									{t("storageDatabaseNoCandidates")}
								</Text>
							)}

							{databasePreview.blockedCount > 0 && (
								<Stack gap="xs">
									<Text fw={500} size="sm">
										{t("storageDatabaseBlocked")}
									</Text>
									<Stack gap="xs">
										{databasePreview.blocked.map((item: DatabaseCleanupBlockedItem) => (
											<Paper key={item.narratorId} p="xs" withBorder>
												<Text size="sm" fw={500}>
													{item.title || item.narratorId.slice(0, 8)}
												</Text>
												<Text size="xs" c="dimmed" mt={4}>
													{formatBlockedReason(item)}
												</Text>
											</Paper>
										))}
									</Stack>
									{databasePreview.blockedCount > databasePreview.blocked.length && (
										<Text size="xs" c="dimmed">
											{t("storageDatabaseBlockedMore", {
												count: databasePreview.blockedCount - databasePreview.blocked.length,
											})}
										</Text>
									)}
								</Stack>
							)}

							<Group justify="flex-end" gap="xs">
								<Button variant="subtle" onClick={closeDatabasePreview}>
									{t("storageDatabaseClose")}
								</Button>
								<Button
									color="red"
									leftSection={<IconTrash size={16} />}
									onClick={handleDatabaseCleanup}
									loading={databaseCleaning}
									disabled={databasePreviewCount === 0 || !!databaseCleanupDisabledReason}
									title={databaseCleanupDisabledReason}
								>
									{t("storageDatabaseCleanupAction")}
								</Button>
							</Group>
						</Stack>
					) : null}
				</Stack>
			</Modal>
		</>
	);

	function getDatabaseTargetLabel(target: SessionCleanupTarget): string {
		return t(`storageDatabaseTarget_${target}`);
	}

	function formatBlockedReason(item: DatabaseCleanupBlockedItem): string {
		const reason = t(`storageDatabaseBlockedReason_${item.reasonCode}`);
		const blockingName = item.blockingTitle || item.blockingNarratorId.slice(0, 8);
		if (item.blockingNarratorId === item.narratorId) {
			return reason;
		}
		return t("storageDatabaseBlockedReasonWithItem", {
			reason,
			name: blockingName,
		});
	}
}
