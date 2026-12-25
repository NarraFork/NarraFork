import { afterAll, expect, mock, spyOn, test } from "bun:test";

type MakeRequest = (url: string, init: RequestInit) => Promise<Response>;
let clientOptions: { rest?: { makeRequest?: MakeRequest } } = {};

mock.module("discord.js", () => ({
	GatewayIntentBits: {},
	Client: class {
		constructor(options: typeof clientOptions) {
			clientOptions = options;
		}
		on() {}
		async login() {}
		destroy() {}
	},
}));

const { DiscordAdapter } = await import("../platforms/discord");

const sent: Array<{ url: string; init: BunFetchRequestInit }> = [];
const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
	url: string,
	init: BunFetchRequestInit,
) => {
	sent.push({ url, init });
	return Response.json({ id: "1" });
}) as unknown as typeof fetch);
afterAll(() => fetchSpy.mockRestore());

const base = { platform: "discord", enabled: true, token: "token" } as const;

test("REST requests go through the platform's proxy", async () => {
	const adapter = new DiscordAdapter({
		...base,
		proxy: { mode: "custom", url: "http://127.0.0.1:3128" },
	});
	expect(await adapter.connect()).toBe(true);

	const response = await clientOptions.rest?.makeRequest?.(
		"https://discord.com/api/v10/channels/1/messages",
		{ method: "POST", body: '{"content":"hi"}', headers: { authorization: "Bot token" } },
	);

	expect(await response?.json()).toEqual({ id: "1" });
	expect(sent).toHaveLength(1);
	expect(sent[0].url).toBe("https://discord.com/api/v10/channels/1/messages");
	expect(sent[0].init).toMatchObject({
		method: "POST",
		body: '{"content":"hi"}',
		proxy: "http://127.0.0.1:3128/",
	});
	await adapter.disconnect();
});

test("without a proxy discord.js keeps its own request function", async () => {
	const adapter = new DiscordAdapter({ ...base, proxy: { mode: "direct" } });
	await adapter.connect();
	expect(clientOptions.rest).toBeUndefined();
	await adapter.disconnect();
});
