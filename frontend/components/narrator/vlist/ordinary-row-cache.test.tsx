import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { messageBody, rowWithElements } from "@shared/narrator-blocks/message-blocks";
import { parseHTML } from "linkedom";
import { act, memo, useMemo, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { NarratorMsg } from "../narrator-panel-types";
import { isRoundHeadMessage } from "../trace/render-units";
import { toolDetailRequestFromData } from "./useVListToolDetails";
import * as blockTargets from "./vlist-block-target";
import * as editTargets from "./vlist-edit-target";
import { type RowInteraction, sameRowInteraction } from "./vlist-exact-row-state";
import type { VListRowHandlers } from "./vlist-row-actions";
import * as rowActions from "./vlist-row-actions";
import * as payloadReuse from "./vlist-row-payload-reuse";
import { buildSelectionIndex } from "./vlist-selection";
import { buildToolMetaIndex } from "./vlist-tool-meta";

// Exercise the shell's real builder, not a copied dependency list. Its query/WS
// shell cannot be mounted here; extracting this small hook also makes boundary
// changes fail loudly instead of testing an obsolete copy of the implementation.
const source = await Bun.file(new URL("./PretextExactMessageList.tsx", import.meta.url)).text();
const start = source.indexOf("const interactionReuseRef =");
const end = source.indexOf("// System cards (compact markers included)", start);
if (start < 0 || end < 0) throw new Error("Ordinary row builder boundary not found");
const dependencies = {
	useMemo,
	useRef,
	...blockTargets,
	...editTargets,
	...rowActions,
	...payloadReuse,
	sameRowInteraction,
	toolDetailRequestFromData,
	messageBody,
	isRoundHeadMessage,
};
const code = new Bun.Transpiler({ loader: "ts" }).transformSync(`
function useBindings({ narratorId, selectionIndex, rowHandlers, openEditor,
	messagesById, rowToolMetaIndex, semanticManifestItems, semanticItems, setOriginalModalMessageId,
	messageSelectedIds, onToggleMessageSelect, roundIndexEnabled, roundFavorites,
	toggleRoundFavorite }) {
	${source.slice(start, end)}
	return interactionsByKey;
}`);
interface Input {
	narratorId: string;
	messages: NarratorMsg[];
	handlers: VListRowHandlers;
	/** Bookmarked rounds; omitted → a list without a round index (chat, shared page). */
	favorites?: ReadonlySet<string>;
	messageSelectedIds?: ReadonlySet<string>;
	onToggleMessageSelect?: (id: string, opts: { shiftKey: boolean }) => void;
}
const useBindings = new Function(...Object.keys(dependencies), `${code}\nreturn useBindings;`)(
	...Object.values(dependencies),
) as (input: Record<string, unknown>) => Map<string, RowInteraction>;

let root: Root;
let bindings: Map<string, RowInteraction>;
let renders: Map<string, number>;
const openEditor = mock((_key: string, _messageId: string, _role: string) => {});
const openOriginal = mock((_messageId: string) => {});
const toggleRoundFavorite = mock((_messageId: string) => {});
const originals = new Map<string, PropertyDescriptor | undefined>();
const Row = memo(({ id, payload }: { id: string; payload: RowInteraction }) => {
	renders.set(id, (renders.get(id) ?? 0) + 1);
	return <span data-row={id}>{payload.copyText}</span>;
});
function Probe({
	narratorId,
	messages,
	handlers,
	favorites,
	messageSelectedIds,
	onToggleMessageSelect,
}: Input) {
	const renderItems = messages.map((message) => ({
		spec: {
			key: `${message.id}-b0`,
			kind: "markdown",
			data: { role: message.role },
		},
	}));
	bindings = useBindings({
		narratorId,
		selectionIndex: buildSelectionIndex(messages),
		rowToolMetaIndex: buildToolMetaIndex(messages),
		messagesById: new Map(messages.map((message) => [message.id, message])),
		rowHandlers: handlers,
		openEditor,
		setOriginalModalMessageId: openOriginal,
		semanticItems: renderItems,
		semanticManifestItems: messages.map((message) => ({
			itemKey: `${message.id}-b0`,
			sourceMessageIds: [message.id],
		})),
		roundIndexEnabled: favorites !== undefined,
		roundFavorites: favorites,
		toggleRoundFavorite,
		messageSelectedIds,
		onToggleMessageSelect,
	});
	return [...bindings].map(([id, payload]) => <Row key={id} id={id} payload={payload} />);
}
function message(id: string, text: string): NarratorMsg {
	return rowWithElements(
		{
			id,
			narratorId: "owner",
			seq: 0,
			role: "assistant",
			contentText: text,
			toolCalls: [],
		},
		[{ type: "text", text }],
	) as unknown as NarratorMsg;
}
async function render(messages: NarratorMsg[], handlers: VListRowHandlers, narratorId = "owner") {
	await act(async () => root.render(<Probe {...{ narratorId, messages, handlers }} />));
}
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
	renders = new Map();
	openEditor.mockClear();
	openOriginal.mockClear();
	toggleRoundFavorite.mockClear();
	root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
	await act(async () => root.unmount());
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	originals.clear();
});

describe("ordinary row semantic cache", () => {
	test("tail updates rebuild all indices without rerendering unchanged historical rows", async () => {
		const history = Array.from({ length: 19 }, (_, i) => message(`m${i}`, `history ${i}`));
		const handlers = { onForkFromMessage: mock((_id: string) => {}) };
		await render([...history, message("tail", "initial")], handlers);
		const first = bindings.get("m0-b0");
		for (let i = 0; i < 5; i++) {
			await render([...history, message("tail", `latest ${i}`)], { ...handlers });
		}
		for (const item of history) expect(renders.get(`${item.id}-b0`)).toBe(1);
		expect(renders.get("tail-b0")).toBe(6);
		expect(bindings.get("m0-b0")).toBe(first);
		expect(document.querySelector('[data-row="tail-b0"]')?.textContent).toBe("latest 4");
		bindings.get("m0-b0")?.actions.onForkFromMessage?.();
		expect(handlers.onForkFromMessage).toHaveBeenCalledWith("m0");
	});

	test("changed handlers, edit capability and owner cannot reuse stale actions", async () => {
		const messages = [message("m", "text")];
		const oldFork = mock((_id: string) => {});
		const newFork = mock((_id: string) => {});
		await render(messages, { onForkFromMessage: oldFork });
		const first = bindings.get("m-b0");
		await render(messages, { onForkFromMessage: newFork, onEditAssistantMessage: () => {} });
		expect(bindings.get("m-b0")).not.toBe(first);
		bindings.get("m-b0")?.actions.onForkFromMessage?.();
		expect(oldFork).not.toHaveBeenCalled();
		expect(newFork).toHaveBeenCalledWith("m");
		bindings.get("m-b0")?.actions.onEditMessage?.();
		expect(openEditor).toHaveBeenCalledWith("m-b0", "m", "assistant");
		const handlers = { onForkFromMessage: newFork };
		await render(messages, handlers);
		expect(bindings.get("m-b0")?.actions.onEditMessage).toBeUndefined();
		const beforeOwnerChange = bindings.get("m-b0");
		await render(messages, handlers, "new-owner");
		expect(bindings.get("m-b0")).not.toBe(beforeOwnerChange);
	});

	test("snapshots queued callbacks even when a resolver mutates its result in place", async () => {
		const queued = { onEdit: mock(() => {}), onCancel: mock(() => {}) };
		const handlers = { resolveQueuedMessage: () => queued };
		const messages = [message("queued", "draft")];
		await render(messages, handlers);
		const previous = bindings.get("queued-b0");
		const oldCancel = queued.onCancel;
		queued.onCancel = mock(() => {});
		await render(messages, handlers);
		expect(bindings.get("queued-b0")).not.toBe(previous);
		bindings.get("queued-b0")?.actions.onCancelQueued?.();
		expect(queued.onCancel).toHaveBeenCalledTimes(1);
		expect(oldCancel).not.toHaveBeenCalled();
	});
	test("queued controls update independently and removed rows leave the cache", async () => {
		let queued = { onEdit: mock(() => {}), onCancel: mock(() => {}), onRetry: mock(() => {}) };
		const handlers = {
			resolveQueuedMessage: (id: string) => (id === "queued" ? queued : undefined),
		};
		const messages = [message("old", "old"), message("queued", "draft")];
		await render(messages, handlers);
		const previous = bindings.get("queued-b0");
		const oldControls = queued;
		queued = { onEdit: mock(() => {}), onCancel: mock(() => {}), onRetry: mock(() => {}) };
		await render(messages, handlers);
		expect(renders.get("old-b0")).toBe(1);
		expect(bindings.get("queued-b0")).not.toBe(previous);
		bindings.get("queued-b0")?.actions.onEditMessage?.();
		bindings.get("queued-b0")?.actions.onCancelQueued?.();
		bindings.get("queued-b0")?.actions.onRetryQueued?.();
		expect(queued.onEdit).toHaveBeenCalledTimes(1);
		expect(queued.onCancel).toHaveBeenCalledTimes(1);
		expect(queued.onRetry).toHaveBeenCalledTimes(1);
		expect(oldControls.onEdit).not.toHaveBeenCalled();
		await render(messages.slice(1), handlers);
		expect(bindings.has("old-b0")).toBe(false);
	});

	test("an unselected chat row tracks entering and leaving message selection", async () => {
		const messages = [message("a", "first"), message("b", "second")];
		const onToggleMessageSelect = mock((_id: string, _opts: { shiftKey: boolean }) => {});
		const show = (ids: string[]) =>
			act(async () =>
				root.render(
					<Probe
						narratorId="room"
						messages={messages}
						handlers={{}}
						messageSelectedIds={new Set(ids)}
						onToggleMessageSelect={onToggleMessageSelect}
					/>,
				),
			);
		await show([]);
		expect(bindings.get("b-b0")?.messageSelectionMode).toBe(false);
		await show(["a"]);
		expect(bindings.get("b-b0")).toMatchObject({ selected: false, messageSelectionMode: true });
		bindings.get("b-b0")?.onToggleSelect?.({ shiftKey: true });
		expect(onToggleMessageSelect).toHaveBeenCalledWith("b", { shiftKey: true });
		await show([]);
		expect(bindings.get("b-b0")?.messageSelectionMode).toBe(false);
	});

	test("only a round's first message offers the bookmark, and toggling repaints that row alone", async () => {
		const user = (id: string, origin?: string) => ({ ...message(id, id), role: "user", origin });
		const messages = [user("ask"), message("reply", "reply"), user("nudge", "system")];
		const show = (favorites?: ReadonlySet<string>) =>
			act(async () =>
				root.render(<Probe {...{ narratorId: "owner", messages, handlers: {}, favorites }} />),
			);
		await show(new Set());
		expect(bindings.get("ask-b0")?.roundFavorited).toBe(false);
		expect(bindings.get("reply-b0")?.onToggleRoundFavorite).toBeUndefined();
		expect(bindings.get("nudge-b0")?.onToggleRoundFavorite).toBeUndefined();
		bindings.get("ask-b0")?.onToggleRoundFavorite?.();
		expect(toggleRoundFavorite).toHaveBeenCalledWith("ask");
		await show(new Set(["ask"]));
		expect(bindings.get("ask-b0")?.roundFavorited).toBe(true);
		expect(renders.get("ask-b0")).toBe(2);
		expect(renders.get("reply-b0")).toBe(1);
		await show(undefined);
		expect(bindings.get("ask-b0")?.onToggleRoundFavorite).toBeUndefined();
	});
});

describe("captured inputs remain part of row equality", () => {
	const base: RowInteraction = {
		blockId: "m",
		messageId: "m",
		blockIndex: 0,
		actions: { messageId: "m", onEditMessage: () => {} },
	};
	test("an editor role change is not hidden by identical action keys", () => {
		expect(
			sameRowInteraction({ ...base, editRole: "user" }, { ...base, editRole: "assistant" }),
		).toBe(false);
	});
	test("same-key queued closures must not retain the previous target", () => {
		expect(
			sameRowInteraction(
				{ ...base, queuedActions: { onEdit: () => {}, onCancel: () => {} } },
				{ ...base, queuedActions: { onEdit: () => {}, onCancel: () => {} } },
			),
		).toBe(false);
	});
	test("question identity and sequence changes remain visible to bindings", () => {
		expect(
			sameRowInteraction(
				{ ...base, toolMeta: { awaitQuestionId: "q1", awaitQuestionSeq: 1 } },
				{ ...base, toolMeta: { awaitQuestionId: "q2", awaitQuestionSeq: 1 } },
			),
		).toBe(false);
		expect(
			sameRowInteraction(
				{ ...base, toolMeta: { awaitQuestionId: "q1", awaitQuestionSeq: 1 } },
				{ ...base, toolMeta: { awaitQuestionId: "q1", awaitQuestionSeq: 2 } },
			),
		).toBe(false);
	});
});
