import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { DockviewApi } from "dockview-react";
import { parseHTML } from "linkedom";
import { act, memo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { usePluginUiSurface } from "../../plugins/PluginUiSurfaceContext";
import { normalizePanelWindowDescriptor } from "../../window/panel-window";
import { uiPreviewPanelId, type UiPreviewPanelParams } from "../panels/panel-kind";
import { dockPanelId } from "./dock-panel-types";
import {
	type NarratorDockContextValue,
	NarratorDockProvider,
	useNarratorDockContext,
} from "./NarratorDockContext";

let root: Root;
let dock: NarratorDockContextValue;
let renders: number[];
let pluginRenders: number;

const PluginConsumer = memo(() => {
	usePluginUiSurface();
	pluginRenders++;
	return null;
});
let panels: Array<{ params?: { panelType: string } }>;
const originals = new Map<string, PropertyDescriptor | undefined>();

const Consumer = memo(({ index }: { index: number }) => {
	const context = useNarratorDockContext();
	if (!context) throw new Error("Missing dock provider");
	dock = context;
	renders[index]++;
	return <span>{[...context.openToolTypes].join(",")}</span>;
});

beforeEach(async () => {
	const { window } = parseHTML("<!doctype html><html><body></body></html>");
	for (const [key, value] of Object.entries({
		window,
		document: window.document,
		IS_REACT_ACT_ENVIRONMENT: true,
	})) {
		originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	renders = [0, 0];
	pluginRenders = 0;
	panels = [{ params: { panelType: "chat" } }];
	root = createRoot(document.body.appendChild(document.createElement("div")));
	await act(async () => {
		root.render(
			<NarratorDockProvider narratorId="narrator">
				<Consumer index={0} />
				<Consumer index={1} />
				<PluginConsumer />
			</NarratorDockProvider>,
		);
	});
	dock.apiRef.current = {
		get panels() {
			return panels;
		},
	} as unknown as DockviewApi;
});

afterEach(async () => {
	await act(async () => root.unmount());
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	originals.clear();
});

async function refresh(...types: string[]) {
	panels = types.map((panelType) => ({ params: { panelType } }));
	await act(async () => dock.refreshOpenToolTypes());
}

describe("dock open tool types", () => {
	test("repeated layout events reuse the empty set and do not notify consumers", async () => {
		const initial = dock;
		const initialTypes = dock.openToolTypes;
		for (let i = 0; i < 4; i++) {
			await act(async () => dock.refreshOpenToolTypes());
		}
		expect(dock.openToolTypes).toBe(initialTypes);
		expect(dock).toBe(initial);
		expect(renders).toEqual([1, 1]);
	});

	test("publishes additions, equal-size replacements and removals without mutating old sets", async () => {
		const empty = dock.openToolTypes;
		await refresh("chat", "spec");
		const spec = dock.openToolTypes;
		expect(spec).toEqual(new Set(["spec"]));
		expect(spec).not.toBe(empty);
		expect(empty.size).toBe(0);
		expect(renders).toEqual([2, 2]);

		await refresh("chat", "terminal");
		expect(dock.openToolTypes).toEqual(new Set(["terminal"]));
		expect(dock.openToolTypes).not.toBe(spec);
		expect(spec).toEqual(new Set(["spec"]));
		expect(renders).toEqual([3, 3]);

		await refresh("chat", "terminal", "spec");
		expect(dock.openToolTypes).toEqual(new Set(["terminal", "spec"]));
		expect(renders).toEqual([4, 4]);

		await refresh("chat");
		expect(dock.openToolTypes.size).toBe(0);
		expect(renders).toEqual([5, 5]);
	});

	test("panel order and unrelated panel params do not publish a new context", async () => {
		await refresh("chat", "spec", "terminal");
		const initial = dock;
		await refresh("terminal", "chat", "spec");
		await refresh("spec", "subagent", "terminal", "file", "unknown");
		panels.push({});
		await act(async () => dock.refreshOpenToolTypes());
		expect(dock).toBe(initial);
		expect(dock.openToolTypes).toBe(initial.openToolTypes);
		expect(renders).toEqual([2, 2]);
	});

	test("removing one of several same-type panels retains the type without notification", async () => {
		await refresh("chat", "spec", "spec", "terminal");
		const initial = dock;
		await refresh("chat", "spec", "terminal");
		expect(dock).toBe(initial);
		expect(dock.openToolTypes.has("spec")).toBe(true);
		expect(renders).toEqual([2, 2]);

		await refresh("chat", "terminal");
		expect(dock.openToolTypes.has("spec")).toBe(false);
		expect(renders).toEqual([3, 3]);
	});

	test("batched refreshes compare against queued state instead of a stale render", async () => {
		await act(async () => {
			panels = [{ params: { panelType: "spec" } }];
			dock.refreshOpenToolTypes();
			panels = [{ params: { panelType: "terminal" } }];
			dock.refreshOpenToolTypes();
		});
		expect(dock.openToolTypes).toEqual(new Set(["terminal"]));
		expect(renders).toEqual([2, 2]);
		const current = dock;
		await refresh("terminal");
		expect(dock).toBe(current);
		expect(renders).toEqual([2, 2]);
	});
});

test("GenUI validates row identities, uses the live host and opens one tab per row", async () => {
	const open = dock.openUiPreviewPanel;
	if (!open) throw new Error("Missing preview opener");
	const identity = { narratorId: "child", toolUseId: "provider/id:a", toolCallId: "b" };
	dock.apiRef.current = null;
	expect(open(identity)).toBe(false);

	type Panel = {
		id: string;
		params: UiPreviewPanelParams;
		group: { id: string };
		api: { setActive(): void; updateParameters(params: UiPreviewPanelParams): void };
	};
	const chat = { id: dockPanelId("chat"), params: { panelType: "chat" } };
	const previews: Panel[] = [];
	let active: string | undefined;
	dock.apiRef.current = {
		width: 1200,
		get panels() {
			return [chat, ...previews];
		},
		getPanel: (id: string) => (id === chat.id ? chat : previews.find((p) => p.id === id)),
		addPanel: (p: Panel) =>
			previews.push({
				...p,
				group: { id: "secondary" },
				api: {
					setActive() {
						active = p.id;
					},
					updateParameters(next) {
						Object.assign(p.params, next);
					},
				},
			}),
	} as unknown as DockviewApi;
	expect(open({ ...identity, toolUseId: "bad/../id" })).toBe(false);
	expect(open({ ...identity, toolCallId: "" })).toBe(false);
	const request = { ...identity, hostNarratorId: "spoofed", source: "private" };
	expect(open(request)).toBe(true);
	const params = { panelType: "ui-preview" as const, hostNarratorId: "narrator", ...identity };
	const id = uiPreviewPanelId(params);
	expect(previews[0]).toMatchObject({
		id,
		title: "Canvas",
		component: "ui-preview",
		initialWidth: 400,
		position: { referencePanel: chat.id, direction: "right" },
	});
	expect(previews[0].params).toEqual(params);
	expect(normalizePanelWindowDescriptor(previews[0].params)).toEqual({
		panelType: "ui-preview",
		...identity,
	});
	// Moving a delimiter between provider id and visible call id must not collapse rows.
	expect(open({ ...identity, toolUseId: "provider/id", toolCallId: "a:b" })).toBe(true);
	expect(previews[1]).toMatchObject({ position: { referenceGroup: previews[0].group } });
	expect(open(identity)).toBe(true);
	expect(active).toBe(id);
	const view = { conversationId: "narrator", targetNarratorId: "agent" };
	expect(open({ ...identity, ...view })).toBe(true);
	expect(previews[0].params).toMatchObject(view);
	expect(open(identity)).toBe(true);
	expect(previews[0].params.targetNarratorId).toBeUndefined();
	expect(previews[0].params.conversationId).toBeUndefined();
	expect(previews).toHaveLength(2);
	const canvasId = "stable";
	const assignment = { requestId: "question", assignmentVersion: 3 };
	expect(open({ ...identity, canvasId, ...view, ...assignment })).toBe(true);
	const stable = previews[2];
	expect(stable.params).toMatchObject({ canvasId, ...view, ...assignment });
	const next = { canvasId, narratorId: "new", toolUseId: "other", toolCallId: "other-call" };
	expect(open(next)).toBe(true);
	expect(previews).toHaveLength(3);
	expect(active).toBe(stable.id);
	expect(stable.params).toMatchObject(next);
	for (const key of [
		"requestId",
		"assignmentVersion",
		"targetNarratorId",
		"conversationId",
	] as const)
		expect(stable.params[key]).toBeUndefined();
	await act(async () => dock.refreshOpenToolTypes());
	expect(dock.openToolTypes.size).toBe(0);
});

describe("dock tool panel toggle", () => {
	type MockPanel = {
		id: string;
		params?: { panelType: string };
		api: { isActive: boolean; setActive: () => void; close: () => void };
	};

	function mockToolPanel(type: string, isActive: boolean): MockPanel {
		const panel: MockPanel = {
			id: dockPanelId(type as Parameters<typeof dockPanelId>[0]),
			params: { panelType: type },
			api: {
				isActive,
				setActive: () => {
					panel.api.isActive = true;
				},
				close: () => {
					present.delete(panel.id);
				},
			},
		};
		return panel;
	}

	let present: Map<string, MockPanel>;
	let opened: string[];

	function bindApi(options: { existing?: MockPanel[] } = {}) {
		present = new Map((options.existing ?? []).map((panel) => [panel.id, panel]));
		opened = [];
		dock.apiRef.current = {
			get panels() {
				return [...present.values()];
			},
			getPanel: (id: string) => present.get(id),
			addPanel: (panel: { id: string; params?: { panelType: string } }) => {
				opened.push(panel.id);
				present.set(panel.id, mockToolPanel(panel.params?.panelType ?? "unknown", true));
			},
			width: 1200,
		} as unknown as DockviewApi;
	}

	test("opens a closed panel", async () => {
		bindApi();
		await act(async () => dock.toggleToolPanel("spec"));
		expect(opened).toEqual([dockPanelId("spec")]);
		expect(present.has(dockPanelId("spec"))).toBe(true);
	});

	test("focuses an open panel that is not the active tab instead of closing it", async () => {
		const spec = mockToolPanel("spec", false);
		const tasks = mockToolPanel("tasks", true);
		bindApi({ existing: [spec, tasks] });
		await act(async () => dock.toggleToolPanel("spec"));
		expect(spec.api.isActive).toBe(true);
		expect(present.has(dockPanelId("spec"))).toBe(true);
		expect(opened).toEqual([]);
	});

	test("closes only when the panel is already the active tab", async () => {
		const spec = mockToolPanel("spec", true);
		bindApi({ existing: [spec] });
		await act(async () => dock.toggleToolPanel("spec"));
		expect(present.has(dockPanelId("spec"))).toBe(false);
		expect(opened).toEqual([]);
	});
});

test("outbound panel publication preserves bridge and plugin-host identities", async () => {
	const before = dock;
	const received: string[] = [];
	const unregisterOld = dock.registerScrollToMessage((id) => received.push(`old:${id}`));
	await act(async () => dock.setBrowserInfo({ sessionCount: 1, visualChange: null }));
	expect(dock).not.toBe(before);
	for (const key of [
		"registerAppendChatInput",
		"appendChatInput",
		"registerScrollToMessage",
		"scrollToMessage",
		"registerSubmitToNarrator",
		"submitToNarrator",
	] as const) {
		expect(dock[key]).toBe(before[key]);
	}
	expect(pluginRenders).toBe(1);
	dock.scrollToMessage?.("m1");
	const unregisterNew = dock.registerScrollToMessage((id) => received.push(`new:${id}`));
	unregisterOld();
	dock.scrollToMessage?.("m2");
	unregisterNew();
	dock.scrollToMessage?.("m3");
	expect(received).toEqual(["old:m1", "new:m2"]);
});
