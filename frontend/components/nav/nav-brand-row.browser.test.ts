/**
 * The sidebar's brand row in Chromium (`nav-brand-row.browser-fixture.tsx`: the real
 * `NavTopSection` in the app's shell), with a workspace open under a long name.
 *
 * The workspace button used to sit in a rigid group: at its full 140px it pushed into the
 * brand's group, and the brand ran under the button ("NarraFork" and the workspace's name
 * printed on top of each other). Now the version, then the workspace's name, give way:
 *
 *   - at every sidebar width the brand, the version, the workspace button and the bell sit
 *     side by side, none over another;
 *   - the brand always shows in full;
 *   - the workspace's name truncates, and keeps more room as the sidebar widens.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import type * as Fixture from "./nav-brand-row.browser-fixture";

const executablePath =
	process.env.NF_TEST_CHROMIUM_PATH ??
	"/home/fulcrum/.cache/puppeteer/chrome/linux-146.0.7680.31/chrome-linux64/chrome";

const LONG_NAME = "用于创意设计与网页原型的长工作区名称";

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
	if (!existsSync(executablePath)) throw new Error(`Chromium unavailable: ${executablePath}`);
	const bundle = await Bun.build({
		entrypoints: [new URL("./nav-brand-row.browser-fixture.tsx", import.meta.url).pathname],
		target: "browser",
		format: "esm",
		splitting: true,
		define: {
			"process.env.NODE_ENV": '"production"',
			"import.meta.env": '{"DEV":false,"PROD":true}',
			__APP_VERSION__: '"0.9.20+abcdef0"',
		},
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
			if (url.pathname === "/api/workspaces")
				return Response.json([{ id: "ws-1", title: LONG_NAME }]);
			if (url.pathname.startsWith("/api/"))
				return Response.json({ error: "not in this fixture" }, { status: 404 });
			if (url.pathname === "/")
				return new Response(
					`<!doctype html><html><head><meta charset="utf-8">${styles.map((s) => `<link rel="stylesheet" href="${s}">`).join("")}<style>html,body{margin:0}</style></head><body><div id="root"></div><script type="module">window.fixture=await import(${JSON.stringify(script)});</script></body></html>`,
					{ headers: { "content-type": "text/html" } },
				);
			const asset = assets.get(url.pathname);
			return asset ? new Response(asset) : new Response("Not found", { status: 404 });
		},
	});
	browser = await puppeteer.launch({ executablePath, headless: true, args: ["--no-sandbox"] });
}, 60_000);

afterAll(async () => {
	try {
		await browser?.close();
	} finally {
		server?.stop(true);
	}
});

type Measured = ReturnType<typeof Fixture.measure>;

async function openRow(page: Page, sidebarWidth: number): Promise<Measured> {
	await page.evaluate(`window.fixture.open("ws-1", ${JSON.stringify(sidebarWidth)})`);
	// The workspace's name shows once the list has loaded.
	await page.waitForSelector(".nf-workspace-switcher-title", { timeout: 10_000 });
	// Fonts and the button's final width settle within a couple of frames.
	await page.evaluate(
		() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
	);
	return (await page.evaluate("window.fixture.measure()")) as Measured;
}

test("the brand row's items never overlap, and the brand shows in full", async () => {
	const page = await browser.newPage();
	try {
		await page.setViewport({ width: 1280, height: 720 });
		await page.goto(server.url.origin);
		await page.waitForFunction("window.fixture?.ready()");
		const workspaceWidths: number[] = [];
		for (const width of [180, 250, 320, 480]) {
			const row = await openRow(page, width);
			const { brand, version, workspace, bell, brandTextWidth } = row;
			if (!brand || !version || !workspace || !bell || brandTextWidth === null)
				throw new Error(`row incomplete at ${width}px: ${JSON.stringify(row)}`);
			const at = `sidebar ${width}px: ${JSON.stringify(row)}`;
			// Side by side, never one over another (half a pixel for subpixel layout).
			expect(brand.right, at).toBeLessThanOrEqual(workspace.left + 0.5);
			if (version.width > 0) {
				expect(brand.right, at).toBeLessThanOrEqual(version.left + 0.5);
				expect(version.right, at).toBeLessThanOrEqual(workspace.left + 0.5);
			}
			expect(workspace.right, at).toBeLessThanOrEqual(bell.left + 0.5);
			// The brand keeps its full width: its name is not cut.
			expect(brand.width, at).toBeGreaterThanOrEqual(brandTextWidth - 0.5);
			// The workspace button keeps at least its icon.
			expect(workspace.width, at).toBeGreaterThanOrEqual(33.5);
			workspaceWidths.push(workspace.width);
			if (width >= 250) {
				// At the default width and wider, everything fits inside the sidebar.
				expect(bell.right, at).toBeLessThanOrEqual((row.navbar?.right ?? 0) + 0.5);
			}
		}
		// The name gets more room as the sidebar widens, up to the button's 140px cap.
		for (let i = 1; i < workspaceWidths.length; i++) {
			expect(workspaceWidths[i]).toBeGreaterThanOrEqual((workspaceWidths[i - 1] ?? 0) - 0.5);
		}
		expect(workspaceWidths.at(-1)).toBeGreaterThan(100);
	} finally {
		await page.close();
	}
}, 60_000);

test("a long workspace name truncates instead of spilling", async () => {
	const page = await browser.newPage();
	try {
		await page.setViewport({ width: 1280, height: 720 });
		await page.goto(server.url.origin);
		await page.waitForFunction("window.fixture?.ready()");
		const row = await openRow(page, 250);
		expect(row.workspaceNameTruncated).toBe(true);
	} finally {
		await page.close();
	}
}, 60_000);
