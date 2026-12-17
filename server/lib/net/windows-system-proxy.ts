import { IS_WINDOWS } from "../platform";

const INTERNET_SETTINGS_KEY =
	"HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const REG_QUERY_TIMEOUT_MS = 1_500;
const REG_QUERY_MAX_BYTES = 16 * 1024;
const CACHE_TTL_MS = 2_000;

let cachedProxy: string | undefined;
let cacheCheckedAt = 0;
let cacheLoaded = false;

/** 解析 `reg query` 的 Internet Settings 输出，只接受启用的 HTTP(S) 代理。 */
export function parseWindowsSystemProxyRegistry(output: string): string | undefined {
	const normalized = output.replace(/\r\n?/g, "\n");
	const enabledRaw = normalized.match(/^[ \t]*ProxyEnable[ \t]+REG_DWORD[ \t]+(\S+)[ \t]*$/im)?.[1];
	if (!enabledRaw) return undefined;
	const hex = enabledRaw.toLowerCase().startsWith("0x");
	const enabled = Number.parseInt(hex ? enabledRaw.slice(2) : enabledRaw, hex ? 16 : 10);
	if (!Number.isFinite(enabled) || enabled === 0) return undefined;
	const rawServer = normalized.match(/^[ \t]*ProxyServer[ \t]+REG_SZ[ \t]+(.*?)[ \t]*$/im)?.[1];
	return parseWindowsProxyServer(rawServer);
}

/** 解析 `ProxyServer`：`host:port` 或 `http=…;https=…`；仅支持 HTTP(S) 代理。 */
export function parseWindowsProxyServer(raw: string | undefined): string | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	let value = trimmed;
	if (trimmed.includes("=")) {
		const entries = new Map<string, string>();
		for (const part of trimmed.split(";")) {
			const separator = part.indexOf("=");
			if (separator <= 0) continue;
			entries.set(part.slice(0, separator).trim().toLowerCase(), part.slice(separator + 1).trim());
		}
		value = entries.get("https") ?? entries.get("http") ?? "";
	}
	if (!value) return undefined;
	if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `http://${value}`;
	try {
		const parsed = new URL(value);
		if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
			return undefined;
		}
		return value;
	} catch {
		return undefined;
	}
}

function readWindowsProxyRegistry(): string | null {
	try {
		const result = Bun.spawnSync(["reg", "query", INTERNET_SETTINGS_KEY], {
			stdout: "pipe",
			stderr: "pipe",
			windowsHide: true,
			timeout: REG_QUERY_TIMEOUT_MS,
			maxBuffer: REG_QUERY_MAX_BYTES,
		});
		if (result.exitCode !== 0) return null;
		return new TextDecoder().decode(result.stdout);
	} catch {
		return null;
	}
}

/** 读取 WinINET 系统代理；短缓存避免每次出站请求都启动 reg 查询。 */
export function getWindowsSystemProxy(now = Date.now()): string | undefined {
	if (!IS_WINDOWS) return undefined;
	if (cacheLoaded && now - cacheCheckedAt < CACHE_TTL_MS) return cachedProxy;
	const output = readWindowsProxyRegistry();
	if (output !== null) cachedProxy = parseWindowsSystemProxyRegistry(output);
	cacheCheckedAt = now;
	cacheLoaded = true;
	return cachedProxy;
}
