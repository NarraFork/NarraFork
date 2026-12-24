/**
 * 「合并」 (P1a) on the client: the button sends the coordinator the localized merge request as the
 * current person's message (the ordinary message route, no composer), with a light toast on
 * success and an error toast on failure; only for people who may write to the project; the
 * message wording (`mergeRequestMessage`).
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
	defaultScheduler,
	notifyManager,
	QueryClient,
	QueryClientProvider,
} from "@tanstack/react-query";
import { createInstance } from "i18next";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { api } from "../../lib/api";
import en from "../../locales/en/projects.json";
import zh from "../../locales/zh-CN/projects.json";
import { MERGE_REQUEST_TITLE_MAX, mergeRequestMessage } from "./team-page-model";
import { MergeRequestButton } from "./TeamMergeRequest";

const keys = [
	"window",
	"document",
	"navigator",
	"IS_REACT_ACT_ENVIRONMENT",
	"requestAnimationFrame",
	"cancelAnimationFrame",
] as const;
const originals = keys.map(
	(key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
);
afterAll(() => {
	notifyManager.setScheduler(defaultScheduler);
	for (const [key, descriptor] of originals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
});

const spies: Array<{ mockRestore: () => void }> = [];
afterEach(() => {
	for (const spy of spies.splice(0)) spy.mockRestore();
});

async function i18nFor(lng: "en" | "zh-CN") {
	const i18n = createInstance();
	await i18n.init({
		lng,
		resources: { en: { projects: en }, "zh-CN": { projects: zh } },
		defaultNS: "projects",
		interpolation: { escapeValue: false },
	});
	return i18n;
}

async function mount(
	lng: "en" | "zh-CN",
	item: { id: string; title: string; branch: string | null },
	canWrite = true,
) {
	const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
	Object.assign(globalThis, {
		window,
		document: window.document,
		navigator: window.navigator,
		IS_REACT_ACT_ENVIRONMENT: true,
		// Mantine's loader transition; linkedom has no frames.
		requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
		cancelAnimationFrame: (handle: number) => clearTimeout(handle),
	});
	const i18n = await i18nFor(lng);
	const root = createRoot(window.document.getElementById("root") as unknown as Element);
	// Deliver mutation notifications within async act, before linkedom is torn down.
	notifyManager.setScheduler(queueMicrotask);
	const client = new QueryClient();
	// The project as read: 合并 shows only to people who may write to it.
	client.setQueryData(["projects", "p"], { id: "p", canWrite });
	act(() => {
		root.render(
			<I18nextProvider i18n={i18n}>
				<QueryClientProvider client={client}>
					<MantineProvider>
						<MergeRequestButton projectId="p" teamId="lead" item={item} base="main" />
					</MantineProvider>
				</QueryClientProvider>
			</I18nextProvider>,
		);
	});
	const button = window.document.querySelector('[data-testid="team-ask-merge"]') as unknown as {
		textContent: string;
		click: () => void;
	};
	return { button, unmount: () => act(() => root.unmount()) };
}

describe("the merge request message", () => {
	test("title on one line, the item id, the branch when there is one, the base", () => {
		expect(
			mergeRequestMessage({ id: "w1", title: "Parse\nthe  CSV ", branch: "team/csv" }, "main"),
		).toEqual({
			key: "teams.page.askMerge.message",
			values: { title: "Parse the CSV", itemId: "w1", branch: "team/csv", base: "main" },
		});
		expect(mergeRequestMessage({ id: "w1", title: "x", branch: null }, "dev")).toEqual({
			key: "teams.page.askMerge.messageNoBranch",
			values: { title: "x", itemId: "w1", base: "dev" },
		});
		const long = mergeRequestMessage({ id: "w", title: "a".repeat(500), branch: null }, "main");
		expect(long.values.title).toHaveLength(MERGE_REQUEST_TITLE_MAX);
		expect(long.values.title.endsWith("…")).toBe(true);
	});
});

describe("合并 sends the request to the coordinator", () => {
	test("as the person's message, with a success toast", async () => {
		const send = spyOn(api, "sendNarratorMessage").mockResolvedValue({} as never);
		const toast = spyOn(notifications, "show").mockImplementation(() => "");
		spies.push(send, toast);
		const { button, unmount } = await mount("zh-CN", {
			id: "r",
			title: "Ship it",
			branch: "team/ship",
		});
		expect(button.textContent).toContain("合并");
		await act(async () => {
			button.click();
		});
		expect(send).toHaveBeenCalledTimes(1);
		expect(send.mock.calls[0]).toEqual([
			"lead",
			"请把「Ship it」（r，分支 team/ship）合并到 main。",
		]);
		expect(toast).toHaveBeenCalledTimes(1);
		expect(toast.mock.calls[0]?.[0]).toMatchObject({
			color: "green",
			message: "合并请求已发给协调者",
		});
		unmount();
	});

	test("not offered to someone who may not write to the project", async () => {
		const send = spyOn(api, "sendNarratorMessage").mockResolvedValue({} as never);
		spies.push(send);
		const { button, unmount } = await mount("en", { id: "r", title: "x", branch: null }, false);
		expect(button).toBeNull();
		expect(send).not.toHaveBeenCalled();
		unmount();
	});

	test("in English, and an error toast when it was not sent", async () => {
		const send = spyOn(api, "sendNarratorMessage").mockRejectedValue(new Error("offline"));
		const toast = spyOn(notifications, "show").mockImplementation(() => "");
		spies.push(send, toast);
		const { button, unmount } = await mount("en", { id: "r", title: "Ship it", branch: null });
		await act(async () => {
			button.click();
		});
		expect(send.mock.calls[0]).toEqual(["lead", "Please merge “Ship it” (r) into main."]);
		expect(toast.mock.calls[0]?.[0]).toMatchObject({ color: "red" });
		expect(String(toast.mock.calls[0]?.[0]?.message)).toContain("The merge request was not sent.");
		unmount();
	});
});
