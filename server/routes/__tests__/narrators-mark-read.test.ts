import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { db } from "../../db";
import { backgroundTasks, narrators, users } from "../../db/schema";
import { generateId } from "../../lib/id";
import { backgroundOccupancyStore } from "../../services/background-occupancy-store";
import { backgroundTaskService } from "../../services/background-task-service";
import { narratorService } from "../../services/narrator-service";
import { narratorRoutes } from "../narrators";

const owner = generateId();
const PARENT = generateId();
/** Failed once as a background task, then finished a later turn that nobody has read yet. */
const RESUMED = generateId();
/** The same, from before task rows existed. */
const RESUMED_LEGACY = generateId();
const SESSION = generateId();
const FAILED = generateId();
const endedAt = "2026-01-01T00:00:00.000Z";

const app = new Hono()
	.use("*", async (c, next) => {
		c.set("user", { sub: owner, role: "user", iat: 0, exp: Number.MAX_SAFE_INTEGER });
		await next();
	})
	.route("/narrators", narratorRoutes);

async function markRead(id: string) {
	const response = await app.request(`/narrators/${id}/mark-read`, { method: "PATCH" });
	expect(response.status).toBe(200);
	const [row] = await db
		.select({ substatus: narrators.substatus })
		.from(narrators)
		.where(eq(narrators.id, id));
	return JSON.parse(row?.substatus ?? "null");
}

async function taskStatus(id: string) {
	const { tasks } = await backgroundTaskService.listPageByParent(PARENT);
	return tasks.find((task) => task.id === id)?.effectiveStatus;
}

beforeAll(async () => {
	await db.insert(users).values({
		id: owner,
		username: `mark-read-${owner}`,
		passwordHash: "fixture",
		role: "user",
		createdAt: endedAt,
	});
	const base = { ownerUserId: owner, traits: [], createdAt: endedAt, updatedAt: endedAt };
	const child = {
		...base,
		parentNarratorId: PARENT,
		aclRootNarratorId: PARENT,
		type: "subagent" as const,
		variant: "subagent:general",
		isBackground: true,
		backgroundStatus: "failed" as const,
		backgroundCompletedAt: endedAt,
	};
	await db.insert(narrators).values([
		{ ...base, id: PARENT },
		{ ...base, id: SESSION, substatus: '["unread","suspended"]' },
		{ ...child, id: RESUMED, substatus: '["unread"]' },
		{ ...child, id: RESUMED_LEGACY, substatus: '["unread"]' },
		{ ...child, id: FAILED, substatus: '["error"]', errorMessage: "boom" },
	]);
	await db.insert(backgroundTasks).values({
		id: RESUMED,
		parentNarratorId: PARENT,
		type: "agent",
		status: "failed",
		subagentNarratorId: RESUMED,
		startedAt: endedAt,
		completedAt: endedAt,
		createdAt: endedAt,
		updatedAt: endedAt,
	});
	await backgroundOccupancyStore.start();
});

afterAll(() => backgroundOccupancyStore.stop());

test("reading an ordinary session only drops its unread tag", async () => {
	expect(await markRead(SESSION)).toEqual(["suspended"]);
});

test("reading a resumed subagent keeps its finished status in the parent's task list", async () => {
	for (const id of [RESUMED, RESUMED_LEGACY]) {
		expect(await taskStatus(id)).toBe("completed");
		const tags = await markRead(id);
		expect(tags).not.toContain("unread");
		expect(await taskStatus(id)).toBe("completed");
		// Reading twice changes nothing.
		expect(await markRead(id)).toEqual(tags);
	}
});

test("a read subagent's next turn starts clean and a failed one stays failed", async () => {
	await markRead(RESUMED);
	await narratorService.updateStatus(RESUMED, "working");
	const [row] = await db
		.select({ substatus: narrators.substatus })
		.from(narrators)
		.where(eq(narrators.id, RESUMED));
	expect(row?.substatus).toBe("[]");
	expect(await markRead(FAILED)).toEqual(["error"]);
	expect(await taskStatus(FAILED)).toBe("failed");
});
