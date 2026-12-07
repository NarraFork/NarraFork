/**
 * draw.io 路由的并发与上限语义。
 *
 * 鉴权/权限矩阵由通用中间件覆盖（其它路由测试已经在守）；这里只测 drawio 特有
 * 的那部分：**409 冲突体**、有界请求体、selection 的 best-effort、版本恢复。
 *
 * 直接打路由实例（不经过完整 app），这样测试不依赖数据库会话设施。
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { db } from "../../db";
import { narrators, users } from "../../db/schema";
import { buildAppErrorResponse } from "../../lib/app-error-response";
import {
	applyOperations,
	createSession,
	flushPersistence,
	getSessionState,
	resetSessionsForTests,
} from "../../lib/drawio/session";
import { generateId } from "../../lib/id";
import { DRAWIO_REQUEST_BODY_LIMIT } from "../../lib/validators/drawio";
import { narratorDrawioRoutes } from "../narrator-drawio";

const NOW = "2026-12-06T00:00:00.000Z";

/** 每个测试自己造一个人和会话，互不干扰（隔离库由 tests/preload.ts 提供）。 */
let NARRATOR = "";
let USER = "";

function buildRouter() {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("user", { sub: USER, role: "user", iat: 0, exp: Number.MAX_SAFE_INTEGER });
		await next();
	});
	app.route("/api/narrators", narratorDrawioRoutes);
	app.onError((error, c) => buildAppErrorResponse(error, c) ?? c.text("Internal error", 500));
	return app;
}

function jsonRequest(method: string, body: unknown): RequestInit {
	return {
		method,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	};
}

async function makeNarrator(): Promise<{ userId: string; narratorId: string }> {
	const userId = generateId();
	await db.insert(users).values({
		id: userId,
		username: `drawio${userId.replace(/[^A-Za-z0-9]/g, "")}`,
		passwordHash: "x",
		role: "user",
		createdAt: NOW,
	});
	const narratorId = generateId();
	await db.insert(narrators).values({
		id: narratorId,
		ownerUserId: userId,
		visibility: "private",
		status: "idle",
		cwd: "/tmp",
		createdAt: NOW,
		updatedAt: NOW,
	});
	return { userId, narratorId };
}

beforeEach(async () => {
	resetSessionsForTests();
	await flushPersistence();
	const made = await makeNarrator();
	USER = made.userId;
	NARRATOR = made.narratorId;
});

describe("drawio session routes", () => {
	test("creates a session, reads it back, and lists it", async () => {
		const app = buildRouter();
		const created = await app.request(
			`/api/narrators/${NARRATOR}/drawio-sessions`,
			jsonRequest("POST", { title: "Login flow" }),
		);
		expect(created.status).toBe(201);
		const summary = (await created.json()) as { id: string; revision: number; title: string };
		expect(summary.title).toBe("Login flow");
		expect(summary.revision).toBe(1);

		const read = await app.request(`/api/narrators/${NARRATOR}/drawio-sessions/${summary.id}`);
		expect(read.status).toBe(200);
		const state = (await read.json()) as { xml: string; revision: number };
		expect(state.revision).toBe(1);
		expect(state.xml).toContain("<mxfile");

		const listed = await app.request(`/api/narrators/${NARRATOR}/drawio-sessions`);
		expect(listed.status).toBe(200);
		const { sessions } = (await listed.json()) as { sessions: Array<{ id: string }> };
		expect(sessions.map((s) => s.id)).toEqual([summary.id]);
	});

	test("returns 404 for an unknown session", async () => {
		const app = buildRouter();
		const response = await app.request(`/api/narrators/${NARRATOR}/drawio-sessions/nope`);
		expect(response.status).toBe(404);
	});

	test("answers a stale base revision with 409 and the server revision", async () => {
		const app = buildRouter();
		const summary = await createSession(NARRATOR, { title: "Conflict" });
		// 服务端推进到 revision 2，而面板仍以为自己停在 1。
		const applied = await applyOperations(NARRATOR, summary.id, {
			baseRevision: 1,
			operations: [{ op: "add", cell: { id: "n1", value: "A", x: 10, y: 10, w: 120, h: 60 } }],
		});
		expect(applied.ok).toBe(true);

		const state = await getSessionState(NARRATOR, summary.id);
		const response = await app.request(
			`/api/narrators/${NARRATOR}/drawio-sessions/${summary.id}/state`,
			jsonRequest("POST", { baseRevision: 1, xml: state?.xml }),
		);
		expect(response.status).toBe(409);
		const conflict = (await response.json()) as { revision: number; updatedBy: string };
		expect(conflict.revision).toBe(2);
		expect(conflict.updatedBy).toBe("agent");
	});

	test("accepts a matching base revision and reports the new revision", async () => {
		const app = buildRouter();
		const summary = await createSession(NARRATOR, { title: "Hand edit" });
		const before = await getSessionState(NARRATOR, summary.id);
		const response = await app.request(
			`/api/narrators/${NARRATOR}/drawio-sessions/${summary.id}/state`,
			jsonRequest("POST", { baseRevision: 1, xml: before?.xml }),
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as { revision: number };
		expect(body.revision).toBe(2);
	});

	test("rejects a request body over the bound instead of buffering it", async () => {
		const app = buildRouter();
		const summary = await createSession(NARRATOR, { title: "Too big" });
		const oversized = "x".repeat(DRAWIO_REQUEST_BODY_LIMIT + 1024);
		const response = await app.request(
			`/api/narrators/${NARRATOR}/drawio-sessions/${summary.id}/state`,
			jsonRequest("POST", { baseRevision: 1, xml: oversized }),
		);
		expect(response.status).toBe(413);
	});

	test("treats a selection update as best-effort rather than an error", async () => {
		const app = buildRouter();
		const summary = await createSession(NARRATOR, { title: "Selection" });
		const ok = await app.request(
			`/api/narrators/${NARRATOR}/drawio-sessions/${summary.id}/selection`,
			jsonRequest("PATCH", { cellIds: ["n1", "n2"] }),
		);
		expect(ok.status).toBe(200);
		expect(((await ok.json()) as { ok: boolean }).ok).toBe(true);

		// 会话不存在时也不该把面板的错误提示点炸。
		const missing = await app.request(
			`/api/narrators/${NARRATOR}/drawio-sessions/ghost/selection`,
			jsonRequest("PATCH", { cellIds: ["n1"] }),
		);
		expect(missing.status).toBe(200);
		expect(((await missing.json()) as { ok: boolean }).ok).toBe(false);
	});

	test("lists versions and restores one as a new revision", async () => {
		const app = buildRouter();
		const summary = await createSession(NARRATOR, { title: "Versions" });
		await applyOperations(NARRATOR, summary.id, {
			baseRevision: 1,
			operations: [{ op: "add", cell: { id: "n1", value: "First", x: 0, y: 0, w: 100, h: 40 } }],
		});

		const listed = await app.request(
			`/api/narrators/${NARRATOR}/drawio-sessions/${summary.id}/versions`,
		);
		expect(listed.status).toBe(200);
		const { versions } = (await listed.json()) as { versions: Array<{ id: string }> };
		expect(versions.length).toBeGreaterThanOrEqual(2);

		const target = versions[versions.length - 1];
		const restored = await app.request(
			`/api/narrators/${NARRATOR}/drawio-sessions/${summary.id}/versions/${target.id}/restore`,
			{ method: "POST" },
		);
		expect(restored.status).toBe(200);
		const body = (await restored.json()) as { revision: number };
		// 恢复是追加：版本号必须比恢复前更大，历史不能被改写。
		expect(body.revision).toBeGreaterThan(2);
	});

	test("closes a session so it disappears from the list", async () => {
		const app = buildRouter();
		const summary = await createSession(NARRATOR, { title: "Close me" });
		const closed = await app.request(`/api/narrators/${NARRATOR}/drawio-sessions/${summary.id}`, {
			method: "DELETE",
		});
		expect(closed.status).toBe(200);
		const listed = await app.request(`/api/narrators/${NARRATOR}/drawio-sessions`);
		const { sessions } = (await listed.json()) as { sessions: unknown[] };
		expect(sessions).toHaveLength(0);
	});
});
