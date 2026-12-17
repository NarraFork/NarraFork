/**
 * tool-output-writers.test.ts — a written result lands in `narrator_tool_outputs` and the ledger's
 * legacy column is cleared in the same transaction, so readers never see two copies; a NULL result
 * leaves no side row.
 */
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { sql } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { narratorMessages, narratorToolCalls } from "../../db/schema";
import { toolOutputSql } from "../../lib/tool-output-sql";
import { writeToolOutputSync } from "../tool-call-output";
import { getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
await fixture.ready;
const { db, sqlite } = fixture;
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ db, sqlite }));
// Through narrator-service, to avoid the module-init cycle of importing persistence first.
const { narratorService } = await import("../narrator-service");
const { narratorPersistence } = await import("../narrator-persistence");

afterAll(async () => {
	mock.module("../../db", () => realDbModule);
	await fixture.close();
});

const now = "2026-12-17T00:00:00.000Z";

beforeEach(() => {
	cleanDb(sqlite);
	sqlite.run(
		`INSERT INTO narrators (id, traits, created_at, updated_at) VALUES ('n', '["standalone"]', ?, ?)`,
		[now, now],
	);
	db.insert(narratorMessages)
		.values({ id: "m", narratorId: "n", role: "assistant", contentJson: [], createdAt: now })
		.run();
	db.insert(narratorToolCalls)
		.values({
			id: "call",
			narratorId: "n",
			messageId: "m",
			toolUseId: "use",
			toolName: "Read",
			legacyOutputJson: "old legacy result",
			status: "running",
			createdAt: now,
		})
		.run();
});

const stored = () => ({
	legacy: (
		sqlite.query("SELECT output_json AS o FROM narrator_tool_calls WHERE id = 'call'").get() as {
			o: string | null;
		}
	).o,
	side: (
		sqlite
			.query("SELECT output_json AS o FROM narrator_tool_outputs WHERE tool_call_id = 'call'")
			.get() as {
			o: string;
		} | null
	)?.o,
	effective: (
		sqlite
			.query(`SELECT ${toolOutputSql("t")} AS o FROM narrator_tool_calls t WHERE t.id = 'call'`)
			.get() as {
			o: string | null;
		}
	).o,
});

test("writeToolOutputSync upserts the side row and deletes it for a null result", () => {
	db.transaction((tx) => {
		tx.run(sql`UPDATE narrator_tool_calls SET output_json = NULL WHERE id = 'call'`);
		writeToolOutputSync(tx, "call", { text: "a" });
	});
	expect(stored()).toEqual({ legacy: null, side: '{"text":"a"}', effective: '{"text":"a"}' });
	db.transaction((tx) => writeToolOutputSync(tx, "call", "b"));
	expect(stored().side).toBe('"b"');
	db.transaction((tx) => writeToolOutputSync(tx, "call", null));
	expect(stored()).toEqual({ legacy: null, side: undefined, effective: null });
});

test("a persisted tool result goes to the side table and clears the legacy column", async () => {
	await narratorService.updateToolCallResult(
		"use",
		{ output: { text: "fresh" }, status: "success" },
		"m",
		"call",
	);
	expect(stored()).toEqual({
		legacy: null,
		side: '{"text":"fresh"}',
		effective: '{"text":"fresh"}',
	});
	// A later result with no output leaves no result anywhere.
	await narratorService.updateToolCallResult(
		"use",
		{ status: "fail", errorMessage: "boom" },
		"m",
		"call",
	);
	expect(stored()).toEqual({ legacy: null, side: undefined, effective: null });
});

test("an active-only result write moves the result the same way", async () => {
	expect(
		await narratorPersistence.updateToolCallResultIfActive(
			"use",
			{ output: "done", status: "success" },
			"m",
			"call",
		),
	).toBe(true);
	expect(stored()).toEqual({ legacy: null, side: '"done"', effective: '"done"' });
	// The call is settled now, so a second write changes nothing.
	expect(
		await narratorPersistence.updateToolCallResultIfActive(
			"use",
			{ output: "late", status: "success" },
			"m",
			"call",
		),
	).toBe(false);
	expect(stored().side).toBe('"done"');
});
