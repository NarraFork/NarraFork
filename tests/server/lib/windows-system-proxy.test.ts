import { describe, expect, test } from "bun:test";
import {
	parseWindowsProxyServer,
	parseWindowsSystemProxyRegistry,
} from "@server/lib/net/windows-system-proxy";

const registryOutput = [
	"",
	"HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
	"    ProxyEnable    REG_DWORD    0x1",
	"    ProxyServer    REG_SZ    127.0.0.1:7890",
	"",
].join("\r\n");

describe("Windows system proxy parsing", () => {
	test("reads an enabled WinINET proxy from CRLF registry output", () => {
		expect(parseWindowsSystemProxyRegistry(registryOutput)).toBe("http://127.0.0.1:7890");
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

	test("supports http/https scheme maps and prefers https", () => {
		expect(parseWindowsProxyServer("http=127.0.0.1:7891;https=127.0.0.1:7890")).toBe(
			"http://127.0.0.1:7890",
		);
		expect(parseWindowsProxyServer("socks=127.0.0.1:7891;http=127.0.0.1:7892")).toBe(
			"http://127.0.0.1:7892",
		);
	});

	test("preserves a scheme and rejects unsupported or malformed proxies", () => {
		expect(parseWindowsProxyServer("http://127.0.0.1:7890")).toBe("http://127.0.0.1:7890");
		expect(parseWindowsProxyServer("[::1]:7890")).toBe("http://[::1]:7890");
		expect(parseWindowsProxyServer("socks=127.0.0.1:7891")).toBeUndefined();
		expect(parseWindowsProxyServer("http://")).toBeUndefined();
		expect(parseWindowsProxyServer("")).toBeUndefined();
	});
});
