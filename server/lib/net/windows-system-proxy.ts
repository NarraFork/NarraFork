import { IS_WINDOWS } from "../platform";

const INTERNET_SETTINGS_KEY =
	"HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const REG_QUERY_TIMEOUT_MS = 1_500;
const REG_QUERY_MAX_BYTES = 64 * 1024;
const CACHE_TTL_MS = 2_000;

export interface WindowsSystemProxyConfig {
	/** Fallback proxy URL when `ProxyServer` is a single `host:port` (applies to HTTP and HTTPS). */
	all?: string;
	/** Protocol-specific proxy URL for `http:` / `ws:` targets. */
	http?: string;
	/** Protocol-specific proxy URL for `https:` / `wss:` targets. */
	https?: string;
	/** Parsed `ProxyOverride` entries (trimmed, lowercase). */
	bypass: string[];
}

type WindowsProxyRegistryReader = () => Promise<string | null>;

let cachedConfig: WindowsSystemProxyConfig | undefined;
let cacheCheckedAt = 0;
let cacheLoaded = false;
let inFlightRefresh: Promise<WindowsSystemProxyConfig | undefined> | null = null;

let isWindowsOverride: boolean | undefined;
let registryReaderOverride: WindowsProxyRegistryReader | undefined;

function isWindowsPlatform(): boolean {
	return isWindowsOverride ?? IS_WINDOWS;
}

function normalizeProxyEndpoint(raw: string | undefined): string | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
	try {
		const parsed = new URL(candidate);
		if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
			return undefined;
		}
		return candidate;
	} catch {
		return undefined;
	}
}

/** 解析 `ProxyServer`：`host:port` 或 `http=…;https=…`；仅支持 HTTP(S) 代理。 */
export function parseWindowsProxyServer(
	raw: string | undefined,
): Omit<WindowsSystemProxyConfig, "bypass"> | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	if (!trimmed.includes("=")) {
		const all = normalizeProxyEndpoint(trimmed);
		return all ? { all } : undefined;
	}
	const entries = new Map<string, string>();
	for (const part of trimmed.split(";")) {
		const separator = part.indexOf("=");
		if (separator <= 0) continue;
		entries.set(part.slice(0, separator).trim().toLowerCase(), part.slice(separator + 1).trim());
	}
	const http = normalizeProxyEndpoint(entries.get("http"));
	const https = normalizeProxyEndpoint(entries.get("https"));
	if (!http && !https) return undefined;
	return {
		...(http ? { http } : {}),
		...(https ? { https } : {}),
	};
}

/** 解析 WinINET `ProxyOverride`（分号分隔的绕过列表）。 */
export function parseWindowsProxyOverride(raw: string | undefined): string[] {
	if (!raw) return [];
	return raw
		.split(";")
		.map((entry) => entry.trim().toLowerCase())
		.filter(Boolean);
}

/** 解析 `reg query` 的 Internet Settings 输出，只接受启用的 HTTP(S) 代理，并保留 `ProxyOverride`。 */
export function parseWindowsSystemProxyRegistry(
	output: string,
): WindowsSystemProxyConfig | undefined {
	const normalized = output.replace(/\r\n?/g, "\n");
	const enabledRaw = normalized.match(/^[ \t]*ProxyEnable[ \t]+REG_DWORD[ \t]+(\S+)[ \t]*$/im)?.[1];
	if (!enabledRaw) return undefined;
	const hex = enabledRaw.toLowerCase().startsWith("0x");
	const enabled = Number.parseInt(hex ? enabledRaw.slice(2) : enabledRaw, hex ? 16 : 10);
	if (!Number.isFinite(enabled) || enabled === 0) return undefined;
	const rawServer = normalized.match(
		/^[ \t]*ProxyServer[ \t]+REG_(?:SZ|EXPAND_SZ)[ \t]+(.*?)[ \t]*$/im,
	)?.[1];
	const server = parseWindowsProxyServer(rawServer);
	if (!server) return undefined;
	const rawOverride = normalized.match(
		/^[ \t]*ProxyOverride[ \t]+REG_(?:SZ|EXPAND_SZ)[ \t]+(.*?)[ \t]*$/im,
	)?.[1];
	return {
		...server,
		bypass: parseWindowsProxyOverride(rawOverride),
	};
}

/** 无回溯风险的 `*` / `?` 通配符匹配。 */
function matchGlob(pattern: string, text: string): boolean {
	let p = 0;
	let t = 0;
	let starIdx = -1;
	let matchIdx = 0;
	while (t < text.length) {
		if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) {
			p++;
			t++;
		} else if (p < pattern.length && pattern[p] === "*") {
			starIdx = p++;
			matchIdx = t;
		} else if (starIdx !== -1) {
			p = starIdx + 1;
			t = ++matchIdx;
		} else {
			return false;
		}
	}
	while (p < pattern.length && pattern[p] === "*") p++;
	return p === pattern.length;
}

function effectivePort(url: URL): string {
	if (url.port) return url.port;
	if (url.protocol === "https:" || url.protocol === "wss:") return "443";
	if (url.protocol === "http:" || url.protocol === "ws:") return "80";
	return "";
}

function splitHostAndPortPattern(pattern: string): { host: string; port?: string } {
	if (pattern.startsWith("[")) {
		const closing = pattern.indexOf("]");
		if (closing > 0) {
			const host = pattern.slice(1, closing);
			const rest = pattern.slice(closing + 1);
			if (rest.startsWith(":")) return { host, port: rest.slice(1) };
			return { host };
		}
	}
	const colon = pattern.lastIndexOf(":");
	if (colon > 0 && pattern.indexOf(":") === colon) {
		return { host: pattern.slice(0, colon), port: pattern.slice(colon + 1) };
	}
	return { host: pattern };
}

function matchesWindowsProxyBypassEntry(url: URL, rawEntry: string): boolean {
	let entry = rawEntry.trim().toLowerCase();
	if (!entry || entry === "<-loopback>") return false;

	const targetHost = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (entry === "<local>") {
		return !targetHost.includes(".") && !targetHost.includes(":");
	}
	if (entry === "*") return true;

	const schemeIdx = entry.indexOf("://");
	if (schemeIdx > 0) {
		const scheme = entry.slice(0, schemeIdx);
		if (url.protocol.toLowerCase() !== `${scheme}:`) return false;
		entry = entry.slice(schemeIdx + 3);
	}

	const slashIdx = entry.indexOf("/");
	if (slashIdx >= 0) entry = entry.slice(0, slashIdx);
	if (!entry) return false;

	const { host: hostPattern, port: portPattern } = splitHostAndPortPattern(entry);
	if (portPattern && !matchGlob(portPattern, effectivePort(url))) return false;
	if (!hostPattern) return false;

	if (!hostPattern.includes("*") && !hostPattern.includes("?")) {
		if (hostPattern.startsWith(".")) {
			const bare = hostPattern.slice(1);
			return targetHost === bare || targetHost.endsWith(hostPattern);
		}
		return targetHost === hostPattern;
	}
	return matchGlob(hostPattern, targetHost);
}

/** 判断目标 URL 是否命中 WinINET `ProxyOverride` 绕过列表。 */
export function matchesWindowsProxyBypass(
	target: string | URL,
	bypass: readonly string[],
): boolean {
	if (bypass.length === 0) return false;
	let url: URL;
	try {
		url = typeof target === "string" ? new URL(target) : target;
	} catch {
		return false;
	}
	return bypass.some((entry) => matchesWindowsProxyBypassEntry(url, entry));
}

/** 按目标 URL 协议与 `ProxyOverride` 从 WinINET 配置中选出应使用的代理；无目标时按 https → http → all 回退。 */
export function selectWindowsSystemProxy(
	config: WindowsSystemProxyConfig | undefined,
	target?: string | URL,
): string | undefined {
	if (!config) return undefined;
	if (target === undefined) {
		return config.https ?? config.http ?? config.all;
	}
	let url: URL;
	try {
		url = typeof target === "string" ? new URL(target) : target;
	} catch {
		return config.https ?? config.http ?? config.all;
	}
	if (matchesWindowsProxyBypass(url, config.bypass)) return undefined;
	const protocol = url.protocol.toLowerCase();
	if (protocol === "http:" || protocol === "ws:") {
		return config.http ?? config.all;
	}
	if (protocol === "https:" || protocol === "wss:") {
		return config.https ?? config.all;
	}
	return config.all;
}

async function readStreamWithLimit(
	stream: ReadableStream<Uint8Array>,
	maxBytes: number,
): Promise<string | null> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => {});
				return null;
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const combined = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(combined);
}

async function readWindowsProxyRegistryAsync(): Promise<string | null> {
	let proc: ReturnType<typeof Bun.spawn> | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let timedOut = false;
	try {
		proc = Bun.spawn(["reg", "query", INTERNET_SETTINGS_KEY], {
			stdout: "pipe",
			stderr: "ignore",
			windowsHide: true,
		});
		timer = setTimeout(() => {
			timedOut = true;
			try {
				proc?.kill();
			} catch {
				/* ignore kill errors */
			}
		}, REG_QUERY_TIMEOUT_MS);
		timer.unref?.();

		if (!proc.stdout || typeof proc.stdout === "number") return null;
		const output = await readStreamWithLimit(proc.stdout, REG_QUERY_MAX_BYTES);
		if (output === null) {
			try {
				proc.kill();
			} catch {
				/* ignore kill errors */
			}
			await proc.exited.catch(() => {});
			return null;
		}
		const exitCode = await proc.exited;
		if (timedOut || exitCode !== 0) return null;
		return output;
	} catch {
		return null;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** 异步刷新并去重缓存 WinINET 系统代理，避免在请求热路径阻塞 Bun 主线程。 */
export function refreshWindowsSystemProxy(
	now = Date.now(),
): Promise<WindowsSystemProxyConfig | undefined> {
	if (!isWindowsPlatform()) return Promise.resolve(undefined);
	if (inFlightRefresh) return inFlightRefresh;
	const reader = registryReaderOverride ?? readWindowsProxyRegistryAsync;
	inFlightRefresh = (async () => {
		try {
			const output = await reader();
			if (output !== null) {
				cachedConfig = parseWindowsSystemProxyRegistry(output);
			}
		} catch {
			/* preserve last known config on transient read failure */
		} finally {
			cacheCheckedAt = now;
			cacheLoaded = true;
			inFlightRefresh = null;
		}
		return cachedConfig;
	})();
	return inFlightRefresh;
}

/** 服务启动时异步预热 WinINET 代理缓存（非阻塞）。 */
export function warmWindowsSystemProxy(): Promise<WindowsSystemProxyConfig | undefined> {
	return refreshWindowsSystemProxy();
}

/** 读取已缓存的 WinINET 结构化代理配置；过期时触发去重异步刷新，永不阻塞主线程。 */
export function getWindowsSystemProxyConfig(
	now = Date.now(),
): WindowsSystemProxyConfig | undefined {
	if (!isWindowsPlatform()) return undefined;
	if (!cacheLoaded || now - cacheCheckedAt >= CACHE_TTL_MS) {
		void refreshWindowsSystemProxy(now);
	}
	return cachedConfig;
}

/** 读取已缓存的 WinINET 系统代理；过期时触发去重异步刷新，永不阻塞主线程。 */
export function getWindowsSystemProxy(target?: string | URL, now = Date.now()): string | undefined {
	return selectWindowsSystemProxy(getWindowsSystemProxyConfig(now), target);
}

/** Test-only: override platform detection / registry reader for deterministic unit tests. */
export function setWindowsSystemProxyOptionsForTest(options: {
	isWindows?: boolean;
	reader?: WindowsProxyRegistryReader;
}): void {
	isWindowsOverride = options.isWindows;
	registryReaderOverride = options.reader;
}

/** Test-only: reset module cache and test hooks. */
export function resetWindowsSystemProxyStateForTest(): void {
	cachedConfig = undefined;
	cacheCheckedAt = 0;
	cacheLoaded = false;
	inFlightRefresh = null;
	isWindowsOverride = undefined;
	registryReaderOverride = undefined;
}
