/**
 * foldable-keyboard.test.tsx — keyboard activation & ARIA contract for vlist
 * foldable headers (RenderToolCallGroup, RenderReasoning, RenderSystemText).
 */

import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { TOOL_HEADER_SELECT_ATTR } from "../../message/MessageSelectionCtx";
import { measureReasoning } from "../measure/measure-reasoning";
import { measureSystemTextCard } from "../measure/measure-system-text";
import { measureToolCallGroup } from "../measure/measure-tool-call";
import { installCanvasStub } from "../measure/test-canvas-stub";
import { RenderReasoning } from "./RenderReasoning";
import { RenderSystemText } from "./RenderSystemText";
import { RenderToolCallGroup } from "./RenderToolCall";

const disposeCanvasStub = installCanvasStub();
afterAll(() => disposeCanvasStub());

const WIDTH = 700;

beforeAll(() => {
	const { window: win } = parseHTML("<!doctype html><html><body></body></html>");
	const g = globalThis as unknown as Record<string, unknown>;
	g.window = win;
	g.document = win.document;
	g.navigator = win.navigator;
	g.Event = win.Event;
	g.KeyboardEvent = win.KeyboardEvent ?? win.Event;
	g.HTMLElement = win.HTMLElement;
	g.Element = win.Element;
	g.Node = win.Node;
	g.getComputedStyle = win.getComputedStyle;
	g.IS_REACT_ACT_ENVIRONMENT = true;
	if (typeof g.matchMedia !== "function") {
		g.matchMedia = () => ({
			matches: false,
			addEventListener: () => {},
			removeEventListener: () => {},
			addListener: () => {},
			removeListener: () => {},
		});
	}
	if (typeof g.ResizeObserver !== "function") {
		g.ResizeObserver = class {
			observe() {}
			unobserve() {}
			disconnect() {}
		};
	}
});

interface Rendered {
	container: HTMLDivElement;
	unmount: () => void;
}

function renderLive(node: ReactNode): Rendered {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root: Root = createRoot(container);
	act(() => {
		root.render(<MantineProvider>{node}</MantineProvider>);
	});
	return {
		container,
		unmount: () => {
			act(() => root.unmount());
			container.remove();
		},
	};
}

function pressKey(node: Element, key: string) {
	act(() => {
		const event = new Event("keydown", { bubbles: true, cancelable: true }) as Event &
			Record<string, unknown>;
		event.key = key;
		node.dispatchEvent(event);
	});
}

describe("RenderToolCallGroup keyboard toggle", () => {
	const SAMPLE_CALLS = [
		{ toolName: "Read", summary: "a.ts", category: "read", status: "success" as const },
		{ toolName: "Read", summary: "b.ts", category: "read", status: "success" as const },
	];

	it("exposes role=button, tabIndex=0, aria-expanded and toggles on Enter / Space", () => {
		const onToggle = mock(() => {});
		const measured = measureToolCallGroup(SAMPLE_CALLS, WIDTH, 5, { expanded: false });
		const { container, unmount } = renderLive(
			<RenderToolCallGroup measured={measured} onToggle={onToggle} />,
		);

		const header = container.querySelector('[role="button"]');
		expect(header).not.toBeNull();
		expect(header?.getAttribute("tabindex")).toBe("0");
		expect(header?.getAttribute("aria-expanded")).toBe("false");
		expect(header?.getAttribute(TOOL_HEADER_SELECT_ATTR)).not.toBeNull();

		pressKey(header!, "Enter");
		pressKey(header!, " ");
		pressKey(header!, "Escape");
		expect(onToggle).toHaveBeenCalledTimes(2);
		unmount();
	});

	it("reflects aria-expanded=true when expanded", () => {
		const measured = measureToolCallGroup(SAMPLE_CALLS, WIDTH, 5, { expanded: true });
		const { container, unmount } = renderLive(
			<RenderToolCallGroup measured={measured} onToggle={() => {}} />,
		);
		const header = container.querySelector('[role="button"]');
		expect(header?.getAttribute("aria-expanded")).toBe("true");
		unmount();
	});

	it("omits role=button and tabIndex when onToggle is absent", () => {
		const measured = measureToolCallGroup(SAMPLE_CALLS, WIDTH, 5, { expanded: false });
		const { container, unmount } = renderLive(<RenderToolCallGroup measured={measured} />);
		expect(container.querySelector('[role="button"]')).toBeNull();
		unmount();
	});
});

describe("RenderReasoning keyboard toggle", () => {
	it("collapsed header has role=button, tabIndex=0, aria-expanded=false and toggles on Enter/Space", () => {
		const onToggle = mock(() => {});
		const measured = measureReasoning({ text: "chain of thought" }, WIDTH, 5);
		expect(measured.form).toBe("collapsed");
		const { container, unmount } = renderLive(
			<RenderReasoning measured={measured} onToggle={onToggle} />,
		);

		const header = container.querySelector('[role="button"]');
		expect(header).not.toBeNull();
		expect(header?.getAttribute("tabindex")).toBe("0");
		expect(header?.getAttribute("aria-expanded")).toBe("false");
		expect(header?.getAttribute(TOOL_HEADER_SELECT_ATTR)).not.toBeNull();

		pressKey(header!, "Enter");
		pressKey(header!, " ");
		expect(onToggle).toHaveBeenCalledTimes(2);
		unmount();
	});

	it("expanded header has aria-expanded=true and toggles on Enter/Space", () => {
		const onToggle = mock(() => {});
		const measured = measureReasoning({ text: "chain of thought" }, WIDTH, 5, { expanded: true });
		expect(measured.form).toBe("expanded");
		const { container, unmount } = renderLive(
			<RenderReasoning measured={measured} onToggle={onToggle} />,
		);

		const header = container.querySelector('[role="button"]');
		expect(header).not.toBeNull();
		expect(header?.getAttribute("aria-expanded")).toBe("true");
		pressKey(header!, "Enter");
		expect(onToggle).toHaveBeenCalledTimes(1);
		unmount();
	});

	it("count line header has role=button, tabIndex=0, aria-expanded=false and expands on Enter/Space", () => {
		const onToggle = mock(() => {});
		const measured = measureReasoning({ text: "chain of thought", stepCount: 3 }, WIDTH, 2);
		expect(measured.form).toBe("count");
		const { container, unmount } = renderLive(
			<RenderReasoning measured={measured} onToggle={onToggle} />,
		);

		const header = container.querySelector('[role="button"]');
		expect(header).not.toBeNull();
		expect(header?.getAttribute("tabindex")).toBe("0");
		expect(header?.getAttribute("aria-expanded")).toBe("false");
		expect(header?.getAttribute(TOOL_HEADER_SELECT_ATTR)).not.toBeNull();

		pressKey(header!, "Enter");
		pressKey(header!, " ");
		expect(onToggle).toHaveBeenCalledTimes(2);
		unmount();
	});

	it("omits role=button and tabIndex when onToggle is absent", () => {
		const measured = measureReasoning({ text: "chain of thought" }, WIDTH, 5);
		const { container, unmount } = renderLive(<RenderReasoning measured={measured} />);
		expect(container.querySelector('[role="button"]')).toBeNull();
		unmount();
	});
});

describe("RenderSystemText keyboard toggle", () => {
	it("TaskNoticeCard header exposes role=button, tabIndex=0, aria-expanded and toggles on Enter/Space", () => {
		const onToggle = mock(() => {});
		const data = {
			variant: "tasks" as const,
			title: "Tasks updated",
			expandable: true,
			rows: [{ label: "Task 1", status: "in_progress" as const }],
		};
		const measured = measureSystemTextCard("tasks_notice", data, WIDTH, 5, { expanded: false });
		const { container, unmount } = renderLive(
			<RenderSystemText kind="tasks_notice" measured={measured} data={data} onToggle={onToggle} />,
		);

		const head = container.querySelector("[data-task-notice-head]");
		expect(head).not.toBeNull();
		expect(head?.getAttribute("role")).toBe("button");
		expect(head?.getAttribute("tabindex")).toBe("0");
		expect(head?.getAttribute("aria-expanded")).toBe("false");

		pressKey(head!, "Enter");
		pressKey(head!, " ");
		expect(onToggle).toHaveBeenCalledTimes(2);

		// Keydown on the child chevron button must NOT fire the parent div's activateOnKey
		// (the native button owns its own activation).
		const childToggle = container.querySelector("[data-task-notice-toggle]");
		expect(childToggle).not.toBeNull();
		pressKey(childToggle!, "Enter");
		expect(onToggle).toHaveBeenCalledTimes(2);
		unmount();
	});

	it("TeamStatusCard header exposes role=button, tabIndex=0, aria-expanded and toggles on Enter/Space", () => {
		const onToggle = mock(() => {});
		const data = {
			title: "Team status",
			summary: ["2 open"],
			text: "Detailed status text",
			expandable: true,
		};
		const measured = measureSystemTextCard("team_status", data, WIDTH, 5, { expanded: false });
		const { container, unmount } = renderLive(
			<RenderSystemText kind="team_status" measured={measured} data={data} onToggle={onToggle} />,
		);

		const head = container.querySelector("[data-team-status-head]");
		expect(head).not.toBeNull();
		expect(head?.getAttribute("role")).toBe("button");
		expect(head?.getAttribute("tabindex")).toBe("0");
		expect(head?.getAttribute("aria-expanded")).toBe("false");

		pressKey(head!, "Enter");
		pressKey(head!, " ");
		expect(onToggle).toHaveBeenCalledTimes(2);

		// Child chevron button owns its own keyboard activation.
		const childToggle = container.querySelector("[data-team-status-toggle]");
		expect(childToggle).not.toBeNull();
		pressKey(childToggle!, "Space");
		expect(onToggle).toHaveBeenCalledTimes(2);
		unmount();
	});

	it("TaskNoticeCard and TeamStatusCard headers omit role/tabIndex when non-expandable", () => {
		const taskData = { variant: "tasks" as const, title: "Tasks", expandable: false, rows: [] };
		const taskMeasured = measureSystemTextCard("tasks_notice", taskData, WIDTH, 5);
		const view1 = renderLive(
			<RenderSystemText kind="tasks_notice" measured={taskMeasured} data={taskData} />,
		);
		const taskHead = view1.container.querySelector("[data-task-notice-head]");
		expect(taskHead?.getAttribute("role")).toBeNull();
		expect(taskHead?.getAttribute("tabindex")).toBeNull();
		view1.unmount();

		const teamData = { title: "Team status", summary: [], expandable: false };
		const teamMeasured = measureSystemTextCard("team_status", teamData, WIDTH, 5);
		const view2 = renderLive(
			<RenderSystemText kind="team_status" measured={teamMeasured} data={teamData} />,
		);
		const teamHead = view2.container.querySelector("[data-team-status-head]");
		expect(teamHead?.getAttribute("role")).toBeNull();
		expect(teamHead?.getAttribute("tabindex")).toBeNull();
		view2.unmount();
	});
});
