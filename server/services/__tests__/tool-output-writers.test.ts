/**
 * tool-output-writers.test.ts — a written result lands in `narrator_tool_outputs`; a NULL result
 * leaves no side row. A copied call gets a copy of its source's side row, and none when the source
 * has no result.
 */
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { cleanDb } from "../../../tests/setup";
import { insertToolCalls } from "../../../tests/tool-output";
import { narratorMessages } from "../../db/schema";
import { toolOutputSql } from "../../lib/tool-output-sql";
import { copyToolOutputsSync, writeToolOutputSync } from "../tool-call-output";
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
	insertToolCalls(db, {
		id: "call",
		narratorId: "n",
		messageId: "m",
		toolUseId: "use",
		toolName: "Read",
		outputJson: "old result",
		status: "running",
		createdAt: now,
	});
});

const stored = () => ({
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
	db.transaction((tx) => writeToolOutputSync(tx, "call", { text: "a" }));
	expect(stored()).toEqual({ side: '{"text":"a"}', effective: '{"text":"a"}' });
	db.transaction((tx) => writeToolOutputSync(tx, "call", "b"));
	expect(stored().side).toBe('"b"');
	db.transaction((tx) => writeToolOutputSync(tx, "call", null));
	expect(stored()).toEqual({ side: undefined, effective: null });
});

test("a persisted tool result goes to the side table", async () => {
	await narratorService.updateToolCallResult(
		"use",
		{ output: { text: "fresh" }, status: "success" },
		"m",
		"call",
	);
	expect(stored()).toEqual({ side: '{"text":"fresh"}', effective: '{"text":"fresh"}' });
	// A later result with no output leaves no result anywhere.
	await narratorService.updateToolCallResult(
		"use",
		{ status: "fail", errorMessage: "boom" },
		"m",
		"call",
	);
	expect(stored()).toEqual({ side: undefined, effective: null });
});

test("an active-only result write goes to the side table the same way", async () => {
	expect(
		await narratorPersistence.updateToolCallResultIfActive(
			"use",
			{ output: "done", status: "success" },
			"m",
			"call",
		),
	).toBe(true);
	expect(stored()).toEqual({ side: '"done"', effective: '"done"' });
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

test("copyToolOutputsSync gives a copy its source's side row, and none without one", () => {
	const copy = (id: string) =>
		sqlite.run(
			`INSERT INTO narrator_tool_calls
				(id, narrator_id, message_id, tool_use_id, tool_name, input_json, status, output_cleared, created_at)
			SELECT ?, narrator_id, message_id, ?, tool_name, input_json, status, output_cleared, created_at
			FROM narrator_tool_calls WHERE id = 'call'`,
			[id, `use-${id}`],
		);
	const side = (id: string) =>
		(
			sqlite
				.query("SELECT output_json AS o FROM narrator_tool_outputs WHERE tool_call_id = ?")
				.get(id) as { o: string } | null
		)?.o ?? null;
	copy("copied");
	db.transaction((tx) => copyToolOutputsSync(tx, [{ from: "call", to: "copied" }]));
	expect(side("copied")).toBe('"old result"');
	// No result: no side row.
	sqlite.run("DELETE FROM narrator_tool_outputs WHERE tool_call_id = 'call'");
	copy("empty");
	db.transaction((tx) => copyToolOutputsSync(tx, [{ from: "call", to: "empty" }]));
	expect(side("empty")).toBeNull();
});
