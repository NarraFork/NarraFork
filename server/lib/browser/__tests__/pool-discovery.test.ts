import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import { canLaunchHeadedBrowser, findChromePath, systemBrowsers } from "../pool";

function createCachedChrome(cacheDir: string): string {
	const path = join(
		cacheDir,
		"chrome",
		"mac-arm64",
		"1.0.0",
		"Google Chrome for Testing.app",
		"Contents",
		"MacOS",
		"Google Chrome for Testing",
	);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, "");
	return path;
}

test("macOS discovers stable and preview app bundles with their matching profiles", () => {
	const home = "/Users/test";
	const browsers = systemBrowsers({
		platform: "darwin",
		home,
		which: (command) => (command === "google-chrome-canary" ? "/opt/chrome-canary" : null),
	});
	const byPath = new Map(browsers.map((browser) => [browser.path, browser]));
	const appPath = (app: string, binary: string) =>
		posix.join("/Applications", app, "Contents", "MacOS", binary);
	const support = posix.join(home, "Library", "Application Support");
	const stableChrome = appPath("Google Chrome.app", "Google Chrome");
	const canary = appPath("Google Chrome Canary.app", "Google Chrome Canary");
	const edgeBeta = appPath("Microsoft Edge Beta.app", "Microsoft Edge Beta");

	expect(byPath.get(stableChrome)).toEqual({
		path: stableChrome,
		userDataDir: posix.join(support, "Google", "Chrome"),
	});
	const chromium = appPath("Chromium.app", "Chromium");
	expect(byPath.get(chromium)).toEqual({ path: chromium });
	expect(byPath.get(canary)).toEqual({
		path: canary,
		userDataDir: posix.join(support, "Google", "Chrome Canary"),
		preview: true,
	});
	expect(byPath.get("/opt/chrome-canary")).toEqual({
		path: "/opt/chrome-canary",
		preview: true,
	});
	expect(byPath.get(edgeBeta)).toEqual({
		path: edgeBeta,
		userDataDir: posix.join(support, "Microsoft Edge Beta"),
		preview: true,
	});
	expect(
		byPath.has(
			posix.join(
				home,
				"Applications",
				"Google Chrome Dev.app",
				"Contents",
				"MacOS",
				"Google Chrome Dev",
			),
		),
	).toBe(true);
	expect(browsers.findIndex(({ path }) => path === stableChrome)).toBeLessThan(
		browsers.findIndex(({ path }) => path === canary),
	);
});

test("Windows discovers per-user channel installs and pairs their profiles", () => {
	const localAppData = "C:\\Users\\test\\AppData\\Local";
	const browsers = systemBrowsers({
		platform: "win32",
		home: "C:\\Users\\test",
		env: {
			PROGRAMFILES: "C:\\Program Files",
			"PROGRAMFILES(X86)": "C:\\Program Files (x86)",
			LOCALAPPDATA: localAppData,
		},
		which: (command) => (command === "chrome-canary.exe" ? "C:\\tools\\chrome-canary.exe" : null),
	});
	const canaryPath = win32.join(localAppData, "Google", "Chrome SxS", "Application", "chrome.exe");
	const canary = browsers.find(({ path }) => path === canaryPath);
	const edgeDevPath = win32.join(
		localAppData,
		"Microsoft",
		"Edge Dev",
		"Application",
		"msedge.exe",
	);

	expect(canary).toEqual({
		path: canaryPath,
		userDataDir: win32.join(localAppData, "Google", "Chrome SxS", "User Data"),
		preview: true,
	});
	expect(browsers.find(({ path }) => path === "C:\\tools\\chrome-canary.exe")).toEqual({
		path: "C:\\tools\\chrome-canary.exe",
		preview: true,
	});
	const chromiumPath = win32.join(localAppData, "Chromium", "Application", "chrome.exe");
	expect(browsers.find(({ path }) => path === chromiumPath)).toEqual({ path: chromiumPath });
	expect(browsers.some(({ path }) => path === edgeDevPath)).toBe(true);
	expect(
		browsers.some(
			({ path }) =>
				path === win32.join(localAppData, "Google", "Chrome Beta", "Application", "chrome.exe"),
		),
	).toBe(true);
});

test("Linux includes common channels, PATH commands, and channel profile locations", () => {
	const config = posix.join("/home/test", ".config");
	const browsers = systemBrowsers({
		platform: "linux",
		home: "/home/test",
		env: {},
		which: (command) =>
			command === "google-chrome-unstable"
				? "/opt/chrome-dev"
				: command === "microsoft-edge"
					? "/opt/edge"
					: null,
	});
	const byPath = new Map(browsers.map((browser) => [browser.path, browser]));

	expect(byPath.has("/usr/bin/google-chrome-beta")).toBe(true);
	expect(byPath.has("/opt/google/chrome-canary/google-chrome")).toBe(true);
	expect(byPath.get("/opt/google/chrome-canary/google-chrome")).toEqual({
		path: "/opt/google/chrome-canary/google-chrome",
		userDataDir: posix.join(config, "google-chrome-canary"),
		preview: true,
	});
	expect(byPath.get("/usr/bin/chromium")).toEqual({ path: "/usr/bin/chromium" });
	expect(byPath.get("/snap/bin/chromium")).toEqual({ path: "/snap/bin/chromium" });
	expect(byPath.get("/opt/chrome-dev")).toEqual({
		path: "/opt/chrome-dev",
		preview: true,
	});
	expect(byPath.get("/opt/edge")).toEqual({
		path: "/opt/edge",
	});
	expect(browsers.findIndex(({ path }) => path === "/opt/edge")).toBeLessThan(
		browsers.findIndex(({ path }) => path === "/usr/bin/google-chrome-beta"),
	);
});

test("explicit browser path and Puppeteer cache keep their discovery precedence", () => {
	const home = mkdtempSync(join(tmpdir(), "narrafork-browser-discovery-"));
	try {
		const explicitPath = join(home, "explicit-chrome");
		writeFileSync(explicitPath, "");
		const cacheDir = join(home, "puppeteer-cache");
		const cachedPath = createCachedChrome(cacheDir);
		const explicitEnv = {
			...process.env,
			PUPPETEER_EXECUTABLE_PATH: explicitPath,
			PUPPETEER_CACHE_DIR: cacheDir,
		};
		const cachedEnv: NodeJS.ProcessEnv = { ...process.env, PUPPETEER_CACHE_DIR: cacheDir };
		delete cachedEnv.PUPPETEER_EXECUTABLE_PATH;
		expect(findChromePath({ env: explicitEnv })).toBe(explicitPath);
		expect(findChromePath({ env: cachedEnv })).toBe(cachedPath);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("Puppeteer cache discovery honors the injected target platform", () => {
	const cacheDir = "C:\\browser-cache";
	const chromeDir = win32.join(cacheDir, "chrome");
	const platformDir = win32.join(chromeDir, "win64");
	const versionDir = win32.join(platformDir, "1.0.0");
	const cachedPath = win32.join(versionDir, "chrome.exe");
	const directories = new Map([
		[chromeDir, ["win64"]],
		[platformDir, ["1.0.0"]],
	]);

	expect(
		findChromePath({
			platform: "win32",
			home: "C:\\Users\\test",
			env: { PUPPETEER_CACHE_DIR: cacheDir },
			which: () => null,
			exists: (path) => path === chromeDir || path === cachedPath,
			readdir: (path) => directories.get(path) ?? [],
		}),
	).toBe(cachedPath);
});

test("stable system browsers win before previews, and Canary is used as a fallback", () => {
	const home = mkdtempSync(join(tmpdir(), "narrafork-browser-channel-order-"));
	const stablePath = join(home, "stable-chrome");
	const canaryPath = join(home, "chrome-canary");
	writeFileSync(stablePath, "");
	writeFileSync(canaryPath, "");
	let stableAvailable = true;
	try {
		const options = {
			platform: "darwin" as const,
			home,
			env: { PUPPETEER_CACHE_DIR: join(home, "empty-cache") },
			which: (command: string) => {
				if (command === "google-chrome" && stableAvailable) return stablePath;
				if (command === "google-chrome-canary") return canaryPath;
				return null;
			},
			exists: (path: string) => path === stablePath || path === canaryPath,
		};
		expect(findChromePath(options)).toBe(stablePath);
		stableAvailable = false;
		expect(findChromePath(options)).toBe(canaryPath);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("stable Flatpak browser wins before a system preview channel", () => {
	const home = mkdtempSync(join(tmpdir(), "narrafork-flatpak-discovery-"));
	try {
		const xdgDataHome = posix.join(home, ".local", "share");
		const flatpakPath = posix.join(
			xdgDataHome,
			"flatpak",
			"app",
			"com.google.Chrome",
			"current",
			"active",
			"files",
			"extra",
			"chrome",
		);
		const previewPath = "/opt/chrome-beta";
		const path = findChromePath({
			platform: "linux",
			home,
			env: {
				PUPPETEER_CACHE_DIR: join(home, "cache"),
				XDG_DATA_HOME: xdgDataHome,
			},
			which: (command) => (command === "google-chrome-beta" ? previewPath : null),
			exists: (candidate) => candidate === flatpakPath || candidate === previewPath,
		});

		expect(path).toBe(flatpakPath);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("headed browser environment treats macOS as native GUI and still guards Linux", () => {
	expect(canLaunchHeadedBrowser("darwin", {})).toBe(true);
	expect(canLaunchHeadedBrowser("win32", {})).toBe(true);
	expect(canLaunchHeadedBrowser("linux", {})).toBe(false);
	expect(canLaunchHeadedBrowser("linux", { DISPLAY: ":0" })).toBe(true);
	expect(canLaunchHeadedBrowser("linux", { WAYLAND_DISPLAY: "wayland-0" })).toBe(true);
});
