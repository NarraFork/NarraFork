import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { MessageListTailMeta } from "./message-list-handle";
import {
	confirmedTailMessage,
	createMessageListTailStore,
	type MessageListTailStore,
	useMessageListTail,
	useMessageListTailStore,
} from "./message-list-tail-store";

let root: Root;
let store: MessageListTailStore;
let renders = 0;
let retryId: string | null | undefined;
const originals = new Map<string, PropertyDescriptor | undefined>();

const tail = (id: string, role: "assistant" | "user" = "assistant", contextPercent = 1) =>
	({ statusReady: true, lastRealMessage: { id, role }, contextPercent }) as MessageListTailMeta;

/** What the panel reads: the role always, the id only while the narrator is idle. */
function Panel({ narratorId, idle }: { narratorId: string; idle: boolean }) {
	store = useMessageListTailStore(narratorId);
	const role = useMessageListTail(store, (meta) => confirmedTailMessage(meta)?.role ?? null);
	retryId = useMessageListTail(store, (meta) =>
		idle ? (confirmedTailMessage(meta)?.id ?? null) : null,
	);
	renders++;
	return <span>{role}</span>;
}
const render = (props: { narratorId: string; idle: boolean }) =>
	act(async () => root.render(<Panel {...props} />));

beforeEach(() => {
	const { window } = parseHTML("<!doctype html><html><body></body></html>");
	for (const [key, value] of Object.entries({
		window,
		document: window.document,
		IS_REACT_ACT_ENVIRONMENT: true,
	})) {
		originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	root = createRoot(document.body.appendChild(document.createElement("div")));
	renders = 0;
});
afterEach(async () => {
	await act(async () => root.unmount());
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	originals.clear();
});

describe("message list tail store", () => {
	test("a running narrator's new messages do not render the panel, and idle sees the newest id", async () => {
		await render({ narratorId: "a", idle: false });
		await act(async () => store.set(tail("m1")));
		const before = renders;
		for (let i = 2; i < 12; i++) await act(async () => store.set(tail(`m${i}`, "assistant", i)));
		expect(renders).toBe(before);
		expect(confirmedTailMessage(store.get())?.id).toBe("m11");
		await render({ narratorId: "a", idle: true });
		expect(retryId).toBe("m11");
		await act(async () => store.set(tail("m12")));
		expect(retryId).toBe("m12");
	});

	test("a changed role renders the panel", async () => {
		await render({ narratorId: "a", idle: false });
		await act(async () => store.set(tail("m1")));
		expect(document.body.textContent).toBe("assistant");
		await act(async () => store.set(tail("m2", "user")));
		expect(document.body.textContent).toBe("user");
	});

	test("another narrator starts without the previous one's tail", async () => {
		await render({ narratorId: "a", idle: true });
		await act(async () => store.set(tail("m1")));
		await render({ narratorId: "b", idle: true });
		expect(retryId).toBeNull();
		expect(store.get().statusReady).toBeUndefined();
	});

	test("an unconfirmed local copy is not a tail to retry, continue or fork from", () => {
		const own = createMessageListTailStore();
		own.set(tail("optimistic-1", "user"));
		expect(confirmedTailMessage(own.get())).toBeNull();
	});
});
