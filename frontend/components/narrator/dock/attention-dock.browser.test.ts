import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import narrator from "@frontend/locales/en/narrator.json";
import { type Browser, launch, type Page } from "puppeteer-core";

function cachedChrome() {
	const home = process.env.NARRAFORK_ORIGINAL_HOME ?? homedir();
	const cwd = process.env.PUPPETEER_CACHE_DIR ?? join(home, ".cache", "puppeteer");
	if (!existsSync(cwd)) return;
	return new Bun.Glob("chrome/*/*/chrome").scanSync({ cwd, absolute: true }).next().value;
}

// Production panel registries, attention body, session bar, auth hooks and real Dockview.
// Stand in for the heavy chat shell only, keeping the real bar and virtual list.
const chat = `export { NarratorPanel } from "./dock/attention-dock-chat.browser-fixture";`;
let browser: Browser;
let page: Page;
let server: ReturnType<typeof Bun.serve>;
let writable = true;
let summaryGate: ReturnType<typeof Promise.withResolvers<void>> | undefined;
const errors: string[] = [];
const reads: string[] = [];
beforeAll(async () => {
	const executablePath =
		process.env.NF_TEST_CHROMIUM_PATH ??
		process.env.PUPPETEER_EXECUTABLE_PATH ??
		Bun.which("chromium") ??
		Bun.which("google-chrome") ??
		cachedChrome();
	if (!executablePath)
		throw new Error("Set NF_TEST_CHROMIUM_PATH to run the Dockview browser fixture");
	const build = await Bun.build({
		entrypoints: [join(import.meta.dir, "attention-dock.browser-fixture.tsx")],
		target: "browser",
		minify: true,
		define: { "process.env.NODE_ENV": '"production"' },
		plugins: [
			{
				name: "chat-bar-only",
				setup(b) {
					b.onLoad({ filter: /[\\/]narrator[\\/]NarratorPanel\.tsx$/ }, () => ({
						loader: "tsx",
						contents: chat,
					}));
				},
			},
		],
	});
	if (!build.success) throw new Error(build.logs.map(String).join("\n").slice(0, 4000));
	const assets = new Map(build.outputs.map((o) => [`/${basename(o.path)}`, o]));
	const script = [...assets.keys()].find((path) => path.endsWith(".js"));
	const styles = [...assets.keys()].filter((path) => path.endsWith(".css"));
	if (!script || !styles.length) throw new Error("Incomplete dock fixture bundle");
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		maxRequestBodySize: 1024,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			const session = /^\/api\/narrators\/(main|child)\/ui-summary$/.exec(path)?.[1];
			if (session && request.method === "GET") {
				reads.push(session);
				await summaryGate?.promise;
				return Response.json({
					narratorId: session,
					canWrite: writable,
					activeTerminalCount: 0,
					discussion: { roomId: null, unread: 0, unreadCapped: false },
				});
			}
			if (request.method === "GET") {
				if (path === "/api/health") return Response.json({ ok: true });
				if (path === "/api/settings/runtime") return Response.json({ agent: {} });
				if (/^\/api\/narrators\/(main|child)\/rounds$/.test(path))
					return Response.json({ rounds: [], hasMore: false });
				if (path === "/api/auth/me") return Response.json({ id: "other" });
				if (path === "/api/user-preferences/ui") return Response.json({});
			}
			if (path.startsWith("/api/")) errors.push(`${request.method} ${path}`);
			if (path === "/")
				return new Response(
					`<!doctype html><html><head><meta charset="utf-8">${styles.map((path) => `<link rel="stylesheet" href="${path}">`).join("")}</head><body style="margin:0"><div id="root" style="height:100vh"></div><script type="module" src="${script}"></script></body></html>`,
					{
						headers: {
							"content-type": "text/html",
							"content-security-policy":
								"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:",
						},
					},
				);
			const asset = assets.get(path);
			return asset ? new Response(asset) : new Response(null, { status: 404 });
		},
	});
	browser = await launch({
		executablePath,
		args: ["--no-sandbox", "--disable-dev-shm-usage"],
		defaultViewport: { width: 1280, height: 800 },
		timeout: 15000,
	});
}, 60_000);
afterAll(async () => {
	try {
		await browser?.close();
	} finally {
		server?.stop(true);
	}
});
beforeEach(async () => {
	writable = true;
	reads.length = errors.length = 0;
	// A saved focus layout should survive reloads, but not cross test boundaries.
	page = await (await browser.createBrowserContext()).newPage();
	page.setDefaultTimeout(6000);
	page.on("pageerror", (e) => errors.push(String(e)));
});
afterEach(async () => {
	summaryGate?.resolve();
	summaryGate = undefined;
	try {
		expect(errors).toEqual([]);
	} finally {
		await page?.browserContext().close();
	}
});
const body = "[data-session-attention-panel]";
const main = '[data-open="main"]';
const open = `[data-session-questions] [aria-label="${narrator.attentionBar.panel}"]`;
const visibility = (visible: boolean) => page.waitForSelector(`${main}[data-visible="${visible}"]`);
const panels = () => page.evaluate(() => window.attentionDock.panels());
const save = () => page.evaluate(() => window.attentionDock.save());
const start = async (query = "") => {
	await page.goto(`${server.url.origin}/${query}`);
	if (new URLSearchParams(query).has("child")) {
		await page.waitForSelector(main);
		await page.evaluate(() => window.attentionDock.child());
	}
	await page.waitForSelector(open, { visible: true });
	await visibility(false);
	expect(await page.$('[data-no-dock="true"]')).not.toBeNull();
	expect(await panels()).toEqual([]);
	expect(reads).toEqual([]);
};

test("06: a Virtual List selection appears in the bar and the same live Dockview panel", async () => {
	await start("?transcript");
	const row = '[data-pretext-exact-message-list] [data-question-detail="q1"] input[type=checkbox]';
	await page.locator(row).click();
	await page.waitForSelector("[data-session-questions] input:checked");
	await page.click(open);
	await visibility(true);
	const selected = await page.waitForSelector(`${body} input:checked`, { visible: true });
	if (!selected) throw new Error("Missing synchronized Dockview checkbox");
	await page.click(main);
	expect(await panels()).toHaveLength(1);
	expect(await selected.evaluate((el) => el.isConnected)).toBe(true);
	await page.locator(row).click();
	await page.waitForFunction(
		(el) => el.isConnected && !(el as HTMLInputElement).checked,
		{},
		selected,
	);
}, 25_000);
test("focus: one editable panel per session, real child bridge, tab visibility and close preserve the draft", async () => {
	await start();
	await page.click(open);
	await visibility(true);
	await page.locator(`${body} input[type=checkbox]`).click();
	await page.click(main);
	expect(await panels()).toEqual([
		{ id: "ndock-attention-main:main", location: "grid", title: narrator.attentionBar.panelTitle },
	]);
	await page.evaluate(() => window.attentionDock.child());
	await visibility(false);
	await page.waitForSelector("[data-session-questions] input:checked");
	await page.locator('[data-open="child"]').click();
	await page.waitForFunction(
		(label) =>
			document.querySelector("[data-session-attention-panel]")?.textContent?.includes(label),
		{},
		narrator.attentionBar.complete,
	);
	expect((await panels()).map((p) => p.id).sort()).toEqual([
		"ndock-attention-main:child",
		"ndock-attention-main:main",
	]);
	await page.click(main);
	await visibility(true);
	await page.waitForSelector(`${body} input:checked`);
	expect(await save()).not.toContain("Private");
	await page
		.locator(".nf-panel-header button")
		.filter((b) => b.checkVisibility({ checkVisibilityCSS: true }))
		.click();
	await visibility(false);
	await page.waitForSelector("[data-session-questions] input:checked");
	expect((await panels()).map((p) => p.id)).toEqual(["ndock-attention-main:child"]);
}, 25_000);

test("merging the attention tab with chat pauses the hidden bar without remounting the chat", async () => {
	await start();
	const chat = await page.$(main);
	await page.click(open);
	await visibility(true);
	await page.locator(`${body} input[type=checkbox]`).click();
	await page.evaluate(() => window.attentionDock.showConversation(false));
	await page.waitForFunction(() => !document.querySelector("[data-session-questions]"));
	await page.waitForSelector(`${body} input:checked`, { visible: true });
	await page.evaluate(() => window.attentionDock.showConversation(true));
	await page.waitForSelector("[data-session-questions] input:checked", { visible: true });
	expect(await chat?.evaluate((node) => node.isConnected)).toBe(true);
	expect(await page.$(body)).toBeNull();
}, 25_000);

test("a same-group switch preserves the second selection through delayed authorization without reading the hidden list", async () => {
	await start("?multi");
	await page.click(open);
	await visibility(true);
	await page.evaluate(() => window.attentionDock.showConversation(false));
	await page.waitForSelector("[data-session-questions]", { hidden: true });
	await page.evaluate(() => window.attentionDock.showConversation(true));
	const second = '[data-session-question="question:q2"]';
	await page
		.locator(`[data-session-questions] [aria-label="${narrator.attentionBar.next}"]`)
		.click();
	await page.waitForSelector(`[data-session-questions] ${second}`, { visible: true });
	summaryGate = Promise.withResolvers<void>();
	const recheck = page.waitForRequest((request) => request.url().endsWith("/main/ui-summary"));
	await page.click(open);
	await recheck;
	await page.waitForFunction(() => !document.querySelector("[data-session-questions]"));
	expect(await page.$(body)).toBeNull();
	// The server holds the real HTTP request while the last editor unmounts and gcTime:0 fires.
	expect(await page.evaluate(() => window.attentionDock.readsDuringRecheck())).toBe(0);
	summaryGate.resolve();
	await page.waitForSelector(`${body} ${second}`, { visible: true });
	await page.evaluate(() => window.attentionDock.showConversation(true));
	await page.waitForSelector(`[data-session-questions] ${second}`, { visible: true });
}, 25_000);

for (const host of ["focus", "workspace"]) {
	for (const session of host === "workspace" ? ["main", "child", "cold"] : ["main", "child"]) {
		test(`${host}: return to the second tool, not the first one in the same ${session} message`, async () => {
			await start(`?transcript&multi&${host}&${session}`);
			const list = `[data-narrator-panel="${session === "child" ? "child" : "main"}"] [data-pretext-exact-message-list]`;
			await page.waitForSelector(`${list} [data-question-detail="q1"]`);
			await page.click(open);
			await page.locator(`${body} [aria-label="${narrator.attentionBar.next}"]`).click();
			if (session === "cold") {
				await page.evaluate(() => window.attentionDock.director(true));
				await page.waitForFunction((selector) => !document.querySelector(selector), {}, list);
			}
			await page.waitForSelector(`${body} [data-session-question="question:q2"]`);
			await page.locator(`${body} [aria-label="${narrator.attentionBar.more}"]`).click();
			await page.waitForSelector('[role="menuitem"]');
			const actions = await page.$$eval('[role="menuitem"]', (nodes) =>
				nodes.map((node) => node.textContent),
			);
			expect(actions).toContain(narrator.attentionBar.original);
			await page.locator('[role="menuitem"]:not([data-attention-later])').click();
			await page.waitForFunction(
				(selector) => {
					const transcript = document.querySelector(selector);
					const row = (id: string) =>
						transcript
							?.querySelector(`[data-question-detail="${id}"]`)
							?.closest("[data-nf-trace-row], [data-nf-row-key]");
					const target = row("q2");
					return (
						target?.checkVisibility({ checkVisibilityCSS: true }) &&
						target.getAnimations().length > 0 &&
						!row("q1")?.getAnimations().length
					);
				},
				{},
				list,
			);
			expect(await save()).not.toContain("highlightToolCallId");
			if (session === "cold") {
				await page.evaluate(() => window.attentionDock.director(true));
				await page.waitForFunction(() => !window.attentionDock.primaryTarget());
			}
		}, 25_000);
	}
}

test("workspace: floating resource reuse, pinning, hidden Director grid and completion without closing", async () => {
	await start("?workspace");
	await page.click(open);
	await visibility(true);
	// A different native floating group can cover the panel without changing api.isVisible.
	await page.evaluate(() => window.attentionDock.child());
	await visibility(false);
	await page.waitForSelector(body, { hidden: true });
	await page.click(main);
	await visibility(true);
	expect((await panels()).map((p) => p.location)).toEqual(["floating"]);
	expect(await save()).not.toContain("ndock-attention");
	await page.locator("[data-workspace-resource-pin]").click();
	expect((await panels()).map((p) => p.location)).toEqual(["grid"]);
	expect(await save()).toContain("ndock-attention-main:main");
	await page.evaluate(() => window.attentionDock.director(true));
	await page.waitForSelector(body, { hidden: true });
	await page.evaluate(() => window.attentionDock.director(false));
	await visibility(true);
	await page.evaluate(() => window.attentionDock.finish());
	await page.waitForFunction(
		(label) =>
			document.querySelector("[data-session-attention-panel]")?.textContent?.includes(label),
		{},
		narrator.attentionBar.complete,
	);
	await page.waitForSelector("[data-session-questions]", { hidden: true });
	expect(await panels()).toHaveLength(1);
}, 25_000);

test("an account switch rechecks a mounted tab instead of reusing the previous writer's data", async () => {
	await start();
	await page.click(open);
	await visibility(true);
	await page.waitForSelector(`${body} input[type=checkbox]`);
	reads.length = 0;
	writable = false;
	await page.evaluate(() => window.attentionDock.changeAccount());
	await visibility(false);
	await page.waitForFunction(
		(text) => document.body.textContent?.includes(text),
		{},
		narrator.humanAttentionReadOnly,
	);
	expect(reads).toContain("main");
	expect(await page.$(body)).toBeNull();
}, 25_000);

test("restored and live tabs need fresh authority; rejected tabs keep their close action", async () => {
	await start();
	await page.click(open);
	await visibility(true);
	await save();
	writable = false;
	await page.evaluate(() => window.attentionDock.revoke());
	await visibility(false);
	await page.waitForSelector(`${body}`, { hidden: true });
	reads.length = 0;
	await page.reload();
	await page.waitForFunction(
		(text) => document.body.textContent?.includes(text),
		{},
		narrator.humanAttentionReadOnly,
	);
	expect(reads).toContain("main");
	expect(await page.$(body)).toBeNull();
	await page.click(".nf-panel-header button");
	expect(await panels()).toEqual([]);
}, 25_000);
