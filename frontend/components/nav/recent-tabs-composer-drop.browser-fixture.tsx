import { DndContext, useDraggable } from "@dnd-kit/core";
import { MantineProvider } from "@mantine/core";
import { notificationsStore } from "@mantine/notifications";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import type { RecentTab } from "../../hooks/recent-tabs-utils";
import { api } from "../../lib/api";
import { confirmAuthUser, setToken } from "../../lib/api/client";
import { getPanelDrag, PANEL_DROP_PRIORITY, registerPanelDropTarget } from "../../lib/panel-drag";
import { getRecentTabsScope } from "../../lib/recent-tabs-owner";
import * as composer from "../narrator/composer/NarratorComposer.browser-fixture";
import { RecentTabPinDivider } from "./RecentTabMenu";
import { RecentTabList } from "./RecentTabs";
import { useRecentTabsDrag } from "./useRecentTabsDrag";

const tabs: RecentTab[] = [
	{ type: "narrator", id: "recent-session", title: "Recent session", lastVisitedAt: 1 },
	{
		type: "subagent",
		id: "subagent-tab-id",
		narratorId: "stable-subagent-id",
		title: "Worker session",
		lastVisitedAt: 1,
	},
	{ type: "subagent", id: "legacy-child", title: "Legacy worker", lastVisitedAt: 1 },
	{ type: "narrator", id: "read-only-session", title: "Read-only session", lastVisitedAt: 1 },
	{ type: "project", id: "project-id", title: "Project", lastVisitedAt: 1 },
	{ type: "folder", id: "folder-id", title: "Folder", lastVisitedAt: 1 },
];
const query = new QueryClient();
confirmAuthUser(setToken("fixture-auth:fixture-user"), "fixture-user");
const fallbacks: string[] = [];
const moves: Array<{ key: string; target: Parameters<typeof api.moveRecentTab>[1] }> = [];
export const dividerActions: string[] = [];
let mounted = false;
let dragging: { current: boolean } | null = null;
let nativeDrops = 0;
document.addEventListener("drop", () => nativeDrops++);
api.moveRecentTab = async (key, target) => {
	moves.push({ key, target });
	return { changed: false, baseRevision: 0, revision: 0, operations: [] };
};

function DragRow({ tab }: { tab: RecentTab }) {
	const key = `${tab.type}:${tab.id}`;
	const { setNodeRef, attributes, listeners } = useDraggable({ id: key });
	return (
		<button
			type="button"
			ref={setNodeRef}
			data-tab-sort-id={key}
			{...attributes}
			{...listeners}
			style={{ display: "block", width: "100%", height: 48, touchAction: "none" }}
		>
			{tab.title}
		</button>
	);
}

function Sidebar() {
	const scope = getRecentTabsScope();
	if (!scope) throw Error("Missing composer drop scope");
	const containerRef = useRef<HTMLElement | null>(null);
	const drag = useRecentTabsDrag({
		scope,
		tabs,
		folderOptions: { displayOf: () => "expanded" },
		containerRef,
		qc: query,
		onError: () => {
			throw new Error("Unexpected sidebar mutation failure");
		},
		newFolderTitle: "Folder",
	});
	dragging = drag.draggingRef;
	useEffect(() => {
		mounted = true;
		const off = registerPanelDropTarget({
			id: "sidebar-fixture-dock",
			priority: PANEL_DROP_PRIORITY.dock,
			hitTest: () => true,
			onDrop: (state) => fallbacks.push(state.id),
		});
		return () => {
			mounted = false;
			off();
		};
	}, []);
	return (
		<DndContext
			sensors={drag.sensors}
			onDragStart={drag.onDragStart}
			onDragMove={drag.onDragMove}
			onDragEnd={drag.onDragEnd}
			onDragCancel={drag.onDragCancel}
		>
			<aside ref={containerRef} style={{ height: "100vh" }}>
				{tabs.map((tab) => (
					<DragRow key={`${tab.type}:${tab.id}`} tab={tab} />
				))}
				{location.hash === "#divider" && (
					<MantineProvider>
						<RecentTabPinDivider
							clearable
							onClear={() => dividerActions.push("clear")}
							onNew={() => dividerActions.push("new")}
							touch={false}
							t={(key) => key}
						/>
					</MantineProvider>
				)}
			</aside>
		</DndContext>
	);
}

const root = createRoot(document.getElementById("sidebar") as HTMLElement);
if (location.hash === "#touch") {
	const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
	api.getRecentTabsPage = async (section) => ({
		items: section === "work" ? tabs : [],
		revision: 0,
		hasMore: false,
	});
	root.render(
		<MantineProvider>
			<QueryClientProvider client={query}>
				<RouterContextProvider router={router}>
					<nav style={{ height: 190, overflow: "auto" }}>
						<RecentTabList filter="narrator" onNavigate={() => fallbacks.push("navigate")} />
					</nav>
				</RouterContextProvider>
			</QueryClientProvider>
		</MantineProvider>,
	);
	mounted = true;
} else root.render(<Sidebar />);

export function ready() {
	return mounted && composer.ready();
}
export function composerDropPoint(offset: number) {
	const text = document.querySelector('[role="textbox"] p')?.firstChild;
	if (!(text instanceof Text)) throw new Error("Missing drop-point text");
	const range = document.createRange();
	range.setStart(text, offset);
	range.collapse(true);
	const rect = range.getBoundingClientRect();
	return { x: rect.left, y: rect.top + rect.height / 2 };
}
export function snapshot() {
	return {
		...composer.snapshot(),
		notices: notificationsStore.getState().notifications.map((notice) => notice.message),
		drag: getPanelDrag(),
		sorting: dragging?.current ?? false,
		nativeDrops,
		fallbacks: [...fallbacks],
		moves: [...moves],
	};
}
