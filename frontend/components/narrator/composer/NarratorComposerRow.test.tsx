import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import i18next, { type i18n } from "i18next";
import { parseHTML } from "linkedom";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider, initReactI18next } from "react-i18next";
import enCommon from "../../../locales/en/common.json";
import enNarrator from "../../../locales/en/narrator.json";
import zhCommon from "../../../locales/zh-CN/common.json";
import zhNarrator from "../../../locales/zh-CN/narrator.json";
import type { NarratorComposerRowProps } from "./NarratorComposerRow";

mock.module("./NarratorComposer", () => ({
	NarratorComposer: (props: {
		ref?: unknown;
		narratorId?: string;
		controls?: import("react").ReactNode;
		actions?: import("react").ReactNode;
	}) => (
		<div data-testid="composer-input" data-narrator-id={props.narratorId}>
			{props.controls}
			{props.actions}
		</div>
	),
}));

const { NarratorComposerRow } = await import("./NarratorComposerRow");

let root: Root;
let host: HTMLElement;
let instance: i18n;
const previousGlobals = new Map<string, PropertyDescriptor | undefined>();

function baseProps(overrides: Partial<NarratorComposerRowProps> = {}): NarratorComposerRowProps {
	const noop = () => {};
	return {
		fileInputRef: createRef(),
		composerRef: createRef(),
		sendingRef: { current: false },
		appendInputRef: undefined,
		narratorId: "sub-1",
		isActive: true,
		composerHasText: false,
		composerHasAttachments: false,
		setComposerHasText: noop,
		effectiveFocusIndex: null,
		enterQueueMode: "turn",
		ctrlEnterQueueMode: "tool",
		onFileInputChange: noop,
		onComposerPasteImages: noop,
		onSendWithMode: noop,
		onSend: noop,
		onRetry: noop,
		onContinue: noop,
		queuedMessagesCount: 0,
		showCompactQueueChoice: false,
		canCutInLine: true,
		hasCutInMessage: false,
		canRetryLastUserMessage: false,
		canContinueNarrator: false,
		retryRecoveryAllowsInterrupt: true,
		editingMessageState: null,
		isSending: false,
		interruptMutationPending: false,
		interruptProgress: 0,
		queueHoldProgress: 0,
		startInterruptPress: noop,
		handleInterruptMouseUp: noop,
		clearInterruptTimer: noop,
		startQueueHold: noop,
		handleQueuePointerUp: noop,
		cancelQueueHold: noop,
		handleQueueClick: noop,
		onUpdateEnterQueueMode: noop,
		onUpdateCtrlEnterQueueMode: noop,
		...overrides,
	};
}

beforeEach(async () => {
	const { window } = parseHTML("<!doctype html><html><head></head><body></body></html>");
	for (const [key, value] of Object.entries({
		window,
		document: window.document,
		navigator: window.navigator,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Node: window.Node,
		Event: window.Event,
		requestAnimationFrame: (callback: FrameRequestCallback): number => {
			queueMicrotask(() => callback(performance.now()));
			return 1;
		},
		cancelAnimationFrame: (): void => {},
		matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
		getComputedStyle: (): Partial<CSSStyleDeclaration> => ({
			getPropertyValue: () => "0px",
			direction: "ltr",
			boxSizing: "border-box",
		}),
		IS_REACT_ACT_ENVIRONMENT: true,
	})) {
		previousGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	instance = i18next.createInstance();
	await instance.use(initReactI18next).init({
		lng: "en",
		// Use production resources: inventing narrator.send here hid the namespace regression.
		resources: {
			en: { narrator: enNarrator, common: enCommon },
			"zh-CN": { narrator: zhNarrator, common: zhCommon },
		},
		react: { useSuspense: false },
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	for (const [key, descriptor] of previousGlobals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	previousGlobals.clear();
});

async function renderRow(props: NarratorComposerRowProps) {
	await act(async () => {
		root.render(
			<I18nextProvider i18n={instance}>
				<MantineProvider>
					<NarratorComposerRow {...props} />
				</MantineProvider>
			</I18nextProvider>,
		);
	});
}

describe("NarratorComposerRow idle send label", () => {
	for (const mode of ["turn", "tool", "interrupt"] as const) {
		for (const canCutInLine of [false, true]) {
			test(`idle input shows Send for ${mode} preference, cut-in=${canCutInLine}`, async () => {
				const send = mock(() => {});
				const queueClick = mock(() => {});
				await renderRow(
					baseProps({
						isActive: false,
						composerHasText: true,
						enterQueueMode: mode,
						canCutInLine,
						onSend: send,
						handleQueueClick: queueClick,
					}),
				);
				const button = Array.from(host.querySelectorAll("button")).find(
					(element) => element.textContent?.trim() === enCommon.send,
				);
				expect(button).toBeDefined();
				expect(host.textContent).not.toContain(enNarrator[`queueMode_${mode}`]);
				await act(async () => button?.dispatchEvent(new Event("click", { bubbles: true })));
				expect(canCutInLine ? queueClick : send).toHaveBeenCalledTimes(1);
			});
		}
	}

	test("finishing work changes the primary label from the queue mode to Send", async () => {
		await renderRow(baseProps({ isActive: true, composerHasText: true }));
		expect(host.textContent).toContain(enNarrator.queueMode_turn);
		await renderRow(baseProps({ isActive: false, composerHasText: true, canCutInLine: false }));
		expect(host.textContent).toContain(enCommon.send);
		expect(host.textContent).not.toContain(enNarrator.queueMode_turn);
	});

	test("idle attachment-only input shows Send, including background compaction", async () => {
		for (const compacting of [false, true]) {
			await renderRow(
				baseProps({
					isActive: false,
					composerHasAttachments: true,
					canCutInLine: false,
					showCompactQueueChoice: compacting,
				}),
			);
			const button = Array.from(host.querySelectorAll("button")).find(
				(element) => element.textContent?.trim() === enCommon.send,
			);
			expect(button).toBeDefined();
			expect(button?.disabled).toBe(false);
		}
	});
});

describe("idle action intrinsic envelope semantics", () => {
	for (const { language, common, narrator } of [
		{ language: "en", common: enCommon, narrator: enNarrator },
		{ language: "zh-CN", common: zhCommon, narrator: zhNarrator },
	]) {
		test(`${language}: hidden public candidates do not change disabled state, DOM label or handlers`, async () => {
			await act(async () => {
				await instance.changeLanguage(language);
			});
			const send = mock(() => {});
			const retry = mock(() => {});
			const proceed = mock(() => {});
			const props = baseProps({
				isActive: false,
				canCutInLine: false,
				onSend: send,
				onRetry: retry,
				onContinue: proceed,
			});
			await renderRow(props);
			const label = host.querySelector("[data-stable-action-label]");
			expect(label?.textContent).toBe(common.send);
			expect(
				[...(label?.querySelectorAll("[data-label]") ?? [])].map((node) =>
					node.getAttribute("data-label"),
				),
			).toEqual([common.send, narrator.retry, narrator.continue]);
			for (const candidate of label?.querySelectorAll("[data-label]") ?? []) {
				expect(candidate.textContent).toBe("");
				expect(candidate.getAttribute("aria-hidden")).toBe("true");
			}
			expect(label?.closest("button")?.disabled).toBe(true);
			await renderRow({ ...props, canRetryLastUserMessage: true });
			const retryButton = host.querySelector("[data-stable-action-label]")?.closest("button");
			expect(retryButton?.textContent).toBe(narrator.retry);
			await act(async () => retryButton?.click());
			expect(retry).toHaveBeenCalledTimes(1);
			await renderRow({ ...props, canContinueNarrator: true });
			const continueButton = host.querySelector("[data-stable-action-label]")?.closest("button");
			expect(continueButton?.textContent).toBe(narrator.continue);
			await act(async () => continueButton?.click());
			expect(proceed).toHaveBeenCalledTimes(1);
			expect(send).not.toHaveBeenCalled();
			await renderRow({ ...props, isActive: true, composerHasText: true });
			expect(host.querySelector("[data-stable-action-label]")).toBeNull();
		});
	}
});

describe("NarratorComposerRow production language resources", () => {
	for (const { language, common, narrator } of [
		{ language: "en", common: enCommon, narrator: enNarrator },
		{ language: "zh-CN", common: zhCommon, narrator: zhNarrator },
	]) {
		test(`${language}: idle Send and active queue modes use the correct namespaces`, async () => {
			await act(async () => {
				await instance.changeLanguage(language);
			});
			for (const mode of ["turn", "tool", "interrupt"] as const) {
				await renderRow(
					baseProps({
						isActive: false,
						composerHasText: true,
						canCutInLine: false,
						enterQueueMode: mode,
					}),
				);
				expect(
					Array.from(host.querySelectorAll("button")).some(
						(button) => button.textContent?.trim() === common.send,
					),
				).toBe(true);
				await renderRow(
					baseProps({
						isActive: true,
						composerHasText: true,
						canCutInLine: true,
						enterQueueMode: mode,
					}),
				);
				expect(
					Array.from(host.querySelectorAll("button")).some(
						(button) => button.textContent?.trim() === narrator[`queueMode_${mode}`],
					),
				).toBe(true);
			}
		});

		test(`${language}: idle attachment/compaction sends are localized`, async () => {
			await act(async () => {
				await instance.changeLanguage(language);
			});
			await renderRow(
				baseProps({
					isActive: false,
					composerHasAttachments: true,
					canCutInLine: false,
					showCompactQueueChoice: true,
					queuedMessagesCount: 3,
				}),
			);
			expect(
				Array.from(host.querySelectorAll("button")).some(
					(button) => button.textContent?.trim() === common.send,
				),
			).toBe(true);
		});
	}

	test("switching languages updates the idle label without sending or remounting its button", async () => {
		const send = mock(() => {});
		const props = baseProps({
			isActive: false,
			composerHasText: true,
			canCutInLine: false,
			onSend: send,
		});
		await renderRow(props);
		const findSend = (label: string) =>
			Array.from(host.querySelectorAll("button")).find(
				(button) => button.textContent?.trim() === label,
			);
		const original = findSend(enCommon.send);
		expect(original).toBeDefined();
		await act(async () => {
			await instance.changeLanguage("zh-CN");
		});
		expect(findSend(zhCommon.send)).toBe(original);
		await act(async () => {
			await instance.changeLanguage("en");
		});
		expect(findSend(enCommon.send)).toBe(original);
		expect(send).not.toHaveBeenCalled();
	});
});

describe("NarratorComposerRow active actions", () => {
	test("an active session keeps the same editor when switching from Stop to queue", async () => {
		const queueClick = mock(() => {});
		const props = baseProps({ isActive: true, handleQueueClick: queueClick });
		await renderRow(props);
		const editor = host.querySelector("[data-testid='composer-input']");
		expect(editor).not.toBeNull();
		expect(host.textContent).toContain(enNarrator.interrupt);

		for (const draft of [{ composerHasText: true }, { composerHasAttachments: true }]) {
			await renderRow({ ...props, ...draft });
			expect(host.querySelector("[data-testid='composer-input']")).toBe(editor);
			const button = Array.from(host.querySelectorAll("button")).find(
				(element) => element.textContent?.trim() === enNarrator.queueMode_turn,
			);
			expect(button?.disabled).toBe(false);
			await act(async () => button?.click());
		}
		expect(queueClick).toHaveBeenCalledTimes(2);
	});

	for (const hasText of [false, true]) {
		test(`send menu has three fixed actions with draft=${hasText}, shortcuts stay separate`, async () => {
			const send = mock(() => {});
			const configure = mock(() => {});
			await renderRow(
				baseProps({
					composerHasText: hasText,
					onSendWithMode: send,
					onUpdateEnterQueueMode: configure,
				}),
			);
			const trigger = document.querySelector(`button[aria-label="${enNarrator.sendOptions}"]`);
			if (!trigger) throw new Error("Send menu missing");
			await act(async () => trigger.dispatchEvent(new Event("click", { bubbles: true })));
			const items = () => Array.from(document.querySelectorAll('[role="menuitem"]'));
			expect(
				items().filter((item) =>
					[
						enNarrator.queueMode_turn,
						enNarrator.queueMode_tool,
						enNarrator.queueMode_interrupt,
					].some((label) => item.textContent?.startsWith(label)),
				),
			).toHaveLength(3);
			expect(document.body.textContent).not.toContain(enNarrator.enterKeySection);
			const shortcuts = items().find((item) => item.textContent === enNarrator.sendKeySettings);
			if (!shortcuts) throw new Error("Shortcut settings missing");
			await act(async () => shortcuts.dispatchEvent(new Event("click", { bubbles: true })));
			expect(document.body.textContent).toContain(enNarrator.enterKeySection);
			expect(document.body.textContent).toContain(enNarrator.ctrlEnterKeySection);
			expect(send).not.toHaveBeenCalled();
			expect(configure).not.toHaveBeenCalled();
			const back = items().find((item) => item.textContent === enNarrator.sendCurrentInputSection);
			if (!back) throw new Error("Back to send actions missing");
			await act(async () => back.dispatchEvent(new Event("click", { bubbles: true })));
			const guidance = items().find((item) =>
				item.textContent?.startsWith(enNarrator.queueMode_tool),
			);
			if (!guidance) throw new Error("Guidance action missing");
			await act(async () => guidance.dispatchEvent(new Event("click", { bubbles: true })));
			expect(send).toHaveBeenCalledWith("tool");
			expect(configure).not.toHaveBeenCalled();
		});
	}

	test("primary action uses custom Enter mode and compaction retains wait/run choices", async () => {
		await renderRow(baseProps({ composerHasText: true, enterQueueMode: "tool" }));
		expect(host.textContent).toContain(enNarrator.queueMode_tool);
		await renderRow(
			baseProps({ composerHasText: true, showCompactQueueChoice: true, canCutInLine: false }),
		);
		const trigger = document.querySelector(`button[aria-label="${enNarrator.sendOptions}"]`);
		if (!trigger) throw new Error("Send menu missing");
		await act(async () => trigger.dispatchEvent(new Event("click", { bubbles: true })));
		expect(document.body.textContent).toContain(enNarrator.compactQueueMode_wait);
		expect(document.body.textContent).toContain(enNarrator.compactQueueMode_now);
		expect(document.body.textContent).not.toContain(enNarrator.queueMode_tool_desc);
	});
});
