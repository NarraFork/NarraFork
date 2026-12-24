/**
 * Scan start/cancel bodies from a page loaded before a storage category was removed (P5 removed
 * `coordinatorOutputs`): names this server no longer has are dropped instead of failing the
 * request, a selection of only such names selects nothing (never everything), and a malformed
 * body still gets 400.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { AppError } from "../lib/errors";
import type { AuthSessionStore } from "../services/auth/session-store";
import { authMfaStore, authSessionStore, setAuthStores } from "../services/auth/store";
import { parseStorageScanSelection, storageRoutes } from "./storage";

const ADMIN_ACTOR_ID = "scan-selection-admin";
const sessionStoreSeam: AuthSessionStore = {
	...authSessionStore,
	findSessionState: async (id) => ({ id, role: "admin", tokenVersion: 0 }),
};
setAuthStores({ session: sessionStoreSeam, mfa: authMfaStore });

afterAll(() => {
	setAuthStores(undefined);
});

const app = new Hono();
app.use("*", async (c, next) => {
	c.set("user", { sub: ADMIN_ACTOR_ID, role: "admin", iat: 0, exp: 9999999999 });
	await next();
});
app.onError(
	(error) =>
		new Response(JSON.stringify({ error: error.message }), {
			status: error instanceof AppError ? error.statusCode : 500,
		}),
);
app.route("/storage", storageRoutes);

const post = (path: string, body: unknown) =>
	app.request(`/storage${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});

describe("scan selection", () => {
	test("unknown names are dropped; known ones kept; omitted means every category", () => {
		expect(parseStorageScanSelection({})).toEqual({ none: false });
		expect(parseStorageScanSelection(null)).toEqual({ none: false });
		expect(parseStorageScanSelection({ categories: ["coordinatorOutputs", "uploads"] })).toEqual({
			categories: ["uploads"],
			none: false,
		});
		expect(parseStorageScanSelection({ categories: ["coordinatorOutputs"] })).toEqual({
			none: true,
		});
	});

	test("a malformed body is still refused", () => {
		for (const body of [
			{ categories: [] },
			{ categories: [42] },
			{ categories: "uploads" },
			{ categories: [""] },
			{ categories: ["x".repeat(65)] },
			{ categories: Array.from({ length: 65 }, () => "uploads") },
		])
			expect(parseStorageScanSelection(body)).toBeNull();
	});

	test("a stale page naming only a removed category starts and cancels nothing", async () => {
		const started = await post("/scan/start", { categories: ["coordinatorOutputs"] });
		expect(started.status).toBe(200);
		const body = (await started.json()) as {
			started: boolean;
			state: { status: string; categoryJobs: Array<{ status: string }> };
		};
		expect(body.started).toBe(false);
		expect(body.state.status).not.toBe("running");
		expect(body.state.categoryJobs.every((job) => job.status !== "running")).toBe(true);
		expect((await post("/scan/cancel", { categories: ["coordinatorOutputs"] })).status).toBe(200);
		// A removed name beside a known one: the known one is cancelled as asked.
		expect(
			(await post("/scan/cancel", { categories: ["coordinatorOutputs", "uploads"] })).status,
		).toBe(200);
		expect((await post("/scan/start", { categories: [42] })).status).toBe(400);
	});
});

test("a stale page may still ask to clean worktrees; nothing is removed", async () => {
	const response = await post("/cleanup", { target: "worktrees" });
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ ok: true, removed: 0, freedBytes: 0 });
});
