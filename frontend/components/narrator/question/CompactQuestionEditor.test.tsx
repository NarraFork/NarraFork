import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { createInstance } from "i18next";
import { parseHTML } from "linkedom";
import { act, type ComponentProps } from "react";
import type { Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import narrator from "../../../locales/zh-CN/narrator.json";
import { enterOwnedByTarget, keepEnterAfterSubmit } from "../interaction/enter-ownership";
import type { Question } from "./ask-user-question-utils";
import { repeatsPreviousStep } from "./compact-question-helpers";
import { CompactQuestionEditor, isCompactQuestion } from "./CompactQuestionEditor";
import { SessionAttentionContext } from "./session-attention-context";

const i18n = createInstance();
await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { narrator } }, initImmediate: false });
const simple: Question = {
	id: "q1",
	header: "PR",
	description: "是否合并 PR #1056？",
	options: [{ header: "合并" }, { header: "暂不" }],
};
const second: Question = {
	id: "q2",
	header: "缓存选哪种？",
	options: [{ header: "Redis" }, { header: "内存" }],
};
type Props = ComponentProps<typeof CompactQuestionEditor>;
let root: Root;
let restore: () => void;
const setExpanded = mock(() => {});
const onSubmit = mock<Props["onSubmit"]>(() => {});
const onRadioChange = mock<Props["onRadioChange"]>(() => {});
const onCurrentId = mock<Props["onCurrentId"]>(() => {});
const onCheckboxChange = mock<Props["onCheckboxChange"]>(() => {});

beforeEach(async () => {
	keepEnterAfterSubmit(0);
	for (const fn of [setExpanded, onSubmit, onRadioChange, onCurrentId, onCheckboxChange])
		fn.mockClear();
	const { window } = parseHTML("<html><body><main></main></body></html>");
	const saved = new Map<string, PropertyDescriptor | undefined>();
	for (const [key, value] of Object.entries({
		window,
		document: window.document,
		HTMLTextAreaElement: window.HTMLTextAreaElement,
		IS_REACT_ACT_ENVIRONMENT: true,
	})) {
		saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
	}
	restore = () => {
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	};
	// React probes for native input events once, at module load.
	Object.defineProperty(window.document, "oninput", { configurable: true, value: null });
	const { createRoot } = await import("react-dom/client");
	root = createRoot(document.querySelector("main")!);
});

afterEach(async () => {
	await act(async () => root.unmount());
	restore();
});

async function render(props: Partial<Props> = {}) {
	await act(async () =>
		root.render(
			<I18nextProvider i18n={i18n}>
				<SessionAttentionContext.Provider
					value={{
						surface: "bar",
						expanded: false,
						setExpanded,
						markEditing() {},
						onUncertain() {},
					}}
				>
					<CompactQuestionEditor
						questions={[simple]}
						currentId="q1"
						selections={{}}
						customInputs={{}}
						notes={{}}
						isChecked={() => false}
						onCurrentId={onCurrentId}
						onRadioChange={onRadioChange}
						onCheckboxChange={onCheckboxChange}
						onCustomInput={() => {}}
						onSubmit={onSubmit}
						allAnswered={false}
						busy={false}
						hasContext={false}
						moreActions={null}
						{...props}
					/>
				</SessionAttentionContext.Provider>
			</I18nextProvider>,
		),
	);
}

function control(name: string, index = 0) {
	const item = document.querySelectorAll<HTMLButtonElement>(`[data-question-${name}]`)[index];
	if (!item) throw new Error(`Missing ${name} ${index}`);
	return item;
}
async function click(name: string, index = 0) {
	await act(async () => control(name, index).click());
}
async function enter(name: string, modifiers: Partial<KeyboardEvent> = {}) {
	const event = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), {
		key: "Enter",
		keyCode: 13,
		...modifiers,
	});
	await act(async () => {
		control(name).dispatchEvent(event);
	});
	return event.defaultPrevented;
}

test("only a single plain choice with two to four distinct options is a shortcut", () => {
	expect(isCompactQuestion([])).toBe(false);
	expect(isCompactQuestion([simple, second])).toBe(false);
	expect(isCompactQuestion([{ ...simple, multiSelect: true }])).toBe(false);
	for (const count of [0, 1, 2, 3, 4, 5]) {
		const options = Array.from({ length: count }, (_, i) => ({ header: `${"长".repeat(50)}${i}` }));
		expect(isCompactQuestion([{ ...simple, options }])).toBe(count >= 2 && count <= 4);
	}
	for (const option of [
		{ header: " " },
		{ header: "Ｒedis " },
		{ header: "其他" },
		{ header: "B", preview: "..." },
		{ header: "B", description: "保留用户更改" },
	]) {
		expect(isCompactQuestion([{ ...simple, options: [{ header: "redis" }, option] }])).toBe(false);
	}
});

test("the full prompt reveals context, but only the option submits its exact ID and value", async () => {
	await render({ hasContext: true });
	expect(control("prompt").textContent).toBe(simple.description!);
	expect(document.querySelector("[data-question-submit]")).toBeNull();
	await act(async () => control("prompt").querySelector("button")!.click());
	expect(setExpanded).toHaveBeenCalledWith(true);
	expect(onSubmit).not.toHaveBeenCalled();
	await click("option");
	expect(onSubmit.mock.calls).toEqual([[{ id: "q1", value: "合并" }]]);
	expect(onRadioChange).not.toHaveBeenCalled();
	await render({ busy: true });
	expect(control("option").disabled).toBe(true);
	expect(control("other").disabled).toBe(true);
});

test("Other opens the controlled input, including when the frozen options already contain Other", async () => {
	const onCustomInput = mock<Props["onCustomInput"]>(() => {});
	await render({ onCustomInput });
	await click("other");
	expect(control("submit").disabled).toBe(true);
	const field = document.querySelector("textarea")!;
	await act(async () => {
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
			field,
			"先检查 CI",
		);
		field.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
	expect(onCustomInput).toHaveBeenCalledWith("q1", "先检查 CI");
	expect(onSubmit).not.toHaveBeenCalled();
	await render({ questions: [{ ...simple, options: [...simple.options, { header: "其他" }] }] });
	expect(control("option", 2).textContent).toBe("其他");
	expect(control("other").textContent).toBe("输入回答");
});

test("a conflicting draft and an empty custom answer never submit an earlier selection", async () => {
	await render({ selections: { q1: "合并" }, allAnswered: true });
	await click("option", 1);
	expect(onRadioChange).toHaveBeenCalledWith("q1", "暂不");
	await click("other");
	expect(control("submit").disabled).toBe(true);
	await enter("custom");
	await render({ customInputs: { q1: "先补充说明" }, allAnswered: true });
	expect(control("custom").value).toBe("先补充说明");
	expect(control("option").disabled).toBe(true);
	expect(onSubmit).not.toHaveBeenCalled();
	await click("submit");
	expect(onSubmit.mock.calls).toEqual([[]]);
});

test("notes can coexist with a radio choice without making it a quick answer", async () => {
	const onNotes = () => {};
	await render({ onNotes });
	await click("add-note");
	await click("option");
	expect(onRadioChange).toHaveBeenCalledWith("q1", "合并");
	await render({
		onNotes,
		selections: { q1: "合并" },
		notes: { q1: "保留分支" },
		allAnswered: true,
	});
	expect(control("note").value).toBe("保留分支");
	await enter("note");
	expect(onSubmit).not.toHaveBeenCalled();
	await enter("note", { ctrlKey: true });
	expect(onSubmit.mock.calls).toEqual([[]]);
});

test("a shared multi-selection can be revised before explicit submission", async () => {
	await render({
		questions: [{ ...simple, multiSelect: true }],
		isChecked: (_, header) => header === "暂不",
		allAnswered: true,
	});
	const boxes = document.querySelectorAll("input");
	expect(boxes[1].checked).toBe(true);
	for (const box of boxes) {
		Object.defineProperty(box, "checked", {
			configurable: true,
			value: !box.checked,
			writable: true,
		});
		await act(async () => box.click());
	}
	expect(onCheckboxChange.mock.calls).toEqual([
		["q1", "合并", true],
		["q1", "暂不", false],
	]);
	expect(onSubmit).not.toHaveBeenCalled();
	await click("submit");
	expect(onSubmit.mock.calls).toEqual([[]]);
});

test("all explanations stay visible; selecting a preview changes it without accepting or advancing", async () => {
	const questions = [
		{
			...simple,
			options: [
				{ header: "A (Recommended)", description: "不覆盖本地文件", preview: "<b>A</b>" },
				{ header: "B", description: "覆盖本地文件", preview: "B\ncode" },
			],
		},
		second,
	];
	await render({ questions });
	expect(control("option").textContent).toContain("A (Recommended)");
	expect(control("option", 1).textContent).toContain("覆盖本地文件");
	expect(document.querySelector("pre")?.textContent).toBe("<b>A</b>");
	await click("option", 1);
	expect(onRadioChange).toHaveBeenCalledWith("q1", "B");
	await render({ questions, selections: { q1: "B" } });
	expect(document.querySelector("pre")?.textContent).toBe("B\ncode");
	expect(onCurrentId).not.toHaveBeenCalled();
	expect(onSubmit).not.toHaveBeenCalled();
	await click("next");
	expect(onCurrentId).toHaveBeenCalledWith("q2");
});

test("a near-simultaneous pointer click on a replacement step is suppressed", () => {
	const click = { id: "q1", clientX: 100, clientY: 30, timeStamp: 1000 };
	const second = { ...click, id: "q2", clientX: 102, timeStamp: 1100 };
	expect(repeatsPreviousStep(click, second)).toBe(true);
	expect(repeatsPreviousStep(click, { ...second, clientX: 200 })).toBe(false);
	expect(repeatsPreviousStep(click, { ...second, timeStamp: 2000 })).toBe(false);
	expect(repeatsPreviousStep(click, { ...second, id: "q1" })).toBe(false);
	expect(repeatsPreviousStep(click, { ...second, timeStamp: 1499, clientX: 109 })).toBe(true);
	expect(repeatsPreviousStep(click, { ...second, timeStamp: 1500 })).toBe(false);
	expect(repeatsPreviousStep(click, { ...second, clientX: 110 })).toBe(false);
	// A slow receipt: the replacement appeared at 2500, long after the click it follows.
	expect(repeatsPreviousStep(click, { ...second, timeStamp: 2700 }, 2500)).toBe(true);
	expect(repeatsPreviousStep(click, { ...second, timeStamp: 2700, clientX: 200 }, 2500)).toBe(
		false,
	);
	expect(repeatsPreviousStep(click, { ...second, timeStamp: 3000 }, 2500)).toBe(false);
});

test("navigation follows the shared step and only the last step can submit all answers", async () => {
	const questions = [simple, second];
	await render({ questions });
	expect(control("prompt").textContent).toContain("第 1/2 题");
	await click("option");
	expect(onCurrentId).toHaveBeenCalledWith("q2");
	await render({ questions, currentId: "q2", selections: { q1: "合并" } });
	expect(control("prompt").textContent).toContain(second.header);
	expect(control("submit").disabled).toBe(true);
	expect(onRadioChange.mock.calls).toEqual([["q1", "合并"]]);
	await click("option", 1);
	expect(onRadioChange).toHaveBeenLastCalledWith("q2", "内存");
	expect(onSubmit).not.toHaveBeenCalled();
	await click("previous");
	expect(onCurrentId).toHaveBeenLastCalledWith("q1");
	const filled = { questions, selections: { q1: "合并", q2: "内存" }, allAnswered: true };
	await render(filled);
	expect(control("option").getAttribute("aria-pressed")).toBe("true");
	expect(document.querySelector("[data-question-submit]")).toBeNull();
	await render({ ...filled, currentId: "q2" });
	await click("submit");
	expect(onSubmit.mock.calls).toEqual([[]]);
});

test("Enter keeps belonging to a submitted answer after its field is gone", async () => {
	const filled = { questions: [{ ...simple, options: [] }], customInputs: { q1: "回答" } };
	const taken = () => enterOwnedByTarget(document.body, document);
	await render({ ...filled, allAnswered: true });
	expect(taken()).toBe(false);
	await enter("custom");
	expect(onSubmit).toHaveBeenCalledTimes(1);
	await render({ ...filled, allAnswered: true, busy: true });
	await act(async () => root.render(null));
	expect(taken()).toBe(true);
	await Bun.sleep(1_050);
	expect(taken()).toBe(false);
});

test("the bar's answer and note stop at the length the server accepts", async () => {
	await render({
		customInputs: { q1: "回答" },
		notes: { q1: "补充" },
		onNotes: () => {},
		maxLength: 10_000,
	});
	for (const name of ["custom", "note"])
		expect(control(name).getAttribute("maxLength")).toBe("10000");
});

test("free text respects IME and held keys; multiline answers require Ctrl or Cmd+Enter", async () => {
	const questions = [{ ...simple, options: [] }];
	await render({ questions, customInputs: { q1: "回答" }, allAnswered: true });
	for (const modifiers of [
		{ isComposing: true },
		{ keyCode: 229 },
		{ repeat: true },
		{ shiftKey: true },
	]) {
		await enter("custom", modifiers);
	}
	expect(await enter("submit", { repeat: true })).toBe(true);
	expect(onSubmit).not.toHaveBeenCalled();
	expect(await enter("custom")).toBe(true);
	expect(onSubmit.mock.calls).toEqual([[]]);
	await render({ questions, customInputs: { q1: "回答\n第二行" }, allAnswered: true });
	expect(await enter("custom")).toBe(false);
	await enter("custom", { metaKey: true, repeat: true });
	expect(onSubmit).toHaveBeenCalledTimes(1);
	await enter("custom", { metaKey: true });
	expect(onSubmit).toHaveBeenCalledTimes(2);
});
