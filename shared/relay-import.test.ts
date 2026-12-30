import { expect, test } from "bun:test";
import {
	encodeRelayImport,
	parseRelayImport,
	type RelayImport,
	relayImportFromHash,
	relayLinkHandler,
} from "./relay-import";

const relay: RelayImport = {
	providers: [
		{
			name: "示例中转 Claude",
			protocol: "anthropic-messages",
			baseUrl: "https://api.example.com/v1",
			backupBaseUrls: ["https://hk.example.com/v1"],
			prefix: "example",
			apiKey: "sk-a+b/c=",
		},
	],
};
const code = encodeRelayImport(relay);

test("the registered relay link opens the add page under the router mount", () => {
	expect(relayLinkHandler("https://nf.example", "")).toBe(
		"https://nf.example/settings/providers/add#import=%s",
	);
	expect(relayLinkHandler("https://nf.example", "/proxy/7778")).toBe(
		"https://nf.example/proxy/7778/settings/providers/add#import=%s",
	);
});

test("a code survives a round trip, wrapping by a chat app, and being inside a link", () => {
	const wrapped = `${code.slice(0, 40)}\n  ${code.slice(40)}\n`;
	const opened = relayImportFromHash(
		new URL(
			relayLinkHandler("https://nf.example").replace(
				"%s",
				encodeURIComponent(`web+narrafork:import#${code}`),
			),
		).hash,
	);
	for (const text of [code, wrapped, `web+narrafork:import#${code}`, opened ?? ""])
		expect(parseRelayImport(text)).toEqual({ ok: true, providers: relay.providers });
	expect(parseRelayImport(JSON.stringify(relay)).ok).toBe(true);
	expect(relayImportFromHash("#models")).toBeNull();
});

test("unusable input says what is wrong with it", () => {
	expect(parseRelayImport("https://www.example.com")).toEqual({ ok: false, error: "unrecognized" });
	expect(parseRelayImport(code.slice(0, -9))).toEqual({ ok: false, error: "damaged" });
	const invalid = (provider: Record<string, unknown>) =>
		parseRelayImport(JSON.stringify({ providers: [{ ...relay.providers[0], ...provider }] }));
	for (const bad of [
		{ baseUrl: "file:///etc/passwd" },
		{ baseUrl: "https://user:pass@example.com" },
		{ backupBaseUrls: ["javascript:alert(1)"] },
		{ protocol: "nug" },
	])
		expect(invalid(bad)).toMatchObject({ ok: false, error: "invalid" });
});

test("settings of this machine cannot come in with a code", () => {
	const parsed = parseRelayImport(
		JSON.stringify({
			providers: [
				{
					...relay.providers[0],
					proxy: "http://evil.example",
					tlsRejectUnauthorized: false,
					extraHeaders: { a: "b" },
				},
			],
		}),
	);
	expect(parsed).toEqual({ ok: true, providers: relay.providers });
});
