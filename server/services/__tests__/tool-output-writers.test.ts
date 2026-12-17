/**
 * tool-output-writers.test.ts — a written result lands in `narrator_tool_outputs` and the ledger's
 * legacy column is cleared in the same transaction, so readers never see two copies; a NULL result
 * leaves no side row. A copied call gets its result in a side row too, also when the source's
 * result had not moved yet, so no copy is left with a legacy result, and a copied cleared-output
 * marker keeps the copy flagged as cleared.
 */
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { sql } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { narratorMessages, narratorToolCalls } from "../../db/schema";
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

test("copyToolOutputsSync gives a copy a side row, from the source's side row or its own legacy result", () => {
	const copy = (id: string) =>
		sqlite.run(
			`INSERT INTO narrator_tool_calls
				(id, narrator_id, message_id, tool_use_id, tool_name, input_json, output_json, status, created_at)
			SELECT ?, narrator_id, message_id, ?, tool_name, input_json, output_json, status, created_at
			FROM narrator_tool_calls WHERE id = 'call'`,
			[id, `use-${id}`],
		);
	const row = (id: string) =>
		sqlite
			.query(
				`SELECT t.output_json AS legacy,
					(SELECT o.output_json FROM narrator_tool_outputs o WHERE o.tool_call_id = t.id) AS side
				FROM narrator_tool_calls t WHERE t.id = ?`,
			)
			.get(id) as { legacy: string | null; side: string | null };
	// The source's result has not moved: the copy spreads the legacy value.
	copy("unmoved");
	db.transaction((tx) => copyToolOutputsSync(tx, [{ from: "call", to: "unmoved" }]));
	expect(row("unmoved")).toEqual({ legacy: null, side: '"old legacy result"' });
	// The source holds a stale legacy value beside its side row: the side row wins.
	sqlite.run(
		`INSERT INTO narrator_tool_outputs (tool_call_id, output_json) VALUES ('call', '"side"')`,
	);
	copy("moved");
	db.transaction((tx) => copyToolOutputsSync(tx, [{ from: "call", to: "moved" }]));
	expect(row("moved")).toEqual({ legacy: null, side: '"side"' });
	// A cleared-output marker the copy carried over keeps it cleared once the legacy column is gone.
	const cleared =
		'{"_text":"[Tool details cleared]","_payloadClearedAt":"2026-12-01T00:00:00.000Z"}';
	sqlite.run("DELETE FROM narrator_tool_outputs WHERE tool_call_id = 'call'");
	sqlite.run(
		"UPDATE narrator_tool_calls SET output_json = ?, output_cleared = 0 WHERE id = 'call'",
		[cleared],
	);
	copy("cleared");
	db.transaction((tx) => copyToolOutputsSync(tx, [{ from: "call", to: "cleared" }]));
	expect(row("cleared")).toEqual({ legacy: null, side: cleared });
	expect(
		sqlite.query("SELECT output_cleared AS c FROM narrator_tool_calls WHERE id = 'cleared'").get(),
	).toEqual({ c: 1 });
	// No result anywhere: no side row.
	sqlite.run("DELETE FROM narrator_tool_outputs WHERE tool_call_id = 'call'");
	sqlite.run("UPDATE narrator_tool_calls SET output_json = NULL WHERE id = 'call'");
	copy("empty");
	db.transaction((tx) => copyToolOutputsSync(tx, [{ from: "call", to: "empty" }]));
	expect(row("empty")).toEqual({ legacy: null, side: null });
});
