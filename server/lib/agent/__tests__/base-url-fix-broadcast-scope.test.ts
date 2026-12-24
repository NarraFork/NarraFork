import { afterEach, expect, mock, test } from "bun:test";

const realWs = await import("../../../websocket/narrator-ws");
const toAll: Record<string, unknown>[] = [];
const toAdmins: Record<string, unknown>[] = [];
mock.module("../../../websocket/narrator-ws", () => ({
	...realWs,
	broadcastToAll: (message: Record<string, unknown>) => toAll.push(message),
	broadcastToAdmins: (message: Record<string, unknown>) => toAdmins.push(message),
}));

const { AnthropicProvider } = await import("../anthropic-provider");
const { setOutboundFetchOverrideForTest } = await import("../../net/outbound-fetch");

afterEach(() => setOutboundFetchOverrideForTest(null));

test("a base URL fix is suggested to admin connections only", async () => {
	const baseUrl = "https://base-url-fix-scope.example.com/relay";
	setOutboundFetchOverrideForTest(async (input) =>
		String(input) === `${baseUrl}/v1/messages`
			? Response.json({ content: [{ type: "text", text: "ok" }] })
			: new Response("404 page not found", { status: 404 }),
	);
	const provider = new AnthropicProvider({
		id: "base-url-fix-scope",
		name: "Relay",
		prefix: "relay",
		baseUrl,
		apiKey: "sk-test",
		defaultModel: "",
		officialApi: false,
	});
	const { text } = await provider.generateWithHistoryWithMeta("system", "hello", "claude-test");
	expect(text).toBe("ok");
	for (let i = 0; i < 10 && toAdmins.length + toAll.length === 0; i++) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	expect(toAll).toEqual([]);
	expect(toAdmins).toMatchObject([
		{
			type: "provider_baseurl_fix_suggested",
			providerId: "base-url-fix-scope",
			suggestedBaseUrl: `${baseUrl}/v1`,
		},
	]);
});
