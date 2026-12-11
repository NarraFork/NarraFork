/**
 * 「要求修改」 (P6a) in the work item drawer: the person types what should change and it is sent to
 * the coordinator as their own message (the ordinary message route, like 「合并」), worded by
 * `reviseRequestMessage`; nothing else is called (the return route is gone) and the item is not
 * touched. An error keeps the text and says it was not sent.
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { teamKeys } from "@frontend/hooks/useTeams";
import type { TeamBoardItem, TeamWorkItemDetail } from "@shared/project-teams";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createInstance } from "i18next";
import { parseHTML } from "linkedom";
import { act } from "react";
import { I18nextProvider } from "react-i18next";
import { api } from "../../lib/api";
import en from "../../locales/en/projects.json";
import zh from "../../locales/zh-CN/projects.json";

// react-dom (and everything that imports it) is loaded once a DOM exists, so React listens for
// the text area's input events as it does in a browser.
const dom = () =>
	Promise.all([
		import("react-dom/client"),
		import("@mantine/core"),
		import("@mantine/notifications"),
		import("./TeamWorkDrawer"),
	]);

const keys = [
	"window",
	"document",
	"navigator",
	"IS_REACT_ACT_ENVIRONMENT",
	"requestAnimationFrame",
	"cancelAnimationFrame",
	"getComputedStyle",
	"ResizeObserver",
	"Event",
	"HTMLElement",
	"Element",
	"Node",
	"Text",
	"fetch",
] as const;
const originals = keys.map(
	(key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
);
afterAll(() => {
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
});

const spies: Array<{ mockRestore: () => void }> = [];
afterEach(() => {
	for (const spy of spies.splice(0)) spy.mockRestore();
});

const item = {
	id: "r",
	title: "Ship\nit",
	branch: "team/ship",
	state: "ready",
} as unknown as TeamBoardItem;

const detail: TeamWorkItemDetail = {
	item,
	base: "main",
	aheadBy: 1,
	stat: null,
	files: [],
	filesMore: false,
	diffAvailable: false,
	reviews: [],
	events: [],
	eventsMore: false,
	canMessageCoordinator: true,
};

/** What the tests use of a rendered element. */
type Shown = {
	textContent: string;
	click: () => void;
	dispatchEvent: (event: unknown) => boolean;
	value: string;
	getAttribute: (name: string) => string | null;
};

async function mount(lng: "en" | "zh-CN") {
	const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
	// Every request that reaches the network (the message itself is stubbed).
	const fetched: string[] = [];
	// Mantine's scroll area and autosized text area measure; linkedom has no layout.
	const getComputedStyle = () => ({ getPropertyValue: () => "" }) as unknown as CSSStyleDeclaration;
	class ResizeObserver {
		observe() {}
		unobserve() {}
		disconnect() {}
	}
	Object.assign(window, { getComputedStyle, ResizeObserver });
	// The autosized text area listens for font loads.
	Object.defineProperty(window.document, "fonts", {
		value: { addEventListener() {}, removeEventListener() {} },
	});
	// React feature-detects input events this way when it loads (linkedom has no `oninput`).
	Object.assign(window.document, { oninput: null });
	Object.assign(globalThis, {
		getComputedStyle,
		ResizeObserver,
		Event: window.Event,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Node: window.Node,
		Text: window.Text,
		window,
		document: window.document,
		navigator: window.navigator,
		IS_REACT_ACT_ENVIRONMENT: true,
		requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
		cancelAnimationFrame: (handle: number) => clearTimeout(handle),
		fetch: async (input: unknown, init?: { method?: string }) => {
			fetched.push(`${init?.method ?? "GET"} ${String(input)}`);
			return new Response("{}", { status: 404 });
		},
	});
	const i18n = createInstance();
	await i18n.init({
		lng,
		resources: { en: { projects: en }, "zh-CN": { projects: zh } },
		defaultNS: "projects",
		interpolation: { escapeValue: false },
	});
	const [{ createRoot }, { MantineProvider }, , { TeamWorkItemView }] = await dom();
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	client.setQueryData(["projects", "p"], { id: "p", canWrite: true });
	client.setQueryData(teamKeys.workItem("lead", "r"), detail);
	const root = createRoot(window.document.getElementById("root") as unknown as Element);
	act(() => {
		root.render(
			<I18nextProvider i18n={i18n}>
				<QueryClientProvider client={client}>
					<MantineProvider>
						<TeamWorkItemView projectId="p" teamId="lead" itemId="r" enabled={false} />
					</MantineProvider>
				</QueryClientProvider>
			</I18nextProvider>,
		);
	});
	const find = (testId: string) =>
		window.document.querySelector(`[data-testid="${testId}"]`) as unknown as Shown | null;
	const type = (text: string) => {
		const area = find("team-revise-text");
		if (!area) throw new Error("no text area");
		// Set the value past React's own tracker (the element's prototype setter), so the input
		// event reads as a change.
		let proto = Object.getPrototypeOf(area) as object | null;
		let setter: ((value: string) => void) | undefined;
		while (proto && !setter) {
			setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
			proto = Object.getPrototypeOf(proto) as object | null;
		}
		if (!setter) throw new Error("no value setter");
		setter.call(area, text);
		act(() => {
			area.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
	};
	return { find, type, fetched, client, unmount: () => act(() => root.unmount()) };
}

describe("要求修改 sends the change request to the coordinator", () => {
	test("as the person's message, never through a return route; the item stays as it was", async () => {
		const send = spyOn(api, "sendNarratorMessage").mockResolvedValue({} as never);
		const { notifications } = await import("@mantine/notifications");
		const toast = spyOn(notifications, "show").mockImplementation(() => "");
		spies.push(send, toast);
		const { find, type, fetched, client, unmount } = await mount("zh-CN");
		expect(Object.keys(api)).not.toContain("returnTeamWorkItem");
		const open = find("team-drawer-revise");
		expect(open?.textContent).toContain("要求修改");
		act(() => open?.click());
		expect(find("team-revise-form")).not.toBeNull();
		// Nothing to send yet.
		expect(find("team-revise-confirm")?.getAttribute("disabled")).not.toBeNull();
		type("  用团队的时区  ");
		await act(async () => {
			find("team-revise-confirm")?.click();
			// React Query settles the mutation on a timer.
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		expect(send).toHaveBeenCalledTimes(1);
		expect(send.mock.calls[0]).toEqual(["lead", "请修改「Ship it」（r，team/ship）：用团队的时区"]);
		expect(toast.mock.calls[0]?.[0]).toMatchObject({
			color: "green",
			message: "修改要求已发给协调者",
		});
		// The form closes; nothing else was asked of the server, and the item is unchanged.
		expect(find("team-revise-form")).toBeNull();
		// (The project is read again for the merge button; nothing else reaches the server.)
		expect(fetched.filter((request) => !request.startsWith("GET /api/projects/p"))).toEqual([]);
		expect(client.getQueryData(teamKeys.workItem("lead", "r"))).toBe(detail);
		unmount();
	});

	test("in English; a failure keeps the text and says it was not sent", async () => {
		const send = spyOn(api, "sendNarratorMessage").mockRejectedValue(new Error("offline"));
		spies.push(send);
		const { find, type, unmount } = await mount("en");
		act(() => find("team-drawer-revise")?.click());
		type("Use the team zone");
		await act(async () => {
			find("team-revise-confirm")?.click();
			// React Query settles the mutation on a timer.
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		expect(send.mock.calls[0]).toEqual([
			"lead",
			"Please revise “Ship it” (r, team/ship): Use the team zone",
		]);
		expect(find("team-revise-error")?.textContent).toContain("The change request was not sent.");
		expect(find("team-revise-text")?.value).toBe("Use the team zone");
		unmount();
	});
});
