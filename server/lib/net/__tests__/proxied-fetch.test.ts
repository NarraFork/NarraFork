import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { settings } from "../../settings";
import { endpointFetch, isLocalNetworkHost, proxiedFetch } from "../proxied-fetch";

const PROXY = "http://proxy.example:3128";
const sent: { url: string; init: BunFetchRequestInit }[] = [];
let savedProxy: typeof settings.proxy;
let fetchSpy: { mockRestore(): void };

beforeEach(() => {
	sent.length = 0;
	savedProxy = settings.proxy;
	settings.proxy = { mode: "custom", url: PROXY };
	fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
		url: string,
		init: BunFetchRequestInit,
	) => {
		sent.push({ url: String(url), init });
		return new Response("ok");
	}) as unknown as typeof fetch);
});
afterEach(() => {
	fetchSpy.mockRestore();
	settings.proxy = savedProxy;
});

test("recognises hosts that are plainly on the local network", () => {
	for (const host of [
		"localhost",
		"127.0.0.1",
		"[::1]",
		"10.0.0.5",
		"172.16.3.4",
		"192.168.1.10",
		"169.254.10.1",
		"100.64.0.1",
		"[fd12:3456::1]",
		"[fe80::1]",
		"searxng",
		"nas.local",
		"NAS.Lan",
		"mcp.corp.internal",
		"router.home.arpa",
		"nas.local.",
	])
		expect([host, isLocalNetworkHost(host)]).toEqual([host, true]);
	for (const host of [
		"api.tavily.com",
		"8.8.8.8",
		"172.32.0.1",
		"100.128.0.1",
		"[2606:4700::1111]",
		"local.example.com",
		"notlocal.example",
		"internal.example.com",
	])
		expect([host, isLocalNetworkHost(host)]).toEqual([host, false]);
});

describe("proxiedFetch", () => {
	test("goes through the global proxy and leaves the request as it was", async () => {
		const signal = new AbortController().signal;
		await proxiedFetch("https://catalog.example/data", {
			method: "POST",
			body: "payload",
			redirect: "error",
			signal,
			headers: { "X-Test": "1" },
		});
		expect(sent).toHaveLength(1);
		expect(sent[0].init).toMatchObject({
			proxy: `${PROXY}/`,
			method: "POST",
			body: "payload",
			redirect: "error",
			signal,
		});
		expect(new Headers(sent[0].init.headers).get("x-test")).toBe("1");
	});

	test("an override wins, and no_proxy rules still exempt", async () => {
		await proxiedFetch("https://api.example/", undefined, { mode: "direct" });
		expect(sent[0].init.proxy).toBe(false);
		settings.proxy = {
			mode: "custom",
			url: PROXY,
			noProxyRules: [{ match: "wildcard", pattern: "api.example" }],
		};
		await proxiedFetch("https://api.example/");
		expect(sent[1].init.proxy).toBe(false);
	});

	test("keeps sending local-network targets through the proxy", async () => {
		await proxiedFetch("http://192.168.1.10/");
		expect(sent[0].init.proxy).toBe(`${PROXY}/`);
	});

	test("an unusable proxy address is an error, never a direct request", async () => {
		settings.proxy = { mode: "custom", url: "socks5://127.0.0.1:1080" };
		await expect(proxiedFetch("https://api.example/")).rejects.toMatchObject({
			code: "UNSUPPORTED_OUTBOUND_PROXY_PROTOCOL",
		});
		settings.proxy = { mode: "custom", url: "http://[bad" };
		await expect(endpointFetch("https://api.example/")).rejects.toMatchObject({
			code: "INVALID_OUTBOUND_PROXY_URL",
		});
		expect(sent).toHaveLength(0);
	});
});

test("endpointFetch reaches local-network addresses directly and others through the proxy", async () => {
	await endpointFetch("http://searxng:8080/search");
	await endpointFetch(new URL("https://mcp.example.com/mcp"));
	await endpointFetch("https://nas.local/", undefined, { mode: "custom", url: PROXY });
	expect(sent.map(({ init }) => init.proxy)).toEqual([false, `${PROXY}/`, false]);
});

test("a real request reaches the proxy with the target it was meant for", async () => {
	fetchSpy.mockRestore();
	const seen: string[] = [];
	const proxy = Bun.serve({
		port: 0,
		fetch(request) {
			seen.push(request.url);
			return new Response("from proxy");
		},
	});
	try {
		settings.proxy = { mode: "custom", url: `http://127.0.0.1:${proxy.port}` };
		const response = await endpointFetch("http://search.example/query?q=1");
		expect(await response.text()).toBe("from proxy");
		expect(seen).toEqual(["http://search.example/query?q=1"]);
	} finally {
		proxy.stop(true);
	}
});
