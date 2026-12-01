/**
 * The team dock panels' frames with a fake dockview panel api: outside a team (the session was
 * disbanded, or a stale layout) each says so in one line and closes from its button; inside one
 * there is no title row (the tab names and closes the panel), and the tab title carries the count.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import type { TeamPageSummary } from "@shared/project-teams";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createInstance } from "i18next";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider, initReactI18next } from "react-i18next";
import enCommon from "../../../locales/en/common.json";
import enNarrator from "../../../locales/en/narrator.json";

const globals = [
	"window",
	"document",
	"navigator",
	"IS_REACT_ACT_ENVIRONMENT",
	"requestAnimationFrame",
	"cancelAnimationFrame",
	"ResizeObserver",
];
const saved = globals.map(
	(key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
);
beforeAll(() => {
	const { window, document } = parseHTML("<!doctype html><html><body></body></html>");
	Object.assign(window, {
		matchMedia: () => ({
			matches: false,
			addEventListener() {},
			removeEventListener() {},
			addListener() {},
			removeListener() {},
		}),
	});
	for (const [key, value] of [
		["window", window],
		["document", document],
		["navigator", window.navigator],
		["IS_REACT_ACT_ENVIRONMENT", true],
		["requestAnimationFrame", (callback: () => void) => setTimeout(callback, 0)],
		["cancelAnimationFrame", (id: number) => clearTimeout(id)],
		[
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		],
	] as const)
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
});
afterAll(async () => {
	// Unmount, drop the queries and let React's scheduler drain before the DOM globals go.
	await teardown();
	for (const [key, descriptor] of saved) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
});

const { TeamActivityDockPanel, TeamAttentionDockPanel, TeamItemDockPanel, TeamWorkDockPanel } =
	await import("./panels");
const { TeamSessionContext, TeamSessionStateContext, createTeamHighlightStore } = await import(
	"../../teams/team-session-context"
);

function fakeApi() {
	const api = {
		title: "",
		closed: 0,
		isVisible: false,
		setTitle(title: string) {
			api.title = title;
		},
		close() {
			api.closed++;
		},
		onDidVisibilityChange: () => ({ dispose() {} }),
		updateParameters() {},
	};
	return api;
}

const i18n = createInstance();
await i18n.use(initReactI18next).init({
	lng: "en",
	resources: { en: { narrator: enNarrator, common: enCommon } },
	interpolation: { escapeValue: false },
	react: { useSuspense: false },
});

let root: Root | null = null;
let queryClient: QueryClient | null = null;
/** Unmount the last render, stop its queries and drain the scheduler inside act. */
async function teardown() {
	await queryClient?.cancelQueries();
	queryClient?.clear();
	queryClient = null;
	await act(async () => root?.unmount());
	root = null;
	for (let round = 0; round < 3; round++)
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 10));
		});
}
afterEach(teardown);

async function render(node: ReactNode) {
	await teardown();
	const container = document.createElement("div");
	document.body.replaceChildren(container);
	root = createRoot(container);
	queryClient = new QueryClient();
	const client = queryClient;
	await act(async () =>
		root?.render(
			<I18nextProvider i18n={i18n}>
				<QueryClientProvider client={client}>
					<MantineProvider>{node}</MantineProvider>
				</QueryClientProvider>
			</I18nextProvider>,
		),
	);
	return container;
}

const panels = [
	["team-attention", TeamAttentionDockPanel, { panelType: "team-attention", narratorId: "c" }],
	["team-work", TeamWorkDockPanel, { panelType: "team-work", narratorId: "c" }],
	["team-activity", TeamActivityDockPanel, { panelType: "team-activity", narratorId: "c" }],
	["team-item", TeamItemDockPanel, { panelType: "team-item", itemId: "w1" }],
] as const;

describe("team dock panels", () => {
	test("outside a team: one line and a close button (TeamPanelGone)", async () => {
		for (const [kind, Panel, params] of panels) {
			const api = fakeApi();
			// biome-ignore lint/suspicious/noExplicitAny: a fake of dockview's panel props
			const container = await render(<Panel {...({ api, params } as any)} />);
			expect(container.querySelector("[data-testid=team-panel-gone]")?.textContent).toBe(
				"This session is no longer a team.",
			);
			const close = [...container.querySelectorAll("button")].find(
				(button) => button.textContent === "Close",
			);
			expect(close).toBeDefined();
			await act(async () => (close as unknown as HTMLElement).click());
			expect(api.closed).toBe(1);
			// No title row of its own: the tab is the panel's title and close button.
			expect(container.querySelector(".nf-panel-header")).toBeNull();
			expect(container.querySelector("[data-testid=team-panel-frame]")).not.toBeNull();
			expect(kind).toBeTruthy();
		}
	});

	test("inside a team: the tab title carries the count", async () => {
		const summary = {
			teamId: "c",
			access: "write",
			coordinatorStatus: "idle",
			runningAgents: [],
			runningCount: 0,
			pendingApprovalCount: 2,
			readyItemCount: 1,
			columnCounts: { queued: 1, in_progress: 2, review: 1, done: 0, cancelled: 0 },
			lastEventId: null,
			lastEventAt: null,
		} as TeamPageSummary;
		const titles: string[] = [];
		for (const [, Panel, params] of panels.slice(0, 3)) {
			const api = fakeApi();
			await render(
				<TeamSessionContext.Provider
					value={{ projectId: "p", teamId: "c", highlight: createTeamHighlightStore() }}
				>
					<TeamSessionStateContext.Provider value={{ summary, team: undefined, failed: false }}>
						{/* biome-ignore lint/suspicious/noExplicitAny: a fake of dockview's panel props */}
						<Panel {...({ api, params } as any)} />
					</TeamSessionStateContext.Provider>
				</TeamSessionContext.Provider>,
			);
			titles.push(api.title);
		}
		expect(titles).toEqual(["Needs you (3)", "Work (4)", "Activity"]);
	});
});
