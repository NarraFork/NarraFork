/**
 * Pages beside the session page under the Window Controls Overlay, in Chromium
 * (`wco-pages.browser-fixture.tsx`: the real routes in the app's shell and shell CSS):
 *
 *   - `/messages` and the bot page fill AppShell.Main edge to edge, so they are title-bar pages
 *     like the session page: nothing scrolls, the shell's empty strip gives way, and their header
 *     bars are the title bar (the overlay's height, dragging the window, controls clickable and
 *     clear of the window buttons);
 *   - `/settings` scrolls in Main; its sticky sidebar stops below the shell's title-bar strip
 *     instead of sliding under it, and still ends inside the window.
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

function apiResponse(pathname: string): Response {
	if (pathname === "/api/auth/me")
		return Response.json({ id: "u1", username: "alice", role: "user", language: "en" });
	if (pathname === "/api/chat/rooms") return Response.json([room("room-1", "dm")]);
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

async function openAt(path: string, wco: boolean): Promise<{ page: Page; errors: string[] }> {
	const context = await browser.createBrowserContext();
	const page = await context.newPage();
	await page.setViewport(VIEWPORT);
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(String(error)));
	await page.goto(server.url.origin);
	await page.evaluate(() => localStorage.setItem("narrafork_token", "u1"));
	await page.waitForFunction(() => (window as unknown as { fixture?: unknown }).fixture);
	if (wco) await call(page, (f, g: typeof WCO) => f.setWco("right", g), WCO);
	await call(page, (f, p: string) => f.open(p), path);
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
