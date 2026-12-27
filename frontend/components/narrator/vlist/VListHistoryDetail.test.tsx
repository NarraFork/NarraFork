import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { TreeMessage } from "@frontend/lib/api/types";
import { decodeBlockPage } from "@frontend/lib/block-protocol";
import common from "@frontend/locales/en/common.json";
import en from "@frontend/locales/en/narrator.json";
import zh from "@frontend/locales/zh-CN/narrator.json";
import { MantineProvider } from "@mantine/core";
import { HISTORY_DETAIL_MAX_BYTES, type HistoryDetailPage } from "@shared/history-display";
import { rowWithElements } from "@shared/narrator-blocks/message-blocks";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18next from "i18next";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { buildSelectionCopyText } from "../content/selection-copy-text";
import { installCanvasStub } from "./measure/test-canvas-stub";
import type { RenderLod } from "./prepared-block";
import { buildPretextDocumentLayout } from "./pretext-document-layout";
import { renderElement } from "./render-registry";
import { resolveVListBlockTarget } from "./vlist-block-target";
import { resolveVListEditTarget } from "./vlist-edit-target";
import { jumpTargetItemIndex } from "./vlist-jump-target";
import { buildSelectionIndex } from "./vlist-selection";
import { HistoryDetailContext, useVListHistoryDetail } from "./VListHistoryDetail";

const message: TreeMessage = (
	decodeBlockPage({
		protocol: 2,
		blocks: [],
		messages: [
			{
				id: "message:10-b3",
				narratorId: "original",
				parentMessageId: null,
				parentToolUseId: null,
				seq: 10,
				role: "assistant",
				createdAt: "2026-06-01T01:02:03Z",
				blockIds: [],
				contentText: null,
				toolCalls: [],
				historyFallback: { reason: "budget", bodyRevision: 3, stateRevision: 7 },
			},
		],
	}) as unknown as { messages: TreeMessage[] }
).messages[0];
function layout(messages: TreeMessage[], lod: RenderLod = 1, contentWidth = 320) {
	return buildPretextDocumentLayout(messages, {
		layoutRevision: "history-detail",
		documentRevision: 1,
		lod,
		contentWidth,
		widthBucket: contentWidth,
		compactAuxiliaryContent: true,
	});
}

test("fallback envelopes remain addressable outside finished-round folds and are never editable or selectable", () => {
	const restore = installCanvasStub();
	try {
		const boundary = (id: string, seq: number) =>
			rowWithElements(
				{
					...message,
					id,
					seq,
					role: "user",
					historyFallback: undefined,
				},
				[{ type: "text", text: id }],
			) as TreeMessage;
		const messages = [
			boundary("before", 9),
			message,
			{ ...message, id: "system", role: "system", seq: 11 },
			{ ...message, id: "user", role: "user", seq: 12 },
			boundary("after", 13),
		];
		const heights = new Set<number>();
		for (const lod of [1, 2, 3, 4, 5] as const) {
			for (const width of [132, 880]) {
				const { items, index, manifest } = layout(messages, lod, width);
				expect(items).toHaveLength(5);
				for (const pos of [1, 2, 3]) {
					const src = messages[pos];
					const { spec, measured } = items[pos];
					expect(spec.data).toEqual({
						kind: "history_fallback",
						messageId: src.id,
						role: src.role,
						...src.historyFallback,
					});
					expect(manifest.items[pos]).toMatchObject({
						firstSeq: src.seq,
						lastSeq: src.seq,
						sourceMessageIds: [src.id],
						height: measured.height,
					});
					expect(jumpTargetItemIndex(index, `msg-${src.id}`)).toBe(pos);
					expect(resolveVListBlockTarget(spec.kind, spec.key, [src.id], () => src)).toBeNull();
					expect(
						resolveVListEditTarget(spec.kind, src.role, src.id, {
							canEditAssistant: true,
							canEditUser: true,
							hasEditableText: true,
						}),
					).toBeNull();
					heights.add(measured.height);
				}
			}
		}
		expect([...heights]).toEqual([40]);
		expect(buildSelectionIndex(messages).entries.map((entry) => entry.messageId)).toEqual([
			"before",
			"after",
		]);
		expect(message.blocks).toEqual([]);
	} finally {
		restore();
	}
});

test("a same-id revision replaces the cached detail address but keeps the original key and height", () => {
	const before = layout([message]).items[0];
	const revised = {
		...message,
		historyFallback: { reason: "invalid" as const, bodyRevision: 4, stateRevision: 8 },
	};
	const after = layout([revised]).items[0];
	expect(after.spec.key).toBe(before.spec.key);
	expect(after.measured.height).toBe(before.measured.height);
	expect(after.measured.blocks[0]).toMatchObject({
		kind: "fixed",
		tag: "history_fallback",
		data: revised.historyFallback,
	});
});

const i18n = i18next.createInstance();
await i18n.init({
	lng: "en",
	fallbackLng: "en",
	resources: { en: { narrator: en, common }, "zh-CN": { narrator: zh } },
	react: { useSuspense: false },
});

function Host({ shared = false, visible = true, owner = "fork:2" }) {
	const detail = useVListHistoryDetail(owner, shared ? { viewerId: null } : undefined);
	const { spec, measured } = layout([message]).items[0];
	return (
		<>
			<HistoryDetailContext.Provider value={detail.open}>
				<main>
					<div data-nf-row-key="a">first</div>
					{visible && <div data-nf-row-key={spec.key}>{renderElement(spec.kind, measured)}</div>}
					<div data-nf-row-key="b">last</div>
				</main>
			</HistoryDetailContext.Provider>
			{detail.modal}
		</>
	);
}

const emptyPage: HistoryDetailPage = { text: null, tools: [], nextOffset: null, nextToolId: null };
const original = new Map<string, PropertyDescriptor | undefined>();
const calls: URL[] = [];
let reply: (url: URL, signal?: AbortSignal | null) => Response | Promise<Response>;
let client: QueryClient;
let root: Root;
const flush = async () => {
	// React Query schedules the view notification and GC on separate ticks.
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
};
async function render(props: Parameters<typeof Host>[0] = {}) {
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<I18nextProvider i18n={i18n}>
					<MantineProvider env="test">
						<Host {...props} />
					</MantineProvider>
				</I18nextProvider>
			</QueryClientProvider>,
		),
	);
	await flush();
}
async function click(selector: string, label?: string) {
	const button = [...document.querySelectorAll<HTMLElement>(selector)].find(
		(node) => !label || node.textContent?.includes(label),
	);
	if (!button) throw new Error(`Missing control ${selector}: ${label}`);
	await act(async () => button.click());
	await flush();
}

describe("read-only history detail with real API, renderer and query lifecycle", () => {
	beforeAll(() => {
		const { window } = parseHTML("<!doctype html><html><head></head><body></body></html>");
		const noop = () => {};
		const values = {
			window,
			document: window.document,
			navigator: window.navigator,
			Document: window.Document,
			ShadowRoot: window.ShadowRoot,
			HTMLElement: window.HTMLElement,
			Element: window.Element,
			Node: window.Node,
			Text: window.Text,
			Event: window.Event,
			innerWidth: 1000,
			innerHeight: 800,
			getSelection: () => null,
			localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
			matchMedia: (media: string) => ({
				media,
				matches: false,
				addEventListener: noop,
				removeEventListener: noop,
				addListener: noop,
				removeListener: noop,
			}),
			getComputedStyle: () => ({ getPropertyValue: () => "", direction: "ltr" }),
			requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(callback, 0),
			cancelAnimationFrame: (id: number) => clearTimeout(id),
			ResizeObserver: class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
			IS_REACT_ACT_ENVIRONMENT: true,
			fetch: (input: string, init: RequestInit) => {
				const url = new URL(input, "https://test.invalid");
				calls.push(url);
				return Promise.resolve(reply(url, init.signal));
			},
		};
		for (const [key, value] of Object.entries(values)) {
			original.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
			Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
		}
	});
	afterAll(() => {
		for (const [key, desc] of original) {
			if (desc) Object.defineProperty(globalThis, key, desc);
			else Reflect.deleteProperty(globalThis, key);
		}
	});
	beforeEach(async () => {
		calls.length = 0;
		reply = () => Response.json(emptyPage);
		await i18n.changeLanguage("en");
		client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		client.setQueryData(["health"], { platform: "linux" });
		const container = document.createElement("div");
		document.body.replaceChildren(container);
		root = createRoot(container);
	});
	afterEach(async () => {
		await act(async () => root.unmount());
		client.clear();
		await flush();
	});

	test("an external host has inert localized chrome, no private reads, and no placeholder text in a cross-row copy", async () => {
		await i18n.changeLanguage("zh-CN");
		await render({ shared: true });
		const main = document.querySelector("main");
		if (!main) throw new Error("Missing list");
		expect(main.textContent).toContain(zh.historyDetail.shared);
		expect(main.querySelector("button")).toBeNull();
		const range = document.createRange();
		range.selectNodeContents(main);
		expect(buildSelectionCopyText(range, main)).toBe("first\nlast");
		expect(calls).toHaveLength(0);
	});

	test("private click fetches only the current pages, survives row eviction and opens the precise tool on demand", async () => {
		const source = "<img src=x>\u{1D49C}";
		reply = (url) => {
			if (url.pathname.includes("/tool-calls/"))
				return Response.json({
					id: "row:2",
					toolName: "Read",
					inputJson: { path: "x" },
					outputJson: "output",
				});
			const t2 = url.searchParams.has("offset");
			const c2 = url.searchParams.has("afterToolId");
			return Response.json({
				text: t2 ? "last page" : source,
				nextOffset: t2 ? null : 12,
				tools: [
					{
						id: c2 ? "row:2" : "row:1",
						toolUseId: "provider/use",
						toolName: c2 ? "Read" : "Glob",
						status: "completed",
					},
				],
				nextToolId: c2 ? null : "row:1",
			} satisfies HistoryDetailPage);
		};
		await render();
		expect(calls).toHaveLength(0);
		const row = document.querySelector("main button") as HTMLElement;
		expect(row.style.height).toBe("40px");
		await click("main button", en.historyDetail.open);
		expect(row.style.height).toBe("40px");
		expect(calls.map((url) => url.pathname + url.search)).toEqual([
			"/api/narrators/fork%3A2/history-detail/message%3A10-b3?bodyRevision=3&stateRevision=7",
		]);
		expect(document.querySelector("pre")?.textContent).toBe(source);
		expect(document.querySelector("pre img")).toBeNull();
		await render({ visible: false });
		expect(document.querySelector("main button")).toBeNull();
		const textButtons = 'section[aria-label="Plain text"] button';
		const toolButtons = 'section[aria-label="Tool calls"] button';
		await click(textButtons, "Next");
		expect(calls.at(-1)?.searchParams.get("offset")).toBe("12");
		const secondText = document.querySelector("pre");
		expect(secondText?.textContent).toBe("last page");
		await click(toolButtons, "Next");
		// Changing tool pages must not remount the reader or lose its scroll position.
		expect(document.querySelector("pre")).toBe(secondText);
		expect(calls.at(-1)?.search).toBe(
			"?bodyRevision=3&stateRevision=7&offset=12&afterToolId=row%3A1",
		);
		expect(document.body.textContent).not.toContain("Glob");
		await click(textButtons, "Previous");
		expect(calls.at(-1)?.search).toBe("?bodyRevision=3&stateRevision=7&afterToolId=row%3A1");
		expect(document.querySelector("pre")?.textContent).toBe(source);
		expect(calls).toHaveLength(4);
		await click(toolButtons, "Read");
		// Suspense can take several turns to resolve the inspector's dynamic
		// import. Wait for the actual request rather than assuming one tick.
		const deadline = performance.now() + 2000;
		while (calls.length === 4 && performance.now() < deadline) await flush();
		expect(calls).toHaveLength(5);
		expect(calls.at(-1)?.pathname).toBe("/api/narrators/fork%3A2/tool-calls/provider%2Fuse");
		expect(calls.at(-1)?.search).toBe("?toolCallId=row%3A2&messageId=message%3A10-b3");
		await click(".mantine-Modal-close");
		expect(document.querySelector("pre")?.textContent).toBe(source);
		expect(document.body.textContent).toContain("Read");
		await click(toolButtons, "Previous");
		expect(calls.at(-1)?.search).toBe("?bodyRevision=3&stateRevision=7");
		expect(document.body.textContent).toContain("Glob");
	});

	test.each([409, 404, 413])(
		"status %i is explicit, not empty success or automatic retry",
		async (status) => {
			reply = () =>
				status === 413
					? Response.json({ ...emptyPage, text: "x".repeat(HISTORY_DETAIL_MAX_BYTES) })
					: Response.json({ error: "unavailable" }, { status });
			await render();
			await click("main button");
			expect(document.querySelector('[role="alert"]')?.textContent).toBe(
				status === 409
					? en.historyDetail.changed
					: status === 404
						? en.historyDetail.unavailable
						: en.historyDetail.tooLarge,
			);
			expect(calls).toHaveLength(1);
		},
	);

	test("retry is manual, an empty page is explicit, and closing drops the detail query", async () => {
		reply = () =>
			calls.length === 1
				? Response.json({ error: "unavailable" }, { status: 503 })
				: Response.json(emptyPage);
		await render();
		await click("main button");
		expect(calls).toHaveLength(1);
		await click("button", common.retry);
		expect(document.body.textContent).toContain(en.historyDetail.noText);
		expect(document.body.textContent).toContain(en.historyDetail.noTools);
		await click('button[aria-label="Close"]');
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect(client.getQueriesData({ queryKey: ["history-detail"] })).toEqual([]);
	});

	test("switching to a share aborts an in-flight private request and never reopens it", async () => {
		let pending: AbortSignal | undefined;
		reply = (_, signal) =>
			new Promise((_, reject) => {
				pending = signal ?? undefined;
				signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
			});
		await render();
		await click("main button");
		expect(pending?.aborted).toBe(false);
		await render({ shared: true });
		expect(pending?.aborted).toBe(true);
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		await render();
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect(calls).toHaveLength(1);
	});
});
