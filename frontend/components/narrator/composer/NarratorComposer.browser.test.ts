import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type ComposerDocument,
	composerDocumentText,
	legacyComposerDocumentText,
} from "@shared/composer-document";
import type { CommunicationCandidates } from "@shared/narrator-communication";
import { foldHandle } from "@shared/narrator-handle";
import { MAX_NARRATOR_DRAFT_CHARS } from "@shared/narrator-limits";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { heightTransitionStepLimit } from "./height-transition-sampling.test-support";
import type * as Fixture from "./NarratorComposer.browser-fixture";

type FixtureWindow = Window & { fixture: typeof Fixture };
const executablePath =
	process.env.NF_TEST_CHROMIUM_PATH ??
	"/home/fulcrum/.cache/puppeteer/chrome/linux-146.0.7680.31/chrome-linux64/chrome";
let browser: Browser | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;
const errors = new WeakMap<Page, string[]>();
const narratorReads = new WeakMap<Page, string[]>();
type MentionFixtureSeed = Parameters<typeof Fixture.mentionCandidates>[0];
let mentionCandidateRows: MentionFixtureSeed = [];
let heldMentionSearch: ReturnType<typeof Promise.withResolvers<void>> | undefined;
let heldMentionExact: ReturnType<typeof Promise.withResolvers<void>> | undefined;
function releaseMentionSearch() {
	heldMentionSearch?.resolve();
	heldMentionSearch = undefined;
	heldMentionExact?.resolve();
	heldMentionExact = undefined;
}
function trackNarratorReads(page: Page) {
	const paths: string[] = [];
	narratorReads.set(page, paths);
	page.on("request", (request) => {
		const path = new URL(request.url()).pathname;
		if (request.method() === "GET" && path.startsWith("/api/narrators/")) paths.push(path);
	});
}
const emptyDraft = {
	hasDraft: false,
	text: "",
	fileReferences: [],
	revision: 1,
	updatedAt: null,
	updatedBy: null,
	sourceId: null,
};
const persistentDrafts = new Map<
	string,
	{
		hasDraft: boolean;
		revision: number;
		updatedAt: string | null;
		text: string;
		fileReferences: unknown[];
		composerDocument?: ComposerDocument;
		sourceId: string | null;
	}
>();
beforeAll(async () => {
	if (!existsSync(executablePath)) throw new Error(`Chromium unavailable: ${executablePath}`);
	const bundle = await Bun.build({
		entrypoints: [
			fileURLToPath(new URL("./NarratorComposer.browser-fixture.tsx", import.meta.url)),
		],
		target: "browser",
		format: "esm",
		splitting: true,
		define: {
			"process.env.NODE_ENV": '"production"',
			"import.meta.env": '{"DEV":false,"PROD":true}',
		},
		plugins: [
			{
				name: "pause-native-attachment-read-delivery",
				setup(build) {
					build.onLoad({ filter: /use-composer-attachments\.ts$/ }, async ({ path }) => {
						const source = await Bun.file(path).text();
						const marker = "void loadDraftImageAttachments(currentUserId, narratorId)";
						if (!source.includes(marker)) throw new Error("Attachment read test boundary missing");
						// Keep native IndexedDB/Blob reconstruction; only delay delivery to the real hook.
						const gate = `${marker}.then(async loaded => {
						await (globalThis as typeof globalThis & { __draftAttachmentReadGate?: (user: string, narrator: string) => Promise<void> }).__draftAttachmentReadGate?.(currentUserId, narratorId);
						return loaded;
					})`;
						return {
							contents: source.replace(marker, gate),
							loader: "ts",
							resolveDir: dirname(path),
						};
					});
				},
			},
		],
	});
	if (!bundle.success) throw new Error(bundle.logs.join("\n"));
	const assets = new Map(bundle.outputs.map((output) => [`/${basename(output.path)}`, output]));
	const script = bundle.outputs.find((output) => output.kind === "entry-point");
	const scriptPath = script && `/${basename(script.path)}`;
	const styles = [...assets.keys()].filter((path) => path.endsWith(".css"));
	if (!script || !styles.length) throw new Error("Composer/CSS bundle missing");
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const path = url.pathname;
			if (path === "/__fixture/mention-candidates" && request.method === "POST") {
				const seed = (await request.json()) as {
					candidates: MentionFixtureSeed;
					holdRemote: boolean;
					holdExact: boolean;
				};
				releaseMentionSearch();
				mentionCandidateRows = seed.candidates;
				if (seed.holdRemote) heldMentionSearch = Promise.withResolvers<void>();
				if (seed.holdExact) heldMentionExact = Promise.withResolvers<void>();
				return Response.json({ ok: true });
			}
			if (path.endsWith("/communication/candidates")) {
				const q = url.searchParams.get("q") ?? "";
				const targetId = url.searchParams.get("targetId");
				const rows = mentionCandidateRows;
				await (targetId ? heldMentionExact : heldMentionSearch)?.promise;
				if (targetId && rows.some((row) => row.id === targetId && row.verificationFails))
					return Response.json({ error: "Temporarily unavailable" }, { status: 503 });
				const items = rows
					.filter(
						(row) =>
							!row.readOnly &&
							(targetId
								? row.id === targetId
								: !row.outsideSearchPage &&
									foldHandle(`${row.handle ?? ""} ${row.title ?? ""} ${row.id}`).includes(q)),
					)
					.map((row) => ({
						id: row.id,
						handle: row.handle,
						title: row.title ?? null,
						status: "idle",
						isRecent: row.isRecent !== false,
						lastActivityAt: null,
						canConnect: true,
					}));
				return Response.json({
					items,
					hasMore: !targetId && rows.some((row) => row.outsideSearchPage),
				} satisfies CommunicationCandidates);
			}
			const user = request.headers.get("authorization")?.replace(/^Bearer fixture-auth:/, "");
			if (path === "/api/auth/me" && user) return Response.json({ id: user });
			if (path === "/api/chat/rooms/fixture-room/attachments" && request.method === "POST")
				return Response.json({ id: "uploaded-image" });
			if (path === "/api/chat/rooms/fixture-room/messages" && request.method === "POST")
				return Response.json({
					id: "posted",
					seq: 1,
					roomId: "fixture-room",
					...(await request.json()),
				});
			if (path === "/api/narrators/persist-a/messages" && request.method === "POST") {
				if (request.headers.get("content-type")?.includes("application/json"))
					return Response.json(await request.json());
				const form = await request.formData();
				return Response.json({
					message: form.get("message"),
					images: await Promise.all(
						form
							.getAll("images")
							.map(async (file) =>
								file instanceof File ? Array.from(new Uint8Array(await file.arrayBuffer())) : null,
							),
					),
				});
			}
			const persistent = path.match(/^\/api\/narrators\/(persist-[^/]+)\/(draft|panel-state)$/);
			if (persistent) {
				const key = `${user ?? "fixture-user"}:${persistent[1]}`;
				const row = persistentDrafts.get(key) ?? emptyDraft;
				if (persistent[2] === "panel-state")
					return Response.json({
						permissions: [],
						buffer: [],
						draft: { hasDraft: row.hasDraft, revision: row.revision, updatedAt: row.updatedAt },
						hasMore: { permissions: false, buffer: false },
					});
				if (request.method === "PUT") {
					const body = await request.json();
					const next = {
						...emptyDraft,
						...body,
						ok: true,
						traits: [],
						revision: row.revision + 1,
						hasDraft:
							!!body.text ||
							!!body.fileReferences?.length ||
							!!body.composerDocument?.assets.length,
					};
					persistentDrafts.set(key, next);
					return Response.json(next);
				}
				return Response.json(row);
			}
			if (path === "/api/narrators/fixture-narrator/panel-state")
				return Response.json({
					permissions: [],
					buffer: [],
					draft: { hasDraft: false, revision: 1, updatedAt: null },
					hasMore: { permissions: false, buffer: false },
				});
			if (path === "/api/narrators/fixture-narrator/draft") {
				if (request.method === "PUT") {
					const body = await request.json();
					return Response.json({
						...emptyDraft,
						...body,
						ok: true,
						traits: [],
						revision: emptyDraft.revision + 1,
						hasDraft:
							!!body.text ||
							!!body.fileReferences?.length ||
							!!body.composerDocument?.assets.length,
					});
				}
				return Response.json(emptyDraft);
			}
			if (path.endsWith("/file-references/search"))
				return Response.json({
					entries: [
						{
							deviceId: "local",
							path: "/work/foo.ts",
							name: "foo.ts",
							relativePath: "foo.ts",
							isDirectory: false,
						},
						{
							deviceId: "local",
							path: "/work/food.ts",
							name: "food.ts",
							relativePath: "food.ts",
							isDirectory: false,
						},
					],
					truncated: false,
				});
			if (path === "/api/settings/runtime")
				return Response.json({
					revision: 1,
					agent: { defaultModel: "", summaryModel: "" },
					outline: { enabled: false },
					requestEvidence: { autoPin: "off" },
					summaryModelAvailable: false,
				});
			if (path.startsWith("/api/")) return Response.json([]);
			if (path === "/")
				return new Response(
					`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">${styles.map((style) => `<link rel="stylesheet" href="${style}">`).join("")}<style>html,body{height:100%;margin:0}</style></head><body><div id="root"></div><script type="module">window.fixture=await import(${JSON.stringify(scriptPath)});</script></body></html>`,
					{ headers: { "content-type": "text/html" } },
				);
			const asset = assets.get(path);
			return asset
				? new Response(asset, { headers: { "cache-control": "max-age=3600" } })
				: new Response("Not found", { status: 404 });
		},
	});
	browser = await puppeteer.launch({
		executablePath,
		headless: true,
		args: ["--no-sandbox"],
		timeout: 15_000,
	});
}, 60_000);
afterAll(async () => {
	try {
		await browser?.close();
	} finally {
		releaseMentionSearch();
		server?.stop(true);
	}
});
async function settle(page: Page) {
	await page.evaluate(
		() =>
			new Promise<void>((resolve) =>
				requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
			),
	);
}
async function settledComposerLayout(page: Page) {
	await settle(page);
	// ResizeObserver can schedule another measurement after the first pair of RAFs.
	// Compare caret/shell coordinates only once height and text transforms stop moving.
	await page.evaluate(
		() =>
			new Promise<void>((resolve, reject) => {
				const started = performance.now();
				let previous = "";
				let stableFrames = 0;
				const measure = () => {
					const root = document.querySelector<HTMLElement>("[data-inline-composer]");
					const textbox = root?.querySelector<HTMLElement>('[role="textbox"]');
					if (!root || !textbox) return reject(new Error("Missing composer layout"));
					const box = root.getBoundingClientRect();
					const text = textbox.getBoundingClientRect();
					const signature = JSON.stringify([
						box.top,
						box.height,
						text.top,
						text.height,
						root.style.height,
						root.dataset.layout,
					]);
					// Flex sizing can constrain the rendered box below its inline target height.
					// Wait for actual geometry and animations, not equality with that target.
					const settled = [root, textbox].every((element) =>
						element.getAnimations().every((animation) => animation.playState !== "running"),
					);
					stableFrames = settled && signature === previous ? stableFrames + 1 : 0;
					previous = signature;
					if (stableFrames >= 2) return resolve();
					if (performance.now() - started > 5000)
						return reject(new Error(`Composer layout did not settle: ${signature}`));
					requestAnimationFrame(measure);
				};
				requestAnimationFrame(measure);
			}),
	);
}
async function focusedComposer(page: Page) {
	await page.waitForFunction(
		() =>
			document.hasFocus() && document.activeElement === document.querySelector('[role="textbox"]'),
	);
}
async function waitForCaretMove(page: Page, previousHead: number) {
	// Rendering two frames does not guarantee that the browser's selectionchange
	// has reached the editor state. Wait for the observable keyboard result instead.
	await page.waitForFunction(
		(head) => (window as unknown as FixtureWindow).fixture.caretProbe().head !== head,
		{},
		previousHead,
	);
	await settle(page);
}
async function open(viewport?: { width: number; height: number }) {
	if (!browser || !server) throw new Error("Fixture unavailable");
	releaseMentionSearch();
	mentionCandidateRows = [];
	const page = await browser.newPage();
	page.setDefaultTimeout(5000);
	await page.setViewport(viewport ?? { width: 1000, height: 700 });
	const captured: string[] = [];
	errors.set(page, captured);
	page.on("pageerror", (error) => captured.push(String(error)));
	trackNarratorReads(page);
	const metadata = page.waitForResponse(
		(response) =>
			response.url().endsWith("/fixture-narrator/panel-state") &&
			response.request().method() === "GET" &&
			response.ok(),
	);
	await page.goto(server.url.origin);
	await page.bringToFront();
	await page.waitForFunction(() => document.hasFocus());
	await metadata;
	await waitEditableComposer(page);
	await settle(page);
	// Empty metadata is authoritative: no body or independent permission read.
	expect(narratorReads.get(page)).toEqual(["/api/narrators/fixture-narrator/panel-state"]);
	return page;
}
async function waitEditableComposer(page: Page) {
	await page.waitForFunction(() => {
		const textbox = document.querySelector<HTMLElement>('[role="textbox"]');
		return (
			(window as unknown as FixtureWindow).fixture?.ready() &&
			textbox?.isContentEditable &&
			textbox.getAttribute("aria-disabled") !== "true"
		);
	});
}
async function close(page: Page) {
	await page.close();
	expect(errors.get(page)).toEqual([]);
}
async function snapshot(page: Page) {
	return page.evaluate(() => (window as unknown as FixtureWindow).fixture.snapshot());
}
async function geometry(page: Page) {
	return page.evaluate(() => {
		const row = document.getElementById("row")?.getBoundingClientRect();
		const messages = document.getElementById("messages");
		const viewport = messages?.getBoundingClientRect();
		return {
			rowTop: row?.top ?? 0,
			rowHeight: row?.height ?? 0,
			messagesHeight: viewport?.height ?? 0,
			scrollTop: messages?.scrollTop ?? 0,
			selection: window.getSelection()?.toString() ?? "",
		};
	});
}

test("production Row footer stays inside the editor and typing does not rerender its parent boundary", async () => {
	const page = await open();
	try {
		expect(
			await page.evaluate(() => {
				const shell = document.querySelector("[data-inline-composer]");
				const attach = document.querySelector('button[aria-label="Attach file"]');
				const send = [...document.querySelectorAll("button")].find(
					(button) => button.textContent?.trim() === "Send",
				);
				return !!shell && !!attach && !!send && shell.contains(attach) && shell.contains(send);
			}),
		).toBe(true);
		await page.click('[role="textbox"]');
		await page.keyboard.type("hello");
		await settle(page);
		const before = await snapshot(page);
		await page.keyboard.type(" world repeated typing");
		await settle(page);
		const after = await snapshot(page);
		expect(after.text).toBe("hello world repeated typing");
		expect(after.parentRenders).toBe(before.parentRenders);
		expect(after.sends).toBe(0);
	} finally {
		await close(page);
	}
}, 15_000);

test("20 real message selections keep main composer geometry, message scroll and source selection unchanged", async () => {
	const page = await open();
	try {
		await page.evaluate(() => {
			const messages = document.getElementById("messages");
			if (messages) messages.scrollTop = 12;
		});
		const initial = await geometry(page);
		expect(initial.scrollTop).toBeGreaterThan(0);
		for (let i = 0; i < 20; i++) {
			await page.evaluate(() => (window as unknown as FixtureWindow).fixture.selectSource());
			await page.waitForSelector("[data-quote-candidate]", { visible: true });
			const selected = await geometry(page);
			// Floating outside the composer, beside (never over) the selected text.
			const button = await page.$eval("[data-quote-candidate]", (node) => {
				const rect = node.getBoundingClientRect();
				const source = window.getSelection()?.getRangeAt(0).getBoundingClientRect();
				const composer = document.querySelector("[data-inline-composer]")?.getBoundingClientRect();
				return {
					inComposer: !!node.closest("[data-inline-composer]"),
					position: getComputedStyle(node).position,
					overlapsSelection: !!source && rect.bottom > source.top && rect.top < source.bottom,
					aboveComposer: !!composer && rect.bottom <= composer.top,
				};
			});
			expect(button).toEqual({
				inComposer: false,
				position: "fixed",
				overlapsSelection: false,
				aboveComposer: true,
			});
			expect((await snapshot(page)).document).toBeUndefined();
			expect(Math.abs(selected.rowTop - initial.rowTop)).toBeLessThanOrEqual(1);
			expect(Math.abs(selected.rowHeight - initial.rowHeight)).toBeLessThanOrEqual(1);
			expect(Math.abs(selected.messagesHeight - initial.messagesHeight)).toBeLessThanOrEqual(1);
			expect(selected.scrollTop).toBe(initial.scrollTop);
			expect(selected.selection).toContain("Select this source text");
			await page.evaluate(() => (window as unknown as FixtureWindow).fixture.clearSelection());
			await page.waitForSelector("[data-quote-candidate]", { hidden: true });
		}
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.selectSource());
		await page.waitForSelector("[data-quote-candidate]", { visible: true });
		await page.click("[data-quote-candidate] button");
		await settle(page);
		expect(
			(await snapshot(page)).document?.paragraphs[0].children.some((node) => node.type === "quote"),
		).toBe(true);
	} finally {
		await close(page);
	}
}, 20_000);

test("real File previews survive failed sends, then successful commit releases their resource bindings", async () => {
	const page = await open();
	try {
		const doc = await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.stageMixed(),
		);
		await settle(page);
		expect((await snapshot(page)).missing).toBe(false);
		await page.waitForSelector("[data-inline-composer] img");
		await page.waitForFunction(() =>
			[...document.querySelectorAll<HTMLImageElement>("[data-inline-composer] img")].every(
				(image) => image.complete && image.naturalWidth > 0,
			),
		);
		if (process.env.NF_RICH_COMPOSER_CAPTURE === "1")
			await page.screenshot({ path: ".narrafork/rich-composer-preview.png", fullPage: true });
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.hide());
		await settle(page);
		await page.evaluate(
			(value) => (window as unknown as FixtureWindow).fixture.restore(value),
			doc,
		);
		await settle(page);
		expect((await snapshot(page)).missing).toBe(false);
		await page.evaluate(() => {
			const fixture = (window as unknown as FixtureWindow).fixture;
			fixture.hide();
			fixture.commit();
		});
		await settle(page);
		await page.evaluate(
			(value) => (window as unknown as FixtureWindow).fixture.restore(value),
			doc,
		);
		await settle(page);
		expect((await snapshot(page)).missing).toBe(true);
	} finally {
		await close(page);
	}
}, 20_000);

test("a long plain-text paste becomes a text attachment chip instead of body text", async () => {
	const page = await open();
	try {
		await page.click('[role="textbox"]');
		await page.evaluate(
			(value) => (window as unknown as FixtureWindow).fixture.pasteText(value),
			"x".repeat(5_001),
		);
		// The attachment arrives through the real ingest queue, then the caret bookmark.
		await page.waitForSelector("[data-inline-composer] [data-composer-asset-id]");
		await settle(page);
		const long = await snapshot(page);
		expect(long.text).toBe("");
		expect(long.files).toHaveLength(1);
		expect(long.files[0]).toMatch(/^pasted-text-\d{8}-\d{6}-\d{3}\.txt$/);
		expect(long.missing).toBe(false);
		// One attachment atom and no text node: the paste never entered the document.
		expect(
			long.document?.paragraphs.flatMap((paragraph) => paragraph.children.map((node) => node.type)),
		).toEqual(["attachment"]);

		// A short paste still lands in the document, without another attachment.
		await page.click('[role="textbox"]');
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.pasteText("short"));
		await settle(page);
		const short = await snapshot(page);
		expect(short.text).toBe("short");
		expect(short.files).toHaveLength(1);
	} finally {
		await close(page);
	}
}, 20_000);

function textDocument(text: string): ComposerDocument {
	return { version: 1, paragraphs: [{ children: [{ type: "text", text }] }], assets: [] };
}
async function loadDocument(page: Page, document: ComposerDocument) {
	await page.evaluate((doc) => (window as unknown as FixtureWindow).fixture.load(doc), document);
	await settle(page);
}
function waitForExactMention(page: Page, targetId: string) {
	return page.waitForRequest((request) => {
		const url = new URL(request.url());
		return (
			url.pathname.endsWith("/communication/candidates") &&
			url.searchParams.get("targetId") === targetId
		);
	});
}
for (const key of ["Tab", "Enter"] as const) {
	test(`file completion ${key} is handled before the composer send shortcut`, async () => {
		const page = await open();
		try {
			await loadDocument(page, textDocument("#fo"));
			await page.evaluate(() => (window as unknown as FixtureWindow).fixture.nativeSelection(4));
			await page.waitForSelector("[data-file-reference-item]");
			await page.keyboard.press(key === "Tab" ? "ArrowDown" : "ArrowUp");
			await settle(page);
			await page.keyboard.press(key);
			await settle(page);
			const state = await snapshot(page);
			expect(
				state.document?.paragraphs[0].children.find((node) => node.type === "fileReference"),
			).toMatchObject({ reference: { label: "food.ts" } });
			expect(state.sends).toBe(0);
			expect(await page.$("[data-file-reference-item]")).toBeNull();
		} finally {
			await close(page);
		}
	});
}
test("file completion Escape closes the menu without clearing the draft", async () => {
	const page = await open();
	try {
		await loadDocument(page, textDocument("#fo"));
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.nativeSelection(4));
		await page.waitForSelector("[data-file-reference-item]");
		await page.keyboard.press("Escape");
		await settle(page);
		expect(await page.$("[data-file-reference-item]")).toBeNull();
		expect((await snapshot(page)).text).toBe("#fo");
	} finally {
		await close(page);
	}
});
test("typed completion creates one stable narrator atom; IME and empty list never leak Enter into send", async () => {
	const page = await open();
	try {
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.mentionCandidates(
				[{ id: "stable-no-handle", title: "Target session" }],
				true,
			),
		);
		const requested = page.waitForRequest((request) => {
			const url = new URL(request.url());
			return (
				url.pathname === "/api/narrators/fixture-narrator/communication/candidates" &&
				url.searchParams.get("q") === "tar"
			);
		});
		await loadDocument(page, textDocument("@Tar"));
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.nativeSelection(5));
		await requested;
		// The option must come from loaded recents: HTTP is deliberately still pending.
		await page.waitForSelector('[role="listbox"][aria-busy="true"] [role="option"]');
		expect(narratorReads.get(page)).toEqual([
			"/api/narrators/fixture-narrator/panel-state",
			"/api/narrators/fixture-narrator/communication/candidates",
		]);
		await page.$eval('[role="textbox"]', (element) => {
			element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
			element.dispatchEvent(
				new KeyboardEvent("keydown", {
					key: "Enter",
					bubbles: true,
					isComposing: true,
					keyCode: 229,
				}),
			);
			element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
		});
		await settle(page);
		expect((await snapshot(page)).document?.paragraphs[0].children).toEqual([
			{ type: "text", text: "@Tar" },
		]);
		expect((await snapshot(page)).sends).toBe(0);
		await focusedComposer(page);
		await page.waitForSelector('[role="option"]');
		await settle(page);
		const exact = waitForExactMention(page, "stable-no-handle");
		await page.keyboard.press("Enter");
		await exact;
		await page.waitForFunction(() =>
			(window as unknown as FixtureWindow).fixture
				.snapshot()
				.document?.paragraphs[0].children.some((node) => node.type === "narratorReference"),
		);
		const state = await snapshot(page);
		expect(state.sends).toBe(0);
		expect(state.document?.paragraphs[0].children).toContainEqual(
			expect.objectContaining({
				type: "narratorReference",
				narratorId: "stable-no-handle",
				label: "Target session",
			}),
		);
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.mentionCandidates([]));
		await loadDocument(page, textDocument("@zzzz-no-match"));
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.nativeSelection(15));
		await page.waitForSelector('[role="listbox"][aria-busy="false"]');
		await page.keyboard.press("Enter");
		await settle(page);
		expect((await snapshot(page)).sends).toBe(0);
		expect((await snapshot(page)).text).toBe("@zzzz-no-match");
	} finally {
		await close(page);
	}
}, 15_000);

test.each([
	["readOnly", "This session cannot be connected"],
	["verificationFails", "Could not check connection permissions"],
] as const)(
	"a loaded %s candidate never turns the draft into a typed reference",
	async (condition, error) => {
		const page = await open();
		try {
			await page.evaluate(
				(flag) =>
					(window as unknown as FixtureWindow).fixture.mentionCandidates([
						{ id: "target", title: "Target session", outsideSearchPage: true, [flag]: true },
					]),
				condition,
			);
			await loadDocument(page, textDocument("@Tar"));
			await page.evaluate(() => (window as unknown as FixtureWindow).fixture.nativeSelection(5));
			await page.waitForSelector('[role="listbox"][aria-busy="false"] [data-mention-item]');
			expect(await page.$eval("[data-mention-item]", (node) => node.textContent)).toContain(
				"Not yet verified",
			);
			const exact = waitForExactMention(page, "target");
			await page.keyboard.press("Enter");
			await exact;
			await page.waitForFunction(
				(message) => document.querySelector('[role="alert"]')?.textContent?.includes(message),
				{},
				error,
			);
			expect((await snapshot(page)).document?.paragraphs[0].children).toEqual([
				{ type: "text", text: "@Tar" },
			]);
			expect(await page.evaluate(() => window.getSelection()?.anchorOffset)).toBe(4);
			await page.keyboard.press("Escape");
			await page.waitForSelector('[role="listbox"]', { hidden: true });
			await page.keyboard.press("Enter");
			expect((await snapshot(page)).sends).toBe(1);
		} finally {
			await close(page);
		}
	},
	15_000,
);

test("an eligible loaded recent omitted from ranked search is still selectable", async () => {
	const page = await open();
	try {
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.mentionCandidates([
				{ id: "below-top-fifty", title: "Target after the cutoff", outsideSearchPage: true },
			]),
		);
		await loadDocument(page, textDocument("@Tar"));
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.nativeSelection(5));
		await page.waitForSelector('[role="listbox"][aria-busy="false"] [data-mention-item]');
		const exact = waitForExactMention(page, "below-top-fifty");
		await page.click("[data-mention-item]");
		await exact;
		await page.waitForSelector('[role="listbox"]', { hidden: true });
		expect((await snapshot(page)).document?.paragraphs[0].children).toContainEqual(
			expect.objectContaining({ type: "narratorReference", narratorId: "below-top-fifty" }),
		);
		expect((await snapshot(page)).sends).toBe(0);
	} finally {
		await close(page);
	}
}, 15_000);

test.each(["blur", "edit", "caret", "Escape"] as const)(
	"pending exact mention verification cannot insert after %s",
	async (cancelBy) => {
		const page = await open();
		try {
			const candidate = { id: "slow", title: "Target session", outsideSearchPage: true };
			await page.evaluate(
				(row) => (window as unknown as FixtureWindow).fixture.mentionCandidates([row], false, true),
				candidate,
			);
			await loadDocument(page, textDocument("@Tar suffix"));
			await page.evaluate(() => (window as unknown as FixtureWindow).fixture.nativeSelection(5));
			await page.waitForSelector('[role="listbox"][aria-busy="false"] [data-mention-item]');
			const exact = waitForExactMention(page, "slow");
			let exactCalls = 0;
			page.on("request", (request) => {
				if (new URL(request.url()).searchParams.get("targetId") === "slow") exactCalls++;
			});
			await page.keyboard.press("Enter");
			await exact;
			await page.waitForSelector('[role="listbox"][aria-busy="true"]');
			await page.keyboard.press("Enter");
			expect((await snapshot(page)).sends).toBe(0);
			expect(exactCalls).toBe(1);
			if (cancelBy === "blur") await page.click("#quote-source");
			else if (cancelBy === "edit") await page.keyboard.type("x");
			else await page.keyboard.press(cancelBy === "caret" ? "End" : "Escape");
			if (cancelBy === "edit") {
				await page.waitForFunction(() =>
					(window as unknown as FixtureWindow).fixture.snapshot().text?.includes("@Tarx"),
				);
			} else await page.waitForSelector('[role="listbox"]', { hidden: true });
			await page.evaluate(
				(row) => (window as unknown as FixtureWindow).fixture.mentionCandidates([row]),
				candidate,
			);
			await settle(page);
			const result = await snapshot(page);
			expect(result.document?.paragraphs[0].children).toEqual([
				{ type: "text", text: cancelBy === "edit" ? "@Tarx suffix" : "@Tar suffix" },
			]);
			expect(result.sends).toBe(0);
		} finally {
			await close(page);
		}
	},
	15_000,
);

test("loading Enter is owned and candidate enrichment preserves the keyboard-selected narrator ID", async () => {
	const page = await open();
	try {
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.mentionCandidates([], true),
		);
		await loadDocument(page, textDocument("@pending"));
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.nativeSelection(9));
		await page.waitForSelector('[role="listbox"][aria-busy="true"]').catch(async (error) => {
			throw new Error(
				JSON.stringify(
					await page.evaluate(() => ({
						list: document.querySelector('[role="listbox"]')?.outerHTML,
						input: document.querySelector('[role="textbox"]')?.outerHTML,
						focus: document.activeElement?.getAttribute("role"),
					})),
				),
				{ cause: error },
			);
		});
		await focusedComposer(page);
		await page.keyboard.press("Enter");
		await settle(page);
		expect((await snapshot(page)).sends).toBe(0);
		expect((await snapshot(page)).text).toBe("@pending");
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.mentionCandidates([
				{ id: "a", title: "Alpha" },
				{ id: "b", title: "Beta" },
			]),
		);
		await loadDocument(page, textDocument("@"));
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.nativeSelection(2));
		await page.waitForSelector('[role="option"]');
		await focusedComposer(page);
		await page.keyboard.press("ArrowDown");
		await settle(page);
		expect(
			await page.$eval('[role="option"][aria-selected="true"]', (element) => element.textContent),
		).toContain("Beta");
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.mentionCandidates([
				{ id: "new", title: "Newest" },
				{ id: "a", title: "Alpha" },
				{ id: "b", title: "Beta" },
			]),
		);
		await settle(page);
		expect(
			await page.$eval('[role="option"][aria-selected="true"]', (element) => element.textContent),
		).toContain("Beta");
		await page.keyboard.press("Enter");
		await settle(page);
		expect((await snapshot(page)).document?.paragraphs[0].children).toContainEqual(
			expect.objectContaining({ type: "narratorReference", narratorId: "b" }),
		);
	} finally {
		await close(page);
	}
}, 15_000);

test("RecentTabs-style pointer release is consumed by composer once, tool/self cannot turn into references", async () => {
	const page = await open();
	try {
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.mentionCandidates([
				{ id: "target-stable", title: "Server label", isRecent: false },
			]),
		);
		await loadDocument(page, textDocument("before after"));
		const exact = waitForExactMention(page, "target-stable");
		const fallback = await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.panelReferenceDrop(
				"target-stable",
				"Unchanged label",
			),
		);
		await exact;
		await page.waitForFunction(() =>
			(window as unknown as FixtureWindow).fixture
				.snapshot()
				.document?.paragraphs[0].children.some((node) => node.type === "narratorReference"),
		);
		expect(fallback).toBe(0);
		let refs = (await snapshot(page)).document?.paragraphs.flatMap((paragraph) =>
			paragraph.children.filter((node) => node.type === "narratorReference"),
		);
		expect(refs).toHaveLength(1);
		expect(refs?.[0]).toMatchObject({ narratorId: "target-stable", label: "Unchanged label" });
		expect(
			await page.evaluate(() =>
				(window as unknown as FixtureWindow).fixture.panelReferenceDrop("fixture-narrator", "Self"),
			),
		).toBe(0);
		expect(
			await page.evaluate(() =>
				(window as unknown as FixtureWindow).fixture.panelReferenceDrop(
					"tool-resource",
					"Tool",
					"tool",
				),
			),
		).toBe(1);
		refs = (await snapshot(page)).document?.paragraphs.flatMap((paragraph) =>
			paragraph.children.filter((node) => node.type === "narratorReference"),
		);
		expect(refs).toHaveLength(1);
	} finally {
		await close(page);
	}
});

test("file and mention queries stop at inline atoms instead of deleting them", async () => {
	const page = await open();
	const quote = {
		type: "quote",
		id: "q-boundary",
		label: "source",
		text: "keep this quote",
	} as const;
	try {
		await loadDocument(page, {
			version: 1,
			assets: [],
			paragraphs: [
				{ children: [{ type: "text", text: "#fo" }, quote, { type: "text", text: "o" }] },
			],
		});
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.nativeSelection(6));
		await settle(page);
		expect(await page.$("[data-file-reference-item]")).toBeNull();
		expect((await snapshot(page)).document?.paragraphs[0].children).toContainEqual(quote);
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.mentionCandidates([
				{ id: "named", handle: "foo", title: "Foo", isRecent: false },
			]),
		);
		await loadDocument(page, {
			version: 1,
			assets: [],
			paragraphs: [
				{ children: [{ type: "text", text: "@fo" }, quote, { type: "text", text: "o" }] },
			],
		});
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.nativeSelection(6));
		await settle(page);
		expect(await page.$("[data-mention-item]")).toBeNull();
		await loadDocument(page, {
			version: 1,
			assets: [],
			paragraphs: [
				{ children: [{ type: "text", text: "before" }, quote, { type: "text", text: "#fo" }] },
			],
		});
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.nativeSelection(11));
		await page.waitForSelector("[data-file-reference-item]");
		await page.click("[data-file-reference-item]");
		await settle(page);
		expect((await snapshot(page)).document?.paragraphs[0].children).toContainEqual(quote);
		await loadDocument(page, {
			version: 1,
			assets: [],
			paragraphs: [
				{ children: [{ type: "text", text: "before" }, quote, { type: "text", text: "@fo" }] },
			],
		});
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.nativeSelection(11));
		await page.waitForSelector("[data-mention-item]");
		await page.click("[data-mention-item]");
		await settle(page);
		const state = await snapshot(page);
		expect(state.document?.paragraphs[0].children).toContainEqual(quote);
		expect(state.text).toContain("[@Foo](nf-agent://open?id=named) ");
	} finally {
		await close(page);
	}
});
for (const [destination, png] of [
	["persist-b", true],
	["persist-b", false],
	["history-edit", false],
] as const) {
	test(`real cut into ${destination} preserves ordered text and both images in one undo (standalone PNG: ${png})`, async () => {
		const page = await open();
		const context = page.browserContext();
		const chord = async (key: "a" | "x" | "v" | "z") => {
			await page.keyboard.down("Control");
			await page.keyboard.press(key);
			await page.keyboard.up("Control");
		};
		try {
			await context.overridePermissions(new URL(page.url()).origin, [
				"clipboard-read",
				"clipboard-write",
				"clipboard-sanitized-write",
			]);
			await page.evaluate(async (png) => {
				await navigator.clipboard.writeText("clear previous image");
				if (!png)
					Object.defineProperty(navigator.clipboard, "write", {
						value: async () => {
							throw new DOMException("Denied", "NotAllowedError");
						},
					});
				const fixture = (window as unknown as FixtureWindow).fixture;
				fixture.ingestImage();
				await fixture.awaitFiles();
				fixture.ingestDifferentImage();
				await fixture.awaitFiles();
			}, png);
			await waitImageCount(page, 2);
			const pixels = () =>
				page.evaluate(() =>
					[
						...document.querySelectorAll<HTMLImageElement>('[data-composer-atom="attachment"] img'),
					].map((image) => {
						const context = document.createElement("canvas").getContext("2d");
						if (!context) throw new Error("Canvas unavailable");
						context.drawImage(image, 0, 0);
						return [...context.getImageData(0, 0, 1, 1).data];
					}),
				);
			const assets = (await snapshot(page)).document?.assets;
			if (!assets || assets.length !== 2) throw new Error("Missing source images");
			await loadDocument(page, {
				version: 1,
				assets,
				paragraphs: [
					{
						children: [
							{ type: "text", text: "Before <&> " },
							{ type: "attachment", id: "first", assetId: assets[0].id },
							{ type: "break" },
							{ type: "text", text: "middle" },
							{ type: "attachment", id: "second", assetId: assets[1].id },
							{ type: "text", text: " after" },
						],
					},
				],
			});
			await waitImageCount(page, 2);
			const originalPixels = await pixels();
			expect(originalPixels[0]).not.toEqual(originalPixels[1]);
			await page.focus('[role="textbox"]');
			await chord("a");
			await chord("x");
			await page.waitForFunction(
				async (png) => {
					const [item] = await navigator.clipboard.read();
					return item?.types.includes("text/html") && item.types.includes("image/png") === png;
				},
				{},
				png,
			);
			expect((await snapshot(page)).files).toEqual([]);
			await page.evaluate(
				(owner) => (window as unknown as FixtureWindow).fixture.switchToNarrator(owner),
				destination,
			);
			if (destination === "history-edit")
				await page.waitForFunction(
					() => !!(window as unknown as FixtureWindow).fixture.editedMessage().document,
				);
			else await waitAttachmentOwner(page, destination);
			await page.focus('[role="textbox"]');
			await chord("v");
			await waitImageCount(page, 2);
			expect(await pixels()).toEqual(originalPixels);
			const read = () =>
				page.evaluate((owner) => {
					const fixture = (window as unknown as FixtureWindow).fixture;
					return owner === "history-edit" ? fixture.editedMessage() : fixture.snapshot();
				}, destination);
			const result = await read();
			expect(result.files).toEqual(["image.png", "image.png"]);
			const imported = result.document?.assets;
			if (!imported || imported.length !== 2) throw new Error("Missing imported images");
			expect(imported.some((asset) => assets.some((source) => source.id === asset.id))).toBe(false);
			expect(result.document?.paragraphs[0].children).toMatchObject([
				{ type: "text", text: "Before <&> " },
				{ type: "attachment", assetId: imported[0].id },
				{ type: "break" },
				{ type: "text", text: "middle" },
				{ type: "attachment", assetId: imported[1].id },
				{ type: "text", text: " after" },
			]);
			await chord("z");
			await settle(page);
			expect((await read()).files).toEqual([]);
			expect((await read()).document?.paragraphs[0].children ?? []).toEqual([]);
		} finally {
			await context.clearPermissionOverrides();
			await close(page);
		}
	}, 20_000);
}

test("asynchronous real image ingestion restores its mapped insertion bookmark, not a later selection", async () => {
	const page = await open();
	try {
		await loadDocument(page, textDocument("alpha beta gamma"));
		await page.evaluate(() => {
			const fixture = (window as unknown as FixtureWindow).fixture;
			fixture.nativeSelection(7);
			fixture.ingestImage();
			fixture.nativeSelection(12, 17);
		});
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.awaitFiles());
		await settle(page);
		const state = await snapshot(page);
		expect(state.document?.paragraphs[0].children.map((node) => node.type)).toEqual([
			"text",
			"attachment",
			"text",
		]);
		expect(state.document?.paragraphs[0].children[0]).toEqual({ type: "text", text: "alpha " });
		expect(state.document?.paragraphs[0].children[2]).toEqual({ type: "text", text: "beta gamma" });
		expect(state.files).toEqual(["async.png"]);
	} finally {
		await close(page);
	}
});
test("switching the draft while a real image is prepared cancels insertion atomically", async () => {
	const page = await open();
	try {
		await loadDocument(page, textDocument("old draft"));
		await page.evaluate(() => {
			const fixture = (window as unknown as FixtureWindow).fixture;
			fixture.nativeSelection(4);
			fixture.ingestImage();
			fixture.load({
				version: 1,
				paragraphs: [{ children: [{ type: "text", text: "replacement" }] }],
				assets: [],
			});
		});
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.awaitFiles());
		await settle(page);
		const state = await snapshot(page);
		expect(state.text).toBe("replacement");
		expect(state.document?.assets).toHaveLength(0);
		expect(state.files).toEqual([]);
	} finally {
		await close(page);
	}
});
test("adopting a remote deletion cannot resurrect the old attachments on the next upload", async () => {
	const page = await open();
	try {
		const synced = page.waitForResponse(
			(response) =>
				response.url().endsWith("/draft") && response.request().method() === "PUT" && response.ok(),
		);
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.stageMixed());
		await synced;
		await settle(page);
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.remote({
				version: 1,
				paragraphs: [{ children: [{ type: "text", text: "remote draft" }] }],
				assets: [],
			}),
		);
		await page.waitForFunction(() => {
			const state = (window as unknown as FixtureWindow).fixture.snapshot();
			return state.text === "remote draft" && state.files.length === 0;
		});
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.ingestText("G.txt"));
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.awaitFiles());
		await settle(page);
		const state = await snapshot(page);
		expect(state.document?.assets.map((asset) => asset.name)).toEqual(["G.txt"]);
		expect(state.files).toEqual(["G.txt"]);
	} finally {
		await close(page);
	}
}, 15000);
function linesDocument(lines: string[]): ComposerDocument {
	return {
		version: 1,
		assets: [],
		paragraphs: [
			{
				children: lines.flatMap((line, index) => [
					...(index ? [{ type: "break" as const }] : []),
					{ type: "text" as const, text: line },
				]),
			},
		],
	};
}
function paragraphsDocument(lines: string[]): ComposerDocument {
	return {
		version: 1,
		assets: [],
		paragraphs: lines.map((line) => ({ children: [{ type: "text" as const, text: line }] })),
	};
}
test("arrow keys change visual lines before recalling input history", async () => {
	const page = await open();
	try {
		const draft = "line1\nline2\nline3";
		await page.evaluate(
			(history) => (window as unknown as FixtureWindow).fixture.remember(history),
			linesDocument(["older history"]),
		);
		await loadDocument(page, linesDocument(["line1", "line2", "line3"]));
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.placeCaretAt("line2", 2),
		);
		await focusedComposer(page);
		await settledComposerLayout(page);
		const middle = await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.caretProbe(),
		);
		await page.keyboard.press("ArrowUp");
		await waitForCaretMove(page, middle.head);
		await settledComposerLayout(page);
		const moved = await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.caretProbe(),
		);
		expect(moved.text).toBe(draft);
		expect(moved.top).toBeLessThan(middle.top - 4);
		expect(moved.head).not.toBe(middle.head);

		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.placeCaretAt("line1", 3),
		);
		await settle(page);
		await page.keyboard.press("ArrowUp");
		await page.waitForFunction(
			() => (window as unknown as FixtureWindow).fixture.snapshot().text === "older history",
		);

		await page.keyboard.press("ArrowDown");
		await page.waitForFunction(
			() => (window as unknown as FixtureWindow).fixture.snapshot().text === "line1\nline2\nline3",
		);

		await page.evaluate(
			(history) => (window as unknown as FixtureWindow).fixture.remember(history),
			linesDocument(["hist1", "hist2", "hist3"]),
		);
		await loadDocument(page, textDocument("draft"));
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.placeCaretAt("draft", 2),
		);
		await settle(page);
		await page.keyboard.press("ArrowUp");
		await page.waitForFunction(
			() => (window as unknown as FixtureWindow).fixture.snapshot().text === "hist1\nhist2\nhist3",
		);
		await settle(page);
		await focusedComposer(page);
		await settledComposerLayout(page);
		const recalledEnd = await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.caretProbe(),
		);
		await page.keyboard.press("ArrowUp");
		await waitForCaretMove(page, recalledEnd.head);
		const recalledUp = await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.caretProbe(),
		);
		expect(recalledUp.text).toBe("hist1\nhist2\nhist3");
		expect(recalledUp.top).toBeLessThan(recalledEnd.top - 4);
		await page.keyboard.press("ArrowDown");
		await waitForCaretMove(page, recalledUp.head);
		const recalledDown = await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.caretProbe(),
		);
		expect(recalledDown.text).toBe("hist1\nhist2\nhist3");
		expect(recalledDown.top).toBeGreaterThan(recalledUp.top + 4);
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.placeCaretAt("hist3", 2),
		);
		await settle(page);
		await page.keyboard.press("ArrowDown");
		await page.waitForFunction(
			() => (window as unknown as FixtureWindow).fixture.snapshot().text === "draft",
		);

		await loadDocument(page, paragraphsDocument(["para1", "para2"]));
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.placeCaretAt("para2", 0),
		);
		await focusedComposer(page);
		await settledComposerLayout(page);
		const second = await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.caretProbe(),
		);
		await page.keyboard.press("ArrowUp");
		await waitForCaretMove(page, second.head);
		await settledComposerLayout(page);
		const previousParagraph = await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.caretProbe(),
		);
		expect(previousParagraph.text).toBe("para1\npara2");
		expect(previousParagraph.top).toBeLessThan(second.top - 4);
	} finally {
		await close(page);
	}
}, 15000);
test("arrow keys recall history from the first or last wrapped line, not from the line below", async () => {
	const page = await open();
	try {
		const wrapped = `${"alpha beta gamma delta ".repeat(12).trim()} tail`;
		await page.evaluate(
			(history) => (window as unknown as FixtureWindow).fixture.remember(history),
			textDocument("wrapped history"),
		);
		await loadDocument(page, textDocument(wrapped));
		const secondLine = await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.placeCaretOnVisualLine(1),
		);
		expect(secondLine.lineCount).toBeGreaterThan(1);
		await settle(page);
		await page.keyboard.press("ArrowUp");
		await settle(page);
		const firstLine = await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.caretProbe(),
		);
		expect(firstLine.text).toBe(wrapped);
		expect(firstLine.top).toBeLessThan(secondLine.top - 4);

		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.placeCaretOnVisualLine(0),
		);
		await settle(page);
		await page.keyboard.press("ArrowUp");
		await page.waitForFunction(
			() => (window as unknown as FixtureWindow).fixture.snapshot().text === "wrapped history",
		);
		await page.keyboard.press("ArrowDown");
		await page.waitForFunction(
			(expected) => (window as unknown as FixtureWindow).fixture.snapshot().text === expected,
			{},
			wrapped,
		);
		await settle(page);
		const end = await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.caretProbe(),
		);
		await page.keyboard.press("ArrowUp");
		await settle(page);
		const upFromEnd = await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.caretProbe(),
		);
		expect(upFromEnd.text).toBe(wrapped);
		expect(upFromEnd.top).toBeLessThan(end.top - 4);
	} finally {
		await close(page);
	}
}, 15000);
test("boundary arrows keep the caret when history does not replace the text", async () => {
	const page = await open();
	try {
		await loadDocument(page, textDocument("only one line"));
		const start = await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.placeCaretAt("only one line", 0),
		);
		await settle(page);
		await page.keyboard.press("ArrowDown");
		await settle(page);
		const afterDown = await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.caretProbe(),
		);
		expect(afterDown.text).toBe("only one line");
		expect(afterDown.head).toBe(start.head);

		const middle = await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.placeCaretAt("only one line", 4),
		);
		await settle(page);
		await page.keyboard.press("ArrowUp");
		await settle(page);
		const afterUp = await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.caretProbe(),
		);
		expect(afterUp.text).toBe("only one line");
		expect(afterUp.head).toBe(middle.head);

		await loadDocument(page, linesDocument(["line1", "line2", "line3"]));
		const lastLine = await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.placeCaretAt("line3", 0),
		);
		await settle(page);
		await page.keyboard.press("ArrowDown");
		await settle(page);
		const stayed = await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.caretProbe(),
		);
		expect(stayed.text).toBe("line1\nline2\nline3");
		expect(stayed.head).toBe(lastLine.head);
	} finally {
		await close(page);
	}
}, 15000);
test("recalling a tall history entry scrolls its final caret into view", async () => {
	const page = await open();
	try {
		const history = linesDocument(Array.from({ length: 16 }, (_, index) => `H${index + 1}`));
		const historyText = history.paragraphs[0].children
			.map((node) => (node.type === "text" ? node.text : "\n"))
			.join("");
		await page.evaluate(
			(doc) => (window as unknown as FixtureWindow).fixture.remember(doc),
			history,
		);
		await loadDocument(page, textDocument("draft"));
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.placeCaretAt("draft", 0),
		);
		await settle(page);
		await page.keyboard.press("ArrowUp");
		await page.waitForFunction(
			(expected) => (window as unknown as FixtureWindow).fixture.snapshot().text === expected,
			{},
			historyText,
		);
		await settle(page);
		await settle(page);
		const visible = await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.scrollProbe(),
		);
		expect(visible.text).toBe(historyText);
		expect(visible.scrollHeight).toBeGreaterThan(visible.clientHeight + 8);
		expect(visible.caretBottom).toBeLessThanOrEqual(visible.boxBottom + 2);
		expect(visible.caretTop).toBeGreaterThanOrEqual(visible.boxTop - 2);
		await page.keyboard.press("ArrowDown");
		await page.waitForFunction(
			() => (window as unknown as FixtureWindow).fixture.snapshot().text === "draft",
		);
	} finally {
		await close(page);
	}
}, 15000);
test("Down exits input history even when the recalled message has missing attachments", async () => {
	const page = await open();
	try {
		await page.evaluate(() => {
			const fixture = (window as unknown as FixtureWindow).fixture;
			const doc = fixture.stageMixed();
			fixture.remember(doc);
			fixture.hide();
			fixture.commit();
			fixture.restore({
				version: 1,
				paragraphs: [{ children: [{ type: "text", text: "my unsent draft" }] }],
				assets: [],
			});
		});
		await settle(page);
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.nativeSelection(1));
		await settle(page); // Tiptap applies DOM focus on the next animation frame.
		await page.keyboard.press("ArrowUp");
		await page.waitForFunction(
			() =>
				((window as unknown as FixtureWindow).fixture.snapshot().document?.assets.length ?? 0) > 0,
		);
		expect((await snapshot(page)).missing).toBe(true);
		await page.keyboard.press("ArrowDown");
		await page.waitForFunction(
			() => (window as unknown as FixtureWindow).fixture.snapshot().text === "my unsent draft",
		);
		expect((await snapshot(page)).document?.assets ?? []).toHaveLength(0);
	} finally {
		await close(page);
	}
}, 15000);
test("the production fullscreen scroll layer fills the actual composer dialog", async () => {
	const page = await open();
	try {
		await loadDocument(
			page,
			textDocument(Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n")),
		);
		await page.click("button:has(svg.tabler-icon-arrows-maximize)");
		await settle(page);
		const fullscreen = await page.evaluate(() => {
			const element = document.querySelector<HTMLElement>("[data-composer-scroll]");
			return { height: element?.clientHeight ?? 0, scroll: element?.scrollHeight ?? 0 };
		});
		expect(fullscreen.height).toBeGreaterThan(350);
		expect(fullscreen.scroll).toBeGreaterThan(fullscreen.height);
		await page.keyboard.press("Escape");
		await settle(page);
		expect(
			await page.evaluate(
				() => document.querySelector<HTMLElement>("[data-composer-scroll]")?.clientHeight ?? 0,
			),
		).toBeLessThanOrEqual(200);
	} finally {
		await close(page);
	}
});

test("fullscreen Escape dismisses completion before closing the editor", async () => {
	const page = await open();
	try {
		await loadDocument(page, textDocument("#fo"));
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.nativeSelection(4));
		await page.waitForSelector("[data-file-reference-item]");
		await page.click("button:has(svg.tabler-icon-arrows-maximize)");
		await settle(page);
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.nativeSelection(4));
		await settle(page);
		await page.keyboard.press("Escape");
		await settle(page);
		expect(await page.$("[data-file-reference-item]")).toBeNull();
		expect(await page.$('[role="dialog"]')).not.toBeNull();
		await page.keyboard.press("Escape");
		await settle(page);
		expect(await page.$('[role="dialog"]')).toBeNull();
	} finally {
		await close(page);
	}
});

test("fullscreen Enter only newlines; mod+Enter sends", async () => {
	const page = await open();
	try {
		await loadDocument(page, textDocument("hello"));
		await page.click('[role="textbox"]');
		await page.keyboard.press("Enter");
		await settle(page);
		// 非全屏基线:Enter 发送。
		expect((await snapshot(page)).sends).toBe(1);
		await page.click("button:has(svg.tabler-icon-arrows-maximize)");
		await settle(page);
		await page.click('[role="textbox"]');
		// 全屏:Enter 与 Shift+Enter 都只换行。
		await page.keyboard.press("Enter");
		await settle(page);
		expect((await snapshot(page)).sends).toBe(1);
		expect((await snapshot(page)).text).toContain("\n");
		await page.keyboard.down("Shift");
		await page.keyboard.press("Enter");
		await page.keyboard.up("Shift");
		await settle(page);
		expect((await snapshot(page)).sends).toBe(1);
		// mod+Enter 仍然发送。
		await page.keyboard.down("Control");
		await page.keyboard.press("Enter");
		await page.keyboard.up("Control");
		await settle(page);
		expect((await snapshot(page)).sends).toBe(2);
	} finally {
		await close(page);
	}
}, 15_000);

test("fullscreen escapes an isolate ancestor and paints above app chrome", async () => {
	const page = await open();
	try {
		// 复刻生产结构:面板容器 isolation: isolate(AppShell Main/路由页),加上一条
		// z-index 100 的视口级 chrome(导航栏/顶栏)。困在 isolate 里的浮层 z-index 再高
		// 也画不到 chrome 上面 —— 这正是"全屏被导航挡住"的最小复现。
		await page.evaluate(() => {
			const panel = document.getElementById("panel");
			if (!panel) throw new Error("Missing fixture panel");
			panel.style.isolation = "isolate";
			const chrome = document.createElement("div");
			chrome.id = "fake-chrome";
			Object.assign(chrome.style, {
				position: "fixed",
				inset: "0 0 auto 0",
				height: "120px",
				zIndex: "100",
				background: "red",
			});
			document.body.append(chrome);
		});
		await page.click("button:has(svg.tabler-icon-arrows-maximize)");
		await settle(page);
		const open1 = await page.evaluate(() => {
			const panel = document.getElementById("panel");
			if (!panel) throw new Error("Missing fixture panel");
			const hit = document.elementFromPoint(window.innerWidth / 2, 40);
			return {
				hit: hit?.closest('[role="dialog"]') ? "dialog" : (hit?.id ?? hit?.tagName ?? null),
				isolation: getComputedStyle(panel).isolation,
			};
		});
		expect(open1.hit).toBe("dialog");
		expect(open1.isolation).toBe("auto");
		// 退出全屏后祖先样式恢复。
		await page.keyboard.press("Escape");
		await settle(page);
		expect(
			await page.evaluate(() => {
				const panel = document.getElementById("panel");
				if (!panel) throw new Error("Missing fixture panel");
				return getComputedStyle(panel).isolation;
			}),
		).toBe("isolate");
	} finally {
		await close(page);
	}
}, 15_000);

function nodeCount(doc: ComposerDocument | undefined, type: string) {
	return (
		doc?.paragraphs.flatMap((paragraph) => paragraph.children).filter((node) => node.type === type)
			.length ?? 0
	);
}
/** Where the floating quote toolbar sits, relative to the selection and composer. */
function quoteButtonLayout(page: Page) {
	return page.$eval("[data-quote-candidate]", (node) => {
		const rect = node.getBoundingClientRect();
		const composer = document.querySelector("[data-inline-composer]")?.getBoundingClientRect();
		const selection = window.getSelection()?.getRangeAt(0).getBoundingClientRect();
		if (!composer || !selection) throw new Error("Missing composer or selection");
		return {
			placement: node.getAttribute("data-placement"),
			gapBelowSelection: Math.round(rect.top - selection.bottom),
			aboveComposer: rect.bottom <= composer.top,
			height: rect.height,
		};
	});
}
async function selectQuotableSource(page: Page) {
	await page.evaluate(() => (window as unknown as FixtureWindow).fixture.selectSource());
	await page.waitForSelector("[data-quote-candidate]", { visible: true });
}

test("a live selected message is quoted once with Tab, not Alt+Q or modified Tab", async () => {
	const page = await open();
	try {
		await selectQuotableSource(page);
		expect(await page.$eval("[data-quote-candidate] kbd", (node) => node.textContent)).toBe("Tab");
		const shortcut = await page.$eval("[data-quote-candidate]", (candidate) => {
			const button = candidate.querySelector("button");
			const keycap = button?.querySelector("kbd");
			const action = button?.querySelector("[data-quote-action]");
			if (!button || !keycap || !action) throw new Error("Missing quote shortcut parts");
			const style = getComputedStyle(keycap);
			return {
				first: button.firstElementChild === keycap,
				precedesAction: !!(
					keycap.compareDocumentPosition(action) & Node.DOCUMENT_POSITION_FOLLOWING
				),
				label: keycap.getAttribute("aria-label"),
				shortcut: button.getAttribute("aria-keyshortcuts"),
				icon: !!keycap.querySelector("svg"),
				topBorder: Number.parseFloat(style.borderTopWidth),
				bottomBorder: Number.parseFloat(style.borderBottomWidth),
				shrink: style.flexShrink,
				height: keycap.getBoundingClientRect().height,
				chipHeight: candidate.getBoundingClientRect().height,
			};
		});
		expect(shortcut.first).toBe(true);
		expect(shortcut.precedesAction).toBe(true);
		expect(shortcut.label).toBe("Tab key");
		expect(shortcut.shortcut).toBe("Tab");
		expect(shortcut.icon).toBe(true);
		expect(shortcut.topBorder).toBeGreaterThan(0);
		expect(shortcut.bottomBorder).toBe(shortcut.topBorder);
		expect(shortcut.shrink).toBe("0");
		expect(shortcut.height).toBeLessThan(shortcut.chipHeight);
		const consumed = await page.evaluate(() =>
			[
				{ key: "q", code: "KeyQ", altKey: true },
				{ key: "Tab", code: "Tab", shiftKey: true },
				{ key: "Tab", code: "Tab", ctrlKey: true },
				{ key: "Tab", code: "Tab", metaKey: true },
				{ key: "Tab", code: "Tab", altKey: true },
				{ key: "Tab", code: "Tab", isComposing: true },
			].map((init) => {
				const event = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
				document.body.dispatchEvent(event);
				return event.defaultPrevented;
			}),
		);
		expect(consumed).toEqual([false, false, false, false, false, false]);
		expect(nodeCount((await snapshot(page)).document, "quote")).toBe(0);
		await page.keyboard.press("Tab");
		await settle(page);
		const state = await snapshot(page);
		expect(nodeCount(state.document, "quote")).toBe(1);
		expect(state.document?.paragraphs[0].children[0]).toMatchObject({
			type: "quote",
			anchor: "m:message-source",
		});
		expect(await page.$("[data-quote-candidate]")).toBeNull();
		expect(await page.evaluate(() => document.activeElement?.getAttribute("role"))).toBe("textbox");
		await page.keyboard.press("Tab");
		await settle(page);
		expect(nodeCount((await snapshot(page)).document, "quote")).toBe(1);
	} finally {
		await close(page);
	}
});

async function openAsk(page: Page) {
	await selectQuotableSource(page);
	await page.click("[data-quote-ask]");
	await page.waitForSelector('[data-quote-candidate][data-mode="ask"] input', { visible: true });
	expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("INPUT");
}
const askedQuote = {
	label: "Select this source text to quote without changing the message…",
	text: "Select this source text to quote without changing the message layout.",
	anchor: "m:message-source",
};

test("顺便提问 from a selection forks at the source message with the excerpt quoted", async () => {
	const page = await open();
	try {
		await openAsk(page);
		// Focus left the message list; the toolbar keeps the question's selection and
		// paints it in place, since the native highlight went with the focus.
		await settle(page);
		expect(await page.$('[data-quote-candidate][data-mode="ask"]')).not.toBeNull();
		const askedHighlight = () =>
			page.evaluate(() => {
				const highlight = CSS.highlights.get("nf-ask-selection");
				const [range] = highlight ? [...highlight] : [];
				return range instanceof Range ? range.toString() : null;
			});
		expect(await askedHighlight()).toBe(askedQuote.text);
		await page.keyboard.type("Why does this matter?");
		await page.keyboard.press("Enter");
		await page.waitForSelector("[data-quote-candidate]", { hidden: true });
		expect(await askedHighlight()).toBeNull();
		const state = await snapshot(page);
		expect(state.asked).toEqual([
			{
				sourceMessageId: "message-source",
				quote: expect.objectContaining({ text: askedQuote.text, anchor: askedQuote.anchor }),
				question: "Why does this matter?",
			},
		]);
		// Asking never quotes into the main composer.
		expect(nodeCount(state.document, "quote")).toBe(0);
	} finally {
		await close(page);
	}
});

test("an empty 顺便提问 asks about the excerpt directly; Escape and failures keep the composer", async () => {
	const page = await open();
	try {
		await openAsk(page);
		await page.keyboard.press("Enter");
		await page.waitForSelector("[data-quote-candidate]", { hidden: true });
		expect((await snapshot(page)).asked.map((input) => input.question)).toEqual([
			"Explain this excerpt.",
		]);

		await openAsk(page);
		await page.keyboard.type("never sent");
		const draftBeforeCancel = (await snapshot(page)).document;
		// Typing focuses the question input and collapses the source selection. Escape
		// cancels ask mode, but actions only survive until the live-selection debounce
		// notices the collapse. Never depend on that stale candidate outliving Escape.
		await page.keyboard.press("Escape");
		await page.waitForSelector('[data-quote-candidate][data-mode="ask"]', { hidden: true });
		expect((await snapshot(page)).document).toEqual(draftBeforeCancel);
		// Select the excerpt again before testing the action toolbar's explicit dismiss.
		await selectQuotableSource(page);
		await page.waitForSelector('[data-quote-candidate][data-mode="actions"]', { visible: true });
		await page.click("[data-quote-dismiss]");
		await page.waitForSelector("[data-quote-candidate]", { hidden: true });
		expect((await snapshot(page)).asked).toHaveLength(1);
		// A dismissed selection is offered again only once it changed: let the clear settle.
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.clearSelection());
		await Bun.sleep(250);

		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.failAsk("boom"));
		await openAsk(page);
		await page.keyboard.type("fails");
		await page.keyboard.press("Enter");
		await settle(page);
		// The question survives a failed request for a retry.
		expect(
			await page.$eval(
				'[data-quote-candidate][data-mode="ask"] input',
				(input) => (input as HTMLInputElement).value,
			),
		).toBe("fails");
		expect((await snapshot(page)).asked).toHaveLength(2);
		expect((await snapshot(page)).document).toEqual(draftBeforeCancel);
	} finally {
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.failAsk(null));
		await close(page);
	}
}, 15_000);

test("with selection buttons off a selection stays plain, and the switch applies live", async () => {
	const page = await open();
	const setButtons = (enabled: boolean) =>
		page.evaluate(
			(value) => (window as unknown as FixtureWindow).fixture.setSelectionButtons(value),
			enabled,
		);
	try {
		// Switching off removes a toolbar already on screen, without waiting for the selection.
		await selectQuotableSource(page);
		await setButtons(false);
		expect(await page.$("[data-quote-candidate]")).toBeNull();

		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.clearSelection());
		await page.evaluate(() => {
			// A toolbar that only flashes would still be inserted once.
			const seen = window as unknown as { quoteToolbarSeen: boolean };
			seen.quoteToolbarSeen = false;
			new MutationObserver(() => {
				if (document.querySelector("[data-quote-candidate]")) seen.quoteToolbarSeen = true;
			}).observe(document.body, { childList: true, subtree: true });
			(window as unknown as FixtureWindow).fixture.selectSource();
		});
		// Longer than both the mouse (120ms) and touch (300ms) settle times.
		await Bun.sleep(450);
		expect(
			await page.evaluate(
				() => (window as unknown as { quoteToolbarSeen: boolean }).quoteToolbarSeen,
			),
		).toBe(false);
		const tab = await page.evaluate(() => {
			const event = new KeyboardEvent("keydown", {
				key: "Tab",
				code: "Tab",
				bubbles: true,
				cancelable: true,
			});
			document.body.dispatchEvent(event);
			return { consumed: event.defaultPrevented, selected: window.getSelection()?.toString() };
		});
		expect(tab.consumed).toBe(false);
		expect(tab.selected?.trim()).toBe(askedQuote.text);
		expect(nodeCount((await snapshot(page)).document, "quote")).toBe(0);

		// Back on: the next selection offers the buttons again.
		await setButtons(true);
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.clearSelection());
		await openAsk(page);
		// An open question goes with the switch and does not come back with it.
		await setButtons(false);
		expect(await page.$("[data-quote-candidate]")).toBeNull();
		await setButtons(true);
		expect(await page.$('[data-quote-candidate][data-mode="ask"]')).toBeNull();
	} finally {
		// Pages share one origin: never leave the switch off for the next test.
		await setButtons(true);
		await close(page);
	}
}, 15_000);

test("normal input Tab is not captured by a stale message quote candidate", async () => {
	const page = await open();
	try {
		await selectQuotableSource(page);
		await loadDocument(page, textDocument("hello"));
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.nativeSelection(3));
		await settle(page);
		const prevented = await page.evaluate(() => {
			const event = new KeyboardEvent("keydown", {
				key: "Tab",
				code: "Tab",
				bubbles: true,
				cancelable: true,
			});
			document.querySelector('[role="textbox"]')?.dispatchEvent(event);
			return event.defaultPrevented;
		});
		expect(prevented).toBe(false);
		expect((await snapshot(page)).text).toBe("hello");
		expect(nodeCount((await snapshot(page)).document, "quote")).toBe(0);
	} finally {
		await close(page);
	}
});

test("touch and pen selections hide shortcut hints; mouse on the same touch-capable device shows Tab", async () => {
	const page = await open();
	try {
		await page.setViewport({ width: 390, height: 844, hasTouch: true, isMobile: true });
		// Switching touch/mobile emulation reloads the page; await the new editor instance.
		await page.waitForFunction(() => (window as unknown as FixtureWindow).fixture?.ready());
		await settle(page);
		const source = await page.$eval("#quote-source", (element) => {
			const rect = element.getBoundingClientRect();
			return { x: rect.x + 20, y: rect.y + 12 };
		});
		await page.touchscreen.tap(source.x, source.y);
		await selectQuotableSource(page);
		expect(await page.$("[data-quote-candidate] kbd")).toBeNull();
		expect(
			await page.$eval("[data-quote-candidate]", (element) => element.getAttribute("aria-label")),
		).not.toContain("Tab");
		// Below the selection, past its handles; the platform menu owns the space above.
		expect(await quoteButtonLayout(page)).toEqual({
			placement: "touch",
			gapBelowSelection: 30,
			aboveComposer: true,
			height: 38,
		});
		await page.mouse.click(source.x, source.y);
		await selectQuotableSource(page);
		await page.waitForSelector("[data-quote-candidate] kbd");
		expect(await page.$eval("[data-quote-candidate] kbd", (element) => element.textContent)).toBe(
			"Tab",
		);
		expect((await quoteButtonLayout(page)).placement).toBe("selection");
		await page.evaluate(() =>
			document
				.getElementById("quote-source")
				?.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "pen", bubbles: true })),
		);
		await settle(page);
		expect(await page.$("[data-quote-candidate] kbd")).toBeNull();
		await page.evaluate(() =>
			document.body.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Process", isComposing: true, bubbles: true }),
			),
		);
		await settle(page);
		expect(await page.$("[data-quote-candidate] kbd")).toBeNull();
		const button = await page.$eval("[data-quote-candidate] button", (element) => {
			const rect = element.getBoundingClientRect();
			return { x: rect.x + 20, y: rect.y + rect.height / 2 };
		});
		await page.touchscreen.tap(button.x, button.y);
		await settle(page);
		expect(nodeCount((await snapshot(page)).document, "quote")).toBe(1);
	} finally {
		await close(page);
	}
}, 15000);

test("a Monaco selection has no global quote popup and its Tab is never consumed", async () => {
	const page = await open();
	try {
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.publishFileSelection());
		await settle(page);
		expect(await page.$("[data-quote-candidate]")).toBeNull();
		await page.evaluate(() => {
			const source = document.getElementById("file-selection-source");
			source?.addEventListener("keydown", (event) => {
				if ((event as KeyboardEvent).key === "Tab")
					source.setAttribute("data-tab-native", String(!event.defaultPrevented));
			});
		});
		await page.keyboard.press("Tab");
		await settle(page);
		expect(
			await page.$eval("#file-selection-source", (element) =>
				element.getAttribute("data-tab-native"),
			),
		).toBe("true");
		expect(nodeCount((await snapshot(page)).document, "fileReference")).toBe(0);
	} finally {
		await close(page);
	}
});

test("a retained selection in A cannot intercept a collapsed foreign Monaco B Tab", async () => {
	const page = await open();
	try {
		await page.evaluate(() => {
			(window as unknown as FixtureWindow).fixture.publishFileSelection();
			const pane = document.createElement("section");
			pane.setAttribute("data-narrator-panel", "other-narrator");
			const monaco = document.createElement("div");
			monaco.className = "monaco-editor";
			const source = document.createElement("textarea");
			source.id = "foreign-source";
			source.value = "other file";
			source.addEventListener("keydown", (event) => {
				if (event.key === "Tab") source.dataset.tabNative = String(!event.defaultPrevented);
			});
			monaco.append(source);
			pane.append(monaco);
			document.body.append(pane);
			source.focus();
			source.setSelectionRange(0, 0);
		});
		await settle(page);
		await page.keyboard.press("Tab");
		await settle(page);
		expect(
			await page.$eval("#foreign-source", (element) => element.getAttribute("data-tab-native")),
		).toBe("true");
		expect(nodeCount((await snapshot(page)).document, "fileReference")).toBe(0);
		expect((await snapshot(page)).text).toBe("");
	} finally {
		await close(page);
	}
});

test("file selection metadata still supports explicit #selection completion without a quote popup", async () => {
	const page = await open();
	try {
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.publishFileSelection());
		await settle(page);
		expect(await page.$("[data-quote-candidate]")).toBeNull();
		await loadDocument(page, textDocument("#selection"));
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.nativeSelection(11));
		await page.waitForSelector("[data-file-reference-item]");
		await page.keyboard.press("Tab");
		await settle(page);
		expect(nodeCount((await snapshot(page)).document, "fileReference")).toBe(1);
		expect((await snapshot(page)).text).toContain("#file:src.ts:1-1");
	} finally {
		await close(page);
	}
});

// Page boot/hydration and two completion openings share this deadline. Under four-core CPU
// contention, opening/hydrating a page can take ~4.7s; keep each UI wait bounded at 5s and allow
// the complete focus/Tab round trip the same 15s budget as the neighboring browser flows.
for (const target of ["search", "monaco"] as const) {
	test(`blurred mention completion cannot steal ${target} Tab and reopens only for its own editor`, async () => {
		const page = await open();
		try {
			await page.evaluate(() =>
				(window as unknown as FixtureWindow).fixture.mentionCandidates([
					{ id: "named", handle: "foo" },
				]),
			);
			await loadDocument(page, textDocument("@fo"));
			await page.evaluate(() => (window as unknown as FixtureWindow).fixture.nativeSelection(4));
			await page.waitForSelector("[data-mention-item]");
			await page.evaluate((kind) => {
				const parent = document.createElement("div");
				if (kind === "monaco") parent.className = "monaco-editor";
				const input = document.createElement("input");
				input.id = "other-input";
				input.type = "search";
				input.addEventListener("keydown", (event) => {
					if (event.key === "Tab") input.dataset.tabNative = String(!event.defaultPrevented);
				});
				parent.append(input);
				document.body.append(parent);
				input.focus();
			}, target);
			await settle(page);
			expect(await page.$("[data-mention-item]")).toBeNull();
			await page.keyboard.press("Tab");
			await settle(page);
			expect(
				await page.$eval("#other-input", (element) => element.getAttribute("data-tab-native")),
			).toBe("true");
			expect((await snapshot(page)).text).toBe("@fo");
			// Native Tab can leave the document. Re-enter through a browser click rather
			// than scheduling an editor focus command against an inactive document.
			await page.bringToFront();
			await page.click('[role="textbox"]');
			await focusedComposer(page);
			await page.keyboard.press("End");
			await page.waitForSelector("[data-mention-item]", { visible: true });
			await page.keyboard.press("Tab");
			await settle(page);
			expect((await snapshot(page)).text).toBe("[@foo](nf-agent://open?id=named) ");
		} finally {
			await close(page);
		}
	}, 15_000);
}

test("touch-to-mouse dismiss does not move the close target during pointerdown", async () => {
	const page = await open();
	try {
		await page.setViewport({ width: 1000, height: 800, hasTouch: true });
		await page.waitForFunction(() => (window as unknown as FixtureWindow).fixture?.ready());
		await settle(page);
		const source = await page.$eval("#quote-source", (element) => {
			const rect = element.getBoundingClientRect();
			return { x: rect.x + 20, y: rect.y + 12 };
		});
		await page.touchscreen.tap(source.x, source.y);
		await selectQuotableSource(page);
		expect(await page.$("[data-quote-candidate] kbd")).toBeNull();
		const closePoint = () =>
			page.$eval("[data-quote-candidate] > button:last-child", (element) => {
				const rect = element.getBoundingClientRect();
				return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
			});
		const before = await closePoint();
		await page.mouse.move(before.x, before.y);
		await page.mouse.down();
		await settle(page);
		expect(await closePoint()).toEqual(before);
		await page.mouse.up();
		await settle(page);
		expect(await page.$("[data-quote-candidate]")).toBeNull();
		expect(nodeCount((await snapshot(page)).document, "quote")).toBe(0);
	} finally {
		await close(page);
	}
}, 15000);

async function layoutSettled(page: Page) {
	await settle(page);
	await page.waitForFunction(() => {
		const root = document.querySelector("[data-inline-composer]");
		return !!root && !root.getAnimations().some((animation) => animation.playState === "running");
	});
}
async function layoutSnapshot(page: Page) {
	return page.evaluate(() => {
		const root = document.querySelector<HTMLElement>("[data-inline-composer]");
		const textbox = root?.querySelector<HTMLElement>('[role="textbox"]');
		if (!root || !textbox) throw new Error("Missing input");
		const frame = root.getBoundingClientRect();
		const controls = root.querySelector("[data-composer-controls]")?.getBoundingClientRect();
		return {
			mode: root.dataset.layout,
			height: frame.height,
			target: Number.parseFloat(root.style.height),
			width: root.clientWidth,
			scrollWidth: root.scrollWidth,
			contentHeight:
				root.querySelector("[data-composer-scroll]")?.getBoundingClientRect().height ?? 0,
			controlGapAbove: controls ? controls.top - frame.top : Number.NaN,
			controlGapBelow: controls ? frame.bottom - controls.bottom : Number.NaN,
			placeholder: getComputedStyle(textbox, "::before").content,
			focused: root.ownerDocument.activeElement === textbox,
		};
	});
}
const shortLayoutDocument: ComposerDocument = {
	version: 1,
	assets: [],
	paragraphs: [{ children: [{ type: "text", text: "Short input" }] }],
};
const longLayoutDocument: ComposerDocument = {
	version: 1,
	assets: [],
	paragraphs: [{ children: [{ type: "text", text: "long input ".repeat(200) }] }],
};

test("empty, short text and regular chips use a compact single line; long content expands", async () => {
	const page = await open();
	try {
		await layoutSettled(page);
		const empty = await layoutSnapshot(page);
		expect(empty.mode).toBe("compact");
		expect(empty.height).toBeLessThanOrEqual(54);
		// Single-line controls keep symmetric vertical gaps (8px above and below).
		expect(Math.abs(empty.controlGapAbove - empty.controlGapBelow)).toBeLessThanOrEqual(1);
		for (const doc of [
			shortLayoutDocument,
			{
				...shortLayoutDocument,
				paragraphs: [
					{
						children: [
							{ type: "quote" as const, id: "regular-chip", label: "Source", text: "quoted" },
						],
					},
				],
			},
		]) {
			await page.evaluate((doc) => (window as unknown as FixtureWindow).fixture.load(doc), doc);
			await layoutSettled(page);
			const short = await layoutSnapshot(page);
			expect(short.mode).toBe("compact");
			expect(short.height).toBe(empty.height);
			expect(short.placeholder).toBe("none");
		}
		await page.evaluate(
			(doc) => (window as unknown as FixtureWindow).fixture.load(doc),
			longLayoutDocument,
		);
		await layoutSettled(page);
		const long = await layoutSnapshot(page);
		expect(long.mode).toBe("expanded");
		expect(long.height).toBeGreaterThan(empty.height + 24);
		expect(long.contentHeight).toBeLessThanOrEqual(200);
		expect(long.scrollWidth).toBeLessThanOrEqual(long.width);
		await page.evaluate(
			(doc) => (window as unknown as FixtureWindow).fixture.load(doc),
			shortLayoutDocument,
		);
		await layoutSettled(page);
		expect((await layoutSnapshot(page)).height).toBe(empty.height);
	} finally {
		await close(page);
	}
}, 15_000);

test("mobile placeholder stays compact without overflow across repeated measurements", async () => {
	const page = await open({ width: 390, height: 844 });
	try {
		await page.$eval('[role="textbox"]', (textbox) => {
			textbox.setAttribute(
				"data-placeholder",
				"A long placeholder that cannot fit beside the controls".repeat(4),
			);
		});
		await layoutSettled(page);
		const frames = await page.evaluate(async () => {
			const root = document.querySelector<HTMLElement>("[data-inline-composer]");
			const content = root?.querySelector<HTMLElement>("[data-composer-scroll]");
			const textbox = root?.querySelector<HTMLElement>('[role="textbox"]');
			if (!root || !content || !textbox) throw new Error("Missing composer layout");
			const frames = [];
			for (let index = 0; index < 30; index++) {
				window.dispatchEvent(new Event("resize"));
				await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
				frames.push({
					mode: root.dataset.layout,
					height: root.style.height,
					overflow: content.scrollHeight > content.clientHeight,
					whiteSpace: getComputedStyle(textbox, "::before").whiteSpace,
					ellipsis: getComputedStyle(textbox, "::before").textOverflow,
				});
			}
			return frames;
		});
		expect(new Set(frames.map((frame) => frame.height)).size).toBe(1);
		for (const frame of frames) {
			expect(frame.mode).toBe("compact");
			expect(frame.overflow).toBe(false);
			expect(frame.whiteSpace).toBe("nowrap");
			expect(frame.ellipsis).toBe("ellipsis");
		}
		await page.evaluate(
			(doc) => (window as unknown as FixtureWindow).fixture.load(doc),
			longLayoutDocument,
		);
		await layoutSettled(page);
		expect((await layoutSnapshot(page)).mode).toBe("expanded");
		await page.click('[role="textbox"]');
		await page.keyboard.down("Control");
		await page.keyboard.press("a");
		await page.keyboard.up("Control");
		await page.keyboard.press("Backspace");
		await layoutSettled(page);
		expect((await layoutSnapshot(page)).mode).toBe("compact");
	} finally {
		await close(page);
	}
}, 15_000);

test("empty mobile layout ignores placeholder-only scroll height", async () => {
	const page = await open({ width: 390, height: 844 });
	try {
		await layoutSettled(page);
		await page.$eval('[role="textbox"]', (textbox) => {
			Object.defineProperty(textbox, "scrollHeight", { configurable: true, get: () => 100 });
		});
		const modes = await page.evaluate(async () => {
			const root = document.querySelector<HTMLElement>("[data-inline-composer]");
			if (!root) throw new Error("Missing composer layout");
			const modes = [];
			for (let index = 0; index < 20; index++) {
				window.dispatchEvent(new Event("resize"));
				await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
				modes.push(root.dataset.layout);
			}
			return modes;
		});
		expect(modes.every((mode) => mode === "compact")).toBe(true);
	} finally {
		await close(page);
	}
});

test("height transitions reverse in flight without remounting the editor or queuing stale targets", async () => {
	const page = await open();
	try {
		await layoutSettled(page);
		const compact = (await layoutSnapshot(page)).height;
		await page.click('[role="textbox"]');
		const result = await page.evaluate(
			async ({ short, long }) => {
				const fixture = (window as unknown as FixtureWindow).fixture;
				const input = document.querySelector('[role="textbox"]');
				const root = document.querySelector<HTMLElement>("[data-inline-composer]");
				if (!root) throw new Error("No input");
				const frames: { time: number; height: number; target: number }[] = [];
				const sample = () => {
					// CSS transitions use this frame's document timeline, not the wall-clock
					// time when a CPU-starved rAF callback happens to execute.
					const time = document.timeline.currentTime;
					if (typeof time !== "number") throw new Error("Missing animation timeline");
					frames.push({
						time,
						height: root.getBoundingClientRect().height,
						target: Number.parseFloat(root.style.height),
					});
				};
				for (let index = 0; index < 48; index++) {
					if (index < 24 && index % 3 === 0) {
						sample();
						fixture.load(index % 6 === 0 ? long : short);
						// Also test synchronous layout changes without advancing animation time.
						sample();
					}
					await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
					sample();
				}
				return {
					frames,
					sameElement: input === document.querySelector('[role="textbox"]'),
					focused: document.activeElement === input,
				};
			},
			{ short: shortLayoutDocument, long: longLayoutDocument },
		);
		expect(result.sameElement).toBe(true);
		expect(result.focused).toBe(true);
		const max = Math.max(...result.frames.map((frame) => frame.target));
		const span = Math.max(max - compact, 1);
		expect(max).toBeGreaterThan(compact + 24);
		expect(
			result.frames.some((frame) => frame.height > compact + 1 && frame.height < max - 1),
		).toBe(true);
		expect(
			result.frames.some(
				(frame, index) =>
					index > 0 &&
					frame.target !== result.frames[index - 1].target &&
					result.frames[index - 1].height > compact + 1 &&
					result.frames[index - 1].height < max - 1,
			),
		).toBe(true);
		// Both directions must be visible, not merely a non-endpoint static height.
		for (const direction of [-1, 1]) {
			expect(
				result.frames.some(
					(frame, index) =>
						index > 0 && direction * (frame.height - result.frames[index - 1].height) > 1,
				),
			).toBe(true);
		}
		expect(
			result.frames.some(
				(frame, index) => index > 0 && frame.time === result.frames[index - 1].time,
			),
		).toBe(true);
		for (let index = 1; index < result.frames.length; index++) {
			const current = result.frames[index];
			const previous = result.frames[index - 1];
			expect(current.height).toBeGreaterThanOrEqual(compact - 1);
			expect(current.height).toBeLessThanOrEqual(max + 1);
			const allowed = heightTransitionStepLimit(span, current.time - previous.time);
			expect(Math.abs(current.height - previous.height)).toBeLessThanOrEqual(allowed);
		}
		await layoutSettled(page);
		expect((await layoutSnapshot(page)).height).toBe(compact);
		expect((await snapshot(page)).text).toBe("Short input");
	} finally {
		await close(page);
	}
}, 15_000);

test("reduced motion and viewport changes settle to a valid layout without retaining inline fullscreen heights", async () => {
	const page = await open();
	try {
		await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
		await page.evaluate(
			(doc) => (window as unknown as FixtureWindow).fixture.load(doc),
			longLayoutDocument,
		);
		await layoutSettled(page);
		expect((await layoutSnapshot(page)).mode).toBe("expanded");
		expect(
			await page.$eval(
				"[data-inline-composer]",
				(node) => getComputedStyle(node).transitionDuration,
			),
		).toBe("0s");
		await page.setViewport({ width: 390, height: 700 });
		await layoutSettled(page);
		const narrow = await layoutSnapshot(page);
		expect(narrow.scrollWidth).toBeLessThanOrEqual(narrow.width);
		await page.setViewport({ width: 1000, height: 700 });
		await page.evaluate(
			(doc) => (window as unknown as FixtureWindow).fixture.load(doc),
			shortLayoutDocument,
		);
		await layoutSettled(page);
		expect((await layoutSnapshot(page)).mode).toBe("compact");
	} finally {
		await close(page);
	}
}, 15_000);

test.each([
	[390, 400],
	[390, 500],
	[280, 500],
])(
	"short/narrow viewport reserves only visible content and keeps controls reachable (%s×%s)",
	async (width, height) => {
		const page = await open();
		try {
			await page.setViewport({ width, height });
			await page.evaluate(
				(doc) => (window as unknown as FixtureWindow).fixture.load(doc),
				longLayoutDocument,
			);
			await layoutSettled(page);
			const result = await page.$eval("[data-inline-composer]", (root) => {
				const frame = root.getBoundingClientRect();
				const content = root.querySelector("[data-composer-scroll]")?.getBoundingClientRect();
				const controls = root.querySelector("[data-composer-controls]")?.getBoundingClientRect();
				if (!content || !controls) throw new Error("Missing layout geometry");
				return {
					height: frame.height,
					content: content.height,
					controls: controls.height,
					clipped: [...root.querySelectorAll("button")]
						.filter((button) => {
							const box = button.getBoundingClientRect();
							return (
								box.width > 0 &&
								(box.left < frame.left ||
									box.right > frame.right + 1 ||
									box.bottom > frame.bottom + 1)
							);
						})
						.map((button) => button.textContent || button.getAttribute("aria-label")),
				};
			});
			expect(result.content).toBeLessThanOrEqual(height * 0.3 + 1);
			expect(Math.abs(result.height - result.content - result.controls - 14)).toBeLessThanOrEqual(
				1,
			);
			expect(result.clipped).toEqual([]);
		} finally {
			await close(page);
		}
	},
	15_000,
);

async function openPersistentAttachments(
	reuse = false,
	initialDraft?: NonNullable<ReturnType<typeof persistentDrafts.get>>,
) {
	if (!browser || !server) throw new Error("Browser fixture unavailable");
	persistentDrafts.clear();
	if (initialDraft) persistentDrafts.set("fixture-user:persist-a", initialDraft);
	const context = await browser.createBrowserContext();
	const page = await context.newPage();
	page.setDefaultTimeout(8000);
	await page.setViewport({ width: 1000, height: 700 });
	const captured: string[] = [];
	errors.set(page, captured);
	page.on("pageerror", (error) => captured.push(String(error)));
	trackNarratorReads(page);
	const metadata = page.waitForResponse(
		(response) =>
			response.url().endsWith("/persist-a/panel-state") &&
			response.request().method() === "GET" &&
			response.ok(),
	);
	await page.goto(`${server.url.origin}/?persist${reuse ? "&reuse" : ""}`);
	await metadata;
	await waitAttachmentOwner(page, "persist-a");
	await waitEditableComposer(page);
	if (!initialDraft)
		expect(narratorReads.get(page)).toEqual(["/api/narrators/persist-a/panel-state"]);
	return page;
}
async function closePersistentAttachments(page: Page) {
	const context = page.browserContext();
	await close(page);
	await context.close();
}
async function waitAttachmentOwner(page: Page, narratorId: string, userId = "fixture-user") {
	await page.waitForFunction(
		({ narratorId, userId }) => {
			const fixture = (window as unknown as FixtureWindow).fixture;
			return (
				fixture?.ready() &&
				fixture.owner() === narratorId &&
				fixture.ownerUser() === userId &&
				!fixture.snapshot().hydrating
			);
		},
		{},
		{ narratorId, userId },
	);
	await settle(page);
}
async function waitImageCount(page: Page, count: number) {
	await page.waitForFunction(
		(count) => {
			const images = [
				...document.querySelectorAll<HTMLImageElement>('[data-composer-atom="attachment"] img'),
			];
			return (
				images.length === count &&
				images.every((image) => image.complete && image.naturalWidth === 1)
			);
		},
		{},
		count,
	);
}
async function waitStoredCount(page: Page, count: number) {
	await page.waitForFunction(
		async (count) =>
			(await (window as unknown as FixtureWindow).fixture.storedAttachments()).length === count,
		{},
		count,
	);
	return page.evaluate(() => (window as unknown as FixtureWindow).fixture.storedAttachments());
}
async function persistFirstImage(page: Page) {
	const saved = page.waitForResponse(
		(response) =>
			response.url().endsWith("/persist-a/draft") &&
			response.request().method() === "PUT" &&
			response.ok(),
	);
	await page.evaluate(async () => {
		const fixture = (window as unknown as FixtureWindow).fixture;
		fixture.ingestImage();
		await fixture.awaitFiles();
	});
	await waitImageCount(page, 1);
	await saved;
	await settle(page);
	return waitStoredCount(page, 1);
}
async function returnWithAttachmentReadHeld(page: Page, expectImage = true) {
	await page.evaluate(() =>
		(window as unknown as FixtureWindow).fixture.switchToNarrator("persist-b"),
	);
	await waitAttachmentOwner(page, "persist-b");
	await page.evaluate(() => (window as unknown as FixtureWindow).fixture.holdAttachmentReads());
	const metadata = page.waitForResponse((response) =>
		response.url().endsWith("/persist-a/panel-state"),
	);
	await page.evaluate(() =>
		(window as unknown as FixtureWindow).fixture.switchToNarrator("persist-a"),
	);
	await metadata;
	await page.waitForFunction(() =>
		(window as unknown as FixtureWindow).fixture
			.heldAttachmentReads()
			.some((read) => read.narratorId === "persist-a"),
	);
	await settle(page);
	expect((await snapshot(page)).hydrating).toBe(true);
	if (expectImage) expect(await page.$("[data-composer-atom][data-loading]")).not.toBeNull();
	expect(await page.$("[data-composer-atom][data-missing]")).toBeNull();
}

test("a nonempty initial rich draft uses matching panel metadata and exactly one necessary body read", async () => {
	const document: ComposerDocument = {
		version: 1,
		paragraphs: [
			{
				children: [
					{ type: "quote", id: "initial-quote", label: "Source", text: "restored quoted detail" },
					{ type: "text", text: "restored rich input" },
					{
						type: "fileReference",
						id: "initial-reference",
						reference: {
							id: "initial-reference",
							deviceId: "local",
							path: "/work/source.ts",
							label: "source.ts",
						},
					},
				],
			},
		],
		assets: [],
	};
	const { text, fileReferences } = composerDocumentText(document);
	const page = await openPersistentAttachments(false, {
		...emptyDraft,
		hasDraft: true,
		text,
		fileReferences,
		composerDocument: document,
		revision: 9,
		updatedAt: "2026-01-01T00:00:00Z",
	});
	try {
		await page.waitForFunction(
			(expected) => (window as unknown as FixtureWindow).fixture.snapshot().text === expected,
			{},
			text,
		);
		await waitEditableComposer(page);
		expect((await snapshot(page)).document).toEqual(document);
		expect(await page.$('[data-composer-atom="quote"]')).not.toBeNull();
		expect(await page.$('[data-composer-atom="fileReference"]')).not.toBeNull();
		expect(narratorReads.get(page)).toEqual([
			"/api/narrators/persist-a/panel-state",
			"/api/narrators/persist-a/draft",
		]);
	} finally {
		await closePersistentAttachments(page);
	}
}, 20_000);

async function copyLeadingImage(page: Page) {
	await page.click('[data-composer-atom="attachment"] > button');
	await page.waitForFunction(
		() => document.activeElement === document.querySelector('[role="textbox"]'),
	);
	await page.keyboard.down("Control");
	await page.keyboard.press("c");
	await page.keyboard.press("Home");
	await page.keyboard.press("v");
	await page.keyboard.up("Control");
	await waitImageCount(page, 2);
	const ids = await page.$$eval('[data-composer-atom="attachment"]', (nodes) =>
		nodes.map((node) => node.getAttribute("data-composer-asset-id")),
	);
	expect(ids[0]).toBe(ids[1]);
}

// Hold the server body until the native IndexedDB restore has won the race.
async function reloadWithLayoutHeld(page: Page) {
	const release = Promise.withResolvers<boolean>();
	const layout = Promise.withResolvers<void>();
	await page.setRequestInterception(true);
	page.on("request", async (request) => {
		if (request.method() === "GET" && request.url().endsWith("/persist-a/draft")) {
			layout.resolve();
			if (!(await release.promise)) return request.respond({ status: 500 });
		}
		await request.continue();
	});
	await page.reload({ waitUntil: "domcontentloaded" });
	await layout.promise;
	await waitAttachmentOwner(page, "persist-a");
	return release.resolve;
}

for (const success of [true, false]) {
	test(`Enter and Send keep restored files until draft layout ${success ? "loads" : "fails"} after typing`, async () => {
		const page = await openPersistentAttachments();
		try {
			const stored = await persistFirstImage(page);
			const doc = (await snapshot(page)).document;
			if (!doc) throw new Error("Missing image draft");
			doc.paragraphs[0].children.push({ type: "text", text: "x".repeat(20_000) });
			const saved = page.waitForResponse(
				(response) =>
					response.url().endsWith("/persist-a/draft") &&
					response.request().method() === "PUT" &&
					response.ok(),
			);
			await loadDocument(page, doc);
			await saved;
			const release = await reloadWithLayoutHeld(page);
			expect((await snapshot(page)).files).toEqual([stored[0].name]);
			await waitImageCount(page, 0);
			let posts = 0;
			page.on("request", (request) => {
				if (request.method() === "POST" && request.url().endsWith("/persist-a/messages")) posts++;
			});
			await page.click('[role="textbox"]');
			await page.keyboard.type("One more detail");
			expect((await snapshot(page)).document?.assets).toEqual([]);
			await page.keyboard.press("Enter");
			await settle(page);
			expect(posts).toBe(0);
			await page.click('aria/Send[role="button"]');
			await settle(page);
			expect(posts).toBe(0);
			expect((await snapshot(page)).text).toBe("One more detail");
			expect(
				await page.evaluate(() => (window as unknown as FixtureWindow).fixture.storedAttachments()),
			).toEqual(stored);
			release(success);
			await waitImageCount(page, 1);
			expect((await snapshot(page)).document?.assets).toEqual(doc.assets);
			const sent = page.waitForResponse((response) =>
				response.url().endsWith("/persist-a/messages"),
			);
			await page.click('aria/Send[role="button"]');
			const body = await (await sent).json();
			expect(body.message).toContain("One more detail");
			expect(body.images).toEqual([stored[0].bytes]);
			expect(posts).toBe(1);
			await waitStoredCount(page, 0);
		} finally {
			await closePersistentAttachments(page);
		}
	}, 20_000);
}

test("duplicating a leading image near the draft limit autosaves both occurrences and reloads exact references", async () => {
	const page = await openPersistentAttachments();
	try {
		await persistFirstImage(page);
		const doc = (await snapshot(page)).document;
		if (!doc) throw new Error("Missing image draft");
		doc.paragraphs[0].children.push(
			{
				type: "fileReference",
				id: "ref-node",
				reference: { id: "ref", deviceId: "local", label: "app.ts", path: "/work/app.ts" },
			},
			{ type: "text", text: "x".repeat(MAX_NARRATOR_DRAFT_CHARS - 30) },
		);
		await loadDocument(page, doc);
		const saved = page.waitForResponse(
			async (response) =>
				response.url().endsWith("/persist-a/draft") &&
				response.request().method() === "PUT" &&
				response.ok() &&
				(await response.json()).composerDocument?.paragraphs[0].children.length === 4,
		);
		await copyLeadingImage(page);
		const draft = (await snapshot(page)).document;
		if (!draft) throw new Error("Missing duplicated draft");
		expect(composerDocumentText(draft).text.length).toBeGreaterThan(MAX_NARRATOR_DRAFT_CHARS);
		const { text, fileReferences } = legacyComposerDocumentText(draft);
		expect(text.length).toBeLessThanOrEqual(MAX_NARRATOR_DRAFT_CHARS);
		expect(fileReferences[0].inputRange).toEqual([0, "#file:app.ts".length]);
		const persisted = await (await saved).json();
		expect(persisted.text).toBe(text);
		expect(persisted.fileReferences).toEqual(fileReferences);
		expect(persisted.composerDocument).toEqual(draft);
		const release = await reloadWithLayoutHeld(page);
		release(true);
		await waitImageCount(page, 2);
		const restored = await snapshot(page);
		expect(restored.text).toBe(text);
		expect(restored.document).toEqual(draft);
		expect(restored.missing).toBe(false);
	} finally {
		await closePersistentAttachments(page);
	}
}, 20_000);

for (const literal of ["", "keep [image #1: image.png] and \\[file #2: note.txt]"]) {
	test(`bot room posts one upload without generated placeholders (${literal ? "typed look-alikes" : "images only"})`, async () => {
		const page = await openPersistentAttachments();
		try {
			await page.evaluate(() =>
				(window as unknown as FixtureWindow).fixture.switchToNarrator("bot-room"),
			);
			await page.waitForSelector('[data-narrator-composer="bot-chat:fixture-room"]');
			await settle(page);
			await page.evaluate(async () => {
				const canvas = document.createElement("canvas");
				canvas.width = canvas.height = 1;
				const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve));
				if (!png) throw new Error("Could not encode test image");
				const transfer = new DataTransfer();
				transfer.items.add(new File([png], "image.png", { type: "image/png" }));
				document.querySelector('[role="textbox"]')?.dispatchEvent(
					new ClipboardEvent("paste", {
						bubbles: true,
						cancelable: true,
						clipboardData: transfer,
					}),
				);
			});
			await waitImageCount(page, 1);
			await copyLeadingImage(page);
			await page.keyboard.press("End");
			if (literal) await page.keyboard.sendCharacter(literal);
			await settle(page);
			const posted = page.waitForRequest(
				(request) =>
					request.method() === "POST" &&
					request.url().endsWith("/chat/rooms/fixture-room/messages"),
			);
			await page.click("button.mantine-Button-root");
			expect(JSON.parse((await posted).postData() ?? "{}")).toEqual({
				text: literal,
				replyToMessageId: null,
				attachmentIds: ["uploaded-image"],
			});
		} finally {
			await closePersistentAttachments(page);
		}
	}, 15_000);
}

test("real IndexedDB draft images survive narrator remounts and a page reload with stable bytes and fresh URLs", async () => {
	const page = await openPersistentAttachments();
	try {
		const stored = await persistFirstImage(page);
		const before = await snapshot(page);
		const oldURL = await page.$eval(
			'[data-composer-atom="attachment"] img',
			(image) => (image as HTMLImageElement).src,
		);
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.switchToNarrator("persist-b"),
		);
		await waitAttachmentOwner(page, "persist-b");
		expect((await snapshot(page)).files).toEqual([]);
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.switchToNarrator("persist-a"),
		);
		await waitAttachmentOwner(page, "persist-a");
		await waitImageCount(page, 1);
		expect((await snapshot(page)).document).toEqual(before.document);
		expect((await snapshot(page)).missing).toBe(false);
		expect(
			await page.$eval(
				'[data-composer-atom="attachment"] img',
				(image) => (image as HTMLImageElement).src,
			),
		).not.toBe(oldURL);
		expect(await waitStoredCount(page, 1)).toEqual(stored);
		await page.reload();
		await waitAttachmentOwner(page, "persist-a");
		await waitImageCount(page, 1);
		expect((await snapshot(page)).document).toEqual(before.document);
		expect(await waitStoredCount(page, 1)).toEqual(stored);
	} finally {
		await closePersistentAttachments(page);
	}
}, 20_000);

test("a same-name new image cannot overwrite a still-restoring draft image in real IndexedDB", async () => {
	const page = await openPersistentAttachments();
	try {
		const original = await persistFirstImage(page);
		await returnWithAttachmentReadHeld(page);
		await page.evaluate(async () => {
			const fixture = (window as unknown as FixtureWindow).fixture;
			fixture.ingestDifferentImage();
			await fixture.awaitFiles();
		});
		await settle(page);
		expect((await snapshot(page)).document?.assets).toHaveLength(2);
		const newFiles = await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.activeAttachmentBytes(),
		);
		expect(newFiles).toHaveLength(1);
		// No incomplete local array may replace the old Blob before its pending read is merged.
		expect(
			await page.evaluate(() => (window as unknown as FixtureWindow).fixture.storedAttachments()),
		).toEqual(original);
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.releaseAttachmentReads(),
		);
		await waitAttachmentOwner(page, "persist-a");
		await waitImageCount(page, 2);
		const merged = await waitStoredCount(page, 2);
		expect(merged[0]).toEqual(original[0]);
		expect(merged[1].id).not.toBe(original[0].id);
		expect(merged[1].name).toBe(original[0].name);
		expect(merged[1].bytes).not.toEqual(original[0].bytes);
		expect(merged[1]).toEqual(newFiles[0]);
		expect((await snapshot(page)).missing).toBe(false);
	} finally {
		await closePersistentAttachments(page);
	}
}, 20_000);

test.each(["none", "before", "after"] as const)(
	"deleting a pending image updates membership, and undo may restore its original Blob (undo=%s)",
	async (undo) => {
		const page = await openPersistentAttachments();
		try {
			const stored = await persistFirstImage(page);
			await returnWithAttachmentReadHeld(page);
			await page.click(
				`[data-composer-asset-id="${stored[0].id}"] button[aria-label="Remove attachment"]`,
			);
			await settle(page);
			expect((await snapshot(page)).document?.assets).toEqual([]);
			if (undo === "before") {
				await page.keyboard.down("Control");
				await page.keyboard.press("z");
				await page.keyboard.up("Control");
				await settle(page);
				expect((await snapshot(page)).document?.assets.map((asset) => asset.id)).toEqual([
					stored[0].id,
				]);
			}
			await page.evaluate(() =>
				(window as unknown as FixtureWindow).fixture.releaseAttachmentReads(),
			);
			await waitAttachmentOwner(page, "persist-a");
			if (undo === "after") {
				// The record was already pruned: only this owner's undo resource pool can recover F.
				expect(await waitStoredCount(page, 0)).toEqual([]);
				await page.click('[role="textbox"]');
				await page.keyboard.down("Control");
				await page.keyboard.press("z");
				await page.keyboard.up("Control");
				await settle(page);
			}
			if (undo !== "none") {
				await waitImageCount(page, 1);
				expect(await waitStoredCount(page, 1)).toEqual(stored);
			} else {
				expect(await waitStoredCount(page, 0)).toEqual([]);
				expect((await snapshot(page)).document?.assets).toEqual([]);
				expect(await page.$('[data-composer-atom="attachment"]')).toBeNull();
			}
		} finally {
			await closePersistentAttachments(page);
		}
	},
	20_000,
);

test("a late attachment read cannot cross accounts and the original account keeps its Blob", async () => {
	const page = await openPersistentAttachments();
	try {
		const stored = await persistFirstImage(page);
		await returnWithAttachmentReadHeld(page);
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.switchToUser("other-user"),
		);
		await page.waitForFunction(() =>
			(window as unknown as FixtureWindow).fixture
				.heldAttachmentReads()
				.some((read) => read.userId === "other-user"),
		);
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.releaseAttachmentReads(
				"persist-a",
				"fixture-user",
				true,
			),
		);
		await settle(page);
		expect((await snapshot(page)).files).toEqual([]);
		expect(await page.$('[data-composer-atom="attachment"]')).toBeNull();
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.releaseAttachmentReads(
				"persist-a",
				"other-user",
			),
		);
		await waitAttachmentOwner(page, "persist-a", "other-user");
		expect(
			await page.evaluate(() =>
				(window as unknown as FixtureWindow).fixture.storedAttachments("persist-a", "fixture-user"),
			),
		).toEqual(stored);
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.switchToUser("fixture-user"),
		);
		await waitAttachmentOwner(page, "persist-a");
		await waitImageCount(page, 1);
		expect(await waitStoredCount(page, 1)).toEqual(stored);
	} finally {
		await closePersistentAttachments(page);
	}
}, 20_000);

test("a genuinely evicted Blob remains visibly missing after recovery, never silently removed from the draft", async () => {
	const page = await openPersistentAttachments();
	try {
		const stored = await persistFirstImage(page);
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.dropStoredAttachments());
		await page.reload();
		await waitAttachmentOwner(page, "persist-a");
		await page.waitForSelector("[data-composer-atom][data-missing]");
		expect(await page.$("[data-composer-atom][data-loading]")).toBeNull();
		expect((await snapshot(page)).missing).toBe(true);
		expect((await snapshot(page)).document?.assets.map((asset) => asset.id)).toEqual([
			stored[0].id,
		]);
		expect(await page.$eval("#row", (node) => node.textContent)).toContain("Reselect");
	} finally {
		await closePersistentAttachments(page);
	}
}, 20_000);

test("explicit clearing during a held read cannot revive the old picture", async () => {
	const page = await openPersistentAttachments();
	try {
		await persistFirstImage(page);
		await returnWithAttachmentReadHeld(page);
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.clear());
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.releaseAttachmentReads(),
		);
		await waitAttachmentOwner(page, "persist-a");
		expect(await waitStoredCount(page, 0)).toEqual([]);
		expect((await snapshot(page)).missing).toBe(false);
		expect(await page.$('[data-composer-atom="attachment"]')).toBeNull();
	} finally {
		await closePersistentAttachments(page);
	}
}, 20_000);

test("native attachment persistence survives send hiding and failed-send restoration", async () => {
	const page = await openPersistentAttachments();
	try {
		const stored = await persistFirstImage(page);
		const draft = (await snapshot(page)).document;
		if (!draft) throw new Error("Missing image document");
		await page.evaluate(() => (window as unknown as FixtureWindow).fixture.hide());
		await settle(page);
		expect(await page.$('[data-composer-atom="attachment"]')).toBeNull();
		expect(
			await page.evaluate(() => (window as unknown as FixtureWindow).fixture.storedAttachments()),
		).toEqual(stored);
		await page.evaluate((doc) => (window as unknown as FixtureWindow).fixture.restore(doc), draft);
		await waitAttachmentOwner(page, "persist-a");
		await waitImageCount(page, 1);
		expect((await snapshot(page)).document).toEqual(draft);
		expect((await snapshot(page)).missing).toBe(false);
		expect(await waitStoredCount(page, 1)).toEqual(stored);
	} finally {
		await closePersistentAttachments(page);
	}
}, 20_000);

test.each(["retry", "switch"] as const)(
	"legacy typing after a failed read preserves unknown stored images across %s",
	async (recovery) => {
		const page = await openPersistentAttachments();
		try {
			const stored = await persistFirstImage(page);
			await page.evaluate(() =>
				(window as unknown as FixtureWindow).fixture.seedLegacyTextDraft("legacy"),
			);
			await returnWithAttachmentReadHeld(page, false);
			await page.evaluate(() =>
				(window as unknown as FixtureWindow).fixture.rejectAttachmentReads(),
			);
			await waitAttachmentOwner(page, "persist-a");
			await page.waitForSelector("[data-attachment-restore-error] button");
			const saved = page.waitForResponse(
				(response) =>
					response.url().endsWith("/persist-a/draft") && response.request().method() === "PUT",
			);
			await page.click('[role="textbox"]');
			await page.keyboard.down("Control");
			await page.keyboard.press("End");
			await page.keyboard.up("Control");
			await page.keyboard.type(" typed");
			await settle(page);
			expect((await snapshot(page)).text).toBe("legacy typed");
			expect(
				(await page.evaluate(() => (window as unknown as FixtureWindow).fixture.cachedDraft()))
					.composerDocument,
			).toBeUndefined();
			const response = await saved;
			expect(JSON.parse(response.request().postData() ?? "{}").composerDocument).toBeUndefined();
			expect(
				await page.evaluate(() => (window as unknown as FixtureWindow).fixture.storedAttachments()),
			).toEqual(stored);
			if (recovery === "retry") {
				await page.click("[data-attachment-restore-error] button");
			} else {
				await page.evaluate(() =>
					(window as unknown as FixtureWindow).fixture.switchToNarrator("persist-b"),
				);
				await waitAttachmentOwner(page, "persist-b");
				await page.evaluate(() =>
					(window as unknown as FixtureWindow).fixture.switchToNarrator("persist-a"),
				);
			}
			await waitAttachmentOwner(page, "persist-a");
			await waitImageCount(page, 1);
			expect((await snapshot(page)).text).toBe("legacy typed");
			expect((await snapshot(page)).missing).toBe(false);
			expect(await waitStoredCount(page, 1)).toEqual(stored);
		} finally {
			await closePersistentAttachments(page);
		}
	},
	20_000,
);

test("reusing the mounted composer never exposes the previous account's live or restored files", async () => {
	const page = await openPersistentAttachments(true);
	try {
		const stored = await persistFirstImage(page);
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.switchToUser("other-user"),
		);
		await waitAttachmentOwner(page, "persist-a", "other-user");
		expect((await snapshot(page)).files).toEqual([]);
		expect(await page.$('[data-composer-atom="attachment"]')).toBeNull();
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.switchToUser("fixture-user"),
		);
		await waitAttachmentOwner(page, "persist-a");
		await waitImageCount(page, 1);
		expect((await snapshot(page)).missing).toBe(false);
		expect(await waitStoredCount(page, 1)).toEqual(stored);
	} finally {
		await closePersistentAttachments(page);
	}
}, 20_000);

for (const width of [1440, 390]) {
	for (const scheme of ["light", "dark"] as const) {
		test(`${width}px ${scheme}: floating quote button keeps the composer still and aligns its content`, async () => {
			const page = await open({ width, height: 844 });
			try {
				await page.evaluate((theme) => {
					document.documentElement.setAttribute("data-mantine-color-scheme", theme);
				}, scheme);
				const settleLayout = async () => {
					await settle(page);
					await page.waitForFunction(() =>
						[
							...document.querySelectorAll(
								'[data-inline-composer], [data-inline-composer] [role="textbox"]',
							),
						].every((element) =>
							element.getAnimations().every((animation) => animation.playState !== "running"),
						),
					);
				};
				await settleLayout();
				const shell = () =>
					page.$eval("[data-inline-composer]", (element) => {
						const rect = element.getBoundingClientRect();
						return { top: rect.top, height: rect.height };
					});
				const idle = await shell();
				await selectQuotableSource(page);
				await settleLayout();
				expect(await shell()).toEqual(idle);
				const measure = (selector: string) =>
					page.$eval(selector, (chip) => {
						const body = chip.querySelector("button");
						const label = body?.querySelector(":scope > span:last-child");
						const icon = body?.querySelector(":scope > svg");
						if (!body || !label || !icon) throw new Error("Missing chip content");
						const box = chip.getBoundingClientRect();
						const centerOffset = (element: Element) => {
							const rect = element.getBoundingClientRect();
							return rect.y + rect.height / 2 - box.y - box.height / 2;
						};
						const kbd = chip.querySelector("kbd");
						const keyText = kbd?.querySelector("span");
						return {
							height: box.height,
							left: box.left,
							right: box.right,
							labelOffset: centerOffset(label),
							iconOffset: centerOffset(icon),
							icon: icon.getAttribute("class"),
							label: label.textContent,
							keyOffset: kbd && keyText ? centerOffset(keyText) - centerOffset(kbd) : 0,
							keyHeight: keyText?.getBoundingClientRect().height,
						};
					});
				if (process.env.NF_COMPOSER_SCREENSHOTS)
					await page.screenshot({
						path: `.narrafork/quote-${width}-${scheme}-before.png`,
						fullPage: true,
					});
				const button = await measure("[data-quote-candidate]");
				expect(button.height).toBe(30);
				expect(button.label).toBe("Quote");
				expect(button.left).toBeGreaterThanOrEqual(0);
				expect(button.right).toBeLessThanOrEqual(width);
				expect(Math.abs(button.keyOffset)).toBeLessThanOrEqual(1);
				expect(button.keyHeight).toBeLessThanOrEqual(16);
				expect(Math.abs(button.labelOffset)).toBeLessThanOrEqual(1);
				expect(Math.abs(button.iconOffset)).toBeLessThanOrEqual(1);
				await page.keyboard.press("Tab");
				await settle(page);
				if (process.env.NF_COMPOSER_SCREENSHOTS)
					await page.screenshot({
						path: `.narrafork/quote-${width}-${scheme}-after.png`,
						fullPage: true,
					});
				expect(await page.$("[data-quote-candidate]")).toBeNull();
				const chip = await measure('[data-composer-atom="quote"]');
				expect(chip.icon).toBe(button.icon);
			} finally {
				await close(page);
			}
		}, 15_000);
	}
}

for (const input of ["mouse", "touch"] as const)
	test(`${input}: text attachment previews stay above fullscreen and Escape closes only the preview`, async () => {
		const page = await open();
		try {
			if (input === "touch") {
				await page.setViewport({ width: 390, height: 844, hasTouch: true });
				await page.waitForFunction(() => (window as unknown as FixtureWindow).fixture?.ready());
			}
			await page.evaluate(() => (window as unknown as FixtureWindow).fixture.stageMixed());
			await settle(page);
			const before = await snapshot(page);
			await page.click("button:has(svg.tabler-icon-arrows-maximize)");
			await settle(page);
			const body = '[data-composer-atom="attachment"] button[aria-label="console.log"]';
			if (input === "mouse") {
				await page.click(body);
				expect(await page.$('pre[role="region"]')).toBeNull();
				await page.click(body, { clickCount: 2 });
			} else {
				const point = await page.$eval(body, (element) => {
					const rect = element.getBoundingClientRect();
					return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
				});
				await page.touchscreen.tap(point.x, point.y);
			}
			await page.waitForSelector('pre[role="region"]', { visible: true });
			expect(
				await page.$eval('pre[role="region"]', (preview) => {
					const rect = preview.getBoundingClientRect();
					return (
						document
							.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
							?.closest('pre[role="region"]') === preview
					);
				}),
			).toBe(true);
			expect(await page.$eval('pre[role="region"]', (preview) => preview.textContent)).toBe(
				"console output",
			);
			expect((await snapshot(page)).document).toEqual(before.document);
			if (process.env.NF_COMPOSER_SCREENSHOTS)
				await page.screenshot({
					path: `.narrafork/text-attachment-preview-fullscreen-${input}.png`,
					fullPage: true,
				});
			await page.keyboard.press("Escape");
			await page.waitForSelector('pre[role="region"]', { hidden: true });
			expect(await page.$('[aria-label="Compose message"]')).not.toBeNull();
			await page.keyboard.press("Escape");
			await settle(page);
			expect(await page.$('[aria-label="Compose message"]')).toBeNull();
		} finally {
			await close(page);
		}
	});
test("a quote chip click opens its full text; the jump is an explicit button", async () => {
	const page = await open();
	const text = "Intro **bold** line\n\n```ts\nconst answer = 42;\n```";
	try {
		await loadDocument(page, {
			version: 1,
			assets: [],
			paragraphs: [
				{
					children: [
						{ type: "text", text: "Ask " },
						{
							type: "quote",
							id: "q-detail",
							label: "Intro bold line",
							text,
							anchor: "m:message-source",
						},
					],
				},
			],
		});
		await page.click('[data-composer-atom="quote"] > button');
		await page.waitForSelector("[data-quote-detail-body]", { visible: true });
		const body = await page.$eval("[data-quote-detail-body]", (node) => ({
			text: node.textContent ?? "",
			bold: node.querySelector("strong")?.textContent,
			code: !!node.querySelector("pre, code"),
		}));
		expect(body.text).toContain("const answer = 42;");
		expect(body.bold).toBe("bold");
		expect(body.code).toBe(true);
		// Opening the detail neither jumped away nor touched the draft.
		expect(nodeCount((await snapshot(page)).document, "quote")).toBe(1);
		expect(
			await page.$eval(
				"[data-quote-detail-jump]",
				(button) => (button as HTMLButtonElement).disabled,
			),
		).toBe(false);
		await page.click("[data-quote-detail-jump]");
		await page.waitForSelector("[data-quote-detail-body]", { hidden: true });
		expect(nodeCount((await snapshot(page)).document, "quote")).toBe(1);
	} finally {
		await close(page);
	}
});
