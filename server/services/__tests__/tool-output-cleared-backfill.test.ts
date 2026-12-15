/**
 * The background walk that flags tool outputs cleared before `output_cleared` existed:
 * it flags exactly the legacy-marker rows, saves its cursor, resumes from it, and stops at
 * the highest rowid it saw when it started.
 */
import { afterAll, beforeEach, expect, test } from "bun:test";
import { clearedToolOutputSql } from "@shared/narrator-blocks/retention";
import { clearedToolOutput } from "@shared/storage-retention";
import { cleanDb } from "../../../tests/setup";
import { db, sqlite } from "../../db";
import { narratorMessages, narrators, narratorToolCalls, users } from "../../db/schema";
import { generateId } from "../../lib/id";
import {
	resetToolOutputClearedBackfillState,
	runToolOutputClearedShard,
	runToolOutputClearedTick,
	SHARD_ROWS,
	stopToolOutputClearedBackfill,
	TOOL_OUTPUT_CLEARED_JOB,
} from "../tool-output-cleared-backfill";

const now = new Date().toISOString();
const owner = "cleared-backfill-owner";
const narratorId = "cleared-backfill-narrator";
const marker = JSON.stringify(clearedToolOutput(now));

beforeEach(async () => {
	await stopToolOutputClearedBackfill();
	cleanDb(sqlite);
	resetToolOutputClearedBackfillState();
	db.insert(users).values({ id: owner, username: owner, passwordHash: "x", createdAt: now }).run();
	db.insert(narrators)
		.values({ id: narratorId, ownerUserId: owner, createdAt: now, updatedAt: now })
		.run();
});
afterAll(async () => {
	await stopToolOutputClearedBackfill();
	cleanDb(sqlite);
});

/** One message with a tool call whose output is written raw, the flag left at its default. */
function addToolCall(id: string, output: string | null): void {
	const messageId = generateId();
	db.insert(narratorMessages)
		.values({ id: messageId, narratorId, role: "assistant", contentJson: [], createdAt: now })
		.run();
	db.insert(narratorToolCalls)
		.values({
			id,
			narratorId,
			messageId,
			toolName: "Read",
			toolUseId: generateId(),
			status: "success",
			createdAt: now,
		})
		.run();
	sqlite
		.query("UPDATE narrator_tool_calls SET output_json = ?, output_cleared = 0 WHERE id = ?")
		.run(output, id);
}

function flagged(): string[] {
	return (
		sqlite
			.query("SELECT id FROM narrator_tool_calls WHERE output_cleared ORDER BY id")
			.all() as Array<{ id: string }>
	).map((row) => row.id);
}

function job(): { cursor: number; complete: number } | null {
	return sqlite
		.query("SELECT cursor, complete FROM maintenance_jobs WHERE job = ?")
		.get(TOOL_OUTPUT_CLEARED_JOB) as { cursor: number; complete: number } | null;
}

test("flags only legacy-marker rows and marks the job complete", async () => {
	addToolCall("a-cleared", marker);
	addToolCall("b-live", JSON.stringify({ text: "[Tool details cleared]" }));
	addToolCall("c-null", null);
	const result = await runToolOutputClearedTick();
	expect(result).toEqual({ flagged: 1, complete: true });
	expect(flagged()).toEqual(["a-cleared"]);
	expect(job()?.complete).toBe(1);
	// Complete is durable: a fresh process state reads it and does nothing.
	resetToolOutputClearedBackfillState();
	expect(await runToolOutputClearedTick()).toEqual({ flagged: 0, complete: true });
});

test("resumes from the saved cursor instead of rescanning", async () => {
	addToolCall("a-cleared", marker);
	const rowid = (
		sqlite.query("SELECT rowid FROM narrator_tool_calls WHERE id = 'a-cleared'").get() as {
			rowid: number;
		}
	).rowid;
	// A cursor already past the row: the resumed walk must not revisit it.
	sqlite
		.query("INSERT INTO maintenance_jobs (job, cursor, complete, updated_at) VALUES (?, ?, 0, ?)")
		.run(TOOL_OUTPUT_CLEARED_JOB, rowid, now);
	expect(await runToolOutputClearedTick()).toEqual({ flagged: 0, complete: true });
	expect(flagged()).toEqual([]);
});

test("a shard covers exactly its rowid window", () => {
	addToolCall("a-cleared", marker);
	const rowid = (
		sqlite.query("SELECT rowid FROM narrator_tool_calls WHERE id = 'a-cleared'").get() as {
			rowid: number;
		}
	).rowid;
	expect(runToolOutputClearedShard(rowid).flagged).toBe(0);
	expect(runToolOutputClearedShard(rowid - 1)).toEqual({
		cursor: rowid - 1 + SHARD_ROWS,
		flagged: 1,
	});
	expect(runToolOutputClearedShard(rowid - 1).flagged).toBe(0);
});

test("readers treat legacy-marker rows as cleared before the backfill flags them", async () => {
	addToolCall("a-cleared", marker);
	addToolCall("b-live", JSON.stringify({ text: "live" }));
	const cleared = () =>
		(
			sqlite
				.query(
					`SELECT id FROM narrator_tool_calls t WHERE ${clearedToolOutputSql("t")} ORDER BY id`,
				)
				.all() as Array<{ id: string }>
		).map((row) => row.id);
	// Not flagged yet: the legacy probe still hides it.
	expect(flagged()).toEqual([]);
	expect(cleared()).toEqual(["a-cleared"]);
	expect((await runToolOutputClearedTick()).complete).toBe(true);
	expect(flagged()).toEqual(["a-cleared"]);
	expect(cleared()).toEqual(["a-cleared"]);
});
