/**
 * Changing one's own password through the HTTP route: which sessions survive, what counts
 * against the login failure budget, and what the security page learns about the account.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { db } from "../../db";
import { userIdentities, users } from "../../db/schema";
import { buildAppErrorResponse } from "../../lib/app-error-response";
import { createToken, loginUser, revokeUserSessions } from "../../lib/auth";
import { authAttemptLimiter } from "../../lib/auth-attempt-limiter";
import { eventBus } from "../../lib/event-bus";
import { generateId } from "../../lib/id";
import { logger } from "../../lib/logger";
import { authSessionStore } from "../../services/auth/store";
import { authRoutes } from "../auth";

const app = new Hono();
app.route("/api/auth", authRoutes);
app.onError((error, c) => buildAppErrorResponse(error, c) ?? c.json({ error: "Internal" }, 500));

const OLD = "old-password-1";
const NEW = "new-password-2";
const CREATED_AT = "2026-01-02T03:04:05.678Z";
let userId = "";
let username = "";

function request(path: string, token: string, body?: unknown): Promise<Response> {
	return Promise.resolve(
		app.request(`/api/auth${path}`, {
			method: body === undefined ? "GET" : "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		}),
	);
}
const change = (token: string, currentPassword: string, newPassword = NEW) =>
	request("/me/password", token, { currentPassword, newPassword });
const code = async (response: Response) => ((await response.json()) as { code?: string }).code;

beforeEach(async () => {
	authAttemptLimiter.clearForTests();
	userId = generateId();
	username = `pw-${userId.slice(0, 8)}`;
	await db.insert(users).values({
		id: userId,
		username,
		passwordHash: await Bun.password.hash(OLD, { algorithm: "bcrypt", cost: 4 }),
		role: "user",
		createdAt: CREATED_AT,
	});
});

afterEach(async () => {
	await db.delete(users).where(eq(users.id, userId));
});

describe("POST /api/auth/me/password", () => {
	test("replaces the password, keeps this session and ends the others", async () => {
		const [here, elsewhere] = [await createToken(userId), await createToken(userId)];
		const changed: unknown[] = [];
		const listen = (event: { userId?: string }) => changed.push(event.userId);
		eventBus.on("auth:changed", listen);
		const info = spyOn(logger, "info");
		try {
			const response = await change(here, OLD);
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ ok: true });
			const logged = JSON.stringify(info.mock.calls);
			expect(logged).toContain("User changed their own password");
			expect(logged).not.toContain(OLD);
			expect(logged).not.toContain(NEW);
		} finally {
			info.mockRestore();
			eventBus.off("auth:changed", listen);
		}
		expect(changed).toContain(userId);
		expect((await request("/me", here)).status).toBe(200);
		expect((await request("/me", elsewhere)).status).toBe(401);
		expect(await loginUser(username, NEW, "198.51.100.1")).toHaveProperty("token");
		await expect(loginUser(username, OLD, "198.51.100.1")).rejects.toMatchObject({
			code: "INVALID_CREDENTIALS",
		});
		// The kept session still dies with the next generation bump.
		await revokeUserSessions(userId);
		expect((await request("/me", here)).status).toBe(401);
	});

	test("a wrong current password changes nothing and does not read as a dead session", async () => {
		const [here, elsewhere] = [await createToken(userId), await createToken(userId)];
		const response = await change(here, "wrong-password");
		expect(response.status).toBe(403);
		expect(await code(response)).toBe("CURRENT_PASSWORD_INVALID");
		expect((await request("/me", elsewhere)).status).toBe(200);
		expect(await loginUser(username, OLD, "198.51.100.1")).toHaveProperty("token");
	});

	test("wrong guesses spend the login budget", async () => {
		const here = await createToken(userId);
		for (let i = 0; i < 4; i++) expect((await change(here, "wrong-password")).status).toBe(403);
		expect((await change(here, "wrong-password")).status).toBe(429);
		const locked = await change(here, OLD);
		expect(locked.status).toBe(429);
		expect(await code(locked)).toBe("LOGIN_THROTTLED");
	});

	test("the new password follows the same rules as an administrator's reset", async () => {
		const here = await createToken(userId);
		for (const password of ["short", "密".repeat(25)]) {
			const response = await change(here, OLD, password);
			expect(response.status).toBe(400);
			expect(await code(response)).toBe("VALIDATION_ERROR");
		}
		expect((await change("not-a-session-token", OLD)).status).toBe(401);
	});

	test("does not bring back a session that ended while the request ran", async () => {
		const here = await createToken(userId);
		const read = spyOn(authSessionStore, "findPasswordHash");
		const original = await authSessionStore.findPasswordHash(userId);
		read.mockImplementation(async () => {
			await revokeUserSessions(userId);
			return original;
		});
		try {
			expect((await change(here, OLD)).status).toBe(401);
		} finally {
			read.mockRestore();
		}
		expect((await request("/me", here)).status).toBe(401);
		expect(await loginUser(username, OLD, "198.51.100.1")).toHaveProperty("token");
	});
});

describe("GET /api/auth/me/security", () => {
	const managed = async () =>
		(
			(await (await request("/me/security", await createToken(userId))).json()) as {
				passwordManaged: boolean;
			}
		).passwordManaged;
	const link = (createdAt: string) =>
		db.insert(userIdentities).values({
			id: generateId(),
			userId,
			provider: "corp",
			subject: generateId(),
			createdAt,
		});

	test("tells an account made by a sign-in provider from one that only linked it", async () => {
		expect(await managed()).toBe(false);
		await link("2026-02-01T00:00:00.000Z");
		expect(await managed()).toBe(false);
		await link(CREATED_AT);
		expect(await managed()).toBe(true);
	});
});
