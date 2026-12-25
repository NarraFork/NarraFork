/**
 * Access boundary and route ordering for the broken-model migration endpoints.
 *
 * Two things must hold regardless of the service internals:
 *  - only admins may bulk-rewrite other users' narrator models;
 *  - the literal `/broken-models` paths must not be swallowed by `/:id`, which
 *    would silently turn a scan into "fetch the narrator named broken-models".
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { AppError } from "../../lib/errors";
import type { AuthSessionStore } from "../../services/auth/session-store";
import { authMfaStore, authSessionStore, setAuthStores } from "../../services/auth/store";

const previousHome = process.env.NARRAFORK_HOME;
const testHome = mkdtempSync(join(tmpdir(), "narrafork-broken-models-route-"));
process.env.NARRAFORK_HOME = testHome;
// Imported after NARRAFORK_HOME is redirected: the route module initialises the DB
// layer at import time and must not contend for the real ~/.narrafork instance.
const { narratorRoutes } = await import("../narrators");

/**
 * The migration endpoint runs `requireAdmin`, which authorizes against the LIVE role read
 * through the session store, never the token's `role` claim. The middleware below only sets
 * `c.get("user")`, so this seam resolves each principal's role by actor id ("admin-id" →
 * admin, anything else → user). Without it a non-admin would surface as 401 USER_GONE
 * instead of the expected 403 ADMIN_REQUIRED.
 */
const ADMIN_ACTOR_ID = "admin-id";
const NON_ADMIN_ACTOR_ID = "user-id";
const sessionStoreSeam: AuthSessionStore = {
	...authSessionStore,
	findSessionState: async (id) => ({
		id,
		role: id === ADMIN_ACTOR_ID ? "admin" : "user",
		tokenVersion: 0,
	}),
};
setAuthStores({ session: sessionStoreSeam, mfa: authMfaStore });

afterAll(() => {
	setAuthStores(undefined);
	if (previousHome === undefined) delete process.env.NARRAFORK_HOME;
	else process.env.NARRAFORK_HOME = previousHome;
	rmSync(testHome, { recursive: true, force: true });
});

function appForRole(role: "admin" | "user") {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("user", { sub: `${role}-id`, role, iat: 0, exp: Number.MAX_SAFE_INTEGER });
		await next();
	});
	app.onError((error) => {
		if (error instanceof AppError) {
			return new Response(JSON.stringify({ error: error.message, code: error.code }), {
				status: error.statusCode,
				headers: { "content-type": "application/json" },
			});
		}
		return new Response(JSON.stringify({ error: String(error) }), {
			status: 500,
			headers: { "content-type": "application/json" },
		});
	});
	app.route("/narrators", narratorRoutes);
	return app;
}

describe("broken model migration access boundary", () => {
	test("rejects a non-admin scan", async () => {
		const response = await appForRole("user").request("http://localhost/narrators/broken-models");
		expect(response.status).toBe(403);
	});

	test("rejects a non-admin asking which sessions use a provider", async () => {
		const response = await appForRole("user").request(
			"http://localhost/narrators/broken-models/provider-usage?prefix=openai",
		);
		expect(response.status).toBe(403);
	});

	test("rejects a non-admin migrate", async () => {
		const response = await appForRole("user").request(
			"http://localhost/narrators/broken-models/migrate",
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ targetModel: "anthropic:claude-sonnet-4.5", narratorIds: ["n1"] }),
			},
		);
		expect(response.status).toBe(403);
	});

	test("rejects a non-admin undo", async () => {
		const response = await appForRole("user").request(
			"http://localhost/narrators/broken-models/undo",
			{ method: "POST" },
		);
		expect(response.status).toBe(403);
	});
});

describe("broken model migration route resolution", () => {
	test("an admin scan reaches the scan handler, not the /:id route", async () => {
		const response = await appForRole("admin").request("http://localhost/narrators/broken-models");

		// The /:id route would 404 on a narrator literally named "broken-models"; the scan
		// handler answers 200 with the scan envelope instead.
		expect(response.status).toBe(200);
		const body = (await response.json()) as Record<string, unknown>;
		expect(body).toMatchObject({ groups: expect.any(Array) });
		expect(typeof body.totalBroken).toBe("number");
		expect(typeof body.undoAvailable).toBe("boolean");
	});

	test("an admin gets one count per requested provider prefix", async () => {
		const usage = (query: string) =>
			appForRole("admin").request(
				`http://localhost/narrators/broken-models/provider-usage${query}`,
			);
		const response = await usage("?prefix=nobody-uses-this&prefix=nor-this");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			sessions: { "nobody-uses-this": 0, "nor-this": 0 },
		});
		expect((await usage("")).status).toBe(400);
	});

	test("migrate validates its body before touching any narrator", async () => {
		const response = await appForRole("admin").request(
			"http://localhost/narrators/broken-models/migrate",
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ targetModel: "anthropic:claude-sonnet-4.5", narratorIds: [] }),
			},
		);
		expect(response.status).toBe(400);
	});
});
