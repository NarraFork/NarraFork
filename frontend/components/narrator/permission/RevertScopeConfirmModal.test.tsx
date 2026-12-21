import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { useRevertHistoryAction } from "@frontend/hooks/useNarrator";
import { useSwitchWorkspaceContext } from "@frontend/hooks/useWorkspaceContext";
import { ApiError } from "@frontend/lib/api";
import type {
	RevertActionConfirmOptions,
	RevertActionPlan,
	RevertActionPreview,
	RevertPlanFile,
	RevertScope,
	RevertScopePreviews,
	ScopedRevertUnavailableReason,
} from "@frontend/lib/api/narrators";
import { MantineProvider } from "@mantine/core";
import { notifications, notificationsStore } from "@mantine/notifications";
import { FILE_CHANGE_LIMITS } from "@shared/file-change-protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18next from "i18next";
import { parseHTML } from "linkedom";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider, initReactI18next } from "react-i18next";
import en from "../../../locales/en/narrator.json";
import zh from "../../../locales/zh-CN/narrator.json";
import {
	RevertActionConfirmModal,
	RevertScopeConfirmModal,
	type RevertScopeConfirmModalProps,
} from "./RevertScopeConfirmModal";

// Render real hooks, API helpers and Mantine controls; only fetch is intercepted.
// The Bun preload isolates HOME/NARRAFORK_HOME before this frontend-only suite imports.
const i18n = i18next.createInstance();
let root: Root | undefined;
let props: RevertScopeConfirmModalProps;
let confirmations: RevertActionConfirmOptions[];
let queryClient: QueryClient;
const previousGlobals = new Map<string, PropertyDescriptor | undefined>();
let requests: CapturedRequest[];
let respond: (request: CapturedRequest) => Response | Promise<Response>;
let action: "rollback_to_block" | "delete_tool_block";
let pending: { messageId: string; blockIndex: number; blockId: string } | null;
let execute: boolean;
let applyErrors: unknown[];
let applyCapturedAction: ((opts: RevertActionConfirmOptions) => Promise<unknown>) | undefined;

interface CapturedRequest {
	url: URL;
	method: string;
	body: Record<string, unknown> | undefined;
	signal: AbortSignal | null | undefined;
}

class TestResizeObserver {
	observe() {}
	unobserve() {}
	disconnect() {}
}

class TestMutationObserver {
	observe() {}
	disconnect() {}
	takeRecords() {
		return [];
	}
}

function overrideGlobal(name: string, value: unknown) {
	if (!previousGlobals.has(name))
		previousGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
	Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
}

function installDom() {
	const { window } = parseHTML("<!doctype html><html><head></head><body></body></html>");
	const storage = new Map<string, string>();
	const matchMedia = (query: string) => ({
		matches: false,
		media: query,
		onchange: null,
		addListener() {},
		removeListener() {},
		addEventListener() {},
		removeEventListener() {},
		dispatchEvent: () => false,
	});
	Object.assign(window, {
		matchMedia,
		ResizeObserver: TestResizeObserver,
		MutationObserver: TestMutationObserver,
		requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(callback, 0),
		cancelAnimationFrame: (id: number) => clearTimeout(id),
	});
	const overrides = {
		window,
		document: window.document,
		navigator: window.navigator,
		Event: window.Event,
		Document: window.Document,
		ShadowRoot: window.ShadowRoot,
		HTMLElement: window.HTMLElement,
		HTMLButtonElement: window.HTMLButtonElement,
		HTMLInputElement: window.HTMLInputElement,
		HTMLAnchorElement: window.HTMLAnchorElement,
		localStorage: {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => storage.set(key, value),
			removeItem: (key: string) => storage.delete(key),
			clear: () => storage.clear(),
		},
		Element: window.Element,
		Node: window.Node,
		Text: window.Text,
		ResizeObserver: TestResizeObserver,
		MutationObserver: TestMutationObserver,
		matchMedia,
		requestAnimationFrame: window.requestAnimationFrame,
		cancelAnimationFrame: window.cancelAnimationFrame,
		getComputedStyle: () => ({ getPropertyValue: () => "" }),
		IS_REACT_ACT_ENVIRONMENT: false,
	};
	for (const [name, value] of Object.entries(overrides)) overrideGlobal(name, value);
}

function completePreview(overrides: Partial<RevertScopePreviews> = {}): RevertScopePreviews {
	const ours = { deviceId: "local", filePath: "/workspace/ours.ts", willBeDeleted: false };
	const plan = preparedActionPreview().plan;
	if (!plan) throw new Error("Missing fixture plan");
	return {
		scope: "narrator",
		affectedFiles: [ours],
		narratorScope: {
			available: true,
			files: [ours],
			conflicts: [],
			totalFileCount: 1,
			hasMore: false,
		},
		revertPlan: {
			...plan,
			planId: "plan-1",
			action: "rollback_to_block",
			previewKey: "review-key",
			filesComplete: true,
			expectedFileCount: overrides.narratorScope?.files.length ?? 1,
		},
		...overrides,
	};
}

async function flush() {
	for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function render(overrides: Partial<RevertScopeConfirmModalProps> = {}) {
	props = { ...props, ...overrides };
	root?.render(
		<I18nextProvider i18n={i18n}>
			<MantineProvider env="test">
				<RevertScopeConfirmModal {...props} />
			</MantineProvider>
		</I18nextProvider>,
	);
	await flush();
}

function button(label: string): HTMLButtonElement {
	const element = Array.from(document.body.querySelectorAll("button")).find(
		(candidate) => candidate.textContent?.trim() === label,
	);
	if (!(element instanceof HTMLButtonElement)) throw new Error(`Missing button: ${label}`);
	return element;
}

async function click(element: HTMLElement) {
	element.dispatchEvent(new Event("click", { bubbles: true }));
	await flush();
}

function assertUnavailable(locale: typeof en | typeof zh = en) {
	expect(button(locale.revertScopeUnavailableTitle).disabled).toBe(true);
	expect(document.body.textContent).not.toContain(locale.rollbackConfirmNoFiles);
	expect(document.body.textContent).not.toContain(locale.revertScopeNothingOwned);
	expect(button(props.messagesOnlyLabel).disabled).toBe(false);
}

beforeEach(async () => {
	installDom();
	requests = [];
	respond = () => {
		throw new Error("Unexpected HTTP request in fixture");
	};
	overrideGlobal(
		"fetch",
		Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				const request = {
					url: new URL(String(input), "https://test.invalid"),
					method: init?.method ?? "GET",
					body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
					signal: init?.signal,
				};
				requests.push(request);
				return respond(request);
			},
			{ preconnect() {} },
		),
	);
	queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: 3, retryDelay: 0 } },
	});
	queryClient.setQueryData(["workspaceContext", "narrator-test"], {
		deviceId: "remote-history",
		contextKey: "remote-context",
		revision: 1,
	});
	action = "rollback_to_block";
	pending = { messageId: "message-1", blockIndex: 3, blockId: "block-1" };
	execute = false;
	applyErrors = [];
	applyCapturedAction = undefined;
	notifications.clean();
	if (!i18n.isInitialized) {
		await i18n.use(initReactI18next).init({
			lng: "en",
			fallbackLng: "en",
			defaultNS: "narrator",
			resources: { en: { narrator: en }, "zh-CN": { narrator: zh } },
			interpolation: { escapeValue: false },
			react: { useSuspense: false },
		});
	}
	await i18n.changeLanguage("en");
	confirmations = [];
	props = {
		opened: true,
		title: "Confirm rollback",
		description: "Delete the selected history.",
		data: undefined,
		previewKey: "review-key",
		isLoading: false,
		confirmWithRevertLabel: en.rollbackConfirmWithRevert,
		confirmNoFilesLabel: en.rollbackConfirm,
		messagesOnlyLabel: en.rollbackConfirmMessagesOnly,
		onConfirm: (opts) => confirmations.push(opts),
		onCancel: () => {},
	};
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	root?.unmount();
	root = undefined;
	queryClient.clear();
	notifications.clean();
	await flush();
	for (const [name, descriptor] of previousGlobals) {
		if (descriptor) Object.defineProperty(globalThis, name, descriptor);
		else Reflect.deleteProperty(globalThis, name);
	}
	previousGlobals.clear();
});

describe("RevertScopeConfirmModal evidence gating", () => {
	for (const hasCachedData of [false, true]) {
		test(`loading blocks file rollback but retains history-only (cached=${hasCachedData})`, async () => {
			await render({ isLoading: true, data: hasCachedData ? completePreview() : undefined });
			assertUnavailable();
			await click(button(en.revertScopeUnavailableTitle));
			expect(confirmations).toEqual([]);
			await click(button(props.messagesOnlyLabel));
			expect(confirmations).toEqual([{ skipRevert: true }]);
		});
	}

	test("a failed or missing preview is not an empty file set", async () => {
		await render();
		assertUnavailable();
		expect(document.body.textContent).toContain(en.revertScopeUnavailable);
		await click(button(props.messagesOnlyLabel));
		expect(confirmations).toEqual([{ skipRevert: true }]);
	});

	test("legacy files stay viewable without promising to revert or delete them", async () => {
		await render({ data: { affectedFiles: completePreview().narratorScope?.files ?? [] } });
		assertUnavailable();
		expect(document.body.textContent).toContain(en.revertScopeLegacyUnverified);
		expect(document.body.textContent).toContain(en.revertScopeRecordedFiles);
		expect(document.body.textContent).toContain("/workspace/ours.ts");
		expect(document.body.textContent).not.toContain(en.rollbackConfirmFiles);
		expect(document.body.textContent).not.toContain(en.fileMod_willBeDeleted);
		expect(document.body.textContent).not.toContain(en.fileMod_willBeReverted);
		await click(button(en.revertScopeUnavailableTitle));
		expect(confirmations).toEqual([]);
	});

	for (const scope of [undefined, "future_scope" as RevertScope]) {
		test(`missing or unknown scope metadata blocks otherwise available previews (${scope})`, async () => {
			await render({ data: completePreview({ scope }) });
			assertUnavailable();
			expect(document.body.querySelector("input[type=radio]")).toBeNull();
		});
	}

	test("a known scope without its preview is unavailable", async () => {
		await render({ data: { scope: "narrator", affectedFiles: [] } });
		assertUnavailable();
	});

	for (const truncated of [{ hasMore: true }, { totalFileCount: 2 }]) {
		test(`a partially listed narrator scope is not executable (${JSON.stringify(truncated)})`, async () => {
			const data = completePreview();
			Object.assign(data.narratorScope ?? {}, truncated);
			await render({ data });
			assertUnavailable();
			expect(document.body.textContent).toContain(en.revertScopePreviewTruncated);
			expect(document.body.textContent).toContain("/workspace/ours.ts");
			await click(button(en.revertScopeUnavailableTitle));
			expect(confirmations).toEqual([]);
		});
	}

	test("a narrator scope without a conflict assessment is not verified", async () => {
		const data = completePreview();
		if (data.narratorScope) data.narratorScope.conflicts = undefined as unknown as string[];
		await render({ data });
		assertUnavailable();
	});

	test("conflicts block narrator rollback rather than selecting workspace", async () => {
		const data = completePreview({ scope: "workspace" });
		if (data.narratorScope) data.narratorScope.conflicts = ["/workspace/ours.ts"];
		await render({ data });
		assertUnavailable();
		expect(document.body.querySelector("input[type=radio]")).toBeNull();
		expect(document.body.textContent).toContain(en.revertScopeConflictTitle);
	});

	test("complete conflict-free evidence retains the positive narrator confirmation", async () => {
		await render({ data: completePreview() });
		expect(button(props.confirmWithRevertLabel).disabled).toBe(false);
		expect(document.body.textContent).toContain(en.rollbackConfirmFiles);
		await click(button(props.confirmWithRevertLabel));
		expect(confirmations).toEqual([
			{
				skipRevert: false,
				revertPlan: { planId: "plan-1", planHash: "hash-plan-1", action: "rollback_to_block" },
			},
		]);
	});

	for (const reason of [undefined, "nothing_owned"] as const) {
		test(`verified empty scope stays narrow (${reason})`, async () => {
			await render({
				data: completePreview({
					narratorScope: { available: true, reason, files: [], conflicts: [] },
				}),
			});
			expect(document.body.textContent).toContain(
				reason ? en.revertScopeNothingOwned : en.rollbackConfirmNoFiles,
			);
			await click(button(props.confirmNoFilesLabel));
			expect(confirmations).toEqual([
				{
					skipRevert: false,
					revertPlan: { planId: "plan-1", planHash: "hash-plan-1", action: "rollback_to_block" },
				},
			]);
		});
	}

	test("submitting shows progress, not the spent plan, and offers no confirmation", async () => {
		await render({ data: completePreview(), submitting: true });
		expect(document.body.textContent).toContain(en.revertApplying);
		expect(document.body.textContent).not.toContain(en.revertPlanReloadRequired);
		expect(document.body.textContent).not.toContain(en.revertScopeRecordedFiles);
		expect(document.body.querySelector(".mantine-Alert-root")).toBeNull();
		expect(hasButton(props.messagesOnlyLabel)).toBe(false);
		expect(button(en.cancel).disabled).toBe(true);
		await click(button(en.revertApplying));
		expect(confirmations).toEqual([]);
	});
});

test("legacy scope-only preview cannot authorize a restore", async () => {
	await render({ data: completePreview({ revertPlan: undefined }) });
	assertUnavailable();
	expect(document.body.querySelector("input[type=radio]")).toBeNull();
	await click(button(en.revertScopeUnavailableTitle));
	expect(confirmations).toEqual([]);
});

function preparedActionPreview(overrides: Partial<RevertActionPlan> = {}): RevertActionPreview {
	return {
		action,
		executable: false,
		historySummary: { deletedMessageCount: 4, deletedBlockCount: 2 },
		plan: {
			id: "plan-1",
			planHash: "hash-plan-1",
			status: "prepared",
			coverageComplete: true,
			expectedFileCount: 2,
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
			expired: false,
			kind: action === "rollback_to_block" ? "rollback_to_block" : "history_delete",
			selectorKind: action === "rollback_to_block" ? "after_block" : "tool_calls",
			...overrides,
		},
	};
}

function planFile(index: number): RevertPlanFile {
	return {
		id: `file-${index}`,
		fileKey: `key-${index}`,
		sequence: index,
		identityJson: {
			deviceId: "device-test",
			displayPath: `/workspace/file-${index}.ts`,
			lexicalPath: `/workspace/file-${index}.ts`,
			canonicalPath: `/workspace/file-${index}.ts`,
		},
		expectedStateJson: { kind: "regular" },
		desiredStateJson: { kind: index === 1 ? "absent" : "regular" },
	};
}

function reply(body: unknown, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function filesReply(items: RevertPlanFile[], hasMore = false) {
	return reply({
		items,
		hasMore,
		nextCursor: hasMore ? { fileKey: items.at(-1)?.fileKey } : null,
		executable: false,
	});
}

function normalResponse(request: CapturedRequest): Response {
	if (request.url.pathname.endsWith("/revert-action-preview"))
		return reply(preparedActionPreview());
	if (request.url.pathname.endsWith("/files")) return filesReply([planFile(0), planFile(1)]);
	if (request.url.pathname.endsWith("/apply")) {
		return reply({
			planId: "plan-1",
			status: "committed",
			journalStatus: "committed",
			historyCommitted: true,
			historyStatus: "complete",
			files: [],
			settling: false,
			reason: null,
		});
	}
	if (request.method === "DELETE" || request.url.pathname.endsWith("/blocks/rollback")) {
		return reply({ ok: true, deleted: 1, failed: 0, results: [] });
	}
	throw new Error(`Unexpected fixture request: ${request.url}`);
}

function deferredResponse() {
	let resolve!: (response: Response) => void;
	const promise = new Promise<Response>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function WorkspaceSwitch() {
	const mutation = useSwitchWorkspaceContext("narrator-test");
	return (
		<button
			type="button"
			data-workspace-switch
			onClick={() =>
				mutation.mutate({
					expectedRevision: 1,
					requestId: "switch-request",
					target: { deviceId: "local", cwd: "/new" },
				})
			}
		>
			Switch workspace
		</button>
	);
}

function ActionFlow({
	target,
	selectedAction,
}: {
	target: typeof pending;
	selectedAction: typeof action;
}) {
	const mutation = useRevertHistoryAction("narrator-test");
	applyCapturedAction = target
		? (opts) => mutation.mutateAsync({ action: selectedAction, target, opts })
		: undefined;
	return (
		<RevertActionConfirmModal
			narratorId="narrator-test"
			action={selectedAction}
			pending={target}
			submitting={mutation.isPending}
			onCancel={() => {}}
			onConfirm={(opts) => {
				confirmations.push(opts);
				if (execute && target) {
					void mutation.mutateAsync({ action: selectedAction, target, opts }).catch((error) => {
						applyErrors.push(error);
					});
				}
			}}
		/>
	);
}

async function renderAction() {
	props.messagesOnlyLabel =
		action === "rollback_to_block" ? en.rollbackConfirmMessagesOnly : en.blockDeleteHistoryOnly;
	root?.render(
		<I18nextProvider i18n={i18n}>
			<QueryClientProvider client={queryClient}>
				<MantineProvider env="test">
					<WorkspaceSwitch />
					<ActionFlow target={pending} selectedAction={action} />
				</MantineProvider>
			</QueryClientProvider>
		</I18nextProvider>,
	);
	await flush();
}

async function waitFor(check: () => boolean) {
	// Zero-delay turns can finish before the real preview expiry and timeout timers fire.
	const deadline = performance.now() + 1_000;
	while (!check()) {
		if (performance.now() >= deadline) throw new Error("UI condition did not settle");
		await Bun.sleep(5);
	}
}

function requestsTo(suffix: string) {
	return requests.filter((request) => request.url.pathname.endsWith(suffix));
}

function fixedPreview(): RevertScopePreviews {
	const plan = preparedActionPreview({ expectedFileCount: 1 }).plan;
	if (!plan) throw new Error("Missing fixture plan");
	return completePreview({
		workspaceScope: undefined,
		revertPlan: { ...plan, planId: plan.id, action, previewKey: "opening-1", filesComplete: true },
	});
}

function hasButton(label: string) {
	return Array.from(document.body.querySelectorAll("button")).some(
		(candidate) => candidate.textContent?.trim() === label,
	);
}

describe("local message-only confirmation", () => {
	for (const selectedAction of ["rollback_to_block", "delete_tool_block"] as const) {
		for (const [language, locale] of Object.entries({ en, "zh-CN": zh })) {
			test(`${language}: ${selectedAction} confirms without any file preview or plan`, async () => {
				action = selectedAction;
				execute = true;
				await i18n.changeLanguage(language);
				queryClient.setQueryData(["workspaceContext", "narrator-test"], {
					deviceId: "local",
					contextKey: "local-context",
					revision: 2,
				});
				respond = (request) => {
					if (request.url.pathname.endsWith("/blocks/rollback")) return reply({ ok: true });
					if (request.url.pathname.endsWith("/blocks") && request.method === "DELETE")
						return reply({ ok: true, results: [{ blockId: "block-1", messageDeleted: false }] });
					throw new Error(`Unexpected request: ${request.url.pathname}`);
				};
				await renderAction();
				expect(requests).toHaveLength(0);
				expect(confirmations).toHaveLength(0);
				expect(document.body.textContent).toContain(locale.revertMessagesOnlyKeepFiles);
				expect(document.body.textContent).toContain(
					selectedAction === "rollback_to_block"
						? locale.rollbackMessagesOnlyConfirmDesc
						: locale.blockDeleteMessagesOnlyConfirmDesc,
				);
				expect(document.body.querySelector(".mantine-Alert-root")).toBeNull();
				expect(hasButton(locale.revertScopeUnavailableTitle)).toBe(false);
				await click(
					button(
						selectedAction === "rollback_to_block"
							? locale.rollbackConfirm
							: locale.contextMenu_delete,
					),
				);
				await waitFor(() => requests.length === 1);
				expect(confirmations).toEqual([{ skipRevert: true }]);
				expect(requests[0]?.body).toEqual({ blockIds: ["block-1"], skipRevert: true });
				expect(requestsTo("/revert-action-preview")).toHaveLength(0);
				expect(applyErrors).toHaveLength(0);
			});
		}
	}

	for (const deviceId of [undefined, null, "", "  "]) {
		test(`a cached context with deviceId=${JSON.stringify(deviceId)} authorizes neither local actions nor previews`, async () => {
			queryClient.setQueryData(["workspaceContext", "narrator-test"], {
				deviceId,
				contextKey: "malformed",
				revision: 1,
			});
			await renderAction();
			expect(requests).toHaveLength(0);
			expect(document.body.textContent).not.toContain(en.revertMessagesOnlyKeepFiles);
			expect(button(props.messagesOnlyLabel).disabled).toBe(true);
			await click(button(props.messagesOnlyLabel));
			expect(confirmations).toHaveLength(0);
		});
	}

	test("a captured confirmation rechecks transition and never turns an old file plan into local message deletion", async () => {
		respond = normalResponse;
		await renderAction();
		await waitFor(() => hasButton(en.rollbackConfirmWithRevert));
		const captured = applyCapturedAction;
		if (!captured) throw new Error("Missing captured action");
		const count = requests.length;
		queryClient.setQueryData(["workspaceContextTransition", "narrator-test"], true);
		await expect(captured({ skipRevert: true })).rejects.toThrow(en.revertPlanReloadRequired);
		expect(requests).toHaveLength(count);
		queryClient.setQueryData(["workspaceContext", "narrator-test"], {
			deviceId: "local",
			contextKey: "local-new",
			revision: 2,
		});
		queryClient.setQueryData(["workspaceContextTransition", "narrator-test"], false);
		await expect(
			captured({
				skipRevert: false,
				revertPlan: {
					planId: "plan-1",
					planHash: "old-hash",
					action: "rollback_to_block",
				},
			}),
		).rejects.toThrow(en.revertPlanReloadRequired);
		expect(requests).toHaveLength(count);
		await flush();
	});

	for (const outcome of ["success", "lost_response", "unverified_read"] as const) {
		test(`workspace switch ${outcome} revokes old-device previews and confirmations until authoritative resolution`, async () => {
			const response = deferredResponse();
			const recovery = deferredResponse();
			respond = (request) => {
				if (request.url.pathname.endsWith("/workspace-context/switch")) return response.promise;
				if (request.url.pathname.endsWith("/workspace-context")) return recovery.promise;
				return normalResponse(request);
			};
			await renderAction();
			await waitFor(() => hasButton(en.rollbackConfirmWithRevert));
			const previewCount = requestsTo("/revert-action-preview").length;
			const control = document.querySelector<HTMLElement>("[data-workspace-switch]");
			if (!control) throw new Error("Missing workspace switch control");
			await click(control);
			expect(requestsTo("/workspace-context/switch")).toHaveLength(1);
			expect(queryClient.getQueryData(["workspaceContextTransition", "narrator-test"])).toBe(true);
			expect(hasButton(en.rollbackConfirmWithRevert)).toBe(false);
			expect(button(props.messagesOnlyLabel).disabled).toBe(true);
			await click(button(props.messagesOnlyLabel));
			expect(confirmations).toHaveLength(0);
			expect(requestsTo("/revert-action-preview")).toHaveLength(previewCount);
			const current = { deviceId: "local", contextKey: "switched-local", revision: 2 };
			if (outcome === "success") {
				response.resolve(reply({ changed: true, current }));
			} else {
				response.resolve(reply({ error: "Lost switch response" }, 500));
				await waitFor(() => requestsTo("/workspace-context").length === 1);
				expect(button(props.messagesOnlyLabel).disabled).toBe(true);
				recovery.resolve(
					reply(outcome === "unverified_read" ? { ...current, deviceId: undefined } : current),
				);
			}
			if (outcome === "unverified_read") {
				await flush();
				expect(queryClient.getQueryData(["workspaceContextTransition", "narrator-test"])).toBe(
					true,
				);
				expect(button(props.messagesOnlyLabel).disabled).toBe(true);
			} else {
				await waitFor(
					() => document.body.textContent?.includes(en.revertMessagesOnlyKeepFiles) === true,
				);
				expect(queryClient.getQueryData(["workspaceContextTransition", "narrator-test"])).toBe(
					false,
				);
				await click(button(en.rollbackConfirm));
				expect(confirmations).toEqual([{ skipRevert: true }]);
			}
			expect(requestsTo("/revert-action-preview")).toHaveLength(previewCount);
		});
	}

	test("a switching cached local context does not authorize the local confirmation", async () => {
		queryClient.setQueryData(["workspaceContext", "narrator-test"], {
			deviceId: "local",
			contextKey: "cached-local",
			revision: 1,
		});
		queryClient.setQueryData(["workspaceContextTransition", "narrator-test"], true);
		await renderAction();
		expect(requests).toHaveLength(0);
		expect(document.body.textContent).not.toContain(en.revertMessagesOnlyKeepFiles);
		expect(hasButton(en.rollbackConfirm)).toBe(false);
		respond = (request) => {
			if (request.url.pathname.endsWith("/revert-action-preview"))
				return reply(preparedActionPreview({ expectedFileCount: 0 }));
			return filesReply([]);
		};
		queryClient.setQueryData(["workspaceContext", "narrator-test"], {
			deviceId: "RemoteCase",
			contextKey: "remote-new",
			revision: 2,
		});
		queryClient.setQueryData(["workspaceContextTransition", "narrator-test"], false);
		await waitFor(() => requestsTo("/revert-action-preview").length === 1);
		expect(document.body.textContent).not.toContain(en.revertMessagesOnlyKeepFiles);
	});

	test("switching from remote to local cancels the file preview and ignores its late plan", async () => {
		const response = deferredResponse();
		respond = () => response.promise;
		await renderAction();
		const request = requestsTo("/revert-action-preview")[0];
		expect(request).toBeDefined();
		queryClient.setQueryData(["workspaceContext", "narrator-test"], {
			deviceId: "local",
			contextKey: "local-new",
			revision: 2,
		});
		await waitFor(
			() => document.body.textContent?.includes(en.revertMessagesOnlyKeepFiles) === true,
		);
		expect(request?.signal?.aborted).toBe(true);
		response.resolve(reply(preparedActionPreview()));
		await flush();
		expect(requestsTo("/files")).toHaveLength(0);
		expect(hasButton(en.rollbackConfirmWithRevert)).toBe(false);
		await click(button(en.rollbackConfirm));
		expect(confirmations).toEqual([{ skipRevert: true }]);
	});

	test("an unresolved workspace is not inferred to be local", async () => {
		queryClient.removeQueries({ queryKey: ["workspaceContext", "narrator-test"] });
		const context = deferredResponse();
		respond = () => context.promise;
		await renderAction();
		expect(requestsTo("/workspace-context")).toHaveLength(1);
		expect(requestsTo("/revert-action-preview")).toHaveLength(0);
		expect(document.body.textContent).not.toContain(en.revertMessagesOnlyKeepFiles);
		context.resolve(reply({ deviceId: "local", contextKey: "resolved-local", revision: 1 }));
		await waitFor(
			() => document.body.textContent?.includes(en.revertMessagesOnlyKeepFiles) === true,
		);
		expect(requestsTo("/revert-action-preview")).toHaveLength(0);
		expect(confirmations).toHaveLength(0);
	});
});

describe("fixed plan review stays minimal", () => {
	for (const [language, locale] of Object.entries({ en, "zh-CN": zh })) {
		test(`${language}: a ready plan shows no alert and no reload`, async () => {
			await i18n.changeLanguage(language);
			props.messagesOnlyLabel = locale.rollbackConfirmMessagesOnly;
			await render({ data: fixedPreview(), previewKey: "opening-1", onReload: () => {} });
			expect(button(props.confirmWithRevertLabel).disabled).toBe(false);
			expect(button(props.messagesOnlyLabel).disabled).toBe(false);
			expect(hasButton(locale.revertPlanReload)).toBe(false);
			expect(document.body.querySelector(".mantine-Alert-root")).toBeNull();
			// Local files carry no device badge.
			expect(document.body.textContent).not.toContain("local");
		});

		test(`${language}: an empty plan offers only cancel and confirm`, async () => {
			await i18n.changeLanguage(language);
			props.messagesOnlyLabel = locale.rollbackConfirmMessagesOnly;
			const data = fixedPreview();
			if (data.revertPlan) data.revertPlan.expectedFileCount = 0;
			data.affectedFiles = [];
			data.narratorScope = { available: true, files: [], conflicts: [] };
			await render({ data, previewKey: "opening-1", onReload: () => {} });
			expect(button(props.confirmNoFilesLabel).disabled).toBe(false);
			expect(hasButton(props.messagesOnlyLabel)).toBe(false);
			expect(hasButton(locale.revertPlanReload)).toBe(false);
			expect(document.body.querySelector(".mantine-Alert-root")).toBeNull();
			await click(button(props.confirmNoFilesLabel));
			expect(confirmations).toHaveLength(1);
			expect(confirmations[0]?.skipRevert).toBe(false);
		});

		test(`${language}: legacy previews remain read-only`, async () => {
			await i18n.changeLanguage(language);
			await render({ data: completePreview({ revertPlan: undefined }) });
			expect(document.body.querySelector("input[type=radio]")).toBeNull();
		});

		test(`${language}: a prepared partial plan explains that message history is kept`, async () => {
			await i18n.changeLanguage(language);
			props.messagesOnlyLabel = locale.rollbackConfirmMessagesOnly;
			const data = fixedPreview();
			if (data.revertPlan) data.revertPlan.coverageComplete = false;
			await render({ data, previewKey: "opening-1" });
			expect(document.body.textContent).toContain(locale.revertPlanIncompleteWarning);
			expect(button(locale.revertPartialConfirm).disabled).toBe(false);
			expect(hasButton(props.messagesOnlyLabel)).toBe(true);
		});
	}
});

describe("fixed plan confirmation guards", () => {
	test("conflict-free but unavailable scope never enables a block deletion", async () => {
		await render({
			data: completePreview({ narratorScope: { available: false, files: [], conflicts: [] } }),
		});
		assertUnavailable();
	});

	test("the new flow cannot fall back to a legacy available scope without a plan", async () => {
		await render({ data: completePreview(), previewKey: "opening-1" });
		assertUnavailable();
	});

	test("only the reviewed id/hash/action is passed to confirmation", async () => {
		await render({ data: fixedPreview(), previewKey: "opening-1" });
		await click(button(en.rollbackConfirmWithRevert));
		expect(confirmations).toEqual([
			{
				skipRevert: false,
				revertPlan: { planId: "plan-1", planHash: "hash-plan-1", action: "rollback_to_block" },
			},
		]);
		assertUnavailable();
	});

	for (const patch of [
		{ status: "planned" },
		{ coverageComplete: undefined },
		{ planHash: null },
		{ expired: true },
		{ expiresAt: new Date(0).toISOString() },
		{ expiresAt: "invalid-date" },
		{ filesComplete: false },
		{ expectedFileCount: 2 },
		{ previewKey: "previous-opening" },
	]) {
		test(`ineligible plan is blocked despite an available scope: ${JSON.stringify(patch)}`, async () => {
			const data = fixedPreview();
			Object.assign(data.revertPlan ?? {}, patch);
			await render({ data, previewKey: "opening-1" });
			assertUnavailable();
			await click(button(en.revertScopeUnavailableTitle));
			expect(confirmations).toEqual([]);
		});
	}

	for (const stateChange of ["reopen", "loading"] as const) {
		test(`${stateChange} revokes the same previously ready plan`, async () => {
			await render({ data: fixedPreview(), previewKey: "opening-1" });
			if (stateChange === "reopen") {
				await render({ opened: false });
				await render({ opened: true });
			} else {
				await render({ isLoading: true });
				await render({ isLoading: false });
			}
			assertUnavailable();
			expect(document.body.textContent).toContain(en.revertPlanReloadRequired);
		});
	}
});

describe("fixed action preview HTTP flow", () => {
	test("verified zero-file plan still loads its terminal page before enabling confirmation", async () => {
		const files = deferredResponse();
		respond = (request) =>
			request.url.pathname.endsWith("/files")
				? files.promise
				: reply(preparedActionPreview({ expectedFileCount: 0 }));
		await renderAction();
		assertUnavailable();
		files.resolve(filesReply([]));
		await flush();
		expect(document.body.textContent).toContain(en.rollbackConfirmNoFiles);
		expect(button(en.rollbackConfirm).disabled).toBe(false);
		await click(button(en.rollbackConfirm));
		expect(confirmations[0]?.revertPlan?.planId).toBe("plan-1");
	});

	for (const fault of ["wrong_action", "missing_summary", "malformed_json"] as const) {
		test(`invalid success payload is not a verified preview: ${fault}`, async () => {
			respond = () =>
				fault === "malformed_json"
					? new Response("{broken", { headers: { "content-type": "application/json" } })
					: reply({
							...preparedActionPreview(),
							...(fault === "wrong_action"
								? { action: "delete_tool_block" }
								: { historySummary: null }),
						});
			await renderAction();
			assertUnavailable();
			expect(document.body.textContent).toContain(en.revertPlanPreviewFailed);
			expect(requestsTo("/files")).toHaveLength(0);
		});
	}

	test("all pages, exact counts and actual paths are reviewed before confirmation", async () => {
		const next = deferredResponse();
		respond = (request) => {
			if (request.url.pathname.endsWith("/files")) {
				return request.url.searchParams.has("cursor")
					? next.promise
					: filesReply([planFile(0)], true);
			}
			return normalResponse(request);
		};
		await renderAction();
		await waitFor(() => requestsTo("/files").length === 2);
		assertUnavailable();
		expect(requestsTo("/files")[0].url.searchParams.get("limit")).toBe("32");
		expect(requestsTo("/files")[1].url.searchParams.get("cursor")).toBe("key-0");
		expect(requestsTo("/files")[1].url.pathname).toContain("/revert-plans/plan-1/files");
		next.resolve(filesReply([planFile(1)]));
		await waitFor(() => document.body.textContent?.includes(en.rollbackConfirmWithRevert) === true);
		expect(button(en.rollbackConfirmWithRevert).disabled).toBe(false);
		expect(document.body.textContent).toContain("This plan deletes 4 message(s) and 2 block(s).");
		expect(document.body.textContent).toContain("/workspace/file-0.ts");
		expect(document.body.textContent).toContain("/workspace/file-1.ts");
		expect(document.body.textContent).toContain("device-test");
		expect(document.body.textContent).toContain(en.fileMod_willBeDeleted);
		expect(document.body.textContent).toContain(en.fileMod_willBeReverted);
		await click(button(en.rollbackConfirmWithRevert));
		expect(confirmations[0]?.revertPlan).toEqual({
			planId: "plan-1",
			planHash: "hash-plan-1",
			action,
		});
		const post = requestsTo("/revert-action-preview")[0];
		expect(post.method).toBe("POST");
		expect(post.url.pathname).toBe("/api/narrators/narrator-test/blocks/revert-action-preview");
		expect(post.body).toMatchObject({ action, blockIds: ["block-1"] });
		expect(typeof post.body?.idempotencyKey).toBe("string");
	});

	for (const endpoint of ["/revert-action-preview", "/files"]) {
		test(`failed ${endpoint} is not empty success and is never automatically retried`, async () => {
			respond = (request) =>
				request.url.pathname.endsWith(endpoint)
					? reply({ error: "fixture request failed" }, 503)
					: normalResponse(request);
			await renderAction();
			assertUnavailable();
			expect(document.body.textContent).toContain(en.revertPlanPreviewFailed);
			expect(document.body.textContent).toContain("fixture request failed");
			await flush();
			expect(requestsTo(endpoint)).toHaveLength(1);
			await click(button(props.messagesOnlyLabel));
			expect(confirmations).toEqual([{ skipRevert: true }]);
		});
	}

	for (const fault of ["count", "duplicate", "cursor", "unknown_state"] as const) {
		test(`incomplete pagination fails closed: ${fault}`, async () => {
			respond = (request) => {
				if (!request.url.pathname.endsWith("/files")) return normalResponse(request);
				if (fault === "count") return filesReply([planFile(0)]);
				if (fault === "duplicate") return filesReply([planFile(0), planFile(0)]);
				if (fault === "unknown_state")
					return filesReply([
						{ ...planFile(0), expectedStateJson: { kind: "unknown" } },
						planFile(1),
					]);
				return reply({
					items: [planFile(0)],
					hasMore: true,
					nextCursor: { fileKey: "wrong-cursor" },
				});
			};
			await renderAction();
			assertUnavailable();
			expect(document.body.textContent).toContain(en.revertScopePreviewTruncated);
			expect(requestsTo("/files")).toHaveLength(1);
		});
	}

	test("an unavailable target is shown while other planned files remain actionable", async () => {
		respond = (request) =>
			request.url.pathname.endsWith("/files")
				? filesReply([
						{
							...planFile(0),
							desiredStateJson: { kind: "unknown", reason: "history_unavailable" },
						},
						planFile(1),
					])
				: request.url.pathname.endsWith("/revert-action-preview")
					? reply(preparedActionPreview({ coverageComplete: false }))
					: normalResponse(request);
		await renderAction();
		expect(document.body.textContent).toContain(en.revertFileUnavailable);
		expect(button(en.revertPartialConfirm).disabled).toBe(false);
	});

	test("the shared file count limit refuses loading an oversized plan", async () => {
		respond = () =>
			reply(preparedActionPreview({ expectedFileCount: FILE_CHANGE_LIMITS.revertFiles + 1 }));
		await renderAction();
		assertUnavailable();
		expect(document.body.textContent).toContain(en.revertScopeWindowTooLarge);
		expect(requestsTo("/files")).toHaveLength(0);
	});

	test("known unsupported block scope does not authorize deletion despite no conflicts", async () => {
		action = "delete_tool_block";
		respond = () =>
			reply({
				action,
				plan: null,
				executable: false,
				unavailable: "execution_unavailable",
				historySummary: null,
			});
		await renderAction();
		assertUnavailable();
		expect(document.body.textContent).toContain(en.revertScopeExecutionUnavailable);
		expect(document.body.textContent).not.toContain(en.blockDeleteConfirmNoFiles);
		expect(requestsTo("/files")).toHaveLength(0);
	});

	test("a ready plan offers no reload; an unusable one does", async () => {
		respond = normalResponse;
		await renderAction();
		expect(button(en.rollbackConfirmWithRevert).disabled).toBe(false);
		expect(hasButton(en.revertPlanReload)).toBe(false);
		respond = () =>
			reply(preparedActionPreview({ expectedFileCount: FILE_CHANGE_LIMITS.revertFiles + 1 }));
		pending = { messageId: "message-2", blockIndex: 1, blockId: "block-2" };
		await renderAction();
		assertUnavailable();
		const replacement = deferredResponse();
		respond = () => replacement.promise;
		await click(button(en.revertPlanReload));
		assertUnavailable();
		pending = null;
		await renderAction();
		expect(requests.at(-1)?.signal?.aborted).toBe(true);
		replacement.resolve(reply(preparedActionPreview()));
	});

	test("preview opens over plain HTTP without crypto.randomUUID", async () => {
		const descriptor = Object.getOwnPropertyDescriptor(globalThis.crypto, "randomUUID");
		Object.defineProperty(globalThis.crypto, "randomUUID", {
			value: undefined,
			configurable: true,
		});
		try {
			respond = normalResponse;
			await renderAction();
			expect(button(en.rollbackConfirmWithRevert).disabled).toBe(false);
			expect(String(requests[0].body?.idempotencyKey).length).toBeGreaterThan(20);
		} finally {
			if (descriptor) Object.defineProperty(globalThis.crypto, "randomUUID", descriptor);
			else Reflect.deleteProperty(globalThis.crypto, "randomUUID");
		}
	});

	test("reopening the same target uses a new key and never exposes the old plan", async () => {
		const reopened = deferredResponse();
		respond = normalResponse;
		await renderAction();
		expect(button(en.rollbackConfirmWithRevert).disabled).toBe(false);
		const target = pending;
		pending = null;
		await renderAction();
		expect(requests[0].signal?.aborted).toBe(true);
		respond = (request) =>
			request.url.pathname.endsWith("/revert-action-preview")
				? reopened.promise
				: normalResponse(request);
		pending = target;
		await renderAction();
		assertUnavailable();
		const previews = requestsTo("/revert-action-preview");
		expect(previews).toHaveLength(2);
		expect(previews[0].body?.idempotencyKey).not.toBe(previews[1].body?.idempotencyKey);
		reopened.resolve(reply(preparedActionPreview({ id: "plan-2", planHash: "hash-plan-2" })));
		await flush();
		await click(button(en.rollbackConfirmWithRevert));
		expect(confirmations[0]?.revertPlan).toEqual({
			planId: "plan-2",
			planHash: "hash-plan-2",
			action,
		});
	});

	test("a late response for a different target is ignored and cancelled", async () => {
		const old = deferredResponse();
		respond = () => old.promise;
		await renderAction();
		const first = requests[0];
		pending = { messageId: "new-message", blockIndex: 7, blockId: "block-new" };
		respond = (request) =>
			request.url.pathname.endsWith("/revert-action-preview")
				? reply(preparedActionPreview({ id: "new-plan", planHash: "new-hash" }))
				: normalResponse(request);
		await renderAction();
		expect(first.signal?.aborted).toBe(true);
		old.resolve(reply(preparedActionPreview()));
		await flush();
		await click(button(en.rollbackConfirmWithRevert));
		expect(confirmations[0]?.revertPlan?.planId).toBe("new-plan");
		expect(
			requestsTo("/files").every((request) => request.url.pathname.includes("/new-plan/")),
		).toBe(true);
	});

	test("expiration revokes confirmation without re-planning; reload creates a new preview", async () => {
		respond = (request) =>
			request.url.pathname.endsWith("/revert-action-preview")
				? reply(preparedActionPreview({ expiresAt: new Date(Date.now() + 180).toISOString() }))
				: normalResponse(request);
		await renderAction();
		expect(button(en.rollbackConfirmWithRevert).disabled).toBe(false);
		await waitFor(() => document.body.textContent?.includes(en.revertPlanExpired) === true);
		assertUnavailable();
		expect(requestsTo("/revert-action-preview")).toHaveLength(1);
		respond = (request) =>
			request.url.pathname.endsWith("/revert-action-preview")
				? reply(preparedActionPreview({ id: "fresh-plan", planHash: "fresh-hash" }))
				: normalResponse(request);
		await click(button(en.revertPlanReload));
		expect(button(en.rollbackConfirmWithRevert).disabled).toBe(false);
		expect(requestsTo("/revert-action-preview")).toHaveLength(2);
	});

	test("expiration cancels an unfinished page and its late result cannot authorize rollback", async () => {
		const page = deferredResponse();
		respond = (request) =>
			request.url.pathname.endsWith("/files")
				? page.promise
				: reply(preparedActionPreview({ expiresAt: new Date(Date.now() + 120).toISOString() }));
		await renderAction();
		await waitFor(() => document.body.textContent?.includes(en.revertPlanExpired) === true);
		expect(requestsTo("/files")[0].signal?.aborted).toBe(true);
		page.resolve(filesReply([planFile(0), planFile(1)]));
		await flush();
		assertUnavailable();
	});
});

describe("fixed plan apply and history-only branches", () => {
	test("history-only unknown success payload is a failure, not a successful deletion", async () => {
		execute = true;
		respond = (request) =>
			request.url.pathname.endsWith("/blocks/rollback")
				? reply({ ok: false })
				: normalResponse(request);
		await renderAction();
		await click(button(props.messagesOnlyLabel));
		expect(applyErrors).toHaveLength(1);
		expect(requestsTo("/apply")).toHaveLength(0);
	});

	test("a lost apply response remains uncertain, without retry or legacy fallback", async () => {
		execute = true;
		respond = (request) => {
			if (request.url.pathname.endsWith("/apply")) throw new Error("fixture connection lost");
			return normalResponse(request);
		};
		await renderAction();
		await click(button(en.rollbackConfirmWithRevert));
		await flush();
		expect(applyErrors).toHaveLength(1);
		expect(requestsTo("/apply")).toHaveLength(1);
		expect(requestsTo("/revert-action-preview")).toHaveLength(1);
		expect(notificationsStore.getState().notifications.at(-1)?.message).toContain(
			en.revertPlanApplyFailed,
		);
		expect(
			requests.filter(
				(request) =>
					request.method === "DELETE" || request.url.pathname.endsWith("/blocks/rollback"),
			),
		).toHaveLength(0);
		assertUnavailable();
	});

	test("committed apply displays a returned warning without another history request", async () => {
		execute = true;
		respond = (request) =>
			request.url.pathname.endsWith("/apply")
				? reply({
						planId: "plan-1",
						status: "committed",
						journalStatus: "committed",
						historyCommitted: true,
						historyStatus: "complete",
						files: [],
						settling: false,
						reason: "fixture advisory",
					})
				: normalResponse(request);
		await renderAction();
		await click(button(en.rollbackConfirmWithRevert));
		expect(applyErrors).toHaveLength(0);
		expect(notificationsStore.getState().notifications.at(-1)?.message).toBe("fixture advisory");
		expect(requests).toHaveLength(3);
	});

	for (const selectedAction of ["rollback_to_block", "delete_tool_block"] as const) {
		test(`${selectedAction} sends the reviewed plan once and does not delete history again`, async () => {
			action = selectedAction;
			execute = true;
			const apply = deferredResponse();
			respond = (request) =>
				request.url.pathname.endsWith("/apply") ? apply.promise : normalResponse(request);
			const resources = ["messages", "file-tree-status", "tool-calls"];
			for (const resource of resources)
				queryClient.setQueryData(["narrators", "narrator-test", resource], {});
			await renderAction();
			await click(button(en.rollbackConfirmWithRevert));
			expect(requestsTo("/apply")).toHaveLength(1);
			expect(requestsTo("/apply")[0].url.pathname).toBe(
				"/api/narrators/narrator-test/revert-plans/plan-1/apply",
			);
			expect(requestsTo("/apply")[0].body).toEqual({ planHash: "hash-plan-1", action });
			// While the request runs the dialog shows progress, not a revoked review.
			expect(document.body.textContent).toContain(en.revertApplying);
			expect(document.body.textContent).not.toContain(en.revertPlanReloadRequired);
			expect(document.body.querySelector(".mantine-Alert-root")).toBeNull();
			expect(hasButton(props.messagesOnlyLabel)).toBe(false);
			expect(hasButton(en.revertPlanReload)).toBe(false);
			expect(button(en.cancel).disabled).toBe(true);
			apply.resolve(normalResponse(requestsTo("/apply")[0]));
			await flush();
			expect(applyErrors).toEqual([]);
			expect(
				requests.filter(
					(request) =>
						request.method === "DELETE" || request.url.pathname.endsWith("/blocks/rollback"),
				),
			).toHaveLength(0);
			for (const resource of resources) {
				expect(
					queryClient.getQueryState(["narrators", "narrator-test", resource])?.isInvalidated,
				).toBe(true);
			}
			assertUnavailable();
		});

		for (const previewState of [
			"ready",
			"preview_failed",
			"files_failed",
			"preview_loading",
			"files_loading",
			"pagination_loading",
			"incomplete",
		] as const) {
			test(`${selectedAction} keep-files sends only the history operation (${previewState})`, async () => {
				action = selectedAction;
				execute = true;
				const deferred = deferredResponse();
				respond = (request) => {
					if (request.url.pathname.endsWith("/revert-action-preview")) {
						if (previewState === "preview_failed")
							return reply({ error: "fixture preview failed" }, 503);
						if (previewState === "preview_loading") return deferred.promise;
					}
					if (request.url.pathname.endsWith("/files")) {
						if (previewState === "files_failed")
							return reply({ error: "fixture files failed" }, 503);
						if (previewState === "files_loading") return deferred.promise;
						if (previewState === "pagination_loading")
							return request.url.searchParams.has("cursor")
								? deferred.promise
								: filesReply([planFile(0)], true);
						if (previewState === "incomplete") return filesReply([planFile(0)]);
					}
					return normalResponse(request);
				};
				await renderAction();
				if (previewState === "pagination_loading")
					await waitFor(() => requestsTo("/files").length === 2);
				if (previewState !== "ready") assertUnavailable();
				if (previewState === "preview_failed" || previewState === "files_failed")
					expect(document.body.textContent).toContain(en.revertPlanPreviewFailed);
				if (previewState === "incomplete")
					expect(document.body.textContent).toContain(en.revertScopePreviewTruncated);
				const previewRequests = [...requests];
				await click(button(props.messagesOnlyLabel));
				expect(confirmations).toEqual([{ skipRevert: true }]);
				expect(applyErrors).toEqual([]);
				expect(requestsTo("/apply")).toHaveLength(0);
				// Clicking history-only adds exactly one independent history request:
				// no plan apply, preview reload or file-page refetch is permitted.
				expect(requests).toHaveLength(previewRequests.length + 1);
				expect(requests.slice(0, -1)).toEqual(previewRequests);
				const history = requests.at(-1);
				if (action === "rollback_to_block") {
					expect(history?.method).toBe("POST");
					expect(history?.url.pathname).toBe("/api/narrators/narrator-test/blocks/rollback");
				} else {
					expect(history?.method).toBe("DELETE");
					expect(history?.url.pathname).toBe("/api/narrators/narrator-test/blocks");
				}
				expect(history?.body).toEqual({ blockIds: ["block-1"], skipRevert: true });
				deferred.resolve(reply({ error: "fixture late preview failure" }, 503));
				await flush();
				expect(requests).toHaveLength(previewRequests.length + 1);
				expect(applyErrors).toEqual([]);
			});
		}
	}

	for (const [status, explanation] of [
		["partial", en.revertPlanPartial],
		["cancelled", en.revertPlanCancelled],
		["settling", en.revertPlanSettling],
		["runtime_reload_required", en.revertScopeRuntimeReloadRequired],
	]) {
		test(`${status} is not reported as successful and never retries apply or preview`, async () => {
			execute = true;
			for (const resource of ["messages", "file-tree-status", "tool-calls"])
				queryClient.setQueryData(["narrators", "narrator-test", resource], {});
			respond = (request) =>
				request.url.pathname.endsWith("/apply")
					? reply(
							{
								planId: "plan-1",
								status: status === "settling" ? "executing" : status,
								journalStatus: status === "settling" ? "applying" : status,
								settling: status === "settling",
								historyCommitted: false,
								historyStatus: "complete",
								files: [
									{ deviceId: "local", filePath: "done.txt", status: "applied" },
									{
										deviceId: "local",
										filePath: "pending.txt",
										status: status === "settling" ? "unknown" : "not_attempted",
									},
								],
								reason: "fixture journal reason",
								code:
									status === "runtime_reload_required"
										? "REVERT_RUNTIME_RELOAD_REQUIRED"
										: "REVERT_APPLY_NOT_COMMITTED",
							},
							409,
						)
					: normalResponse(request);
			await renderAction();
			await click(button(en.rollbackConfirmWithRevert));
			await flush();
			expect(applyErrors).toHaveLength(1);
			expect(requestsTo("/apply")).toHaveLength(1);
			expect(requestsTo("/revert-action-preview")).toHaveLength(1);
			expect(notificationsStore.getState().notifications.at(-1)?.message).toContain(explanation);
			if (status !== "runtime_reload_required") {
				expect(notificationsStore.getState().notifications.at(-1)?.message).toContain(
					"1 file(s): Restored",
				);
				expect(notificationsStore.getState().notifications.at(-1)?.message).toContain(
					"pending.txt",
				);
			}
			for (const resource of ["messages", "file-tree-status", "tool-calls"])
				expect(
					queryClient.getQueryState(["narrators", "narrator-test", resource])?.isInvalidated,
				).toBe(true);
			expect(notificationsStore.getState().notifications.at(-1)?.message).toContain(
				"fixture journal reason",
			);
			assertUnavailable();
		});
	}

	for (const files of [
		[{ deviceId: "local", filePath: "done.txt", status: "applied" }],
		[{ deviceId: "local", filePath: "done.txt", status: "failed", reason: "EACCES" }],
	]) {
		const allRestored = files.every((file) => file.status === "applied");
		test(`a partial-coverage plan that ${allRestored ? "restored every file reports success" : "failed a file still reports failure"}`, async () => {
			execute = true;
			respond = (request) =>
				request.url.pathname.endsWith("/apply")
					? reply(
							{
								planId: "plan-1",
								status: "partial",
								journalStatus: "partial",
								settling: false,
								historyCommitted: false,
								historyStatus: "complete",
								files,
								reason: "SELECTED_HISTORY_UNAVAILABLE",
								code: "REVERT_APPLY_NOT_COMMITTED",
								error: "SELECTED_HISTORY_UNAVAILABLE",
							},
							409,
						)
					: request.url.pathname.endsWith("/revert-action-preview")
						? reply(preparedActionPreview({ coverageComplete: false }))
						: normalResponse(request);
			await renderAction();
			await click(button(en.revertPartialConfirm));
			await flush();
			const last = notificationsStore.getState().notifications.at(-1);
			if (allRestored) {
				expect(applyErrors).toEqual([]);
				expect(last?.title).toBe(en.revertAvailableFilesRestoredTitle);
				expect(last?.color).toBe("blue");
			} else {
				expect(applyErrors).toHaveLength(1);
				expect(last?.title).toBe(en.rollbackFailed);
			}
			expect(requestsTo("/apply")).toHaveLength(1);
		});
	}
});

function conflictActionPreview(reason = "file_conflict", diagnosticReason = "merge_conflict") {
	return {
		action,
		executable: false,
		plan: null,
		historySummary: null,
		unavailable: reason,
		blockers: [],
		diagnostics: [
			{
				code: "REVERSAL_REFUSED",
				reason: diagnosticReason,
				filePath: "/workspace/conflicted.ts",
				toolCallId: "tool-conflict-123",
				operationId: "operation-conflict-456",
			},
		],
	};
}

function snapshotResponse(request: CapturedRequest): Response {
	if (request.url.pathname.endsWith("/revert-action-preview")) {
		const id = `snapshot-${requestsTo("/revert-action-preview").length}`;
		return request.body?.recoveryMode === "snapshot"
			? reply({
					...preparedActionPreview({ id, planHash: `hash-${id}` }),
					recoveryMode: "snapshot",
				})
			: reply(conflictActionPreview());
	}
	if (request.url.pathname.endsWith("/apply")) {
		return reply({
			planId: request.url.pathname.split("/").at(-2),
			status: "committed",
			journalStatus: "committed",
			historyCommitted: true,
			historyStatus: "complete",
			files: [],
			settling: false,
			reason: null,
		});
	}
	return normalResponse(request);
}

async function acceptSnapshot(accepted = true) {
	const checkbox = document.body.querySelector('input[type="checkbox"]');
	if (!(checkbox instanceof HTMLInputElement)) throw new Error("Missing snapshot consent");
	expect(checkbox.disabled).toBe(false);
	checkbox.checked = accepted;
	await click(checkbox);
}

describe("explicit historical snapshot recovery", () => {
	for (const [language, locale] of Object.entries({ en, "zh-CN": zh })) {
		for (const diagnosticReason of ["merge_conflict", "state_conflict"] as const) {
			test(`${language}: ${diagnosticReason} shows the actual file and conflict, not incomplete evidence`, async () => {
				await i18n.changeLanguage(language);
				respond = () => reply(conflictActionPreview("incomplete_coverage", diagnosticReason));
				await renderAction();
				props.messagesOnlyLabel = locale.rollbackConfirmMessagesOnly;
				assertUnavailable(locale);
				expect(document.body.textContent).toContain(locale.revertScopeFileConflict);
				expect(document.body.textContent).not.toContain(locale.revertScopeIncompleteCoverage);
				expect(document.body.textContent).toContain(
					locale.revertDiagnosticReason[diagnosticReason],
				);
				expect(document.body.textContent).toContain("incomplete_coverage");
				expect(document.body.textContent).toContain("REVERSAL_REFUSED");
				expect(document.body.textContent).toContain("/workspace/conflicted.ts");
				expect(document.body.textContent).toContain("tool-conflict-123");
				expect(document.body.textContent).toContain("operation-conflict-456");
				expect(button(locale.revertSnapshotRequest).disabled).toBe(false);
				expect(requestsTo("/revert-action-preview")).toHaveLength(1);
			});
		}
	}

	test("an existing partial conflict plan can request a separately confirmed snapshot", async () => {
		respond = (request) => {
			if (
				request.url.pathname.endsWith("/revert-action-preview") &&
				request.body?.recoveryMode !== "snapshot"
			)
				return reply({
					...preparedActionPreview({ coverageComplete: false }),
					diagnostics: [
						{
							code: "FILE_UNAVAILABLE",
							reason: "content_changed",
							filePath: "/workspace/file-0.ts",
						},
					],
				});
			return snapshotResponse(request);
		};
		execute = true;
		await renderAction();
		expect(document.body.textContent).toContain(en.revertPlanIncompleteWarning);
		expect(button(en.revertSnapshotRequest).disabled).toBe(false);
		await click(button(en.revertSnapshotRequest));
		expect(requestsTo("/revert-action-preview")[1]?.body?.recoveryMode).toBe("snapshot");
		expect(button(en.revertSnapshotConfirm).disabled).toBe(true);
		await acceptSnapshot();
		await click(button(en.revertSnapshotConfirm));
		expect(requestsTo("/apply")[0]?.body?.acceptSnapshotRestore).toBe(true);
	});

	test("snapshot request has a separate key; consent gates apply and forwards only true", async () => {
		respond = snapshotResponse;
		execute = true;
		await renderAction();
		const initial = requestsTo("/revert-action-preview")[0];
		expect(initial?.body?.recoveryMode).toBeUndefined();
		await click(button(en.revertSnapshotRequest));
		const recovery = requestsTo("/revert-action-preview")[1];
		expect(recovery?.body?.recoveryMode).toBe("snapshot");
		expect(recovery?.body?.idempotencyKey).not.toBe(initial?.body?.idempotencyKey);
		expect(document.body.textContent).toContain(en.revertSnapshotWarning);
		expect(button(en.revertSnapshotConfirm).disabled).toBe(true);
		expect(button(en.rollbackConfirmMessagesOnly).disabled).toBe(false);
		await click(button(en.revertSnapshotConfirm));
		expect(confirmations).toEqual([]);
		expect(requestsTo("/apply")).toHaveLength(0);
		await acceptSnapshot();
		expect(button(en.revertSnapshotConfirm).disabled).toBe(false);
		await click(button(en.revertSnapshotConfirm));
		await waitFor(() => requestsTo("/apply").length === 1);
		expect(requestsTo("/apply")[0]?.body).toEqual({
			planHash: "hash-snapshot-2",
			action,
			acceptSnapshotRestore: true,
		});
		expect(confirmations[0]?.revertPlan?.acceptSnapshotRestore).toBe(true);
	});

	test("unchecking consent only gates confirmation and does not retire a valid snapshot plan", async () => {
		respond = snapshotResponse;
		execute = true;
		await renderAction();
		await click(button(en.revertSnapshotRequest));
		await acceptSnapshot();
		expect(button(en.revertSnapshotConfirm).disabled).toBe(false);
		await acceptSnapshot(false);
		expect(button(en.revertSnapshotConfirm).disabled).toBe(true);
		expect(document.body.textContent).not.toContain(en.revertPlanReloadRequired);
		await click(button(en.revertSnapshotConfirm));
		expect(confirmations).toEqual([]);
		expect(requestsTo("/apply")).toHaveLength(0);
		await acceptSnapshot();
		expect(button(en.revertSnapshotConfirm).disabled).toBe(false);
		expect(requestsTo("/revert-action-preview")).toHaveLength(2);
		await click(button(en.revertSnapshotConfirm));
		await waitFor(() => requestsTo("/apply").length === 1);
		expect(requestsTo("/apply")[0]?.body?.acceptSnapshotRestore).toBe(true);
	});

	for (const change of ["target", "reopen"] as const) {
		test(`${change} resets snapshot mode and consent`, async () => {
			respond = snapshotResponse;
			await renderAction();
			await click(button(en.revertSnapshotRequest));
			await acceptSnapshot();
			if (change === "reopen") {
				const original = pending;
				pending = null;
				await renderAction();
				pending = original;
				await renderAction();
			} else {
				pending = { messageId: "message-new", blockIndex: 1, blockId: "block-new" };
				await renderAction();
			}
			expect(requestsTo("/revert-action-preview").at(-1)?.body?.recoveryMode).toBeUndefined();
			assertUnavailable();
			await click(button(en.revertSnapshotRequest));
			expect(button(en.revertSnapshotConfirm).disabled).toBe(true);
			expect(confirmations).toEqual([]);
		});
	}

	test("snapshot paging cannot be acknowledged before the complete file list arrives", async () => {
		const page = deferredResponse();
		respond = (request) =>
			request.url.pathname.endsWith("/files") ? page.promise : snapshotResponse(request);
		await renderAction();
		await click(button(en.revertSnapshotRequest));
		assertUnavailable();
		expect(document.body.querySelector('input[type="checkbox"]')).toBeNull();
		await click(button(en.rollbackConfirmMessagesOnly));
		expect(confirmations).toEqual([{ skipRevert: true }]);
		page.resolve(filesReply([planFile(0), planFile(1)]));
		await flush();
		assertUnavailable();
	});

	test("a consented snapshot plan expires without applying or re-planning", async () => {
		respond = (request) => {
			if (request.body?.recoveryMode === "snapshot") {
				return reply({
					...preparedActionPreview({ expiresAt: new Date(Date.now() + 180).toISOString() }),
					recoveryMode: "snapshot",
				});
			}
			return snapshotResponse(request);
		};
		await renderAction();
		await click(button(en.revertSnapshotRequest));
		await acceptSnapshot();
		expect(button(en.revertSnapshotConfirm).disabled).toBe(false);
		await waitFor(() => document.body.textContent?.includes(en.revertPlanExpired) === true);
		assertUnavailable();
		await click(button(en.revertScopeUnavailableTitle));
		expect(confirmations).toEqual([]);
		expect(requestsTo("/apply")).toHaveLength(0);
		expect(requestsTo("/revert-action-preview")).toHaveLength(2);
	});

	test("a snapshot preview timeout cancels its request and ignores a late plan", async () => {
		const late = deferredResponse();
		respond = (request) =>
			request.body?.recoveryMode === "snapshot" ? late.promise : snapshotResponse(request);
		await renderAction();
		const originalSetTimeout = globalThis.setTimeout;
		overrideGlobal("setTimeout", (...args: Parameters<typeof setTimeout>) => {
			if (args[1] === 60_000) args[1] = 80;
			return originalSetTimeout(...args);
		});
		await click(button(en.revertSnapshotRequest));
		await waitFor(() => document.body.textContent?.includes(en.revertPlanPreviewFailed) === true);
		expect(requestsTo("/revert-action-preview")[1]?.signal?.aborted).toBe(true);
		late.resolve(reply({ ...preparedActionPreview(), recoveryMode: "snapshot" }));
		await flush();
		assertUnavailable();
		expect(requestsTo("/files")).toHaveLength(0);
		expect(requestsTo("/apply")).toHaveLength(0);
	});

	test("a late snapshot response cannot leak its mode into a changed target", async () => {
		const late = deferredResponse();
		respond = (request) =>
			request.body?.recoveryMode === "snapshot" ? late.promise : snapshotResponse(request);
		await renderAction();
		await click(button(en.revertSnapshotRequest));
		const snapshotRequest = requestsTo("/revert-action-preview")[1];
		pending = { messageId: "different-message", blockIndex: 9, blockId: "block-different" };
		await renderAction();
		expect(snapshotRequest?.signal?.aborted).toBe(true);
		late.resolve(reply({ ...preparedActionPreview(), recoveryMode: "snapshot" }));
		await flush();
		assertUnavailable();
		expect(document.body.textContent).not.toContain(en.revertSnapshotWarning);
		expect(requestsTo("/revert-action-preview").at(-1)?.body?.recoveryMode).toBeUndefined();
		expect(requestsTo("/files")).toHaveLength(0);
	});

	test("changing the active preview key revokes consent even with reused data", async () => {
		const data = fixedPreview();
		if (data.revertPlan) data.revertPlan.recoveryMode = "snapshot";
		await render({ data, previewKey: "opening-1" });
		await acceptSnapshot();
		expect(button(en.revertSnapshotConfirm).disabled).toBe(false);
		await render({ previewKey: "opening-new" });
		assertUnavailable();
		expect(document.body.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(
			false,
		);
	});

	test("an unrequested snapshot response cannot authorize a default selective rollback", async () => {
		respond = (request) =>
			request.url.pathname.endsWith("/revert-action-preview")
				? reply({ ...preparedActionPreview(), recoveryMode: "snapshot" })
				: normalResponse(request);
		await renderAction();
		assertUnavailable();
		expect(requestsTo("/files")).toHaveLength(0);
		expect(document.body.textContent).toContain(en.revertPlanPreviewFailed);
	});

	test("a default selective apply retains its unchanged payload without snapshot acknowledgement", async () => {
		respond = normalResponse;
		execute = true;
		await renderAction();
		expect(document.body.textContent).not.toContain(en.revertSnapshotWarning);
		await click(button(en.rollbackConfirmWithRevert));
		await waitFor(() => requestsTo("/apply").length === 1);
		expect(requestsTo("/apply")[0]?.body).toEqual({ planHash: "hash-plan-1", action });
	});

	for (const [language, locale] of Object.entries({ en, "zh-CN": zh })) {
		for (const reason of ["current_file_changed", "target_changed", "history_changed"] as const) {
			test(`${language}: ${reason} explains the actual changed subject rather than relying on its code`, async () => {
				await i18n.changeLanguage(language);
				respond = () => reply(conflictActionPreview("history_changed", reason));
				await renderAction();
				props.messagesOnlyLabel = locale.rollbackConfirmMessagesOnly;
				assertUnavailable(locale);
				expect(document.body.textContent).toContain(locale.revertDiagnosticReason[reason]);
				expect(document.body.textContent).toContain("/workspace/conflicted.ts");
				expect(document.body.textContent).toContain("REVERSAL_REFUSED");
				if (reason !== "history_changed") {
					expect(document.body.textContent).not.toContain(locale.revertScopeHistoryChanged);
					expect(document.body.textContent).not.toContain(
						locale.revertDiagnosticReason.history_changed,
					);
				}
				expect(document.body.textContent).not.toContain(locale.revertSnapshotRequest);
			});
		}
	}

	test("unknown safe diagnostic reasons remain visible even without blockers", async () => {
		respond = () => reply(conflictActionPreview("history_changed", "future_safe_reason"));
		await renderAction();
		assertUnavailable();
		expect(document.body.textContent).toContain(en.revertScopeHistoryChanged);
		expect(document.body.textContent).toContain("history_changed");
		expect(document.body.textContent).toContain("future_safe_reason");
	});
});

describe("action preview failures retain visible diagnostics through the actual host", () => {
	for (const [language, locale] of Object.entries({ en, "zh-CN": zh })) {
		for (const status of [400, 409, 500]) {
			test(`${language}: HTTP ${status} renders the exact safe error code and message without a plan`, async () => {
				await i18n.changeLanguage(language);
				respond = () =>
					reply({ code: "REVERT_PREVIEW_REFUSED", error: `fixture ${status} message` }, status);
				await renderAction();
				props.messagesOnlyLabel = locale.rollbackConfirmMessagesOnly;
				assertUnavailable(locale);
				expect(document.body.textContent).toContain(locale.revertPlanPreviewFailed);
				expect(document.body.textContent).toContain("REVERT_PREVIEW_REFUSED");
				expect(document.body.textContent).toContain(`fixture ${status} message`);
				expect(requestsTo("/files")).toHaveLength(0);
				expect(requestsTo("/apply")).toHaveLength(0);
			});
		}

		test(`${language}: preview timeout leaves a visible reason without a plan`, async () => {
			await i18n.changeLanguage(language);
			const late = deferredResponse();
			respond = () => late.promise;
			const originalSetTimeout = globalThis.setTimeout;
			overrideGlobal("setTimeout", (...args: Parameters<typeof setTimeout>) => {
				if (args[1] === 60_000) args[1] = 80;
				return originalSetTimeout(...args);
			});
			await renderAction();
			await waitFor(
				() => document.body.textContent?.includes(locale.revertPlanPreviewTimeout) === true,
			);
			props.messagesOnlyLabel = locale.rollbackConfirmMessagesOnly;
			assertUnavailable(locale);
			expect(document.body.textContent).toContain("REVERT_PREVIEW_TIMEOUT");
			expect(requestsTo("/revert-action-preview")[0]?.signal?.aborted).toBe(true);
			late.resolve(reply(preparedActionPreview()));
			await flush();
			expect(document.body.textContent).toContain(locale.revertPlanPreviewTimeout);
			expect(requestsTo("/files")).toHaveLength(0);
		});
	}

	test("API failures while loading files retain their code and cannot authorize the partial plan", async () => {
		respond = (request) =>
			request.url.pathname.endsWith("/files")
				? reply({ code: "REVERT_PLAN_FILES_UNAVAILABLE", error: "File page failed" }, 409)
				: normalResponse(request);
		await renderAction();
		assertUnavailable();
		expect(document.body.textContent).toContain("REVERT_PLAN_FILES_UNAVAILABLE");
		expect(document.body.textContent).toContain("File page failed");
		expect(requestsTo("/apply")).toHaveLength(0);
	});

	test("an ApiError direct code is retained when present", async () => {
		respond = () => {
			throw Object.assign(new ApiError("Direct failure", 409), { code: "DIRECT_REFUSAL" });
		};
		await renderAction();
		assertUnavailable();
		expect(document.body.textContent).toContain("DIRECT_REFUSAL");
		expect(document.body.textContent).toContain("Direct failure");
	});

	test("an HTTP failure without a code still renders the HTTP status diagnostic", async () => {
		respond = () => reply({ error: "Failure without code" }, 500);
		await renderAction();
		assertUnavailable();
		expect(document.body.textContent).toContain("HTTP_500");
		expect(document.body.textContent).toContain("Failure without code");
	});
});

const reasonKeys = {
	no_boundaries: "revertScopeLegacyUnverified",
	snapshot_missing: "revertScopeSnapshotMissing",
	no_workspace: "revertScopeUnsupportedTarget",
	git_unsupported: "revertScopeUnsupportedTarget",
	window_too_large: "revertScopeWindowTooLarge",
	legacy_unverified: "revertScopeLegacyUnverified",
	execution_unavailable: "revertScopeExecutionUnavailable",
	runtime_reload_required: "revertScopeRuntimeReloadRequired",
	incomplete_coverage: "revertScopeIncompleteCoverage",
	file_conflict: "revertScopeFileConflict",
	history_changed: "revertScopeHistoryChanged",
	unsupported_target: "revertScopeUnsupportedTarget",
	platform_unsupported: "revertScopePlatformUnsupported",
	pending_operations: "revertScopePendingOperations",
	future_unknown_reason: "revertScopeUnavailable",
} as const;

for (const [language, locale] of Object.entries({ en, "zh-CN": zh })) {
	describe(`RevertScopeConfirmModal unavailable reasons (${language})`, () => {
		for (const [reason, key] of Object.entries(reasonKeys)) {
			test(`${reason} blocks rollback and explains the reason`, async () => {
				await i18n.changeLanguage(language);
				await render({
					data: completePreview({
						narratorScope: {
							// Even a contradictory available flag must not override a known
							// blocker or a reason from an unsupported future contract.
							available: true,
							reason: reason as ScopedRevertUnavailableReason,
							files: [],
							conflicts: [],
						},
					}),
				});
				assertUnavailable(locale);
				expect(document.body.textContent).toContain(locale[key]);
				expect(document.body.textContent).toContain(locale.revertScopeKeepFiles);
				await click(button(locale.revertScopeUnavailableTitle));
				expect(confirmations).toEqual([]);
				await click(button(props.messagesOnlyLabel));
				expect(confirmations).toEqual([{ skipRevert: true }]);
			});
		}

		test("pending_operations names the blocking tool call and keeps file revert disabled", async () => {
			await i18n.changeLanguage(language);
			await render({
				data: completePreview({
					narratorScope: {
						available: false,
						reason: "pending_operations",
						files: [],
						conflicts: [],
					},
					blockers: [
						{
							kind: "running_tool",
							toolCallId: "tool-call-abcdef12",
							toolName: "Bash",
							detail: "bun test --isolate",
						},
					],
				}),
			});
			assertUnavailable(locale);
			expect(document.body.textContent).toContain(locale.revertScopePendingOperations);
			expect(document.body.textContent).toContain(locale.revertBlockersTitle);
			expect(document.body.textContent).toContain(locale.revertBlockerKind.running_tool);
			expect(document.body.textContent).toContain("Bash (tool-cal");
			expect(document.body.textContent).toContain("bun test --isolate");
			expect(document.body.textContent).toContain(locale.revertBlockersStopRunning);
			await click(button(locale.revertScopeUnavailableTitle));
			expect(confirmations).toEqual([]);
		});
	});
}
