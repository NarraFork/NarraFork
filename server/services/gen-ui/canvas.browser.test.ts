import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { fileAppFrame } from "@frontend/components/gen-ui/browser-test-assets";
import { browserLaunchEnvironment } from "@frontend/components/gen-ui/test-fixtures";
import { parseUiMarkup } from "@shared/gen-ui-markup";
import {
	createIsolatedAppShell,
	createIsolatedHtmlPage,
	type PreviewShellOptions,
	type PreviewShellSource,
} from "@shared/gen-ui-preview-shell";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { compilePreview } from "./compiler";

const executablePath = process.env.BROWSER_EXECUTABLE || process.env.NF_TEST_CHROMIUM_PATH;
const browserTests = executablePath ? describe : describe.skip;

// Both layers are opaque. Like FilePreview, the harness only accepts the fixed
// relay as the source; a direct window.top.postMessage from the app is untrusted.
async function mount(page: Page, source: PreviewShellSource, options: PreviewShellOptions = {}) {
	const html = createIsolatedAppShell(
		source,
		{ colorScheme: "light", tokenCss: "" },
		"Failed",
		options,
	);
	return mountHtml(page, html, options);
}
async function mountHtml(page: Page, html: string, options: PreviewShellOptions = {}) {
	const nodes =
		options.mode === "markup"
			? parseUiMarkup(
					'<Stack><TextInput label="Local" bind="x"/><Text>{$x}</Text><Button onClick={submit("Confirm")}>Submit</Button><Button onClick={sendPrompt("Go")}>Send</Button></Stack>',
				).nodes
			: undefined;
	await page.evaluate(
		({ html, nodes }) => {
			const frame = document.createElement("iframe");
			frame.sandbox.add("allow-scripts");
			frame.style.cssText = "position:fixed;inset:0;width:100%;height:100%;border:0";
			frame.srcdoc = html;
			if (nodes)
				frame.onload = () =>
					frame.contentWindow?.postMessage({ type: "narrafork:ui-tree", nodes }, "*");
			const log = document.createElement("output");
			log.hidden = true;
			window.addEventListener("message", (event) => {
				if (event.source !== frame.contentWindow) return;
				const entry = document.createElement("div");
				entry.textContent = JSON.stringify(event.data);
				log.append(entry);
			});
			document.body.replaceChildren(frame, log);
		},
		{ html, nodes },
	);
	return fileAppFrame(page, "iframe");
}
const messages = (page: Page) =>
	page.$$eval("output div", (nodes) => nodes.map((node) => JSON.parse(node.textContent ?? "null")));

const fixture = `const {Form, FloatingForm} = globalThis.canvas;
export default function App() {
  return <main>
    <button id="local" onClick={event=>{ event.currentTarget.textContent="Local update"; canvas.sendPrompt("private"); }}>Local</button>
    <Form title="Choose a palette" fields={[{name:"color",label:"Palette",type:"select",options:["Blue","Green"],required:true},{name:"contrast",label:"High contrast",type:"checkbox"}]} />
    <FloatingForm title="How does it look?" action="sendPrompt" targetNarratorId="design"/>
  </main>;
}`;

browserTests("isolated Canvas actions", () => {
	let browser: Browser;
	let page: Page;
	let source: PreviewShellSource;
	beforeAll(async () => {
		const vendor = await Bun.build({
			entrypoints: [join(import.meta.dir, "../../../frontend/plugin-runtime/vendor.ts")],
			target: "browser",
			format: "iife",
			minify: true,
			define: { "process.env.NODE_ENV": '"production"' },
		});
		if (!vendor.success) throw new AggregateError(vendor.logs, "Runtime build failed");
		const bundle = await compilePreview(
			[{ path: "App.tsx", bytes: new TextEncoder().encode(fixture) }],
			new AbortController().signal,
		);
		const runtimeJs = vendor.outputs.find((file) => file.path.endsWith(".js"));
		const runtimeCss = vendor.outputs.find((file) => file.path.endsWith(".css"));
		if (!runtimeJs || !runtimeCss) throw new Error("Missing runtime");
		source = { ...bundle, runtimeJs: await runtimeJs.text(), runtimeCss: await runtimeCss.text() };
		browser = await puppeteer.launch({
			executablePath,
			headless: true,
			// Match the CI Chrome probe only for this in-memory fixture on hosted Linux.
			// The production capture service never runs user content with these flags.
			args:
				process.env.GITHUB_ACTIONS === "true" && process.platform === "linux"
					? ["--no-sandbox", "--disable-setuid-sandbox"]
					: [],
			env: browserLaunchEnvironment(),
		});
		page = await browser.newPage();
		page.setDefaultTimeout(5000);
	}, 30000);
	afterAll(async () => {
		await browser?.close();
	});
	test("the app and kit cannot replace the gesture port, replay clicks, or post direct actions", async () => {
		const attack = `(()=>{
		 const forged={type:"narrafork:canvas-action",action:"sendPrompt",value:"forged"};
		 const {port1,port2}=new MessageChannel();
		 parent.postMessage({type:"narrafork:canvas-port"},"*",[port2]);
		 port1.postMessage(forged);
		 parent.postMessage(forged,"*");
		 top.postMessage(forged,"*");
		})();`;
		const app = await mount(
			page,
			{
				runtimeCss: "",
				runtimeJs: attack + source.runtimeJs + ";globalThis.__nfKit=globalThis.__nfPluginRuntime;",
				js:
					attack +
					`
			canvas.sendPrompt("on load");
			const h=__nfKit.React.createElement;
			globalThis.__nfGenUiApp=()=>h("div",null,
			 h("label",{htmlFor:"synthetic"},"Forward a label click"),
			 h("button",{id:"synthetic",onClick:()=>canvas.sendPrompt("synthetic")},"Simulate"),
			 h("button",{id:"nested",onClick:()=>document.querySelector("#synthetic").click()},"Nested"),
			 h("button",{id:"timer",onClick:e=>{
			  const old=e.nativeEvent;
			  queueMicrotask(()=>canvas.sendPrompt("async"));
			  setTimeout(()=>{
			    Object.defineProperty(window,"event",{value:old,configurable:true});
			    canvas.sendPrompt("timer");
			    document.querySelector("#synthetic").dispatchEvent(old);
			    document.body.dataset.timer="done";
			  });
			 }},"Timer"),
			 h("div",{id:"other",onClick:()=>canvas.sendPrompt("not a button")},"Plain text"),
			 h("div",{role:"button",onClick:()=>canvas.sendPrompt("edited field")},h("input",{id:"edit"})),
			 h("button",{id:"disabled","aria-disabled":"true",onClick:()=>canvas.sendPrompt("disabled")},"Not available"),
			 h("button",{id:"real",onClick:()=>{canvas.sendPrompt("real");canvas.sendPrompt("again")}},"Send"));`,
			},
			{ kit: true },
		);
		await app.waitForSelector("#timer");
		// Chromium can mark the associated button's forwarded click as trusted
		// even though no physical input occurred. The relay must still ignore it.
		await app.$eval("label", (label) => label.click());
		await app.click("#nested");
		await app.click("#other");
		await app.click("#edit");
		await app.click("#disabled");
		await app.click("#timer");
		await app.waitForSelector('[data-timer="done"]');
		await app.focus("#real");
		await page.keyboard.press("Enter");
		await page.keyboard.press("Space");
		await page.waitForSelector("output div:nth-child(2)");
		const real = { type: "narrafork:canvas-action", action: "sendPrompt", value: "real" };
		expect(await messages(page)).toEqual([real, real]);
	}, 20000);
	test("compiled forms validate, answer or send, and keep a collapsed draft without posting", async () => {
		await page.setViewport({ width: 390, height: 844 });
		const app = await mount(page, source, { locale: "en" });
		await app.waitForSelector("textarea[name=feedback]");
		await app.click("main [role=form] button");
		await app.waitForFunction(() => document.body.textContent?.includes("This field is required"));
		await app.type("textarea[name=feedback]", "Looks good");
		await app.click('button[aria-expanded="true"]');
		expect(await app.$("textarea[name=feedback]")).toBeNull();
		await app.click('button[aria-expanded="false"]');
		expect(await app.$eval("textarea", (el) => el.value)).toBe("Looks good");
		expect(await messages(page)).toEqual([]);
		await app.click(".nf-canvas-float button:not([aria-expanded])");
		await page.waitForSelector("output div");
		await app.click('main input[placeholder="Palette"]');
		await app.waitForSelector('[role=option][value="Blue"]');
		expect(await app.$eval("main", (el) => el.textContent)).not.toContain("This field is required");
		await app.click('[role=option][value="Blue"]');
		await app.click('[name="contrast"]');
		await app.click("main [role=form] button");
		await page.waitForSelector("output div:nth-child(2)");
		expect(await messages(page)).toEqual([
			{
				type: "narrafork:canvas-action",
				action: "sendPrompt",
				targetNarratorId: "design",
				value: "Feedback: Looks good",
			},
			{
				type: "narrafork:canvas-action",
				action: "submit",
				fields: { color: "Blue", contrast: true },
				message: "",
				value: "Submit answer",
			},
		]);
		expect(await app.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
	}, 20000);
	test("a project kit without Mantine can use the built-in form to fill a draft on touch", async () => {
		await page.setViewport({ width: 390, height: 844, hasTouch: true });
		const app = await mount(
			page,
			{
				runtimeCss: "",
				runtimeJs: source.runtimeJs + ";globalThis.__nfKit=globalThis.__nfPluginRuntime;",
				js: `globalThis.__nfGenUiApp = () => __nfKit.React.createElement(canvas.Form, {
				action:"fillPrompt", fields:[{name:"note", label:"Note", required:true}]
			});`,
			},
			{ kit: true, locale: "zh-CN" },
		);
		await app.waitForSelector("input");
		await app.type("input", "Try the teal palette");
		expect(await app.$eval("button", (button) => button.innerText)).toBe("填入输入框");
		await app.tap("button");
		await page.waitForSelector("output div");
		expect(await messages(page)).toEqual([
			{
				type: "narrafork:canvas-action",
				action: "fillPrompt",
				value: "Note: Try the teal palette",
			},
		]);
	}, 20000);
	test("live data follows its query, survives a reconnect and is unavailable in a saved copy", async () => {
		const app = {
			runtimeCss: "",
			runtimeJs: source.runtimeJs + ";globalThis.__nfKit=globalThis.__nfPluginRuntime;",
			js: `const {createElement:h, useState} = __nfKit.React;
			globalThis.__nfGenUiApp = () => {
				const [id, setId] = useState("a");
				const [once, setOnce] = useState("");
				const {status, data, error} = canvas.useData("narrators.graph", {id});
				const waiting = canvas.useData(null);
				const invalid = canvas.useData("narrators.graph", {text: "x".repeat(5000)});
				return h("main", null,
					h("output", null, [id, status, data, error, waiting.status, invalid.error, typeof RTCPeerConnection].join("|")),
					h("button", {id:"switch", onClick: () => setId("b")}, "Switch"),
					h("button", {id:"read", onClick: () => canvas.read("projects.list").then(setOnce, error => setOnce("refused: " + error.message))}, "Read"),
					h("p", null, once));
			};`,
		};
		const push = (frame: object) =>
			page.evaluate(
				(message) => document.querySelector("iframe")?.contentWindow?.postMessage(message, "*"),
				{ type: "narrafork:canvas-data", ...frame },
			);
		const shell = await mount(page, app, { kit: true });
		const shows = (text: string) =>
			shell.waitForFunction(
				(expected) => document.querySelector("output")?.textContent === expected,
				{},
				text,
			);
		await shows("a|loading|||loading|invalid|undefined");
		await page.waitForSelector("output div");
		const open = { type: "narrafork:canvas-data", op: "open" };
		expect(await messages(page)).toEqual([
			{ ...open, id: 1, query: "narrators.graph", input: { id: "a" }, live: true },
		]);
		await push({ id: 1, status: "live", data: "first" });
		await shows("a|live|first||loading|invalid|undefined");
		await push({ id: 1, status: "reconnecting" });
		await shows("a|reconnecting|first||loading|invalid|undefined");
		await shell.click("#switch");
		await shows("b|loading|||loading|invalid|undefined");
		await push({ id: 1, status: "live", data: "late" });
		await push({ id: 2, status: "error", code: "denied" });
		await shows("b|error||denied|loading|invalid|undefined");
		await shell.click("#read");
		await page.waitForSelector("output div:nth-child(4)");
		expect((await messages(page)).slice(1)).toEqual([
			{ type: "narrafork:canvas-data", op: "close", id: 1 },
			{ ...open, id: 2, query: "narrators.graph", input: { id: "b" }, live: true },
			{ ...open, id: 3, query: "projects.list", input: {}, live: false },
		]);
		await push({ id: 3, status: "error", code: "failed" });
		await shell.waitForFunction(
			() => document.querySelector("p")?.textContent === "refused: failed",
		);

		const saved = await mount(page, app, { kit: true, interactive: false });
		await saved.waitForFunction(
			() => document.querySelector("output")?.textContent?.startsWith("a|unavailable") === true,
		);
		expect(await messages(page)).toEqual([]);
	}, 20000);
	test("session rows share one query, look like the tasks panel and act on a click", async () => {
		await page.setViewport({ width: 900, height: 600 });
		const app = {
			...source,
			js: `const {createElement:h, useState} = __nfPluginRuntime.React;
			globalThis.__nfGenUiApp = () => {
				const [ids, setIds] = useState(["a", "b"]);
				return h("main", null, ids.map(id => h(canvas.Agent, {key:id, id, title:"Session " + id})),
					h("button", {id:"fewer", onClick: () => setIds(["a"])}, "Fewer"));
			};`,
		};
		const push = (frame: object) =>
			page.evaluate(
				(message) => document.querySelector("iframe")?.contentWindow?.postMessage(message, "*"),
				{ type: "narrafork:canvas-data", ...frame },
			);
		const shell = await mount(page, app, { locale: "en" });
		await page.waitForSelector("output div");
		const open = {
			type: "narrafork:canvas-data",
			op: "open",
			query: "narrators.get",
			live: true,
		};
		expect(await messages(page)).toEqual([
			{ ...open, id: 1, input: { ids: ["a", "b"], recentTools: true } },
		]);
		const rows = () =>
			shell.$$eval("main > .mantine-Paper-root", (nodes) =>
				nodes.map((node) => (node as HTMLElement).innerText.split(/\s*\n\s*/).filter(Boolean)),
			);
		expect(await rows()).toEqual([
			["Agent", "Session a"],
			["Agent", "Session b"],
		]);
		const tool = { toolUseId: "1", toolName: "Bash", status: "running" };
		const items = [
			{
				id: "a",
				title: "Fix the terminal",
				status: "working",
				substatus: [],
				recentTools: [{ ...tool, inputSummary: { command: "bun test" } }],
			},
		];
		await push({ id: 1, status: "live", data: { items } });
		await shell.waitForSelector("[data-agent-recent-tools]");
		expect(await rows()).toEqual([
			["Agent", "Fix the terminal", "RUNNING", "Bashbun test"],
			["Agent", "Session b", "CANNOT READ THIS SESSION"],
		]);
		// A failed read is retried by the host. What was last known stays on screen.
		await push({ id: 1, status: "error", code: "failed" });
		await shell.click("[data-canvas-agent=a] [role=button] > p");
		await shell.click('[data-canvas-agent=a] [title="Stop this turn"]');
		await shell.click("#fewer");
		await page.waitForSelector("output div:nth-child(5)");
		expect((await messages(page)).slice(1)).toEqual([
			{ type: "narrafork:canvas-action", action: "openNarrator", value: "a" },
			{
				type: "narrafork:canvas-action",
				action: "run",
				value: "narrators.interrupt",
				input: { id: "a" },
			},
			{ type: "narrafork:canvas-data", op: "close", id: 1 },
			{ ...open, id: 2, input: { ids: ["a"], recentTools: true } },
		]);

		const saved = await mount(page, app, { interactive: false });
		await saved.waitForSelector("main");
		expect(await saved.$eval("main", (node) => node.textContent)).toContain("Session a");
		expect(await saved.$$("main [role=button]")).toEqual([]);
		expect(await messages(page)).toEqual([]);

		const kit = {
			runtimeCss: "",
			runtimeJs: `${source.runtimeJs};globalThis.__nfKit=globalThis.__nfPluginRuntime;`,
			js: app.js,
		};
		const plain = await mount(page, kit, { kit: true });
		await page.waitForSelector("output div");
		await push({ id: 1, status: "live", data: { items } });
		await plain.waitForFunction(() =>
			document.querySelector("main")?.innerText.includes("Bash bun test"),
		);
	}, 20000);
	test("public and inspection shells keep local interactions but not session controls", async () => {
		for (const options of [{ interactive: false }, { inspection: true }]) {
			const app = await mount(page, source, options);
			await app.waitForSelector("#local");
			await app.click("#local");
			expect(await app.$eval("body", (el) => el.innerText)).toBe("Local update");
			expect(await messages(page)).toEqual([]);
		}
		const markup = await mount(page, source, { interactive: false, mode: "markup" });
		await markup.waitForSelector("input");
		await markup.type("input", "local");
		await markup.waitForFunction(() => document.body.innerText.includes("local"));
		expect(await markup.$("button")).toBeNull();
		expect(await messages(page)).toEqual([]);
	}, 20000);
	test("an HTML page runs offline, scrolls its own links and never leaves", async () => {
		const app = await mountHtml(
			page,
			createIsolatedHtmlPage(`<!doctype html><title>x</title>
<script>const blocked = [];
addEventListener("securitypolicyviolation", event => { blocked.push(event.effectiveDirective); document.querySelector("#state").textContent = blocked.sort().join(); });</script>
<a id="toc" href="#end">End</a><a id="out" href="https://example.com/leave">Out</a>
<p id="state"></p><div style="height:5000px"></div><h2 id="end">End</h2>
<script>new Image().src = "https://example.com/pixel.png"; fetch("https://example.com/data").catch(() => {});</script>`),
		);
		await app.waitForFunction(
			() => document.querySelector("#state")?.textContent === "connect-src,img-src",
		);
		expect(await app.evaluate(() => document.compatMode)).toBe("CSS1Compat");
		await app.click("#out");
		await app.click("#toc");
		await app.waitForFunction(() => window.scrollY > 1000);
		expect(await messages(page)).toEqual([]);
	}, 20000);
});
