import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { Hono } from "hono";
import { cleanDb } from "../../../tests/setup";
import { userPreferences, users } from "../../db/schema";
import {
	closeRuntimeTestDb,
	getRuntimeTestDb,
} from "../../services/__tests__/agent-runtime-test-database";

const { db, sqlite, ready } = getRuntimeTestDb();
await ready;
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDbModule, db, sqlite }));

const { userPreferencesRoutes } = await import("../user-preferences");
const { buildAppErrorResponse } = await import("../../lib/app-error-response");

const app = new Hono();
app.use("*", async (c, next) => {
	c.set("user", { sub: "user-file-open", role: "user", iat: 0, exp: 0 });
	await next();
});
app.route("/user-preferences", userPreferencesRoutes);
app.onError((err, c) => buildAppErrorResponse(err, c) ?? c.json({ error: String(err) }, 500));

const sampleConfig = {
	defaults: { text: "narrafork", image: "custom-vscode" },
	openers: [
		{ id: "custom-vscode", label: "VS Code", command: "code", args: "--reuse-window {path}" },
	],
};

describe("fileOpenConfig user preference", () => {
	beforeEach(() => {
		cleanDb(sqlite);
		db.insert(users)
			.values({
				id: "user-file-open",
				username: "user-file-open",
				passwordHash: "hash",
				role: "user",
				createdAt: "2026-01-01T00:00:00.000Z",
			})
			.run();
	});

	afterAll(async () => {
		await closeRuntimeTestDb(sqlite);
		mock.module("../../db", () => realDbModule);
		mock.restore();
	});

	it("defaults to empty config and round-trips via both UI and detail endpoints", async () => {
		const initial = await app.request("/user-preferences/ui");
		expect(initial.status).toBe(200);
		expect((await initial.json()).fileOpenConfig).toEqual({ defaults: {}, openers: [] });

		const patchUi = await app.request("/user-preferences/ui", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ fileOpenConfig: sampleConfig }),
		});
		expect(patchUi.status).toBe(200);
		expect((await patchUi.json()).fileOpenConfig).toEqual(sampleConfig);

		const detail = await app.request("/user-preferences");
		expect((await detail.json()).fileOpenConfig).toEqual(sampleConfig);

		const detailRow = await db.query.userPreferences.findFirst({
			where: (t, { eq }) => eq(t.userId, "user-file-open"),
		});
		expect(JSON.parse(detailRow!.fileOpenConfig)).toEqual(sampleConfig);

		// The hand-written detail SQL upsert also accepts the field.
		const patchDetail = await app.request("/user-preferences", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				fileOpenConfig: {
					defaults: { markdown: "system" },
					openers: [],
				},
			}),
		});
		expect(patchDetail.status).toBe(200);
		expect((await patchDetail.json()).fileOpenConfig).toEqual({
			defaults: { markdown: "system" },
			openers: [],
		});
	});

	it("rejects invalid commands, duplicate ids, dangling references and unknown categories", async () => {
		for (const fileOpenConfig of [
			{ defaults: {}, openers: [{ id: "custom-a", label: "Bad", command: "x; rm", args: "" }] },
			{
				defaults: {},
				openers: [
					{ id: "custom-a", label: "A", command: "code", args: "" },
					{ id: "custom-a", label: "B", command: "idea", args: "" },
				],
			},
			{ defaults: { text: "custom-missing" }, openers: [] },
			{ defaults: { nonexistentCategory: "narrafork" }, openers: [] },
		]) {
			const res = await app.request("/user-preferences/ui", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ fileOpenConfig }),
			});
			expect(res.status).toBe(400);
		}
		void userPreferences;
	});
});
