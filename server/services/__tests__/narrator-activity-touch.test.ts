import { afterEach, describe, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb, getTestDb } from "../../../tests/setup";
import {
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
} from "../../db/schema";
import { messageVersionOf } from "../narrator-runtime-counters";

const { db, sqlite } = getTestDb();
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite }));
const { NARRATOR_ACTIVITY_TOUCH_WINDOW_MS, touchNarratorActivitySync } = await import(
	"../narrator-activity-touch"
);
await import("../narrator-service");
const { narratorPersistence } = await import("../narrator-persistence");

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

function seedNarrator(id: string, updatedAt: string) {
	db.insert(narrators)
		.values({ id, type: "primary", status: "working", createdAt: updatedAt, updatedAt })
		.run();
}

function readNarrator(id: string) {
	return db
		.select({ updatedAt: narrators.updatedAt, version: messageVersionOf(narrators) })
		.from(narrators)
		.where(eq(narrators.id, id))
		.get();
}

afterEach(() => cleanDb(sqlite));

describe("narrator activity touch", () => {
	test("writes a stale updated_at and skips one stamped inside the window", () => {
		const stale = ago(NARRATOR_ACTIVITY_TOUCH_WINDOW_MS + 5_000);
		const fresh = ago(1_000);
		seedNarrator("stale", stale);
		seedNarrator("fresh", fresh);
		const nowMs = Date.now();

		touchNarratorActivitySync(db, ["stale", "fresh"], nowMs);

		expect(readNarrator("stale")?.updatedAt).toBe(new Date(nowMs).toISOString());
		expect(readNarrator("fresh")?.updatedAt).toBe(fresh);
		// One write per window: an immediate second touch is a no-op too.
		touchNarratorActivitySync(db, ["stale"], nowMs + 1_000);
		expect(readNarrator("stale")?.updatedAt).toBe(new Date(nowMs).toISOString());
	});

	test("never moves updated_at backwards and accepts an SQL target", () => {
		const future = new Date(Date.now() + 60 * 60_000).toISOString();
		seedNarrator("future", future);
		seedNarrator("legacy", "2026-01-01 00:00:00");

		touchNarratorActivitySync(db, eq(narrators.status, "working"));

		expect(readNarrator("future")?.updatedAt).toBe(future);
		// A `datetime('now')` value counts as stale and moves to the ISO stamp.
		expect(readNarrator("legacy")?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
	});

	test("a tool result bumps the message version but rewrites the row once a window", async () => {
		const fresh = ago(1_000);
		seedNarrator("owner", fresh);
		db.insert(narratorMessages)
			.values({
				id: "message",
				narratorId: "owner",
				role: "assistant",
				contentJson: [{ type: "tool_use", id: "call", name: "Read", input: {} }],
				createdAt: fresh,
			})
			.run();
		db.insert(narratorMessageRefs)
			.values({ id: "ref", narratorId: "owner", messageId: "message", seq: 1 })
			.run();
		db.insert(narratorToolCalls)
			.values({
				id: "row",
				narratorId: "owner",
				messageId: "message",
				toolUseId: "call",
				toolName: "Read",
				inputJson: {},
				status: "running",
				createdAt: fresh,
			})
			.run();
		const before = readNarrator("owner");

		await narratorPersistence.updateToolCallResult(
			"call",
			{ output: "ok", status: "success" },
			"message",
			"row",
		);

		const after = readNarrator("owner");
		expect(after?.version).toBeGreaterThan(before?.version ?? 0);
		expect(after?.updatedAt).toBe(fresh);
	});
});
