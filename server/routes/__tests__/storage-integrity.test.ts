import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
	type DatabaseIntegrityState,
	unsupportedDatabaseIntegrityState,
} from "@shared/database-integrity";
import { Hono } from "hono";
import * as checks from "../../db/integrity-check";
import { buildAppErrorResponse } from "../../lib/app-error-response";
import { authMfaStore, authSessionStore, setAuthStores } from "../../services/auth/store";
import { createDatabaseIntegrityRoutes, storageRoutes } from "../storage";

setAuthStores({
	session: {
		...authSessionStore,
		findSessionState: async (id) => ({
			id,
			role: id === "admin" ? "admin" : "user",
			tokenVersion: 0,
		}),
	},
	mfa: authMfaStore,
});

const running: DatabaseIntegrityState = {
	...unsupportedDatabaseIntegrityState,
	status: "running",
	id: "current",
	mode: "quick",
	startedAt: 123,
};
const status = spyOn(checks, "getDatabaseIntegrityState").mockReturnValue(running);
const start = spyOn(checks, "startDatabaseIntegrityCheck").mockReturnValue(running);
const cancel = spyOn(checks, "cancelDatabaseIntegrityCheck").mockReturnValue(running);
afterAll(() => {
	setAuthStores(undefined);
	status.mockRestore();
	start.mockRestore();
	cancel.mockRestore();
});
beforeEach(() => {
	status.mockClear();
	start.mockClear();
	cancel.mockClear();
});

const prefix = "/api/storage/database/integrity";
function appFor(backend: "sqlite" | "postgres") {
	const app = new Hono();
	app.use("*", async (c, next) => {
		const sub = c.req.header("x-test-actor");
		// Even a stale admin claim must not grant access after demotion.
		if (sub) c.set("user", { sub, role: "admin", iat: 0, exp: Number.MAX_SAFE_INTEGER });
		await next();
	});
	app.onError((error, c) => buildAppErrorResponse(error, c) ?? c.json({ error: "Internal" }, 500));
	if (backend === "postgres") app.route(prefix, createDatabaseIntegrityRoutes(backend));
	else app.route("/api/storage", storageRoutes);
	return (action: string, body?: unknown, actor: string | null = "admin") =>
		app.request(`${prefix}/${action}`, {
			method: action === "status" ? "GET" : "POST",
			headers: { "content-type": "application/json", ...(actor && { "x-test-actor": actor }) },
			body: typeof body === "string" ? body : JSON.stringify(body),
		});
}

function expectNoChecks() {
	expect(status).not.toHaveBeenCalled();
	expect(start).not.toHaveBeenCalled();
	expect(cancel).not.toHaveBeenCalled();
}

const sqlite = appFor("sqlite");
const postgres = appFor("postgres");

describe("administrator database integrity API", () => {
	test("checks administrator access before disclosing support or dispatching", async () => {
		for (const request of [sqlite, postgres]) {
			for (const action of ["status", "start", "cancel"]) {
				expect((await request(action, undefined, null)).status).toBe(401);
				expect((await request(action, undefined, "user")).status).toBe(403);
			}
		}
		expectNoChecks();
	});

	test("rejects malformed, ambiguous and oversized writes without dispatching", async () => {
		for (const action of ["start", "cancel"]) {
			for (const body of ["{", {}, { mode: "full", id: "current" }]) {
				expect((await sqlite(action, body)).status).toBe(400);
			}
			expect((await sqlite(action, { padding: "x".repeat(1024) })).status).toBe(413);
		}
		expect((await sqlite("start", { mode: "auto" })).status).toBe(400);
		for (const id of [42, "", " ", "x".repeat(129)]) {
			expect((await sqlite("cancel", { id })).status).toBe(400);
		}
		expectNoChecks();
	});

	test("returns the current state even for duplicate starts and stale cancellations", async () => {
		const response = await sqlite("status");
		expect(await response.json()).toEqual({ state: running });
		expect(status).toHaveBeenCalledTimes(1);
		expect(start).not.toHaveBeenCalled();
		for (const mode of ["quick", "full"]) {
			expect(await (await sqlite("start", { mode })).json()).toEqual({ state: running });
		}
		expect(start.mock.calls).toEqual([["quick"], ["full"]]);
		expect(await (await sqlite("cancel", { id: "stale" })).json()).toEqual({ state: running });
		expect(cancel).toHaveBeenCalledWith("stale");
		const cancelling = { ...running, status: "cancelling" } as const;
		cancel.mockReturnValueOnce(cancelling);
		const cancelled = await sqlite("cancel", { id: "current" });
		expect(await cancelled.json()).toEqual({ state: cancelling });
		expect(cancel).toHaveBeenCalledWith("current");
	});

	test("PostgreSQL reports unsupported and refuses writes without calling SQLite", async () => {
		const response = await postgres("status");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ state: unsupportedDatabaseIntegrityState });
		for (const result of [
			await postgres("start", { mode: "quick" }),
			await postgres("cancel", { id: "current" }),
		]) {
			expect(result.status).toBe(501);
			expect(await result.json()).toMatchObject({ code: "DATABASE_INTEGRITY_UNSUPPORTED" });
		}
		expectNoChecks();
	});
});
