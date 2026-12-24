import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalBackend } from "@server/lib/agent/execution/local-backend";
import { buildGenUiPreview } from "@server/services/gen-ui/preview";
import { localWorkspaceContext } from "@server/services/workspace-context-service";
import puppeteer, { type Frame, type Page } from "puppeteer-core";
import { buildBrowserAssets, fileAppFrame, previewDockResponse } from "./browser-test-assets";
import { browserLaunchEnvironment, fileReference } from "./test-fixtures";

/**
 * An old inline card runs when visible. Only verified Canvas gestures bypass confirmation.
 */
const executablePath = process.env.BROWSER_EXECUTABLE || process.env.NF_TEST_CHROMIUM_PATH;
const browserTest = executablePath ? test : test.skip;

const APP = `import { Button } from "@mantine/core";
export default function App() {
	return <div>
		<p id="ready">app</p>
		<Button id="ask" onClick={() => genUI.sendPrompt("Ship it")}>Ask</Button>
		<Button id="submit" onClick={() => genUI.submit({ size: "L", count: 2 }, "Chosen")}>Submit</Button>
		<div>
			<Button id="direct" onClick={() => canvas.sendPrompt("Try another", "designer")}>Try another</Button>
			<Button id="local" onClick={() => canvas.sendPrompt("Local only")}>Local</Button>
			<Button id="decide" onClick={() => canvas.submit({palette:"blue"})}>Adopt</Button>
			<Button id="file" onClick={() => canvas.openFile("images/choice.png")}>Open image</Button>
		</div>
		<canvas.Form title="Vote" fields={[{name:"vote", label:"Vote"}]} message="Adopt" />
		<canvas.Form title="Comments" action="sendPrompt" fields={[{name:"first"}, {name:"second"}]} />
	</div>;
}`;

async function appFrame(page: Page): Promise<Frame> {
	const frame = await fileAppFrame(page, 'iframe[title="Demo preview"]');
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
	"canvas gestures act directly while legacy prompts and waiting forms still require confirmation",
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
		let contentVersion: string | undefined;
		let decisionOpen = false;
		let holdDecision: Promise<void> | undefined;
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
				if (path.endsWith("/canvas-request")) {
					if (!decisionOpen) return Response.json({ request: null });
					const version = contentVersion;
					await holdDecision;
					return Response.json({
						request: {
							contentVersion: version,
							narratorId: "main",
							requestId: "decision",
							toolUseId: "ask",
							toolCallId: "request-row",
							revision: 1,
							assignmentVersion: 1,
							status: "open",
							title: "Choose a palette",
							context: "",
							canvas: {
								narratorId: "narrator-id",
								toolUseId: saved.toolUseId,
								toolCallId: saved.toolCallId,
							},
							answerMessageId: null,
							submissionId: null,
							decidedAt: null,
						},
					});
				}
				if (path.endsWith("/main/gen-ui/requests/decision")) {
					const answer = await request.json();
					return Response.json({
						ok: true,
						requestId: "decision",
						submissionId: answer.submissionId,
						status: "answered",
						answerMessageId: "saved",
					});
				}
				if (path.endsWith("/file-references/resolve")) return Response.json(await request.json());
				if (path.endsWith("/file-references/image-preview"))
					return new Response(
						Buffer.from(
							"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
							"base64",
						),
						{ headers: { "Content-Type": "image/png" } },
					);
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
					contentVersion = bundle.sourceHash;
					return Response.json(bundle);
				}
				const file = asset(path);
				if (file) return file;
				return new Response(
					'<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><base href="/nf/"><link rel="stylesheet" href="fixture.css"></head><body><div id="root"></div><script type="module" src="fixture.js"></script></body></html>',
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

			// A real click goes directly to the same conversation. A different target
			// requires a single host confirmation showing both the exact ID and text.
			await Promise.all([
				page.waitForResponse((res) => res.url().endsWith("/narrator-id/messages")),
				frame.click("#local"),
			]);
			await page.waitForFunction(() => document.body.textContent?.includes("genUi.sent"));
			expect(await page.$("[data-preview-confirm]")).toBeNull();
			expect(messages.splice(0)).toMatchObject([{ message: "Local only" }]);
			await frame.click("#direct");
			await page.waitForSelector("[data-preview-confirm]");
			expect(await page.$eval("[data-preview-recipient]", (el) => el.textContent)).toBe("designer");
			expect(await page.evaluate(() => document.body.textContent)).toContain(
				"Send this to the chat? Try another",
			);
			expect(messages).toEqual([]);
			await page.click("[data-preview-cancel]");
			await frame.click("#direct");
			await page.waitForSelector("[data-preview-confirm]");
			expect(messages).toEqual([]);
			const [message] = await Promise.all([
				page.waitForRequest((req) => req.url().endsWith("/designer/messages")),
				page.click("[data-preview-confirm]"),
			]);
			expect(message.headers()["x-narrafork-canvas"]).toContain("&target=designer");
			await page.waitForFunction(() => document.body.textContent?.includes("genUi.sent"));
			expect(messages.splice(0)).toMatchObject([{ message: "Try another" }]);
			decisionOpen = true;
			const displayed = contentVersion;
			expect(displayed).toMatch(/^[0-9a-f]{64}$/);
			const gate = Promise.withResolvers<void>();
			holdDecision = gate.promise;
			await Promise.all([
				page.waitForRequest((req) => req.url().includes("/gen-ui/canvas-request?")),
				frame.click("#decide"),
			]);
			// Replace the iframe before the lookup returns. The original click remains
			// locked to its own preview, never to the replacement build.
			await writeFile(join(directory, "App.tsx"), APP.replace('id="ready"', 'id="rebuilt"'));
			const previous = await page.$('iframe[title="Demo preview"]');
			await page.evaluate(() =>
				window.previewFixture.emit({
					type: "workspace_paths_changed",
					narratorId: "narrator-id",
					truncated: true,
				}),
			);
			await page.waitForFunction(() => document.body.textContent?.includes("genUi.sending"));
			await page.waitForFunction((old) => !old?.isConnected, {}, previous);
			const nextFrame = await appFrame(page);
			await nextFrame.waitForSelector("#rebuilt");
			expect(contentVersion).not.toBe(displayed);
			await nextFrame.click("#direct");
			const submitted = page.waitForRequest((req) =>
				req.url().endsWith("/main/gen-ui/requests/decision"),
			);
			gate.resolve();
			const decision = await submitted;
			expect(JSON.parse(decision.postData() ?? "{}")).toMatchObject({
				fields: { palette: "blue" },
				status: "submitted",
				contentVersion: displayed,
			});
			await page.waitForFunction(() =>
				document.body.textContent?.includes("genUi.request.answered"),
			);
			expect(await page.$("[data-preview-confirm]")).toBeNull();

			// Legacy app API still asks for confirmation.
			await nextFrame.click("#ask");
			await page.waitForFunction(() =>
				document.body.textContent?.includes("Send this to the chat? Ship it"),
			);
			expect(messages).toEqual([]);
			const confirmChat = () =>
				Promise.all([
					page.waitForResponse((response) => response.url().endsWith("/messages")),
					page.click("[data-preview-confirm]"),
				]);
			const [legacy] = await confirmChat();
			expect(legacy.request().headers()["x-narrafork-canvas"]).toContain("&target=narrator-id");
			expect(messages).toEqual([{ message: "Ship it", clientSubmissionId: expect.any(String) }]);

			await nextFrame.click("#submit");
			await page.waitForFunction(() => document.body.textContent?.includes("size: L"));
			await page.click("[data-preview-cancel]");
			expect(messages).toHaveLength(1);
			await nextFrame.click("#submit");
			await page.waitForFunction(() => document.body.textContent?.includes("size: L"));
			await confirmChat();
			expect(messages[1]).toEqual({
				message: "Chosen\nsize: L\ncount: 2",
				clientSubmissionId: expect.any(String),
			});

			// The same app as a waiting render must never offer an expired answer as chat.
			await page.evaluate(() => window.previewFixture.wait(true));
			const open = () => page.locator('aria/Open in sidebar[role="button"]').click();
			detail = "expired";
			await open();
			const alert = await page.waitForSelector(".dv-render-overlay [role=alert]");
			expect(await alert?.evaluate((el) => el.textContent)).toBe("This form has closed");
			expect(await page.$("[data-preview-surface], [data-preview-confirm]")).toBeNull();
			expect(builds).toBe(3);
			expect(await page.evaluate(() => window.previewFixture.floatPreview())).toBe("floating");
			await page.waitForSelector(".dv-resize-container .dv-active-tab", { hidden: true });
			await page.click(".nf-panel-header > button:last-of-type");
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
			const app = await fileAppFrame(page, "[data-preview-surface] iframe");
			await app.waitForSelector("#submit");
			// Neither the trusted relay nor a legacy sendPrompt can turn an answer for
			// this waiting tool into chat or write to the open asynchronous question.
			const waitUrl = "/nf/api/narrators/narrator-id/gen-ui/form/tool%2F1?toolCallId=call%2F1";
			const unexpected: string[] = [];
			page.on("request", (req) => {
				if (/\/(?:messages|gen-ui\/(?:canvas-request|requests\/))/.test(req.url()))
					unexpected.push(req.url());
			});
			await app.type("input[name=vote]", "Yes");
			for (const [selector, message, fields] of [
				["#decide", "", { palette: "blue" }],
				['[role=form][aria-label="Vote"] button', "Adopt", { vote: "Yes" }],
				["#direct", "Try another", {}],
				["#ask", "Ship it", {}],
			] as const) {
				await app.click(selector);
				await page.waitForSelector("[data-preview-confirm]");
				expect(await page.$eval("[data-preview-surface]", (node) => node.textContent)).toContain(
					`Submit this answer? ${JSON.stringify({ message, fields }, null, 2)}`,
				);
				expect(await page.$("[data-preview-recipient]")).toBeNull();
				expect(answers).toEqual([]);
				await Promise.all([
					page.waitForResponse((response) => response.url().endsWith(waitUrl)),
					page.click("[data-preview-confirm]"),
				]);
				await page.waitForSelector("[data-preview-surface] [role=alert]");
				expect(answers.splice(0)).toEqual([
					{ url: waitUrl, body: { status: "submitted", message, fields } },
				]);
				expect(unexpected).toEqual([]);
			}
			// Individual fields fit; composing the labels and two values for a message does not.
			const comments = '[role=form][aria-label="Comments"]';
			for (const name of ["first", "second"]) {
				await app.focus(`${comments} input[name=${name}]`);
				await page.keyboard.sendCharacter("x".repeat(1000));
			}
			await app.click(`${comments} button`);
			const warning = await app.waitForSelector(`${comments} [role=alert]`);
			expect(await warning?.evaluate((el) => el.textContent)).toContain("2000");
			expect(await page.$("[data-preview-confirm]")).toBeNull();
			expect(unexpected).toEqual([]);
			await app.evaluate(() => window.scrollTo(0, 0));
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

			// No dock on a phone: use the scoped file reader, not /fs or the chat route.
			const phone = await browser.newPage();
			phone.setDefaultTimeout(8_000);
			await phone.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
			await phone.goto(`http://127.0.0.1:${server.port}/nf/`, { waitUntil: "networkidle0" });
			await phone.evaluate(() => window.previewFixture.show(new Date().toISOString()));
			const mobileApp = await appFrame(phone);
			expect(await phone.evaluate(() => document.querySelector(".dv-groupview") === null)).toBe(
				true,
			);
			const errors: string[] = [];
			phone.on("pageerror", (error) => errors.push(String(error)));
			for (const theme of ["light", "dark"] as const) {
				await phone.evaluate((value) => window.previewFixture.theme(value), theme);
				const [image] = await Promise.all([
					phone.waitForRequest((req) =>
						req.url().includes("/narrator-id/file-references/image-preview?"),
					),
					mobileApp.click("#file"),
				]).catch(async (error) => {
					throw new Error(
						`Canvas file drawer failed: ${errors.join(", ")} ${await phone.evaluate(() => document.body.innerText)}`,
						{ cause: error },
					);
				});
				const query = new URL(image.url()).searchParams;
				expect(query.get("path")).toBe("/workspace/images/choice.png");
				expect(query.get("deviceId")).toBe("local");
				await phone.waitForSelector("[role=dialog] img");
				expect(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
					true,
				);
				await phone.keyboard.press("Escape");
				await phone.waitForSelector("[role=dialog]", { hidden: true });
			}
			await phone.close();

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
