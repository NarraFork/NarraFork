import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalBackend } from "@server/lib/agent/execution/local-backend";
import { compilePreview } from "@server/services/gen-ui/compiler";
import { collectSources } from "@server/services/gen-ui/files";
import puppeteer, { type Page } from "puppeteer-core";
import {
	buildBrowserAssets,
	fileAppFrame,
	otherFile,
	previewDockResponse,
} from "./browser-test-assets";
import { browserLaunchEnvironment, fileReference, previewResult } from "./test-fixtures";

function appSource(label: string): string {
	return `import React, { useState } from "react";
import { Button, TextInput } from "@mantine/core";
import "./style.css";
export default function App() {
	const [count, setCount] = React.useState(0);
	const [name, setName] = useState("");
	return <form id="app" onSubmit={event => event.preventDefault()}>
		<p id="version">${label}</p>
		<TextInput label="Name" id="name" placeholder="Your name" value={name} onChange={event => setName(event.currentTarget.value)} />
		<Button id="increment" onClick={() => setCount(count + 1)}>Count {count}</Button>
	</form>;
}`;
}

interface FixtureControls {
	theme(value: "light" | "dark"): void;
	mount(value: boolean): void;
	other(file?: typeof otherFile): void;
	floatPreview(): string;
	activePanel(): string | undefined;
	previews(): { id: string; canvasId?: string; toolCallId?: string }[];
	share(value: boolean): void;
	logout(): void;
	login(): void;
	switchAccount(): void;
	tokens(css: string): void;
	show(shownAt: string | undefined): void;
	display(mode: "panel" | "link" | undefined): void;
	emit(frame: Record<string, unknown>): void;
	back(): void;
	wait(waiting: boolean | "ended"): void;
}
declare global {
	interface Window {
		previewFixture: FixtureControls;
	}
}

function openPreview(page: Page) {
	return page.locator('aria/Open in sidebar[role="button"]').click();
}

async function waitForChatOnly(page: Page) {
	await page.waitForFunction(
		() =>
			document.querySelectorAll(".dv-groupview").length === 1 &&
			!document.querySelector("[data-preview-surface], .dv-sash") &&
			!!document.querySelector("#chat"),
	);
}

async function closePreviewTab(page: Page) {
	await page.click(".dv-active-group .dv-active-tab .dv-default-tab-action");
	await waitForChatOnly(page);
}

async function resizePreview(page: Page, width: number) {
	const sash = await page.waitForSelector(".dv-horizontal > .dv-sash-container > .dv-sash");
	const box = await sash?.boundingBox();
	if (!box) throw new Error("Missing dock sash");
	const current = await page.$eval("[data-preview-surface]", (surface) => surface.clientWidth);
	const x = box.x + box.width / 2;
	await page.mouse.move(x, 148);
	await page.mouse.down();
	await page.mouse.move(x + current - width, 148, { steps: 5 });
	await page.mouse.up();
	await page.waitForFunction(
		(expected) =>
			Math.abs((document.querySelector("[data-preview-surface]")?.clientWidth ?? 0) - expected) <=
			1,
		{},
		width,
	);
}

/** Check hit-testing before Puppeteer scrolls a clipped button into view. */
async function checkDockControls(page: Page) {
	await page.waitForFunction(() => {
		const tab = document.querySelector(".dv-groupview[data-nf-wco-below-controls] .dv-active-tab");
		const close = tab?.querySelector(".dv-default-tab-action");
		const buttons = [
			...document.querySelectorAll("[data-preview-surface] .nf-panel-header button"),
		];
		return (
			tab &&
			tab.getBoundingClientRect().top >= 40 &&
			close &&
			buttons.length >= 5 &&
			[close, ...buttons].every((button) => {
				const { left, right, top, bottom } = button.getBoundingClientRect();
				return (
					top >= 40 &&
					left >= 0 &&
					right <= innerWidth &&
					getComputedStyle(button).getPropertyValue("-webkit-app-region") !== "drag" &&
					button.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))
				);
			})
		);
	});
}

async function previewFrame(page: Page) {
	const frame = await fileAppFrame(page, '[data-preview-surface] iframe[title="Demo preview"]');
	await frame.waitForSelector("#increment", { timeout: 5000 });
	return frame;
}

const executablePath = process.env.BROWSER_EXECUTABLE || process.env.NF_TEST_CHROMIUM_PATH;
const browserTest = executablePath ? test : test.skip;
browserTest(
	"live show opens an active chat once, and workspace changes update the mounted panel in place",
	async () => {
		const asset = await buildBrowserAssets("preview.browser.fixture.tsx");
		const file = { ...fileReference, toolCallId: "canvas-call", canvasId: "demo-resource" };
		let current: typeof fileReference = file;
		const narratorId = "narrator-id";
		const bindings: string[] = [];
		const receipt = {
			type: "tool_completed",
			narratorId,
			status: "success",
			toolName: "GenUI",
			toolCallId: file.toolCallId,
			toolUseId: file.toolUseId,
			metadata: {
				genUi: file,
				genUiShow: { version: 1, shownAt: new Date().toISOString(), display: "panel" },
			},
		};
		let builds = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const { pathname, searchParams } = new URL(request.url);
				if (pathname.endsWith(`/artifacts/${file.canvasId}/canvas`))
					return Response.json({
						canvas: {
							canvasId: current.canvasId,
							narratorId,
							toolUseId: current.toolUseId,
							toolCallId: current.toolCallId,
						},
					});
				if (pathname.endsWith("/gen-ui/canvas-view")) {
					const legacy =
						(searchParams.get("toolUseId") === "prototype" &&
							searchParams.get("toolCallId") === "call1") ||
						(searchParams.get("toolUseId") === fileReference.toolUseId &&
							searchParams.get("toolCallId") === fileReference.toolCallId);
					return Response.json({
						ok:
							(legacy || searchParams.get("canvasId") === file.canvasId) &&
							searchParams.get("conversationId") === narratorId,
						canvasId: file.canvasId,
					});
				}
				if (
					pathname.includes("/tool-calls/") &&
					searchParams.get("toolCallId") === current.toolCallId
				) {
					bindings.push(current.toolCallId);
					return Response.json({
						id: current.toolCallId,
						narratorId,
						toolUseId: current.toolUseId,
						toolName: "GenUI",
						status: "success",
						inputJson: { action: "show", path: file.directory },
						outputJson: { _metadata: { ...receipt.metadata, genUi: current } },
					});
				}
				if (pathname.includes("/gen-ui/preview/"))
					return Response.json(previewResult(`Build ${++builds}`));
				return (
					previewDockResponse(request, "created") ??
					asset(pathname) ??
					new Response(
						'<!doctype html><html><head><base href="/nf/"><link rel="stylesheet" href="fixture.css"></head><body><div id="root"></div><script type="module" src="fixture.js"></script></body></html>',
						{ headers: { "content-type": "text/html" } },
					)
				);
			},
		});
		let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
		try {
			browser = await puppeteer.launch({
				executablePath,
				headless: true,
				args: ["--no-sandbox", "--no-first-run"],
				env: browserLaunchEnvironment(),
				timeout: 15000,
			});
			const page = await browser.newPage();
			page.setDefaultTimeout(5000);
			await page.setViewport({ width: 1100, height: 900 });
			await page.goto(`http://127.0.0.1:${server.port}/nf/`, {
				waitUntil: "networkidle0",
				timeout: 15000,
			});
			await page.evaluate(() => {
				window.previewFixture.show(new Date(0).toISOString());
				window.previewFixture.display("link");
			});
			await page.waitForSelector("#chat button");
			expect(
				await page.$$eval("#chat button", (nodes) => nodes.map((node) => node.textContent)),
			).toEqual([file.title]);
			expect(builds).toBe(0);
			await page.click("#chat button");
			await previewFrame(page);
			await closePreviewTab(page);
			await page.evaluate(() => window.previewFixture.display("panel"));
			await page.click("#chat");
			await page.evaluate((frame) => {
				window.previewFixture.emit({ ...frame, narratorId: "other" });
				window.previewFixture.emit({ ...frame, parentToolUseId: "parent" });
				window.previewFixture.emit({
					...frame,
					metadata: {
						...frame.metadata,
						genUiShow: { ...frame.metadata.genUiShow, display: "link" },
					},
				});
			}, receipt);
			await waitForChatOnly(page);
			expect(builds).toBe(1);
			await page.evaluate((frame) => window.previewFixture.emit(frame), receipt);
			const frame = await previewFrame(page);
			expect(await frame.$eval("#version", (node) => node.textContent)).toBe("Build 2");
			const oldView = await page.$("[data-preview-surface] iframe");
			await page.click("[data-zoom-in]");
			await page.click("#chat");
			const original = await page.evaluate(() => window.previewFixture.previews());
			expect(original).toHaveLength(1);
			current = { ...file, toolUseId: "second-tool", toolCallId: "second-show" };
			await page.evaluate(
				({ frame, genUi }) => {
					// New receipt, same resource: no new tab, no switch of the active group.
					window.previewFixture.emit({
						...frame,
						toolUseId: genUi.toolUseId,
						toolCallId: genUi.toolCallId,
						metadata: { ...frame.metadata, genUi },
					});
					for (let i = 0; i < 10; i++)
						window.previewFixture.emit({
							type: "workspace_paths_changed",
							narratorId: frame.narratorId,
							changes: [],
							truncated: true,
						});
				},
				{ frame: receipt, genUi: current },
			);
			await page.waitForFunction((element) => !element?.isConnected, {}, oldView);
			const updated = await previewFrame(page);
			expect(await updated.$eval("#version", (node) => node.textContent)).toBe("Build 3");
			expect(await page.$eval("[data-zoom-reset]", (node) => node.textContent)).toBe("110%");
			expect(await page.evaluate(() => window.previewFixture.activePanel())).toBe("chat");
			expect(await page.$$("[data-preview-surface]")).toHaveLength(1);
			expect(await page.evaluate(() => window.previewFixture.previews())).toMatchObject([
				{
					id: original[0].id,
					canvasId: file.canvasId,
					toolUseId: current.toolUseId,
					toolCallId: current.toolCallId,
				},
			]);
			expect(bindings).toEqual([file.toolCallId, file.toolCallId, current.toolCallId]);
			expect(builds).toBe(3);
			// An authorized old link identifies the same resource *before* Dockview chooses an ID.
			await page.$eval("#task-launcher", (button) => (button as HTMLButtonElement).click());
			await page.waitForFunction(() => window.previewFixture.activePanel() === "ui-preview");
			expect(await page.evaluate(() => window.previewFixture.previews().map((p) => p.id))).toEqual([
				original[0].id,
			]);
			await previewFrame(page);
			expect(await page.$eval("[data-zoom-reset]", (node) => node.textContent)).toBe("110%");
			// A private receipt in the same directory must not resolve to the old publication.
			await closePreviewTab(page);
			const lookups: string[] = [];
			page.on("request", (r) => {
				if (/\/(?:canvas-view|canvas-request|artifacts\/|messages)/.test(r.url()))
					lookups.push(r.url());
			});
			current = {
				...fileReference,
				toolUseId: "private-use",
				toolCallId: "private-row",
				previewOnly: true,
			};
			await page.evaluate((ref) => window.previewFixture.other(ref), current);
			await page.locator("#other-card button").click();
			const privateFrame = await previewFrame(page);
			expect(await privateFrame.evaluate(() => Reflect.get(globalThis, "canvas").interactive)).toBe(
				false,
			);
			await privateFrame.click("#increment");
			await privateFrame.waitForFunction(
				() => document.querySelector("#increment")?.textContent === "Count 1",
			);
			expect(bindings.at(-1)).toBe("private-row");
			expect(lookups).toEqual([]);
		} finally {
			await browser?.close();
			server.stop(true);
		}
	},
	30000,
);

browserTest(
	"actual opaque iframe: default Mantine controls, live theme, refresh, close, logout and public summary",
	async () => {
		const asset = await buildBrowserAssets("preview.browser.fixture.tsx");
		const temporary = await mkdtemp(join(tmpdir(), "nf-file-ui-browser-"));
		const root = await realpath(temporary);
		const directory = join(root, ".narrafork", "gen_ui", "demo-123");
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, "style.css"), "#app { max-width: 600px; }");
		const backend = new LocalBackend();
		let builds = 0;
		let detail: "created" | "revoked" | "wrong-id" = "created";
		let failBuild = false;
		let navigateImmediately = false;
		let projectKit = false;
		const received: { path: string; token: string | null; cookie: string | null }[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const { pathname: path, search } = new URL(request.url);
				received.push({
					path: path + search,
					token: request.headers.get("Authorization"),
					cookie: request.headers.get("Cookie"),
				});
				if (path === "/nf/api/narrators/creator/gen-ui/canvas-view") {
					return Response.json({
						ok:
							search ===
							"?toolUseId=prototype&toolCallId=call1&conversationId=narrator-id&targetNarratorId=designer",
					});
				}
				if (
					path === "/nf/api/narrators/creator/tool-calls/prototype" &&
					search === "?toolCallId=call1"
				) {
					return Response.json({
						id: "call1",
						toolUseId: "prototype",
						narratorId: "creator",
						toolName: "GenUI",
						status: "success",
						inputJson: { action: "render", title: "Prototype", source: "<Text>Decide here</Text>" },
						outputJson: { _metadata: { genUiInline: { version: 1, kit: "builtin" } } },
					});
				}
				const dock = previewDockResponse(request, detail);
				if (dock) return dock;
				if (path.includes("/gen-ui/preview/")) {
					if (projectKit) {
						const runtime = await asset("/nf/plugin-runtime/vendor.js")?.text();
						const url = new URL("/kit-feed", request.url).href;
						return Response.json({
							directory,
							entry: "App.tsx",
							files: ["App.tsx"],
							css: "",
							kit: {
								hash: "test-kit",
								bundle: {
									hash: "test-kit",
									css: "",
									js: `${runtime};globalThis.__nfKit={...globalThis.__nfPluginRuntime,components:{}};`,
								},
							},
							js: `globalThis.__nfGenUiApp = () => __nfKit.React.createElement("p", {id:"kit-local"}, "Local component");
								fetch(${JSON.stringify(url)}).catch(() => {}); new Image().src=${JSON.stringify(url + ".png")};`,
						});
					}
					builds++;
					if (failBuild)
						return Response.json({ error: "App.tsx:7: broken source" }, { status: 422 });
					// Exercise the real file reader/compiler, not a hand-written JS preview result.
					const navigation = navigateImmediately
						? `location.replace(${JSON.stringify(new URL("/escape", request.url).href)});\n`
						: "";
					await writeFile(join(directory, "App.tsx"), navigation + appSource(`Fresh ${builds}`));
					const sources = await collectSources(
						backend,
						directory,
						async (path) => path,
						request.signal,
					);
					const bundle = await compilePreview(sources, request.signal);
					return Response.json({
						...bundle,
						directory,
						entry: "App.tsx",
						files: sources.map((source) => source.path),
					});
				}
				if (path === "/empty-navigation") return new Response(null, { status: 204 });
				if (path === "/escape")
					return new Response("<p>external destination</p>", {
						headers: { "Content-Type": "text/html" },
					});
				const file = asset(path);
				if (file) return file;
				return new Response(
					'<!doctype html><html><head><base href="/nf/"><link rel="stylesheet" href="fixture.css"></head><body><div id="root"></div><script type="module" src="fixture.js"></script></body></html>',
					{
						headers: {
							"Content-Type": "text/html",
							"Set-Cookie": "fixture_secret=private; Path=/",
						},
					},
				);
			},
		});
		let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
		try {
			browser = await puppeteer.launch({
				executablePath,
				headless: true,
				args: ["--no-sandbox", "--no-first-run"],
				env: browserLaunchEnvironment(),
				timeout: 15000,
			});
			const page = await browser.newPage();
			page.setDefaultTimeout(5000);
			await page.setViewport({ width: 1100, height: 900 });
			const errors: string[] = [];
			page.on("pageerror", (error) => errors.push(String(error)));
			await page.goto(`http://127.0.0.1:${server.port}/nf/`, {
				waitUntil: "networkidle0",
				timeout: 15000,
			});
			expect(builds).toBe(0);
			expect(await page.$("iframe")).toBeNull();
			expect(received.some((request) => request.path.includes("/plugin-runtime/"))).toBe(false);
			// A file receipt without an app or a warning is exactly one unclipped header.
			expect(
				await page.$eval("#chat > div:first-child", (card) => [
					card.clientHeight,
					card.scrollHeight,
				]),
			).toEqual([28, 28]);
			await openPreview(page);
			let frame = await previewFrame(page);
			expect(builds).toBe(1);
			expect(await frame.$eval("#version", (node) => node.textContent)).toBe("Fresh 1");
			expect(
				await frame.$eval("#increment", (node) => getComputedStyle(node).backgroundColor),
			).not.toBe("rgba(0, 0, 0, 0)");
			expect(await frame.$eval("#name", (node) => getComputedStyle(node).borderTopStyle)).toBe(
				"solid",
			);
			expect(await frame.evaluate(() => document.documentElement.dataset.mantineColorScheme)).toBe(
				"dark",
			);
			expect(await page.$eval("iframe", (node) => node.getAttribute("sandbox"))).toBe(
				"allow-scripts",
			);
			expect(
				await frame.evaluate(() => {
					try {
						return parent.document.title;
					} catch {
						return "opaque";
					}
				}),
			).toBe("opaque");
			expect(
				await frame.evaluate(() =>
					fetch("/nf/api/leak").then(
						() => "allowed",
						() => "blocked",
					),
				),
			).toBe("blocked");
			expect(
				await frame.evaluate(() => (globalThis as unknown as { narrafork?: unknown }).narrafork),
			).toBeUndefined();
			for (const request of received.filter((entry) => entry.path.includes("/plugin-runtime/"))) {
				expect(request.token).toBeNull();
				expect(request.cookie).toBeNull();
			}
			const privateRequests = () =>
				received
					.filter(({ path }) => path.includes("/api/narrators/"))
					.map(({ path, token }) => ({ path, token }));
			expect(privateRequests()).toEqual([
				{
					path: "/nf/api/narrators/narrator-id/tool-calls/tool%2F1?toolCallId=call%2F1",
					token: "Bearer fixture-private-token",
				},
				{
					path: "/nf/api/narrators/narrator-id/gen-ui/preview/tool%2F1?toolCallId=call%2F1",
					token: "Bearer fixture-private-token",
				},
			]);

			await frame.click("#increment");
			await frame.type("#name", "keep this input");
			// Focus chat and reopen the same card: activate its existing group, no new tab,
			// private fetch or iframe. Dockview, not the card, owns the split.
			await page.click("#chat");
			const activeTab = ".dv-active-group .dv-active-tab";
			await page.waitForSelector(activeTab, { hidden: true });
			await openPreview(page);
			await page.waitForSelector(activeTab, { visible: true });
			expect(await page.$$(".dv-groupview")).toHaveLength(2);
			expect(await page.$$(".dv-tab")).toHaveLength(2);
			expect(await page.$$("[data-preview-surface] iframe")).toHaveLength(1);
			expect(await page.$("[data-preview-size], [data-preview-close], [role=dialog]")).toBeNull();
			expect(privateRequests()).toHaveLength(2);
			const width = () => page.$eval("[data-preview-surface]", (el) => el.clientWidth);
			const start = await width();
			expect(start).toBeGreaterThan(300);
			// The app fills the entire surface below the toolbar, without a second header or frame padding.
			const bounds = await page.$eval("[data-preview-surface]", (surface) => {
				const area = surface.getBoundingClientRect();
				const bar = surface.querySelector(".nf-panel-header")?.getBoundingClientRect();
				const app = surface.querySelector("iframe")?.getBoundingClientRect();
				if (!app || !bar) throw new Error("Missing app or toolbar");
				return [
					app.left - area.left,
					app.right - area.right,
					app.top - bar.bottom,
					app.bottom - area.bottom,
				];
			});
			expect(bounds).toEqual([0, 0, 0, 0]);
			expect(await frame.$eval("#root", (el) => getComputedStyle(el).padding)).toBe("0px");
			expect(await page.$eval("[data-preview-refresh]", (node) => node.textContent)).toBe(
				"Refresh",
			);
			expect(start).toBeLessThan(650);
			await resizePreview(page, 620);
			await page.click("[data-zoom-in]");
			expect(await page.$eval("[data-zoom-reset]", (el) => el.textContent)).toBe("110%");
			expect(
				await page.$eval("[data-preview-viewport]", (el) => el.scrollWidth > el.clientWidth),
			).toBe(true);
			await page.click("[data-zoom-reset]");
			await page.click("[data-zoom-out]");
			expect(
				await page.$eval("iframe", (el) => el.clientWidth > el.getBoundingClientRect().width),
			).toBe(true);
			// The right-hand Dockview group drops below the window controls at both widths.
			await page.evaluate(() => {
				const html = document.documentElement;
				html.style.setProperty("--nf-wco-inset-right", "240px");
				html.style.setProperty("--nf-wco-strip-height", "40px");
				html.setAttribute("data-nf-wco", "right");
			});
			await checkDockControls(page);
			await resizePreview(page, 340);
			await checkDockControls(page);
			await page.click("[data-zoom-reset]");
			await page.evaluate(() => window.previewFixture.theme("light"));
			await frame.waitForFunction(
				() => document.documentElement.dataset.mantineColorScheme === "light",
			);
			expect(await frame.$eval("#name", (node) => (node as HTMLInputElement).value)).toBe(
				"keep this input",
			);
			await page.evaluate(() => {
				window.previewFixture.theme("dark");
				document.documentElement.dataset.oled = "true";
				window.previewFixture.tokens(
					':root[data-oled="true"] { --mantine-color-body: #000000; --mantine-primary-color-filled: #aa3399; }',
				);
			});
			await frame.waitForFunction(
				() => getComputedStyle(document.body).backgroundColor === "rgb(0, 0, 0)",
			);
			expect(
				await frame.evaluate(() =>
					getComputedStyle(document.documentElement).getPropertyValue("--nf-color-primary").trim(),
				),
			).toBe("#aa3399");
			await page.evaluate(() =>
				window.previewFixture.tokens(':root[data-oled="true"] { --mantine-color-body: #010203; }'),
			);
			await frame.waitForFunction(
				() => getComputedStyle(document.body).backgroundColor === "rgb(1, 2, 3)",
			);
			expect(await frame.$eval("#increment", (node) => node.textContent)).toBe("Count 1");
			expect(builds).toBe(1);

			await page.click(".nf-panel-header [data-preview-refresh]");
			frame = await previewFrame(page);
			await frame.waitForFunction(
				() => document.getElementById("version")?.textContent === "Fresh 2",
			);
			expect(await frame.$eval("#name", (node) => (node as HTMLInputElement).value)).toBe("");
			expect(await frame.$eval("#increment", (node) => node.textContent)).toBe("Count 0");
			await checkDockControls(page);
			await page.evaluate(() => document.documentElement.removeAttribute("data-nf-wco"));
			await page.waitForFunction(() => !document.querySelector("[data-nf-wco-below-controls]"));
			await closePreviewTab(page);
			// Reopening must read the private row again; neither a revoked detail nor a
			// response for another call may fall back to the original chat card's file.
			for (const mode of ["revoked", "wrong-id"] as const) {
				detail = mode;
				await openPreview(page);
				const alert = await page.waitForSelector(".dv-render-overlay [role=alert]");
				expect(await alert?.evaluate((el) => el.textContent)).toBe("Preview unavailable");
				expect(await page.$("iframe")).toBeNull();
				expect(builds).toBe(2);
				// A temporary workspace resource has no native tab close action.
				expect(await page.evaluate(() => window.previewFixture.floatPreview())).toBe("floating");
				await page.waitForSelector(".dv-resize-container .dv-active-tab", { hidden: true });
				await page.click(".nf-panel-header > button:last-of-type");
				await waitForChatOnly(page);
			}
			detail = "created";
			await openPreview(page);
			frame = await previewFrame(page);
			expect(builds).toBe(3);

			// This app has no persist() call. A newly opened sibling tab must leave its
			// original browsing context alive, not reconstruct it from saved fields.
			await frame.type("#name", "unsaved draft");
			await page.evaluate((file) => window.previewFixture.other(file), otherFile);
			await page.locator("#other-card button:not([data-preview-window])").click();
			await page.waitForSelector('[data-preview-surface] iframe[title="Another preview"]', {
				visible: true,
			});
			expect(await page.$$(".dv-groupview")).toHaveLength(2);
			expect(
				await page.$$eval(".dv-active-group .dv-default-tab-content", (tabs) =>
					tabs.map((tab) => tab.textContent),
				),
			).toEqual(["Demo preview", "Another preview"]);
			expect(builds).toBe(4);
			await page.click(".dv-active-group .dv-inactive-tab");
			await page.waitForSelector('[data-preview-surface] iframe[title="Demo preview"]', {
				visible: true,
			});
			expect(await previewFrame(page)).toBe(frame);
			expect(await frame.$eval("#name", (node) => (node as HTMLInputElement).value)).toBe(
				"unsaved draft",
			);
			expect(builds).toBe(4);
			await page.evaluate(() => window.previewFixture.other());
			await page.evaluate(() => window.previewFixture.logout());
			await waitForChatOnly(page);
			expect(await page.$("iframe, #chat button")).toBeNull();
			await page.evaluate(() => window.previewFixture.login());
			await openPreview(page);
			await previewFrame(page);
			await page.evaluate(() => window.previewFixture.switchAccount());
			await waitForChatOnly(page);
			expect(await page.$("iframe, #chat button")).toBeNull();
			await page.evaluate(() => window.previewFixture.login());
			await openPreview(page);
			await previewFrame(page);
			// Removing the message row does not own the split, but a transition to a public
			// summary must drop the authenticated surface even if the row is gone.
			await page.evaluate(() => window.previewFixture.mount(false));
			await page.waitForFunction(() => !document.body.textContent?.includes("Open in sidebar"));
			expect(await page.$("[data-preview-surface] iframe")).not.toBeNull();
			const beforeShare = builds;
			await page.evaluate(() => window.previewFixture.share(true));
			await waitForChatOnly(page);
			await page.evaluate(() => window.previewFixture.mount(true));
			await page.waitForFunction(() =>
				document.body.textContent?.includes("Shared preview unavailable"),
			);
			expect(await page.$("iframe, #chat button")).toBeNull();
			expect(builds).toBe(beforeShare);

			await page.evaluate(() => window.previewFixture.share(false));
			failBuild = true;
			await openPreview(page);
			await page.waitForFunction(() =>
				document.body.textContent?.includes("App.tsx:7: broken source"),
			);
			expect(await page.$("iframe")).toBeNull();
			await page.click(".nf-panel-header > button:last-of-type");
			await waitForChatOnly(page);
			failBuild = false;

			// No visible row for this canvas. A task opened by the parent must focus its
			// own conversation, not the creator or the explicit ordinary message destination.
			const openTask = async () => {
				await page.$eval("#task-launcher", (button) => (button as HTMLButtonElement).click());
				await page.waitForSelector('[data-preview-surface][aria-label="Prototype"] iframe');
			};
			await openTask();
			await page.click("[data-preview-conversation]");
			await page.waitForFunction(() => window.previewFixture.activePanel() === "chat");
			const requestsBeforeFocus = privateRequests().length;
			await openTask();
			await page.waitForFunction(() => window.previewFixture.activePanel() === "ui-preview");
			expect(await page.$$("[data-preview-surface]")).toHaveLength(1);
			// Re-resolve the legacy address, but never rebuild or reread the mounted card.
			expect(privateRequests().slice(requestsBeforeFocus)).toEqual([
				{
					path: "/nf/api/narrators/creator/gen-ui/canvas-view?toolUseId=prototype&toolCallId=call1&conversationId=narrator-id&targetNarratorId=designer",
					token: "Bearer fixture-private-token",
				},
			]);
			await closePreviewTab(page);

			// A phone has no Dockview: open the real Mantine drawer and leave no panel
			// behind on history-back, dismissal, sharing or a change of credentials.
			await page.setViewport({ width: 390, height: 844 });
			await page.waitForFunction(() => !document.querySelector(".dv-groupview"));
			const openDrawer = async () => {
				await openPreview(page);
				await page.waitForFunction(
					() =>
						document
							.querySelector(".mantine-Drawer-content[role=dialog] [data-preview-surface]")
							?.getBoundingClientRect().left === 0,
				);
				return previewFrame(page);
			};
			const closed = () =>
				page.waitForFunction(
					() => !document.querySelector("[role=dialog], [data-preview-surface]"),
				);
			await openTask();
			await page.waitForFunction(
				() => document.querySelector("[data-preview-surface]")?.getBoundingClientRect().left === 0,
			);
			expect(
				await page.$eval("[role=dialog] [data-preview-conversation]", (node) =>
					node.getAttribute("aria-label"),
				),
			).toBe("View conversation");
			await page.click("[data-preview-conversation]");
			await closed();
			await openDrawer();
			expect(await width()).toBe(390);
			expect(
				await page.$$eval("[data-preview-surface] button", (buttons) =>
					buttons.every((button) => {
						const { left, right } = button.getBoundingClientRect();
						return left >= 0 && right <= innerWidth && button.scrollWidth <= button.clientWidth;
					}),
				),
			).toBe(true);
			expect(await page.$(".dv-sash, [data-preview-size]")).toBeNull();
			await page.click("[data-zoom-in]");
			expect(await page.$eval("[data-zoom-reset]", (el) => el.textContent)).toBe("110%");
			await page.evaluate(() => window.previewFixture.back());
			await closed();
			await openDrawer();
			await page.click("[data-preview-close]");
			await closed();
			await page.evaluate(() => window.previewFixture.wait(true));
			await page.waitForSelector("#chat iframe");
			await openDrawer();
			await page.evaluate(() => window.previewFixture.wait("ended"));
			await closed();
			expect(await page.$eval("#chat", (node) => node.textContent)).toContain(
				"This form has closed",
			);
			expect(await page.$("iframe")).toBeNull();
			await page.evaluate(() => window.previewFixture.wait(false));
			await openDrawer();
			await page.evaluate(() => window.previewFixture.share(true));
			await closed();
			expect(await page.$("iframe, #chat button")).toBeNull();
			await page.evaluate(() => window.previewFixture.share(false));
			await openDrawer();
			await page.evaluate(() => window.previewFixture.switchAccount());
			await closed();
			expect(await page.$("iframe, #chat button")).toBeNull();
			await page.evaluate(() => window.previewFixture.login());
			frame = await openDrawer();
			expect(await page.$eval("[data-preview-surface]", (node) => node.textContent)).not.toContain(
				"secret files",
			);
			// Even a previously signed kit must not silently load live data in a file app.
			// A blocked resource changes the header, not the dimensions of its working content.
			expect(await page.$eval("[data-preview-surface]", (el) => el.textContent)).not.toContain(
				"Offline preview",
			);
			projectKit = true;
			await page.click("[data-preview-refresh]");
			await page.waitForFunction(() =>
				document
					.querySelector("[data-preview-surface]")
					?.textContent?.includes("Offline preview · Demo preview"),
			);
			const local = await fileAppFrame(page, "[data-preview-surface] iframe");
			await local.waitForSelector("#kit-local");
			expect(received.some((entry) => entry.path.startsWith("/kit-feed"))).toBe(false);
			projectKit = false;
			await page.click("[data-preview-refresh]");
			frame = await previewFrame(page);
			expect(await page.$eval("[data-preview-surface]", (el) => el.textContent)).not.toContain(
				"Offline preview",
			);
			// A load listener alone is too late for a self-navigation, including HTTP 204.
			// Assert against the receiving server, not just the warning or browser event.
			const stopped = () =>
				page.waitForFunction(
					() =>
						!document.querySelector("iframe") &&
						document.body.textContent?.includes("Preview navigated away"),
				);
			await frame.evaluate(
				(url) => location.replace(url),
				`http://127.0.0.1:${server.port}/empty-navigation`,
			);
			await stopped();
			expect(received.some((entry) => entry.path === "/empty-navigation")).toBe(false);
			await page.keyboard.press("Escape");
			await closed();
			// A changed historical app tries to leave immediately as it scrolls into view.
			// No click or explicit preview action is needed to exercise this path.
			navigateImmediately = true;
			const beforeAuto = builds;
			await page.evaluate(() => window.previewFixture.show(new Date(0).toISOString()));
			await stopped();
			expect(builds).toBe(beforeAuto + 1);
			expect(received.some((entry) => entry.path === "/escape")).toBe(false);
			expect(errors).toEqual([]);
		} finally {
			await browser?.close();
			server.stop(true);
			await rm(temporary, { recursive: true, force: true });
		}
	},
	60000,
);
