// Puppeteer browser pool — singleton, lazy-initialized.
// Discovers Chrome/Edge via env var → Puppeteer cache → system paths and PATH.

import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import type { NoProxyRule } from "@shared/proxy-settings";
import type { Browser, BrowserContext, Page } from "puppeteer-core";
import { ValidationError } from "../errors";
import { logger } from "../logger";
import { getNoProxyRules } from "../net/proxy";
import { ambientNoProxy } from "../net/proxy-env";
import { getBrowserProxy, getWebFetchProxyForUrl } from "../web-fetch/proxy";
import { managedManualProxyBypassList } from "./manual-proxy";
import { closeTab } from "./tab-scope";
import { attachUserBrowser } from "./user-browser";

function safeLog(
	level: "info" | "warn",
	message: string,
	fields: Record<
		string,
		| number
		| boolean
		| "environment"
		| "system"
		| "cache"
		| "flatpak"
		| "launch"
		| "release"
		| undefined
	>,
) {
	try {
		const scalars = Object.fromEntries(
			Object.entries(fields).filter(
				([, value]) => value !== undefined && (typeof value !== "number" || Number.isFinite(value)),
			),
		);
		logger[level](message, scalars);
	} catch {}
}

interface PoolEntry {
	browser: Browser;
	/** 由我们启动、可以关闭；用户自己的浏览器只断开连接，绝不关闭。 */
	owned: boolean;
	/** 我们启动的有头浏览器自带的启动页，留给第一个会话使用。 */
	spareTab?: Page;
	/** 在用户浏览器里开的标签页，放手时一并关掉。 */
	userTabs: Set<Page>;
}

interface PoolOwner {
	version: 2;
	mainManagesSignals: boolean;
	browsers: Map<boolean, PoolEntry>;
	launching: Map<boolean, Promise<PoolEntry>>;
	preserveOnClose: boolean;
	closing: boolean;
	closingPromise: Promise<void> | null;
	hooksInstalled: boolean;
}
const OWNER = Symbol.for("narrafork.browser.pool");
const globals = globalThis as typeof globalThis & { [OWNER]?: PoolOwner };
const previous = globals[OWNER];
if (
	previous &&
	(previous.version !== 2 ||
		!(previous.browsers instanceof Map) ||
		!(previous.launching instanceof Map))
)
	throw new Error("Browser pool ownership cannot be recovered");
const owner: PoolOwner = previous ?? {
	version: 2,
	mainManagesSignals: false,
	browsers: new Map(),
	launching: new Map(),
	preserveOnClose: false,
	closing: false,
	closingPromise: null,
	hooksInstalled: false,
};
globals[OWNER] = owner;
const { browsers, launching } = owner;

/**
 * When true, closeBrowser() disconnects from Chrome instead of killing it, so the
 * Chrome process survives a seamless-update restart and the replacement process can
 * reconnect via wsEndpoint. Only set during planned-update handoff.
 */
// Preservation and the shared in-flight close promise live on the hot owner too.

const PAGE_TIMEOUT_MS = 30_000;
const LAUNCH_TIMEOUT_MS = 30_000;
export const DEFAULT_VIEWPORT = { width: 1280, height: 900 };
export const USER_AGENT =
	"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** Media resource types to block when we only need text content. */
const BLOCKED_RESOURCE_TYPES = new Set(["image", "media", "font", "stylesheet"]);

const PROXY_BYPASS_LIST = ["localhost", "*.localhost", "127.0.0.0/8", "[::1]", "0.0.0.0"];

/**
 * Chromium bypass entries for the configured no_proxy rules.
 *
 * The browser fetches through a proxy at the Chromium process/context level, so
 * it cannot consult the URL-level resolver. Only what Chromium's bypass list can
 * express is forwarded: wildcard host globs (`*.example.com`, `svc.corp`).
 * Regex rules and scheme/path patterns are skipped — Chromium has no
 * regular-expression syntax there — and the URL-resolved channels still honour
 * them.
 */
export function browserProxyBypassEntries(
	rules: readonly NoProxyRule[] = getNoProxyRules(),
): string[] {
	const entries: string[] = [];
	for (const rule of rules) {
		if (rule.enabled === false || rule.match !== "wildcard") continue;
		const pattern = rule.pattern.trim();
		if (!pattern || pattern.includes("://") || pattern.includes("/")) continue;
		entries.push(pattern);
	}
	return entries;
}

/** The full Chromium bypass list: built-in loopback entries plus configured rules. */
function proxyBypassList(): string[] {
	return [...PROXY_BYPASS_LIST, ...browserProxyBypassEntries()];
}

/**
 * Windows 上的 Edge 可能经兼容层重启自身，丢掉 Puppeteer 依赖的 stderr（DevTools 地址）与调试管道；
 * 其他 Chromium 会忽略这个开关。
 */
export const EDGE_NO_RELAUNCH_ARG = "--edge-skip-compat-layer-relaunch";

const LAUNCH_ARGS = ["--disable-dev-shm-usage", "--disable-extensions", EDGE_NO_RELAUNCH_ARG];
/** 容器里需要；桌面上只会多出一条「不受支持的命令行标志」提示栏。 */
const NO_SANDBOX_ARGS = ["--no-sandbox", "--disable-setuid-sandbox"];
/**
 * 全新 profile 会弹首次运行引导。首次运行与同步已由 Puppeteer 默认参数关掉，
 * 这里补上默认浏览器提示栏，以及 Edge 把 profile 静默登录到 Windows 账户。
 */
const HEADED_PROFILE_ARGS = ["--no-default-browser-check", "--disable-features=msImplicitSignin"];

function buildLaunchArgs(headless: boolean): string[] {
	const sandbox = headless || process.platform === "linux" ? NO_SANDBOX_ARGS : [];
	// 无头会话按 context 设代理，新会话无需打断旧会话就能用上新设置；
	// 有头窗口在默认 context 里，代理只能在启动时给。
	const proxy = headless ? undefined : getBrowserProxy();
	return [
		...LAUNCH_ARGS,
		...sandbox,
		...(proxy
			? [`--proxy-server=${proxy}`, `--proxy-bypass-list=${proxyBypassList().join(";")}`]
			: ["--no-proxy-server"]),
		...(headless ? ["--disable-gpu"] : HEADED_PROFILE_ARGS),
	];
}

export function browserContextProxyOptions(proxy: string | undefined) {
	return {
		// Explicit direct mode also overrides a proxy on a preserved old Chrome.
		proxyServer: proxy ?? "direct://",
		proxyBypassList: proxyBypassList(),
	};
}

/**
 * Find a Chrome/Chromium executable.
 *
 * Search order:
 * 1. PUPPETEER_EXECUTABLE_PATH env var
 * 2. Puppeteer cache: ~/.cache/puppeteer/chrome/
 * 3. Stable system Chrome/Chromium/Edge paths and command aliases on PATH
 * 4. Flatpak Chrome/Chromium installations
 * 5. Preview channels of system browsers
 */
export function findChromePath(options: BrowserPathDiscoveryOptions = {}): string | undefined {
	const platform = options.platform ?? process.platform;
	const home = options.home ?? homedir();
	const env = options.env ?? process.env;
	const exists = options.exists ?? existsSync;
	const readDirectory = options.readdir ?? ((path: string) => readdirSync(path, "utf8"));
	const joinPath = (...parts: string[]) =>
		platform === "win32" ? win32.join(...parts) : posix.join(...parts);

	// 1. Explicit env var
	const envPath = env.PUPPETEER_EXECUTABLE_PATH;
	if (envPath && exists(envPath)) {
		safeLog("info", "Using browser from env var", { source: "environment" });
		return envPath;
	}

	// 2. Scan Puppeteer cache
	const puppeteerCacheDir = env.PUPPETEER_CACHE_DIR ?? joinPath(home, ".cache", "puppeteer");
	const puppeteerPath = scanPuppeteerCache(puppeteerCacheDir, platform, exists, readDirectory);
	if (puppeteerPath) return puppeteerPath;

	const browsers = systemBrowsers({ platform, home, env, which: options.which });
	const findSystemBrowser = (preview: boolean) => {
		for (const browser of browsers) {
			if (Boolean(browser.preview) !== preview || !exists(browser.path)) continue;
			safeLog("info", "Found system browser", { source: "system" });
			return browser.path;
		}
		return undefined;
	};

	// 3. Prefer stable system browsers over any preview channel.
	const stablePath = findSystemBrowser(false);
	if (stablePath) return stablePath;

	// 4. Stable Flatpak Chrome/Chromium before falling back to preview channels.
	if (platform === "linux") {
		const flatpakPath = scanFlatpakChrome(home, env, exists);
		if (flatpakPath) return flatpakPath;
	}

	// 5. Beta/Dev/Canary are supported fallbacks when no stable browser is available.
	return findSystemBrowser(true);
}

/** Scan Puppeteer's cache directory for a Chrome executable. */
function scanPuppeteerCache(
	cacheDir: string,
	platform = process.platform,
	exists: (path: string) => boolean = existsSync,
	readDirectory: (path: string) => string[] = (path) => readdirSync(path, "utf8"),
): string | undefined {
	const joinPath = platform === "win32" ? win32.join : posix.join;
	const chromeDir = joinPath(cacheDir, "chrome");
	if (!exists(chromeDir)) return undefined;
	try {
		const platforms = readDirectory(chromeDir).sort().reverse();
		for (const platform of platforms) {
			const platformDir = joinPath(chromeDir, platform);
			try {
				const entries = readDirectory(platformDir);
				for (const entry of entries) {
					const candidates = [
						joinPath(platformDir, entry, "chrome.exe"),
						joinPath(platformDir, entry, "chrome"),
						joinPath(
							platformDir,
							entry,
							"Google Chrome for Testing.app",
							"Contents",
							"MacOS",
							"Google Chrome for Testing",
						),
					];
					for (const candidate of candidates) {
						if (exists(candidate)) {
							safeLog("info", "Found Chrome in Puppeteer cache", { source: "cache" });
							return candidate;
						}
					}
				}
			} catch {
				// Not a directory
			}
		}
	} catch {
		// Not readable
	}
	return undefined;
}

/** Scan Flatpak Chrome/Chromium installations. */
function scanFlatpakChrome(
	home = homedir(),
	env: NodeJS.ProcessEnv = process.env,
	exists: (path: string) => boolean = existsSync,
): string | undefined {
	const xdgDataHome = env.XDG_DATA_HOME ?? posix.join(home, ".local", "share");

	// Flatpak app IDs and their binary paths relative to <install-dir>/current/active/files/
	const flatpakApps = [
		{ id: "com.google.Chrome", binary: posix.join("extra", "chrome") },
		{ id: "org.chromium.Chromium", binary: posix.join("extra", "chromium") },
	];

	// Installation roots: user-level first, then system-wide
	const installRoots = [posix.join(xdgDataHome, "flatpak", "app"), "/var/lib/flatpak/app"];

	for (const root of installRoots) {
		for (const app of flatpakApps) {
			const candidate = posix.join(root, app.id, "current", "active", "files", app.binary);
			if (exists(candidate)) {
				safeLog("info", "Found Flatpak Chrome", { source: "flatpak" });
				return candidate;
			}
		}
	}

	return undefined;
}

/** 系统安装的浏览器；带 userDataDir 的是用户日常在用、有默认 profile 的那种。 */
export interface SystemBrowser {
	path: string;
	userDataDir?: string;
	/** Beta, Dev, or Canary candidate; used only after stable system browsers and Flatpak. */
	preview?: boolean;
}

export interface SystemBrowserDiscoveryOptions {
	platform?: NodeJS.Platform;
	home?: string;
	env?: NodeJS.ProcessEnv;
	which?: (command: string) => string | null | undefined;
}

export interface BrowserPathDiscoveryOptions extends SystemBrowserDiscoveryOptions {
	exists?: (path: string) => boolean;
	readdir?: (path: string) => string[];
}

/** Common Chrome/Chromium/Edge installations and command aliases by platform. */
export function systemBrowsers(options: SystemBrowserDiscoveryOptions = {}): SystemBrowser[] {
	const platform = options.platform ?? process.platform;
	const home = options.home ?? homedir();
	const env = options.env ?? process.env;
	const which = options.which ?? ((command: string) => Bun.which(command));
	const joinPath = (...parts: string[]) =>
		platform === "win32" ? win32.join(...parts) : posix.join(...parts);
	const candidates: SystemBrowser[] = [];
	const add = (paths: string[], commands: string[], userDataDir?: string, preview = false) => {
		const addCandidate = (path: string, profile?: string) =>
			candidates.push({
				path,
				...(profile !== undefined ? { userDataDir: profile } : {}),
				...(preview ? { preview: true } : {}),
			});
		for (const path of paths) addCandidate(path, userDataDir);
		for (const command of commands) {
			const path = which(command);
			if (path) addCandidate(path);
		}
	};

	switch (platform) {
		case "win32": {
			const programFiles = env.PROGRAMFILES ?? "C:\\Program Files";
			const programFilesX86 = env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)";
			const localAppData = env.LOCALAPPDATA ?? joinPath(home, "AppData", "Local");
			const roots = [...new Set([programFiles, programFilesX86, localAppData])];
			const addWindows = (
				vendor: string,
				installDir: string,
				binary: string,
				profileDir: string,
				commands: string[],
				preview = false,
			) =>
				add(
					roots.map((root) => joinPath(root, vendor, installDir, "Application", binary)),
					commands,
					joinPath(localAppData, vendor, profileDir, "User Data"),
					preview,
				);

			addWindows("Google", "Chrome", "chrome.exe", "Chrome", ["chrome.exe", "chrome"]);
			addWindows("Microsoft", "Edge", "msedge.exe", "Edge", ["msedge.exe", "msedge"]);
			add(
				roots.map((root) => joinPath(root, "Chromium", "Application", "chrome.exe")),
				["chromium.exe", "chromium"],
			);
			addWindows("Google", "Chrome Beta", "chrome.exe", "Chrome Beta", ["chrome-beta.exe"], true);
			addWindows("Microsoft", "Edge Beta", "msedge.exe", "Edge Beta", ["msedge-beta.exe"], true);
			addWindows("Google", "Chrome Dev", "chrome.exe", "Chrome Dev", ["chrome-dev.exe"], true);
			addWindows("Microsoft", "Edge Dev", "msedge.exe", "Edge Dev", ["msedge-dev.exe"], true);
			addWindows("Google", "Chrome SxS", "chrome.exe", "Chrome SxS", ["chrome-canary.exe"], true);
			addWindows("Microsoft", "Edge SxS", "msedge.exe", "Edge SxS", ["msedge-canary.exe"], true);
			break;
		}
		case "darwin": {
			const support = joinPath(home, "Library", "Application Support");
			const roots = ["/Applications", joinPath(home, "Applications")];
			const addMac = (
				app: string,
				binary: string,
				userDataDir: string,
				commands: string[],
				preview = false,
			) =>
				add(
					roots.map((root) => joinPath(root, app, "Contents", "MacOS", binary)),
					commands,
					userDataDir,
					preview,
				);

			addMac("Google Chrome.app", "Google Chrome", joinPath(support, "Google", "Chrome"), [
				"google-chrome",
				"google-chrome-stable",
			]);
			add(
				roots.map((root) => joinPath(root, "Chromium.app", "Contents", "MacOS", "Chromium")),
				["chromium"],
			);
			addMac("Microsoft Edge.app", "Microsoft Edge", joinPath(support, "Microsoft Edge"), [
				"microsoft-edge",
				"microsoft-edge-stable",
			]);
			addMac(
				"Google Chrome Beta.app",
				"Google Chrome Beta",
				joinPath(support, "Google", "Chrome Beta"),
				["google-chrome-beta"],
				true,
			);
			addMac(
				"Microsoft Edge Beta.app",
				"Microsoft Edge Beta",
				joinPath(support, "Microsoft Edge Beta"),
				["microsoft-edge-beta"],
				true,
			);
			addMac(
				"Google Chrome Dev.app",
				"Google Chrome Dev",
				joinPath(support, "Google", "Chrome Dev"),
				["google-chrome-dev"],
				true,
			);
			addMac(
				"Microsoft Edge Dev.app",
				"Microsoft Edge Dev",
				joinPath(support, "Microsoft Edge Dev"),
				["microsoft-edge-dev"],
				true,
			);
			addMac(
				"Google Chrome Canary.app",
				"Google Chrome Canary",
				joinPath(support, "Google", "Chrome Canary"),
				["google-chrome-canary"],
				true,
			);
			addMac(
				"Microsoft Edge Canary.app",
				"Microsoft Edge Canary",
				joinPath(support, "Microsoft Edge Canary"),
				["microsoft-edge-canary"],
				true,
			);
			break;
		}
		default: {
			const config = env.XDG_CONFIG_HOME ?? joinPath(home, ".config");
			const profile = (name: string) => joinPath(config, name);
			add(
				[
					"/usr/bin/google-chrome",
					"/usr/bin/google-chrome-stable",
					"/opt/google/chrome/google-chrome",
				],
				["google-chrome", "google-chrome-stable"],
				profile("google-chrome"),
			);
			add(
				["/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium"],
				["chromium", "chromium-browser"],
			);
			add(
				[
					"/usr/bin/microsoft-edge",
					"/usr/bin/microsoft-edge-stable",
					"/opt/microsoft/msedge/microsoft-edge",
				],
				["microsoft-edge", "microsoft-edge-stable"],
				profile("microsoft-edge"),
			);
			add(
				["/usr/bin/google-chrome-beta", "/opt/google/chrome-beta/google-chrome"],
				["google-chrome-beta"],
				profile("google-chrome-beta"),
				true,
			);
			add(
				["/usr/bin/microsoft-edge-beta", "/opt/microsoft/msedge-beta/microsoft-edge"],
				["microsoft-edge-beta"],
				profile("microsoft-edge-beta"),
				true,
			);
			add(
				[
					"/usr/bin/google-chrome-unstable",
					"/usr/bin/google-chrome-dev",
					"/opt/google/chrome-unstable/google-chrome",
					"/opt/google/chrome-dev/google-chrome",
				],
				["google-chrome-unstable", "google-chrome-dev"],
				profile("google-chrome-unstable"),
				true,
			);
			add(
				["/usr/bin/microsoft-edge-dev", "/opt/microsoft/msedge-dev/microsoft-edge"],
				["microsoft-edge-dev"],
				profile("microsoft-edge-dev"),
				true,
			);
			add(
				["/opt/google/chrome-canary/google-chrome"],
				["google-chrome-canary"],
				profile("google-chrome-canary"),
				true,
			);
			add(
				["/opt/microsoft/msedge-canary/microsoft-edge"],
				["microsoft-edge-canary"],
				profile("microsoft-edge-canary"),
				true,
			);
		}
	}

	const unique: SystemBrowser[] = [];
	const seen = new Set<string>();
	for (const candidate of candidates) {
		if (seen.has(candidate.path)) continue;
		seen.add(candidate.path);
		unique.push(candidate);
	}
	return unique;
}

export function canLaunchHeadedBrowser(
	platform: NodeJS.Platform,
	env: { DISPLAY?: string; WAYLAND_DISPLAY?: string },
): boolean {
	return (
		platform === "win32" || platform === "darwin" || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY)
	);
}

/** 只有装在系统标准位置的浏览器才有用户的默认 profile；Puppeteer 缓存或自定义路径里的没有。 */
function userDataDirOf(executablePath: string): string | undefined {
	return systemBrowsers().find(({ path }) => path === executablePath)?.userDataDir;
}

async function launchBrowser(headless: boolean): Promise<PoolEntry> {
	// Linux headed mode requires a display server; macOS uses the native WindowServer.
	if (
		!headless &&
		!canLaunchHeadedBrowser(process.platform, {
			DISPLAY: process.env.DISPLAY,
			WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY,
		})
	) {
		throw new Error(
			"Cannot launch headed browser: no DISPLAY or WAYLAND_DISPLAY environment variable found. " +
				"Headed mode requires a graphical environment (X11 or Wayland). " +
				"Use headless mode on servers.",
		);
	}

	const executablePath = findChromePath();
	// No Chrome found — throw a user-friendly error instead of letting
	// puppeteer-core emit the cryptic "executablePath or channel must be specified" message.
	if (!executablePath) {
		throw new Error(
			"Could not find Chrome/Chromium (Edge is also supported). " +
				"Please install Chrome or Edge, or run: bunx puppeteer browsers install chrome",
		);
	}

	// 有头会话优先进用户自己的浏览器：标签追加到用户窗口，登录态都是现成的。
	const userDataDir = headless ? undefined : userDataDirOf(executablePath);
	if (userDataDir) {
		const userBrowser = await attachUserBrowser(executablePath, userDataDir);
		if (userBrowser) {
			safeLog("info", "Attached to the user's own browser", { headless, owned: false });
			return { browser: userBrowser, owned: false, userTabs: new Set() };
		}
	}

	const puppeteer = await import("puppeteer-core");
	let browser: Browser;
	try {
		browser = await puppeteer.default.launch({
			headless,
			executablePath,
			args: buildLaunchArgs(headless),
			// 有头窗口是给人看的：去掉「受自动化软件控制」提示栏，行为与普通浏览器一致。
			ignoreDefaultArgs: headless ? false : ["--enable-automation"],
			timeout: LAUNCH_TIMEOUT_MS,
			// Take full control of Chrome's lifecycle. Puppeteer's default signal/exit
			// hooks kill Chrome when this process exits — which would defeat seamless-update
			// session persistence. NarraFork closes the browser explicitly in every normal
			// path (shutdown step, runtime cleanup, TTL) and deliberately keeps it alive
			// (disconnect, not close) only during a planned-update handoff.
			handleSIGINT: false,
			handleSIGTERM: false,
			handleSIGHUP: false,
		});
	} catch {
		safeLog("warn", "Browser found but launch failed", { headless, stage: "launch" });

		// Flatpak Chrome can't be launched directly — give a specific hint
		if (executablePath.includes("/flatpak/")) {
			throw new Error(
				"Chrome was found at a Flatpak path but cannot be launched directly. " +
					"Please install Chrome natively (deb/rpm), or run: " +
					"bunx puppeteer browsers install chrome",
			);
		}

		throw new Error(
			"Chrome/Edge was found but failed to launch. " +
				"Please reinstall Chrome or Edge, or run: bunx puppeteer browsers install chrome",
		);
	}

	// 有头窗口自带一个空白启动页：让第一个会话直接用它，窗口里就不会多出一个空标签。
	const [spareTab] = headless ? [] : await browser.pages().catch(() => []);
	safeLog("info", "Puppeteer browser launched", {
		pid: browser.process()?.pid,
		headless,
	});
	return { browser, owned: true, spareTab, userTabs: new Set() };
}

function getEntry(headless: boolean): Promise<PoolEntry> {
	if (owner.closing) return Promise.reject(new Error("Browser pool is closing"));
	const existing = browsers.get(headless);
	if (existing?.browser.connected) return Promise.resolve(existing);

	// Prevent concurrent launches for the same mode
	const pending = launching.get(headless);
	if (pending) return pending;

	const promise = launchBrowser(headless)
		.then((entry) => {
			browsers.set(headless, entry);
			return entry;
		})
		.finally(() => launching.delete(headless));
	launching.set(headless, promise);
	return promise;
}

/**
 * Get or launch a browser instance.
 * @param headless - true for headless mode (default), false for headed (GUI) mode.
 */
export async function getBrowser(headless = true): Promise<Browser> {
	const entry = await getEntry(headless);
	if (owner.closing) throw new Error("Browser pool is closing");
	return entry.browser;
}

export interface FetchPageOptions {
	/** Block images/fonts/media to speed up loading (default: false). */
	blockMedia?: boolean;
	/** Navigation timeout in ms (default: 30000). */
	timeout?: number;
	/** Wait condition (default: "domcontentloaded"). */
	waitUntil?: "load" | "domcontentloaded" | "networkidle0" | "networkidle2";
}

/**
 * Open a new page, navigate to `url`, and return the page.
 * Caller is responsible for calling `page.close()`.
 */
export async function fetchPage(url: string, options?: FetchPageOptions): Promise<Page> {
	const b = await getBrowser();
	// Resolve against the navigation target: a fresh context is created per fetch,
	// so no_proxy rules (wildcard and regex alike) can decide this context's proxy.
	const ctx = await b.createBrowserContext(browserContextProxyOptions(getWebFetchProxyForUrl(url)));
	let page: Page;
	try {
		page = await ctx.newPage();
	} catch (err) {
		await ctx.close().catch(() => {});
		throw err;
	}
	// WebFetch callers close the returned page; dispose its isolated context too.
	page.once("close", () => void ctx.close().catch(() => {}));

	try {
		await page.setViewport(DEFAULT_VIEWPORT);
		await page.setUserAgent(USER_AGENT);

		const timeout = options?.timeout ?? PAGE_TIMEOUT_MS;
		page.setDefaultNavigationTimeout(timeout);
		page.setDefaultTimeout(timeout);

		if (options?.blockMedia) {
			await page.setRequestInterception(true);
			page.on("request", (req) => {
				if (BLOCKED_RESOURCE_TYPES.has(req.resourceType())) {
					void req.abort();
				} else {
					void req.continue();
				}
			});
		}

		await page.goto(url, {
			waitUntil: options?.waitUntil ?? "domcontentloaded",
			timeout,
		});

		return page;
	} catch (err) {
		await ctx.close().catch(() => {});
		throw err;
	}
}

/** 浏览器会话所用的标签页。 */
export interface BrowserTab {
	context: BrowserContext;
	page: Page;
	/** 标签开在用户自己的浏览器里，而不是我们启动的窗口。 */
	inUserBrowser: boolean;
}

/**
 * 为浏览器会话开一个标签页。
 *
 * 无头会话各用一个隔离 context，cookie 互不相通。有头会话放进默认 context：一个窗口只属于一个
 * profile，隔离 context 的页面必然另开窗口，只有默认 context 能让所有标签并进同一个窗口。
 */
export async function openTab(headless = true, managedManual = false): Promise<BrowserTab> {
	let manualProxyOptions: { proxyServer: string; proxyBypassList?: string[] } | undefined;
	if (managedManual) {
		if (!headless)
			throw new ValidationError("Manual browser sessions require managed headless mode.");
		// Validate the entire context policy before acquiring a process or creating a tab.
		const proxy = getBrowserProxy();
		manualProxyOptions = proxy
			? {
					proxyServer: proxy,
					proxyBypassList: managedManualProxyBypassList(ambientNoProxy(), getNoProxyRules()),
				}
			: { proxyServer: "direct://" };
	}
	const entry = await getEntry(headless);
	if (headless) {
		if (managedManual && !entry.owned) {
			throw new ValidationError("Manual browser sessions require managed headless mode.");
		}
		const context = await entry.browser.createBrowserContext(
			manualProxyOptions ?? browserContextProxyOptions(getBrowserProxy()),
		);
		const page = await context.newPage().catch(async (error: unknown) => {
			await context.close().catch(() => {});
			throw error;
		});
		return { context, page, inUserBrowser: false };
	}
	const context = entry.browser.defaultBrowserContext();
	const spare = entry.spareTab;
	entry.spareTab = undefined;
	const page = spare && !spare.isClosed() ? spare : await context.newPage();
	if (!entry.owned) {
		entry.userTabs.add(page);
		page.once("close", () => entry.userTabs.delete(page));
	}
	return { context, page, inUserBrowser: !entry.owned };
}

/**
 * Toggle preserve-on-close mode. When enabled, closeBrowser() disconnects from Chrome
 * (keeping the process alive) instead of killing it. Used only during a planned-update
 * handoff so the replacement process can reconnect to the same Chrome instance.
 */
export function setBrowserPreserveMode(on: boolean): void {
	owner.preserveOnClose = on;
}

/**
 * Collect the CDP WebSocket endpoint for each currently connected browser instance.
 * Returns endpoints keyed by headless mode so the replacement process can reconnect.
 * 用户自己的浏览器不参与：重连要用户再点一次允许，而启动恢复会一直等着。
 */
export function getBrowserWsEndpoints(): { headless?: string; headed?: string } {
	const result: { headless?: string; headed?: string } = {};
	for (const [headless, { browser, owned }] of browsers) {
		if (!owned || !browser.connected) continue;
		try {
			const endpoint = browser.wsEndpoint();
			if (headless) result.headless = endpoint;
			else result.headed = endpoint;
		} catch {
			// A browser that cannot report its endpoint cannot be reconnected; skip it.
		}
	}
	return result;
}

/**
 * Reconnect to an existing Chrome instance via its CDP WebSocket endpoint and store it
 * in the pool so subsequent launch/session calls reuse the same instance.
 * 交接只记录我们启动的浏览器，所以重连得到的仍归我们所有。
 * @param headless - Which pool slot this instance occupies.
 * @param browserWSEndpoint - The CDP WebSocket URL captured before the previous process exited.
 */
export async function connectBrowser(
	headless: boolean,
	browserWSEndpoint: string,
): Promise<Browser> {
	if (owner.closing) throw new Error("Browser pool is closing");
	let pending = launching.get(headless);
	if (!pending) {
		pending = (async () => {
			const puppeteer = await import("puppeteer-core");
			const browser = await puppeteer.default.connect({
				browserWSEndpoint,
				defaultViewport: DEFAULT_VIEWPORT,
			});
			const entry: PoolEntry = { browser, owned: true, userTabs: new Set() };
			browsers.set(headless, entry);
			return entry;
		})().finally(() => launching.delete(headless));
		launching.set(headless, pending);
	}
	const entry = await pending;
	if (owner.closing) throw new Error("Browser pool is closing");
	safeLog("info", "Reconnected to preserved Chrome instance", { headless });
	return entry.browser;
}

/** Check whether browsers are running and connected. */
export function getBrowserStatus(): {
	headless: { running: boolean; connected: boolean };
	headed: { running: boolean; connected: boolean };
} {
	const h = browsers.get(true)?.browser;
	const d = browsers.get(false)?.browser;
	return {
		headless: h ? { running: true, connected: h.connected } : { running: false, connected: false },
		headed: d ? { running: true, connected: d.connected } : { running: false, connected: false },
	};
}

/**
 * 放开一个浏览器。用户自己的浏览器只关掉我们开的标签再断开（交接也不保留它们）；
 * 我们启动的浏览器在交接时断开、留给新进程，其余情况直接关闭。
 */
async function releaseEntry(headless: boolean, entry: PoolEntry, preserve: boolean): Promise<void> {
	const { browser } = entry;
	try {
		if (!entry.owned) {
			const context = browser.defaultBrowserContext();
			await Promise.all(
				[...entry.userTabs].map((page) => closeTab(context, page.target()).catch(() => {})),
			);
			await browser.disconnect();
			safeLog("info", "Disconnected from the user's browser", { headless });
		} else if (preserve) {
			await browser.disconnect();
			safeLog("info", "Puppeteer browser disconnected for update handoff", { headless });
		} else {
			await browser.close();
			safeLog("info", "Puppeteer browser closed", { headless });
		}
	} catch {
		safeLog("warn", "Failed to release browser", {
			headless,
			preserve,
			owned: entry.owned,
			stage: "release",
		});
	}
}

/**
 * Gracefully close all browsers (called on process exit).
 *
 * When preserve-on-close mode is active (planned-update handoff), the Chrome process is
 * left running and we only disconnect the CDP transport, so the replacement process can
 * reconnect to the same instance. In every other path the browser is fully closed.
 */
export function closeBrowser(): Promise<void> {
	if (owner.closingPromise) return owner.closingPromise;
	owner.closing = true;
	const preserve = owner.preserveOnClose;
	const entries = [...browsers];
	const released = new Set(entries.map(([, entry]) => entry));
	const pending = [...launching.values()];
	browsers.clear();
	const closing = entries.map(([headless, entry]) => releaseEntry(headless, entry, preserve));
	owner.closingPromise = Promise.all([
		...closing,
		(async () => {
			await Promise.allSettled(pending);
			const late = [...browsers].filter(([, entry]) => !released.has(entry));
			browsers.clear();
			await Promise.all(late.map(([headless, entry]) => releaseEntry(headless, entry, preserve)));
		})(),
	])
		.then(() => {})
		.finally(() => {
			owner.closing = false;
			owner.closingPromise = null;
		});
	return owner.closingPromise;
}

/** One-way: main owns signal order so a second pool chain cannot race handoff persistence. */
export function claimBrowserShutdownOwnership(): void {
	owner.mainManagesSignals = true;
}

// Standalone scripts retain signal cleanup. Main claims those signals; beforeExit remains a fallback.
if (!owner.hooksInstalled) {
	owner.hooksInstalled = true;
	const closeOnExit = () => {
		void import("./memory-job")
			.then(({ closeMemoryDiagnosticWorkers }) => closeMemoryDiagnosticWorkers())
			.then(() => closeBrowser())
			.catch(() => {});
	};
	const closeOnSignal = () => {
		if (!owner.mainManagesSignals) closeOnExit();
	};
	process.on("beforeExit", closeOnExit);
	process.on("SIGINT", closeOnSignal);
	process.on("SIGTERM", closeOnSignal);
}
