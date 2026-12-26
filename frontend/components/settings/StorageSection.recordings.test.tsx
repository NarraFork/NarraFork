import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createInstance } from "i18next";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import {
	api,
	type BlockBackfillStatus,
	type DatabaseCleanupPreviewResult,
	type DatabaseStorageBreakdown,
	type SessionCleanupJob,
	type StorageScanResult,
} from "../../lib/api";
import en from "../../locales/en/settings.json";
import zh from "../../locales/zh-CN/settings.json";
import type { ConfirmOptions } from "../common/confirm-dialog-context";
import { BlockBackfillCard } from "./BlockBackfillCard";

let databaseSupported = false;
/** The confirmations shown so far, and the answer they get. */
const asked: ConfirmOptions[] = [];
let accept = true;

mock.module("../../hooks/usePlatform", () => ({
	useDatabaseCapability: () => ({ supported: databaseSupported }),
	useStorageCapability: () => ({
		scanSupported: false,
		cachedSupported: true,
		vacuumSupported: false,
		healthState: "ready",
		healthReady: true,
		healthFetching: false,
		refetchHealth: async () => {},
	}),
	useStorageCleanupOperationCapabilities: () =>
		Object.fromEntries(
			["uploads", "chatAttachments", "shares", "containers"].map((key) => [
				key,
				{ supported: true },
			]),
		),
	useStorageDatabaseCleanupCapabilities: () =>
		Object.fromEntries(
			["archivedSessions", "staleSessions", "toolCallPayloads"].map((key) => [
				key,
				{ supported: databaseSupported },
			]),
		),
	useStorageDatabasePreviewCapability: () => ({ supported: databaseSupported }),
}));
mock.module("../common/confirm-dialog-context", () => ({
	useConfirmDialog: () => async (options: ConfirmOptions) => {
		asked.push(options);
		return accept;
	},
}));
const { StorageSection } = await import("./StorageSection");

const result: StorageScanResult = {
	totalBytes: 3072,
	scannedAt: 1_760_000_000_000,
	categories: [
		{ key: "requestRecordings", sizeBytes: 1024, details: { fileCount: 3 } },
		{ key: "savedRequestRecordings", sizeBytes: 2048, details: { fileCount: 7 } },
	],
};
const globals = new Map<string, PropertyDescriptor | undefined>();
let root: Root;
let client: QueryClient;
let cached: ReturnType<typeof spyOn<typeof api, "getCachedStorage">>;
let status: ReturnType<typeof spyOn<typeof api, "getStorageScanStatus">>;
let cleanup: ReturnType<typeof spyOn<typeof api, "cleanupStorage">>;
let sessionCleanup: ReturnType<typeof spyOn<typeof api, "getSessionCleanup">>;

class TestObserver {
	observe() {}
	unobserve() {}
	disconnect() {}
}
beforeEach(() => {
	const { window } = parseHTML("<!doctype html><html><head></head><body></body></html>");
	const matchMedia = () => ({
		matches: false,
		addEventListener() {},
		removeEventListener() {},
		addListener() {},
		removeListener() {},
	});
	const getComputedStyle = () =>
		new Proxy({}, { get: (_target, key) => (key === "getPropertyValue" ? () => "" : "") });
	Object.assign(window, { matchMedia, getComputedStyle });
	for (const [key, value] of Object.entries({
		window,
		document: window.document,
		navigator: window.navigator,
		HTMLElement: window.HTMLElement,
		HTMLInputElement: window.HTMLInputElement,
		Element: window.Element,
		Node: window.Node,
		Document: window.Document,
		ShadowRoot: class {},
		getComputedStyle,
		IS_REACT_ACT_ENVIRONMENT: true,
		ResizeObserver: TestObserver,
		requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(callback, 0),
		cancelAnimationFrame: (id: number) => clearTimeout(id),
		matchMedia,
		localStorage: { getItem: () => null },
	})) {
		globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	databaseSupported = false;
	root = createRoot(document.body.appendChild(document.createElement("div")));
	client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
	client.setQueryData(["settings"], {});
	cached = spyOn(api, "getCachedStorage").mockResolvedValue({ cached: true, data: result });
	status = spyOn(api, "getStorageScanStatus").mockResolvedValue({
		state: {
			status: "idle",
			progressMessage: null,
			progressDetail: null,
			categories: [],
			result: null,
			error: null,
			startedAt: null,
			finishedAt: null,
			categoryJobs: [],
		},
	});
	cleanup = spyOn(api, "cleanupStorage");
	asked.length = 0;
	accept = true;
	sessionCleanup = spyOn(api, "getSessionCleanup").mockResolvedValue({ job: null });
});
afterEach(async () => {
	await act(async () => root.unmount());
	client.clear();
	for (const spy of [cached, status, cleanup, sessionCleanup]) spy.mockRestore();
	for (const [key, descriptor] of globals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	globals.clear();
});
afterAll(() => mock.restore());

async function flush() {
	await act(async () => {
		for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

async function render(node: ReactNode = <StorageSection />, language = "en") {
	const i18n = createInstance();
	await i18n.init({
		lng: language,
		resources: { en: { settings: en }, "zh-CN": { settings: zh } },
		react: { useSuspense: false },
	});
	await act(async () =>
		root.render(
			<I18nextProvider i18n={i18n}>
				<QueryClientProvider client={client}>
					<MantineProvider env="test">{node}</MantineProvider>
				</QueryClientProvider>
			</I18nextProvider>,
		),
	);
	await flush();
	return i18n;
}

function button(text: string, scope: ParentNode = document): HTMLButtonElement {
	const element = [...scope.querySelectorAll("button")].find((item) => item.textContent === text);
	if (!element) throw new Error(`Missing button ${text}`);
	return element;
}

async function click(element: HTMLElement | null | undefined) {
	if (!element) throw new Error("Missing click target");
	await act(async () => element.click());
	await flush();
}

test.each(["en", "zh-CN"])(
	"actual storage cards show service recording categories and never expose generic cleanup in %s",
	async (language) => {
		const labels = language === "en" ? en : zh;
		const i18n = await render(<StorageSection />, language);
		expect(cached).toHaveBeenCalledTimes(1);
		expect(document.querySelectorAll("[data-storage-category]")).toHaveLength(10);
		const checks = [
			[
				"requestRecordings",
				labels.storageRequestRecordings,
				labels.storageRequestRecordingsDesc,
				"1.0 KB",
				3,
			],
			[
				"savedRequestRecordings",
				labels.storageSavedRequestRecordings,
				labels.storageSavedRequestRecordingsDesc,
				"2.0 KB",
				7,
			],
		] as const;
		for (const [key, label, description, size, count] of checks) {
			const card = document.querySelector(`[data-storage-category="${key}"]`);
			expect(card).not.toBeNull();
			expect(card?.textContent).toContain(label);
			expect(card?.textContent).toContain(description);
			expect(card?.textContent).toContain(size);
			expect(card?.textContent).toContain(
				i18n.t("storageRequestDumpFileCount", { ns: "settings", count }),
			);
			expect(card?.querySelector("svg")).not.toBeNull();
			expect(card?.querySelector("button")).toBeNull();
		}
		expect(document.querySelector('[data-storage-category="savedRequestDumps"]')).toBeNull();
		expect(document.body.textContent).not.toContain("storageSavedRequestRecordings");
		expect(cleanup).not.toHaveBeenCalled();
	},
);

test.each(["en", "zh-CN"])(
	"the worktree card says where to remove one and has no cleanup button in %s",
	async (language) => {
		const labels = language === "en" ? en : zh;
		cached.mockResolvedValue({
			cached: true,
			data: {
				...result,
				categories: [{ key: "worktrees", sizeBytes: 4096, details: { worktreeCount: 2 } }],
			},
		});
		await render(<StorageSection />, language);
		await click(document.querySelector<HTMLElement>('[data-storage-category="worktrees"]'));
		const card = document.querySelector('[data-storage-detail="worktrees"]');
		expect(card?.textContent).toContain(labels.storageWorktreesDesc);
		expect(card?.textContent).toContain(labels.storageWorktreesRemoveHint);
		expect(card?.querySelector("button")).toBeNull();
	},
);

test("deleting shared files is a labelled button whose confirmation names what goes", async () => {
	cached.mockResolvedValue({
		cached: true,
		data: {
			...result,
			categories: [{ key: "shares", sizeBytes: 4096, details: { shareCount: 12 } }],
		},
	});
	cleanup.mockResolvedValue({ ok: true, removed: 12, freedBytes: 4096 });
	accept = false;
	const i18n = await render();
	await click(document.querySelector<HTMLElement>('[data-storage-category="shares"]'));
	const card = document.querySelector('[data-storage-detail="shares"]');
	if (!card) throw new Error("Missing shared files card");
	await click(button(en.storageCleanupShares, card));
	expect(asked).toEqual([
		{
			title: en.storageCleanupSharesTitle,
			message: i18n.t("storageCleanupSharesConfirm", {
				ns: "settings",
				count: 12,
				size: "4.0 KB",
			}),
			confirmLabel: en.storageCleanupDelete,
			confirmColor: "red",
		},
	]);
	expect(cleanup).not.toHaveBeenCalled();

	accept = true;
	await click(button(en.storageCleanupShares, card));
	expect(cleanup).toHaveBeenCalledWith("shares");
});

function sessionPreview(
	target: "archivedSessions" | "staleSessions",
): DatabaseCleanupPreviewResult {
	return {
		target,
		approxBytes: 2048,
		oldestAt: "2025-01-01T00:00:00.000Z",
		counts: {
			sessions: 2,
			narrators: 3,
			descendantNarrators: 1,
			messages: 5,
			toolCalls: 7,
			apiRequests: 4,
		},
		blockedCount: 0,
		warningCodes: [],
		samples: [
			{
				type: "narrator",
				id: target,
				title: `${target} sample`,
				descendantNarratorCount: 1,
			},
		],
		blocked: [],
	};
}

async function showSessionMaintenance(supported = true) {
	databaseSupported = supported;
	const summary = { count: 2, approxBytes: 2048, blockedCount: 0, oldestAt: null };
	const details = {
		mainBytes: 4096,
		walBytes: 0,
		shmBytes: 0,
		cleanupCandidates: {
			archivedSessions: summary,
			staleSessions: { ...summary, retentionDays: 90 },
			toolCallPayloads: { ...summary, count: 7, retentionDays: 180 },
		},
	} satisfies DatabaseStorageBreakdown;
	cached.mockResolvedValue({
		cached: true,
		data: {
			...result,
			categories: [{ key: "database", sizeBytes: 4096, details }],
		},
	});
	await render();
	await click(button(en.storageDatabase));
	await click(button(en.storageRetentionSessionMaintenance));
	const previewButtons = [...document.querySelectorAll("button")].filter(
		(item) => item.textContent === en.storageDatabasePreview,
	);
	expect(previewButtons).toHaveLength(2);
	expect(document.body.textContent).toContain(en.storageDatabaseTarget_archivedSessions);
	expect(document.body.textContent).toContain(en.storageDatabaseTarget_staleSessions);
	expect(document.body.textContent).not.toContain(en.storageDatabaseTarget_toolCallPayloads);
	return previewButtons;
}

function cleanupJob(
	target: SessionCleanupJob["target"],
	patch: Partial<SessionCleanupJob> = {},
): SessionCleanupJob {
	return {
		id: 1,
		target,
		status: "running",
		cancelling: false,
		done: 0,
		total: null,
		removed: 0,
		kept: 0,
		error: null,
		startedAt: 1_760_000_000_000,
		finishedAt: null,
		...patch,
	};
}

test.each(["archivedSessions", "staleSessions"] as const)(
	"session maintenance previews %s and hands its cleanup to a server job",
	async (target) => {
		const response = sessionPreview(target);
		const preview = spyOn(api, "previewDatabaseCleanup").mockResolvedValue(response);
		const start = spyOn(api, "startSessionCleanup").mockResolvedValue({
			started: true,
			job: cleanupJob(target),
		});
		try {
			const previewButtons = await showSessionMaintenance();
			await click(previewButtons[target === "archivedSessions" ? 0 : 1]);
			const input = {
				target,
				olderThanDays: target === "staleSessions" ? 90 : undefined,
				sampleLimit: 8,
			};
			expect(preview.mock.calls.map(([data]) => data)).toEqual([
				{ ...input, statistics: false },
				input,
			]);
			const dialog = document.querySelector('[role="dialog"]');
			expect(dialog).not.toBeNull();
			if (!dialog) throw new Error("Missing session cleanup dialog");
			expect(dialog.textContent).toContain(`${target} sample`);
			expect(dialog.textContent).toContain(en.storageDatabaseSampleSessions);
			expect(dialog.querySelector("input") !== null).toBe(target === "staleSessions");
			const cleanupButton = button(en.storageDatabaseCleanupAction, dialog);
			expect(cleanupButton.disabled).toBe(false);
			await click(cleanupButton);
			expect(start).toHaveBeenCalledWith({
				target,
				olderThanDays: target === "staleSessions" ? 90 : undefined,
			});
			expect(document.querySelector('[role="dialog"]')).toBeNull();
			const card = document.querySelector('[data-session-cleanup="running"]');
			expect(card?.textContent).toContain(en.storageSessionCleanupLeaveHint);
		} finally {
			preview.mockRestore();
			start.mockRestore();
		}
	},
);

test("a preview can be confirmed while its sizes are still being measured", async () => {
	const plan = { ...sessionPreview("archivedSessions"), approxBytes: 0 };
	let finish!: (preview: DatabaseCleanupPreviewResult) => void;
	const preview = spyOn(api, "previewDatabaseCleanup")
		.mockResolvedValueOnce(plan)
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
	try {
		const previewButtons = await showSessionMaintenance();
		await click(previewButtons[0]);
		const dialog = document.querySelector('[role="dialog"]');
		if (!dialog) throw new Error("Missing session cleanup dialog");
		expect(dialog.textContent).toContain(en.storageDatabasePreviewMeasuring);
		// Unmeasured sizes are absent, never shown as zero.
		expect(dialog.textContent).not.toContain("0 B");
		expect(button(en.storageDatabaseCleanupAction, dialog).disabled).toBe(false);
		await act(async () => finish(sessionPreview("archivedSessions")));
		await flush();
		expect(dialog.textContent).not.toContain(en.storageDatabasePreviewMeasuring);
		expect(dialog.textContent).toContain("2.0 KB");
	} finally {
		preview.mockRestore();
	}
});

test("a cleanup found running on the server shows its progress and can be stopped", async () => {
	databaseSupported = true;
	const running = cleanupJob("staleSessions", { done: 12, total: 40, removed: 12 });
	sessionCleanup.mockResolvedValue({ job: running });
	const cancel = spyOn(api, "cancelSessionCleanup").mockResolvedValue({
		job: { ...running, cancelling: true },
	});
	try {
		await render();
		const card = () => document.querySelector("[data-session-cleanup]");
		expect(card()?.textContent).toContain("12 / 40");
		await click(button(en.storageSessionCleanupStop, card() ?? undefined));
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(button(en.storageSessionCleanupStopping, card() ?? undefined).disabled).toBe(true);
	} finally {
		cancel.mockRestore();
	}
});

test("a result from before this visit is shown without starting a new scan", async () => {
	databaseSupported = true;
	sessionCleanup.mockResolvedValue({
		job: cleanupJob("archivedSessions", {
			status: "complete",
			done: 40,
			total: 40,
			removed: 38,
			kept: 2,
			finishedAt: 1_760_000_100_000,
		}),
	});
	const scan = spyOn(api, "startStorageScan");
	try {
		await render();
		const card = document.querySelector('[data-session-cleanup="complete"]');
		expect(card?.textContent).toContain("Deleted 38 session(s).");
		expect(card?.textContent).toContain("2 session(s)");
		expect(scan).not.toHaveBeenCalled();
	} finally {
		scan.mockRestore();
	}
});

test("session maintenance retains preview capability checks", async () => {
	const preview = spyOn(api, "previewDatabaseCleanup");
	try {
		const previewButtons = await showSessionMaintenance(false);
		for (const item of previewButtons) {
			expect(item.disabled).toBe(true);
			await click(item);
		}
		expect(preview).not.toHaveBeenCalled();
		expect(document.querySelector('[role="dialog"]')).toBeNull();
	} finally {
		preview.mockRestore();
	}
});

test("closing a session preview ignores its late response after opening another target", async () => {
	let finish!: (preview: DatabaseCleanupPreviewResult) => void;
	const preview = spyOn(api, "previewDatabaseCleanup")
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		)
		.mockResolvedValue(sessionPreview("archivedSessions"));
	try {
		const previewButtons = await showSessionMaintenance();
		await click(previewButtons[1]);
		expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
			en.storageDatabasePreviewLoading,
		);
		const close = document.querySelector<HTMLButtonElement>('[role="dialog"] button');
		expect(close).not.toBeNull();
		await click(close);
		await click(previewButtons[0]);
		await act(async () => finish(sessionPreview("staleSessions")));
		await flush();
		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.textContent).toContain("archivedSessions sample");
		expect(dialog?.textContent).not.toContain("staleSessions sample");
		expect(dialog?.querySelector("input")).toBeNull();
	} finally {
		preview.mockRestore();
	}
});

test.each(["en", "zh-CN"])(
	"automatic optimization shows only one brief running status in %s",
	async (language) => {
		const labels = language === "en" ? en : zh;
		const job = {
			cursor: 20,
			complete: false,
			paused: false,
			processed: 20,
			updatedAt: "2026-01-01",
		};
		const status: BlockBackfillStatus = {
			available: true,
			convert: job,
			verify: job,
			reindex: job,
			clear: job,
			restore: job,
			blocked: { clear: null, restore: null },
			rowsOnly: true,
			projectionRunning: false,
			maxRowid: 100,
			diagnostics: 0,
			running: true,
		};
		const backfill = spyOn(api, "getBlockBackfillStatus").mockResolvedValue({ status });
		try {
			await render(<BlockBackfillCard />, language);
			expect(backfill).toHaveBeenCalledTimes(1);
			for (const flags of [
				{ available: true, running: true, projectionRunning: false },
				{ available: true, running: false, projectionRunning: true },
				{ available: true, running: true, projectionRunning: true },
				{ available: true, running: false, projectionRunning: false },
				{ available: false, running: true, projectionRunning: true },
			]) {
				await act(async () =>
					client.setQueryData(["storage", "block-backfill"], { ...status, ...flags }),
				);
				await flush();
				const card = document.querySelector("[data-storage-blocks]");
				if (!flags.available || (!flags.running && !flags.projectionRunning)) {
					expect(card).toBeNull();
					continue;
				}
				expect(card?.textContent).toBe(labels.storageBlocksOptimizing);
				expect(card?.querySelectorAll(".mantine-Loader-root")).toHaveLength(1);
				expect(card?.querySelectorAll('button, input, [role="progressbar"]')).toHaveLength(0);
			}
		} finally {
			backfill.mockRestore();
		}
	},
);

test("the database card counts the prefix snapshot store beside the main file", async () => {
	const summary = { count: 0, approxBytes: 0, blockedCount: 0, oldestAt: null };
	const details = {
		mainBytes: 4096,
		walBytes: 0,
		shmBytes: 0,
		prefixSnapshotStore: { mainBytes: 8192, walBytes: 2048, shmBytes: 0 },
		searchIndexStore: { mainBytes: 4096, walBytes: 1024, shmBytes: 0 },
		categories: [
			{
				key: "sessions",
				tableCount: 2,
				rowCount: 3,
				approxContentBytes: 1024,
				diskBytes: 2048,
				indexBytes: 1024,
				totalBytes: 3072,
			},
		],
		cleanupCandidates: {
			archivedSessions: summary,
			staleSessions: { ...summary, retentionDays: 90 },
			toolCallPayloads: { ...summary, retentionDays: 180 },
		},
	} satisfies DatabaseStorageBreakdown;
	cached.mockResolvedValue({
		cached: true,
		data: { ...result, categories: [{ key: "database", sizeBytes: 14_336, details }] },
	});
	const i18n = await render();
	const card = document.querySelector('[data-storage-category="database"]');
	expect(card?.textContent).toContain(
		i18n.t("storageDatabasePrefixSnapshotStore", { ns: "settings", size: "10.0 KB" }),
	);
	expect(card?.textContent).toContain(
		i18n.t("storageDatabaseSearchIndexStore", { ns: "settings", size: "5.0 KB" }),
	);
	await click(button(en.storageDatabase));
	const detail = document.querySelector('[data-storage-detail="database"]');
	expect(detail?.textContent).toContain(en.storageDatabaseUsageSearchIndexStore);
	expect(detail?.textContent).toContain(en.storageDatabaseUsagePrefixSnapshotStore);
	expect(detail?.textContent).toContain(en.storageDatabaseUsagePrefixSnapshotStoreStats);
	expect(detail?.textContent).toContain("10.0 KB");
});
