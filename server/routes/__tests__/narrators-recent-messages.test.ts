import { expect, test } from "bun:test";
import { CANVAS_DATA_LIMITS } from "@shared/canvas-data";
import { Hono } from "hono";
import { db } from "../../db";
import { narratorMessageRefs, narratorMessages, narrators, users } from "../../db/schema";
import { AppError } from "../../lib/errors";
import { narratorRoutes } from "../narrators";

const createdAt = "2026-12-28T00:00:00.000Z";

function get(userId: string, path: string) {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("user", { sub: userId, role: "user", iat: 0, exp: Number.MAX_SAFE_INTEGER });
		await next();
	});
	app.onError((error, c) =>
		c.json({ error: error.message }, (error instanceof AppError ? error.statusCode : 500) as 400),
	);
	app.route("/narrators", narratorRoutes);
	return app.request(`http://localhost/narrators/${path}`);
}

test("recent messages are plain, bounded text in order, for readers of the session only", async () => {
	for (const id of ["recent-owner", "recent-stranger"])
		await db.insert(users).values({ id, username: id, passwordHash: "x", role: "user", createdAt });
	await db.insert(narrators).values({
		id: "recent",
		ownerUserId: "recent-owner",
		visibility: "private",
		createdAt,
		updatedAt: createdAt,
	});
	const long = "长".repeat(CANVAS_DATA_LIMITS.messageChars + 5);
	const rows = [
		{ role: "user", contentText: "first", createdBy: "recent-owner" },
		{ role: "assistant", contentText: "" },
		{ role: "assistant", contentText: long },
		{ role: "user", contentText: "a notice", createdBy: null },
		{ role: "user", contentText: "continue", createdBy: "recent-owner", origin: "system" },
	] as const;
	for (const [index, row] of rows.entries()) {
		const id = `recent-${index}`;
		await db
			.insert(narratorMessages)
			.values({ ...row, id, narratorId: "recent", contentJson: [], createdAt });
		await db
			.insert(narratorMessageRefs)
			.values({ id: `${id}-ref`, narratorId: "recent", messageId: id, seq: index + 1 });
	}
	const { items } = (await (await get("recent-owner", "recent/recent-messages")).json()) as {
		items: { id: string; role: string; text: string; truncated: boolean }[];
	};
	expect(items.map(({ id, role, truncated }) => [id, role, truncated])).toEqual([
		["recent-0", "user", false],
		["recent-2", "assistant", true],
		["recent-3", "system", false],
		["recent-4", "system", false],
	]);
	expect(items[1].text).toBe(long.slice(0, CANVAS_DATA_LIMITS.messageChars));
	expect(Object.keys(items[0]).sort()).toEqual(["createdAt", "id", "role", "text", "truncated"]);
	const last = await (await get("recent-owner", "recent/recent-messages?limit=1")).json();
	expect(last).toMatchObject({ items: [{ id: "recent-4" }] });
	expect((await get("recent-owner", "recent/recent-messages?limit=0")).status).toBe(400);
	expect((await get("recent-owner", "recent/recent-messages?limit=1000")).status).toBe(400);
	expect((await get("recent-stranger", "recent/recent-messages")).status).toBe(404);
});
