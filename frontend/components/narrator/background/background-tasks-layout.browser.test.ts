import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import type * as Fixture from "./background-tasks-layout.browser-fixture";

// Real component, translations, Mantine CSS and Chromium layout. Only data,
// navigation and the unrelated detail viewers are stubbed. The viewer stub tests
// the header/detail event boundary, not ContentViewer's own rendering or clipboard.
// This suite owns an ephemeral static server, never a NarraFork server/database.
const executablePath =
	process.env.NF_TEST_CHROMIUM_PATH ??
	"/home/fulcrum/.cache/puppeteer/chrome/linux-146.0.7680.31/chrome-linux64/chrome";
let browser: Browser | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;
type FixtureWindow = Window & { fixture: typeof Fixture };
const stubs: Record<string, string> = {
	useBackgroundTaskList: `export const useBackgroundTaskList=()=>({tasks:window.backgroundTaskFixture.tasks,isLoading:false,hasNextPage:false,isFetchingNextPage:false,refresh:()=>window.backgroundTaskFixture.refreshes++});`,
	// The real hook's data source is a server read plus WS wiring; the panel's use
	// of it (sections, mixing, actions) is what this suite owns. Archive/restore
	// therefore move rows in the fixture, which re-renders the panel exactly as the
	// invalidated query would.
	useAskInPassingSessions: `
		import { useCallback, useState } from "react";
		const fixture = () => window.backgroundTaskFixture;
		export const useAskInPassingSessions = () => {
			const [, bump] = useState(0);
			const move = useCallback((from, to, id, patch) => {
				const f = fixture();
				const index = f[from].findIndex((session) => session.id === id);
				if (index < 0) return;
				const [session] = f[from].splice(index, 1);
				f[to].push({ ...session, ...patch });
				bump((version) => version + 1);
			}, []);
			const f = fixture();
			return {
				active: f.askActive.slice(),
				archived: f.askArchived.slice(),
				activeTruncated: f.askActiveTruncated,
				archivedTruncated: f.askArchivedTruncated,
				isLoading: false,
				refresh: () => {},
				busyIds: new Set(),
				archive: (id) => { fixture().archivedAsk.push(id); move("askActive", "askArchived", id, { status: "archived" }); },
				unarchive: (id) => { fixture().restoredAsk.push(id); move("askArchived", "askActive", id, { status: "idle", substatus: [] }); },
			};
		};`,
	usePlatform: `export const useNarratorSubagentsCapability=()=>({supported:true,background:true}); export const useNarratorBrowserSessionsCapability=()=>({supported:true});`,
	useTerminals: `export const useCanOpenTerminals=id=>id && window.backgroundTaskFixture.canCreate;`,
	useMobileDrawerHistory: `export const useMobileDrawerHistory=()=>{};`,
	"narrator-ws-manager": `const listeners=new Map(); window.messageTaskListener=()=>{for(const listener of [...listeners.values()])listener();}; export const narratorWSManager={addListener:(options,listener)=>{const handle={};listeners.set(handle,listener);return handle;},removeListener:(handle)=>{listeners.delete(handle);},onConnectionChange:()=>()=>{},onControlPlaneRecovery:()=>()=>{}};`,
	useNarratorActivity: `export const useNarratorActivity=ids=>new Map(ids.map(id=>[id,{tools:window.backgroundTaskFixture.activity[id]??[]}]));`,
	NarratorDockContext: `export const useNarratorDockContext=()=>({openSubagentPanel:id=>window.backgroundTaskFixture.opened.push(id)});`,
	"react-router": `export const useNavigate=()=>()=>{throw new Error('Unexpected routing outside dock')};`,
	api: `
		const create = (type, narratorId, data) => new Promise((resolve, reject) => {
			const fixture = window.backgroundTaskFixture;
			fixture.creates.push({type, narratorId, data});
			fixture.pendingCreate = (failure) => {
				fixture.pendingCreate = null;
				if (failure) reject(new Error(failure));
				else resolve({id:'created', alias:'created'});
			};
		});
		export const ApiError = Error;
		export const authorizedFetch = fetch;
		export const getToken = () => null;
		export const readFetchError = () => { throw new Error('Unexpected fetch'); };
		export const api = {
			cancelBackgroundTask: async (_parent, id) => window.backgroundTaskFixture.cancelled.push(id),
			getBackgroundTaskOutputTail: async (_narratorId, taskId) => ({tail:(window.backgroundTaskFixture.tasks.find((task)=>task.id===taskId) ?? window.backgroundTaskFixture.tasks[0]).output,live:true,truncated:false}),
			listAgentMessageTasks: async (_id, cursor) => {
				const f = window.messageTaskFixture;
				if (!f) return {tasks:[],nextCursor:null};
				f.reads.push(cursor);
				return cursor ? {tasks:f.older.map((t)=>({...t})),nextCursor:null} : {tasks:f.latest.map((t)=>({...t})),nextCursor:f.older.length ? 'older' : null};
			},
			listAgentSteps: async () => ({goals:[],steps:[],agents:[]}),
			createBackgroundTask: (id, data) => create('task', id, data),
			createBrowserSession: (id, data) => create('browser', id, data),
			listBrowserSessions: async () => { window.backgroundTaskFixture.browserReads++; return []; },
			getOptionalToolState: async () => ({loaded:true}),
		};`,
	ContentViewer: `export const ContentViewer=({content,bodyId})=><div style={{overflowWrap:'anywhere',whiteSpace:'pre-wrap'}}><pre data-output={bodyId} style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{content}</pre><button data-copy={bodyId} onClick={()=>window.backgroundTaskFixture.copied.push(content)}>Copy</button></div>;`,
	ToolCallInspector: `export const ToolCallInspector=({toolUseId,opened,onClose})=>opened?<div data-inspector={toolUseId}><button onClick={onClose}>Close inspector</button></div>:null;`,
};

beforeAll(async () => {
	if (!existsSync(executablePath)) throw new Error(`Chromium unavailable: ${executablePath}`);
	const bundle = await Bun.build({
		entrypoints: [
			fileURLToPath(new URL("./background-tasks-layout.browser-fixture.tsx", import.meta.url)),
		],
		target: "browser",
		format: "esm",
		define: { "process.env.NODE_ENV": '"production"' },
		plugins: [
			{
				name: "controlled-task-data-and-detail-viewers",
				setup(builder) {
					builder.onResolve(
						{
							filter:
								/(?:narrator-ws-manager|useBackgroundTaskList|useAskInPassingSessions|useNarratorActivity|usePlatform|useTerminals|useMobileDrawerHistory|NarratorDockContext|ToolCallInspector|ContentViewer|lib\/api|@tanstack\/react-router)$/,
						},
						(args) => ({ path: args.path, namespace: "task-fixture" }),
					);
					builder.onLoad({ filter: /.*/, namespace: "task-fixture" }, (args) => {
						const name = args.path.split("/").pop() as string;
						if (!stubs[name]) throw new Error(`Missing fixture stub: ${args.path}`);
						return { contents: stubs[name], loader: "jsx" };
					});
				},
			},
		],
	});
	if (!bundle.success) throw new Error(bundle.logs.join("\n"));
	const assets = new Map(bundle.outputs.map((output) => [`/${basename(output.path)}`, output]));
	const script = [...assets.keys()].find((path) => path.endsWith(".js"));
	const styles = [...assets.keys()].filter((path) => path.endsWith(".css"));
	if (!script || !styles.length) throw new Error("Production component/CSS bundle missing");
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/")
				return new Response(
					`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${styles.map((style) => `<link rel="stylesheet" href="${style}">`).join("")}<style>html,body{margin:0}</style></head><body><div id="root"></div><script type="module">window.fixture=await import(${JSON.stringify(script)});</script></body></html>`,
					{ headers: { "Content-Type": "text/html" } },
				);
			const asset = assets.get(path);
			return asset ? new Response(asset) : new Response("Not found", { status: 404 });
		},
	});
	browser = await puppeteer.launch({
		executablePath,
		headless: true,
		// Puppeteer assigns a separate profile. Windows Chrome needs the real OS
		// profile path for startup, not the temporary HOME from the Bun preload.
		env:
			process.platform === "win32" && process.env.NARRAFORK_ORIGINAL_HOME
				? { ...process.env, USERPROFILE: process.env.NARRAFORK_ORIGINAL_HOME }
				: process.env,
		args: ["--no-sandbox"],
		timeout: 15_000,
	});
}, 60_000);

afterAll(async () => {
	try {
		await browser?.close();
	} finally {
		server?.stop(true);
	}
});

// Clicks once the element's centre is really on screen and has stopped moving. A
// click inside a Collapse that is still opening can land on whatever sits under the
// clipped point, so wait until the point hits the element itself, twice in a row at
// the same place.
async function clickWhenHittable(page: Page, selector: string) {
	await page.waitForFunction(
		async (sel: string) => {
			const el = document.querySelector(sel);
			if (!el) return false;
			el.scrollIntoView({ block: "nearest" });
			const hitAt = () => {
				const r = el.getBoundingClientRect();
				if (!r.width || !r.height) return null;
				const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
				return hit && el.contains(hit) ? `${r.x},${r.y},${r.width},${r.height}` : null;
			};
			const before = hitAt();
			if (!before) return false;
			await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
			return hitAt() === before;
		},
		{ timeout: 10_000 },
		selector,
	);
	await page.click(selector);
}
async function settle(page: Page) {
	await page.evaluate(
		() =>
			new Promise<void>((resolve) =>
				requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
			),
	);
}
async function start(page: Page, language: string, panelWidth: number, chromeless: boolean) {
	await page.evaluate(
		({ language, panelWidth, chromeless }) =>
			(window as unknown as FixtureWindow).fixture.start(language, panelWidth, chromeless),
		{ language, panelWidth, chromeless },
	);
	await settle(page);
}

for (const language of ["en", "zh-CN"]) {
	test(`${language}: narrow mobile and desktop dock keep icons/actions sized and text readable`, async () => {
		if (!browser || !server) throw new Error("Fixture unavailable");
		const page = await browser.newPage();
		const errors: string[] = [];
		page.on("pageerror", (error) => errors.push(String(error)));
		try {
			await page.setViewport({ width: 1200, height: 844 });
			await page.goto(server.url.origin);
			await page.waitForFunction(() => !!(window as unknown as FixtureWindow).fixture);
			await start(page, language, 900, true);
			const baseline = await page.evaluate(() =>
				(window as unknown as FixtureWindow).fixture.snapshot(),
			);
			expect(baseline.rows.map((row) => row.summarySize)).toEqual([
				"14px",
				"13px",
				"14px",
				"14px",
				"13px",
			]);
			expect(baseline.rows.map((row) => row.separator)).toEqual([
				"0px",
				"1px",
				"1px",
				"1px",
				"1px",
			]);
			expect(baseline.rows[0].icons.map((icon) => icon.width)).toEqual([12, 14]);
			for (const row of baseline.rows) {
				expect(row.summaryTop).toBe(row.identityTop);
				expect(row.actionsRight).toBeCloseTo(row.headerRight, 0);
				for (const width of row.buttons) expect(width).toBeGreaterThanOrEqual(18);
			}
			for (const [viewport, panelWidth, chromeless] of [
				[390, 390, false],
				[320, 320, false],
				[240, 240, false],
				[1200, 260, true],
			] as const) {
				await page.setViewport({ width: viewport, height: 844 });
				await start(page, language, panelWidth, chromeless);
				const narrow = await page.evaluate(() =>
					(window as unknown as FixtureWindow).fixture.snapshot(),
				);
				expect(narrow.surfaceScrollWidth).toBeLessThanOrEqual(narrow.surfaceWidth);
				expect(narrow.documentScrollWidth).toBeLessThanOrEqual(narrow.documentWidth);
				for (const [index, row] of narrow.rows.entries()) {
					expect(row.text).toBe(baseline.rows[index].text);
					// Row 1 is a bare command: one ellipsized line, however long it is.
					if (index !== 1) expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
					expect(row.summaryBottom).toBeLessThanOrEqual(row.identityTop);
					// Buttons stay in the top right corner; the status reads after the kind.
					expect(row.actionsTop).toBe(row.summaryTop);
					expect(row.actionsRight).toBeCloseTo(row.headerRight, 0);
					expect(row.summaryBottom).toBeLessThanOrEqual(row.statusTop);
					expect(row.statusLeft).toBeGreaterThanOrEqual(row.identityRight);
					expect(row.separator).toBe(baseline.rows[index].separator);
					expect(row.buttons).toEqual(baseline.rows[index].buttons);
					for (const icon of row.icons) expect(icon.width).toBe(icon.expected);
					if (index === 2 || index === 3) expect(row.height).toBeGreaterThan(row.lineHeight * 2);
					// A description may wrap beside the buttons; a bare command never does.
					else if (index !== 0) expect(row.height).toBeLessThan(row.lineHeight * 1.5);
				}
			}
			expect(errors).toEqual([]);
		} finally {
			await page.close();
		}
	}, 30_000);
}

test("a bash row is its description plus one line of the command, laid out like a subagent row", async () => {
	if (!browser || !server) throw new Error("Fixture unavailable");
	const page = await browser.newPage();
	try {
		await page.setViewport({ width: 1200, height: 844 });
		await page.goto(server.url.origin);
		await page.waitForFunction(() => !!(window as unknown as FixtureWindow).fixture);
		const fixture = await page.evaluate(() => {
			const { command, commandDescription, unbrokenCommand, selectors } = (
				window as unknown as FixtureWindow
			).fixture;
			return { command, commandDescription, unbrokenCommand, selectors };
		});
		const row = (id: string) =>
			page.$eval(
				`[data-background-task="${id}"]`,
				(node, summarySelector) => {
					const title = node.querySelector<HTMLElement>(summarySelector);
					const line = node.querySelector<HTMLElement>("[data-bash-command-line]");
					const tool = node.querySelector<HTMLElement>("[data-activity-tool-row] p");
					if (!title) throw new Error("Missing row title");
					const type = (element: HTMLElement | null) => {
						if (!element) return null;
						const style = getComputedStyle(element);
						return [style.fontFamily, style.fontSize, style.fontWeight, style.color].join("|");
					};
					return {
						title: title.textContent,
						titleType: type(title),
						line: line?.textContent ?? null,
						lineType: type(line),
						toolType: type(tool),
						lineHeight: line ? Number.parseFloat(getComputedStyle(line).lineHeight) : 0,
						lineBox: line?.getBoundingClientRect().height ?? 0,
						clipped: line ? line.scrollWidth > line.clientWidth : false,
						lineIsTitle: !!line && line === title,
					};
				},
				fixture.selectors.summary,
			);
		for (const panelWidth of [900, 320]) {
			await start(page, "en", panelWidth, true);
			const agent = await row("agent");
			const described = await row("command");
			expect(described.title).toBe(fixture.commandDescription);
			expect(described.titleType).toBe(agent.titleType);
			expect(described.line).toBe(fixture.command);
			expect(described.lineType).toBe(agent.toolType);
			expect(described.clipped).toBe(true);
			expect(described.lineBox).toBeLessThan(described.lineHeight * 1.5);

			// Nobody described this one: the command takes the title's place, once and on one line.
			const bare = await row("unbroken");
			expect(bare.lineIsTitle).toBe(true);
			expect(bare.line).toBe(fixture.unbrokenCommand.slice(0, 400));
			expect(bare.clipped).toBe(true);
			expect(bare.lineBox).toBeLessThan(bare.lineHeight * 1.5);
		}

		// The command line opens the row, which then shows the whole command instead.
		await page.click('[data-background-task="command"] [data-bash-command-line]');
		await page.waitForSelector('[data-background-task="command"] [data-output*="input.command"]');
		expect((await row("command")).line).toBeNull();
		expect(
			await page.$eval(
				'[data-background-task="command"] [data-output*="input.command"]',
				(node) => node.textContent,
			),
		).toBe(fixture.command);
	} finally {
		await page.close();
	}
}, 30_000);

test("narrow headers retain expand, inspect, cancel, output interaction and subagent opening", async () => {
	if (!browser || !server) throw new Error("Fixture unavailable");
	const page = await browser.newPage();
	try {
		await page.setViewport({ width: 320, height: 844 });
		await page.goto(server.url.origin);
		await page.waitForFunction(() => !!(window as unknown as FixtureWindow).fixture);
		await start(page, "en", 320, false);
		const selectors = await page.evaluate(
			() => (window as unknown as FixtureWindow).fixture.selectors,
		);
		const headers = await page.$$(selectors.header);
		await headers[0].click();
		await page.waitForSelector('[data-output*="output.main"]');
		await headers[0].$eval("button:has(.tabler-icon-info-circle)", (button) =>
			(button as HTMLButtonElement).click(),
		);
		await page.waitForSelector('[data-inspector="tool-command"]');
		expect(await page.$('[data-output*="output.main"]')).not.toBeNull();
		await page.click("[data-inspector] button");
		await headers[0].$eval("button:has(.tabler-icon-x)", (button) =>
			(button as HTMLButtonElement).click(),
		);
		await settle(page);
		expect(await page.evaluate(() => window.backgroundTaskFixture.cancelled)).toEqual(["command"]);
		expect(await page.evaluate(() => window.backgroundTaskFixture.refreshes)).toBe(1);
		expect(await page.$('[data-output*="output.main"]')).not.toBeNull();
		const selected = await page.$eval('[data-output*="output.main"]', (output) => {
			const range = document.createRange();
			range.selectNodeContents(output);
			window.getSelection()?.removeAllRanges();
			window.getSelection()?.addRange(range);
			output.dispatchEvent(new MouseEvent("click", { bubbles: true }));
			return window.getSelection()?.toString() ?? "";
		});
		expect(selected).toBe(
			await page.evaluate(() => (window as unknown as FixtureWindow).fixture.output),
		);
		await page.$eval('[data-copy*="output.main"]', (button) =>
			(button as HTMLButtonElement).click(),
		);
		expect(await page.evaluate(() => window.backgroundTaskFixture.copied)).toEqual([selected]);
		expect(await page.$('[data-output*="output.main"]')).not.toBeNull();
		await headers[0].click();
		await page.waitForSelector('[data-output*="output.main"]', { hidden: true });
		await headers[2].click();
		await headers[2].$eval("button:has(.tabler-icon-external-link)", (button) =>
			(button as HTMLButtonElement).click(),
		);
		expect(await page.evaluate(() => window.backgroundTaskFixture.opened)).toEqual([
			"child",
			"child",
		]);
		expect(await page.evaluate(() => window.backgroundTaskFixture.beforeOpen)).toBe(2);
	} finally {
		await page.close();
	}
}, 15_000);

type MessageTaskFixtureWindow = Window & {
	messageTaskFixture?: {
		latest: Record<string, unknown>[];
		older: Record<string, unknown>[];
		reads: (string | null)[];
	};
	messageTaskListener?: () => void;
};

test("message tasks ride on their subagent row; the rest fold into one section below running work", async () => {
	if (!browser || !server) throw new Error("Fixture unavailable");
	const page = await browser.newPage();
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(String(error)));
	try {
		await page.goto(server.url.origin, { waitUntil: "networkidle0" });
		await page.waitForFunction(() => !!(window as unknown as FixtureWindow).fixture);
		await page.evaluate(() => {
			localStorage.clear();
			const base = { createdAt: "2026-01-01T00:00:00.000Z", textTruncated: false };
			(window as MessageTaskFixtureWindow).messageTaskFixture = {
				latest: [
					{
						...base,
						sourceMessageId: "to-child-open",
						direction: "sent",
						peerId: "child",
						text: "Port the parser\nKeep the old fixtures",
						receiptMessageId: null,
					},
					{
						...base,
						sourceMessageId: "from-parent",
						direction: "received",
						peerId: "sender-123",
						text: "\nCheck the fixtures\nThen report back",
						receiptMessageId: null,
					},
					{
						...base,
						sourceMessageId: "to-child-done",
						direction: "sent",
						peerId: "child",
						text: "Read the spec",
						receiptMessageId: "receipt-1",
					},
				],
				older: [
					{
						...base,
						sourceMessageId: "to-sibling",
						direction: "sent",
						peerId: "sibling-9",
						text: "Old sibling work",
						receiptMessageId: "receipt-0",
					},
				],
				reads: [],
			};
		});
		await start(page, "en", 420, true);
		await page.waitForSelector("[data-message-task-caption]");

		// The subagent's two tasks are one caption line on its row, folded: the
		// task still awaiting a receipt leads, the other is counted.
		const agentRow = '[data-background-task="agent"]';
		expect(await page.$$("[data-message-task-caption]")).toHaveLength(1);
		const caption = () =>
			page.$eval(`${agentRow} [data-message-task-caption]`, (n) => n.textContent);
		expect(await caption()).toBe("Sent taskPort the parser+1 moreAwaiting receipt");
		expect(await page.$(`${agentRow} [data-message-task-details]`)).toBeNull();
		// Receipt state is a dot and a word, never a badge.
		expect(await page.$$("[data-agent-message-tasks] .mantine-Badge-root")).toHaveLength(0);
		expect(await page.$$("[data-message-tasks] .mantine-Badge-root")).toHaveLength(0);

		// The caption unfolds the assignments without opening the subagent session.
		await page.click(`${agentRow} [data-message-task-caption]`);
		await page.waitForSelector(`${agentRow} [data-message-task-details]`);
		expect(await page.evaluate(() => window.backgroundTaskFixture.opened)).toEqual([]);
		const details = await page.$eval(
			`${agentRow} [data-message-task-details]`,
			(n) => n.textContent,
		);
		expect(details).toContain("Sent task");
		expect(details).toContain("Port the parser");
		expect(details).toContain("Read the spec");
		expect(details).toContain("to-child-open");
		expect(details).not.toContain("Send({resolve");

		// Everything else sits after the running rows, folded, with its open count.
		const order = await page.$$eval(
			"#surface [data-task-section], #surface [data-message-tasks]",
			(nodes) =>
				nodes.map((n) =>
					n.hasAttribute("data-message-tasks") ? "other" : n.getAttribute("data-task-section"),
				),
		);
		expect(order).toEqual(["running", "other", "finished"]);
		const header = () =>
			page.$eval("[data-message-tasks-toggle]", (n) => ({
				text: n.textContent,
				expanded: n.getAttribute("aria-expanded"),
			}));
		expect(await header()).toEqual({
			text: "Other message tasks · 11 awaiting receipt",
			expanded: "false",
		});
		expect(await page.$("[data-other-message-task]")).toBeNull();
		await clickWhenHittable(page, "[data-message-tasks-toggle]");
		await page.waitForSelector('[data-message-tasks-toggle][aria-expanded="true"]');
		const otherRow = '[data-other-message-task="from-parent"]';
		await page.waitForSelector(otherRow);
		const rowText = await page.$eval(otherRow, (n) => n.textContent);
		expect(rowText).toContain("From sender-123");
		expect(rowText).toContain("Check the fixtures");
		expect(rowText).not.toContain("Then report back");
		await clickWhenHittable(page, `${otherRow} button`);
		await page.waitForFunction(
			(sel: string) => document.querySelector(sel)?.textContent?.includes("Then report back"),
			{},
			otherRow,
		);

		// A mailbox hint refetches; receipts update in place on both surfaces.
		await page.evaluate(() => {
			const fixture = (window as MessageTaskFixtureWindow).messageTaskFixture;
			for (const task of fixture?.latest ?? []) {
				if (task.receiptMessageId === null) task.receiptMessageId = "receipt-new";
			}
			(window as MessageTaskFixtureWindow).messageTaskListener?.();
		});
		await page.waitForFunction(() =>
			document
				.querySelector("[data-message-task-caption]")
				?.textContent?.endsWith("Receipt recorded"),
		);
		expect((await header()).text).toBe("Other message tasks · 1");

		// Older pages come in through the section's own button.
		await clickWhenHittable(page, "[data-message-tasks-older]");
		await page.waitForSelector('[data-other-message-task="to-sibling"]');
		expect((await header()).text).toBe("Other message tasks · 2");

		// The search box narrows the other section too.
		await page.type("[data-background-task-search]", "sibling");
		await settle(page);
		expect(await page.$$eval("[data-other-message-task]", (nodes) => nodes.length)).toBe(1);

		// The fold is remembered.
		await start(page, "en", 420, true);
		await page.waitForSelector("[data-message-tasks-toggle]");
		expect((await header()).expanded).toBe("true");
		expect(errors).toEqual([]);
	} finally {
		await page.evaluate(() => {
			localStorage.clear();
			(window as MessageTaskFixtureWindow).messageTaskFixture = undefined;
		});
		await page.close();
	}
}, 20_000);

test("older message tasks stay reachable when every loaded task sits on a subagent row", async () => {
	if (!browser || !server) throw new Error("Fixture unavailable");
	const page = await browser.newPage();
	try {
		await page.goto(server.url.origin, { waitUntil: "networkidle0" });
		await page.waitForFunction(() => !!(window as unknown as FixtureWindow).fixture);
		await page.evaluate(() => {
			localStorage.clear();
			const base = { createdAt: "2026-01-01T00:00:00.000Z", textTruncated: false };
			(window as MessageTaskFixtureWindow).messageTaskFixture = {
				latest: [
					{
						...base,
						sourceMessageId: "to-child",
						direction: "sent",
						peerId: "child",
						text: "Port the parser",
						receiptMessageId: null,
					},
				],
				older: [
					{
						...base,
						sourceMessageId: "to-sibling",
						direction: "sent",
						peerId: "sibling-9",
						text: "Old sibling work",
						receiptMessageId: "receipt-0",
					},
				],
				reads: [],
			};
		});
		await start(page, "en", 420, true);
		await page.waitForSelector("[data-message-task-caption]");
		// No other-section header yet, but the next page is one click away.
		expect(await page.$("[data-message-tasks-toggle]")).toBeNull();
		await page.click("[data-message-tasks-older]");
		await page.waitForSelector("[data-message-tasks-toggle]");
		expect(
			await page.evaluate(() => (window as MessageTaskFixtureWindow).messageTaskFixture?.reads),
		).toEqual([null, "older"]);
		expect(await page.$("[data-message-tasks-older]")).toBeNull();
	} finally {
		await page.evaluate(() => {
			localStorage.clear();
			(window as MessageTaskFixtureWindow).messageTaskFixture = undefined;
		});
		await page.close();
	}
}, 15_000);

test("running and finished sections, icon kind filters, search, remembered collapse, and watches", async () => {
	if (!browser || !server) throw new Error("Fixture unavailable");
	const page = await browser.newPage();
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(String(error)));
	try {
		await page.setViewport({ width: 420, height: 844 });
		await page.goto(server.url.origin);
		await page.waitForFunction(() => !!(window as unknown as FixtureWindow).fixture);
		await page.evaluate(() => localStorage.clear());
		const open = async () => {
			await page.evaluate(() =>
				(window as unknown as FixtureWindow).fixture.start(
					"en",
					420,
					true,
					false,
					"tasks",
					"watch",
				),
			);
			await settle(page);
		};
		await open();
		// Rows in DOM order, each tagged with the section it sits under.
		const rows = () =>
			page.$$eval(
				"#surface [data-background-task], #surface [data-watch-task], #surface [data-task-section]",
				(nodes) => {
					let section = "";
					const out: string[] = [];
					for (const node of nodes) {
						const name = node.getAttribute("data-task-section");
						if (name) section = name;
						else
							out.push(
								`${section}:${node.getAttribute("data-background-task") ?? node.getAttribute("data-watch-task")}`,
							);
					}
					return out;
				},
			);
		// Default: running agent/service on top, the finished build below the divider, no watches.
		expect(await rows()).toEqual(["running:agent", "running:server", "finished:old-build"]);
		const sectionText = () =>
			page.$$eval("[data-task-section]", (nodes) => nodes.map((node) => node.textContent));
		expect(await sectionText()).toEqual(["Running · 2", "Finished · 1"]);
		// The agent row carries its recent tool calls and the watch observing it.
		expect(await page.$$eval("[data-agent-recent-tools] > *", (n) => n.length)).toBe(3);
		const attachments = await page.$$eval("[data-watch-attachment]", (nodes) =>
			nodes.map((node) => node.textContent),
		);
		expect(attachments).toHaveLength(2);
		expect(attachments[0]).toMatch(/Watched.*Deadline 10m · 7m(30|29)s left/);
		expect(attachments[1]).toMatch(/Watched.*ready on.*Deadline 5m/);

		const toggleKind = async (kind: string) => {
			await page.click(`[data-kind-filter="${kind}"]`);
			await settle(page);
		};
		const pressed = () =>
			page.$$eval("[data-kind-filter]", (nodes) =>
				nodes.map(
					(node) => `${node.getAttribute("data-kind-filter")}=${node.getAttribute("aria-pressed")}`,
				),
			);
		expect(await pressed()).toEqual(["agent=true", "bash=true", "watch=false"]);
		await toggleKind("watch");
		expect(await rows()).toEqual([
			"running:agent",
			"running:server",
			"running:watch-agent",
			"running:watch-bash",
			"finished:watch-terminal",
			"finished:old-build",
		]);
		const watchRows = await page.$$eval("[data-watch-task]", (nodes) =>
			nodes.map((node) => ({
				id: node.getAttribute("data-watch-task"),
				text: node.textContent,
				bashStyled: !!node.querySelector(".tabler-icon-terminal-2, code[class*=summary]"),
			})),
		);
		for (const row of watchRows) expect(row.bashStyled).toBe(false);
		expect(watchRows[0].text).toMatch(/Agent.*Fix the login token refresh.*watching.*Deadline 10m/);
		expect(watchRows[1].text).toMatch(/Bash.*server.*for ready on.*watching.*Deadline 5m/);
		expect(watchRows[2].text).toMatch(/Terminal.*tests.*for PASS.*deadline reached.*Deadline 30m/);
		expect(watchRows[2].text).not.toContain("left");
		expect(await page.$("[data-watch-output]")).toBeNull();
		await page.click('[data-watch-task="watch-terminal"] [data-watch-toggle]');
		expect(
			await page.$eval(
				'[data-watch-task="watch-terminal"] [data-watch-output]',
				(n) => n.textContent,
			),
		).toContain('Terminal watch timed out: "PASS" did not appear');
		expect(await page.$('[data-watch-task="watch-agent"] [data-watch-toggle]')).toBeNull();

		await toggleKind("bash");
		expect(await rows()).toEqual([
			"running:agent",
			"running:watch-agent",
			"running:watch-bash",
			"finished:watch-terminal",
		]);
		await page.type("[data-background-task-search]", "login");
		await settle(page);
		expect(await rows()).toEqual(["running:agent", "running:watch-agent"]);
		expect(await sectionText()).toEqual(["Running · 2", "Finished · 0"]);
		await page.type("[data-background-task-search]", " nomatch");
		await settle(page);
		expect(await rows()).toEqual([]);
		expect(await surfaceTextOf(page)).toContain("Nothing running");

		// Kind toggles and the finished section's collapse survive reopening the panel.
		await open();
		expect(await pressed()).toEqual(["agent=true", "bash=false", "watch=true"]);
		await toggleKind("bash");
		await page.click("[data-finished-toggle]");
		await settle(page);
		expect(await rows()).toEqual([
			"running:agent",
			"running:server",
			"running:watch-agent",
			"running:watch-bash",
		]);
		await open();
		expect(await page.$eval("[data-finished-toggle]", (n) => n.getAttribute("aria-expanded"))).toBe(
			"false",
		);
		expect(await rows()).not.toContain("finished:old-build");
		await page.click("[data-finished-toggle]");
		await settle(page);
		expect(await rows()).toContain("finished:old-build");
		expect(errors).toEqual([]);
	} finally {
		await page.evaluate(() => localStorage.clear());
		await page.close();
	}
}, 20_000);

function surfaceTextOf(page: Page) {
	return page.$eval("#surface", (surface) => surface.textContent ?? "");
}

/** Rows and section headings in DOM order, each row tagged with its section. */
function orderedRows(page: Page) {
	return page.$$eval(
		"#surface [data-background-task], #surface [data-watch-task], #surface [data-task-section], #surface [data-ask-in-passing-section], #surface [data-ask-in-passing]",
		(nodes) => {
			let section = "";
			const out: string[] = [];
			for (const node of nodes) {
				const named = node.getAttribute("data-task-section");
				if (named) {
					section = named;
					continue;
				}
				if (node.hasAttribute("data-ask-in-passing-section")) {
					section = "ask";
					continue;
				}
				const ask = node.getAttribute("data-ask-in-passing");
				if (ask) {
					out.push(`${section}:${ask}`);
					continue;
				}
				out.push(
					`${section}:${node.getAttribute("data-background-task") ?? node.getAttribute("data-watch-task")}`,
				);
			}
			return out;
		},
	);
}

test("ask-in-passing sessions keep their own section, open beside the chat, archive into the finished mix and restore back", async () => {
	if (!browser || !server) throw new Error("Fixture unavailable");
	const page = await browser.newPage();
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(String(error)));
	try {
		await page.setViewport({ width: 420, height: 844 });
		await page.goto(server.url.origin, { waitUntil: "networkidle0" });
		await page.waitForFunction(() => !!(window as unknown as FixtureWindow).fixture);
		await page.evaluate(() => localStorage.clear());
		const open = async () => {
			await page.evaluate(() =>
				(window as unknown as FixtureWindow).fixture.start("en", 420, true, false, "tasks", "ask"),
			);
			await settle(page);
		};
		await open();

		// Live asides sit above the divider, archived ones below it, and the
		// archived aside is newer than the finished build so it must come first.
		expect(await orderedRows(page)).toEqual([
			"running:running-agent",
			"ask:ask-live",
			"ask:ask-unread",
			"finished:ask-archived",
			"finished:finished-build",
		]);
		const sectionText = () =>
			page.$$eval("[data-task-section], [data-ask-in-passing-section]", (nodes) =>
				nodes.map((node) => node.textContent),
			);
		expect(await sectionText()).toEqual([
			"Running · 1",
			"Questions in passing · 2",
			"Finished · 2",
		]);
		const askRow = (id: string) => `[data-ask-in-passing="${id}"]`;
		expect(await page.$eval(askRow("ask-unread"), (node) => node.textContent)).toContain(
			"#ask-unre",
		);
		expect(await page.$eval(askRow("ask-unread"), (node) => node.textContent)).toContain("Done");

		// Opening never leaves the conversation: the dock panel is the host.
		await page.click(`${askRow("ask-live")} [data-ask-in-passing-summary]`);
		await settle(page);
		expect(await page.evaluate(() => window.backgroundTaskFixture.opened)).toEqual(["ask-live"]);
		expect(await page.evaluate(() => window.backgroundTaskFixture.beforeOpen)).toBe(1);

		// Archiving moves the row across the divider without opening it.
		await page.click(`${askRow("ask-live")} [data-ask-in-passing-archive]`);
		await settle(page);
		expect(await page.evaluate(() => window.backgroundTaskFixture.archivedAsk)).toEqual([
			"ask-live",
		]);
		expect(await page.evaluate(() => window.backgroundTaskFixture.opened)).toEqual(["ask-live"]);
		expect(await orderedRows(page)).toEqual([
			"running:running-agent",
			"ask:ask-unread",
			"finished:ask-archived",
			"finished:ask-live",
			"finished:finished-build",
		]);

		// Restoring puts it back above the divider.
		await page.click(`${askRow("ask-archived")} [data-ask-in-passing-unarchive]`);
		await settle(page);
		expect(await page.evaluate(() => window.backgroundTaskFixture.restoredAsk)).toEqual([
			"ask-archived",
		]);
		expect(await orderedRows(page)).toEqual([
			"running:running-agent",
			"ask:ask-unread",
			"ask:ask-archived",
			"finished:ask-live",
			"finished:finished-build",
		]);
		expect(await sectionText()).toEqual([
			"Running · 1",
			"Questions in passing · 2",
			"Finished · 2",
		]);

		// A truncated archived list keeps counting in "+" form and says so.
		await page.evaluate(() => {
			window.backgroundTaskFixture.askArchivedTruncated = true;
		});
		await page.click(`${askRow("ask-unread")} [data-ask-in-passing-archive]`);
		await settle(page);
		expect(await sectionText()).toEqual([
			"Running · 1",
			"Questions in passing · 1",
			"Finished · 3+",
		]);
		expect(await surfaceTextOf(page)).toContain("Showing the latest 2 only");
		expect(errors).toEqual([]);
	} finally {
		await page.evaluate(() => localStorage.clear());
		await page.close();
	}
}, 20_000);
async function openCreationForm(page: Page) {
	await page.click("#surface button:has(.tabler-icon-plus)");
	await page.waitForSelector("#surface form");
}

async function submitCreationForm(page: Page, count = 1) {
	await page.$eval(
		"#surface form",
		(form, times) => {
			for (let i = 0; i < times; i++) (form as HTMLFormElement).requestSubmit();
		},
		count,
	);
	await settle(page);
}

test("manual task and service creation keeps a failed draft, prevents double POST, and refreshes", async () => {
	if (!browser || !server) throw new Error("Fixture unavailable");
	const page = await browser.newPage();
	try {
		await page.setViewport({ width: 320, height: 844 });
		await page.goto(server.url.origin);
		await page.waitForFunction(() => !!(window as unknown as FixtureWindow).fixture);
		await start(page, "en", 320, false);
		expect(await page.$("#surface button:has(.tabler-icon-plus)")).toBeNull();
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.start("en", 320, false, true),
		);
		await page.waitForSelector("#surface button:has(.tabler-icon-plus)");
		await openCreationForm(page);
		await submitCreationForm(page);
		await page.waitForSelector("form textarea[aria-invalid=true]");
		expect(await page.evaluate(() => window.backgroundTaskFixture.creates)).toEqual([]);
		await page.select("form select", "service");
		await page.type("form textarea", "bun run dev");
		await page.type("form input:not([inputmode])", "Preview server");
		await submitCreationForm(page, 2);
		const create = {
			type: "task" as const,
			narratorId: "parent",
			data: { kind: "service", command: "bun run dev", title: "Preview server" },
		};
		expect(await page.evaluate(() => window.backgroundTaskFixture.creates)).toEqual([create]);
		await page.waitForSelector("form fieldset:disabled");
		await page.evaluate(() => window.backgroundTaskFixture.pendingCreate?.("Start refused"));
		await page.waitForFunction(() =>
			document.querySelector("form")?.textContent?.includes("Start refused"),
		);
		expect(await page.$eval("form textarea", (input) => input.value)).toBe("bun run dev");
		expect(await page.$eval("form input:not([inputmode])", (input) => input.value)).toBe(
			"Preview server",
		);
		expect(await page.evaluate(() => window.backgroundTaskFixture.refreshes)).toBe(0);
		await submitCreationForm(page);
		await page.evaluate(() => window.backgroundTaskFixture.pendingCreate?.());
		await page.waitForSelector("#surface form", { hidden: true });
		expect(await page.evaluate(() => window.backgroundTaskFixture.creates)).toEqual([
			create,
			create,
		]);
		expect(await page.evaluate(() => window.backgroundTaskFixture.refreshes)).toBe(1);
		await openCreationForm(page);
		expect(await page.$eval("form textarea", (input) => input.value)).toBe("");
		expect(await page.$eval("form select", (select) => select.value)).toBe("task");
		await page.type("form textarea", "bun run test");
		await page.type("form input[inputmode=numeric]", "120000");
		await submitCreationForm(page);
		await page.evaluate(() => window.backgroundTaskFixture.pendingCreate?.());
		await page.waitForSelector("#surface form", { hidden: true });
		expect(await page.evaluate(() => window.backgroundTaskFixture.creates.at(-1))).toEqual({
			type: "task",
			narratorId: "parent",
			data: { kind: "task", command: "bun run test", timeoutMs: 120000 },
		});
	} finally {
		await page.close();
	}
}, 20_000);

test("manual browser creation is write-only, validates URL and TTL, and reloads the existing list", async () => {
	if (!browser || !server) throw new Error("Fixture unavailable");
	const page = await browser.newPage();
	try {
		await page.setViewport({ width: 320, height: 844 });
		await page.goto(server.url.origin);
		await page.waitForFunction(() => !!(window as unknown as FixtureWindow).fixture);
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.start("zh-CN", 320, true, false, "browser"),
		);
		await page.waitForFunction(() => window.backgroundTaskFixture.browserReads === 1);
		expect(await page.$("#surface button:has(.tabler-icon-plus)")).toBeNull();
		await page.evaluate(() =>
			(window as unknown as FixtureWindow).fixture.start("zh-CN", 320, true, true, "browser"),
		);
		await page.waitForSelector("#surface button:has(.tabler-icon-plus)");
		await openCreationForm(page);
		await page.type("form input[type=url]", "file:///example.html");
		await page.type("form input[inputmode=numeric]", "999");
		await submitCreationForm(page);
		expect(await page.$$("form input[aria-invalid=true]")).toHaveLength(2);
		expect(await page.evaluate(() => window.backgroundTaskFixture.creates)).toEqual([]);
		await page.click("form input[type=url]", { clickCount: 3 });
		await page.type("form input[type=url]", "https://example.com/");
		await page.click("form input[inputmode=numeric]", { clickCount: 3 });
		await page.type("form input[inputmode=numeric]", "86400001");
		await submitCreationForm(page);
		expect(await page.$$("form input[aria-invalid=true]")).toHaveLength(1);
		await page.click("form input[inputmode=numeric]", { clickCount: 3 });
		await page.type("form input[inputmode=numeric]", "86400000");
		await submitCreationForm(page, 2);
		const create = {
			type: "browser" as const,
			narratorId: "parent",
			data: { url: "https://example.com/", ttlMs: 86400000 },
		};
		expect(await page.evaluate(() => window.backgroundTaskFixture.creates)).toEqual([create]);
		await page.evaluate(() => window.backgroundTaskFixture.pendingCreate?.("Browser unavailable"));
		await page.waitForFunction(() =>
			document.querySelector("form")?.textContent?.includes("Browser unavailable"),
		);
		expect(await page.$eval("form input[type=url]", (input) => input.value)).toBe(
			"https://example.com/",
		);
		expect(await page.$eval("form input[inputmode=numeric]", (input) => input.value)).toBe(
			"86400000",
		);
		const reads = await page.evaluate(() => window.backgroundTaskFixture.browserReads);
		await submitCreationForm(page);
		await page.evaluate(() => window.backgroundTaskFixture.pendingCreate?.());
		await page.waitForSelector("#surface form", { hidden: true });
		await page.waitForFunction(
			(before) => window.backgroundTaskFixture.browserReads > before,
			{},
			reads,
		);
		expect(await page.evaluate(() => window.backgroundTaskFixture.creates)).toEqual([
			create,
			create,
		]);
	} finally {
		await page.close();
	}
}, 20_000);
