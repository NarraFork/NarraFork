import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import puppeteer, { type Browser, type Page } from "puppeteer-core";

// Keep native button activation, dnd-kit sensors, Mantine menus, focus traps and portals real.
const executablePath =
	process.env.NF_TEST_CHROMIUM_PATH ?? Bun.which("chromium") ?? Bun.which("google-chrome");
const stubs: Record<string, string> = {
	api: `let favorites = ["one", "two"];
		export const api = {
			fsBrowse: async path => ({path, sep:"/", entries:[
				{name:"src",path:"/repo/src",isDirectory:true},
				{name:"a.ts",path:"/repo/a.ts",isDirectory:false}
			]}),
			listFavoriteDirectories: async () => favorites.map(id => ({id, path:"/"+id})),
			reorderFavoriteDirectories: async ids => { favorites = ids; document.getElementById("root").dataset.saved = ids.join(); }
		};`,
	usePlatform: `export const usePlatform=()=>"linux", useFileSystemCapability=()=>({
		browse:{supported:true},mkdir:{supported:false},shortcuts:{supported:false}});`,
	useUserPreferences: `export const useUserPreferences=()=>({});`,
	"query-client": `export const reportMutationError = e => { throw e; };`,
	"use-nav-badges": `export const useNavBadges=()=>()=>({});`,
	useNavLayout: `export const NAV_DIVIDER_ID="divider";`,
	"react-router": `export const useNavigate=()=>({to})=>{document.getElementById("root").dataset.activated=to;};`,
};

let browser: Browser;
let page: Page;
let js: string;
let css: string;
beforeAll(async () => {
	if (!executablePath) throw new Error("Chromium unavailable; set NF_TEST_CHROMIUM_PATH");
	const bundle = await Bun.build({
		entrypoints: [new URL("../fixtures/frontend/sortable-keyboard.tsx", import.meta.url).pathname],
		target: "browser",
		format: "iife",
		define: { "process.env.NODE_ENV": '"production"' },
		plugins: [
			{
				name: "sortable-stubs",
				setup(builder) {
					builder.onResolve(
						{ filter: new RegExp(`/(${Object.keys(stubs).join("|")})$`) },
						({ path }) => ({
							path: path.slice(path.lastIndexOf("/") + 1),
							namespace: "stub",
						}),
					);
					builder.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({
						contents: stubs[path],
						loader: "js",
					}));
				},
			},
		],
	});
	if (!bundle.success) throw new Error(bundle.logs.join("\n"));
	js = await bundle.outputs.find((asset) => asset.path.endsWith(".js"))!.text();
	css = await bundle.outputs.find((asset) => asset.path.endsWith(".css"))!.text();
	browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox"] });
}, 30_000);
beforeEach(async () => {
	if (!browser) return;
	page = await browser.newPage();
	page.setDefaultTimeout(2500);
	await page.setContent('<div id="root"></div>');
	await page.addStyleTag({ content: css });
	await page.addScriptTag({ content: js });
	await page.waitForSelector("#browse");
});
afterEach(async () => {
	await page?.close();
});
afterAll(async () => {
	await browser?.close();
});

const result = () => page.evaluate(() => ({ ...document.getElementById("root")!.dataset }));
const focused = (selector: string) =>
	page.evaluate((s) => !!document.activeElement?.matches(s), selector);
const grip = '[aria-roledescription="sortable"]';
async function move(
	direction: "ArrowRight" | "ArrowDown",
	target: string,
	finish: "Escape" | "Enter",
) {
	// The sensor subscribes to document keydown on the next task. Wait for the live
	// region to confirm movement before dropping, not just a transform on the source.
	await page.keyboard.press(finish === "Escape" ? "Enter" : "Space", { delay: 20 });
	await page.waitForSelector(`${grip}[aria-pressed=true]:focus`);
	await page.keyboard.press(direction);
	await waitOver(target);
	await page.keyboard.press(finish);
	await page.waitForSelector(`${grip}[aria-pressed=true]`, { hidden: true });
}

async function waitOver(target: string) {
	await page.waitForFunction(
		(id) =>
			Array.from(document.querySelectorAll("[role=status]")).some((region) =>
				region.textContent?.endsWith(` ${id}.`),
			),
		{},
		target,
	);
}

test("pointer drag can start on the Spec label, not just the grip", async () => {
	const [from, to] = await page.$$eval("section button:not([aria-roledescription])", (buttons) =>
		buttons.map((button) => {
			const { x, y, width, height } = button.getBoundingClientRect();
			return { x: x + width / 2, y: y + height / 2 };
		}),
	);
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move(from.x + 8, from.y);
	await waitOver("spec://a");
	await page.mouse.move(to.x, to.y, { steps: 4 });
	await waitOver("spec://b");
	await page.mouse.up();
	expect(await result()).toEqual({ saved: "b,a" });
});

test("movable Spec tabs select on Enter and Space; only the grip reorders", async () => {
	await page.focus("section button");
	await page.keyboard.press("Enter");
	await page.keyboard.press("Space");
	expect(await result()).toEqual({ selected: "spec://aspec://a" });
	await page.keyboard.press("Tab");
	await move("ArrowRight", "spec://b", "Enter");
	expect(await result()).toEqual({ selected: "spec://aspec://a", saved: "b,a" });
});

test("toolbar expansion and activation are not drag gestures; Escape cancels only sorting", async () => {
	await page.click('[data-testid="narrator-toolbar-more"]');
	const expand = "[role=menu] button[aria-expanded]";
	await page.waitForSelector(expand);
	await page.focus(expand);
	await page.keyboard.press("Enter");
	expect(await page.$eval(expand, (el) => el.getAttribute("aria-expanded"))).toBe("true");
	await page.keyboard.press("Space");
	await page.focus(`[role=menu] ${grip}`);
	await move("ArrowDown", "filetree", "Escape");
	expect(await result()).toEqual({});
	expect(await focused(`[role=menu] ${grip}`)).toBe(true);
	await move("ArrowDown", "filetree", "Enter");
	expect(await result()).toEqual({ saved: "filetree,device" });
	await page.focus(`[role=menu] ${grip} + button`);
	await page.keyboard.press("Enter");
	expect((await result()).activated).toBe("filetree");
});

test("navigation menu uses distinct sort and navigation targets", async () => {
	await page.click("button[aria-label=more]");
	const handle = `[role=menu] ${grip}`;
	await page.waitForSelector(handle);
	await page.focus(handle);
	await move("ArrowDown", "messages", "Enter");
	await page.focus(`${handle} + button`);
	await page.keyboard.press("Space");
	expect(await result()).toEqual({ saved: "messages,projects", activated: "/projects" });
});

test("favorite drag retains focus, never activates the directory cursor or dismisses the modal", async () => {
	await page.click("#browse");
	const handle = `[role=dialog] ${grip}[aria-label=one]`;
	await page.waitForSelector(handle);
	await page.focus('[role="dialog"] [role="group"][tabindex="0"]');
	await page.keyboard.press("ArrowDown");
	await page.focus(handle);
	await move("ArrowDown", "two", "Escape");
	expect(await focused(handle)).toBe(true);
	expect(await result()).toEqual({});
	await move("ArrowDown", "two", "Enter");
	await page.waitForSelector("#root[data-saved]");
	await page.waitForFunction(
		() =>
			document.querySelector("[role=dialog] [aria-roledescription]")?.getAttribute("aria-label") ===
			"two",
	);
	expect(await result()).toEqual({ saved: "two,one" });
	expect(await focused(handle)).toBe(true);
	await page.keyboard.press("Escape");
	await page.waitForSelector("[role=dialog]", { hidden: true });
});

test("file menu returns to the invoking tree item after Escape or copy, not over rename", async () => {
	const row = '[role=treeitem][data-value="a.ts"]';
	await page.waitForSelector(row);
	await page.focus(row);
	for (const action of ["escape", "copy", "rename"]) {
		await page.keyboard.down("Shift");
		await page.keyboard.press("F10");
		await page.keyboard.up("Shift");
		await page.waitForSelector("[role=menu]:focus");
		await page.keyboard.press("ArrowDown");
		expect(await focused("[data-context-menu-item=copy]")).toBe(true);
		if (action === "rename") await page.focus("[data-context-menu-item=rename]");
		await page.keyboard.press(action === "escape" ? "Escape" : "Enter");
		await page.waitForSelector("[role=menu]", { hidden: true });
		if (action === "rename") await page.waitForSelector("[data-file-rename-input]:focus");
		else expect(await focused(row)).toBe(true);
	}
});
