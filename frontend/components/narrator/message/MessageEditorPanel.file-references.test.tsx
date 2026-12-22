import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { clearTimeout as clearNativeTimeout, setTimeout as setNativeTimeout } from "node:timers";
import { closestCenter, DndContext, useDndContext } from "@dnd-kit/core";
import { SortableContext } from "@dnd-kit/sortable";
import { Box, MantineProvider } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
	type ComposerDocument,
	composerDocumentText,
	type ComposerInlineNode,
} from "@shared/composer-document";
import type { FileReference } from "@shared/file-reference";
import { MAX_MEDIA_FILE_SIZE, type MediaRef } from "@shared/media-attachments";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Editor } from "@tiptap/core";
import { Slice } from "@tiptap/pm/model";
import i18next from "i18next";
import { parseHTML } from "linkedom";
import { act, type ComponentProps, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { runtimeSettingsQueryOptions } from "../../../hooks/useRuntimeSettings";
import { api, type BufferMessageSummary } from "../../../lib/api";
import { ApiError } from "../../../lib/api/client";
import type { RevertActionPreview } from "../../../lib/api/narrators";
import {
	getPromptOptimizeTask,
	resetPromptOptimizeTasksForTest,
	startPromptOptimizeTask,
} from "../../../lib/prompt-optimize-tasks";
import en from "../../../locales/en/narrator.json";
import zh from "../../../locales/zh-CN/narrator.json";
import { ImageViewerContext } from "../../common/image-viewer-context";
import { editorBodyPositions } from "../composer/InlineComposerEditor";
import { moveQueuedTurn } from "../interaction/queue-message-mode";
import type { QueuedEditPayload } from "../interaction/queued-attachment-edit";
import { QueuedAttachmentPreview, QueuedMessageRow } from "../interaction/QueuedMessageRow";
import {
	QueuedMessagesPanel,
	type QueuedMessagesPanelProps,
} from "../interaction/QueuedMessagesPanel";
import {
	useQueuedMessageActions,
	type UseQueuedMessageActionsOptions,
} from "../interaction/use-queued-message-actions";
import { EditingMessageCtx, type EditingMessageState } from "./EditingMessageCtx";
import { MessageEditorPanel, type MessageEditorPanelProps } from "./MessageEditorPanel";

// Real React/Mantine components, no module mocks and no HTTP or service calls.
const i18n = i18next.createInstance();
let root: Root | undefined;
let host: HTMLElement | undefined;
let qc: QueryClient;
let registered: EditingMessageState | null;
const previousGlobals = new Map<string, PropertyDescriptor | undefined>();
const ownedTimeouts = new Map<number, ReturnType<typeof setNativeTimeout>>();

// Do not use global fake timers: other suites share this Bun process. Track only
// timers scheduled while this fixture owns window, including RAF's timeout shim.
function setOwnedTimeout(callback: (...args: unknown[]) => void, delay = 0, ...args: unknown[]) {
	const timer = setNativeTimeout(() => {
		ownedTimeouts.delete(Number(timer));
		callback(...args);
	}, delay);
	ownedTimeouts.set(Number(timer), timer);
	return timer;
}
function clearOwnedTimeout(timer: ReturnType<typeof setNativeTimeout> | number | undefined) {
	if (timer !== undefined) ownedTimeouts.delete(Number(timer));
	clearNativeTimeout(timer);
}
function clearOwnedTimers() {
	for (const timer of ownedTimeouts.values()) clearNativeTimeout(timer);
	ownedTimeouts.clear();
}
function requestOwnedAnimationFrame(callback: FrameRequestCallback): number {
	return Number(setOwnedTimeout(() => callback(performance.now())));
}
const reference: FileReference = {
	id: "occurrence-a",
	deviceId: "RemoteCaseID",
	path: "/work/a.ts",
	label: "a.ts",
	selection: { startLineNumber: 2, startColumn: 1, endLineNumber: 3, endColumn: 1 },
};
const secondReference: FileReference = {
	...reference,
	id: "occurrence-b",
	selection: { startLineNumber: 5, startColumn: 1, endLineNumber: 6, endColumn: 1 },
};

class TestResizeObserver {
	observe() {}
	unobserve() {}
	disconnect() {}
}
async function flush() {
	// The harness's own drain must not be counted among component-owned timers.
	for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setNativeTimeout(resolve, 0));
}
function installDom() {
	const { window } = parseHTML("<!doctype html><html><head></head><body></body></html>");
	Object.defineProperty(window.document, "fonts", {
		value: { addEventListener() {}, removeEventListener() {} },
	});
	const matchMedia = (media: string) => ({
		matches: media === "(prefers-reduced-motion: reduce)",
		media,
		onchange: null,
		addListener() {},
		removeListener() {},
		addEventListener() {},
		removeEventListener() {},
		dispatchEvent: () => false,
	});
	const selection = {
		rangeCount: 0,
		anchorNode: null,
		focusNode: null,
		anchorOffset: 0,
		focusOffset: 0,
		removeAllRanges() {},
		addRange() {},
		collapse() {},
		extend() {},
		setBaseAndExtent() {},
	};
	Object.defineProperty(window.document, "getSelection", { value: () => selection });
	const overrides = {
		innerHeight: 800,
		innerWidth: 1200,
		getSelection: () => selection,
		window,
		document: window.document,
		navigator: window.navigator,
		Event: window.Event,
		Document: window.Document,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		HTMLButtonElement: window.HTMLButtonElement,
		HTMLInputElement: window.HTMLInputElement,
		Node: window.Node,
		Text: window.Text,
		ShadowRoot: window.ShadowRoot,
		ResizeObserver: TestResizeObserver,
		matchMedia,
		setTimeout: setOwnedTimeout,
		clearTimeout: clearOwnedTimeout,
		requestAnimationFrame: requestOwnedAnimationFrame,
		cancelAnimationFrame: clearOwnedTimeout,
		getComputedStyle: () => ({ getPropertyValue: () => "" }),
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	// linkedom's window is a proxy over globalThis. Assigning window fields before
	// saving descriptors would make restoration retain this fixture's own shims.
	for (const [key, value] of Object.entries(overrides)) {
		previousGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
	}
}
async function render(child: ReactNode) {
	await act(async () => {
		root?.render(
			<I18nextProvider i18n={i18n}>
				<QueryClientProvider client={qc}>
					{/* env=test skips Transition rendering, not its hook's timers. */}
					<MantineProvider env="test" theme={{ respectReducedMotion: true }}>
						<EditingMessageCtx.Provider
							value={{
								register: (state) => {
									registered = state;
								},
								unregister: () => {
									registered = null;
								},
							}}
						>
							<ImageViewerContext.Provider value={{ open: () => {} }}>
								{child}
							</ImageViewerContext.Provider>
						</EditingMessageCtx.Provider>
					</MantineProvider>
				</QueryClientProvider>
			</I18nextProvider>,
		);
		await flush();
	});
}
function button(label: string) {
	if (label.startsWith(`${en.removeFile}:`)) label = en.fileReferences.remove;
	const found = Array.from(document.querySelectorAll("button")).find(
		(item) => item.textContent?.trim() === label || item.getAttribute("aria-label") === label,
	);
	if (!found) throw new Error(`Button not found: ${label}`);
	return found;
}
async function click(element: Element) {
	await act(async () => {
		element.dispatchEvent(new Event("click", { bubbles: true }));
		await flush();
	});
}
function editor(overrides: Partial<MessageEditorPanelProps> = {}) {
	return (
		<MessageEditorPanel
			messageRole="user"
			messageId="message"
			narratorId="narrator"
			blocks={[
				{ type: "file_reference", reference, snapshotText: "must not reach edit payload" },
				{ type: "file_reference", reference: secondReference },
			]}
			initialText=""
			onClose={() => {}}
			{...overrides}
		/>
	);
}

beforeEach(async () => {
	installDom();
	spyOn(api, "getMessageComposerDocument").mockResolvedValue({});
	spyOn(api, "getBufferedMessageComposerDocument").mockResolvedValue({});
	if (!i18n.isInitialized)
		await i18n.use(initReactI18next).init({
			lng: "en",
			fallbackLng: "en",
			defaultNS: "narrator",
			resources: { en: { narrator: en }, "zh-CN": { narrator: zh } },
			react: { useSuspense: false },
		});
	await i18n.changeLanguage("en");
	qc = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
	});
	for (const narratorId of ["narrator", "layout-owner", "fork-context"]) {
		qc.setQueryData(["workspaceContext", narratorId], {
			deviceId: "remote-history",
			contextKey: `remote-context-${narratorId}`,
			revision: 1,
		});
	}
	// A reviewed plan that restores nothing and removes no later messages: submit
	// tests go straight through without a rollback dialog.
	spyOn(api, "previewRevertAction").mockImplementation(async (_narratorId, input) => ({
		action: input.action,
		executable: false,
		historySummary: { deletedMessageCount: 0, deletedBlockCount: 0 },
		plan: {
			id: "noop-plan",
			planHash: "noop-hash",
			status: "prepared",
			coverageComplete: true,
			expectedFileCount: 0,
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
			expired: false,
			kind: "rollback_to_block",
		} as RevertActionPreview["plan"],
	}));
	spyOn(api, "getRevertPlanFiles").mockResolvedValue({
		items: [],
		hasMore: false,
		nextCursor: null,
		executable: false,
	} as Awaited<ReturnType<typeof api.getRevertPlanFiles>>);
	registered = null;
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
});

async function cleanupDom() {
	try {
		await act(async () => {
			root?.unmount();
			root = undefined;
			qc.clear();
			clearOwnedTimers();
			// Flush passive effects while window still exists, not in the next suite.
			await flush();
		});
	} finally {
		// Catch follow-up timers/frames from unmount effects as well. Never clear
		// another suite's timers or leave a fake window behind to mask a leak.
		clearOwnedTimers();
		host?.remove();
		host = undefined;
		for (const [key, descriptor] of previousGlobals) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
		previousGlobals.clear();
		resetPromptOptimizeTasksForTest();
		mock.restore();
	}
}
afterEach(cleanupDom);

test("fixture teardown cancels owned window/global timers and RAF before restoring globals", async () => {
	const originalDescriptors = new Map(previousGlobals);
	const callback = mock(() => {});
	const globalTimer = setTimeout(callback, 25);
	const windowTimer = window.setTimeout(callback, 25);
	const frame = requestAnimationFrame(callback);
	for (const handle of [globalTimer, windowTimer, frame]) {
		expect(ownedTimeouts.has(Number(handle))).toBe(true);
	}
	await cleanupDom();
	// Outlive the scheduled callbacks without a fixture window. None may run or
	// dispatch React state while the next suite is importing its components.
	await new Promise<void>((resolve) => setNativeTimeout(resolve, 35));
	expect(callback).not.toHaveBeenCalled();
	expect(ownedTimeouts.size).toBe(0);
	for (const [key, descriptor] of originalDescriptors) {
		expect(Object.getOwnPropertyDescriptor(globalThis, key)).toEqual(descriptor);
	}
});

// linkedom has no native editing defaults. Exercise the actual mounted Tiptap
// transaction/history controller instead of the removed controlled textarea path.
function inlineEditor() {
	const element = document.querySelector<HTMLElement>(".ProseMirror") as
		(HTMLElement & { editor: Editor }) | null;
	if (!element?.editor) throw new Error("Inline editor missing");
	return element.editor;
}
function inlineDocument(): ComposerDocument {
	const paragraphs: ComposerDocument["paragraphs"] = [];
	inlineEditor().state.doc.forEach((paragraph) => {
		const children: ComposerInlineNode[] = [];
		paragraph.forEach((node) => {
			if (node.isText) children.push({ type: "text", text: node.text ?? "" });
			else if (node.type.name === "hardBreak") children.push({ type: "break" });
			else children.push(node.attrs.value as ComposerInlineNode);
		});
		paragraphs.push({ children });
	});
	return { version: 1, paragraphs, assets: [] };
}
const harnesses = new WeakMap<
	Editor,
	{ textarea: HTMLTextAreaElement; props: ComponentProps<"textarea"> }
>();
function textareaProps() {
	const editor = inlineEditor();
	const cached = harnesses.get(editor);
	if (cached) return cached;
	let pending: string | undefined;
	let range: { start: number; end: number; backward: boolean } | undefined;
	const text = () => composerDocumentText(inlineDocument()).text;
	const textarea = {
		get value() {
			return pending ?? text();
		},
		set value(value: string) {
			pending = value;
		},
		selectionStart: 0,
		selectionEnd: 0,
		dispatchEvent(event: Event) {
			range = {
				start: this.selectionStart,
				end: this.selectionEnd,
				backward: (event as InputEvent).inputType?.includes("Backward") ?? false,
			};
			return true;
		},
	} as HTMLTextAreaElement;
	const props: ComponentProps<"textarea"> = {
		onChange: () => {
			const previous = text();
			const next = pending ?? previous;
			let start = range?.start ?? textarea.selectionStart;
			let end = range?.end ?? textarea.selectionEnd;
			if (start === end && next.length < previous.length) {
				if (range?.backward) start = Math.max(0, start - previous.length + next.length);
				else end += previous.length - next.length;
			}
			const replacement = next.slice(start, next.length - (previous.length - end));
			const positions = editorBodyPositions(editor.state.doc);
			pending = undefined;
			range = undefined;
			editor.view.dispatch(
				editor.state.tr.insertText(replacement, positions.toEditor(start), positions.toEditor(end)),
			);
		},
		onCompositionStart: () => {
			(editor.view as unknown as { input: { composing: boolean } }).input.composing = true;
		},
		onCompositionEnd: () => {
			(editor.view as unknown as { input: { composing: boolean } }).input.composing = false;
		},
		onPaste: (event) => {
			range = { start: textarea.selectionStart, end: textarea.selectionEnd, backward: false };
			const files = Array.from(event.clipboardData.items).flatMap((item) => {
				const file = item.getAsFile();
				return file ? [file] : [];
			});
			if (files.length)
				editor.view.someProp("handlePaste", (handler) =>
					handler(
						editor.view,
						{ clipboardData: { files }, preventDefault() {} } as unknown as ClipboardEvent,
						Slice.empty,
					),
				);
		},
		onKeyDown: (event) => {
			if (editor.view.composing || event.nativeEvent.isComposing) return;
			if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
				editor.commands.undo();
				return;
			}
			const wrapper = editor.view.dom.closest("[data-inline-composer]");
			if (!wrapper) throw new Error("Editor wrapper missing");
			const key = Object.keys(wrapper).find((name) => name.startsWith("__reactProps$"));
			if (!key) throw new Error("Editor React handlers missing");
			const handlers = (wrapper as unknown as Record<string, ComponentProps<"div">>)[key];
			handlers.onKeyDownCapture?.({ ...event, target: editor.view.dom } as unknown as Parameters<
				NonNullable<typeof handlers.onKeyDownCapture>
			>[0]);
		},
	};
	const result = { textarea, props };
	harnesses.set(editor, result);
	return result;
}
async function editRange(
	start: number,
	end: number,
	replacement: string,
	inputType = "insertText",
) {
	await act(async () => {
		const { textarea, props } = textareaProps();
		textarea.selectionStart = start;
		textarea.selectionEnd = end;
		const event = new Event("beforeinput", { bubbles: true });
		Object.defineProperty(event, "inputType", { value: inputType });
		textarea.dispatchEvent(event);
		textarea.value = textarea.value.slice(0, start) + replacement + textarea.value.slice(end);
		textarea.selectionStart = textarea.selectionEnd = start + replacement.length;
		props.onChange?.({ currentTarget: textarea } as Parameters<
			NonNullable<typeof props.onChange>
		>[0]);
		await flush();
	});
}
async function editorKey(key: string, ctrlKey = false, isComposing = false) {
	await act(async () => {
		const { textarea, props } = textareaProps();
		props.onKeyDown?.({
			currentTarget: textarea,
			key,
			ctrlKey,
			nativeEvent: { isComposing },
			preventDefault() {},
		} as Parameters<NonNullable<typeof props.onKeyDown>>[0]);
		await flush();
	});
}
const twinText = "#file:a.ts #file:a.ts ";
const twinReferences: FileReference[] = [
	{ id: "local-ref", deviceId: "local", path: "/work/a.ts", label: "a.ts", inputRange: [0, 10] },
	{ id: "remote-ref", deviceId: "remote", path: "/work/a.ts", label: "a.ts", inputRange: [11, 21] },
];

for (const mode of ["message", "queued"] as const) {
	describe(`${mode} real input-range identity`, () => {
		async function mount() {
			const payloads: FileReference[][] = [];
			const view = () =>
				mode === "message" ? (
					editor({
						initialText: twinText,
						blocks: twinReferences.map((reference) => ({ type: "file_reference", reference })),
						onEditAndRegenerate: async (_id, _text, _revert, opts) => {
							payloads.push(opts?.fileReferences ?? []);
							return false;
						},
					})
				) : (
					<QueuedMessageRow
						msg={{
							id: "queued",
							text: twinText,
							bufferedAt: "now",
							imageCount: 0,
							fileReferences: twinReferences,
						}}
						index={0}
						isEditing
						onStartEdit={() => {}}
						onCancelEdit={() => {}}
						onSaveEdit={async (_msg, _text, payload) => {
							payloads.push(payload.fileReferences);
							return false;
						}}
						onRemove={() => {}}
						onRetry={async () => ({ ok: true, resumed: false })}
						cancelBufferLabel="Cancel"
						editLabel="Edit"
						onChangeMode={async () => {}}
						onMove={() => {}}
					/>
				);
			await render(view());
			return { payloads, rerender: () => render(view()) };
		}
		for (const [replacement, inputType] of [
			["", "deleteContentBackward"],
			["x ", "insertText"],
			["pasted ", "insertFromPaste"],
		]) {
			test(`${inputType}: replacing first twin submits remote identity; undo restores both`, async () => {
				const { payloads, rerender } = await mount();
				await editRange(0, 11, replacement, inputType);
				await rerender(); // Queue broadcasts/parent rerenders must not reseed the draft.
				await editorKey("Enter");
				expect(payloads[0]).toEqual([
					{ ...twinReferences[1], inputRange: [replacement.length, replacement.length + 10] },
				]);
				await editorKey("z", true);
				expect(textareaProps().textarea.value).toBe(twinText);
				await editorKey("Enter");
				expect(payloads[1]).toEqual(twinReferences);
			});
		}
		for (const backward of [true, false]) {
			test(`collapsed ${backward ? "backward" : "forward"} deletion anchors at the actual caret`, async () => {
				const { payloads } = await mount();
				await act(async () => {
					const { textarea, props } = textareaProps();
					textarea.selectionStart = textarea.selectionEnd = backward ? 11 : 0;
					const event = new Event("beforeinput", { bubbles: true });
					Object.defineProperty(event, "inputType", {
						value: backward ? "deleteWordBackward" : "deleteWordForward",
					});
					textarea.dispatchEvent(event);
					textarea.value = twinText.slice(11);
					textarea.selectionStart = textarea.selectionEnd = 0;
					props.onChange?.({ currentTarget: textarea } as Parameters<
						NonNullable<typeof props.onChange>
					>[0]);
					await flush();
				});
				await editorKey("Enter");
				expect(payloads[0]).toEqual([{ ...twinReferences[1], inputRange: [0, 10] }]);
			});
		}
		test("plain paste selection fallback works without beforeinput", async () => {
			const { payloads } = await mount();
			await act(async () => {
				const { textarea, props } = textareaProps();
				textarea.selectionStart = 0;
				textarea.selectionEnd = 11;
				props.onPaste?.({
					currentTarget: textarea,
					clipboardData: { items: [] },
				} as unknown as Parameters<NonNullable<typeof props.onPaste>>[0]);
				textarea.value = `x ${twinText.slice(11)}`;
				textarea.selectionStart = textarea.selectionEnd = 2;
				props.onChange?.({ currentTarget: textarea } as Parameters<
					NonNullable<typeof props.onChange>
				>[0]);
				await flush();
			});
			await editorKey("Enter");
			expect(payloads[0]).toEqual([{ ...twinReferences[1], inputRange: [2, 12] }]);
		});
		test("IME cannot submit or consume undo while composing; replacement keeps remote identity", async () => {
			const { payloads } = await mount();
			await act(async () => {
				const { textarea, props } = textareaProps();
				textarea.selectionStart = 0;
				textarea.selectionEnd = 11;
				props.onCompositionStart?.({ currentTarget: textarea } as Parameters<
					NonNullable<typeof props.onCompositionStart>
				>[0]);
			});
			await editRange(0, 11, "你", "insertCompositionText");
			await editorKey("Enter");
			await editorKey("z", true);
			expect(payloads).toEqual([]);
			expect(textareaProps().textarea.value).toBe("你#file:a.ts ");
			await act(async () => {
				const { textarea, props } = textareaProps();
				props.onCompositionEnd?.({ currentTarget: textarea } as Parameters<
					NonNullable<typeof props.onCompositionEnd>
				>[0]);
			});
			await editorKey("Enter");
			expect(payloads[0].map((ref) => ref.id)).toEqual(["remote-ref"]);
			await editorKey("z", true);
			await editorKey("Enter");
			expect(payloads[1]).toEqual(twinReferences);
		});
	});
}

describe("message reference attachment editor", () => {
	test("pure refs display ranges and send metadata, not snapshot bytes; failed save retains draft", async () => {
		const close = mock(() => {});
		const save = mock(
			async (..._args: Parameters<NonNullable<MessageEditorPanelProps["onEditAndRegenerate"]>>) =>
				false,
		);
		await render(editor({ onEditAndRegenerate: save, onClose: close }));
		expect(document.body.textContent).toContain("a.ts:2-2");
		expect(document.body.textContent).toContain("a.ts:5-5");
		expect(button(en.editSubmit).disabled).toBe(false);
		expect(registered?.canSubmit).toBe(true);
		await click(button(en.editSubmit));
		expect(save.mock.calls[0][1]).toBe("#file:a.ts:2-2#file:a.ts:5-5");
		expect(save.mock.calls[0][3]?.fileReferences).toMatchObject([reference, secondReference]);
		expect(JSON.stringify(save.mock.calls[0][3])).not.toContain("snapshotText");
		expect(close).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("a.ts:2-2");
	});

	test("removing one occurrence keeps the other selection, removing all disables pure-ref submit", async () => {
		const save = mock(
			async (..._args: Parameters<NonNullable<MessageEditorPanelProps["onEditAndRegenerate"]>>) =>
				false,
		);
		await render(editor({ onEditAndRegenerate: save }));
		await click(button(`${en.removeFile}: a.ts`));
		await click(button(en.editSubmit));
		expect(save.mock.calls[0][3]?.fileReferences).toMatchObject([secondReference]);
		await click(button(`${en.removeFile}: a.ts`));
		expect(button(en.editSubmit).disabled).toBe(true);
		expect(registered?.canSubmit).toBe(false);
	});

	test("files dropped on editor controls join this message, never the outer drop zone", async () => {
		const outer: boolean[] = [];
		const drop = (target: Element, files: File[]) =>
			act(async () => {
				const event = new Event("drop", { bubbles: true, cancelable: true });
				Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files } });
				target.dispatchEvent(event);
				await flush();
			});
		const save = mock(
			async (..._args: Parameters<NonNullable<MessageEditorPanelProps["onEditAndRegenerate"]>>) =>
				false,
		);
		const zone = (child: ReactNode) => (
			<Box onDrop={(event) => outer.push(event.defaultPrevented)}>{child}</Box>
		);
		await render(zone(editor({ initialText: "body", onEditAndRegenerate: save })));
		const dropped = new File(["dropped"], "dropped.txt", { type: "text/plain" });
		await drop(button(en.attachFile), [dropped]);
		expect(outer).toEqual([true]);
		expect(document.body.textContent).toContain("dropped.txt");
		await click(button(en.editSubmit));
		expect(save.mock.calls[0][3]?.newTextFiles).toEqual([dropped]);
		// Outside the inline document (header, buttons) the drop is claimed but not imported.
		await drop(button(en.editCancel), [new File(["x"], "stray.txt", { type: "text/plain" })]);
		expect(outer).toEqual([true, true]);
		expect(document.body.textContent).not.toContain("stray.txt");
		await render(zone(editor({ messageRole: "assistant", initialText: "plain", blocks: [] })));
		const textarea = document.querySelector("textarea");
		if (!textarea) throw new Error("Assistant textarea missing");
		await drop(textarea, [new File(["y"], "assistant.txt", { type: "text/plain" })]);
		expect(outer).toEqual([true, true, true]);
	});

	test("removing all refs from a text message sends [] instead of restoring them", async () => {
		const save = mock(
			async (..._args: Parameters<NonNullable<MessageEditorPanelProps["onEditAndRegenerate"]>>) =>
				false,
		);
		await render(editor({ initialText: "keep text", onEditAndRegenerate: save }));
		await click(button(`${en.removeFile}: a.ts`));
		await click(button(`${en.removeFile}: a.ts`));
		await click(button(en.editSubmit));
		expect(save.mock.calls[0][3]?.fileReferences).toEqual([]);
	});

	for (const [language, locale] of Object.entries({ en, "zh-CN": zh })) {
		test(`${language}: local edits confirm message deletion without loading file evidence`, async () => {
			await i18n.changeLanguage(language);
			qc.setQueryData(["workspaceContext", "narrator"], {
				deviceId: "local",
				contextKey: "local-context",
				revision: 2,
			});
			const preview = spyOn(api, "previewRevertAction").mockRejectedValue(
				new Error("history offline"),
			);
			const files = spyOn(api, "getRevertPlanFiles").mockRejectedValue(
				new Error("history offline"),
			);
			const save = mock(
				async (..._args: Parameters<NonNullable<MessageEditorPanelProps["onEditAndRegenerate"]>>) =>
					false,
			);
			await render(editor({ initialText: "keep text", onEditAndRegenerate: save }));
			expect(preview).not.toHaveBeenCalled();
			expect(files).not.toHaveBeenCalled();
			await click(button(locale.editSubmit));
			expect(save).not.toHaveBeenCalled();
			expect(document.body.textContent).toContain(locale.editMessagesOnlyConfirmDesc);
			expect(document.body.textContent).toContain(locale.revertMessagesOnlyKeepFiles);
			expect(document.body.textContent).not.toContain(locale.revertScopeUnavailableTitle);
			await click(button(locale.cancel));
			expect(save).not.toHaveBeenCalled();
			await click(button(locale.editSubmit));
			await click(button(locale.editRevertConfirmNoFiles));
			expect(save).toHaveBeenCalledTimes(1);
			expect(save.mock.calls[0]?.[2]).toEqual({ skipRevert: true });
			expect(preview).not.toHaveBeenCalled();
			expect(files).not.toHaveBeenCalled();
			expect(document.body.textContent).toContain("keep text");
		});
	}

	test.each([
		["a plan that restores files", 1, 0],
		["later messages that would be removed", 0, 2],
	])(
		"%s still asks for confirmation instead of submitting",
		async (_case, fileCount, messageCount) => {
			spyOn(api, "previewRevertAction").mockImplementation(async (_narratorId, input) => ({
				action: input.action,
				executable: false,
				historySummary: { deletedMessageCount: messageCount, deletedBlockCount: messageCount },
				plan: {
					id: "real-plan",
					planHash: "real-hash",
					status: "prepared",
					coverageComplete: true,
					expectedFileCount: fileCount,
					expiresAt: new Date(Date.now() + 60_000).toISOString(),
					expired: false,
					kind: "rollback_to_block",
				} as RevertActionPreview["plan"],
			}));
			spyOn(api, "getRevertPlanFiles").mockResolvedValue({
				items: Array.from({ length: fileCount }, (_, index) => ({
					fileKey: `file-${index}`,
					identityJson: { deviceId: "local", displayPath: `/work/f${index}.ts` },
					desiredStateJson: { kind: "present" },
				})),
				hasMore: false,
				nextCursor: null,
				executable: false,
			} as unknown as Awaited<ReturnType<typeof api.getRevertPlanFiles>>);
			const save = mock(
				async (..._args: Parameters<NonNullable<MessageEditorPanelProps["onEditAndRegenerate"]>>) =>
					false,
			);
			await render(editor({ initialText: "keep text", onEditAndRegenerate: save }));
			await click(button(en.editSubmit));
			expect(save).not.toHaveBeenCalled();
			expect(document.body.textContent).toContain(en.editRevertConfirmTitle);
		},
	);
});

test("a pending optimization reaches both the remounted real editor and its submitted snapshot", async () => {
	const original: ComposerDocument = {
		version: 1,
		paragraphs: [{ children: [{ type: "text", text: "original draft" }] }],
		assets: [],
	};
	const retries: Array<() => void> = [];
	const schedule = globalThis.setTimeout;
	spyOn(globalThis, "setTimeout").mockImplementation(((...args: Parameters<typeof schedule>) => {
		if (args[1] === 250) {
			retries.push(args[0] as () => void);
			return 0;
		}
		return schedule(...args);
	}) as typeof schedule);
	startPromptOptimizeTask({
		narratorId: "narrator",
		messageId: "message",
		text: "original draft",
		snapshot: { document: original, selection: { start: 0, end: 0 }, token: "pending" },
		style: "clarify",
		withContext: false,
		request: async () => ({ text: "optimized draft" }),
	});
	await flush();
	const save = mock(
		async (..._args: Parameters<NonNullable<MessageEditorPanelProps["onEditAndRegenerate"]>>) =>
			false,
	);
	await render(editor({ blocks: [], composerDocument: original, onEditAndRegenerate: save }));
	await act(async () => {
		for (const retry of retries.splice(0)) retry();
		await flush();
	});
	expect(getPromptOptimizeTask("narrator::message")).toBeUndefined();
	expect(composerDocumentText(inlineDocument()).text).toBe("optimized draft");
	await click(button(en.editSubmit));
	expect(save.mock.calls[0][1]).toBe("optimized draft");
	expect(save.mock.calls[0][3]?.composerDocument?.paragraphs).toEqual([
		{ children: [{ type: "text", text: "optimized draft" }] },
	]);
});
describe("structured edit layout details", () => {
	const owner = "layout-owner";
	const layout: ComposerDocument = {
		version: 1,
		assets: [
			{ id: "persisted-image", kind: "image", name: "image.png", size: 3, mimeType: "image/png" },
		],
		paragraphs: [
			{
				children: [
					{ type: "text", text: " before " },
					{ type: "attachment", id: "image-occurrence", assetId: "persisted-image" },
					{ type: "quote", id: "quote-occurrence", label: "Source", text: "protected quote" },
					{ type: "fileReference", id: reference.id, reference },
					{ type: "text", text: " after " },
				],
			},
		],
	};
	test("message details load only for editing and preserve mixed order, stable IDs and fullscreen controller", async () => {
		spyOn(globalThis, "fetch").mockResolvedValue(
			new Response("image", { headers: { "content-type": "image/png" } }),
		);
		const load = spyOn(api, "getMessageComposerDocument").mockResolvedValue({
			composerDocument: layout,
			images: [
				{
					imageId: "server-image",
					filename: "image.png",
					mediaType: "image/png",
					size: 3,
					uploadNarratorId: owner,
				},
			],
			textFiles: [],
		});
		const save = mock(
			async (..._args: Parameters<NonNullable<MessageEditorPanelProps["onEditAndRegenerate"]>>) =>
				false,
		);
		await render(
			editor({
				narratorId: owner,
				initialText: "stale legacy body",
				blocks: [
					{
						type: "image",
						imageId: "stale-list-image",
						filename: "stale-list-image.png",
						previewUrl: "blob:test-image",
					},
					{ type: "file_reference", reference },
				],
				onEditAndRegenerate: save,
			}),
		);
		expect(load).toHaveBeenCalledTimes(1);
		expect(load.mock.calls[0].slice(0, 2)).toEqual([owner, "message"]);
		const controller = inlineEditor();
		const expand = document.querySelector(".tabler-icon-arrows-maximize")?.closest("button");
		if (!expand) throw new Error("Fullscreen action missing");
		await click(expand);
		expect(inlineEditor()).toBe(controller);
		expect(inlineDocument().paragraphs).toEqual(layout.paragraphs);
		await click(button(en.editSubmit));
		expect(save.mock.calls[0][1]).toBe(composerDocumentText(layout).text);
		expect(save.mock.calls[0][3]?.composerDocument).toEqual(layout);
		expect(save.mock.calls[0][3]?.keepImageIds).toEqual(["server-image"]);
		expect(save.mock.calls[0][3]?.fileReferences).toEqual(
			composerDocumentText(layout).fileReferences,
		);
		expect(load).toHaveBeenCalledTimes(1);
	});
	test("fullscreen edit Enter only newlines; ctrl+Enter still submits", async () => {
		spyOn(globalThis, "fetch").mockResolvedValue(
			new Response("image", { headers: { "content-type": "image/png" } }),
		);
		spyOn(api, "getMessageComposerDocument").mockResolvedValue({
			composerDocument: layout,
			images: [
				{
					imageId: "server-image",
					filename: "image.png",
					mediaType: "image/png",
					size: 3,
					uploadNarratorId: owner,
				},
			],
			textFiles: [],
		});
		const save = mock(
			async (..._args: Parameters<NonNullable<MessageEditorPanelProps["onEditAndRegenerate"]>>) =>
				false,
		);
		await render(
			editor({ narratorId: owner, initialText: "stale legacy body", onEditAndRegenerate: save }),
		);
		const expand = document.querySelector(".tabler-icon-arrows-maximize")?.closest("button");
		if (!expand) throw new Error("Fullscreen action missing");
		await click(expand);
		// 全屏编辑:Enter(无论是否按 Shift)只换行,不提交。
		await editorKey("Enter");
		expect(save).not.toHaveBeenCalled();
		// mod+Enter 仍然提交。
		await editorKey("Enter", true);
		expect(save).toHaveBeenCalledTimes(1);
	});
	test("queued detail uses its own endpoint and forwards the unchanged layout with kept resources", async () => {
		spyOn(globalThis, "fetch").mockResolvedValue(
			new Response("image", { headers: { "content-type": "image/png" } }),
		);
		const load = spyOn(api, "getBufferedMessageComposerDocument").mockResolvedValue({
			composerDocument: layout,
			images: [
				{
					imageId: "server-image",
					filename: "image.png",
					mediaType: "image/png",
					size: 3,
					uploadNarratorId: owner,
				},
			],
			textFiles: [],
		});
		const save = mock(
			async (_message: BufferMessageSummary, _text: string, _payload: QueuedEditPayload) => false,
		);
		await render(
			queueRow({
				narratorId: owner,
				isEditing: true,
				msg: {
					id: "queued-layout",
					text: "legacy",
					imageCount: 1,
					bufferedAt: "now",
					images: [{ imageId: "stale-queue-image", filename: "image.png", mediaType: "image/png" }],
				},
				onSaveEdit: save,
			}),
		);
		expect(load).toHaveBeenCalledTimes(1);
		expect(load.mock.calls[0].slice(0, 2)).toEqual([owner, "queued-layout"]);
		await editorKey("Enter");
		expect(save.mock.calls[0][1]).toBe(composerDocumentText(layout).text);
		expect(save.mock.calls[0][2].composerDocument).toEqual(layout);
		expect(save.mock.calls[0][2].keepImageIds).toEqual(["server-image"]);
		expect(save.mock.calls[0][2].keepTextFiles).toEqual([]);
	});
	test("legacy edits use body and references from the same detail snapshot, not stale rows", async () => {
		spyOn(api, "getMessageComposerDocument").mockResolvedValue({
			text: "latest body",
			fileReferences: [],
			images: [],
			textFiles: [],
		});
		const save = mock(
			async (..._args: Parameters<NonNullable<MessageEditorPanelProps["onEditAndRegenerate"]>>) =>
				false,
		);
		await render(
			editor({ narratorId: owner, initialText: "stale row body", onEditAndRegenerate: save }),
		);
		await click(button(en.editSubmit));
		expect(save.mock.calls[0][1]).toBe("latest body");
		expect(save.mock.calls[0][3]?.fileReferences).toEqual([]);
		expect(save.mock.calls[0][3]?.keepImageIds).toEqual([]);
	});
	test("a rich layout without its same-snapshot resource detail cannot bind stale attachments", async () => {
		spyOn(api, "getMessageComposerDocument").mockResolvedValue({ composerDocument: layout });
		await render(editor({ narratorId: owner, initialText: "stale body" }));
		expect(document.querySelector(".ProseMirror")).toBeNull();
		expect(button(en.editSubmit).disabled).toBe(true);
	});
	test("layout failure disables save until an explicit successful retry", async () => {
		const load = spyOn(api, "getMessageComposerDocument").mockRejectedValue(
			new Error("unavailable"),
		);
		await render(editor({ narratorId: owner, initialText: "must not overwrite unknown layout" }));
		expect(document.querySelector(".ProseMirror")).toBeNull();
		expect(button(en.editSubmit).disabled).toBe(true);
		expect(registered?.canSubmit).toBe(false);
		load.mockResolvedValue({});
		await click(button(en.documentRetry));
		expect(document.querySelector(".ProseMirror")).not.toBeNull();
		expect(button(en.editSubmit).disabled).toBe(false);
		expect(load).toHaveBeenCalledTimes(2);
	});
	test("assistant editing remains plain text and does not load a composer layout", async () => {
		const save = mock((_messageId: string, _text: string) => {});
		await render(
			editor({
				messageRole: "assistant",
				initialText: "plain assistant",
				blocks: [],
				onEditAssistantMessage: save,
			}),
		);
		expect(document.querySelector("textarea")).not.toBeNull();
		expect(document.querySelector(".ProseMirror")).toBeNull();
		expect(api.getMessageComposerDocument).not.toHaveBeenCalled();
		await click(button(en.editAssistantSubmit));
		expect(save).toHaveBeenCalledWith("message", "plain assistant");
	});
});

function queueRow(overrides: Partial<ComponentProps<typeof QueuedMessageRow>> = {}) {
	return (
		<QueuedMessageRow
			msg={{
				id: "queue-message",
				text: "Original input",
				bufferedAt: "now",
				imageCount: 0,
				state: "failed",
				error: "Provider refused request",
				fileReferences: [reference],
			}}
			index={0}
			isEditing={false}
			onStartEdit={() => {}}
			onCancelEdit={() => {}}
			onSaveEdit={async () => false}
			onRemove={() => {}}
			onRetry={(id) => api.retryBufferedMessage("target-narrator", id)}
			cancelBufferLabel="Cancel"
			editLabel="Edit"
			onChangeMode={async () => {}}
			onMove={() => {}}
			{...overrides}
		/>
	);
}

describe("native media queued rows and manifest editing", () => {
	beforeEach(() => {
		previousGlobals.set(
			"localStorage",
			Object.getOwnPropertyDescriptor(globalThis, "localStorage"),
		);
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: { getItem: () => null },
		});
	});
	const media: MediaRef[] = [
		{
			mediaId: "video-id",
			filename: "clip.webm",
			mediaType: "video/webm",
			size: 32,
			uploadNarratorId: "source-owner",
		},
		{
			mediaId: "audio-id",
			filename: "voice.wav",
			mediaType: "audio/wav",
			size: 60,
			uploadNarratorId: "source-owner",
		},
	];
	const documentFor = (refs: MediaRef[]): ComposerDocument => ({
		version: 1,
		assets: refs.map((ref, index) => ({
			id: `media-${index}`,
			kind: ref.mediaType.startsWith("audio/") ? "audio" : "video",
			name: ref.filename,
			size: ref.size,
			mimeType: ref.mediaType,
		})),
		paragraphs: [
			{
				children: refs.map((_, index) => ({
					type: "attachment",
					id: `node-${index}`,
					assetId: `media-${index}`,
				})),
			},
		],
	});
	const messageFor = (refs: MediaRef[]): BufferMessageSummary => ({
		id: "queue-media",
		text: "",
		bufferedAt: "now",
		imageCount: 0,
		media: refs,
	});
	async function selectMedia(files: File[]) {
		const input = document.querySelector<HTMLInputElement>('input[type="file"]');
		if (!input) throw new Error("Attachment input missing");
		Object.defineProperty(input, "files", { configurable: true, value: files });
		await act(async () => {
			input.dispatchEvent(new Event("change", { bubbles: true }));
			await flush();
		});
	}
	test("panel preserves source-owned audio/video previews and ignores media double-clicks for editing", async () => {
		const fetch = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(async () => new Response("native bytes"), {
				preconnect: globalThis.fetch.preconnect,
			}),
		);
		const start = mock(() => {});
		await render(
			queuePanel({
				narratorId: "fork-context",
				queuedMessages: [messageFor(media)],
				handleStartEditQueued: start,
			}),
		);
		expect(fetch).not.toHaveBeenCalled();
		expect(document.querySelectorAll("audio, video")).toHaveLength(0);
		const loadButtons = Array.from(document.querySelectorAll("button")).filter(
			(item) => item.textContent?.trim() === en.mediaPreviewLoad,
		);
		expect(loadButtons).toHaveLength(2);
		for (const load of loadButtons) await click(load);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(document.querySelectorAll("audio")).toHaveLength(1);
		expect(document.querySelectorAll("video")).toHaveLength(1);
		const urls = fetch.mock.calls.map(([url]) => String(url));
		expect(
			urls.some((url) =>
				url.includes("/uploads/source-owner/media/audio-id?referencingNarratorId=fork-context"),
			),
		).toBe(true);
		expect(
			urls.some((url) =>
				url.includes("/uploads/source-owner/media/video-id?referencingNarratorId=fork-context"),
			),
		).toBe(true);
		await act(async () =>
			document.querySelector("audio")?.dispatchEvent(new Event("dblclick", { bubbles: true })),
		);
		expect(start).not.toHaveBeenCalled();
	});

	test("detail media overrides stale row state and actual chip removal/addition forwards native files", async () => {
		spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(async () => new Response("native bytes"), {
				preconnect: globalThis.fetch.preconnect,
			}),
		);
		const layout = documentFor(media);
		spyOn(api, "getBufferedMessageComposerDocument").mockResolvedValue({
			composerDocument: layout,
			images: [],
			textFiles: [],
			media,
			text: composerDocumentText(layout).text,
		});
		const save = mock(
			async (_msg: BufferMessageSummary, _text: string, _payload: QueuedEditPayload) => false,
		);
		await render(
			queuePanel({
				narratorId: "fork-context",
				queuedMessages: [messageFor([{ ...media[0], mediaId: "stale" }])],
				editingQueuedId: "queue-media",
				handleSaveEditQueued: save,
			}),
		);
		await editorKey("Enter");
		expect(save.mock.calls[0][2].keepMediaIds).toEqual(["video-id", "audio-id"]);
		expect(save.mock.calls[0][2].newTextFiles).toEqual([]);
		const videoChip = document.querySelector('[data-composer-asset-id="media-0"]');
		const remove = videoChip?.querySelectorAll("button")[1];
		if (!remove) throw new Error("Media remove control missing");
		await click(remove);
		const added = new File(["native"], "new.webm", { type: "video/webm" });
		await selectMedia([added]);
		await editorKey("Enter");
		const payload = save.mock.calls.at(-1)?.[2];
		expect(payload?.keepMediaIds).toEqual(["audio-id"]);
		expect(payload?.newMedia).toEqual([added]);
		expect(payload?.newTextFiles).toEqual([]);
		expect(payload?.composerDocument?.assets.map((asset) => asset.kind)).toEqual([
			"audio",
			"video",
		]);
		expect(media[1].uploadNarratorId).toBe("source-owner");
	});

	test("editing normalizes audio aliases and missing MIME without turning them into text attachments", async () => {
		const layout = documentFor([]);
		spyOn(api, "getBufferedMessageComposerDocument").mockResolvedValue({
			composerDocument: layout,
			images: [],
			textFiles: [],
			media: [],
			text: "",
		});
		const notify = spyOn(notifications, "show").mockReturnValue("notice");
		const save = mock(
			async (_msg: BufferMessageSummary, _text: string, _payload: QueuedEditPayload) => false,
		);
		await render(queueRow({ msg: messageFor([]), isEditing: true, onSaveEdit: save }));
		const files = [
			new File(["wav"], "alias.wav", { type: "audio/x-wav", lastModified: 101 }),
			new File(["mp3"], "alias.mp3", { type: "audio/mp3", lastModified: 102 }),
			new File(["m4a"], "alias.m4a", { type: "audio/x-m4a", lastModified: 103 }),
			new File(["flac"], "missing.FLAC", { lastModified: 104 }),
			new File(["generic"], "generic.WAV", {
				type: "application/octet-stream",
				lastModified: 105,
			}),
		];
		await selectMedia([...files, new File(["unknown"], "unknown.wav", { type: "audio/unknown" })]);
		await editorKey("Enter");
		const payload = save.mock.calls.at(-1)?.[2];
		expect(payload?.newMedia?.map((file) => file.type)).toEqual([
			"audio/wav",
			"audio/mpeg",
			"audio/mp4",
			"audio/flac",
			"audio/wav",
		]);
		expect(payload?.newTextFiles).toEqual([]);
		expect(payload?.composerDocument?.assets.map((asset) => [asset.kind, asset.name])).toEqual(
			files.map((file) => ["audio", file.name]),
		);
		for (const [index, file] of (payload?.newMedia ?? []).entries()) {
			expect(file.name).toBe(files[index].name);
			expect(file.lastModified).toBe(files[index].lastModified);
			expect(await file.text()).toBe(await files[index].text());
		}
		expect(notify).toHaveBeenCalledTimes(1);
	});

	test("ten kept media block an eleventh, removal creates room, invalid uploads never enter the manifest", async () => {
		spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(async () => new Response("native bytes"), {
				preconnect: globalThis.fetch.preconnect,
			}),
		);
		const refs = Array.from({ length: 10 }, (_, index) => ({
			...media[1],
			mediaId: `kept-${index}`,
			filename: `voice-${index}.wav`,
		}));
		const layout = documentFor(refs);
		spyOn(api, "getBufferedMessageComposerDocument").mockResolvedValue({
			composerDocument: layout,
			images: [],
			textFiles: [],
			media: refs,
		});
		const notify = spyOn(notifications, "show").mockReturnValue("notice");
		const save = mock(
			async (_msg: BufferMessageSummary, _text: string, _payload: QueuedEditPayload) => false,
		);
		await render(
			queueRow({
				narratorId: "fork-context",
				msg: messageFor(refs),
				isEditing: true,
				onSaveEdit: save,
			}),
		);
		const extra = new File(["native"], "extra.wav", { type: "audio/wav" });
		await selectMedia([extra]);
		await editorKey("Enter");
		expect(save.mock.calls.at(-1)?.[2].newMedia).toEqual([]);
		expect(notify).toHaveBeenCalled();
		const remove = document
			.querySelector('[data-composer-asset-id="media-0"]')
			?.querySelectorAll("button")[1];
		if (!remove) throw new Error("Media remove control missing");
		await click(remove);
		const oversized = new File(["x"], "large.wav", { type: "audio/wav" });
		Object.defineProperty(oversized, "size", { value: MAX_MEDIA_FILE_SIZE + 1 });
		await selectMedia([
			new File([], "empty.wav", { type: "audio/wav" }),
			new File(["x"], "bad.wav", { type: "audio/unknown" }),
			oversized,
			extra,
		]);
		await editorKey("Enter");
		const payload = save.mock.calls.at(-1)?.[2];
		expect(payload?.keepMediaIds).toHaveLength(9);
		expect(payload?.newMedia).toEqual([extra]);
		expect(payload?.composerDocument?.assets).toHaveLength(10);
	});
});

describe("editable native media chip previews", () => {
	/**
	 * The session's own identity read is not media: any composer mount makes it (the
	 * editor reads the account's long-paste threshold), so it must not decide whether
	 * "no bytes were fetched before the chip was opened" holds.
	 */
	const isGlobalIdentityRequest = (url: unknown) =>
		new URL(String(url), "http://localhost").pathname === "/api/auth/me";
	async function activateMediaChip(element: Element) {
		const event = new Event("click", { bubbles: true });
		Object.defineProperty(event, "detail", { value: 0 });
		await act(async () => {
			element.dispatchEvent(event);
			await flush();
		});
	}
	beforeEach(() => {
		previousGlobals.set(
			"localStorage",
			Object.getOwnPropertyDescriptor(globalThis, "localStorage"),
		);
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: { getItem: (key: string) => (key === "narrafork_token" ? "preview-session" : null) },
		});
		// Prompt optimization reads the independent identity-scoped runtime projection.
		// Seed that dependency without weakening the media lane's zero-before-open
		// and exactly-one-authorized-blob-fetch assertions below.
		qc.setQueryData(runtimeSettingsQueryOptions().queryKey, {
			revision: 1,
			agent: { defaultModel: "", summaryModel: "" },
			outline: { enabled: false },
			requestEvidence: { autoPin: "off" },
			summaryModelAvailable: false,
		});
		// The editor also reads the account's long-paste threshold, so a mount makes the
		// session's identity projection too; `isGlobalIdentityRequest` keeps it out of the
		// media lane's assertions.
	});
	for (const kind of ["audio", "video"] as const) {
		test(`local ${kind} chip opens native controls without decoding text and revokes its URL on close`, async () => {
			const file = new File([new Uint8Array([0, 255, 1])], `${kind}.webm`, {
				type: `${kind}/webm`,
			});
			const read = spyOn(file, "slice");
			const createUrl = spyOn(URL, "createObjectURL").mockReturnValue(`blob:local-${kind}`);
			const revoke = spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
			const fetchMedia = spyOn(globalThis, "fetch").mockRejectedValue(
				new Error("Unexpected network"),
			);
			await render(
				editor({
					blocks: [],
					composerDocument: { version: 1, assets: [], paragraphs: [{ children: [] }] },
				}),
			);
			const input = document.querySelector<HTMLInputElement>('input[type="file"]');
			if (!input) throw new Error("Attachment input missing");
			Object.defineProperty(input, "files", { configurable: true, value: [file] });
			await act(async () => {
				input.dispatchEvent(new Event("change", { bubbles: true }));
				await flush();
			});
			expect(document.querySelector(kind)).toBeNull();
			const open = document.querySelector("[data-composer-asset-id] button");
			if (!open) throw new Error("Media chip missing");
			await activateMediaChip(open);
			const player = document.querySelector(kind);
			expect(player?.getAttribute("src")).toBe(`blob:local-${kind}`);
			expect(player?.hasAttribute("controls")).toBe(true);
			expect(document.querySelector("pre")).toBeNull();
			expect(read).not.toHaveBeenCalled();
			expect(createUrl).toHaveBeenCalledWith(file);
			expect(fetchMedia.mock.calls.filter(([url]) => !isGlobalIdentityRequest(url))).toEqual([]);
			const close = document.querySelector('[role="dialog"] button');
			if (!close) throw new Error("Preview close control missing");
			await click(close);
			expect(document.querySelector(kind)).toBeNull();
			expect(revoke).toHaveBeenCalledWith(`blob:local-${kind}`);
		});
		test(`retained ${kind} chip loads an authorized source-owner blob in the referencing narrator context`, async () => {
			const media = {
				mediaId: `retained-${kind}`,
				filename: `${kind}.webm`,
				mediaType: `${kind}/webm`,
				size: 3,
				uploadNarratorId: "original-owner",
			};
			const layout: ComposerDocument = {
				version: 1,
				assets: [
					{
						id: "kept-media",
						kind,
						name: media.filename,
						mimeType: media.mediaType,
						size: media.size,
					},
				],
				paragraphs: [
					{ children: [{ type: "attachment", id: "kept-node", assetId: "kept-media" }] },
				],
			};
			spyOn(URL, "createObjectURL").mockReturnValue(`blob:protected-${kind}`);
			const revoke = spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
			const fetchMedia = spyOn(globalThis, "fetch").mockImplementation(
				Object.assign(
					async () => new Response("bytes", { headers: { "content-type": media.mediaType } }),
					{ preconnect: globalThis.fetch.preconnect },
				),
			);
			await render(
				editor({
					narratorId: "fork-context",
					blocks: [{ type: kind, ...media }],
					composerDocument: layout,
				}),
			);
			expect(fetchMedia.mock.calls.filter(([url]) => !isGlobalIdentityRequest(url))).toEqual([]);
			const open = document.querySelector('[data-composer-asset-id="kept-media"] button');
			if (!open) throw new Error("Retained media chip missing");
			await activateMediaChip(open);
			expect(fetchMedia.mock.calls.filter(([url]) => !isGlobalIdentityRequest(url))).toEqual([]);
			expect(document.querySelector(kind)).toBeNull();
			await click(button(en.mediaPreviewLoad));
			const mediaCalls = fetchMedia.mock.calls.filter(([url]) => !isGlobalIdentityRequest(url));
			expect(mediaCalls).toHaveLength(1);
			const [url, options] = mediaCalls[0];
			expect(String(url)).toContain(
				`/uploads/original-owner/media/retained-${kind}?referencingNarratorId=fork-context`,
			);
			expect(new Headers(options?.headers).get("Authorization")).toBe("Bearer preview-session");
			expect(document.querySelector(kind)?.getAttribute("src")).toBe(`blob:protected-${kind}`);
			expect(document.querySelector(kind)?.hasAttribute("controls")).toBe(true);
			const close = document.querySelector('[role="dialog"] button');
			if (!close) throw new Error("Preview close control missing");
			await click(close);
			expect(document.querySelector(kind)).toBeNull();
			expect(revoke).toHaveBeenCalledWith(`blob:protected-${kind}`);
		});
	}
	test("retained image preview loads a source-owner image in the referencing narrator context", async () => {
		const image = {
			imageId: "retained-image",
			filename: "image.png",
			mediaType: "image/png",
			size: 3,
			uploadNarratorId: "original-owner",
		};
		const layout: ComposerDocument = {
			version: 1,
			assets: [
				{ id: "kept-image", kind: "image", name: image.filename, mimeType: "image/png", size: 3 },
			],
			paragraphs: [{ children: [{ type: "attachment", id: "kept-node", assetId: "kept-image" }] }],
		};
		spyOn(URL, "createObjectURL").mockReturnValue("blob:protected-image");
		spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
		const fetchImage = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async () => new Response("image", { headers: { "content-type": "image/png" } }),
				{ preconnect: globalThis.fetch.preconnect },
			),
		);
		await render(
			editor({
				narratorId: "fork-context",
				blocks: [{ type: "image", ...image }],
				composerDocument: layout,
			}),
		);
		const calls = fetchImage.mock.calls.filter(([url]) => String(url).includes("/uploads/"));
		expect(calls).toHaveLength(1);
		const [url, options] = calls[0];
		expect(String(url)).toEndWith(
			"/api/uploads/original-owner/retained-image?referencingNarratorId=fork-context",
		);
		expect(new Headers(options?.headers).get("Authorization")).toBe("Bearer preview-session");
	});
});

describe("editable text attachment preview", () => {
	beforeEach(() => {
		previousGlobals.set(
			"localStorage",
			Object.getOwnPropertyDescriptor(globalThis, "localStorage"),
		);
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: { getItem: (key: string) => (key === "narrafork_token" ? "preview-session" : null) },
		});
		// Prompt optimization reads the independent identity-scoped runtime projection.
		qc.setQueryData(runtimeSettingsQueryOptions().queryKey, {
			revision: 1,
			agent: { defaultModel: "", summaryModel: "" },
			outline: { enabled: false },
			requestEvidence: { autoPin: "off" },
			summaryModelAvailable: false,
		});
	});

	test("a locally added text attachment opens its content instead of doing nothing", async () => {
		// A pasted long text exists only in this editor (nothing was saved yet), so a chip
		// that cannot be opened would leave no way to check it before saving.
		const content = "pasted log line\n".repeat(400);
		const file = new File([content], "pasted-text-20261210-030405.txt", { type: "text/plain" });
		await render(
			editor({
				blocks: [],
				composerDocument: { version: 1, assets: [], paragraphs: [{ children: [] }] },
			}),
		);
		const input = document.querySelector<HTMLInputElement>('input[type="file"]');
		if (!input) throw new Error("Attachment input missing");
		Object.defineProperty(input, "files", { configurable: true, value: [file] });
		await act(async () => {
			input.dispatchEvent(new Event("change", { bubbles: true }));
			await flush();
		});
		const chip = document.querySelector("[data-composer-asset-id] button");
		if (!chip) throw new Error("Text attachment chip missing");
		// Keyboard activation (detail 0) opens directly; a pointer's first click selects.
		const open = new Event("click", { bubbles: true });
		Object.defineProperty(open, "detail", { value: 0 });
		await act(async () => {
			chip.dispatchEvent(open);
			await flush();
		});
		await act(async () => {
			await flush();
		});
		expect(document.querySelector("pre")?.textContent).toContain("pasted log line");
		expect(document.body.textContent).toContain("pasted-text-20261210-030405.txt");
	});
});

describe("visible queued message collaboration details", () => {
	const queued = {
		id: "queued-detail",
		text: "Queued body",
		state: "queued" as const,
		bufferedAt: "now",
		imageCount: 0,
		creator: { id: "teammate-id", username: "teammate", avatarColor: "#5c7cfa" },
	};

	test("a single sender remains visible for one message and several messages by the same sender", async () => {
		for (const count of [1, 2]) {
			await render(
				queuePanel({
					queuedMessages: Array.from({ length: count }, (_, index) => ({
						...queued,
						id: `detail-${index}`,
					})),
				}),
			);
			const senders = document.querySelectorAll("[data-queue-sender]");
			expect(senders).toHaveLength(count);
			for (const sender of senders) expect(sender.textContent).toContain("teammate");
		}
	});

	test("a queued canvas action shows its channel beside the real sender", async () => {
		await render(queueRow({ msg: { ...queued, originLabel: "canvas" } }));
		const sender = document.querySelector("[data-queue-sender]")?.textContent;
		expect(sender).toContain("teammate");
		expect(sender).toContain(en.origin.source.canvas);
	});

	test("missing creator is explicit rather than silently attributed to the current user", async () => {
		await render(queueRow({ msg: { ...queued, creator: null } }));
		expect(document.querySelector("[data-queue-sender]")?.textContent).toContain(
			en.queuedSenderUnknown,
		);
	});

	test("all thumbnails, file names and references are visible without expanding attachments", async () => {
		await render(
			queueRow({
				msg: {
					...queued,
					imageCount: 4,
					images: Array.from({ length: 4 }, (_, index) => ({
						imageId: `image-${index}`,
						filename: `image-${index}.png`,
						mediaType: "image/png",
					})),
					textFiles: [
						{ index: 0, filename: "notes.txt", size: 12 },
						{ index: 1, filename: "report.md", size: 8 },
					],
					fileReferences: [reference],
				},
			}),
		);
		expect(document.querySelector("[data-queue-attachment-preview]")).not.toBeNull();
		expect(document.querySelectorAll("[data-queue-image]")).toHaveLength(4);
		expect(document.body.textContent).toContain("notes.txt");
		expect(document.body.textContent).toContain("report.md");
		expect(document.body.textContent).toContain("a.ts:2-2");
	});

	test("remove is directly accessible and double-clicking it does not edit", async () => {
		const remove = mock((_id: string) => {});
		const edit = mock((_message: unknown) => {});
		await render(queueRow({ msg: queued, onRemove: remove, onStartEdit: edit }));
		const externalRemove = button("Cancel");
		await click(externalRemove);
		await act(async () => externalRemove.dispatchEvent(new Event("dblclick", { bubbles: true })));
		expect(remove).toHaveBeenCalledWith(queued.id);
		expect(remove).toHaveBeenCalledTimes(1);
		expect(edit).not.toHaveBeenCalled();
	});

	test("double-clicking body or blank row space edits exactly once per gesture", async () => {
		const edit = mock((_message: unknown) => {});
		await render(queueRow({ msg: queued, onStartEdit: edit }));
		await act(async () =>
			button(en.queuedExpandText).dispatchEvent(new Event("dblclick", { bubbles: true })),
		);
		expect(edit).toHaveBeenCalledTimes(1);
		expect(edit).toHaveBeenCalledWith(queued);
		const row = document.querySelector("[data-queue-message-row]");
		if (!row) throw new Error("Queued row missing");
		await act(async () => row.dispatchEvent(new Event("dblclick", { bubbles: true })));
		expect(edit).toHaveBeenCalledTimes(2);
	});

	test("double-clicking attachments or urgent controls cannot start editing", async () => {
		const edit = mock((_message: unknown) => {});
		await render(queueRow({ msg: { ...queued, fileReferences: [reference] }, onStartEdit: edit }));
		const preview = document.querySelector("[data-queue-attachment-preview]");
		if (!preview) throw new Error("Attachment preview missing");
		await act(async () => {
			preview.dispatchEvent(new Event("dblclick", { bubbles: true }));
			button(en.queuedSendUrgently).dispatchEvent(new Event("dblclick", { bubbles: true }));
		});
		expect(edit).not.toHaveBeenCalled();
	});
});

describe("queued collaboration gesture and image integration", () => {
	test("double-click opens the real editor with sender, original text and attachments intact", async () => {
		const message = {
			id: "edit-by-double-click",
			text: "Original queued text",
			bufferedAt: "now",
			imageCount: 0,
			creator: { id: "peer", username: "peer" },
			fileReferences: [reference],
		};
		let editingQueuedId: string | null = null;
		const view = () =>
			queuePanel({
				queuedMessages: [message],
				editingQueuedId,
				handleStartEditQueued: (msg) => {
					editingQueuedId = msg.id;
				},
			});
		await render(view());
		await act(async () =>
			button(en.queuedExpandText).dispatchEvent(new Event("dblclick", { bubbles: true })),
		);
		expect<string | null>(editingQueuedId).toBe(message.id);
		await render(view());
		expect(textareaProps().textarea.value).toBe(`${message.text}#file:a.ts:2-2`);
		expect(document.querySelector("[data-queue-sender]")?.textContent).toContain("peer");
		expect(document.body.textContent).toContain("a.ts:2-2");
	});

	test("mode changes in flight block double-click editing and external removal", async () => {
		const pending = Promise.withResolvers<void>();
		const edit = mock((_message: unknown) => {});
		const remove = mock((_id: string) => {});
		await render(
			queueRow({
				msg: { id: "pending-mode", text: "Queued", bufferedAt: "now", imageCount: 0 },
				onChangeMode: () => pending.promise,
				onStartEdit: edit,
				onRemove: remove,
			}),
		);
		await click(button(en.queuedSwitchToGuidance));
		expect(button("Cancel").disabled).toBe(true);
		await act(async () =>
			button(en.queuedExpandText).dispatchEvent(new Event("dblclick", { bubbles: true })),
		);
		expect(edit).not.toHaveBeenCalled();
		await act(async () => {
			pending.resolve();
			await flush();
		});
		expect(button("Cancel").disabled).toBe(false);
		await act(async () =>
			button(en.queuedExpandText).dispatchEvent(new Event("dblclick", { bubbles: true })),
		);
		expect(edit).toHaveBeenCalledTimes(1);
	});

	test("image previews fetch immediately using explicit or legacy narrator ownership", async () => {
		const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: { getItem: () => null },
		});
		const fetchImplementation: typeof fetch = Object.assign(
			async () => new Response(new Blob(["image bytes"], { type: "image/png" })),
			{ preconnect: globalThis.fetch.preconnect },
		);
		const fetchImage = spyOn(globalThis, "fetch").mockImplementation(fetchImplementation);
		try {
			await render(
				queuePanel({
					narratorId: "queue-owner",
					queuedMessages: [
						{
							id: "images",
							text: "Images",
							bufferedAt: "now",
							imageCount: 2,
							images: [
								{ imageId: "legacy", filename: "legacy.png", mediaType: "image/png" },
								{
									imageId: "modern",
									filename: "modern.png",
									mediaType: "image/png",
									uploadNarratorId: "upload-owner",
								},
							],
						},
					],
				}),
			);
			const requests = fetchImage.mock.calls
				.map(([url]) => String(url))
				.filter((url) => url.includes("/uploads/"));
			// An image owned by another narrator names the queue's narrator as the reference
			// context, so a fork's reader needs no access to the source session.
			expect(requests).toEqual([
				"/api/uploads/queue-owner/legacy",
				"/api/uploads/upload-owner/modern?referencingNarratorId=queue-owner",
			]);
			for (const filename of ["legacy.png", "modern.png"]) {
				const image = document.querySelector(`img[alt="${filename}"]`);
				expect(image).not.toBeNull();
				expect(image?.getAttribute("src")).toStartWith("blob:");
			}
		} finally {
			fetchImage.mockRestore();
			if (storage) Object.defineProperty(globalThis, "localStorage", storage);
			else Reflect.deleteProperty(globalThis, "localStorage");
		}
	});
});

describe("inline queued message mode actions", () => {
	const queued = {
		id: "queue-message",
		text: "Keep this input",
		bufferedAt: "now",
		imageCount: 0,
		state: "queued" as const,
		fileReferences: [reference],
	};

	test("switches between next step and guidance with one visible button", async () => {
		const change = mock(async (_id: string, _mode: "turn" | "tool" | "interrupt") => {});
		await render(queueRow({ msg: queued, onChangeMode: change }));
		await click(button(en.queuedSwitchToGuidance));
		expect(change.mock.calls).toEqual([[queued.id, "tool"]]);
		await render(queueRow({ msg: { ...queued, queueMode: "tool" }, onChangeMode: change }));
		await click(button(en.queuedSwitchToNextStep));
		expect(change.mock.calls).toEqual([
			[queued.id, "tool"],
			[queued.id, "turn"],
		]);
		expect(document.body.textContent).toContain(queued.text);
	});

	test("urgent is one-way and simultaneous clicks cannot submit twice", async () => {
		const pending = Promise.withResolvers<boolean>();
		const change = mock((_id: string, _mode: "turn" | "tool" | "interrupt") => pending.promise);
		await render(queueRow({ msg: queued, onChangeMode: change }));
		const urgent = button(en.queuedSendUrgently);
		const toggle = button(en.queuedSwitchToGuidance);
		await act(async () => {
			urgent.dispatchEvent(new Event("click", { bubbles: true }));
			urgent.dispatchEvent(new Event("click", { bubbles: true }));
			toggle.dispatchEvent(new Event("click", { bubbles: true }));
			await flush();
		});
		expect(change.mock.calls).toEqual([[queued.id, "interrupt"]]);
		expect(urgent.disabled).toBe(true);
		expect(toggle.disabled).toBe(true);
		await act(async () => {
			pending.resolve(true);
			await flush();
		});
		expect(button(en.queuedUrgentRequested).disabled).toBe(true);
		expect(document.querySelector(`button[aria-label="${en.queuedSwitchToGuidance}"]`)).toBeNull();
		expect(document.querySelector(`button[aria-label="${en.queuedSwitchToNextStep}"]`)).toBeNull();
		expect(change).toHaveBeenCalledTimes(1);
	});

	test("already urgent rows have no switch-back action", async () => {
		const change = mock(async (_id: string, _mode: "turn" | "tool" | "interrupt") => {});
		await render(queueRow({ msg: { ...queued, queueMode: "interrupt" }, onChangeMode: change }));
		expect(button(en.queuedUrgentRetry).disabled).toBe(false);
		expect(document.body.textContent).toContain(en.queuedUrgentUndelivered);
		expect(document.querySelector(`button[aria-label="${en.queuedSwitchToNextStep}"]`)).toBeNull();
		await click(button(en.queuedUrgentRetry));
		expect(change).toHaveBeenCalledWith(queued.id, "interrupt");
	});

	test("an unsuccessful urgent request releases buttons and retains content", async () => {
		const change = mock(async (_id: string, _mode: "turn" | "tool" | "interrupt") => false);
		await render(queueRow({ msg: queued, onChangeMode: change }));
		await click(button(en.queuedSendUrgently));
		expect(button(en.queuedSendUrgently).disabled).toBe(false);
		expect(button(en.queuedSwitchToGuidance).disabled).toBe(false);
		expect(document.body.textContent).toContain(queued.text);
		expect(document.body.textContent).toContain("a.ts:2-2");
	});

	test("failed messages cannot urgently stop work before an explicit retry", async () => {
		const change = mock(async (_id: string, _mode: "turn" | "tool" | "interrupt") => {});
		await render(queueRow({ onChangeMode: change }));
		expect(button(en.queuedSendUrgently).disabled).toBe(true);
		expect(button(en.queuedSwitchToGuidance).disabled).toBe(false);
		await click(button(en.queuedSwitchToGuidance));
		expect(change.mock.calls).toEqual([["queue-message", "tool"]]);
	});
});
describe("retry-only queued control commands", () => {
	test.each(["turn", "tool", "interrupt"] as const)(
		"%s reserved row is excluded from real dnd registrations' enabled collision targets",
		async (queueMode) => {
			let dnd!: ReturnType<typeof useDndContext>;
			function DndProbe() {
				dnd = useDndContext();
				return null;
			}
			const messages: BufferMessageSummary[] = [
				{ id: "A", text: "A", bufferedAt: "now", imageCount: 0, queueMode: "turn" },
				{
					id: "R",
					text: "/new task",
					bufferedAt: "now",
					imageCount: 0,
					queueMode,
					state: "failed",
					retryOnly: true,
				},
				{ id: "B", text: "B", bufferedAt: "now", imageCount: 0, queueMode: "turn" },
			];
			await render(
				<DndContext collisionDetection={closestCenter}>
					<SortableContext items={["A", "B"]}>
						{messages.map((msg) => (
							<div key={msg.id}>{queueRow({ msg })}</div>
						))}
						<DndProbe />
					</SortableContext>
				</DndContext>,
			);
			// These are the real useSortable/useDroppable registrations, not hook mocks.
			expect(dnd.droppableContainers.get("R")?.disabled).toBe(true);
			const enabled = dnd.droppableContainers.getEnabled();
			expect(enabled.map(({ id }) => id)).toEqual(["A", "B"]);
			for (const id of ["A", "B"]) {
				const handle = document.querySelector(
					`[data-queue-message-row="${id}"] [data-queue-drag-handle]`,
				);
				expect(handle?.getAttribute("aria-disabled")).toBe("false");
			}
			// linkedom has no layout: inject rectangles into the real collision algorithm.
			// A overlaps R's lower half, where the old boolean-disabled R wins closestCenter.
			const rect = (top: number) => ({
				left: 0,
				right: 100,
				top,
				bottom: top + 40,
				width: 100,
				height: 40,
			});
			const droppableRects = new Map([
				["A", rect(0)],
				["R", rect(80)],
				["B", rect(160)],
			]);
			const collisionArgs = {
				active: {
					id: "A",
					data: { current: {} },
					rect: { current: { initial: rect(0), translated: rect(90) } },
				},
				collisionRect: rect(90),
				droppableRects,
				pointerCoordinates: null,
			};
			expect(
				closestCenter({
					...collisionArgs,
					droppableContainers: dnd.droppableContainers.toArray(),
				})[0]?.id,
			).toBe("R");
			const collisions = closestCenter({ ...collisionArgs, droppableContainers: enabled });
			expect(collisions.map(({ id }) => id)).toEqual(["B", "A"]);
			expect(moveQueuedTurn(messages, "A", String(collisions[0]?.id)).map(({ id }) => id)).toEqual([
				"B",
				"R",
				"A",
			]);
		},
	);

	test("edit-lock still disables dragging without disabling ordinary drop targets", async () => {
		let dnd!: ReturnType<typeof useDndContext>;
		function DndProbe() {
			dnd = useDndContext();
			return null;
		}
		await render(
			<DndContext>
				<SortableContext items={["locked"]}>
					{queueRow({
						msg: { id: "locked", text: "locked", bufferedAt: "now", imageCount: 0 },
						queueMutationsDisabled: true,
					})}
					<DndProbe />
				</SortableContext>
			</DndContext>,
		);
		expect(dnd.droppableContainers.get("locked")?.disabled).toBe(false);
		expect(document.querySelector("[data-queue-drag-handle]")?.getAttribute("aria-disabled")).toBe(
			"true",
		);
	});

	test.each(["turn", "tool", "interrupt"] as const)(
		"%s reserved rows expose explicit Retry and Remove without edit, mode or sort controls",
		async (queueMode) => {
			const message: BufferMessageSummary = {
				id: "reserved-new",
				text: "/new target task",
				bufferedAt: "now",
				imageCount: 0,
				state: "failed",
				error: "Target initialization failed",
				retryOnly: true,
				queueMode,
			};
			const retry = mock(async () => ({ ok: true as const, resumed: false }));
			const remove = mock(() => {});
			const edit = mock(() => {});
			const change = mock(async () => true);
			const move = mock(() => {});
			await render(
				queuePanel({
					queuedMessages: [message],
					handleRetryQueued: retry,
					handleRemoveQueued: remove,
					handleStartEditQueued: edit,
					handleChangeMode: change,
					handleMoveQueued: move,
				}),
			);
			expect(button(en.queuedRetry).disabled).toBe(false);
			expect(button(en.cancelBuffer).disabled).toBe(false);
			expect(document.querySelector("[data-queue-drag-handle]")).toBeNull();
			for (const label of [
				en.queuedActions,
				en.queuedSwitchToGuidance,
				en.queuedSwitchToNextStep,
				en.queuedSendUrgently,
				en.queuedUrgentRetry,
			])
				expect(document.querySelector(`button[aria-label="${label}"]`)).toBeNull();
			await act(async () =>
				button(en.queuedExpandText).dispatchEvent(new Event("dblclick", { bubbles: true })),
			);
			await click(button(en.queuedRetry));
			expect(retry).toHaveBeenCalledWith(message.id);
			await click(button(en.cancelBuffer));
			expect(remove).toHaveBeenCalledWith(message.id);
			expect(edit).not.toHaveBeenCalled();
			expect(change).not.toHaveBeenCalled();
			expect(move).not.toHaveBeenCalled();
		},
	);

	test("a stale editing prop cannot render an editor for a retry-only row", async () => {
		await render(
			queueRow({
				msg: {
					id: "reserved",
					text: "/new next",
					bufferedAt: "now",
					imageCount: 0,
					retryOnly: true,
					state: "failed",
				},
				isEditing: true,
			}),
		);
		expect(document.querySelector(".ProseMirror")).toBeNull();
		expect(button(en.queuedRetry).disabled).toBe(false);
		expect(button("Cancel").disabled).toBe(false);
	});

	test.each(["turn", "tool"] as const)(
		"ordinary failed %s rows keep edit and mode controls",
		async (queueMode) => {
			const message: BufferMessageSummary = {
				id: "ordinary-failed",
				text: "Editable failure",
				bufferedAt: "now",
				imageCount: 0,
				state: "failed",
				queueMode,
			};
			const edit = mock(() => {});
			const change = mock(async () => true);
			await render(queueRow({ msg: message, onStartEdit: edit, onChangeMode: change }));
			expect(button(en.queuedRetry).disabled).toBe(false);
			expect(button(en.queuedSendUrgently).disabled).toBe(true);
			const toggle = button(
				queueMode === "turn" ? en.queuedSwitchToGuidance : en.queuedSwitchToNextStep,
			);
			expect(toggle.disabled).toBe(false);
			await click(toggle);
			expect(change).toHaveBeenCalledWith(message.id, queueMode === "turn" ? "tool" : "turn");
			await act(async () =>
				button(en.queuedExpandText).dispatchEvent(new Event("dblclick", { bubbles: true })),
			);
			expect(edit).toHaveBeenCalledWith(message);
		},
	);
});

describe("failed queued message retry UI", () => {
	test("failed rows show full reason, input, attachments and explicit retry; queued/legacy rows do not", async () => {
		await render(queueRow());
		expect(document.body.textContent).toContain(en.queuedFailed);
		expect(document.body.textContent).toContain("Provider refused request");
		expect(document.body.textContent).toContain("Original input");
		expect(document.body.textContent).toContain("a.ts:2-2");
		expect(button(en.queuedRetry).disabled).toBe(false);
		for (const state of ["queued", undefined] as const) {
			await render(
				queueRow({
					msg: {
						id: "queue-message",
						text: "Still queued",
						bufferedAt: "now",
						imageCount: 0,
						state,
					},
				}),
			);
			expect(document.body.textContent).toContain("Still queued");
			expect(document.body.textContent).not.toContain(en.queuedFailed);
			expect(document.body.textContent).not.toContain(en.queuedRetry);
		}
	});

	test("missing failure reason gets a visible fallback", async () => {
		await render(
			queueRow({
				msg: {
					id: "queue-message",
					text: "Input",
					bufferedAt: "now",
					imageCount: 0,
					state: "failed",
					error: null,
				},
			}),
		);
		expect(document.body.textContent).toContain(en.queuedFailureUnknown);
	});

	test("POST targets narrator/message once while pending, failure preserves data and resumed=false only says requeued", async () => {
		const originalFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
		const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
		const notice = spyOn(notifications, "show").mockImplementation(() => "notice");
		const requests: { url: string; method: string | undefined }[] = [];
		let respond: ((response: Response) => void) | undefined;
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: { getItem: () => null },
		});
		Object.defineProperty(globalThis, "fetch", {
			configurable: true,
			value: (url: string, init: RequestInit) => {
				requests.push({ url, method: init.method });
				return new Promise<Response>((resolve) => {
					respond = resolve;
				});
			},
		});
		try {
			await render(queueRow());
			const retry = button(en.queuedRetry);
			await act(async () => {
				retry.dispatchEvent(new Event("click", { bubbles: true }));
				retry.dispatchEvent(new Event("click", { bubbles: true }));
				await flush();
			});
			expect(requests).toEqual([
				{ url: "/api/narrators/target-narrator/buffer/queue-message/retry", method: "POST" },
			]);
			expect(retry.disabled).toBe(true);
			await act(async () => {
				respond?.(Response.json({ error: "Retry network failure" }, { status: 503 }));
				await flush();
			});
			expect(retry.disabled).toBe(false);
			expect(document.body.textContent).toContain("Retry network failure");
			expect(document.body.textContent).toContain("Provider refused request");
			expect(document.body.textContent).toContain("Original input");
			expect(document.body.textContent).toContain("a.ts:2-2");
			expect(notice).not.toHaveBeenCalled();
			await click(retry);
			expect(requests).toHaveLength(2);
			await act(async () => {
				respond?.(Response.json({ ok: true, resumed: false }));
				await flush();
			});
			expect(notice).toHaveBeenCalledWith({ color: "blue", message: "Message requeued." });
			expect(document.body.textContent).not.toContain("Retry network failure");
		} finally {
			notice.mockRestore();
			for (const [key, descriptor] of [
				["fetch", originalFetch],
				["localStorage", originalStorage],
			] as const) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});

	test("editing a failed row preserves its reason and draft on save failure without retrying", async () => {
		const retry = mock(async () => ({ ok: true as const, resumed: false }));
		const save = mock(async () => false);
		await render(queueRow({ isEditing: true, onRetry: retry, onSaveEdit: save }));
		await editRange(0, "Original input".length, "Changed draft");
		await editorKey("Enter");
		expect(save).toHaveBeenCalledTimes(1);
		expect(textareaProps().textarea.value).toBe("Changed draft#file:a.ts:2-2");
		expect(document.body.textContent).toContain("Provider refused request");
		expect(retry).not.toHaveBeenCalled();
	});

	test("saving a failed edit does not retry; cancel still removes the same message", async () => {
		const retry = mock(async () => ({ ok: true as const, resumed: false }));
		const cancelEdit = mock(() => {});
		const remove = mock(() => {});
		await render(
			queueRow({
				isEditing: true,
				onRetry: retry,
				onSaveEdit: async () => true,
				onCancelEdit: cancelEdit,
			}),
		);
		await editorKey("Enter");
		expect(cancelEdit).toHaveBeenCalledTimes(1);
		expect(retry).not.toHaveBeenCalled();
		await render(queueRow({ onRetry: retry, onRemove: remove }));
		const menu = document.querySelector(`button[aria-label="${en.queuedActions}"]`);
		if (!menu) throw new Error("Queue menu button missing");
		await click(menu);
		const cancel = Array.from(document.querySelectorAll('[role="menuitem"]')).find(
			(item) => item.textContent === "Cancel",
		);
		if (!cancel) throw new Error("Cancel menu item missing");
		await click(cancel);
		expect(remove).toHaveBeenCalledWith("queue-message");
		expect(retry).not.toHaveBeenCalled();
	});
});

describe("queued reference attachment editor", () => {
	test("collapsed preview shows reference-only attachments", async () => {
		await render(
			<QueuedAttachmentPreview images={[]} textFiles={[]} fileReferences={[reference]} />,
		);
		expect(document.body.textContent).toContain("a.ts:2-2");
	});

	test("queued pure references retain metadata and support occurrence deletion", async () => {
		const payloads: QueuedEditPayload[] = [];
		const cancel = mock(() => {});
		await render(
			<QueuedMessageRow
				msg={{
					id: "queued",
					text: "",
					bufferedAt: "now",
					imageCount: 0,
					fileReferences: [reference, secondReference],
				}}
				index={0}
				isEditing
				onStartEdit={() => {}}
				onCancelEdit={cancel}
				onSaveEdit={async (_message, _text, payload) => {
					payloads.push(payload);
					return false;
				}}
				onRemove={() => {}}
				onRetry={async () => ({ ok: true, resumed: false })}
				cancelBufferLabel="Cancel"
				editLabel="Edit"
				onChangeMode={async () => {}}
				onMove={() => {}}
			/>,
		);
		await click(button(`${en.removeFile}: a.ts`));
		const save = document.querySelector("button .tabler-icon-check")?.closest("button");
		if (!save) throw new Error("Queued save button missing");
		expect(save.disabled).toBe(false);
		await click(save);
		expect(payloads[0].fileReferences).toMatchObject([secondReference]);
		expect(cancel).not.toHaveBeenCalled();
		await click(button(`${en.removeFile}: a.ts`));
		expect(save.disabled).toBe(true);
	});
});

function queuePanel(overrides: Partial<QueuedMessagesPanelProps> = {}) {
	return (
		<QueuedMessagesPanel
			queuedMessages={[]}
			queueExpanded
			editingQueuedId={null}
			setQueueExpanded={() => {}}
			handleDragEndQueued={() => {}}
			handleMoveQueued={() => {}}
			handleChangeMode={async () => {}}
			handleSaveEditQueued={async () => true}
			handleCancelEditQueued={() => {}}
			handleStartEditQueued={() => {}}
			handleRemoveQueued={() => {}}
			handleRetryQueued={async () => ({ ok: true, resumed: false })}
			handleCancelAllQueued={() => {}}
			{...overrides}
		/>
	);
}

describe("urgent dispatch real hook and panel", () => {
	test("another client's explicit edit conflict restores ordinary controls instead of stranding a failed urgent row", async () => {
		const message: BufferMessageSummary = {
			id: "remote-held",
			text: "Ordinary payload",
			imageCount: 0,
			bufferedAt: "now",
		};
		const mode = spyOn(api, "setBufferedMessageMode").mockRejectedValue(
			new ApiError("Another client is editing", 409, { code: "BUFFER_EDIT_CONFLICT" }),
		);
		const remove = spyOn(api, "removeBufferedMessage").mockResolvedValue({ ok: true });
		spyOn(notifications, "show").mockReturnValue("notice");
		function View() {
			const [messages, setMessages] = useState([message]);
			const actions = useQueuedMessageActions({
				narratorId: "narrator",
				queuedMessages: messages,
				setQueuedMessages: setMessages,
				reconcileBufferedMessages: () => {},
				cancelBuffer: () => {},
				composerRef: { current: null },
				handleSendRef: { current: () => {} },
				handleSendWithModeRef: { current: () => {} },
				ctrlEnterQueueModeRef: { current: "tool" },
				t: (key) => i18n.t(key),
			});
			return queuePanel({
				narratorId: "narrator",
				...actions,
				queuedMessages: actions.visibleQueuedMessages,
			});
		}
		await render(<View />);
		await click(button(en.queuedSendUrgently));
		expect(mode).toHaveBeenCalledTimes(1);
		expect(host?.querySelector("[data-urgent-dispatches]")).toBeNull();
		expect(host?.textContent).toContain(message.text);
		expect(button(en.queuedSwitchToGuidance).disabled).toBe(false);
		expect(button(en.queuedSendUrgently).disabled).toBe(false);
		const row = host?.querySelector('[data-queue-message-row="remote-held"]');
		const cancel = row?.querySelector<HTMLButtonElement>(`button[aria-label="${en.cancelBuffer}"]`);
		if (!cancel) throw new Error("Ordinary cancel control missing");
		expect(cancel.disabled).toBe(false);
		await click(cancel);
		expect(remove).toHaveBeenCalledWith("narrator", message.id);
	});
	for (const [language, strings] of [
		["en", en],
		["zh-CN", zh],
	] as const) {
		test(`${language}: sending leaves ordinary counts, ACK removes, timeout retains all attachments for retry`, async () => {
			await i18n.changeLanguage(language);
			const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
			Object.defineProperty(globalThis, "localStorage", {
				configurable: true,
				value: { getItem: () => null },
			});
			spyOn(globalThis, "fetch").mockImplementation(
				Object.assign(async () => new Response(new Blob(["image bytes"], { type: "image/png" })), {
					preconnect: globalThis.fetch.preconnect,
				}),
			);
			const receipt = Promise.withResolvers<{ ok: true; delivered?: boolean }>();
			const mode = spyOn(api, "setBufferedMessageMode").mockReturnValue(receipt.promise);
			const message = {
				id: "urgent",
				text: "Urgent payload",
				bufferedAt: "now",
				imageCount: 2,
				creator: { id: "peer", username: "peer" },
				fileReferences: [reference],
				images: [
					{
						imageId: "one",
						filename: "one.png",
						uploadNarratorId: "owner",
						mediaType: "image/png",
					},
					{
						imageId: "two",
						filename: "two.png",
						uploadNarratorId: "owner",
						mediaType: "image/png",
					},
				],
				textFiles: [{ index: 0, filename: "notes.txt", size: 10 }],
			};
			let setSnapshot: UseQueuedMessageActionsOptions["setQueuedMessages"] = () => {};
			function View() {
				const [messages, setMessages] = useState<BufferMessageSummary[]>([
					message,
					...["ordinary-a", "ordinary-b"].map((id) => ({
						id,
						text: id,
						imageCount: 0,
						bufferedAt: "now",
					})),
				]);
				setSnapshot = setMessages;
				const actions = useQueuedMessageActions({
					narratorId: "queue-owner",
					queuedMessages: messages,
					setQueuedMessages: setMessages,
					reconcileBufferedMessages: () => {},
					cancelBuffer: () => {},
					composerRef: { current: null },
					handleSendRef: { current: () => {} },
					handleSendWithModeRef: { current: () => {} },
					ctrlEnterQueueModeRef: { current: "tool" },
					t: (key) => i18n.t(key),
				});
				return queuePanel({
					narratorId: "queue-owner",
					...actions,
					queuedMessages: actions.visibleQueuedMessages,
				});
			}
			try {
				await render(<View />);
				await click(button(strings.queuedSendUrgently));
				const urgent = host?.querySelector("[data-urgent-dispatches]");
				expect(urgent?.textContent).toContain(strings.queuedUrgentSending);
				expect(urgent?.textContent).toContain("peer");
				expect(urgent?.textContent).toContain("notes.txt");
				expect(urgent?.textContent).toContain("a.ts:2-2");
				expect(urgent?.querySelectorAll("[data-queue-image]")).toHaveLength(2);
				for (const image of ["one.png", "two.png"])
					expect(urgent?.querySelector(`img[alt="${image}"]`)).not.toBeNull();
				for (const action of Array.from(urgent?.querySelectorAll("button") ?? []).filter(
					(node) => node.getAttribute("aria-label") !== strings.queuedExpandText,
				))
					expect(action.disabled).toBe(true);
				expect(host?.querySelector("[data-queue-summary]")?.textContent).toContain(
					i18n.t("queuedCount", { count: 2 }),
				);
				expect(host?.querySelector("[data-queue-summary]")?.textContent).not.toContain(
					strings.queueMode_interrupt,
				);
				await act(async () => {
					receipt.reject(new Error("Timeout"));
					await flush();
				});
				expect(host?.querySelector("[data-urgent-dispatches]")?.textContent).toContain(
					strings.queuedUrgentUndelivered,
				);
				expect(host?.querySelector("[data-urgent-dispatches]")?.textContent).toContain("Timeout");
				expect(button(strings.queuedUrgentRetry).disabled).toBe(false);
				// Legacy ok is not a delivery receipt.
				mode.mockResolvedValueOnce({ ok: true });
				await click(button(strings.queuedUrgentRetry));
				expect(host?.querySelector("[data-urgent-dispatches]")?.textContent).toContain(
					strings.queuedUrgentUnconfirmed,
				);
				expect(host?.querySelectorAll("[data-queue-image]")).toHaveLength(2);
				mode.mockResolvedValueOnce({ ok: true, delivered: true });
				await click(button(strings.queuedUrgentRetry));
				expect(host?.querySelector("[data-urgent-dispatches]")).toBeNull();
				expect(host?.textContent).not.toContain(message.text);
				await act(async () => {
					setSnapshot((previous) => [message, ...previous]);
				});
				expect(host?.textContent).not.toContain(message.text);
			} finally {
				if (storage) Object.defineProperty(globalThis, "localStorage", storage);
				else Reflect.deleteProperty(globalThis, "localStorage");
			}
		});
	}
});

describe("queued edit protection real hook and editor", () => {
	test("failed first admission has explicit retry/exit even after its raw row disappears; exit clears the ghost lock", async () => {
		const message: BufferMessageSummary = {
			id: "lost-admission",
			text: "Original",
			imageCount: 0,
			bufferedAt: "now",
		};
		const begin = spyOn(api, "beginBufferedMessageEdit").mockRejectedValue(
			new Error("network lost"),
		);
		const release = spyOn(api, "releaseBufferedMessageEdit").mockResolvedValue({ ok: true });
		spyOn(notifications, "show").mockReturnValue("notice");
		let actions: ReturnType<typeof useQueuedMessageActions> | undefined;
		let consume: (() => void) | undefined;
		function View() {
			const [messages, setMessages] = useState([message]);
			consume = () => setMessages([]);
			actions = useQueuedMessageActions({
				narratorId: "narrator",
				queuedMessages: messages,
				setQueuedMessages: setMessages,
				reconcileBufferedMessages: () => {},
				cancelBuffer: () => {},
				composerRef: { current: null },
				handleSendRef: { current: () => {} },
				handleSendWithModeRef: { current: () => {} },
				ctrlEnterQueueModeRef: { current: "tool" },
				t: (key) => i18n.t(key),
			});
			return queuePanel({
				narratorId: "narrator",
				...actions,
				queuedMessages: actions.visibleQueuedMessages,
			});
		}
		await render(<View />);
		await act(async () => {
			await actions?.handleStartEditQueued(message);
			consume?.();
		});
		expect(host?.querySelector(".ProseMirror")).toBeNull();
		expect(host?.textContent).toContain("network lost");
		expect(button(en.queuedEditReacquire).disabled).toBe(false);
		expect(actions?.queuedEditLockedId).toBe(message.id);
		await click(button(en.queuedEditDismiss));
		expect(release).toHaveBeenCalledWith("narrator", message.id, begin.mock.calls[0][2]);
		expect(actions?.queuedEditLockedId).toBeUndefined();
		expect(host?.textContent).not.toContain("network lost");
	});
	for (const [language, strings] of [
		["en", en],
		["zh-CN", zh],
	] as const) {
		test(`${language}: failed saves and lost leases retain body, files and editor across WS consumption and reacquisition`, async () => {
			await i18n.changeLanguage(language);
			const message: BufferMessageSummary = {
				id: "protected",
				text: "Original",
				imageCount: 0,
				bufferedAt: "now",
			};
			const begin = spyOn(api, "beginBufferedMessageEdit").mockImplementation(
				async (_n, _m, token) => ({
					ok: true,
					token,
					expiresAt: Date.now() + 120_000,
					leaseMs: 120_000,
					contentRevision: 0,
				}),
			);
			const release = spyOn(api, "releaseBufferedMessageEdit").mockResolvedValue({ ok: true });
			spyOn(api, "getBufferedMessages").mockResolvedValue([message]);
			spyOn(api, "renewBufferedMessageEdit").mockRejectedValue(new Error("offline"));
			spyOn(notifications, "show").mockReturnValue("notice");
			const update = spyOn(api, "updateBufferedMessage")
				.mockRejectedValueOnce(new Error("upload failed"))
				.mockResolvedValue({ ok: true });
			let renew: (() => void) | undefined;
			const nativeInterval = globalThis.setInterval;
			spyOn(globalThis, "setInterval").mockImplementation(((
				handler: () => void,
				delay?: number,
			) => {
				if (delay === 20_000) renew = handler;
				return nativeInterval(handler, delay);
			}) as typeof setInterval);
			let actions: ReturnType<typeof useQueuedMessageActions> | undefined;
			let consume: (() => void) | undefined;
			function View() {
				const [messages, setMessages] = useState([message]);
				consume = () => setMessages([]);
				actions = useQueuedMessageActions({
					narratorId: "narrator",
					queuedMessages: messages,
					setQueuedMessages: setMessages,
					reconcileBufferedMessages: () => {},
					cancelBuffer: () => {},
					composerRef: { current: null },
					handleSendRef: { current: () => {} },
					handleSendWithModeRef: { current: () => {} },
					ctrlEnterQueueModeRef: { current: "tool" },
					t: (key) => i18n.t(key),
				});
				return queuePanel({
					narratorId: "narrator",
					...actions,
					queuedMessages: actions.visibleQueuedMessages,
				});
			}
			await render(<View />);
			await act(async () => {
				await actions?.handleStartEditQueued(message);
				await flush();
			});
			expect(host?.textContent).toContain(strings.queuedEditPaused);
			await editRange(0, "Original".length, "Unsaved body");
			const image = new File(["gif"], "draft.gif", { type: "image/gif" });
			const textFile = new File(["content"], "draft.txt", { type: "text/plain" });
			await act(async () => {
				const { textarea, props } = textareaProps();
				props.onPaste?.({
					currentTarget: textarea,
					clipboardData: {
						items: [image, textFile].map((file) => ({
							kind: "file",
							type: file.type,
							getAsFile: () => file,
						})),
					},
					preventDefault() {},
				} as unknown as Parameters<NonNullable<typeof props.onPaste>>[0]);
				await flush();
			});
			const editorBefore = textareaProps().textarea;
			await editorKey("Enter");
			expect(update).toHaveBeenCalledTimes(1);
			expect(actions?.editingQueuedId).toBe("protected");
			expect(host?.textContent).toContain(strings.queuedEditPaused);
			expect(host?.textContent).toContain("draft.txt");
			expect(release).not.toHaveBeenCalled();
			await act(async () => {
				if (!renew || !consume) throw new Error("Editor not initialized");
				renew();
				await flush();
				consume();
			});
			expect(host?.textContent).toContain(strings.queuedEditProtectionLost);
			expect(host?.textContent).not.toContain(strings.queuedEditPaused);
			expect(textareaProps().textarea).toBe(editorBefore);
			expect(textareaProps().textarea.value).toBe("Unsaved body");
			expect(host?.querySelector('img[alt="draft.gif"]')).not.toBeNull();
			expect(host?.textContent).toContain("draft.txt");
			await editorKey("Enter");
			expect(update).toHaveBeenCalledTimes(1);
			await click(button(strings.queuedEditReacquire));
			expect(begin).toHaveBeenCalledTimes(2);
			expect(begin.mock.calls[1][2]).toBe(begin.mock.calls[0][2]);
			expect(textareaProps().textarea).toBe(editorBefore);
			expect(host?.textContent).toContain(strings.queuedEditPaused);
			await editorKey("Enter");
			expect(update).toHaveBeenCalledTimes(2);
			expect(update.mock.calls[1][3]?.newImages).toEqual([image]);
			expect(update.mock.calls[1][3]?.newTextFiles).toEqual([textFile]);
			expect(update.mock.calls[1][4]).toBe(begin.mock.calls[0][2]);
			expect(host?.querySelector(".ProseMirror")).toBeNull();
			expect(release).toHaveBeenCalledWith("narrator", "protected", begin.mock.calls[0][2]);
		});
	}
});

describe("revision-aware queued editor protection", () => {
	for (const [language, strings] of [
		["en", en],
		["zh-CN", zh],
	] as const) {
		for (const trigger of ["reacquire", "save"] as const) {
			test(`${language}: stale ${trigger} retains draft/files, disables all queue mutations and requires explicit reopening`, async () => {
				await i18n.changeLanguage(language);
				const message: BufferMessageSummary = {
					id: "reviewed",
					text: "Original",
					imageCount: 0,
					bufferedAt: "now",
				};
				const other: BufferMessageSummary = {
					...message,
					id: "other",
					text: "Other queued message",
					state: "failed",
					error: "Retryable error",
				};
				const admission =
					Promise.withResolvers<Awaited<ReturnType<typeof api.beginBufferedMessageEdit>>>();
				const begin = spyOn(api, "beginBufferedMessageEdit")
					.mockReturnValueOnce(admission.promise)
					.mockImplementation(async (_n, _m, token) => ({
						ok: true,
						token,
						expiresAt: Date.now() + 120_000,
						leaseMs: 120_000,
						contentRevision: 11,
					}));
				spyOn(api, "releaseBufferedMessageEdit").mockResolvedValue({ ok: true });
				const latest = spyOn(api, "getBufferedMessages").mockResolvedValue([message, other]);
				spyOn(api, "renewBufferedMessageEdit").mockRejectedValue(new Error("lease lost"));
				const update = spyOn(api, "updateBufferedMessage").mockResolvedValue({ ok: true });
				const mode = spyOn(api, "setBufferedMessageMode").mockResolvedValue({
					ok: true,
					delivered: true,
				});
				spyOn(notifications, "show").mockReturnValue("notice");
				let renew: (() => void) | undefined;
				const nativeInterval = globalThis.setInterval;
				spyOn(globalThis, "setInterval").mockImplementation(((
					handler: () => void,
					delay?: number,
				) => {
					if (delay === 20_000) renew = handler;
					return nativeInterval(handler, delay);
				}) as typeof setInterval);
				let actions: ReturnType<typeof useQueuedMessageActions> | undefined;
				let snapshot: UseQueuedMessageActionsOptions["setQueuedMessages"] | undefined;
				function View() {
					const [messages, setMessages] = useState([message, other]);
					snapshot = setMessages;
					actions = useQueuedMessageActions({
						narratorId: "narrator",
						queuedMessages: messages,
						setQueuedMessages: setMessages,
						reconcileBufferedMessages: () => {},
						cancelBuffer: () => {},
						composerRef: { current: null },
						handleSendRef: { current: () => {} },
						handleSendWithModeRef: { current: () => {} },
						ctrlEnterQueueModeRef: { current: "tool" },
						t: (key) => i18n.t(key),
					});
					return queuePanel({
						narratorId: "narrator",
						...actions,
						queuedMessages: actions.visibleQueuedMessages,
					});
				}
				await render(<View />);
				let pending: Promise<void> | undefined;
				await act(async () => {
					pending = actions?.handleStartEditQueued(message);
				});
				expect(host?.querySelector(".ProseMirror")).toBeNull();
				const expectOtherLocked = () => {
					const row = host?.querySelector('[data-queue-message-row="other"]');
					if (!row) throw new Error("Other row missing");
					for (const control of Array.from(row.querySelectorAll<HTMLButtonElement>("button"))) {
						if (control.getAttribute("aria-label") !== strings.queuedExpandText)
							expect(control.disabled).toBe(true);
					}
				};
				expectOtherLocked();
				await act(async () => {
					admission.resolve({
						ok: true,
						token: begin.mock.calls[0][2],
						expiresAt: Date.now() + 120_000,
						leaseMs: 120_000,
						contentRevision: 7,
					});
					await pending;
					await flush();
				});
				expectOtherLocked();
				await click(button(strings.queuedSendUrgently));
				expect(mode).not.toHaveBeenCalled();
				await editRange(0, "Original".length, "My unsaved draft");
				const image = new File(["gif"], "revision-draft.gif", { type: "image/gif" });
				const textFile = new File(["notes"], "revision-draft.txt", { type: "text/plain" });
				await act(async () => {
					const { textarea, props } = textareaProps();
					props.onPaste?.({
						currentTarget: textarea,
						clipboardData: {
							items: [image, textFile].map((file) => ({
								kind: "file",
								type: file.type,
								getAsFile: () => file,
							})),
						},
						preventDefault() {},
					} as unknown as Parameters<NonNullable<typeof props.onPaste>>[0]);
					await flush();
				});
				const editorBefore = textareaProps().textarea;
				const newer = { ...message, text: "New content from collaborator" };
				latest.mockResolvedValue([newer, other]);
				const stale = new ApiError("changed", 409, { code: "BUFFER_EDIT_STALE" });
				if (trigger === "reacquire") {
					await act(async () => {
						renew?.();
						await flush();
					});
					begin.mockRejectedValueOnce(stale);
					await click(button(strings.queuedEditReacquire));
					expect(begin.mock.calls[1][3]).toBe(7);
				} else {
					update.mockRejectedValueOnce(stale);
					await editorKey("Enter");
					expect(update.mock.calls[0][3]?.newImages).toEqual([image]);
					expect(update.mock.calls[0][3]?.newTextFiles).toEqual([textFile]);
				}
				await act(async () => {
					snapshot?.([]);
				});
				expect(host?.textContent).toContain(strings.queuedEditStale);
				expect(host?.textContent).not.toContain(strings.queuedEditPaused);
				expect(textareaProps().textarea).toBe(editorBefore);
				expect(textareaProps().textarea.value).toBe("My unsaved draft");
				expect(host?.querySelector('img[alt="revision-draft.gif"]')).not.toBeNull();
				expect(host?.textContent).toContain("revision-draft.txt");
				expect(button(strings.queuedEditReacquire).disabled).toBe(true);
				const begins = begin.mock.calls.length;
				const saves = update.mock.calls.length;
				await click(button(strings.queuedEditReacquire));
				await editorKey("Enter");
				expect(begin).toHaveBeenCalledTimes(begins);
				expect(update).toHaveBeenCalledTimes(saves);
				await act(async () => {
					snapshot?.([newer, other]);
				});
				await click(button(strings.queuedEditDismiss));
				expect(host?.querySelector(".ProseMirror")).toBeNull();
				expect(host?.textContent).toContain(newer.text);
				await act(async () => {
					await actions?.handleStartEditQueued(newer);
					await flush();
				});
				expect(begin.mock.calls.at(-1)?.[3]).toBeUndefined();
				expect(textareaProps().textarea.value).toBe(newer.text);
			});
		}
	}
});

describe("real queued panel composition", () => {
	for (const change of [
		"cancel head",
		"consume head",
		"split segment",
		"merge segments",
		"change edited mode",
		"move ordinary head",
		"drag ordinary head",
		"collapsed single grows while editing",
	] as const) {
		test(`unsaved body, new attachments and undo survive ${change}`, async () => {
			let messages: QueuedMessagesPanelProps["queuedMessages"] = [
				{ id: "head", text: "Head", queueMode: "turn", imageCount: 0, bufferedAt: "now" },
				{ id: "edited", text: "Original", queueMode: "turn", imageCount: 0, bufferedAt: "now" },
				{ id: "tail", text: "Tail", queueMode: "turn", imageCount: 0, bufferedAt: "now" },
			];
			if (change === "merge segments") messages[0].queueMode = "tool";
			const collapsedSingle = change === "collapsed single grows while editing";
			if (collapsedSingle) messages = [messages[1]];
			let editingQueuedId: string | null = "edited";
			const setQueueExpanded = mock((_expanded: boolean) => {});
			const save = mock(
				async (
					_msg: unknown,
					_text: string,
					_payload: Parameters<QueuedMessagesPanelProps["handleSaveEditQueued"]>[2],
				) => false,
			);
			const view = () =>
				queuePanel({
					queuedMessages: messages,
					editingQueuedId,
					queueExpanded: !collapsedSingle,
					setQueueExpanded,
					handleSaveEditQueued: save,
					handleRemoveQueued: (id) => {
						messages = messages.filter((message) => message.id !== id);
					},
					handleMoveQueued: (id, direction) => {
						const index = messages.findIndex((message) => message.id === id);
						const nextIndex = index + direction;
						if (index < 0 || nextIndex < 0 || nextIndex >= messages.length) return;
						messages = [...messages];
						[messages[index], messages[nextIndex]] = [messages[nextIndex], messages[index]];
					},
				});
			await render(view());
			await editRange(0, "Original".length, "Unsaved body");
			const image = new File(["gif"], "draft.gif", { type: "image/gif" });
			const textFile = new File(["draft content"], "draft.txt", { type: "text/plain" });
			await act(async () => {
				const { textarea, props } = textareaProps();
				props.onPaste?.({
					currentTarget: textarea,
					clipboardData: {
						items: [image, textFile].map((file) => ({
							kind: "file",
							type: file.type,
							getAsFile: () => file,
						})),
					},
					preventDefault() {},
				} as unknown as Parameters<NonNullable<typeof props.onPaste>>[0]);
				await flush();
			});
			const textareaBefore = textareaProps().textarea;
			if (change === "cancel head" || change === "move ordinary head") {
				// Local mutations are disabled by the session-wide edit hold. A late
				// authoritative snapshot must nevertheless preserve the keyed draft.
				const menu = host?.querySelector<HTMLButtonElement>(
					`[data-queue-message-row="head"] button[aria-label="${en.queuedActions}"]`,
				);
				expect(menu?.disabled).toBe(true);
				messages =
					change === "cancel head" ? messages.slice(1) : [messages[1], messages[0], messages[2]];
			} else if (collapsedSingle) {
				messages = [
					...messages,
					{ id: "new", text: "New arrival", queueMode: "turn", imageCount: 0, bufferedAt: "later" },
				];
			} else if (change === "consume head") {
				messages = messages.slice(1);
			} else if (change === "drag ordinary head") {
				// The parent applies a drag's resulting authoritative queue order.
				messages = [messages[1], messages[2], messages[0]];
			} else if (change === "change edited mode") {
				messages = messages.map((message) =>
					message.id === "edited" ? { ...message, queueMode: "interrupt" } : message,
				);
			} else {
				messages = messages.map((message) =>
					message.id === "head"
						? { ...message, queueMode: change === "split segment" ? "tool" : "turn" }
						: message,
				);
			}
			// A buffer_set also replaces summary objects; this must not re-seed drafts.
			messages = messages.map((message) => ({ ...message }));
			await render(view());
			expect(host?.querySelector(".ProseMirror")).not.toBeNull();
			expect(textareaProps().textarea.value).toBe("Unsaved body");
			expect(textareaProps().textarea).toBe(textareaBefore);
			expect(host?.querySelector('img[alt="draft.gif"]')).not.toBeNull();
			expect(host?.textContent).toContain("draft.txt");
			await editorKey("Enter");
			expect(save).toHaveBeenCalledTimes(1);
			// Attachments inserted after the body keep their position as placeholders.
			expect(save.mock.calls[0][1]).toBe("Unsaved body[image #1: draft.gif][file #1: draft.txt]");
			expect(save.mock.calls[0][2].newImages).toEqual([image]);
			expect(save.mock.calls[0][2].newTextFiles).toEqual([textFile]);
			// Attachments and text now share native history: first undo removes the
			// single multi-file insertion, second undo restores the text transaction.
			await editorKey("z", true);
			expect(textareaProps().textarea.value).toBe("Unsaved body");
			expect(host?.querySelector('img[alt="draft.gif"]')).toBeNull();
			await editorKey("z", true);
			expect(textareaProps().textarea.value).toBe("Original");
			if (collapsedSingle) {
				const toggle = host?.querySelector<HTMLButtonElement>("[data-queue-summary] button");
				if (!toggle) throw new Error("Queue visibility toggle missing");
				// Editing pins the list open and disables manual collapse until editing ends.
				expect(toggle.getAttribute("aria-expanded")).toBe("true");
				expect(toggle.disabled).toBe(true);
				await click(toggle);
				expect(setQueueExpanded).not.toHaveBeenCalled();
				expect(textareaProps().textarea).toBe(textareaBefore);
				editingQueuedId = null;
				await render(view());
				// Once editing ends, the unchanged user's collapsed preference takes effect.
				expect(host?.querySelector(".ProseMirror")).toBeNull();
				expect(toggle.getAttribute("aria-expanded")).toBe("false");
				expect(toggle.disabled).toBe(false);
				expect(host?.textContent).not.toContain("New arrival");
				expect(setQueueExpanded).not.toHaveBeenCalled();
			}
		});
	}
	test("two-line message preview expands by pointer and keyboard without losing text", async () => {
		const fullText = "First line\nSecond line\nThird line\nFourth line";
		await render(
			queueRow({ msg: { id: "long", text: fullText, imageCount: 0, bufferedAt: "now" } }),
		);
		const preview = document.querySelector<HTMLButtonElement>(
			`button[aria-label="${en.queuedExpandText}"]`,
		);
		if (!preview) throw new Error("Expandable message preview missing");
		expect(preview.getAttribute("aria-expanded")).toBe("false");
		expect(preview.getAttribute("data-line-clamp")).toBe("true");
		await click(preview);
		expect(preview.getAttribute("aria-expanded")).toBe("true");
		expect(preview.hasAttribute("data-line-clamp")).toBe(false);
		expect(preview.textContent).toBe(fullText);
		for (const key of ["Enter", " "]) {
			await act(async () => {
				const event = new Event("keydown", { bubbles: true, cancelable: true });
				Object.defineProperty(event, "key", { value: key });
				preview.dispatchEvent(event);
			});
			expect(preview.getAttribute("aria-expanded")).toBe(key === "Enter" ? "false" : "true");
		}
		expect(preview.getAttribute("aria-expanded")).toBe("true");
		expect(preview.getAttribute("aria-label")).toBe(en.queuedCollapseText);
	});

	test("guidance modes have distinct borders and labels; only ordinary edit has a drag handle", async () => {
		for (const [mode, color] of [
			["turn", "default-border"],
			["tool", "indigo-4"],
			["interrupt", "orange-5"],
		] as const) {
			const msg = { id: mode, queueMode: mode, text: "Message", imageCount: 0, bufferedAt: "now" };
			await render(queuePanel({ queuedMessages: [msg] }));
			const body = host?.querySelector(`[data-queue-mode="${mode}"]`);
			expect(body?.getAttribute("style")).toContain(`var(--mantine-color-${color})`);
			expect(host?.textContent).toContain(
				mode === "interrupt" ? en.queuedUrgentUndelivered : en[`queueMode_${mode}`],
			);
			if (mode === "interrupt") expect(host?.textContent).not.toContain(en.queueMode_interrupt);
			await render(queueRow({ msg, isEditing: true }));
			expect(host?.querySelector("[data-queue-drag-handle]") !== null).toBe(mode === "turn");
		}
	});
	test("mixed guidance preserves FIFO and only consecutive modes share headings", async () => {
		const modes = ["tool", "interrupt", "tool", "tool", "turn"] as const;
		await render(
			queuePanel({
				queuedMessages: modes.map((queueMode, index) => ({
					id: `fifo-${index}`,
					text: `FIFO message ${index}`,
					queueMode,
					bufferedAt: "now",
					imageCount: 0,
				})),
			}),
		);
		const content = host?.textContent ?? "";
		// Urgent messages are outside the ordinary queue. Remaining guidance keeps FIFO.
		for (const [before, after] of [
			[0, 2],
			[2, 3],
			[3, 4],
		]) {
			expect(content.indexOf(`FIFO message ${before}`)).toBeLessThan(
				content.indexOf(`FIFO message ${after}`),
			);
		}
		expect(host?.querySelector("[data-urgent-dispatches]")?.textContent).toContain(
			"FIFO message 1",
		);
		expect(host?.querySelector("[data-queue-summary]")?.textContent).not.toContain(
			en.queueMode_interrupt,
		);
		// Counts and headings contain only turn/tool modes.
		const headings = Array.from(host?.querySelectorAll("p") ?? []).filter((node) =>
			[en.queueMode_tool, en.queueMode_interrupt, en.queueMode_turn].includes(
				node.textContent ?? "",
			),
		);
		expect(headings.map((node) => node.textContent)).toEqual([
			en.queueMode_tool,
			en.queueMode_turn,
		]);
	});

	test("single message has no duplicate summary and clear lives in its row menu", async () => {
		const clear = mock(() => {});
		await render(
			queuePanel({
				queueExpanded: false,
				handleCancelAllQueued: clear,
				queuedMessages: [
					{ id: "only", text: "Only message", queueMode: "tool", imageCount: 0, bufferedAt: "now" },
				],
			}),
		);
		expect(host?.querySelector("[data-queue-summary]")).toBeNull();
		expect(host?.textContent).toContain("Only message");
		expect((host?.textContent ?? "").split(en.queueMode_tool)).toHaveLength(2);
		const menu = document.querySelector(`button[aria-label="${en.queuedActions}"]`);
		if (!menu) throw new Error("Row menu missing");
		await click(menu);
		const clearItem = Array.from(document.querySelectorAll('[role="menuitem"]')).find(
			(node) => node.textContent === en.clearAllQueued,
		);
		if (!clearItem) throw new Error("Single-row clear action missing");
		await click(clearItem);
		expect(clear).toHaveBeenCalledTimes(1);
	});
});
