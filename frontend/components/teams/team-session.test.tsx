/**
 * The team on a coordinator's session page, rendered with React and the real Mantine:
 *   - `teamSessionTarget` gates it (not remote, not a subagent, the `team` trait, a project);
 *   - `TeamSessionProvider` reads nothing for an ordinary session, reads the summary exactly
 *     once for a coordinator, publishes it, and provides the team mode without ever suspending
 *     the page while the `projects` namespace loads;
 *   - each team panel reads only while visible (the dock keeps hidden tabs mounted);
 *   - the header badge's popover form: 「团队 · N」 in amber, the status, the panels, running
 *     sessions, pin / pause all / settings / disband (members only) and the project page.
 */
import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
	TeamActivityPage,
	TeamBoardColumnPage,
	TeamBoardItem,
	TeamDetail,
	TeamPageSummary,
} from "@shared/project-teams";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import { createInstance, type i18n as I18n } from "i18next";
import { parseHTML } from "linkedom";
import { act, type PropsWithChildren, type ReactNode, useContext, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider, initReactI18next } from "react-i18next";

mock.module("../../lib/narrator-ws-manager", () => ({
	narratorWSManager: {
		subscribe: () => ({}),
		unsubscribe: () => {},
		addListener: () => ({}),
		removeListener: () => {},
		onConnectionChange: () => () => {},
	},
}));
// Linkedom has no layout engine: only the popover's floating shell is replaced.
const originalMantine = { ...(await import("@mantine/core")) };
const TestPopover = Object.assign(
	({ children, opened }: PropsWithChildren<{ opened?: boolean }>) => (
		<div data-popover-opened={opened ? "true" : "false"}>{children}</div>
	),
	{
		Target: ({ children }: PropsWithChildren) => <>{children}</>,
		Dropdown: ({
			children,
			mah,
			style,
			"data-testid": testId,
		}: PropsWithChildren<{ mah?: string; style?: object; "data-testid"?: string }>) => (
			<div data-popover-dropdown data-testid={testId} data-mah={mah} style={style}>
				{children}
			</div>
		),
	},
);
mock.module("@mantine/core", () => ({ ...originalMantine, Popover: TestPopover }));
const { MantineProvider } = await import("@mantine/core");
const recentTabsOwner = await import("../../lib/recent-tabs-owner");
const { api } = await import("../../lib/api");
const { TeamConversationModeContext } = await import("../narrator/team-conversation-mode");
const { NarratorTeamBadge, useNarratorTeamBadge } = await import(
	"../narrator/header/NarratorTeamBadge"
);
const { TeamSessionProvider } = await import("./TeamSessionProvider");
const { attentionCardLayout, TEAM_ATTENTION_ROW_MIN_WIDTH } = await import("./TeamAttention");
const { withReadyItems } = await import("./team-page-model");
const {
	TeamActivityPanelContent,
	TeamAttentionPanelContent,
	TeamItemPanelContent,
	TeamWorkPanelContent,
} = await import("./TeamSessionPanels");
const {
	createTeamHighlightStore,
	TeamSessionContext,
	TeamSessionStateContext,
	teamSessionTarget,
	teamWaitingCount,
	teamWaitingText,
	useTeamSession,
	useTeamSessionState,
} = await import("./team-session-context");
const enNarrator = (await import("../../locales/en/narrator.json")).default;
const enProjects = (await import("../../locales/en/projects.json")).default;
const enNav = (await import("../../locales/en/nav.json")).default;

const globals = [
	"window",
	"document",
	"navigator",
	"IS_REACT_ACT_ENVIRONMENT",
	"localStorage",
	"Element",
	"HTMLElement",
	"getComputedStyle",
	"ResizeObserver",
];
const saved = globals.map(
	(key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
);
const originalApi = { ...api };
/** Observed elements (the stub reports a width only to the attention panel's own observer). */
const observed: { callback: ResizeObserverCallback; element: Element }[] = [];
function resizeAttentionPanel(width: number) {
	for (const { callback, element } of [...observed])
		if (element.getAttribute("data-testid") === "team-attention-panel")
			callback(
				[{ target: element, contentRect: { width } } as unknown as ResizeObserverEntry],
				{} as ResizeObserver,
			);
}
let scopeSpy: { mockRestore(): void } | undefined;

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
		requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
		cancelAnimationFrame: (id: number) => clearTimeout(id),
		getComputedStyle: () => ({ getPropertyValue: () => "" }),
	});
	for (const [key, value] of [
		["window", window],
		["document", document],
		["navigator", window.navigator],
		["IS_REACT_ACT_ENVIRONMENT", true],
		["localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} }],
		["Element", window.Element],
		["HTMLElement", window.HTMLElement],
		["getComputedStyle", window.getComputedStyle],
		[
			"ResizeObserver",
			class {
				callback: ResizeObserverCallback;
				constructor(callback: ResizeObserverCallback) {
					this.callback = callback;
				}
				observe(element: Element) {
					observed.push({ callback: this.callback, element });
				}
				unobserve() {}
				disconnect() {
					for (let index = observed.length - 1; index >= 0; index--)
						if (observed[index].callback === this.callback) observed.splice(index, 1);
				}
			},
		],
	] as const)
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	scopeSpy = spyOn(recentTabsOwner, "useRecentTabsScope").mockReturnValue({
		userId: "u1",
		authGeneration: 1,
		accessGeneration: 0,
	});
});

afterAll(async () => {
	// Everything React still has queued (passive effects, scheduler tasks, query results) runs
	// while the DOM globals exist: unmount, drop the queries, drain, and only then restore.
	await teardownRenders();
	Object.assign(api, originalApi);
	scopeSpy?.mockRestore();
	for (const [key, descriptor] of saved) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
});

const summary = (patch: Partial<TeamPageSummary> = {}): TeamPageSummary => ({
	teamId: "coord",
	access: "write",
	coordinatorStatus: "working",
	runningAgents: [
		{ id: "coord", title: "Release crew", status: "working" },
		{ id: "w1", title: "Pay SDK worker", status: "waiting" },
	] as TeamPageSummary["runningAgents"],
	runningCount: 2,
	pendingApprovalCount: 2,
	readyItemCount: 1,
	columnCounts: { queued: 1, in_progress: 2, review: 1, done: 3, cancelled: 0 },
	lastEventId: "e1",
	lastEventAt: "2026-11-30T00:00:00.000Z",
	coordinatorMessageCount: 4,
	coordinatorStopReason: null,
	heldWorktreeCount: 0,
	...patch,
});
const team = {
	id: "coord",
	projectId: "p1",
	name: "Release crew",
	baseBranch: "main",
	status: "active",
	coordinatorStatus: "working",
	createdBy: "u1",
	createdAt: "2026-11-01T00:00:00.000Z",
	updatedAt: "2026-11-01T00:00:00.000Z",
	access: "write",
	briefBytes: 0,
	brief: "",
	settings: {},
} as unknown as TeamDetail;

/** Every team read of the client, counted by method. */
const calls: Record<string, number> = {};
function stubTeamApi(current: () => TeamPageSummary = () => summary()) {
	for (const key of Object.keys(calls)) delete calls[key];
	const count =
		<T,>(name: string, value: () => T) =>
		(..._args: unknown[]) => {
			calls[name] = (calls[name] ?? 0) + 1;
			return Promise.resolve(value());
		};
	Object.assign(api, {
		getTeamSummary: count("summary", current),
		getProjectTeam: count("team", () => team),
		getTeamConversationEvents: count("events", () => ({ events: [], nextCursor: null })),
		getTeamBoardColumn: count(
			"board",
			(): TeamBoardColumnPage =>
				({ items: [], nextCursor: null }) as unknown as TeamBoardColumnPage,
		),
		getTeamApprovals: count("approvals", () => ({ approvals: [], more: false, unscanned: false })),
		getTeamWorkStats: count("stats", () => ({ stats: {} })),
		getTeamActivity: count("activity", (): TeamActivityPage => ({ events: [], nextCursor: null })),
		getTeamWorkItem: count("item", () => {
			throw new Error("not in this test");
		}),
		getTeamMembers: count("members", () => ({ members: [], more: false, canManage: false })),
	});
}

function i18nWith(resources: Record<string, unknown>, backend?: object): I18n {
	const instance = createInstance();
	if (backend) instance.use(backend as never);
	void instance.use(initReactI18next).init({
		lng: "en",
		fallbackLng: "en",
		ns: Object.keys(resources),
		defaultNS: "narrator",
		...(backend ? { partialBundledLanguages: true } : {}),
		resources: { en: resources as never },
		interpolation: { escapeValue: false },
		react: { useSuspense: true },
	});
	return instance;
}
const fullI18n = () => i18nWith({ narrator: enNarrator, projects: enProjects, nav: enNav });

const roots: Root[] = [];
const queryClients: QueryClient[] = [];

/** Let React's scheduler and pending microtasks run (inside act, so nothing warns). */
async function drain() {
	for (let round = 0; round < 3; round++)
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 10));
		});
}

/**
 * Unmount every render of the test and stop its queries (a late answer would update an
 * unmounted tree), then drain the scheduler so no task outlives the test.
 */
async function teardownRenders() {
	for (const queryClient of queryClients.splice(0)) {
		await queryClient.cancelQueries();
		queryClient.clear();
	}
	for (const root of roots.splice(0)) await act(async () => root.unmount());
	await drain();
	document.body.innerHTML = "";
}
const settle = (ms = 30) =>
	act(async () => {
		await new Promise((resolve) => setTimeout(resolve, ms));
	});
/** Settle until `ready` holds (lazy chunks and queries resolve on their own clock). */
async function until(ready: () => boolean, what: string) {
	for (let attempt = 0; attempt < 100 && !ready(); attempt++) await settle(20);
	if (!ready()) throw new Error(`timed out: ${what}`);
	// What the new state started (a query it mounted, an effect) settles inside act too.
	await drain();
}

async function mount(node: ReactNode, i18n: I18n = fullI18n()) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	roots.push(root);
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	queryClients.push(queryClient);
	const rootRoute = createRootRoute();
	const router = createRouter({
		routeTree: rootRoute.addChildren([
			createRoute({ getParentRoute: () => rootRoute, path: "narrators/$narratorId" }),
			createRoute({ getParentRoute: () => rootRoute, path: "projects/$projectId" }),
			createRoute({ getParentRoute: () => rootRoute, path: "projects/$projectId/teams/$teamId" }),
		]),
		history: createMemoryHistory({ initialEntries: ["/narrators/coord"] }),
	});
	await act(async () => {
		root.render(
			<I18nextProvider i18n={i18n}>
				<QueryClientProvider client={queryClient}>
					<MantineProvider forceColorScheme="dark">
						<RouterContextProvider router={router}>{node}</RouterContextProvider>
					</MantineProvider>
				</QueryClientProvider>
			</I18nextProvider>,
		);
	});
	return { container, root, router, queryClient };
}

afterEach(async () => {
	await teardownRenders();
});

describe("teamSessionTarget", () => {
	const coordinator = { traits: ["named", "team"], contextProjectId: "p1", variant: "default" };
	test("a primary coordinator with a project hosts its team", () => {
		expect(teamSessionTarget(coordinator, "coord", { remote: false })).toEqual({
			projectId: "p1",
			teamId: "coord",
		});
	});
	test("never in the remote build, for a subagent, without the trait or a project", () => {
		expect(teamSessionTarget(coordinator, "coord", { remote: true })).toBeNull();
		expect(
			teamSessionTarget({ ...coordinator, variant: "subagent:general" }, "coord", {
				remote: false,
			}),
		).toBeNull();
		expect(
			teamSessionTarget({ ...coordinator, traits: ["named"] }, "coord", { remote: false }),
		).toBeNull();
		expect(
			teamSessionTarget({ ...coordinator, traits: "team" }, "coord", { remote: false }),
		).toBeNull();
		expect(
			teamSessionTarget({ ...coordinator, contextProjectId: null }, "coord", { remote: false }),
		).toBeNull();
		expect(teamSessionTarget(undefined, "coord", { remote: false })).toBeNull();
		expect(teamSessionTarget(coordinator, "", { remote: false })).toBeNull();
	});
});

describe("the waiting count", () => {
	test("pending calls plus items to accept, for members only (the sidebar tab's sum)", () => {
		expect(teamWaitingCount(summary())).toBe(3);
		expect(teamWaitingCount(summary({ readyItemCount: undefined }))).toBe(2);
		expect(
			teamWaitingCount(
				summary({ access: "read", pendingApprovalCount: null, readyItemCount: null }),
			),
		).toBe(0);
		expect(teamWaitingCount(undefined)).toBe(0);
		expect(teamWaitingText(7)).toBe("7");
		expect(teamWaitingText(120)).toBe("99+");
	});
	test("the highlight store notifies only on a change", () => {
		const store = createTeamHighlightStore();
		let seen = 0;
		store.subscribe(() => seen++);
		store.set("w1");
		store.set("w1");
		store.set(null);
		expect(seen).toBe(2);
		expect(store.get()).toBeNull();
	});
});

function Probe({ onRender }: { onRender: (value: Record<string, unknown>) => void }) {
	const session = useTeamSession();
	const state = useTeamSessionState();
	const mode = useContext(TeamConversationModeContext);
	onRender({ session, state, mode });
	return <span data-testid="conversation">conversation</span>;
}

describe("TeamSessionProvider", () => {
	test("an ordinary session: children render, nothing is read, nothing is provided", async () => {
		stubTeamApi();
		let last: Record<string, unknown> = {};
		const { container } = await mount(
			<TeamSessionProvider target={null}>
				<Probe onRender={(value) => (last = value)} />
			</TeamSessionProvider>,
		);
		await settle();
		expect(container.textContent).toContain("conversation");
		expect(last).toEqual({ session: null, state: null, mode: null });
		expect(calls).toEqual({});
	});

	test("a coordinator: the summary is read once and published with the team and mode", async () => {
		stubTeamApi();
		let last: Record<string, unknown> = {};
		await mount(
			<TeamSessionProvider target={{ projectId: "p1", teamId: "coord" }}>
				<Probe onRender={(value) => (last = value)} />
				<Probe onRender={() => {}} />
			</TeamSessionProvider>,
		);
		await until(
			() => !!(last.state as { summary?: unknown } | null)?.summary && !!last.mode,
			"published",
		);
		await settle(60);
		expect(calls.summary).toBe(1);
		expect(calls.team).toBe(1);
		// The dividers' read waits for the list to report its window.
		expect(calls.events).toBeUndefined();
		expect(calls.board ?? 0).toBe(0);
		expect((last.session as { teamId: string }).teamId).toBe("coord");
		expect((last.state as { summary?: TeamPageSummary }).summary?.readyItemCount).toBe(1);
		expect((last.state as { team?: TeamDetail }).team?.name).toBe("Release crew");
		expect((last.mode as { narratorId: string } | null)?.narratorId).toBe("coord");
	});

	test("never suspends the page while the projects namespace loads", async () => {
		stubTeamApi();
		let release: (() => void) | null = null;
		const backend = {
			type: "backend",
			init() {},
			read(_language: string, namespace: string, callback: (e: null, d: unknown) => void) {
				if (namespace !== "projects") return callback(null, {});
				release = () => callback(null, enProjects);
			},
		};
		const i18n = i18nWith({ narrator: enNarrator, nav: enNav }, backend);
		let last: Record<string, unknown> = {};
		const { container } = await mount(
			<TeamSessionProvider target={{ projectId: "p1", teamId: "coord" }}>
				<Probe onRender={(value) => (last = value)} />
			</TeamSessionProvider>,
			i18n,
		);
		await until(() => !!(last.state as { summary?: unknown } | null)?.summary, "summary");
		await settle(60);
		// The conversation is on screen and the summary published; only the team mode waits.
		expect(container.textContent).toContain("conversation");
		expect((last.state as { summary?: unknown }).summary).toBeDefined();
		expect(last.mode).toBeNull();
		expect(release).not.toBeNull();
		await act(async () => release?.());
		await until(() => !!last.mode, "mode");
		expect((last.mode as { narratorId: string } | null)?.narratorId).toBe("coord");
	});
});

function TeamContext({
	children,
	state = summary(),
	load,
}: PropsWithChildren<{
	state?: TeamPageSummary;
	/** A failed load (the summary and team never read). */
	load?: { failed: true; unavailable?: boolean; retry?: () => void };
}>) {
	return (
		<TeamSessionContext.Provider
			value={{ projectId: "p1", teamId: "coord", highlight: createTeamHighlightStore() }}
		>
			<TeamSessionStateContext.Provider
				value={
					load
						? { summary: undefined, team: undefined, ...load }
						: { summary: state, team, failed: false }
				}
			>
				{children}
			</TeamSessionStateContext.Provider>
		</TeamSessionContext.Provider>
	);
}

describe("team panels read only while visible", () => {
	const panels = (visible: boolean) => (
		<TeamContext>
			<TeamAttentionPanelContent visible={visible} onOpenItem={() => {}} />
			<TeamWorkPanelContent visible={visible} onOpenItem={() => {}} />
			<TeamActivityPanelContent visible={visible} />
			<TeamItemPanelContent itemId="w1" visible={visible} onOpenItem={() => {}} />
		</TeamContext>
	);

	test("hidden tabs read nothing; shown, each reads what it lists", async () => {
		stubTeamApi();
		let show: (visible: boolean) => void = () => {};
		function Toggle() {
			const [visible, setVisible] = useState(false);
			show = setVisible;
			return panels(visible);
		}
		await mount(<Toggle />);
		await settle(60);
		expect(calls).toEqual({});
		await act(async () => show(true));
		await until(() => (calls.item ?? 0) > 0 && (calls.activity ?? 0) > 0, "reads");
		await settle(60);
		// Three open columns shared by 等你处理 and 工作, plus 等你处理's ready-only read (a member),
		// and the pending calls once.
		expect(calls.board).toBe(4);
		expect(calls.approvals).toBe(1);
		expect(calls.activity).toBe(1);
		expect(calls.item).toBe(1);
		// Never the summary: the provider owns it.
		expect(calls.summary).toBeUndefined();
	});

	test("an onlooker's panels never ask for the pending calls", async () => {
		stubTeamApi();
		await mount(
			<TeamContext
				state={summary({ access: "read", pendingApprovalCount: null, readyItemCount: null })}
			>
				<TeamAttentionPanelContent visible onOpenItem={() => {}} />
				<TeamWorkPanelContent visible onOpenItem={() => {}} />
			</TeamContext>,
		);
		await until(() => (calls.board ?? 0) >= 3, "board");
		await settle(60);
		expect(calls.board).toBe(3);
		expect(calls.approvals).toBeUndefined();
		expect(document.body.textContent).toContain("Members approve and accept");
	});
});

function BadgeHarness({ onOpenPanel }: { onOpenPanel: (kind: string) => void }) {
	const target = useNarratorTeamBadge({
		narratorId: "coord",
		narrator: { traits: ["team"], title: "Release crew" },
		projectId: "p1",
	});
	return target ? (
		<NarratorTeamBadge
			target={target}
			actions={{ onOpenPanel, onOpenCommunication: () => onOpenPanel("communication") }}
		/>
	) : null;
}

describe("the coordinator's team badge popover", () => {
	test("「Team · N」 in amber, then the status, the panels, the sessions and the actions", async () => {
		stubTeamApi();
		const opened: string[] = [];
		await mount(
			<TeamContext>
				<BadgeHarness onOpenPanel={(kind) => opened.push(kind)} />
			</TeamContext>,
		);
		await settle();
		const badge = document.querySelector('[data-testid="narrator-team-badge"]');
		expect(badge?.getAttribute("data-mode")).toBe("popover");
		expect(badge?.getAttribute("data-waiting")).toBe("3");
		expect(badge?.textContent).toBe("Team · 3");
		expect(badge?.getAttribute("aria-label")).toContain("3 things wait for you");
		// Members are read only once the popover is open.
		expect(calls.members).toBeUndefined();
		await act(async () => (badge as unknown as HTMLElement).click());
		await until(() => !!document.querySelector('[data-testid="team-badge-popover"]'), "popover");
		await settle(60);
		const popover = document.querySelector('[data-testid="team-badge-popover"]');
		expect(popover).not.toBeNull();
		expect(calls.members).toBe(1);
		const text = popover?.textContent ?? "";
		expect(text).toContain("Release crew");
		expect(document.querySelector('[data-testid="team-status"]')).not.toBeNull();
		for (const id of [
			"team-popover-open-attention",
			"team-popover-open-work",
			"team-popover-open-activity",
			"team-popover-open-communication",
			"team-pause-all",
			"team-settings",
			"team-disband",
			"team-project-page",
		])
			expect(document.querySelector(`[data-testid="${id}"]`)).not.toBeNull();
		expect(document.querySelectorAll('[data-testid="team-running-session"]')).toHaveLength(2);
		expect(text).toContain("Coordinator");
		expect(
			document.querySelector('[data-testid="team-popover-open-attention"]')?.textContent,
		).toContain("3");
		await act(async () =>
			(
				document.querySelector('[data-testid="team-popover-open-work"]') as unknown as HTMLElement
			).click(),
		);
		expect(opened).toEqual(["team-work"]);
		expect(document.querySelector('[data-testid="team-badge-popover"]')).toBeNull();
	});

	test("an onlooker: no count, no pause, settings or disband", async () => {
		stubTeamApi();
		await mount(
			<TeamContext
				state={summary({ access: "read", pendingApprovalCount: null, readyItemCount: null })}
			>
				<BadgeHarness onOpenPanel={() => {}} />
			</TeamContext>,
		);
		await settle();
		const badge = document.querySelector('[data-testid="narrator-team-badge"]');
		expect(badge?.getAttribute("data-waiting")).toBeNull();
		expect(badge?.textContent).toBe("Team");
		await act(async () => (badge as unknown as HTMLElement).click());
		await until(() => !!document.querySelector('[data-testid="team-badge-popover"]'), "popover");
		for (const id of ["team-pause-all", "team-settings", "team-disband"])
			expect(document.querySelector(`[data-testid="${id}"]`)).toBeNull();
		expect(document.querySelector('[data-testid="team-project-page"]')).not.toBeNull();
	});

	test("outside the coordinator's own page the badge stays a link", async () => {
		stubTeamApi();
		await mount(<BadgeHarness onOpenPanel={() => {}} />);
		const badge = document.querySelector('[data-testid="narrator-team-badge"]');
		expect(badge?.getAttribute("href")).toBe("/projects/p1/teams/coord");
		expect(badge?.getAttribute("data-mode")).toBeNull();
	});
});

describe("an ordinary session's cold path carries no team code", () => {
	const read = (path: string) => readFileSync(join(import.meta.dir, "..", "..", path), "utf8");
	const staticImports = (source: string) =>
		[...source.matchAll(/^import\s+(?!type\b)[^;]*?from\s+"([^"]+)";/gms)].map((m) => m[1]);
	test("the panels, popover and mobile drawers load the team UI lazily", () => {
		for (const path of [
			"components/narrator/dock/panels.tsx",
			"components/narrator/header/NarratorTeamBadge.tsx",
			"components/narrator/MobileToolPanelHost.tsx",
			"routes/narrators/$narratorId.tsx",
			"components/teams/TeamSessionProvider.tsx",
		]) {
			const imports = staticImports(read(path));
			for (const heavy of ["TeamSessionPanels", "TeamSessionRuntime", "useTeams", "team-page-"])
				expect(imports.filter((source) => source.includes(heavy))).toEqual([]);
		}
		expect(read("components/teams/TeamSessionProvider.tsx")).toContain(
			'import("./TeamSessionRuntime")',
		);
	});
	test("every team dock panel reads only while its tab is visible", () => {
		const panels = read("components/narrator/dock/panels.tsx");
		for (const name of [
			"TeamAttentionDockPanel",
			"TeamWorkDockPanel",
			"TeamActivityDockPanel",
			"TeamItemDockPanel",
		]) {
			const body = panels.slice(panels.indexOf(`export function ${name}(`));
			const end = body.indexOf("\nexport function ", 10);
			const own = end > 0 ? body.slice(0, end) : body;
			expect(own).toContain("const visible = useDockviewPanelVisible(props.api);");
			expect(own).toContain("visible={visible}");
		}
	});
});

describe("等你处理's cards follow the panel's own width", () => {
	test("stacked under 640 px of panel, beside their buttons from there on", () => {
		expect(TEAM_ATTENTION_ROW_MIN_WIDTH).toBe(640);
		expect(attentionCardLayout(0)).toBe("row");
		expect(attentionCardLayout(397)).toBe("stacked");
		expect(attentionCardLayout(639)).toBe("stacked");
		expect(attentionCardLayout(640)).toBe("row");
		expect(attentionCardLayout(1100)).toBe("row");
	});

	test("the panel re-lays its cards out when it is resized, not the viewport", async () => {
		stubTeamApi();
		Object.assign(api, {
			getTeamApprovals: () =>
				Promise.resolve({
					approvals: [
						{
							id: "call-1",
							agent: { id: "w1", title: "Pay SDK worker", status: "waiting" },
							depth: 1,
							parentId: "coord",
							toolName: "Bash",
							kind: "tool",
							preview: "pnpm --filter web add @acme/pay-sdk@3.2.0",
							questions: [],
							decisionReason: null,
							createdAt: "2026-11-30T00:00:00.000Z",
						},
					],
					more: false,
					unscanned: false,
				}),
		});
		await mount(
			<TeamContext>
				<TeamAttentionPanelContent visible onOpenItem={() => {}} />
			</TeamContext>,
		);
		const layout = () =>
			document.querySelector("[data-testid=team-attention]")?.getAttribute("data-card-layout");
		await until(() => !!layout(), "cards");
		await act(async () => resizeAttentionPanel(397));
		expect(layout()).toBe("stacked");
		expect(document.querySelector("[data-testid=team-attention] style")?.textContent).toContain(
			"flex-direction: column",
		);
		await act(async () => resizeAttentionPanel(820));
		expect(layout()).toBe("row");
		expect(document.querySelector("[data-testid=team-attention] style")).toBeNull();
	});
});

const boardItem = (patch: Partial<TeamBoardItem> = {}): TeamBoardItem =>
	({
		id: "w1",
		title: "Fix CSV export timezone",
		kind: "change",
		state: "ready",
		branch: "team/csv-1a2b3c4d",
		baseRef: "main",
		headSha: "0123456789ab",
		worker: null,
		reviewRounds: 1,
		lastReview: "clear",
		hasWorktree: true,
		exclusiveKey: null,
		createdAt: "2026-11-18T00:00:00.000Z",
		updatedAt: "2026-11-18T00:00:00.000Z",
		dependsOn: [],
		...patch,
	}) as TeamBoardItem;

describe("hidden tabs keep their finished columns and open diffs quiet", () => {
	test("an opened 已完成 column reads only while the work tab is visible", async () => {
		stubTeamApi();
		const columns: string[] = [];
		Object.assign(api, {
			getTeamBoardColumn: (_p: string, _t: string, column: string) => {
				columns.push(column);
				return Promise.resolve({ items: [], nextCursor: null });
			},
		});
		// Every item finished: the wrap-up opens 已完成 at once.
		const wrapUp = summary({
			columnCounts: { queued: 0, in_progress: 0, review: 0, done: 3, cancelled: 0 },
		});
		let show: (visible: boolean) => void = () => {};
		function Toggle() {
			const [visible, setVisible] = useState(false);
			show = setVisible;
			return (
				<TeamContext state={wrapUp}>
					<TeamWorkPanelContent visible={visible} onOpenItem={() => {}} />
				</TeamContext>
			);
		}
		await mount(<Toggle />);
		await settle(80);
		expect(
			document.querySelector("[data-testid=team-finished-done]")?.getAttribute("data-open"),
		).toBe("true");
		expect(columns).toEqual([]);
		await act(async () => show(true));
		await until(() => columns.includes("done"), "done column");
		expect(columns.filter((column) => column === "done")).toHaveLength(1);
	});

	test("an expanded file's diff is read again only once its panel is visible", async () => {
		stubTeamApi();
		let diffs = 0;
		Object.assign(api, {
			getTeamWorkItem: () =>
				Promise.resolve({
					item: boardItem(),
					base: "main",
					aheadBy: 1,
					stat: null,
					files: [{ path: "src/export.ts", added: 3, removed: 1 }],
					filesMore: false,
					diffAvailable: true,
					reviews: [],
					events: [],
					eventsMore: false,
					canReturn: false,
					dependents: [],
					dependentsMore: false,
				}),
			getTeamWorkDiff: () => {
				diffs++;
				return Promise.resolve({ text: "@@ -1 +1 @@\n-a\n+b\n", truncated: false });
			},
		});
		let show: (visible: boolean) => void = () => {};
		function Toggle() {
			const [visible, setVisible] = useState(true);
			show = setVisible;
			return (
				<TeamContext>
					<TeamItemPanelContent itemId="w1" visible={visible} onOpenItem={() => {}} />
				</TeamContext>
			);
		}
		const { queryClient } = await mount(<Toggle />);
		await until(() => !!document.querySelector("[data-testid=team-file] button"), "files");
		await act(async () =>
			(document.querySelector("[data-testid=team-file] button") as unknown as HTMLElement).click(),
		);
		await until(() => diffs === 1, "diff");
		// Hidden: the item and its open diff go stale but are not read again.
		await act(async () => show(false));
		await act(async () => {
			await queryClient.invalidateQueries({ queryKey: ["teams", "page", "coord", "work"] });
		});
		await settle(80);
		expect(diffs).toBe(1);
		await act(async () => show(true));
		await until(() => diffs === 2, "diff again");
	});
});

describe("a team that failed to load says so", () => {
	test("every panel and the popover show one line with a retry", async () => {
		stubTeamApi();
		let retries = 0;
		await mount(
			<TeamContext load={{ failed: true, retry: () => retries++ }}>
				<TeamAttentionPanelContent visible onOpenItem={() => {}} />
				<TeamWorkPanelContent visible onOpenItem={() => {}} />
				<TeamActivityPanelContent visible />
				<TeamItemPanelContent itemId="w1" visible onOpenItem={() => {}} />
				<BadgeHarness onOpenPanel={() => {}} />
			</TeamContext>,
		);
		await settle(60);
		expect(document.querySelectorAll("[data-testid=team-load-failed]")).toHaveLength(4);
		expect(document.body.textContent).toContain("Couldn't load this team.");
		// Nothing else is read for a team that could not be read.
		expect(calls).toEqual({});
		await act(async () =>
			(document.querySelector("[data-testid=team-load-retry]") as unknown as HTMLElement).click(),
		);
		expect(retries).toBe(1);
		await act(async () =>
			(
				document.querySelector("[data-testid=narrator-team-badge]") as unknown as HTMLElement
			).click(),
		);
		await until(() => !!document.querySelector("[data-testid=team-badge-popover]"), "popover");
		expect(
			document.querySelectorAll("[data-testid=team-badge-popover] [data-testid=team-load-failed]"),
		).toHaveLength(1);
	});

	test("teams unavailable on this deployment: the reason, and no retry", async () => {
		stubTeamApi();
		await mount(
			<TeamContext load={{ failed: true, unavailable: true, retry: () => {} }}>
				<TeamWorkPanelContent visible onOpenItem={() => {}} />
			</TeamContext>,
		);
		await settle(40);
		expect(
			document.querySelector("[data-testid=team-load-failed]")?.getAttribute("data-unavailable"),
		).toBe("true");
		expect(document.body.textContent).toContain("Teams are not available on this server.");
		expect(document.querySelector("[data-testid=team-load-retry]")).toBeNull();
	});
});

describe("等你处理 counts every ready item the badge counts", () => {
	test("withReadyItems adds the ready rows the board pages did not reach, once", () => {
		const a = boardItem({ id: "a", state: "in_review" });
		const b = boardItem({ id: "b" });
		const c = boardItem({ id: "c" });
		expect(withReadyItems([a, b], [b, c]).map((item) => item.id)).toEqual(["a", "b", "c"]);
		expect(withReadyItems([a], []).map((item) => item.id)).toEqual(["a"]);
	});

	test("50 older in-review items and 1 newer ready one: a merge card, not the empty line", async () => {
		stubTeamApi();
		const states: string[] = [];
		const reviewing = Array.from({ length: 50 }, (_, index) =>
			boardItem({ id: `r${index}`, title: `Review ${index}`, state: "in_review" }),
		);
		Object.assign(api, {
			getTeamBoardColumn: (
				_p: string,
				_t: string,
				column: string,
				_cursor?: string,
				state?: string,
			) => {
				states.push(`${column}:${state ?? "*"}`);
				if (column === "review" && state === "ready")
					return Promise.resolve({
						column,
						items: [boardItem({ id: "ready-1" })],
						nextCursor: null,
					});
				if (column === "review")
					return Promise.resolve({ column, items: reviewing, nextCursor: "more" });
				return Promise.resolve({ column, items: [], nextCursor: null });
			},
		});
		await mount(
			<TeamContext state={summary({ pendingApprovalCount: 0, readyItemCount: 1 })}>
				<TeamAttentionPanelContent visible onOpenItem={() => {}} />
			</TeamContext>,
		);
		await until(
			() => !!document.querySelector("[data-testid=team-attention-card][data-kind=merge]"),
			"merge card",
		);
		expect(document.querySelector("[data-testid=team-panel-empty]")).toBeNull();
		expect(
			document
				.querySelector("[data-testid=team-attention-card][data-kind=merge]")
				?.getAttribute("data-item-id"),
		).toBe("ready-1");
		expect(states).toContain("review:ready");
	});
});

describe("the popover with many running sessions", () => {
	test("the session list scrolls in its own box; the actions stay outside it", async () => {
		const agents = Array.from({ length: 20 }, (_, index) => ({
			id: `w${index}`,
			title: `Worker ${index}`,
			status: "working",
		})) as TeamPageSummary["runningAgents"];
		stubTeamApi();
		await mount(
			<TeamContext state={summary({ runningAgents: agents, runningCount: 30 })}>
				<BadgeHarness onOpenPanel={() => {}} />
			</TeamContext>,
		);
		await act(async () =>
			(
				document.querySelector("[data-testid=narrator-team-badge]") as unknown as HTMLElement
			).click(),
		);
		await until(() => !!document.querySelector("[data-testid=team-running-list]"), "list");
		const list = document.querySelector("[data-testid=team-running-list]") as Element;
		expect(list.querySelectorAll("[data-testid=team-running-session]")).toHaveLength(20);
		expect(list.outerHTML).toContain("25dvh");
		for (const id of ["team-pause-all", "team-settings", "team-disband", "team-project-page"]) {
			const action = document.querySelector(`[data-testid=${id}]`);
			expect(action).not.toBeNull();
			expect(list.contains(action)).toBe(false);
		}
		// The dropdown itself never grows past the viewport: capped, and it scrolls past the cap.
		const dropdown = document.querySelector("[data-testid=team-badge-dropdown]");
		expect(dropdown?.getAttribute("data-mah")).toBe("70dvh");
		expect(dropdown?.getAttribute("style")).toContain("overflow-y");
		expect(document.body.textContent).toContain("+10");
	});
});
