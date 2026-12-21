import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalBackend } from "@server/lib/agent/execution/local-backend";
import { buildGenUiPreview } from "@server/services/gen-ui/preview";
import { localWorkspaceContext } from "@server/services/workspace-context-service";
import puppeteer, { type Frame, type Page } from "puppeteer-core";
import { buildBrowserAssets, previewDockResponse } from "./browser-test-assets";
import { browserLaunchEnvironment, fileReference } from "./test-fixtures";

/**
 * A shown app starts on entering the viewport, even in history. Actions still need confirmation.
 */
const executablePath = process.env.BROWSER_EXECUTABLE || process.env.NF_TEST_CHROMIUM_PATH;
const browserTest = executablePath ? test : test.skip;

const APP = `import { Button } from "@mantine/core";
export default function App() {
	return <div>
		<p id="ready">app</p>
		<Button id="ask" onClick={() => genUI.sendPrompt("Ship it")}>Ask</Button>
		<Button id="submit" onClick={() => genUI.submit({ size: "L", count: 2 }, "Chosen")}>Submit</Button>
	</div>;
}`;

async function appFrame(page: Page): Promise<Frame> {
	const element = await page.waitForSelector('iframe[title="Demo preview"]');
	const frame = await element?.contentFrame();
	if (!frame) throw new Error("Missing app frame");
	await frame.waitForSelector("#ask", { timeout: 8000 });
	return frame;
}

/** Puppeteer scrolls targets into view on click. Check hit-testing before it can do that. */
async function visibleControls(page: Page) {
	return page.$$eval("[data-preview-surface] :is(button, [role=alert])", (nodes) =>
		nodes
			.filter((node) => {
				const { left, top, width, height } = node.getBoundingClientRect();
				return (
					node instanceof HTMLElement &&
					Math.round(width) === node.offsetWidth &&
					node.contains(document.elementFromPoint(left + width / 2, top + height / 2))
				);
			})
			.map((node) => node.textContent),
	);
}

browserTest(
	"a shown app runs in its card, and what it sends waits for the reader",
	async () => {
		const asset = await buildBrowserAssets("preview.browser.fixture.tsx");
		const root = await realpath(await mkdtemp(join(tmpdir(), "nf-app-ui-browser-")));
		const directory = join(root, ".narrafork", "gen_ui", "demo-123");
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, "App.tsx"), APP);
		const backend = new LocalBackend();
		// The stored card predates Git discovery; opening it must render the same app.
		const saved = {
			...fileReference,
			directory,
			cwd: root,
			workspaceKey: localWorkspaceContext(root, 1, undefined, undefined).contextKey,
		};
		const current = localWorkspaceContext(root, 1, undefined, {
			rootPath: root,
			workspaceKey: "after-init",
			repositoryKey: "repo",
		});
		let builds = 0;
		let detail: "waiting" | "expired" = "waiting";
		const messages: unknown[] = [];
		const answers: Array<{ url: string; body: unknown }> = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const path = new URL(request.url).pathname;
				const dock = previewDockResponse(request, detail);
				if (dock) return dock;
				if (path.endsWith("/messages")) {
					messages.push(await request.json());
					return Response.json({ ok: true });
				}
				if (path.includes("/gen-ui/form/")) {
					answers.push({ url: path + new URL(request.url).search, body: await request.json() });
					return Response.json({ code: "UI_FORM_NOT_WAITING" }, { status: 409 });
				}
				if (path.includes("/gen-ui/preview/")) {
					builds++;
					const bundle = await buildGenUiPreview("narrator-id", "actor", saved, request.signal, {
						workspace: async () => current,
						backend: () => backend,
						authorize: async (_n, _u, _d, path) => path,
					});
					return Response.json(bundle);
				}
				const file = asset(path);
				if (file) return file;
				return new Response(
					'<!doctype html><html><head><base href="/nf/"><link rel="stylesheet" href="fixture.css"></head><body><div id="root"></div><script type="module" src="fixture.js"></script></body></html>',
					{ headers: { "Content-Type": "text/html" } },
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
			page.setDefaultTimeout(8000);
			await page.setViewport({ width: 1100, height: 900 });
			await page.goto(`http://127.0.0.1:${server.port}/nf/`, { waitUntil: "networkidle0" });

			// The virtual list mounts overscan. Don't build there, but start the old card
			// automatically once visible and keep it running if it goes out of view briefly.
			await page.evaluate(() => {
				document.body.style.marginTop = "1400px";
				window.previewFixture.show(new Date(Date.now() - 3_600_000).toISOString());
			});
			await page.waitForFunction(() => document.body.textContent?.includes("Refresh"));
			await page.waitForNetworkIdle();
			expect(await page.$("iframe")).toBeNull();
			expect(builds).toBe(0);
			await page.evaluate(() => document.body.style.removeProperty("margin-top"));
			await appFrame(page);
			expect(builds).toBe(1);

			// Reentering the conversation must also show the same old app without a click.
			await page.evaluate(() => window.previewFixture.mount(false));
			await page.waitForFunction(() => !document.querySelector("iframe"));
			await page.evaluate(() => window.previewFixture.mount(true));
			const frame = await appFrame(page);
			expect(builds).toBe(2);

			// The app asks to send: nothing goes out until the reader confirms.
			await frame.click("#ask");
			await page.waitForFunction(() =>
				document.body.textContent?.includes("Send this to the chat? Ship it"),
			);
			expect(messages).toEqual([]);
			const confirmChat = () =>
				Promise.all([
					page.waitForResponse((response) => response.url().endsWith("/messages")),
					page.click("[data-preview-confirm]"),
				]);
			await confirmChat();
			expect(messages).toEqual([{ message: "Ship it" }]);

			await frame.click("#submit");
			await page.waitForFunction(() => document.body.textContent?.includes("size: L"));
			await page.click("[data-preview-cancel]");
			expect(messages).toHaveLength(1);
			await frame.click("#submit");
			await page.waitForFunction(() => document.body.textContent?.includes("size: L"));
			await confirmChat();
			expect(messages[1]).toEqual({ message: "Chosen\nsize: L\ncount: 2" });

			// The same app as a waiting render must never offer an expired answer as chat.
			await page.evaluate(() => window.previewFixture.wait(true));
			const open = () => page.locator('aria/Open in sidebar[role="button"]').click();
			detail = "expired";
			await open();
			const alert = await page.waitForSelector(".dv-render-overlay [role=alert]");
			expect(await alert?.evaluate((el) => el.textContent)).toBe("This form has closed");
			expect(await page.$("[data-preview-surface], [data-preview-confirm]")).toBeNull();
			expect(builds).toBe(2);
			await page.click(".dv-active-group .dv-active-tab .dv-default-tab-action");
			await page.waitForFunction(() => document.querySelectorAll(".dv-groupview").length === 1);

			// A terminal update in the conversation closes an already running waiting panel, too.
			detail = "waiting";
			await open();
			await page.waitForSelector("[data-preview-surface] iframe");
			await page.evaluate(() => window.previewFixture.wait("ended"));
			await page.waitForFunction(
				() =>
					document.querySelectorAll(".dv-groupview").length === 1 &&
					document.querySelector("#chat")?.textContent?.includes("This form has closed"),
			);
			expect(await page.$("iframe")).toBeNull();
			await page.evaluate(() => window.previewFixture.wait(true));
			await open();
			const app = await (
				await page.waitForSelector("[data-preview-surface] iframe")
			)?.contentFrame();
			if (!app) throw new Error("Missing waiting app");
			await app.waitForSelector("#submit");
			for (let i = 0; i < 5; i++) await page.click("[data-zoom-in]");
			expect(await page.$eval("[data-zoom-reset]", (node) => node.textContent)).toBe("200%");
			// Frame.click uses unscaled CSS coordinates inside transformed frames.
			const clickZoomed = async (selector: string) => {
				const offset = await page.$eval("[data-preview-surface] iframe", (node) => {
					const { left, top, width } = node.getBoundingClientRect();
					return { left, top, scale: width / node.clientWidth };
				});
				expect(offset.scale).toBeCloseTo(2);
				const center = await app.$eval(selector, (node) => {
					const { left, top, width, height } = node.getBoundingClientRect();
					return { x: left + width / 2, y: top + height / 2 };
				});
				await page.mouse.click(offset.left + 2 * center.x, offset.top + 2 * center.y);
			};

			// Executable code can forge the summary or send again before the user responds.
			const proposed = { message: "Check", fields: { note: "x".repeat(2000), last: "Real value" } };
			await app.evaluate((form) => {
				const submit = { type: "narrafork:ui-action", action: "submit", value: "Decoy" };
				parent.postMessage({ ...submit, ...form }, "*");
				parent.postMessage({ ...submit, ...form, message: "Swapped" }, "*");
			}, proposed);
			await page.waitForSelector("[data-preview-cancel]");
			expect(await page.$eval("[data-preview-surface]", (node) => node.textContent)).toContain(
				`Submit this answer? ${JSON.stringify(proposed, null, 2)}`,
			);
			expect(await visibleControls(page)).toEqual(
				expect.arrayContaining(["Refresh", "Send", "Cancel"]),
			);
			expect(answers).toEqual([]);
			await page.click("[data-preview-cancel]");
			await clickZoomed("#submit");
			await page.waitForFunction(() =>
				document.querySelector("[data-preview-surface]")?.textContent?.includes('"size": "L"'),
			);
			expect(answers).toEqual([]);
			await page.click("[data-preview-confirm]");
			await page.waitForSelector("[data-preview-surface] [role=alert]");
			expect(await visibleControls(page)).toContain("Answer failed");
			expect(answers).toEqual([
				{
					url: "/nf/api/narrators/narrator-id/gen-ui/form/tool%2F1?toolCallId=call%2F1",
					body: { status: "submitted", message: "Chosen", fields: { size: "L", count: 2 } },
				},
			]);
			expect(await page.evaluate(() => document.body.textContent)).not.toContain(
				"Send this to the chat?",
			);
			expect(messages).toHaveLength(2);

			// A different tab changed credentials, but this page hasn't received storage yet.
			await clickZoomed("#ask");
			await page.waitForSelector("[data-preview-confirm]");
			await page.evaluate(() => localStorage.setItem("narrafork_token", "new-account"));
			await page.click("[data-preview-confirm]");
			await page.waitForNetworkIdle();
			expect(messages).toHaveLength(2);
			expect(answers).toHaveLength(1);
		} finally {
			await browser?.close();
			await server.stop(true);
			await rm(root, { recursive: true, force: true });
		}
	},
	120_000,
);
