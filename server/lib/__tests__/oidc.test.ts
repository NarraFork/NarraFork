import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { discover, exchangeAndVerify, generatePkce, randomToken } from "../oidc";
import { settings } from "../settings";

/** Recompute the expected S256 challenge for a verifier. */
function expectedChallenge(verifier: string): string {
	return createHash("sha256").update(verifier).digest("base64url");
}

describe("oidc pkce", () => {
	test("generatePkce produces a verifier and matching S256 challenge", () => {
		const { verifier, challenge } = generatePkce();
		// base64url alphabet, no padding.
		expect(verifier).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(challenge).toMatch(/^[A-Za-z0-9_-]+$/);
		// The challenge must be the S256 hash of the verifier (RFC 7636).
		expect(challenge).toBe(expectedChallenge(verifier));
	});

	test("generatePkce is random per call", () => {
		const a = generatePkce();
		const b = generatePkce();
		expect(a.verifier).not.toBe(b.verifier);
		expect(a.challenge).not.toBe(b.challenge);
	});

	test("randomToken returns unique, URL-safe opaque tokens", () => {
		const a = randomToken();
		const b = randomToken();
		expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(a.length).toBeGreaterThanOrEqual(24);
		expect(a).not.toBe(b);
	});
});

describe("oidc outbound proxy", () => {
	const proxyUrl = "http://proxy.example:3128/";

	/** Run `work` against a fake provider; returns which proxy each request used. */
	async function requestsOf(issuer: string, work: () => Promise<unknown>) {
		const savedProxy = settings.proxy;
		const sent: { path: string; proxy: unknown }[] = [];
		settings.proxy = { mode: "custom", url: proxyUrl };
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
			url: string | URL,
			init?: BunFetchRequestInit,
		) => {
			const { pathname } = new URL(url);
			sent.push({ path: pathname, proxy: init?.proxy });
			if (pathname === "/token") return Response.json({ id_token: unsignedToken(issuer) });
			if (pathname === "/keys") return Response.json({ keys: [] });
			return Response.json({
				issuer,
				authorization_endpoint: `${issuer}/authorize`,
				token_endpoint: `${issuer}/token`,
				jwks_uri: `${issuer}/keys`,
			});
		}) as unknown as typeof fetch);
		try {
			await work();
			return sent;
		} finally {
			fetchSpy.mockRestore();
			settings.proxy = savedProxy;
		}
	}

	/** Well-formed, but signed with nothing: verification asks for the keys, then refuses it. */
	function unsignedToken(issuer: string): string {
		const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
		return `${part({ alg: "RS256", kid: "k" })}.${part({ iss: issuer, aud: "client" })}.${part({})}`;
	}

	test("discovery, token exchange and signing keys all go through the proxy", async () => {
		const issuer = "https://login.example";
		const sent = await requestsOf(issuer, () =>
			expect(
				exchangeAndVerify({
					provider: { id: "p", name: "P", issuer, clientId: "client", clientSecret: "s" },
					code: "code",
					redirectUri: "http://localhost/callback",
					codeVerifier: "verifier",
					expectedNonce: "nonce",
				}),
			).rejects.toThrow(),
		);
		expect(sent).toEqual([
			{ path: "/.well-known/openid-configuration", proxy: proxyUrl },
			{ path: "/token", proxy: proxyUrl },
			{ path: "/keys", proxy: proxyUrl },
		]);
	});

	test("an identity provider on the local network is reached directly", async () => {
		const sent = await requestsOf("http://10.0.0.9", () => discover("http://10.0.0.9"));
		expect(sent.map(({ proxy }) => proxy)).toEqual([false]);
	});
});
