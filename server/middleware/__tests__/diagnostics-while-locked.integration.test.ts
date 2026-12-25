/**
 * The read-only diagnostics through the real app while the session read fails, as it does when
 * the database file is locked: they open for an administrator this process already knows, and for
 * nobody else. Every other route keeps failing with DB_BUSY.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { app } from "../../app";
import { db } from "../../db";
import { users } from "../../db/schema";
import { createToken, revokeUserSessions } from "../../lib/auth";
import { DbReadTaskTimeoutError } from "../../lib/db-worker/pool";
import { eventBus } from "../../lib/event-bus";
import { generateId } from "../../lib/id";
import { authSessionStore } from "../../services/auth/store";
import {
	REMEMBERED_ADMIN_MAX_AGE_MS,
	rememberedAdmin,
	rememberSessionCheck,
	resetRememberedAdminsForTests,
	sessionCheckGeneration,
} from "../remembered-admins";

const MAIN_THREAD = "/api/diagnostics/main-thread";
const LOCKS = "/api/storage/database/lock-diagnostics";

let lock: ReturnType<typeof spyOn<typeof authSessionStore, "findSessionByTokenHash">> | undefined;

/** What a reader worker's failure looks like when the file is locked. */
function lockDatabase(
	error: Error = Object.assign(new Error("read failed"), { code: "SQLITE_BUSY" }),
) {
	lock = spyOn(authSessionStore, "findSessionByTokenHash").mockImplementation(async () => {
		throw error;
	});
}

async function session(role: "admin" | "user"): Promise<{ id: string; token: string }> {
	const id = generateId();
	await db.insert(users).values({
		id,
		username: id,
		role,
		passwordHash: "fixture",
		createdAt: new Date().toISOString(),
	});
	return { id, token: await createToken(id) };
}

const request = async (path: string, token: string, method = "GET") =>
	await app.request(path, { method, headers: { Authorization: `Bearer ${token}` } });

beforeEach(resetRememberedAdminsForTests);
afterEach(() => {
	lock?.mockRestore();
	lock = undefined;
});

describe("diagnostics while the database is locked", () => {
	test("open for an administrator verified before the lock; other routes stay DB_BUSY", async () => {
		const admin = await session("admin");
		expect((await request("/api/auth/me", admin.token)).status).toBe(200);
		lockDatabase();
		const report = await request(MAIN_THREAD, admin.token);
		expect(report.status).toBe(200);
		expect(await report.json()).toMatchObject({ enabled: false });
		const locks = await request(LOCKS, admin.token);
		expect(locks.status).toBe(200);
		expect(await locks.json()).toMatchObject({ backend: "sqlite", journalMode: "wal" });

		for (const [path, method] of [
			["/api/settings", "GET"],
			["/api/storage/database/integrity/status", "GET"],
			[MAIN_THREAD, "DELETE"],
		] as const) {
			const other = await request(path, admin.token, method);
			expect(other.status).toBe(503);
			expect(await other.json()).toMatchObject({ code: "DB_BUSY" });
		}
	});

	test("also open when the reader pool gives no answer in time", async () => {
		const admin = await session("admin");
		await request(MAIN_THREAD, admin.token);
		lockDatabase(new DbReadTaskTimeoutError("Authentication read timed out"));
		expect((await request(MAIN_THREAD, admin.token)).status).toBe(200);
	});

	test("stay closed to a session never verified here, a normal user and no session", async () => {
		const admin = await session("admin");
		const user = await session("user");
		expect((await request(MAIN_THREAD, user.token)).status).toBe(403);
		lockDatabase();
		expect((await request(MAIN_THREAD, admin.token)).status).toBe(503);
		expect((await request(MAIN_THREAD, user.token)).status).toBe(503);
		expect((await app.request(MAIN_THREAD)).status).toBe(401);
		expect((await app.request(LOCKS)).status).toBe(401);
	});

	test("close at once after a sign-out everywhere, a role change or a refused session", async () => {
		const revoked = await session("admin");
		await request(MAIN_THREAD, revoked.token);
		await revokeUserSessions(revoked.id);
		const demoted = await session("admin");
		await request(MAIN_THREAD, demoted.token);
		await db.update(users).set({ role: "user" }).where(eq(users.id, demoted.id));
		// Even with no event, the next live check that answers forgets the session.
		expect((await request(MAIN_THREAD, demoted.token)).status).toBe(403);
		lockDatabase();
		expect((await request(MAIN_THREAD, revoked.token)).status).toBe(503);
		expect((await request(MAIN_THREAD, demoted.token)).status).toBe(503);
	});

	test("the live answer always wins over the remembered session", async () => {
		const admin = await session("admin");
		await request(MAIN_THREAD, admin.token);
		lock = spyOn(authSessionStore, "findSessionByTokenHash").mockResolvedValue(null);
		expect((await request(MAIN_THREAD, admin.token)).status).toBe(401);
		lock.mockRestore();
		lockDatabase();
		expect((await request(MAIN_THREAD, admin.token)).status).toBe(503);
	});
});

describe("remembered administrator sessions", () => {
	const now = Date.now();
	const payload = {
		sub: "u1",
		role: "admin" as const,
		iat: 0,
		exp: Math.floor(now / 1000) + 24 * 3600,
		sid: "s1",
		sessionStart: Math.floor(now / 1000) - 60,
	};

	test("last an hour, and never past the session's own expiry", () => {
		rememberSessionCheck("nfs_a", payload, sessionCheckGeneration(), now);
		expect(rememberedAdmin("nfs_a", now + REMEMBERED_ADMIN_MAX_AGE_MS)?.sub).toBe("u1");
		expect(rememberedAdmin("nfs_a", now + REMEMBERED_ADMIN_MAX_AGE_MS + 1)).toBeUndefined();
		const ending = { ...payload, exp: Math.floor(now / 1000) + 60 };
		rememberSessionCheck("nfs_b", ending, sessionCheckGeneration(), now);
		expect(rememberedAdmin("nfs_b", now + 61_000)).toBeUndefined();
	});

	test("a check that began before a revocation is not remembered", () => {
		const generation = sessionCheckGeneration();
		eventBus.emit({ type: "auth:changed", userId: "u1" });
		rememberSessionCheck("nfs_c", payload, generation, now);
		expect(rememberedAdmin("nfs_c", now)).toBeUndefined();
	});
});
