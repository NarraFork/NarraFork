import { afterEach, describe, expect, test } from "bun:test";
import {
	getWindowsSystemProxy,
	matchesWindowsProxyBypass,
	parseWindowsProxyOverride,
	parseWindowsProxyServer,
	parseWindowsSystemProxyRegistry,
	refreshWindowsSystemProxy,
	resetWindowsSystemProxyStateForTest,
	selectWindowsSystemProxy,
	setWindowsSystemProxyOptionsForTest,
} from "@server/lib/net/windows-system-proxy";

const registryOutput = [
	"",
	"HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
	"    ProxyEnable    REG_DWORD    0x1",
	"    ProxyServer    REG_SZ    127.0.0.1:7890",
	"    ProxyOverride    REG_SZ    *.corp.example;10.*;<local>",
	"",
].join("\r\n");

afterEach(() => {
	resetWindowsSystemProxyStateForTest();
});

describe("Windows system proxy parsing", () => {
	test("reads an enabled WinINET proxy and ProxyOverride from CRLF registry output", () => {
		expect(parseWindowsSystemProxyRegistry(registryOutput)).toEqual({
			all: "http://127.0.0.1:7890",
			bypass: ["*.corp.example", "10.*", "<local>"],
		});
	});

	test("treats disabled or incomplete registry settings as no proxy", () => {
		expect(parseWindowsSystemProxyRegistry(registryOutput.replace("0x1", "0x0"))).toBeUndefined();
		expect(
			parseWindowsSystemProxyRegistry(registryOutput.replace(/^\s*ProxyEnable.*\r?\n/m, "")),
		).toBeUndefined();
		expect(
			parseWindowsSystemProxyRegistry(registryOutput.replace(/^\s*ProxyServer.*\r?\n/m, "")),
		).toBeUndefined();
	});

	test("parses per-protocol http/https maps without discarding either scheme", () => {
		expect(parseWindowsProxyServer("http=127.0.0.1:7891;https=127.0.0.1:7890")).toEqual({
			http: "http://127.0.0.1:7891",
			https: "http://127.0.0.1:7890",
		});
		expect(parseWindowsProxyServer("socks=127.0.0.1:7891;http=127.0.0.1:7892")).toEqual({
			http: "http://127.0.0.1:7892",
		});
		expect(parseWindowsProxyServer("https=https://proxy.example:8443")).toEqual({
			https: "https://proxy.example:8443",
		});
	});

	test("preserves a scheme and rejects unsupported or malformed proxies", () => {
		expect(parseWindowsProxyServer("http://127.0.0.1:7890")).toEqual({
			all: "http://127.0.0.1:7890",
		});
		expect(parseWindowsProxyServer("[::1]:7890")).toEqual({
			all: "http://[::1]:7890",
		});
		expect(parseWindowsProxyServer("socks=127.0.0.1:7891")).toBeUndefined();
		expect(parseWindowsProxyServer("http://")).toBeUndefined();
		expect(parseWindowsProxyServer("")).toBeUndefined();
	});

	test("selects protocol-specific proxy per target URL and routes unmapped protocols direct", () => {
		const both = {
			http: "http://web-proxy:8080",
			https: "http://tunnel-proxy:8080",
			bypass: [],
		};
		expect(selectWindowsSystemProxy(both, "http://models.example.com/v1")).toBe(
			"http://web-proxy:8080",
		);
		expect(selectWindowsSystemProxy(both, "https://models.example.com/v1")).toBe(
			"http://tunnel-proxy:8080",
		);
		expect(selectWindowsSystemProxy(both, "ws://models.example.com/ws")).toBe(
			"http://web-proxy:8080",
		);
		expect(selectWindowsSystemProxy(both, "wss://models.example.com/ws")).toBe(
			"http://tunnel-proxy:8080",
		);
		expect(selectWindowsSystemProxy(both)).toBe("http://tunnel-proxy:8080");

		const httpsOnly = { https: "http://tunnel-proxy:8080", bypass: [] };
		expect(selectWindowsSystemProxy(httpsOnly, "http://models.example.com/v1")).toBeUndefined();
		expect(selectWindowsSystemProxy(httpsOnly, "https://models.example.com/v1")).toBe(
			"http://tunnel-proxy:8080",
		);

		const httpOnly = { http: "http://web-proxy:8080", bypass: [] };
		expect(selectWindowsSystemProxy(httpOnly, "https://models.example.com/v1")).toBeUndefined();
		expect(selectWindowsSystemProxy(httpOnly, "http://models.example.com/v1")).toBe(
			"http://web-proxy:8080",
		);
	});
});

describe("Windows ProxyOverride bypass matching", () => {
	test("parses semicolon-delimited bypass entries", () => {
		expect(parseWindowsProxyOverride("*.corp.example; 10.*; ;<local>")).toEqual([
			"*.corp.example",
			"10.*",
			"<local>",
		]);
	});

	test("matches wildcards, leading-dot domains, ports, schemes, and <local>", () => {
		const bypass = parseWindowsProxyOverride(
			"*.corp.example;.internal.net;10.*;api.local:8443;http://plain.only;<local>;<-loopback>",
		);
		expect(matchesWindowsProxyBypass("https://models.corp.example/v1", bypass)).toBe(true);
		expect(matchesWindowsProxyBypass("https://corp.example/v1", bypass)).toBe(false);
		expect(matchesWindowsProxyBypass("https://svc.internal.net/v1", bypass)).toBe(true);
		expect(matchesWindowsProxyBypass("https://internal.net/v1", bypass)).toBe(true);
		expect(matchesWindowsProxyBypass("http://10.0.0.5:8080/v1", bypass)).toBe(true);
		expect(matchesWindowsProxyBypass("http://110.0.0.5:8080/v1", bypass)).toBe(false);
		expect(matchesWindowsProxyBypass("https://api.local:8443/v1", bypass)).toBe(true);
		expect(matchesWindowsProxyBypass("https://api.local:9000/v1", bypass)).toBe(false);
		expect(matchesWindowsProxyBypass("http://plain.only/v1", bypass)).toBe(true);
		expect(matchesWindowsProxyBypass("https://plain.only/v1", bypass)).toBe(false);
		expect(matchesWindowsProxyBypass("http://intranet/v1", bypass)).toBe(true);
		expect(matchesWindowsProxyBypass("https://api.openai.com/v1", bypass)).toBe(false);
	});

	test("selectWindowsSystemProxy returns undefined when target hits ProxyOverride", () => {
		const config = parseWindowsSystemProxyRegistry(registryOutput);
		expect(selectWindowsSystemProxy(config, "https://models.corp.example/v1")).toBeUndefined();
		expect(selectWindowsSystemProxy(config, "http://10.1.2.3:8080/v1")).toBeUndefined();
		expect(selectWindowsSystemProxy(config, "http://intranet/v1")).toBeUndefined();
		expect(selectWindowsSystemProxy(config, "https://api.openai.com/v1")).toBe(
			"http://127.0.0.1:7890",
		);
	});
});

describe("Windows system proxy async cache", () => {
	test("deduplicates concurrent refreshes and serves stale cache without blocking on TTL expiry", async () => {
		let calls = 0;
		let resolveRead: ((value: string | null) => void) | undefined;
		setWindowsSystemProxyOptionsForTest({
			isWindows: true,
			reader: () => {
				calls++;
				return new Promise((resolve) => {
					resolveRead = resolve;
				});
			},
		});

		// First lookup triggers one async refresh without blocking.
		expect(getWindowsSystemProxy("https://api.openai.com/v1", 1_000)).toBeUndefined();
		expect(getWindowsSystemProxy("https://api.openai.com/v1", 1_010)).toBeUndefined();
		expect(calls).toBe(1);

		resolveRead?.(registryOutput);
		await refreshWindowsSystemProxy(1_000);
		expect(getWindowsSystemProxy("https://api.openai.com/v1", 1_500)).toBe("http://127.0.0.1:7890");
		expect(getWindowsSystemProxy("https://models.corp.example/v1", 1_500)).toBeUndefined();
		expect(calls).toBe(1);

		// After TTL expires, lookup returns the cached proxy immediately and triggers a background refresh.
		expect(getWindowsSystemProxy("https://api.openai.com/v1", 4_000)).toBe("http://127.0.0.1:7890");
		expect(calls).toBe(2);

		resolveRead?.(registryOutput.replace("127.0.0.1:7890", "127.0.0.1:9999"));
		await refreshWindowsSystemProxy(4_000);
		expect(getWindowsSystemProxy("https://api.openai.com/v1", 4_500)).toBe("http://127.0.0.1:9999");
	});

	test("preserves last known proxy if a refresh fails", async () => {
		let shouldFail = false;
		setWindowsSystemProxyOptionsForTest({
			isWindows: true,
			reader: async () => (shouldFail ? null : registryOutput),
		});

		await refreshWindowsSystemProxy(1_000);
		expect(getWindowsSystemProxy("https://api.openai.com/v1", 1_500)).toBe("http://127.0.0.1:7890");

		shouldFail = true;
		await refreshWindowsSystemProxy(5_000);
		expect(getWindowsSystemProxy("https://api.openai.com/v1", 5_100)).toBe("http://127.0.0.1:7890");
	});
});
