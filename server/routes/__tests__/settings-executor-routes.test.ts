import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type ExecutorRouteSettings, mergeExecutorRouteSettings } from "@shared/executor-routes";
import { Hono } from "hono";
import type { AuthSessionStore } from "../../services/auth/session-store";
import { authMfaStore, authSessionStore, setAuthStores } from "../../services/auth/store";

const { settings, saveSettings, narraforkDir } = await import("../../lib/settings");
const { settingsRoutes } = await import("../settings");
const { AppError } = await import("../../lib/errors");
const snapshot = structuredClone(settings);
const settingsFile = join(narraforkDir, "settings.json");

function app() {
	const instance = new Hono();
	instance.use("*", async (c, next) => {
		c.set("user", {
			sub: "executor-routes-admin",
			role: "admin",
			iat: 0,
			exp: Number.MAX_SAFE_INTEGER,
		});
		await next();
	});
	instance.onError((error) =>
		error instanceof AppError
			? Response.json({ error: error.message }, { status: error.statusCode })
			: Response.json({ error: error.message }, { status: 500 }),
	);
	instance.route("/settings", settingsRoutes);
	return instance;
}

function patch(workspace: unknown) {
	return app().request("/settings", {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ workspace }),
	});
}

beforeEach(() => {
	const store: AuthSessionStore = {
		...authSessionStore,
		findSessionState: async (id) => ({ id, role: "admin", tokenVersion: 0 }),
	};
	setAuthStores({ session: store, mfa: authMfaStore });
	const fresh = structuredClone(snapshot);
	fresh.workspace = { ...fresh.workspace, executorRoutes: undefined };
	saveSettings(fresh);
});
afterEach(() => {
	setAuthStores(undefined);
	saveSettings(structuredClone(snapshot));
});

describe("executor route settings", () => {
	test("each patch changes only the routes it names", async () => {
		// Two admins editing from the same page: neither undoes the other's route.
		expect((await patch({ executorRoutes: { terminal: "executor" } })).status).toBe(200);
		expect((await patch({ executorRoutes: { "exec.background": "inProcess" } })).status).toBe(200);
		const both: ExecutorRouteSettings = { terminal: "executor", "exec.background": "inProcess" };
		expect(settings.workspace?.executorRoutes).toEqual(both);
		expect(JSON.parse(readFileSync(settingsFile, "utf8")).workspace.executorRoutes).toEqual(both);

		// `auto` removes the override; other workspace fields keep their values.
		const localExecutor = settings.workspace?.localExecutor;
		expect((await patch({ executorRoutes: { terminal: "auto" } })).status).toBe(200);
		expect(settings.workspace?.executorRoutes).toEqual({ "exec.background": "inProcess" });
		expect(settings.workspace?.localExecutor).toBe(localExecutor);

		// A patch without routes leaves them alone.
		expect((await patch({ localExecutor: false })).status).toBe(200);
		expect(settings.workspace?.executorRoutes).toEqual({ "exec.background": "inProcess" });
		expect(settings.workspace?.localExecutor).toBe(false);
	});

	test("an unknown capability or choice is refused and changes nothing", async () => {
		expect((await patch({ executorRoutes: { terminal: "executor" } })).status).toBe(200);
		expect((await patch({ executorRoutes: { shell: "executor" } })).status).toBe(400);
		expect((await patch({ executorRoutes: { terminal: "remote" } })).status).toBe(400);
		expect(settings.workspace?.executorRoutes).toEqual({ terminal: "executor" });
	});

	test("merging keeps unnamed routes and drops auto", () => {
		expect(mergeExecutorRouteSettings(undefined, { terminal: "auto" })).toEqual({});
		expect(
			mergeExecutorRouteSettings({ terminal: "executor", search: "inProcess" }, { search: "auto" }),
		).toEqual({ terminal: "executor" });
	});
});
