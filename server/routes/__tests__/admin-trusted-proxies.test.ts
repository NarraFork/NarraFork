/**
 * The trusted reverse proxies on the authentication page: what is stored, what is refused, and
 * when the page may point out that a request came through a proxy nobody listed.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { buildAppErrorResponse } from "../../lib/app-error-response";
import { settings } from "../../lib/settings";
import { authMfaStore, authSessionStore, setAuthStores } from "../../services/auth/store";
import { adminRoutes } from "../admin";

const app = new Hono();
app.route("/api/admin", adminRoutes);
app.onError((error, c) => buildAppErrorResponse(error, c) ?? c.json({ error: "Internal" }, 500));

const LOOPBACK = ["127.0.0.0/8", "::1/128"];
const original = settings.auth.trustedProxyCidrs;

beforeEach(() => {
	settings.auth.trustedProxyCidrs = [...LOOPBACK];
	setAuthStores({
		session: {
			...authSessionStore,
			async findSessionByTokenHash() {
				const now = Math.floor(Date.now() / 1000);
				return {
					id: "proxy-test-session",
					userId: "proxy-test-admin",
					role: "admin",
					userTokenVersion: 0,
					sessionTokenVersion: 0,
					sessionStart: now,
					createdAt: now,
					expiresAt: now + 7 * 24 * 3600,
					revokedAt: null,
				};
			},
		},
		mfa: authMfaStore,
	});
});
afterEach(() => {
	setAuthStores(undefined);
	settings.auth.trustedProxyCidrs = original;
});

interface View {
	trustedProxyCidrs: string[];
	untrustedProxyPeer: string | null;
}
function request(init: RequestInit & { peerIp?: string } = {}): Promise<Response> {
	const { peerIp, ...rest } = init;
	return Promise.resolve(
		app.request(
			"/api/admin/auth-config",
			{
				...rest,
				headers: {
					Authorization: `Bearer nfs_${"c".repeat(43)}`,
					"Content-Type": "application/json",
					...rest.headers,
				},
			},
			{ peerIp },
		),
	);
}
const view = async (init?: Parameters<typeof request>[0]) =>
	(await (await request(init)).json()) as View;
const patch = (body: object, extra?: Parameters<typeof request>[0]) =>
	request({ ...extra, method: "PATCH", body: JSON.stringify({ oidcProviders: [], ...body }) });

describe("trusted reverse proxies", () => {
	test("stores the list, and a save that leaves it out keeps it", async () => {
		expect((await view()).trustedProxyCidrs).toEqual(LOOPBACK);
		const saved = await patch({ trustedProxyCidrs: [...LOOPBACK, " 172.18.0.2 ", "fd00::/8"] });
		expect(saved.status).toBe(200);
		const expected = [...LOOPBACK, "172.18.0.2", "fd00::/8"];
		expect(((await saved.json()) as View).trustedProxyCidrs).toEqual(expected);
		expect((await patch({})).status).toBe(200);
		expect(settings.auth.trustedProxyCidrs).toEqual(expected);
	});

	test("refuses an entry that is no address and stores nothing", async () => {
		for (const entry of ["proxy.example.com", "10.0.0.0/33", "10.0.0.0/"])
			expect((await patch({ trustedProxyCidrs: [entry] })).status).toBe(400);
		expect(settings.auth.trustedProxyCidrs).toEqual(LOOPBACK);
	});

	test("reports an unlisted proxy only while it is unlisted", async () => {
		const viaProxy = {
			peerIp: "::ffff:172.18.0.2",
			headers: { "X-Forwarded-For": "198.51.100.7" },
		};
		expect((await view(viaProxy)).untrustedProxyPeer).toBe("172.18.0.2");
		const saved = await patch({ trustedProxyCidrs: ["172.18.0.0/16"] }, viaProxy);
		expect(((await saved.json()) as View).untrustedProxyPeer).toBeNull();
	});

	test("a direct request, a listed proxy or an unknown peer reports nothing", async () => {
		expect((await view({ peerIp: "192.168.1.20" })).untrustedProxyPeer).toBeNull();
		const headers = { "X-Forwarded-For": "198.51.100.7" };
		expect((await view({ peerIp: "127.0.0.1", headers })).untrustedProxyPeer).toBeNull();
		expect((await view({ headers })).untrustedProxyPeer).toBeNull();
	});
});
