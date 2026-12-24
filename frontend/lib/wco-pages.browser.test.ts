/**
 * Pages beside the session page under the Window Controls Overlay, in Chromium
 * (`wco-pages.browser-fixture.tsx`: the real routes in the app's shell and shell CSS):
 *
 *   - `/messages` and the bot page fill AppShell.Main edge to edge, so they are title-bar pages
 *     like the session page: nothing scrolls, the shell's empty strip gives way, and their header
 *     bars are the title bar (the overlay's height, dragging the window, controls clickable and
 *     clear of the window buttons);
 *   - `/settings` scrolls in Main; its sticky sidebar stops below the shell's title-bar strip
 *     instead of sliding under it, and still ends inside the window;
 *   - where a column is too narrow for its controls beside the window buttons (a bot room beside
 *     a wide sidebar), the bars sit below a drag band instead: no control under the buttons;
 *   - in a narrow window the phone's menu button is in the leading title-bar row (no floating
 *     button over a drag region);
 *   - the Outline page (`/outline/$spaceId/$blockId`) is a dock filling Main: its top tab strips are
 *     the title bar (blank area drags, tabs stay clickable and draggable), a group right of the
 *     page's own drops below the window buttons, and its loading state takes the page's place.
 *
 * The test server answers the few API reads the pages make with fixed data.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import type * as Fixture from "./wco-pages.browser-fixture";

const executablePath =
	process.env.NF_TEST_CHROMIUM_PATH ??
	"/home/fulcrum/.cache/puppeteer/chrome/linux-146.0.7680.31/chrome-linux64/chrome";

/** The emulated window buttons: as tall as Windows draws them, 138 px wide. */
const WCO = { height: 33, inset: 138 };
const VIEWPORT = { width: 1280, height: 720 };

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;

const peer = { id: "u2", username: "bob", avatarColor: null, avatarImageId: null };
const room = (id: string, kind: "dm" | "bot", extra: Record<string, unknown> = {}) => ({
	id,
	kind,
	narratorId: kind === "bot" ? "bot-1" : null,
	lastMessageAt: null,
	lastMessagePreview: null,
	lastMessageSenderId: null,
	peer,
	unread: 0,
	unreadCapped: false,
	lastReadSeq: 0,
	muted: false,
	...extra,
});

/** The Outline page's space; its pages are not served (the surfaces say so). */
const outlineSpace = {
	id: "space-1",
	key: "personal-u1",
	kind: "personal",
	projectId: null,
	narratorId: null,
	label: null,
	mine: true,
	canWrite: true,
};
/** How `/api/settings/runtime` answers: the outline on, off, or not yet (the page loading). */
let runtime: "on" | "off" | "hold" = "on";

async function apiResponse(pathname: string): Promise<Response> {
	if (pathname === "/api/settings/runtime") {
		if (runtime === "hold") await new Promise(() => {});
		return Response.json({
			revision: 1,
			agent: { defaultModel: "", summaryModel: "" },
			outline: { enabled: runtime === "on" },
			requestEvidence: { autoPin: "off" },
			summaryModelAvailable: null,
		});
	}
	if (pathname === "/api/outline/spaces/space-1") return Response.json({ space: outlineSpace });
	if (pathname === "/api/auth/me")
		return Response.json({ id: "u1", username: "alice", role: "user", language: "en" });
	if (pathname === "/api/chat/rooms")
		return Response.json([room("room-1", "dm"), room("room-bot", "bot")]);
	if (pathname === "/api/chat/rooms/bot/bot-1")
		return Response.json(room("room-bot", "bot", { canPost: true }));
	if (/^\/api\/chat\/rooms\/[^/]+\/messages$/.test(pathname))
		return Response.json({ messages: [], hasMore: false, nextBeforeSeq: null });
	return Response.json({ error: "not in this fixture" }, { status: 404 });
}

beforeAll(async () => {
	if (!existsSync(executablePath)) throw new Error(`Chromium unavailable: ${executablePath}`);
	const bundle = await Bun.build({
		entrypoints: [new URL("./wco-pages.browser-fixture.tsx", import.meta.url).pathname],
		target: "browser",
		format: "esm",
		splitting: true,
		define: { "process.env.NODE_ENV": '"production"' },
	});
	if (!bundle.success) throw new Error(bundle.logs.join("\n"));
	const assets = new Map(bundle.outputs.map((output) => [`/${basename(output.path)}`, output]));
	const entry = bundle.outputs.find((output) => output.kind === "entry-point");
	if (!entry) throw new Error("fixture bundle missing");
	const script = `/${basename(entry.path)}`;
	const styles = [...assets.keys()].filter((path) => path.endsWith(".css"));
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const url = new URL(request.url);
			if (url.pathname.startsWith("/api/")) return apiResponse(url.pathname);
			if (url.pathname === "/")
				return new Response(
					`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${styles.map((s) => `<link rel="stylesheet" href="${s}">`).join("")}<style>html,body{margin:0}</style></head><body><div id="root"></div><script type="module">window.fixture=await import(${JSON.stringify(script)});</script></body></html>`,
					{ headers: { "content-type": "text/html" } },
				);
			const asset = assets.get(url.pathname);
			return asset ? new Response(asset) : new Response("Not found", { status: 404 });
		},
	});
	browser = await puppeteer.launch({ executablePath, headless: true, args: ["--no-sandbox"] });
}, 60_000);

afterAll(async () => {
	await browser?.close();
	server?.stop(true);
});

function call<T>(page: Page, fn: (f: typeof Fixture, ...args: never[]) => T, ...args: unknown[]) {
	return page.evaluate(
		`(${fn.toString()})(window.fixture, ...${JSON.stringify(args)})`,
	) as Promise<T>;
}

async function until(page: Page, what: string, fn: (f: typeof Fixture) => boolean) {
	try {
		await page.waitForFunction(`(${fn.toString()})(window.fixture)`, {
			timeout: 10_000,
			polling: 50,
		});
	} catch (error) {
		const body = await page.evaluate(() => document.body.innerText.slice(0, 2000));
		throw new Error(`until ${what}: ${body}: ${String(error)}`);
	}
}

async function openAt(
	path: string,
	wco: boolean,
	viewport: { width: number; height: number } = VIEWPORT,
	sidebarWidth = 250,
	previous?: string,
): Promise<{ page: Page; errors: string[] }> {
	const context = await browser.createBrowserContext();
	const page = await context.newPage();
	await page.setViewport(viewport);
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(String(error)));
	await page.goto(server.url.origin);
	await page.evaluate(() => localStorage.setItem("narrafork_token", "u1"));
	await page.waitForFunction(() => (window as unknown as { fixture?: unknown }).fixture);
	if (wco) await call(page, (f, g: typeof WCO) => f.setWco("right", g), WCO);
	await call(
		page,
		(f, p: string, w: number, from?: string) => f.open(p, w, from),
		path,
		sidebarWidth,
		previous,
	);
	return { page, errors };
}

/** A full-bleed page: fits Main exactly, and under WCO its header bars are the title bar. */
async function expectTitlebarPage(page: Page, where: string, wco: boolean, rows: number) {
	expect({ where, ...(await call(page, (f) => f.overflow())) }).toEqual({
		where,
		main: 0,
		document: 0,
	});
	if (!wco) {
		expect(await call(page, (f) => f.titlebarRows())).toEqual([]);
		return;
	}
	const bars = await call(page, (f) => f.titlebarRows());
	expect(bars).toHaveLength(rows);
	for (const bar of bars)
		expect({ where, ...bar }).toEqual({
			where,
			top: 0,
			height: WCO.height + 1,
			right: bar.right,
			end: bar.end,
			region: "drag",
		});
	// The bar at the window's right edge is the one that pads itself clear of the buttons.
	expect(bars.filter((bar) => bar.end).map((bar) => bar.right)).toEqual([VIEWPORT.width]);
	const controls = await call(page, (f) => f.titlebarControls());
	expect(controls.length).toBeGreaterThan(0);
	for (const control of controls)
		expect({ where, ...control }).toEqual({
			where,
			right: Math.min(control.right, VIEWPORT.width - WCO.inset),
			region: "no-drag",
		});
}

for (const wco of [false, true]) {
	const mode = wco ? "under WCO" : "without WCO";

	test(`/messages fills the shell and its two bars are the title bar (${mode})`, async () => {
		for (const [path, rows] of [
			// No room open: an empty bar beside the list's keeps the title bar across the window.
			["/messages", 2],
			["/messages?room=room-1", 2],
		] as const) {
			const { page, errors } = await openAt(path, wco);
			try {
				await until(page, "room list", () => document.body.innerText.includes("bob"));
				await until(
					page,
					"marks",
					(f) =>
						f.count("[data-nf-titlebar-row]") ===
						(document.documentElement.hasAttribute("data-nf-wco") ? 2 : 0),
				);
				await expectTitlebarPage(page, `${path} ${mode}`, wco, rows);
				expect(errors).toEqual([]);
			} finally {
				await page.close();
			}
		}
	}, 60_000);

	test(`the bot page fills the shell and its header is the title bar (${mode})`, async () => {
		const { page, errors } = await openAt("/bot", wco);
		try {
			await until(page, "header", () => document.body.innerText.includes("Helper"));
			await until(
				page,
				"marks",
				(f) =>
					f.count("[data-nf-titlebar-row]") ===
					(document.documentElement.hasAttribute("data-nf-wco") ? 1 : 0),
			);
			await expectTitlebarPage(page, `bot ${mode}`, wco, 1);
			expect(errors).toEqual([]);
		} finally {
			await page.close();
		}
	}, 60_000);

	test(`/settings: the sticky sidebar stays below the title-bar strip (${mode})`, async () => {
		const { page, errors } = await openAt("/settings/appearance", wco);
		try {
			await until(page, "page", (f) => f.count("[data-testid=settings-tall]") === 1);
			await until(page, "sidebar", (f) => f.count("[data-settings-desktop-sidebar]") === 1);
			await call(page, (f) => f.scrollMain(800));
			await new Promise((resolve) => setTimeout(resolve, 100));
			const strip = wco ? WCO.height : 0;
			const sidebar = await call(page, (f) => f.box("[data-settings-desktop-sidebar]"));
			// Stuck 16px (Main's top padding) below the strip, as it is below the window's top
			// edge without WCO, and still ending inside the window.
			expect(sidebar?.top).toBe(16 + strip);
			expect(sidebar?.bottom ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(VIEWPORT.height);
			expect(errors).toEqual([]);
		} finally {
			await page.close();
		}
	}, 60_000);
}

/** Let the title-bar hook settle (it recomputes once per frame, plus a pass after a change). */
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

test("a column too narrow beside the window buttons keeps every control below them (WCO)", async () => {
	for (const { path, width, sidebar, ready } of [
		// The example: an 850 px window, a 420 px sidebar. The room column starts at 720, the
		// buttons at 712: its bar and 「Open bot」 would be under them in the title bar.
		{ path: "/messages?room=room-bot", width: 850, sidebar: 420, ready: "Open bot" },
		{ path: "/messages?room=room-bot", width: 900, sidebar: 480, ready: "Open bot" },
		// The bot page beside the widest sidebar: 320 px for the avatar, name and monitor.
		{ path: "/bot", width: 800, sidebar: 480, ready: "Helper" },
	]) {
		const where = `${path} ${width}/${sidebar}`;
		const viewport = { width, height: 640 };
		const { page, errors } = await openAt(path, true, viewport, sidebar);
		try {
			await until(
				page,
				`${where} ready`,
				() =>
					[...document.querySelectorAll("button")].some((b) =>
						b.textContent?.includes("Open bot"),
					) || document.body.innerText.includes("Helper"),
			);
			expect(await page.evaluate(() => document.body.innerText)).toContain(ready);
			await settle();
			// The bars stay below the overlay: a band as tall as a title-bar row drags the window.
			expect({ where, band: await call(page, (f) => f.belowBand()) }).toEqual({
				where,
				band: { height: WCO.height + 1, region: "drag" },
			});
			expect({ where, ...(await call(page, (f) => f.overflow())) }).toEqual({
				where,
				main: 0,
				document: 0,
			});
			const controls = await call(page, (f) => f.pageControls());
			expect(controls.length).toBeGreaterThan(0);
			const buttonsLeft = width - WCO.inset;
			for (const control of controls)
				expect({ where, ...control }).toEqual({
					where,
					...control,
					// Nothing in the window buttons' span, every control reachable by a click.
					top: Math.max(control.top, control.right > buttonsLeft ? WCO.height + 1 : 0),
					reached: true,
					region: control.region === "drag" ? "not drag" : control.region,
				});
			expect(errors).toEqual([]);
		} finally {
			await page.close();
		}
	}
}, 60_000);

test("wide enough beside the buttons, the same pages stay the title bar (WCO)", async () => {
	for (const { path, width, sidebar } of [
		{ path: "/messages?room=room-bot", width: 1280, sidebar: 250 },
		{ path: "/bot", width: 1280, sidebar: 480 },
	]) {
		const { page, errors } = await openAt(path, true, { width, height: 640 }, sidebar);
		try {
			await until(
				page,
				`${path} ready`,
				() =>
					[...document.querySelectorAll("button")].some((b) =>
						b.textContent?.includes("Open bot"),
					) || document.body.innerText.includes("Helper"),
			);
			await settle();
			expect(await call(page, (f) => f.belowBand())).toBeNull();
			const controls = await call(page, (f) => f.pageControls());
			const inBar = controls.filter((control) => control.inTitlebarRow);
			expect(inBar.length).toBeGreaterThan(0);
			for (const control of inBar)
				expect({ path, ...control }).toEqual({
					path,
					...control,
					right: Math.min(control.right, width - WCO.inset),
					reached: true,
					region: "no-drag",
				});
			expect(errors).toEqual([]);
		} finally {
			await page.close();
		}
	}
}, 60_000);

test("phone messages: the list and room each get the full width, including direct links", async () => {
	const viewport = { width: 390, height: 844 };
	const { page, errors } = await openAt("/messages?room=room-1", false, viewport);
	const back = 'button[aria-label="Back to conversations"]';
	const row = 'main [role="button"][tabindex="0"]';
	try {
		await page.waitForSelector(back, { visible: true });
		const visibleHeaderWidths = () =>
			page.$$eval("main .nf-chat-header", (headers) =>
				headers.map((h) => h.getBoundingClientRect().width).filter(Boolean),
			);
		expect(await visibleHeaderWidths()).toEqual([viewport.width]);
		await page.click(back);
		await page.waitForSelector(row, { visible: true });
		expect(await visibleHeaderWidths()).toEqual([viewport.width]);
		expect(await page.$(back)).toBeNull();
		await page.click(row);
		await page.waitForSelector(back, { visible: true });
		expect(await visibleHeaderWidths()).toEqual([viewport.width]);
		await page.setViewport(VIEWPORT);
		await page.waitForSelector(row, { visible: true });
		expect(await visibleHeaderWidths()).toHaveLength(2);
		expect(await page.$(back)).toBeNull();
		expect(errors).toEqual([]);
	} finally {
		await page.close();
	}
}, 30_000);

test("desktop messages: selecting the open room again preserves one Back to the list", async () => {
	const { page, errors } = await openAt("/messages", false);
	const empty = '[data-testid="messages-empty-header"]';
	const row = 'main [role="button"][tabindex="0"]';
	try {
		await page.waitForSelector(row, { visible: true });
		await page.click(row);
		await page.waitForSelector(empty, { hidden: true });
		await page.click(row);
		await call(page, (f) => f.back());
		await page.waitForSelector(empty, { visible: true, timeout: 5000 });
		expect(errors).toEqual([]);
	} finally {
		await page.close();
	}
}, 30_000);

test("phone messages: room round trips do not add duplicate list entries", async () => {
	const { page, errors } = await openAt(
		"/messages?room=room-1",
		false,
		{ width: 390, height: 844 },
		250,
		"/settings/appearance",
	);
	try {
		const back = 'button[aria-label="Back to conversations"]';
		const row = 'main [role="button"][tabindex="0"]';
		// A direct link cannot pop to the previous page. After returning to the
		// list, however, each room must pop to that same list entry.
		for (let visit = 0; visit < 3; visit++) {
			await page.waitForSelector(back, { visible: true });
			await page.click(back);
			await page.waitForSelector(row, { visible: true });
			if (visit < 2) await page.click(row);
		}
		await call(page, (f) => f.back());
		await page.waitForSelector('[data-testid="settings-tall"]', { timeout: 5000 });
		expect(errors).toEqual([]);
	} finally {
		await page.close();
	}
}, 30_000);

test("a narrow window: the menu button is in the leading title-bar row and opens the drawer (WCO)", async () => {
	// Below Mantine's `sm` breakpoint the sidebar is a drawer, opened by the phone's menu button.
	const viewport = { width: 700, height: 640 };
	for (const path of ["/messages", "/messages?room=room-bot", "/bot"]) {
		const { page, errors } = await openAt(path, true, viewport);
		try {
			await until(page, `${path} menu`, (f) => f.count("[data-mobile-nav-button]") === 1);
			await until(page, `${path} marks`, (f) => f.count("[data-nf-titlebar-row]") > 0);
			await settle();
			// Inline in the page's title row, so the shell's floating fallback is not drawn over
			// a drag region.
			expect({
				path,
				fallback: await call(page, (f) => f.count("[data-mobile-nav-fallback]")),
			}).toEqual({ path, fallback: 0 });
			const menu = (await call(page, (f) => f.pageControls())).find(
				(control) => control.label === "Open navigation",
			);
			expect({ path, menu }).toEqual({
				path,
				menu: {
					label: "Open navigation",
					left: menu?.left ?? 0,
					right: Math.min(menu?.right ?? 0, viewport.width - WCO.inset),
					top: menu?.top ?? 0,
					bottom: Math.min(menu?.bottom ?? 0, WCO.height + 1),
					reached: true,
					region: "no-drag",
					inTitlebarRow: true,
				},
			});
			const before = await call(page, (f) => f.navToggleCount());
			await page.click("[data-mobile-nav-button]");
			expect(await call(page, (f) => f.navToggleCount())).toBe(before + 1);
			expect(errors).toEqual([]);
		} finally {
			await page.close();
		}
	}
}, 60_000);

const OUTLINE_PAGE = "/outline/space-1/page-1";
/** A remembered Outline dock layout: the page, and right of it a group of two outline panels. */
const OUTLINE_SPLIT = {
	version: 1,
	layout: {
		grid: {
			root: {
				type: "branch",
				data: [
					{
						type: "leaf",
						data: { id: "g1", views: ["outline-main"], activeView: "outline-main" },
						size: 700,
					},
					{
						type: "leaf",
						data: { id: "g2", views: ["odock-a", "odock-b"], activeView: "odock-a" },
						size: 330,
					},
				],
				size: 720,
			},
			width: 1030,
			height: 720,
			orientation: "HORIZONTAL",
		},
		panels: {
			"outline-main": {
				id: "outline-main",
				contentComponent: "outline-main",
				tabComponent: "outline-main",
				params: { panelType: "outline-main" },
			},
			"odock-a": {
				id: "odock-a",
				contentComponent: "outline",
				params: { panelType: "outline", spaceId: "space-1", blockId: "side-a" },
				title: "Side A",
			},
			"odock-b": {
				id: "odock-b",
				contentComponent: "outline",
				params: { panelType: "outline", spaceId: "space-1", blockId: "side-b" },
				title: "Side B",
			},
		},
		activeGroup: "g1",
	},
};

/** Open the Outline page, its dock laid out as remembered (`layout`) or the page alone. */
async function openOutline(
	wco: boolean,
	viewport: { width: number; height: number },
	layout: unknown = null,
) {
	const context = await browser.createBrowserContext();
	const page = await context.newPage();
	await page.setViewport(viewport);
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(String(error)));
	await page.goto(server.url.origin);
	await page.evaluate(
		(text: string | null) => {
			localStorage.setItem("narrafork_token", "u1");
			if (text) localStorage.setItem("narrafork_outline_dock_v1:u1", text);
		},
		layout ? JSON.stringify(layout) : null,
	);
	await page.waitForFunction(() => (window as unknown as { fixture?: unknown }).fixture);
	if (wco) await call(page, (f, g: typeof WCO) => f.setWco("right", g), WCO);
	await call(page, (f, p: string) => f.open(p), OUTLINE_PAGE);
	return { page, errors };
}

const OUTLINE_SIZES = [
	{ width: 1280, height: 720 },
	{ width: 1440, height: 900 },
];

for (const wco of [false, true]) {
	const mode = wco ? "under WCO" : "without WCO";

	test(`the Outline page fills the shell; its tab strip is the title bar (${mode})`, async () => {
		for (const viewport of OUTLINE_SIZES) {
			const where = `${viewport.width}x${viewport.height} ${mode}`;
			const { page, errors } = await openOutline(wco, viewport);
			try {
				await until(page, "dock", (f) => f.count(".dv-tab") === 1);
				await until(
					page,
					"marks",
					(f) =>
						f.count("[data-nf-titlebar-row]") ===
						(document.documentElement.hasAttribute("data-nf-wco") ? 1 : 0),
				);
				await settle();
				expect({ where, ...(await call(page, (f) => f.overflow())) }).toEqual({
					where,
					main: 0,
					document: 0,
				});
				expect({ where, strip: await call(page, (f) => f.shellStrip()) }).toEqual({
					where,
					strip: 0,
				});
				expect(errors).toEqual([]);
				const [strip, ...others] = await call(page, (f) => f.dockStrips());
				expect(others).toEqual([]);
				if (!wco) {
					// The ordinary dock: a strip at the top, nothing in a title bar.
					expect({ where, ...strip }).toEqual({
						where,
						...(strip as NonNullable<typeof strip>),
						top: 0,
						row: false,
						end: false,
						below: false,
						voidRegion: "none",
					});
					continue;
				}
				expect({ where, ...strip }).toEqual({
					where,
					...(strip as NonNullable<typeof strip>),
					top: 0,
					height: WCO.height + 1,
					right: viewport.width,
					row: true,
					end: true,
					below: false,
					// The blank strip moves the window instead of dragging the group.
					voidRegion: "drag",
					voidUserDrag: "none",
				});
				for (const tab of strip?.tabs ?? [])
					expect({ where, ...tab }).toEqual({
						where,
						...tab,
						region: "no-drag",
						draggable: true,
						reached: true,
						right: Math.min(tab.right, viewport.width - WCO.inset),
					});
			} finally {
				await page.close();
			}
		}
	}, 60_000);

	test(`the Outline page's loading and outline-off states fit the shell (${mode})`, async () => {
		const viewport = { width: 1280, height: 720 };
		try {
			for (const state of ["hold", "off"] as const) {
				runtime = state;
				const where = `${state} ${mode}`;
				const { page, errors } = await openOutline(wco, viewport);
				try {
					if (state === "off")
						await until(page, "notice", () =>
							document.body.innerText.includes("The outline is not turned on"),
						);
					else await until(page, "loader", (f) => f.count(".mantine-Loader-root") > 0);
					await settle();
					expect({ where, ...(await call(page, (f) => f.overflow())) }).toEqual({
						where,
						main: 0,
						document: 0,
					});
					// Loading takes the dock's place (a title-bar page with no rows yet); the notice
					// stays below the shell's drag strip.
					expect({
						where,
						strip: await call(page, (f) => f.shellStrip()),
						rows: await call(page, (f) => f.count("[data-nf-titlebar-row]")),
					}).toEqual({ where, strip: wco && state === "off" ? WCO.height : 0, rows: 0 });
					expect(errors).toEqual([]);
				} finally {
					await page.close();
				}
			}
		} finally {
			runtime = "on";
		}
	}, 60_000);
}

test("a split Outline dock: the page's strip is the title bar, the group right of it drops below (WCO)", async () => {
	for (const viewport of OUTLINE_SIZES) {
		const where = `${viewport.width}x${viewport.height}`;
		const { page, errors } = await openOutline(true, viewport, OUTLINE_SPLIT);
		try {
			await until(page, "dock", (f) => f.count(".dv-tab") === 3);
			await until(page, "drop", (f) => f.count("[data-nf-wco-below-controls]") > 0);
			await settle();
			expect({ where, ...(await call(page, (f) => f.overflow())) }).toEqual({
				where,
				main: 0,
				document: 0,
			});
			const strips = await call(page, (f) => f.dockStrips());
			expect(strips).toHaveLength(2);
			const [main, side] = strips as [(typeof strips)[0], (typeof strips)[0]];
			// The page's group: a title-bar row left of the side group, not at the window's edge.
			expect({ where, ...main }).toEqual({
				where,
				...main,
				top: 0,
				height: WCO.height + 1,
				row: true,
				end: false,
				below: false,
				voidRegion: "drag",
			});
			// The group under the window buttons: an ordinary strip below a title-bar-high band.
			expect({ where, ...side }).toEqual({
				where,
				...side,
				top: WCO.height + 1,
				right: viewport.width,
				row: false,
				end: false,
				below: true,
				voidRegion: "no-drag",
			});
			expect(side.left).toBe(main.right);
			// Only the top strips joined the title bar: nothing deeper in the page is marked.
			expect(await call(page, (f) => f.count("[data-nf-titlebar-row]"))).toBe(1);
			for (const tab of [...main.tabs, ...side.tabs])
				expect({ where, ...tab }).toEqual({
					where,
					...tab,
					region: "no-drag",
					draggable: true,
					reached: true,
				});
			// Nothing clickable under the window buttons.
			const buttonsLeft = viewport.width - WCO.inset;
			for (const control of await call(page, (f) => f.pageControls()))
				if (control.right > buttonsLeft)
					expect({ where, ...control }).toEqual({
						where,
						...control,
						top: Math.max(control.top, WCO.height + 1),
					});
			// The side group's tabs switch panels when clicked.
			expect(side.tabs.map((tab) => tab.active)).toEqual([true, false]);
			const target = await call(page, (f) => f.tabCenter(2));
			if (!target) throw new Error("no second side tab");
			await page.mouse.click(target.x, target.y);
			await settle();
			const after = (await call(page, (f) => f.dockStrips()))[1];
			expect(after?.tabs.map((tab) => tab.active)).toEqual([false, true]);
			expect(errors).toEqual([]);
		} finally {
			await page.close();
		}
	}
}, 60_000);

test("toggling WCO keeps the Outline dock's content under its tab strips", async () => {
	const viewport = { width: 1280, height: 720 };
	for (const [name, layout, tabs] of [
		["alone", null, 1],
		["split", OUTLINE_SPLIT, 3],
	] as const) {
		const { page, errors } = await openOutline(false, viewport, layout);
		try {
			// The wait runs in the page: its function cannot close over `tabs`.
			await until(page, `${name} dock`, (f) => f.count(".dv-tab") > 0);
			await settle();
			expect(await call(page, (f) => f.count(".dv-tab"))).toBe(tabs);
			// The side panels' titles settle once their (unserved) pages have answered.
			await until(page, `${name} titles`, () => !document.body.innerText.includes("Side "));
			await settle();
			const ordinary = await call(page, (f) => f.dockStrips());
			const gaps = async (where: string) => {
				const measured = await call(page, (f) => f.overlayGaps());
				// Every drawn panel's content layer starts where its group's content area does: a strip
				// that changed height without a relayout leaves it 5 px off (over the tabs, or a gap).
				expect({ where, measured }).toEqual({ where, measured: measured.map(() => 0) });
				expect(measured.length).toBeGreaterThan(0);
			};
			await gaps(`${name} ordinary`);
			await call(page, (f, g: typeof WCO) => f.setWco("right", g), WCO);
			await until(page, `${name} marks`, (f) => f.count("[data-nf-titlebar-row]") === 1);
			if (layout) await until(page, "drop", (f) => f.count("[data-nf-wco-below-controls]") > 0);
			await settle();
			expect((await call(page, (f) => f.dockStrips())).map((strip) => strip.top)).toEqual(
				layout ? [0, WCO.height + 1] : [0],
			);
			await gaps(`${name} WCO on`);
			await call(page, (f) => f.setWco(null));
			await until(page, `${name} unmarked`, (f) => f.count("[data-nf-titlebar-row]") === 0);
			await until(page, `${name} restored`, (f) => f.count("[data-nf-wco-below-controls]") === 0);
			await settle();
			// The ordinary look again, the main tab clickable over its whole height.
			expect(await call(page, (f) => f.dockStrips())).toEqual(ordinary);
			await gaps(`${name} WCO off`);
			expect(await call(page, (f) => f.overflow())).toEqual({ main: 0, document: 0 });
			expect(errors).toEqual([]);
		} finally {
			await page.close();
		}
	}
}, 60_000);

/**
 * A remembered layout with the page's group squeezed to the right edge (dockview's 100 px minimum)
 * beside an outline panel on its left, two tabs in it so its strip overflows.
 */
const OUTLINE_NARROW_RIGHT = {
	version: 1,
	layout: {
		grid: {
			root: {
				type: "branch",
				data: [
					{
						type: "leaf",
						data: { id: "g2", views: ["odock-a"], activeView: "odock-a" },
						size: 930,
					},
					{
						type: "leaf",
						data: { id: "g1", views: ["outline-main", "odock-b"], activeView: "outline-main" },
						size: 100,
					},
				],
				size: 720,
			},
			width: 1030,
			height: 720,
			orientation: "HORIZONTAL",
		},
		panels: {
			"outline-main": OUTLINE_SPLIT.layout.panels["outline-main"],
			"odock-a": OUTLINE_SPLIT.layout.panels["odock-a"],
			"odock-b": OUTLINE_SPLIT.layout.panels["odock-b"],
		},
		activeGroup: "g1",
	},
};

test("the page's group squeezed under the window buttons drops below them, and returns when widened (WCO)", async () => {
	const viewport = { width: 1280, height: 720 };
	const buttonsLeft = viewport.width - WCO.inset;
	const { page, errors } = await openOutline(true, viewport, OUTLINE_NARROW_RIGHT);
	try {
		await until(page, "dock", (f) => f.count(".dv-tab") === 3);
		await until(page, "drop", (f) => f.count("[data-nf-wco-below-controls]") > 0);
		await settle();
		const strips = await call(page, (f) => f.dockStrips());
		const [side, main] = strips as [(typeof strips)[0], (typeof strips)[0]];
		expect(main.right - main.left).toBeLessThan(WCO.inset);
		// The page's group is below a title-bar-high band, its tabs and overflow menu clickable.
		expect(main).toEqual({
			...main,
			top: WCO.height + 1,
			right: viewport.width,
			row: false,
			end: false,
			below: true,
			voidRegion: "no-drag",
		});
		for (const tab of main.tabs.filter((tab) => tab.right > main.left && tab.bottom > tab.top))
			expect(tab).toEqual({ ...tab, region: "no-drag", reached: tab.reached, draggable: true });
		// The active tab is wider than the 100 px group (Dockview clips it); its visible start takes
		// a click, below the band and clear of the window buttons' rows.
		const hit = await call(
			page,
			(f, x: number, y: number) => f.hitTab(x, y),
			main.left + 12,
			WCO.height + 1 + Math.round(main.height / 2),
		);
		expect(hit).toEqual({ active: true, region: "no-drag" });
		const overflow = await call(page, (f) => f.overflowControls());
		expect(overflow.length).toBeGreaterThan(0);
		for (const control of overflow)
			expect(control).toEqual({
				...control,
				top: Math.max(control.top, WCO.height + 1),
				region: "no-drag",
				reached: true,
			});
		// Nothing clickable left under the window buttons.
		for (const control of await call(page, (f) => f.pageControls()))
			if (control.right > buttonsLeft)
				expect(control).toEqual({ ...control, top: Math.max(control.top, WCO.height + 1) });
		// The group on the left stays in the title bar.
		expect(side).toEqual({ ...side, top: 0, row: true, below: false });
		expect(overflow[0]?.bottom ?? 0).toBeLessThanOrEqual(viewport.height);

		// Widened by its sash, the page's group joins the title bar again.
		const sash = await call(page, (f, x: number) => f.sashNear(x), main.left);
		if (!sash) throw new Error("no sash");
		await page.mouse.move(sash.x, sash.y);
		await page.mouse.down();
		await page.mouse.move(sash.x - 250, sash.y, { steps: 8 });
		await page.mouse.move(sash.x - 500, sash.y, { steps: 8 });
		await page.mouse.up();
		await until(page, "back", (f) => f.count("[data-nf-wco-below-controls]") === 0);
		await settle();
		const widened = (await call(page, (f) => f.dockStrips()))[1];
		expect(widened).toEqual({
			...(widened as NonNullable<typeof widened>),
			top: 0,
			height: WCO.height + 1,
			right: viewport.width,
			row: true,
			end: true,
			below: false,
		});
		for (const tab of widened?.tabs ?? [])
			expect(tab).toEqual({
				...tab,
				reached: true,
				right: Math.min(tab.right, buttonsLeft),
			});
		expect(await call(page, (f) => f.overlayGaps())).toEqual([0, 0]);
		expect(await call(page, (f) => f.overflow())).toEqual({ main: 0, document: 0 });
		expect(errors).toEqual([]);
	} finally {
		await page.close();
	}
}, 60_000);

/*
 * On a phone the connection banner sits in the same top strip as each page's title row. It
 * once spanned the whole width there and covered the menu button, so with the connection
 * down the drawer could not be opened at all. It now starts right of the button.
 */
test("a phone: the connection-lost banner leaves the menu button reachable", async () => {
	const viewport = { width: 390, height: 844 };
	for (const path of ["/messages", "/bot", "/settings", OUTLINE_PAGE]) {
		const { page, errors } = await openAt(path, false, viewport);
		try {
			await until(page, `${path} menu`, (f) => f.menuButtons().length === 1);
			await call(page, (f) => f.setConnectionLost(true));
			await until(page, `${path} banner`, (f) => f.connectionBanner() !== null);
			const [menu] = await call(page, (f) => f.menuButtons());
			const banner = await call(page, (f) => f.connectionBanner());
			expect({ path, reached: menu?.reached }).toEqual({ path, reached: true });
			expect(banner?.left ?? 0).toBeGreaterThan(menu?.right ?? viewport.width);
			expect(banner?.right ?? viewport.width).toBeLessThanOrEqual(viewport.width);
			const before = await call(page, (f) => f.navToggleCount());
			await page.click("[data-mobile-nav-button], [data-mobile-nav-fallback]");
			expect(await call(page, (f) => f.navToggleCount())).toBe(before + 1);
			// The banner can be closed, and stays closed for this outage.
			await page.click("[data-ws-connection-alert] .mantine-Alert-closeButton");
			await until(page, `${path} dismissed`, (f) => f.connectionBanner() === null);
			await call(page, (f) => f.setConnectionLost(false));
			expect(errors).toEqual([]);
		} finally {
			await page.close();
		}
	}
}, 60_000);

test("a narrow window: the connection-lost banner stays below the title bar (WCO)", async () => {
	// The native window buttons cover the top-right of the title-bar strip, and the page's own
	// title row (with the menu button) fills the rest; the banner must not cover either.
	const viewport = { width: 700, height: 640 };
	for (const path of ["/messages", "/bot"]) {
		const { page, errors } = await openAt(path, true, viewport);
		try {
			await until(page, `${path} menu`, (f) => f.menuButtons().length === 1);
			await call(page, (f) => f.setConnectionLost(true));
			await until(page, `${path} banner`, (f) => f.connectionBanner() !== null);
			const banner = await call(page, (f) => f.connectionBanner());
			expect({ path, belowTitlebar: (banner?.top ?? 0) >= WCO.height + 1 }).toEqual({
				path,
				belowTitlebar: true,
			});
			const [menu] = await call(page, (f) => f.menuButtons());
			expect({ path, reached: menu?.reached }).toEqual({ path, reached: true });
			// Its own buttons are clickable, not under the native controls.
			await page.click("[data-ws-connection-alert] .mantine-Alert-closeButton");
			await until(page, `${path} dismissed`, (f) => f.connectionBanner() === null);
			await call(page, (f) => f.setConnectionLost(false));
			expect(errors).toEqual([]);
		} finally {
			await page.close();
		}
	}
}, 60_000);
