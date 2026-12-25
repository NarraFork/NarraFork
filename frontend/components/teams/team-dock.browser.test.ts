/**
 * The team on a coordinator's session page, in real Chromium against the shipped SPA
 * (`dist/frontend`, run `bun run build` first) and the real application server on the isolated
 * test database (`narrator-switch-budget.browser-fixture.ts`):
 *
 *   - a first open lays out the default team column: 「等你处理」 on top (at most 40%), 「工作 |
 *     动态」 below as tabs, right of the chat; the layout survives a reload;
 *   - the panels drag like any dock panel, and the new arrangement survives a reload;
 *   - the conversation folds the coordinator's `Team` calls into chips and shows team events
 *     as dividers (team mode, provided on the session page now);
 *   - the header badge reads 「Team · N」 and its popover opens the panels; a work item opens in
 *     its own panel beside the list;
 *   - an ordinary session shows no team panel and makes no team request;
 *   - on a phone the badge's popover opens the team drawers, and a work item's drawer on top;
 *   - under Window Controls Overlay the team column's top group keeps its tabs below the window
 *     buttons, and the groups under it are left alone;
 *   - the retired team page URL redirects here (Back does not return to it); a coordinator that
 *     is gone or unreadable gets the team fallback with the way back to its project;
 *   - the sidebar's team tab opens this page with the team column and is the highlighted row; a
 *     reload of that entry is still the team visit (no session tab is registered);
 *   - upgrading a session on its own page opens the team column in place: one history entry, so
 *     Back leaves the session, and the URL keeps its search hit (`find`) and message hash;
 *   - a team visit that ends with the team disbanded is a visit to the session that stays: its
 *     session tab appears, and a reload registers it too.
 */
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { db } from "../../../server/db";
import {
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	projects,
	teamWorkEvents,
	teamWorkItems,
} from "../../../server/db/schema";
import { generateId } from "../../../server/lib/id";
import {
	exactly,
	writeRuntimeCountersSync,
} from "../../../server/services/narrator-runtime-counters";
import { narratorService } from "../../../server/services/narrator-service";
import {
	listAllRecentTabs,
	removeTabFromAllUsers,
	upsertRecentTab,
} from "../../../server/services/recent-tabs-service";
import { initTeamRepo } from "../../../server/services/teams/__tests__/team-repo.fixture";
import { createTeam } from "../../../server/services/teams/team-service";
import { testEnvironment } from "../../../tests/preload";
import {
	createSwitchBudgetFixture,
	frontendDist,
} from "../narrator/narrator-switch-budget.browser-fixture";

const executablePath =
	process.env.NF_TEST_CHROMIUM_PATH ??
	"/home/fulcrum/.cache/puppeteer/chrome/linux-146.0.7680.31/chrome-linux64/chrome";

let fixture: Awaited<ReturnType<typeof createSwitchBudgetFixture>>;
let browser: Browser;
let teamId: string;
let readyItem: string;
/** A team with no work: the one the disband case disbands. */
let emptyTeamId: string;
/** A team only the sidebar case opens (no other case records a session tab for it). */
let tabTeamId: string;
let projectId: string;
/** An ordinary session of the project: the upgrade case makes it a team. */
let soloSessionId: string;
/** Another ordinary session: upgraded in place from a search hit's URL. */
let hitSessionId: string;
let hitMessageId: string;
/** A team only opened through a team link and then disbanded. */
let visitTeamId: string;

const LAST_WORDS = "TEAM_DOCK_LAST_WORDS";
const SOLO_WORDS = "TEAM_DOCK_SOLO_WORDS";
const HIT_WORDS = "TEAM_DOCK_HIT_WORDS";

beforeAll(async () => {
	if (!existsSync(executablePath)) throw new Error(`Chromium required: ${executablePath}`);
	if (!existsSync(join(frontendDist, "index.html")))
		throw new Error("Run bun run build in this worktree first");
	fixture = await createSwitchBudgetFixture();
	const repo = initTeamRepo(mkdtempSync(join(testEnvironment.isolatedHome, "team-dock-repo-")));
	projectId = generateId();
	const now = new Date().toISOString();
	db.insert(projects)
		.values({
			id: projectId,
			name: "Team dock project",
			gitPath: repo,
			defaultBranch: "main",
			ownerUserId: fixture.userId,
			visibility: "private",
			createdAt: now,
			updatedAt: now,
		})
		.run();
	const team = await createTeam(
		{ projectId, name: "Release crew" },
		{ userId: fixture.userId, isAdmin: true },
	);
	teamId = team.id;
	emptyTeamId = (
		await createTeam(
			{ projectId, name: "Short-lived crew" },
			{ userId: fixture.userId, isAdmin: true },
		)
	).id;
	tabTeamId = (
		await createTeam({ projectId, name: "Pinned crew" }, { userId: fixture.userId, isAdmin: true })
	).id;

	soloSessionId = (
		await narratorService.create({
			title: "Solo fixer",
			cwd: repo,
			contextProjectId: projectId,
			ownerUserId: fixture.userId,
			visibility: "private",
			writeAudience: "owner",
		})
	).id;
	await narratorService.persistDisplayMessage(soloSessionId, `Working alone. ${SOLO_WORDS}`);
	hitSessionId = (
		await narratorService.create({
			title: "Search hit",
			cwd: repo,
			contextProjectId: projectId,
			ownerUserId: fixture.userId,
			visibility: "private",
			writeAudience: "owner",
		})
	).id;
	await narratorService.persistDisplayMessage(hitSessionId, `Found here. ${HIT_WORDS}`);
	const hit = db
		.select({ id: narratorMessages.id })
		.from(narratorMessages)
		.where(eq(narratorMessages.narratorId, hitSessionId))
		.get();
	if (!hit) throw new Error("the search hit's message is missing");
	hitMessageId = hit.id;
	visitTeamId = (
		await createTeam({ projectId, name: "Visited crew" }, { userId: fixture.userId, isAdmin: true })
	).id;

	// The coordinator's conversation: a request, two Team calls, an answer, a review between.
	let clock = Date.now() - 30 * 60_000;
	const at = () => {
		clock += 60_000;
		return new Date(clock).toISOString();
	};
	let seq = 0;
	const message = (role: "user" | "assistant", content: unknown[], text?: string) => {
		const id = generateId();
		db.insert(narratorMessages)
			.values({
				id,
				narratorId: teamId,
				role,
				contentJson: content,
				...(text ? { contentText: text } : {}),
				createdAt: at(),
			} as typeof narratorMessages.$inferInsert)
			.run();
		db.insert(narratorMessageRefs)
			.values({ id: generateId(), narratorId: teamId, messageId: id, seq: ++seq })
			.run();
		return id;
	};
	const teamCall = (input: Record<string, unknown>) => {
		const toolUseId = `toolu_${generateId(8)}`;
		const messageId = message("assistant", [
			{ type: "tool_use", id: toolUseId, name: "Team", input },
		]);
		db.insert(narratorToolCalls)
			.values({
				id: generateId(),
				narratorId: teamId,
				messageId,
				toolUseId,
				toolName: "Team",
				inputJson: input,
				outputJson: { ok: true },
				status: "success",
				createdAt: new Date(clock).toISOString(),
				completedAt: new Date(clock).toISOString(),
			} as typeof narratorToolCalls.$inferInsert)
			.run();
	};
	message("user", [{ type: "text", text: "Ship the export fix." }], "Ship the export fix.");
	teamCall({ action: "work.create", title: "Fix CSV export timezone" });
	teamCall({ action: "work.create", title: "Rate-limit login" });
	const created = at();
	readyItem = generateId();
	const doing = generateId();
	for (const [id, title, state] of [
		[readyItem, "Fix CSV export timezone", "ready"],
		[doing, "Rate-limit login", "in_progress"],
	] as const)
		db.insert(teamWorkItems)
			.values({ id, teamId, projectId, title, state, createdAt: created, updatedAt: created })
			.run();
	db.insert(teamWorkEvents)
		.values({
			id: generateId(),
			teamId,
			workItemId: readyItem,
			kind: "work.review",
			actorKind: "agent",
			actorId: teamId,
			detailJson: { verdict: "clear" },
			createdAt: at(),
		})
		.run();
	const words = `The export fix is ready for you. ${LAST_WORDS}`;
	message("assistant", [{ type: "text", text: words }], words);
	db.update(narrators)
		.set({ lastMessageAt: new Date(clock).toISOString() })
		.where(eq(narrators.id, teamId))
		.run();
	writeRuntimeCountersSync(db, teamId, [exactly("message_count", seq)]);

	browser = await puppeteer.launch({
		executablePath,
		headless: true,
		args: ["--no-sandbox", "--disable-dev-shm-usage"],
		timeout: 15_000,
	});
}, 90_000);

afterEach(async () => {
	// Completed pages must not keep polling while the next case is running.
	for (const context of browser?.browserContexts() ?? []) {
		if (context !== browser.defaultBrowserContext()) await context.close();
	}
});

afterAll(async () => {
	await browser?.close();
	await fixture?.close();
});

interface Opened {
	page: Page;
	requests: string[];
	errors: string[];
}

async function open(
	path: string,
	options: { phone?: boolean | number; wco?: boolean; keepStorage?: Page } = {},
): Promise<Opened> {
	const page = options.keepStorage ?? (await (await browser.createBrowserContext()).newPage());
	if (!options.keepStorage) {
		await page.setViewport(
			options.phone
				? {
						width: typeof options.phone === "number" ? options.phone : 390,
						height: 844,
						isMobile: true,
						hasTouch: true,
					}
				: { width: 1440, height: 900 },
		);
		await page.evaluateOnNewDocument(
			(token, wco) => {
				localStorage.setItem("narrafork_token", token);
				localStorage.setItem("i18nextLng", "en");
				localStorage.setItem("narrafork_lang", "en");
				if (!wco) return;
				// The installed PWA's overlay: the window buttons on the right, 33 px tall.
				Object.defineProperty(navigator, "windowControlsOverlay", {
					configurable: true,
					value: Object.assign(new EventTarget(), {
						visible: true,
						getTitlebarAreaRect: () => ({ x: 0, y: 0, width: innerWidth - 138, height: 33 }),
					}),
				});
				const media = window.matchMedia.bind(window);
				window.matchMedia = (query: string) =>
					query.includes("window-controls-overlay")
						? ({
								matches: true,
								media: query,
								addEventListener() {},
								removeEventListener() {},
								addListener() {},
								removeListener() {},
								onchange: null,
								dispatchEvent: () => false,
							} as MediaQueryList)
						: media(query);
				const vars = () => {
					document.documentElement.style.setProperty("--nf-wco-strip-height", "33px");
					document.documentElement.style.setProperty("--nf-wco-inset-right", "138px");
				};
				if (document.documentElement) vars();
				else document.addEventListener("DOMContentLoaded", vars);
			},
			fixture.token,
			options.wco === true,
		);
	}
	const requests: string[] = [];
	const errors: string[] = [];
	page.on("request", (request) => {
		const url = new URL(request.url());
		if (url.pathname.startsWith("/api/")) requests.push(url.pathname + url.search);
	});
	page.on("pageerror", (error) => errors.push(String(error)));
	await page.goto(`${fixture.url}${path}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
	return { page, requests, errors };
}

/**
 * Tap an element once it has settled on screen: a drawer slides in (Mantine's transition), and
 * on a loaded machine (CI runs two files at once) the element can exist before it has a box in
 * the viewport, which puppeteer refuses to click.
 */
async function tap(page: Page, selector: string, timeout = 15_000) {
	await page.waitForFunction(
		(target) => {
			const element = document.querySelector(target);
			if (!element) return false;
			const rect = element.getBoundingClientRect();
			const key = `${Math.round(rect.left)},${Math.round(rect.top)}`;
			const state = window as unknown as { __tapRect?: Record<string, string> };
			state.__tapRect ??= {};
			const stable = state.__tapRect[target] === key;
			state.__tapRect[target] = key;
			return (
				stable &&
				rect.width > 0 &&
				rect.height > 0 &&
				rect.left >= 0 &&
				rect.right <= innerWidth + 1 &&
				rect.top >= 0 &&
				rect.bottom <= innerHeight + 1
			);
		},
		{ timeout, polling: 100 },
		selector,
	);
	await page.click(selector);
}

/** The dock's groups: their boxes and their tabs (titles, the active one first marked). */
function groups(page: Page) {
	return page.$$eval(".dv-groupview", (elements) =>
		elements.map((group) => {
			const rect = group.getBoundingClientRect();
			const tabs = [...group.querySelectorAll(".dv-tab")].map((tab) => ({
				title: tab.textContent?.trim() ?? "",
				active: tab.classList.contains("dv-active-tab"),
			}));
			return {
				left: Math.round(rect.left),
				top: Math.round(rect.top),
				width: Math.round(rect.width),
				height: Math.round(rect.height),
				tabs,
				wco: group.hasAttribute("data-nf-wco-below-controls"),
			};
		}),
	);
}
type Group = Awaited<ReturnType<typeof groups>>[number];
const holding = (all: Group[], title: string) =>
	all.find((group) => group.tabs.some((tab) => tab.title.startsWith(title)));

async function waitForTeamColumn(page: Page, words: string = LAST_WORDS) {
	await page.waitForFunction(
		(words) =>
			document.body.innerText.includes(words) &&
			!!document.querySelector("[data-testid=team-work-panel]") &&
			[...document.querySelectorAll(".dv-tab")].some((tab) =>
				tab.textContent?.includes("Needs you"),
			),
		{ timeout: 30_000 },
		words,
	);
	// The attention panel fits its height to its cards once they are read.
	await new Promise((resolve) => setTimeout(resolve, 800));
}

test("a coordinator's first open lays out the team column, which survives reload and drags", async () => {
	const { page, requests, errors } = await open(`/narrators/${teamId}`);
	await waitForTeamColumn(page);
	const first = await groups(page);
	const chat = first.find((group) => group.tabs.length <= 1 && group.left < 400) as Group;
	const attention = holding(first, "Needs you") as Group;
	const work = holding(first, "Work") as Group;
	expect(attention).toBeDefined();
	expect(work).toBeDefined();
	// One column right of the chat: 等你处理 on top, at most 40% of the dock's height.
	expect(attention.left).toBe(work.left);
	expect(attention.left).toBeGreaterThanOrEqual(chat.left + chat.width - 1);
	expect(attention.top).toBeLessThan(work.top);
	expect(attention.height).toBeLessThanOrEqual(Math.ceil(900 * 0.4) + 2);
	// 工作 and 动态 are tabs of one group, 工作 in front.
	expect(work.tabs.map((tab) => tab.title.replace(/ \(\d+\)$/, ""))).toEqual(["Work", "Activity"]);
	expect(work.tabs[0].active).toBe(true);
	// No title row inside the team panels: the tab names them and closes them.
	expect(
		await page.$$eval(
			"[data-testid=team-panel-frame]",
			(frames) =>
				frames.length > 0 && frames.every((frame) => !frame.querySelector(".nf-panel-header")),
		),
	).toBe(true);
	// The ~400 px column stacks 等你处理's cards (its own width, not the 1440 px viewport).
	const cards = await page.$eval("[data-testid=team-attention]", (element) => ({
		layout: element.getAttribute("data-card-layout"),
		direction: getComputedStyle(element.querySelector(".nf-attention-card") as Element)
			.flexDirection,
		width: Math.round(element.getBoundingClientRect().width),
	}));
	expect(cards).toMatchObject({ layout: "stacked", direction: "column" });
	expect(cards.width).toBeLessThan(640);
	// The badge counts what waits (the ready item): 「Team · 1」.
	const badge = await page.$eval("[data-testid=narrator-team-badge]", (element) => ({
		mode: element.getAttribute("data-mode"),
		waiting: element.getAttribute("data-waiting"),
		text: element.textContent,
	}));
	expect(badge).toEqual({ mode: "popover", waiting: "1", text: "Team · 1" });
	// Team mode on the session page: Team calls as chips, team events as dividers.
	await page.waitForSelector("[data-focus-chat-container] [data-testid=team-chip]", {
		timeout: 15_000,
	});
	await page.waitForSelector("[data-focus-chat-container] [data-testid=team-event]", {
		timeout: 15_000,
	});
	// The hidden 动态 tab read nothing; the summary was read once.
	expect(
		requests.filter((path) => /\/teams\/[^/]+\/events(\?|$)/.test(path) && !/kinds=/.test(path)),
	).toEqual([]);
	// One summary reader (its first read, then at most one nudge from the coordinator's socket).
	const summaries = requests.filter((path) => /\/teams\/[^/]+\/summary$/.test(path.split("?")[0]));
	expect(summaries.length).toBeGreaterThanOrEqual(1);
	expect(summaries.length).toBeLessThanOrEqual(2);

	// Reload: the same column, no team panel opened twice.
	await page.reload({ waitUntil: "domcontentloaded" });
	await waitForTeamColumn(page);
	const reloaded = await groups(page);
	expect(holding(reloaded, "Needs you")).toMatchObject({
		left: attention.left,
		top: attention.top,
		height: attention.height,
	});
	expect(holding(reloaded, "Work")?.tabs.map((tab) => tab.title.split(" (")[0])).toEqual([
		"Work",
		"Activity",
	]);

	// Drag 动态 onto the lower half of the chat: its own group under the chat.
	const tab = await page.$$eval(".dv-tab", (tabs) => {
		const target = tabs.find((element) => element.textContent?.trim() === "Activity");
		const rect = target?.getBoundingClientRect();
		return rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : null;
	});
	const chatBox = await page.$eval("[data-focus-chat-slot]", (element) => {
		const rect = element.getBoundingClientRect();
		return { x: rect.left + rect.width / 2, y: rect.bottom - 60 };
	});
	expect(tab).not.toBeNull();
	await page.setDragInterception(true);
	await page.mouse.dragAndDrop(tab as { x: number; y: number }, chatBox, { delay: 120 });
	await page.setDragInterception(false);
	await page.waitForFunction(
		() =>
			[...document.querySelectorAll(".dv-groupview")].some(
				(group) =>
					group.querySelectorAll(".dv-tab").length === 1 &&
					group.querySelector(".dv-tab")?.textContent?.trim() === "Activity",
			),
		{ timeout: 10_000 },
	);
	const dragged = await groups(page);
	const activity = holding(dragged, "Activity") as Group;
	expect(activity.left).toBeLessThan(attention.left);
	// Persisted (debounced 400 ms): the reload keeps it.
	await new Promise((resolve) => setTimeout(resolve, 700));
	await page.reload({ waitUntil: "domcontentloaded" });
	await waitForTeamColumn(page);
	const after = await groups(page);
	expect(holding(after, "Activity")).toMatchObject({ left: activity.left, top: activity.top });
	expect(holding(after, "Work")?.tabs).toHaveLength(1);

	// The badge's popover opens a panel; a work item opens in its own panel beside the list.
	await page.click("[data-testid=narrator-team-badge]");
	await page.waitForSelector("[data-testid=team-badge-popover]", { timeout: 10_000 });
	await page.click("[data-testid=team-popover-open-attention]");
	await page.waitForFunction(() => !document.querySelector("[data-testid=team-badge-popover]"), {
		timeout: 5_000,
	});
	await page.click("[data-testid=team-work-panel] [data-testid=team-work-row]");
	await page.waitForSelector("[data-testid=team-work-item]", { timeout: 15_000 });
	// The panel's tab takes the item's name a moment after its body shows.
	const itemTitles = ["Fix CSV export timezone", "Rate-limit login"];
	await page.waitForFunction(
		(titles: string[]) =>
			[...document.querySelectorAll(".dv-tab")].some((tab) =>
				titles.includes(tab.textContent?.trim() ?? ""),
			),
		{ timeout: 15_000 },
		itemTitles,
	);
	const withItem = await groups(page);
	const item = withItem.find((group) =>
		group.tabs.some((tab) => itemTitles.includes(tab.title)),
	) as Group;
	expect(item).toBeDefined();
	expect(item.tabs).toHaveLength(1);
	// The list stays in view.
	expect(holding(withItem, "Work")?.width ?? 0).toBeGreaterThan(200);
	expect(errors).toEqual([]);
}, 120_000);

test("an ordinary session shows no team panel and makes no team request", async () => {
	const { page, requests, errors } = await open(`/narrators/${fixture.ids[0]}`);
	await page.waitForFunction(() => document.body.innerText.includes("BUDGET_BODY_A_TAIL"), {
		timeout: 30_000,
	});
	await new Promise((resolve) => setTimeout(resolve, 1500));
	expect(requests.filter((path) => path.startsWith("/api/projects/"))).toEqual([]);
	expect(await page.$("[data-testid=narrator-team-badge]")).toBeNull();
	expect((await groups(page)).flatMap((group) => group.tabs.map((tab) => tab.title))).not.toContain(
		"Work",
	);
	// The team panel code is never fetched.
	const scripts = await page.evaluate(() =>
		performance
			.getEntriesByType("resource")
			.map((entry) => entry.name)
			.filter((name) => /TeamSession(Panels|Runtime)/.test(name)),
	);
	expect(scripts).toEqual([]);
	expect(errors).toEqual([]);
}, 60_000);

test("on a phone the badge's popover opens the team drawers", async () => {
	// `?team=open` has no column to lay out on a phone: it is dropped, nothing else happens.
	const { page, errors } = await open(`/narrators/${teamId}?team=open`, { phone: true });
	await page.waitForFunction(() => !location.search.includes("team="), { timeout: 15_000 });
	await page.waitForSelector("[data-testid=narrator-team-badge][data-waiting='1']", {
		timeout: 30_000,
	});
	// No dock and no permanent banner: only the badge.
	expect(await page.$(".dv-groupview")).toBeNull();
	await tap(page, "[data-testid=narrator-team-badge]");
	await page.waitForSelector("[data-testid=team-badge-popover]", { timeout: 10_000 });
	await tap(page, "[data-testid=team-popover-open-attention]");
	await page.waitForSelector("[data-testid=team-mobile-team-attention]", { timeout: 15_000 });
	await page.waitForFunction(() => document.body.innerText.includes("Fix CSV export timezone"), {
		timeout: 15_000,
	});
	// Back closes the drawer, not the page.
	await page.goBack();
	await page.waitForFunction(
		() => !document.querySelector("[data-testid=team-mobile-team-attention]"),
		{
			timeout: 5_000,
		},
	);
	expect(new URL(page.url()).pathname).toBe(`/narrators/${teamId}`);
	// The drawer's closing transition is over before the next tap.
	await new Promise((resolve) => setTimeout(resolve, 500));
	await tap(page, "[data-testid=narrator-team-badge]");
	await page.waitForSelector("[data-testid=team-popover-open-work]", { timeout: 10_000 });
	await tap(page, "[data-testid=team-popover-open-work]");
	await page.waitForSelector("[data-testid=team-work-panel] [data-testid=team-work-row]", {
		timeout: 15_000,
	});
	await tap(page, "[data-testid=team-work-panel] [data-testid=team-work-row]");
	await page.waitForSelector("[data-testid=team-work-drawer] [data-testid=team-work-item]", {
		timeout: 15_000,
	});
	const width = await page.$eval("[data-testid=team-work-item]", (element) =>
		Math.round(element.getBoundingClientRect().width),
	);
	expect(width).toBe(390);
	// Back closes the stacked drawers, never the page: the app's open overlays share one
	// same-URL history entry (`lib/history-state.ts:pushHistorySentinel`), so one Back closes
	// the work item and the work drawer under it together and lands on the conversation.
	await page.goBack();
	await page.waitForFunction(
		() =>
			!document.querySelector("[data-testid=team-work-drawer] [data-testid=team-work-item]") &&
			!document.querySelector("[data-testid=team-mobile-team-work]"),
		{ timeout: 5_000 },
	);
	expect(new URL(page.url()).pathname).toBe(`/narrators/${teamId}`);
	expect(await page.$("[data-testid=narrator-team-badge]")).not.toBeNull();
	expect(
		await page.evaluate(
			() => document.scrollingElement?.scrollWidth === document.scrollingElement?.clientWidth,
		),
	).toBe(true);
	expect(errors).toEqual([]);
}, 60_000);

test("under WCO the team column's top group keeps its tabs below the window buttons", async () => {
	const { page, errors } = await open(`/narrators/${teamId}`, { wco: true });
	await page.waitForSelector("[data-testid=team-work-panel]", { timeout: 30_000 });
	// This browser context has no saved layout: the default column again.
	await page.waitForFunction(
		() =>
			[...document.querySelectorAll(".dv-groupview")].some((group) =>
				group.hasAttribute("data-nf-wco-below-controls"),
			),
		{ timeout: 10_000 },
	);
	const all = await groups(page);
	const attention = holding(all, "Needs you") as Group;
	const work = holding(all, "Work") as Group;
	expect(attention.wco).toBe(true);
	expect(work.wco).toBe(false);
	// The chat (the primary, its strip hidden while it is alone) stays in the title bar: the
	// team column beside it never pushes it below the window buttons.
	const chat = all.find((group) => group.left < attention.left && group.top === 0) as Group;
	expect(chat).toBeDefined();
	expect(chat.wco).toBe(false);
	const tabsTop = await page.$$eval(".dv-groupview[data-nf-wco-below-controls] .dv-tab", (tabs) =>
		Math.min(...tabs.map((tab) => tab.getBoundingClientRect().top)),
	);
	expect(tabsTop).toBeGreaterThanOrEqual(33);
	// Bring 工作 to the top (close 等你处理): the mark follows the group at the top edge.
	await page.$$eval(".dv-tab", (tabs) => {
		const tab = tabs.find((element) => element.textContent?.startsWith("Needs you"));
		(tab?.querySelector(".dv-default-tab-action") as HTMLElement | null)?.click();
	});
	await page.waitForFunction(
		() =>
			[...document.querySelectorAll(".dv-groupview[data-nf-wco-below-controls] .dv-tab")].some(
				(tab) => tab.textContent?.startsWith("Work"),
			),
		{ timeout: 10_000 },
	);
	expect(errors).toEqual([]);
}, 60_000);

test("?team=open lays the team column out over a saved layout, then leaves the URL", async () => {
	const { page, errors } = await open(`/narrators/${teamId}`);
	await waitForTeamColumn(page);
	// The reader closes every team panel; that layout is saved.
	for (let guard = 0; guard < 6; guard++) {
		const closed = await page.$$eval(".dv-tab", (tabs) => {
			const tab = tabs.find((element) =>
				/^(Needs you|Work|Activity)/.test(element.textContent?.trim() ?? ""),
			);
			const action = tab?.querySelector<HTMLElement>(".dv-default-tab-action");
			action?.click();
			return !!action;
		});
		if (!closed) break;
		await new Promise((resolve) => setTimeout(resolve, 150));
	}
	await new Promise((resolve) => setTimeout(resolve, 700));
	await page.reload({ waitUntil: "domcontentloaded" });
	await page.waitForFunction((words) => document.body.innerText.includes(words), {}, LAST_WORDS);
	await new Promise((resolve) => setTimeout(resolve, 1500));
	expect(await page.$("[data-testid=team-work-panel]")).toBeNull();
	// An old team link (`?team=open`): the column again, and the parameter is replaced away.
	const before = await page.evaluate(() => history.length);
	await page.goto(`${fixture.url}/narrators/${teamId}?team=open`, {
		waitUntil: "domcontentloaded",
	});
	await waitForTeamColumn(page);
	await page.waitForFunction(() => !location.search.includes("team="), { timeout: 10_000 });
	expect(await page.evaluate(() => history.length)).toBe(before + 1);
	// A reload keeps what was opened (the parameter is gone; the layout saved the panels).
	await new Promise((resolve) => setTimeout(resolve, 700));
	await page.reload({ waitUntil: "domcontentloaded" });
	await waitForTeamColumn(page);
	expect(errors).toEqual([]);
}, 90_000);

test("the retired team page URL lands on the session with the team column; Back skips it", async () => {
	const { page, requests, errors } = await open(`/projects/${projectId}`);
	await page.waitForSelector("[data-testid=project-page]", { timeout: 30_000 });
	await page.goto(`${fixture.url}/projects/${projectId}/teams/${teamId}`, {
		waitUntil: "domcontentloaded",
	});
	await waitForTeamColumn(page);
	// Both parameters are replaced away once the column is laid out.
	await page.waitForFunction(
		(id) => location.pathname === `/narrators/${id}` && location.search === "",
		{ timeout: 10_000 },
		teamId,
	);
	// The redirect asked nothing of its own: the session page's reads are the only ones.
	expect(requests.filter((path) => path.includes(`/teams/${teamId}/page`))).toEqual([]);
	await page.goBack({ waitUntil: "domcontentloaded" });
	await page.waitForFunction(
		(id) => location.pathname === `/projects/${id}`,
		{ timeout: 10_000 },
		projectId,
	);
	expect(errors).toEqual([]);
}, 60_000);

test("a team link to a coordinator that is gone or unreadable leads back to its project", async () => {
	// Gone: an id no session has.
	const gone = await open(`/projects/${projectId}/teams/gone-team-${generateId(8)}`);
	const fallback = "[data-testid=team-session-unavailable]";
	await gone.page.waitForSelector(fallback, { timeout: 30_000 });
	expect(await gone.page.$eval(fallback, (element) => element.textContent)).toContain(
		"This team does not exist, or you do not have access to it.",
	);
	await gone.page.click(`${fallback} button`);
	await gone.page.waitForFunction(
		(id) => location.pathname === `/projects/${id}`,
		{ timeout: 10_000 },
		projectId,
	);
	await gone.page.waitForSelector("[data-testid=project-page]", { timeout: 30_000 });
	expect(gone.errors).toEqual([]);

	// On a phone too: the page drops `?team=open` only once the session has been read, so the
	// fallback still has its wording and its project.
	const phone = await open(`/projects/${projectId}/teams/gone-team-${generateId(8)}`, {
		phone: true,
	});
	await phone.page.waitForSelector(fallback, { timeout: 30_000 });
	expect(await phone.page.$eval(fallback, (element) => element.textContent)).toContain(
		"Back to the project",
	);
	expect(new URL(phone.page.url()).searchParams.get("project")).toBe(projectId);
	expect(phone.errors).toEqual([]);

	// Unreadable: the session read is refused (the fixture's user is an admin, so the refusal is
	// the server's answer as it reaches the page).
	const page = await (await browser.createBrowserContext()).newPage();
	await page.setViewport({ width: 1440, height: 900 });
	await page.evaluateOnNewDocument((token) => {
		localStorage.setItem("narrafork_token", token);
		localStorage.setItem("i18nextLng", "en");
		localStorage.setItem("narrafork_lang", "en");
	}, fixture.token);
	await page.setRequestInterception(true);
	page.on("request", (request) => {
		if (new URL(request.url()).pathname === `/api/narrators/${tabTeamId}`)
			void request.respond({
				status: 403,
				contentType: "application/json",
				body: JSON.stringify({ error: "Forbidden", code: "FORBIDDEN" }),
			});
		else void request.continue();
	});
	await page.goto(`${fixture.url}/projects/${projectId}/teams/${tabTeamId}`, {
		waitUntil: "domcontentloaded",
	});
	await page.waitForSelector(fallback, { timeout: 30_000 });
	expect(await page.$eval(fallback, (element) => element.textContent)).toContain(
		"Back to the project",
	);
	// No team column for a session the page could not read.
	expect(await page.$("[data-testid=team-work-panel]")).toBeNull();
	await page.close();
}, 90_000);

test("the sidebar's team tab opens the coordinator's session with the team column", async () => {
	await upsertRecentTab(
		fixture.userId,
		{ type: "team", id: tabTeamId, title: "Pinned crew", lastVisitedAt: Date.now() },
		{ pin: true },
	);
	const { page, errors } = await open(`/projects/${projectId}`);
	const row = `[data-tab-sort-id="team:${tabTeamId}"]`;
	await page.waitForSelector(row, { visible: true, timeout: 30_000 });
	expect(await page.$eval(row, (element) => element.getAttribute("data-tab-href"))).toBe(
		`/narrators/${tabTeamId}?team=open&project=${projectId}`,
	);
	await page.click(row);
	await page.waitForFunction(
		() =>
			!!document.querySelector("[data-testid=team-work-panel]") &&
			[...document.querySelectorAll(".dv-tab")].some((tab) =>
				tab.textContent?.includes("Needs you"),
			),
		{ timeout: 30_000 },
	);
	await page.waitForFunction(
		(id) => location.pathname === `/narrators/${id}` && location.search === "",
		{ timeout: 10_000 },
		tabTeamId,
	);
	// The team's row is the highlighted one; visiting the team recorded no session tab (that would
	// make the visitor a recipient of the coordinator's alerts).
	await page.waitForFunction(
		(selector) => {
			const element = document.querySelector(selector);
			return (
				!!element &&
				(element.hasAttribute("data-active") || !!element.querySelector("[data-active]"))
			);
		},
		{ timeout: 10_000 },
		row,
	);
	await new Promise((resolve) => setTimeout(resolve, 1000));
	expect(await page.$(`[data-tab-sort-id="narrator:${tabTeamId}"]`)).toBeNull();

	// A reload of that entry (its URL is the plain session URL now) is still the team visit: the
	// entry remembers it, so no session tab appears now either.
	await new Promise((resolve) => setTimeout(resolve, 700));
	await page.reload({ waitUntil: "domcontentloaded" });
	await page.waitForSelector("[data-testid=team-work-panel]", { timeout: 30_000 });
	await page.waitForSelector(row, { visible: true, timeout: 30_000 });
	await new Promise((resolve) => setTimeout(resolve, 1500));
	expect(await page.$(`[data-tab-sort-id="narrator:${tabTeamId}"]`)).toBeNull();
	expect(
		(await listAllRecentTabs(fixture.userId)).some(
			(tab) => tab.type === "narrator" && tab.id === tabTeamId,
		),
	).toBe(false);
	expect(errors).toEqual([]);
}, 90_000);

test("upgrading a session on its own page opens the team column in place; Back leaves it", async () => {
	const { page, errors } = await open(`/projects/${projectId}`);
	await page.waitForSelector("[data-testid=project-page]", { timeout: 30_000 });
	await page.goto(`${fixture.url}/narrators/${soloSessionId}`, { waitUntil: "domcontentloaded" });
	await page.waitForFunction(
		(words) => document.body.innerText.includes(words),
		{
			timeout: 30_000,
		},
		SOLO_WORDS,
	);
	const entries = await page.evaluate(() => history.length);
	await tap(page, "[data-testid=narrator-toolbar-more]");
	await tap(page, "[data-testid=narrator-upgrade-to-team]");
	await tap(page, "[data-testid=upgrade-team-submit]");
	await waitForTeamColumn(page, SOLO_WORDS);
	await page.waitForFunction(
		(id) => location.pathname === `/narrators/${id}` && location.search === "",
		{ timeout: 10_000 },
		soloSessionId,
	);
	// The session's entry became the team's: no second entry for the same session.
	expect(await page.evaluate(() => history.length)).toBe(entries);
	await page.goBack({ waitUntil: "domcontentloaded" });
	await page.waitForFunction(
		(id) => location.pathname === `/projects/${id}`,
		{ timeout: 10_000 },
		projectId,
	);
	expect(errors).toEqual([]);
}, 90_000);

test("upgrading in place keeps the search hit and message the URL pointed at", async () => {
	const { page, errors } = await open(`/projects/${projectId}`);
	await page.waitForSelector("[data-testid=project-page]", { timeout: 30_000 });
	const hitPath = `/narrators/${hitSessionId}?find=Found#msg-${hitMessageId}`;
	await page.goto(`${fixture.url}${hitPath}`, { waitUntil: "domcontentloaded" });
	await page.waitForFunction(
		(words) => document.body.innerText.includes(words),
		{
			timeout: 30_000,
		},
		HIT_WORDS,
	);
	const entries = await page.evaluate(() => history.length);
	await tap(page, "[data-testid=narrator-toolbar-more]");
	await tap(page, "[data-testid=narrator-upgrade-to-team]");
	await tap(page, "[data-testid=upgrade-team-submit]");
	await waitForTeamColumn(page, HIT_WORDS);
	// The team parameters are dropped again; what the URL pointed at stays.
	const kept = (expected: string) =>
		page.waitForFunction(
			(path) => location.pathname + location.search + location.hash === path,
			{ timeout: 10_000 },
			expected,
		);
	await kept(hitPath);
	expect(await page.evaluate(() => history.length)).toBe(entries);
	await page.goBack({ waitUntil: "domcontentloaded" });
	await page.waitForFunction(
		(id) => location.pathname === `/projects/${id}`,
		{ timeout: 10_000 },
		projectId,
	);
	await page.goForward({ waitUntil: "domcontentloaded" });
	await kept(hitPath);
	expect(errors).toEqual([]);
}, 90_000);

test("a team visit that ends in disbanding is a visit to the session that stays", async () => {
	const hasSessionTab = async () =>
		(await listAllRecentTabs(fixture.userId)).some(
			(tab) => tab.type === "narrator" && tab.id === visitTeamId,
		);
	const registered = async () => {
		for (let guard = 0; guard < 50 && !(await hasSessionTab()); guard++)
			await new Promise((resolve) => setTimeout(resolve, 100));
		expect(await hasSessionTab()).toBe(true);
	};
	const sessionRow = `[data-tab-sort-id="narrator:${visitTeamId}"]`;
	const { page, errors } = await open(`/narrators/${visitTeamId}?team=open&project=${projectId}`);
	await page.waitForSelector("[data-testid=team-work-panel]", { timeout: 30_000 });
	await page.waitForFunction(() => location.search === "", { timeout: 10_000 });
	await new Promise((resolve) => setTimeout(resolve, 1000));
	// While it is a team, the visit is the team's.
	expect(await page.$(sessionRow)).toBeNull();
	expect(await hasSessionTab()).toBe(false);

	await page.click("[data-testid=narrator-team-badge]");
	await page.waitForSelector("[data-testid=team-disband]", { timeout: 10_000 });
	await page.click("[data-testid=team-disband]");
	await page.waitForSelector("[data-testid=team-disband-confirm]", { timeout: 10_000 });
	await page.click("[data-testid=team-disband-confirm]");
	// The trait goes while the page is open: the session is what is being visited now.
	await page.waitForSelector(sessionRow, { visible: true, timeout: 15_000 });
	await registered();

	// A reload of the same entry (it still carries the team visit's mark) registers it as well.
	await removeTabFromAllUsers("narrator", visitTeamId);
	expect(await hasSessionTab()).toBe(false);
	await page.reload({ waitUntil: "domcontentloaded" });
	await page.waitForSelector(sessionRow, { visible: true, timeout: 30_000 });
	await registered();
	expect(errors).toEqual([]);
}, 90_000);

test("disbanding from the badge's popover keeps the session and closes its team panels", async () => {
	const { page, errors } = await open(`/narrators/${emptyTeamId}`);
	await page.waitForSelector("[data-testid=team-work-panel]", { timeout: 30_000 });
	await page.click("[data-testid=narrator-team-badge]");
	await page.waitForSelector("[data-testid=team-disband]", { timeout: 10_000 });
	await page.click("[data-testid=team-disband]");
	await page.waitForSelector("[data-testid=team-disband-confirm]", { timeout: 10_000 });
	await page.click("[data-testid=team-disband-confirm]");
	// The trait goes: the dock closes every team panel; the conversation stays on this page.
	await page.waitForFunction(
		() =>
			!document.querySelector("[data-testid=narrator-team-badge]") &&
			![...document.querySelectorAll(".dv-tab")].some((tab) =>
				/^(Needs you|Work|Activity)/.test(tab.textContent?.trim() ?? ""),
			),
		{ timeout: 15_000 },
	);
	expect(new URL(page.url()).pathname).toBe(`/narrators/${emptyTeamId}`);
	expect(await page.$("[data-testid=team-panel-gone]")).toBeNull();
	expect(errors).toEqual([]);
}, 60_000);

test("at 320 px the team keeps a header entry: the badge, or the overflow menu's item", async () => {
	const { page, errors } = await open(`/narrators/${teamId}`, { phone: 320 });
	await page.waitForFunction((words) => document.body.innerText.includes(words), {}, LAST_WORDS);
	await new Promise((resolve) => setTimeout(resolve, 1000));
	const badge = await page.$("[data-testid=narrator-team-badge]");
	console.info("team-dock 320px team entry:", badge ? "badge" : "overflow menu");
	if (badge) {
		// Painted: it must sit inside the row.
		const fits = await badge.evaluate((element) => {
			const rect = element.getBoundingClientRect();
			return rect.width > 0 && rect.right <= innerWidth && rect.left >= 0;
		});
		expect(fits).toBe(true);
	} else {
		// Dropped for room (`showTitleBadge`): the overflow menu carries the team, with its count.
		await tap(page, "[data-testid=narrator-toolbar-more]");
		await page.waitForSelector("[data-testid=narrator-team-menu]", {
			visible: true,
			timeout: 10_000,
		});
		expect(
			await page.$eval("[data-testid=narrator-team-menu]", (item) => item.textContent),
		).toContain("Team · 1");
		await tap(page, "[data-testid=narrator-team-menu]");
		await page.waitForSelector(
			"[data-testid=team-overview-drawer] [data-testid=team-badge-popover]",
			{
				timeout: 15_000,
			},
		);
		await tap(page, "[data-testid=team-popover-open-attention]");
		await page.waitForSelector("[data-testid=team-mobile-team-attention]", { timeout: 15_000 });
	}
	expect(
		await page.evaluate(
			() => document.scrollingElement?.scrollWidth === document.scrollingElement?.clientWidth,
		),
	).toBe(true);
	expect(errors).toEqual([]);
}, 60_000);
