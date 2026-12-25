/** Server requests that used to connect directly now follow the configured outbound proxy. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { deliverNotification } from "../../services/notification-delivery";
import { fetchCommandCodeUsage } from "../commandcode-usage";
import { checkModelCatalogUpdate } from "../model-catalog";
import { testSearchChannel } from "../search/router";
import { settings } from "../settings";
import type { CustomSearchProviderConfig, SearchChannelConfig } from "../settings/types";

const PROXY = "http://proxy.example:3128/";
const saved = {
	proxy: settings.proxy,
	nugProviders: settings.nugProviders,
	commandCode: settings.commandCode,
};
const sent: { url: string; proxy: unknown }[] = [];
let answer: () => Response;
let fetchSpy: { mockRestore(): void };

beforeEach(() => {
	sent.length = 0;
	answer = () => Response.json({});
	settings.proxy = { mode: "custom", url: PROXY };
	fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
		url: string | URL,
		init?: BunFetchRequestInit,
	) => {
		sent.push({ url: String(url), proxy: init?.proxy });
		return answer();
	}) as unknown as typeof fetch);
});
afterEach(() => {
	fetchSpy.mockRestore();
	Object.assign(settings, saved);
});

describe("web search", () => {
	const search = (baseUrl: string) => {
		const customProvider: CustomSearchProviderConfig = {
			id: "own",
			name: "Own",
			protocol: "custom-http",
			baseUrl,
			options: { authStyle: "none" },
		};
		const channel: SearchChannelConfig = {
			id: "own",
			kind: "custom-api",
			enabled: true,
			providerId: "own",
		};
		return testSearchChannel({ query: "hello" }, { channel, customProvider });
	};

	test("a search service on the internet goes through the proxy", async () => {
		await search("https://search.example/api");
		expect(sent).toEqual([{ url: "https://search.example/api", proxy: PROXY }]);
	});

	test("a self-hosted one on the local network stays direct", async () => {
		await search("http://192.168.1.20:8080/search");
		expect(sent).toEqual([{ url: "http://192.168.1.20:8080/search", proxy: false }]);
	});

	test("NUG search uses the provider's own proxy choice", async () => {
		answer = () => Response.json({ content: [{ type: "text", text: "found" }] });
		settings.nugProviders = [
			{
				id: "nug",
				name: "NUG",
				prefix: "nug",
				defaultModel: "",
				baseUrl: "https://nug.example",
				apiKey: "key",
				proxy: { mode: "custom", url: "http://nug-proxy.example:8080/" },
			},
		];
		await testSearchChannel(
			{ query: "hello" },
			{ channel: { id: "nug", kind: "nug-mcp", enabled: true, providerId: "nug" } },
		);
		expect(sent).toEqual([
			{ url: "https://nug.example/v1/mcp/search", proxy: "http://nug-proxy.example:8080/" },
		]);
	});
});

test("notifications go through the proxy, except to a relay on the local network", async () => {
	answer = () => Response.json({ errcode: 0 });
	for (const webhook of ["https://oapi.dingtalk.com/robot/send", "https://relay.lan/send"]) {
		const result = await deliverNotification({
			channel: "dingtalk",
			webhook,
			secret: "",
			title: "t",
			message: "m",
			source: "test",
		});
		expect(result.status).toBe("success");
	}
	expect(sent.map(({ proxy }) => proxy)).toEqual([PROXY, false]);
});

test("the model catalog download goes through the proxy", async () => {
	answer = () => new Response(null, { status: 304 });
	await checkModelCatalogUpdate();
	expect(sent.map(({ proxy }) => proxy)).toEqual([PROXY]);
});

test("the Command Code quota follows that provider's proxy", async () => {
	answer = () => Response.json({ credits: { monthlyCredits: 1 } });
	settings.commandCode = { proxy: { mode: "direct" } };
	await fetchCommandCodeUsage("token");
	expect(sent.length).toBeGreaterThan(0);
	expect(sent.every(({ proxy }) => proxy === false)).toBe(true);
});
