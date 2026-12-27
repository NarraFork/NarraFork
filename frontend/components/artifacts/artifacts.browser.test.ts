import { expect, test } from "bun:test";
import type { Artifact, ArtifactShare } from "@shared/artifacts";
import puppeteer, { type Page } from "puppeteer-core";
import { buildBrowserAssets, fileAppFrame } from "../gen-ui/browser-test-assets";
import { browserLaunchEnvironment, previewResult } from "../gen-ui/test-fixtures";

const executablePath = process.env.NF_TEST_CHROMIUM_PATH || process.env.BROWSER_EXECUTABLE;
const browserTest = executablePath ? test : test.skip;
const credential = "s".repeat(43);
const now = new Date().toISOString();
const prototype: Artifact = {
	id: "login",
	revision: "saved-version",
	title: "Sign-in prototype",
	description: "Compare three color schemes and try the login flow.",
	usage: "temporary",
	format: "canvas",
	createdAt: now,
	updatedAt: now,
	creatorId: "author",
	creatorName: "Alex",
	projectId: "p1",
	projectName: "Website",
	narratorId: "session-one",
	narratorTitle: "Account design",
	canvas: {
		canvasId: "login",
		narratorId: "session-one",
		toolUseId: "tool/one",
		toolCallId: "call-one",
	},
	canManage: true,
	shared: false,
	received: null,
};

async function click(page: Page, label: string, selector = "button") {
	await page.waitForFunction(
		(name, query) =>
			Array.from(document.querySelectorAll(query)).some(
				(node) => node.textContent?.trim() === name,
			),
		{},
		label,
		selector,
	);
	await page.evaluate(
		(name, query) =>
			Array.from(document.querySelectorAll<HTMLElement>(query))
				.find((node) => node.textContent?.trim() === name)
				?.click(),
		label,
		selector,
	);
}

async function snapshot(page: Page, name: string) {
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
	if (!process.env.NF_ARTIFACT_SCREENSHOTS) return;
	await page.evaluate(async () => {
		await document.fonts.ready;
		// Mantine starts the menu transition after its first position calculation.
		await new Promise<void>((resolve) =>
			requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
		);
		await Promise.all(
			document
				.getAnimations()
				.filter((animation) => animation.effect?.getTiming().iterations !== Infinity)
				.map((animation) => animation.finished.catch(() => {})),
		);
	});
	await page.screenshot({ path: `.narrafork/artifacts-compact/${name}.png` });
}

browserTest(
	"library operations and sandboxed public and received artifacts",
	async () => {
		const assets = await buildBrowserAssets("../artifacts/artifacts.browser.fixture.tsx");
		const items: Artifact[] = [
			{ ...prototype },
			{
				...prototype,
				id: "report",
				title: "Weekly report",
				description: "Release readiness and open issues",
				format: "document",
				canvas: null,
				usage: "long_term",
				shared: true,
			},
			{
				...prototype,
				id: "shared",
				title: "Planning tool",
				description: "Choose the number of seats to estimate your budget.",
				canvas: null,
				usage: "long_term",
				narratorId: null,
				narratorTitle: null,
				projectId: null,
				projectName: null,
				received: "fixed",
				canManage: false,
				creatorName: "Mina",
			},
		];
		for (const [title, format, description] of [
			["Release notes", "document", "Changes for the desktop app"],
			["Product walkthrough", "video", "First-run experience"],
			["Roadmap", "canvas", "Upcoming milestones"],
			["Order history", "spreadsheet", "Completed orders by channel"],
			["Audio sample", "audio", "Voiceover for the tutorial"],
			["Report bundle", "archive", ""],
			["Customer survey", "canvas", "Pricing and support"],
			["Testing checklist", "document", ""],
			["Usage by region", "spreadsheet", "Monthly active users"],
			["Dashboard", "canvas", "Live inventory"],
			["Settings on mobile", "video", ""],
			["Delivery estimate", "canvas", "Select a destination"],
			["Team profile", "document", ""],
			["Monthly invoices", "archive", ""],
			["Layout comparison", "canvas", "Navigation redesign"],
			["Supplier list", "spreadsheet", ""],
			["Feedback form", "canvas", ""],
		] as const)
			items.push({
				...prototype,
				id: `item-${items.length}`,
				title,
				format,
				description,
				canvas: null,
			});
		const shares: ArtifactShare[] = [];
		let privateKit = false;
		let handoffError: string | null = null;
		const holdUsage = Promise.withResolvers<void>();
		const usageStarted = Promise.withResolvers<void>();
		const releaseDownload = Promise.withResolvers<void>();
		const downloadStarted = Promise.withResolvers<void>();
		const requests: { path: string; auth: string | null; method: string; body: unknown }[] = [];
		const app = previewResult("Local interactions");
		const content = {
			kind: "app",
			title: "Shared prototype",
			description: "",
			js: app.js,
			css: "#app { display:grid; justify-items:start; gap:var(--mantine-spacing-sm); padding:var(--mantine-spacing-md); } #app p { margin:0; }",
		};
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const url = new URL(request.url);
				const file = assets(url.pathname);
				if (file) return file;
				if (!url.pathname.startsWith("/nf/api/"))
					return new Response(
						'<!doctype html><html><head><base href="/nf/"><link rel="stylesheet" href="fixture.css"></head><body><div id="root"></div><script type="module" src="fixture.js"></script></body></html>',
						{ headers: { "Content-Type": "text/html" } },
					);
				const path = url.pathname.slice("/nf/api".length);
				const auth = request.headers.get("Authorization");
				const body = request.body ? await request.json() : null;
				requests.push({ path: path + url.search, auth, method: request.method, body });
				if (path === "/public/artifacts/report/content")
					return Response.json({
						kind: "file",
						title: "Report",
						description: "",
						name: "report.html",
						mime: "text/plain",
						bytes: 30,
					});
				if (path === "/public/artifacts/report/download")
					return new Response('<img src="/nf/api/private">', {
						headers: { "Content-Type": "text/html" },
					});
				if (path === "/public/artifacts/markup/content")
					return Response.json({
						kind: "markup",
						title: "Shared calculator",
						description: "",
						source:
							'<Stack><TextInput id="field" label="Seats" bind="count"/><Text id="result">{$count}</Text><Button id="send" onClick={sendPrompt("private")}>Send</Button></Stack>',
					});
				if (path === "/public/artifacts/share-one/content" || path === "/artifacts/shared/content")
					return Response.json(
						privateKit
							? { ...content, kit: { js: "throw new Error('private')", css: "" } }
							: content,
					);
				if (path === "/artifacts/photo/thumbnail") {
					return new Response(
						Buffer.from(
							"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDvZkwAAAABJRU5ErkJggg==",
							"base64",
						),
						{ headers: { "Content-Type": "image/png" } },
					);
				}
				if (path === "/artifacts/photo" && request.method === "PATCH") {
					usageStarted.resolve();
					await holdUsage.promise;
					return Response.json(Object.assign(items[0], body, { revision: "photo-version-2" }));
				}
				if (path === "/artifacts/report/content" || path === "/artifacts/item-3/content") {
					const report = path === "/artifacts/report/content";
					return Response.json({
						kind: "file",
						title: report ? "Weekly report" : "Release notes",
						description: "",
						name: report ? "report.docx" : "notes.txt",
						mime: report ? "application/octet-stream" : "text/plain",
						bytes: 800_000,
					});
				}
				if (path === "/artifacts/report/download") {
					downloadStarted.resolve();
					await releaseDownload.promise;
					return new Response("docx");
				}
				if (path === "/artifacts/film/content")
					return Response.json({
						kind: "file",
						title: "Film",
						description: "",
						name: "film.mp4",
						mime: "video/mp4",
						bytes: 300 * 1024 * 1024,
					});
				if (path === "/artifacts/film/stream" && request.method === "POST")
					return Response.json({ ticket: "t".repeat(43), expiresAt: now });
				if (path === `/public/artifact-files/${"t".repeat(43)}`)
					return new Response("", { headers: { "Content-Type": "video/mp4" } });
				if (path === "/artifacts/handbook/content")
					return Response.json({
						kind: "file",
						title: "Handbook",
						description: "",
						name: "handbook.pdf",
						mime: "application/pdf",
						bytes: 8,
					});
				if (path === "/artifacts/handbook/download")
					return new Response("%PDF-1.4", { headers: { "Content-Type": "application/pdf" } });
				if (path === "/artifacts/login/content") return Response.json(content);
				if (path === "/artifacts/login/canvas") return Response.json({ canvas: items[0].canvas });
				if (path === "/artifacts" && request.method === "GET") {
					const usage = url.searchParams.get("usage");
					return Response.json({
						items: items.filter(
							(item) =>
								(!usage || item.usage === usage) &&
								item.title.includes(url.searchParams.get("q") ?? ""),
						),
						nextCursor: null,
					});
				}
				if (path === "/artifacts/login" && request.method === "PATCH")
					return Response.json(Object.assign(items[0], body));
				if (path === "/artifacts/login/shares" && request.method === "POST") {
					if (privateKit)
						return Response.json(
							{ code: "ARTIFACT_PRIVATE_KIT", error: "Not shareable" },
							{ status: 409 },
						);
					const share = {
						id: "share-one",
						version: body.version,
						recipientId: body.recipientId ?? null,
						recipientName: body.recipientId ? "Mina" : null,
						createdAt: now,
					};
					shares.push(share);
					return Response.json({ ...share, token: share.recipientId ? undefined : credential });
				}
				if (path === "/artifacts/login/shares/share-one" && request.method === "DELETE") {
					shares.length = 0;
					return Response.json({ ok: true });
				}
				if (path === "/artifacts/login/shares") return Response.json(shares);
				if (path === "/artifacts/login/continue") {
					if (handoffError)
						return Response.json(
							{ code: handoffError, error: "Not allowed" },
							{ status: handoffError === "ARTIFACT_HANDOFF_OWNER" ? 409 : 404 },
						);
					return Response.json({
						handoffId: "reference-one",
						prompt: 'Artifact {"action":"read"}',
					});
				}
				if (path === "/artifacts" && request.method === "POST") return Response.json(items[1]);
				if (path === "/narrators")
					return Response.json({
						items: [{ id: "session-one", title: "Account design" }],
						hasMore: false,
						nextCursor: null,
					});
				if (path === "/projects") return Response.json([{ id: "p1", name: "Website" }]);
				if (path === "/auth/me") return Response.json({ id: "author", username: "Alex" });
				if (path === "/chat/directory") return Response.json([{ id: "other", username: "Mina" }]);
				return Response.json({ error: "Unexpected request" }, { status: 404 });
			},
		});
		const browser = await puppeteer.launch({
			executablePath,
			headless: true,
			args: ["--no-sandbox", "--no-first-run"],
			env: browserLaunchEnvironment(),
		});
		try {
			const page = await browser.newPage();
			page.setDefaultTimeout(6000);
			const base = `http://127.0.0.1:${server.port}/nf`;
			const menu = 'button[aria-label="Actions for Sign-in prototype"]';
			const errors: string[] = [];
			page.on("pageerror", (error) => {
				errors.push(String(error));
				console.error(error);
			});
			// A row update must not lock another item's preview or close it on completion.
			items.unshift(
				{ ...prototype, id: "photo", title: "Photo", format: "image", canvas: null },
				{ ...prototype, id: "handbook", title: "Handbook", format: "document", canvas: null },
				{ ...prototype, id: "film", title: "Film", format: "video", canvas: null },
			);
			await page.goto(`${base}/artifacts`);
			const thumbnail = 'button[aria-label="Open Photo"] img';
			await page.waitForFunction(
				(selector) => document.querySelector<HTMLImageElement>(selector)?.naturalWidth === 1,
				{},
				thumbnail,
			);
			const initialUrl = await page.$eval(thumbnail, (img) => img.getAttribute("src"));
			expect(requests.at(-1)).toMatchObject({
				path: "/artifacts/photo/thumbnail?revision=saved-version",
				auth: "Bearer fixture-private-token",
			});
			await page.evaluate(() => {
				document.addEventListener("click", (event) => {
					if (!(event.target instanceof HTMLAnchorElement) || !event.target.download) return;
					event.preventDefault();
					document.body.dataset.download = event.target.download;
				});
				const revoke = URL.revokeObjectURL;
				URL.revokeObjectURL = (url) => {
					document.body.dataset.released = url;
					revoke(url);
				};
			});
			// A PDF opens in place. A `sandbox` here would leave the browser's viewer blank.
			await page.click('button[aria-label="Open Handbook"]');
			const viewer = await page.waitForSelector('[role="dialog"] iframe[title="handbook.pdf"]');
			expect(
				await viewer!.evaluate((frame) => ({
					src: frame.getAttribute("src")?.slice(0, 5),
					sandbox: frame.hasAttribute("sandbox"),
					fills: frame.getBoundingClientRect().height > innerHeight / 2,
				})),
			).toEqual({ src: "blob:", sandbox: false, fills: true });
			expect(await page.$eval('[role="dialog"]', (el) => el.textContent)).toContain("Download");
			await page.keyboard.press("Escape");
			await page.waitForSelector('[role="dialog"]', { hidden: true });
			// A large file is never held in the page: the browser plays and saves it by itself.
			await page.evaluate(() => {
				new MutationObserver(() => {
					const video = document.querySelector("video");
					if (video) document.body.dataset.video = video.getAttribute("src") ?? "";
				}).observe(document.body, { childList: true, subtree: true });
			});
			await page.click('button[aria-label="Open Film"]');
			const address = `/nf/api/public/artifact-files/${"t".repeat(43)}`;
			const saving = await page.waitForSelector('[role="dialog"] a[target="_blank"]');
			expect(await saving!.evaluate((link) => link.getAttribute("href"))).toBe(
				`${address}?download=1`,
			);
			expect(await page.evaluate(() => document.body.dataset.video)).toBe(address);
			// This fixture sends no playable video, so the preview says what to do instead.
			await page.waitForFunction(() => document.body.innerText.includes("No preview available"));
			expect(requests.some((r) => r.path === "/artifacts/film/download")).toBe(false);
			await page.keyboard.press("Escape");
			await page.waitForSelector('[role="dialog"]', { hidden: true });
			requests.length = 0;
			await page.click('button[aria-label="Actions for Photo"]');
			await click(page, "Keep for long-term use");
			await usageStarted.promise;
			await page.click('button[aria-label="Open Weekly report"]');
			await page.waitForFunction(() => document.body.innerText.includes("No preview available"));
			expect(requests.some((r) => r.path.endsWith("/download"))).toBe(false);
			await click(page, "Download");
			await downloadStarted.promise;
			await page.keyboard.press("Escape");
			await page.waitForSelector('[role="dialog"]', { hidden: true });
			await page.click('button[aria-label="Open Release notes"]');
			await page.waitForFunction(() => document.body.innerText.includes("notes.txt"));
			releaseDownload.resolve();
			holdUsage.resolve();
			await page.waitForFunction(
				(selector, old) =>
					document.querySelector<HTMLImageElement>(selector)?.naturalWidth === 1 &&
					document.body.dataset.released === old,
				{},
				thumbnail,
				initialUrl,
			);
			expect(requests.at(-1)?.path).toBe("/artifacts/photo/thumbnail?revision=photo-version-2");
			expect(await page.$eval('[role="dialog"]', (el) => el.textContent)).toContain("notes.txt");
			expect(await page.evaluate(() => document.body.dataset.download)).toBeUndefined();
			expect(requests.filter((r) => r.path.endsWith("/download"))).toHaveLength(1);
			await page.keyboard.press("Escape");
			await page.waitForSelector('[role="dialog"]', { hidden: true });
			await page.click('button[aria-label="Open Weekly report"]');
			await click(page, "Download");
			await page.waitForFunction(() => document.body.dataset.download === "report.docx");
			const secondUrl = await page.$eval(thumbnail, (img) => img.getAttribute("src"));
			await page.evaluate(() => {
				const key = "narrafork_token";
				const oldValue = localStorage.getItem(key);
				localStorage.setItem(key, "second-account");
				window.dispatchEvent(
					new StorageEvent("storage", { key, oldValue, newValue: "second-account" }),
				);
			});
			await page.waitForFunction(
				(selector, old) =>
					document.querySelector<HTMLImageElement>(selector)?.naturalWidth === 1 &&
					document.body.dataset.released === old,
				{},
				thumbnail,
				secondUrl,
			);
			expect(requests.at(-1)).toMatchObject({
				path: "/artifacts/photo/thumbnail?revision=photo-version-2",
				auth: "Bearer second-account",
			});
			expect(await page.$('[role="dialog"]')).toBeNull();
			items.splice(0, 3);
			requests.length = 0;
			for (const width of [1440, 390]) {
				await page.setViewport({ width, height: width === 390 ? 844 : 900 });
				for (const theme of ["light", "dark"]) {
					const tag = `${theme}-${width}`;
					await page.goto(`${base}/artifacts?${theme}`);
					await page.waitForSelector(menu);
					const open = 'button[aria-label="Open Sign-in prototype"]';
					const search = 'button[aria-label="Search by name"]';
					const filters = 'button[aria-label="Filters"]';
					const rows = await page.$$eval('[role="listitem"]', (nodes) => ({
						visible: nodes.filter((node) => node.getBoundingClientRect().bottom <= innerHeight)
							.length,
						buttons: nodes.slice(0, 3).map((node) => node.querySelectorAll("button").length),
						text: nodes[0].textContent,
					}));
					expect(rows.buttons).toEqual([2, 2, 1]);
					expect(rows.visible).toBeGreaterThanOrEqual(width === 390 ? 13 : 16);
					expect(rows.text).toBe(prototype.title + prototype.description);
					expect(await page.$('input[type="search"], input[placeholder="All"]')).toBeNull();
					const pointer = await page.$eval(menu, (button) => ({
						hover: matchMedia("(hover: hover)").matches,
						fine: matchMedia("(pointer: fine)").matches,
						coarse: matchMedia("(pointer: coarse)").matches,
						opacity: getComputedStyle(button).opacity,
					}));
					if (process.env.NF_ARTIFACT_SCREENSHOTS)
						console.info(`${tag}: ${rows.visible} full rows`, pointer);
					expect(pointer.opacity).toBe(width === 390 || pointer.coarse ? "1" : "0");
					await snapshot(page, `list-${tag}`);
					await page.hover(open);
					expect(await page.$eval(menu, (node) => getComputedStyle(node).opacity)).toBe("1");
					await snapshot(page, `hover-${tag}`);
					await page.mouse.move(0, 0);
					await page.focus(search);
					await page.keyboard.press("Enter");
					await page.waitForSelector('input[type="search"]:focus');
					await snapshot(page, `search-${tag}`);
					await page.keyboard.press("Escape");
					await page.waitForSelector(`${search}:focus`);
					await page.click(filters);
					await page.waitForSelector('input[placeholder="All"]');
					await snapshot(page, `filters-${tag}`);
					await page.click(filters);
					await page.focus(open);
					await page.keyboard.press("Tab");
					await page.waitForSelector(`${menu}:focus-visible`);
					expect(await page.$eval(menu, (node) => getComputedStyle(node).opacity)).toBe("1");
					await snapshot(page, `keyboard-${tag}`);
					await page.keyboard.press("Enter");
					await page.waitForFunction(() => {
						const list = document.querySelector('[role="menu"]');
						return (
							list &&
							list.getBoundingClientRect().width > 0 &&
							getComputedStyle(list).opacity === "1"
						);
					});
					await snapshot(page, `menu-${tag}`);
					await click(page, "Share");
					await page.waitForSelector('[role="dialog"]');
					await snapshot(page, `share-${tag}`);
					await click(page, "Team member", "label");
					await click(page, "Share", '[role="dialog"] button');
					await page.waitForFunction(() =>
						document.body.textContent?.includes("Choose a recipient."),
					);
					await snapshot(page, `recipient-${tag}`);
					await click(page, "Cancel");
					await page.waitForSelector('[role="dialog"]', { hidden: true });
					if (process.env.NF_ARTIFACT_SCREENSHOTS) {
						await click(page, "Add file");
						await page.waitForSelector('[role="dialog"]');
						await snapshot(page, `add-${tag}`);
						await click(page, "Cancel");
						await page.waitForSelector('[role="dialog"]', { hidden: true });
						await page.click(menu);
						await click(page, "Continue editing");
						await page.waitForSelector('[role="dialog"]');
						await snapshot(page, `continue-${tag}`);
						await page.keyboard.press("Escape");
						await page.waitForSelector('[role="dialog"]', { hidden: true });
					}
				}
			}
			expect(shares).toHaveLength(0);
			// A stale tool locator must not stop its owner using the separately stored delivery.
			const beforeSnapshot = requests.length;
			await page.click(menu);
			await click(page, "View saved version");
			const saved = await fileAppFrame(page, "iframe");
			await saved.waitForSelector("#increment");
			await saved.click("#increment");
			await saved.waitForFunction(() => document.body.innerText.includes("Count 1"));
			await saved.evaluate(() =>
				window.top?.postMessage(
					{ type: "narrafork:ui-action", action: "sendPrompt", value: "not sent" },
					"*",
				),
			);
			await snapshot(page, "saved-dark-390");
			expect(requests.slice(beforeSnapshot).map((request) => request.path)).toEqual([
				"/artifacts/login/content",
			]);
			expect(await page.$eval("iframe", (node) => node.getAttribute("sandbox"))).toBe(
				"allow-scripts",
			);
			await page.click('[role="dialog"] button');
			await page.waitForSelector('[role="dialog"]', { hidden: true });
			privateKit = true;
			await page.click(menu);
			await click(page, "Share");
			await click(page, "Create link");
			await page.waitForFunction(() => document.body.innerText.includes("private component kit"));
			expect(await page.$('input[readonly][placeholder="Public link"]')).toBeNull();
			await click(page, "Team member", "label");
			await page.locator('input[placeholder="Search users"]').fill("Min");
			await click(page, "Mina", '[role="option"]');
			await click(page, "Share", '[role="dialog"] button');
			await page.waitForFunction(() => document.body.innerText.includes("private component kit"));
			expect(shares).toHaveLength(0);
			await click(page, "Cancel");
			await page.waitForSelector('[role="dialog"]', { hidden: true });
			await page.click('button[aria-label="Open Planning tool"]');
			await page.waitForFunction(() => document.body.innerText.includes("private components"));
			expect(await page.$("iframe")).toBeNull();
			await page.keyboard.press("Escape");
			await page.waitForSelector('[role="dialog"]', { hidden: true });
			privateKit = false;
			await page.click('button[aria-label="Search by name"]');
			await page.type('input[type="search"]', "Sign-in");
			await page.waitForFunction(() => document.querySelectorAll('[role="listitem"]').length === 1);
			await page.click('button[aria-label="Filters"]');
			await page.click('input[placeholder="All"]');
			await click(page, "One-off", '[role="option"]');
			await page.click('button[aria-label="Filters (1)"]');
			await page.waitForSelector(menu);
			await page.click(menu);
			await click(page, "Keep for long-term use");
			await page.waitForFunction(() => document.body.textContent?.includes("No artifacts match"));
			await page.click('button[aria-label="Filters (1)"]');
			await click(page, "Clear filters");
			await page.click('button[aria-label="Filters"]');
			await page.click('button[aria-label="Close search"]');
			await page.waitForSelector(menu);
			await page.click(menu);
			await click(page, "Share");
			await click(page, "Always latest", "label");
			await click(page, "Create link");
			const link = await page.waitForSelector('input[readonly][placeholder="Public link"]');
			expect(await link?.evaluate((el) => (el as HTMLInputElement).value)).toBe(
				`${base}/shared/artifacts/share-one#token=${credential}`,
			);
			expect(shares[0].version).toBe("latest");
			await snapshot(page, "link-dark-390");
			await click(page, "Revoke");
			await snapshot(page, "revoke-dark-390");
			await click(page, "Revoke access");
			await page.waitForSelector('input[placeholder="Public link"]', { hidden: true });
			expect(shares).toHaveLength(0);
			await click(page, "Team member", "label");
			await page.locator('input[placeholder="Search users"]').fill("Min");
			await click(page, "Mina", '[role="option"]');
			await click(page, "This version", "label");
			await click(page, "Share", '[role="dialog"] button');
			await page.waitForFunction(
				() => document.querySelector('[role="status"]')?.textContent === "Shared with Mina.",
			);
			expect(shares[0]).toMatchObject({ recipientId: "other", version: "fixed" });
			await click(page, "Done");
			await page.waitForSelector('[role="dialog"]', { hidden: true });
			await click(page, "Add file");
			await click(page, "Add file", '[role="dialog"] button');
			await page.waitForFunction(() => document.body.textContent?.includes("Enter a file path."));
			await snapshot(page, "add-dark-390");
			await page.click('input[placeholder="Choose a session"]');
			await click(page, "Account design", '[role="option"]');
			await page.type('input[placeholder$="reports/summary.pdf"]', "summary.pdf");
			await click(page, "Add file", '[role="dialog"] button');
			await page.waitForSelector('[role="dialog"]', { hidden: true });
			expect(requests.find((r) => r.path === "/artifacts" && r.method === "POST")?.body).toEqual({
				narratorId: "session-one",
				path: "summary.pdf",
			});
			await page.click(menu);
			await click(page, "Continue editing");
			await page.waitForSelector('[role="dialog"]');
			await snapshot(page, "continue-dark-390");
			expect(await page.$eval('[role="dialog"]', (el) => el.textContent)).toContain(
				"/load artifact",
			);
			for (const [code, expected] of [
				["ARTIFACT_HANDOFF_OWNER", "owned by the artifact owner"],
				["ARTIFACT_UNAVAILABLE", "choose a writable session"],
			] as const) {
				handoffError = code;
				await click(page, "Open draft", '[role="dialog"] button');
				await page.waitForFunction((text) => document.body.innerText.includes(text), {}, expected);
				expect(await page.evaluate(() => sessionStorage.getItem("draft"))).toBeNull();
			}
			handoffError = null;
			await Promise.all([
				page.waitForNavigation(),
				click(page, "Open draft", '[role="dialog"] button'),
			]);
			expect(page.url()).toBe(`${base}/narrators/session-one?view=monitor`);
			const draft = await page.evaluate(() => sessionStorage.getItem("draft"));
			expect(draft).toContain("update the original, not a copy");
			expect(draft).toContain("Artifact: login/reference-one");
			expect(draft).not.toContain("action");
			expect(
				requests.filter((r) => r.method === "POST").every((r) => r.path.startsWith("/artifacts")),
			).toBe(true);
			await page.waitForSelector('button[aria-label="Open Sign-in prototype"]');
			await Promise.all([
				page.waitForNavigation(),
				page.click('button[aria-label="Open Sign-in prototype"]'),
			]);
			expect(new URL(page.url()).searchParams.get("canvas")).toBe("nf-canvas://open?id=login");
			// Localize representative deliveries too, not just the toolbar.
			const chinese = [
				["登录页原型", "切换三组配色，体验登录流程"],
				["本周进展", "上线准备与待解决的问题"],
				["预算计算器", "按团队人数估算费用"],
				["版本说明", "桌面端更新记录"],
				["产品演示", "新用户首次使用流程"],
				["发布计划", "下一阶段里程碑"],
				["订单明细", "各渠道已完成订单"],
				["旁白试听", "入门教程配音"],
				["调研资料包", "用户访谈"],
				["客户问卷", "套餐价格与售后服务"],
				["回归测试清单", "移动端适配"],
				["分区用量", "各地区月活跃用户"],
				["库存看板", "仓库调度"],
				["手机端设置", "通知与外观调整演示"],
				["配送时效估算", "按目的地查询预计送达时间"],
				["团队介绍", "品牌官网"],
			] as const;
			chinese.forEach(([title, description], index) =>
				Object.assign(items[index], { title, description }),
			);
			for (const theme of ["dark", "light"]) {
				await page.goto(`${base}/artifacts?lang=zh-CN&${theme}`);
				await page.waitForSelector('[role="listitem"]');
				await snapshot(page, `zh-${theme}-390`);
				if (theme === "dark") {
					await page.click('button[aria-label="「登录页原型」的操作"]');
					await click(page, "继续修改");
					await page.waitForSelector('[role="dialog"]');
					await snapshot(page, "zh-continue-dark-390");
					await Promise.all([
						page.waitForNavigation(),
						click(page, "打开草稿", '[role="dialog"] button'),
					]);
					const translatedDraft = await page.evaluate(() => sessionStorage.getItem("draft"));
					expect(translatedDraft).toContain("请用 Artifact 工具读取并更新原产物");
					expect(translatedDraft).toContain("Artifact: login/reference-one");
					expect(translatedDraft).not.toContain("/load");
				}
			}
			privateKit = true;
			await page.click('button[aria-label="「登录页原型」的操作"]');
			await click(page, "分享");
			await click(page, "创建链接");
			await page.waitForFunction(() =>
				document.body.innerText.includes("项目私有组件库，不能分享"),
			);
			await snapshot(page, "zh-kit-error-light-390");
			await click(page, "取消");
			await page.waitForSelector('[role="dialog"]', { hidden: true });
			privateKit = false;
			await page.click('button[aria-label="打开「预算计算器」"]');
			const received = await fileAppFrame(page, "iframe");
			await received.waitForSelector("#increment");
			expect(requests.at(-1)?.path).toBe("/artifacts/shared/content");
			expect(requests.every((r) => r.auth === "Bearer fixture-private-token")).toBe(true);
			requests.length = 0;
			privateKit = true;
			await page.goto(`${base}/shared/artifacts/share-one?lang=zh-CN#token=${credential}`);
			await page.waitForFunction(() => document.body.innerText.includes("此画布使用了私有组件"));
			expect(await page.$("iframe")).toBeNull();
			expect(requests).toHaveLength(1);
			expect(requests[0].auth).toBe(`Share ${credential}`);
			requests.length = 0;
			privateKit = false;
			await page.goto(
				`${base}/shared/artifacts/share-one?dark&target=session-one#token=${credential}`,
			);
			const appFrame = await fileAppFrame(page, "iframe");
			await appFrame.waitForSelector("#increment");
			await appFrame.click("#increment");
			await appFrame.waitForFunction(() => document.body.innerText.includes("Count 1"));
			await appFrame.evaluate(() =>
				window.top?.postMessage(
					{ type: "narrafork:ui-action", action: "sendPrompt", value: "private" },
					"*",
				),
			);
			await snapshot(page, "public-dark-390");
			expect(
				await page.$eval("iframe", (frame) => [
					frame.getAttribute("sandbox"),
					frame.getAttribute("referrerpolicy"),
				]),
			).toEqual(["allow-scripts", "no-referrer"]);
			await page.goto(`${base}/shared/artifacts/markup#token=${credential}`);
			const markup = await fileAppFrame(page, "iframe");
			await markup.waitForSelector("#field");
			await markup.type("#field", "42");
			await markup.waitForFunction(() => document.querySelector("#result")?.textContent === "42");
			expect(await markup.$("#send")).toBeNull();
			await snapshot(page, "public-light-390");
			await page.goto(`${base}/shared/artifacts/report#token=${credential}`);
			await page.waitForFunction(() =>
				document.body.innerText.includes('<img src="/nf/api/private">'),
			);
			expect(await page.$("img, iframe")).toBeNull();
			expect(requests.map((r) => r.path)).toEqual([
				"/public/artifacts/share-one/content",
				"/public/artifacts/markup/content",
				"/public/artifacts/report/content",
				"/public/artifacts/report/download",
			]);
			expect(requests.every((r) => r.method === "GET" && r.auth === `Share ${credential}`)).toBe(
				true,
			);
			expect(errors).toEqual([]);
		} finally {
			await browser.close();
			await server.stop(true);
		}
	},
	60_000,
);
