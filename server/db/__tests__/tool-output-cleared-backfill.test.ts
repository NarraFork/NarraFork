/**
 * `narrator_tool_calls.output_cleared` replaces a prefix probe of a call's result. When
 * `ensureColumns` adds the column (diverged migration history), calls whose result is a cleared
 * marker carry only the marker, so it runs `TOOL_OUTPUT_CLEARED_BACKFILL_SQL` once. These tests
 * pin which rows that statement flags.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
	legacyClearedToolOutputSql,
	TOOL_OUTPUT_CLEARED_BACKFILL_SQL,
} from "@shared/narrator-blocks/retention";
import { clearedToolOutput } from "@shared/storage-retention";
import { ensureColumns } from "../ensure-columns";

const databases: Database[] = [];
afterEach(() => {
	for (const database of databases.splice(0)) database.close();
});

const at = "2026-01-01T00:00:00.000Z";
const marker = JSON.stringify(clearedToolOutput(at));

function legacyDatabase(): Database {
	const database = new Database(":memory:");
	databases.push(database);
	database.run("CREATE TABLE narrator_tool_calls (id TEXT PRIMARY KEY)");
	database.run(
		"CREATE TABLE narrator_tool_outputs (tool_call_id TEXT PRIMARY KEY, output_json TEXT)",
	);
	const call = database.prepare("INSERT INTO narrator_tool_calls VALUES (?)");
	const output = database.prepare("INSERT INTO narrator_tool_outputs VALUES (?, ?)");
	const insert = {
		run(id: string, result: string | null) {
			call.run(id);
			if (result !== null) output.run(id, result);
		},
	};
	insert.run("cleared", marker);
	const reordered = { _payloadClearedAt: at, _text: "[Tool details cleared]" };
	insert.run("cleared-reordered", JSON.stringify(reordered));
	insert.run("live", JSON.stringify({ text: "[Tool details cleared]" }));
	insert.run("null", null);
	// Starts like the marker but is larger than anything retention writes: the byte guard
	// keeps the backfill from loading large payloads, so such a row is not flagged.
	insert.run("lookalike", `${marker.slice(0, -2)}${"x".repeat(1024)}"}`);
	return database;
}

function flagged(database: Database): string[] {
	return (
		database
			.query("SELECT id FROM narrator_tool_calls WHERE output_cleared ORDER BY id")
			.all() as Array<{ id: string }>
	).map((row) => row.id);
}

test("ensureColumns backfills the flag when it adds the column", () => {
	const database = legacyDatabase();
	ensureColumns(database);
	expect(flagged(database)).toEqual(["cleared", "cleared-reordered"]);
});

test("the backfill is idempotent", () => {
	const database = legacyDatabase();
	database.run(
		"ALTER TABLE narrator_tool_calls ADD COLUMN output_cleared INTEGER DEFAULT false NOT NULL",
	);
	expect(database.run(TOOL_OUTPUT_CLEARED_BACKFILL_SQL).changes).toBe(2);
	expect(database.run(TOOL_OUTPUT_CLEARED_BACKFILL_SQL).changes).toBe(0);
	expect(flagged(database)).toEqual(["cleared", "cleared-reordered"]);
});

// SQLite evaluates both sides of a scalar AND, so only a CASE keeps the prefix checks (which read
// the result text) away from results longer than any marker.
test("the probe reads a result's text only when it is marker-sized", () => {
	const probe = legacyClearedToolOutputSql("o");
	expect(probe.startsWith("CASE WHEN octet_length(o) <= 512 THEN ")).toBe(true);
	expect(probe.indexOf("substr(")).toBeGreaterThan(probe.indexOf(" THEN "));
	expect(probe.endsWith(" ELSE FALSE END")).toBe(true);
	const database = new Database(":memory:");
	databases.push(database);
	const flag = (value: string | null) =>
		(database.query(`SELECT ${probe} AS v FROM (SELECT ? AS o)`).get(value) as { v: number }).v;
	expect(flag(marker)).toBe(1);
	expect(flag(`${marker.slice(0, -2)}${"x".repeat(1024)}"}`)).toBe(0);
	expect(flag(null)).toBe(0);
});
