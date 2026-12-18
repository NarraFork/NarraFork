/**
 * Data portability and tool results: a result lives in `narrator_tool_outputs`, and the archive
 * writes it into its own `narrator_tool_calls.output_json`, so the archive format stays the same
 * and any importer, older ones included, gets every result. Clearing sessions removes results,
 * and an import writes the results it brings to side rows.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Every database/file belongs to this disposable fixture, never the running instance.
const previousHome = process.env.NARRAFORK_HOME;
const testHome = mkdtempSync(join(tmpdir(), "narrafork-portability-tool-outputs-"));
process.env.NARRAFORK_HOME = testHome;
const { sqlite } = await import("../../db");
const { applyImport, clearData, exportData, previewImport } = await import("../data-portability");

const NOW = "2026-12-01T00:00:00Z";
const include = { sessions: true, requests: false, providers: false };

function session() {
	sqlite.run(
		`INSERT INTO narrators (id, type, owner_user_id, visibility, write_audience, created_at, updated_at)
		 VALUES ('n', 'primary', 'writer', 'private', 'owner', ?, ?)`,
		[NOW, NOW],
	);
	sqlite.run(
		"INSERT INTO narrator_messages (id, narrator_id, role, content_json, created_at) VALUES ('m', 'n', 'assistant', '[]', ?)",
		[NOW],
	);
}
function call(id: string, result: string | null) {
	sqlite.run(
		`INSERT INTO narrator_tool_calls (id, narrator_id, message_id, tool_use_id, tool_name, status, created_at)
		 VALUES (?, 'n', 'm', ?, 'Bash', 'success', ?)`,
		[id, `use-${id}`, NOW],
	);
	if (result !== null)
		sqlite.run("INSERT INTO narrator_tool_outputs (tool_call_id, output_json) VALUES (?, ?)", [
			id,
			result,
		]);
}
const archivedOutput = (database: Database, id: string) =>
	database.query("SELECT output_json AS o FROM narrator_tool_calls WHERE id = ?").get(id);
const sideOutput = (id: string) =>
	sqlite.query("SELECT output_json AS o FROM narrator_tool_outputs WHERE tool_call_id = ?").get(id);
const sideCount = () =>
	(sqlite.query("SELECT count(*) AS n FROM narrator_tool_outputs").get() as { n: number }).n;

async function archive() {
	const bytes = await readFile((await exportData(include)).zipPath);
	return previewImport(
		bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
		"tool-outputs.zip",
	);
}

beforeEach(() => {
	sqlite.run("DELETE FROM narrator_tool_outputs");
	sqlite.run("DELETE FROM narrator_tool_calls");
	sqlite.run("DELETE FROM narrator_messages");
	sqlite.run("DELETE FROM narrator_runtime");
	sqlite.run("DELETE FROM narrators");
	sqlite.run(
		"INSERT OR IGNORE INTO users (id, username, password_hash, role, created_at) VALUES ('writer', 'writer', 'x', 'admin', ?)",
		[NOW],
	);
});
afterAll(() => {
	if (previousHome === undefined) delete process.env.NARRAFORK_HOME;
	else process.env.NARRAFORK_HOME = previousHome;
	rmSync(testHome, { recursive: true, force: true });
});

test("the archive carries results in the ledger column and no side table", async () => {
	session();
	call("result", '"side result"');
	call("empty", null);
	const preview = await archive();
	const snapshot = new Database(preview.snapshotPath, { readonly: true });
	try {
		expect(archivedOutput(snapshot, "result")).toEqual({ o: '"side result"' });
		expect(archivedOutput(snapshot, "empty")).toEqual({ o: null });
		expect(
			snapshot
				.query(
					"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'narrator_tool_outputs'",
				)
				.get(),
		).toBeNull();
	} finally {
		snapshot.close();
	}
	// The live database is untouched.
	expect(sideCount()).toBe(1);

	await clearData("sessions");
	expect(sideCount()).toBe(0);
	await applyImport(preview.token, { include, importingUserId: "writer" });
	expect(sideOutput("result")).toEqual({ o: '"side result"' });
	expect(sideOutput("empty")).toBeNull();
	expect(sideCount()).toBe(1);
});

test("an import keeps the result of a call that is already local", async () => {
	session();
	call("kept", '"archived result"');
	const preview = await archive();
	sqlite.run(
		"UPDATE narrator_tool_outputs SET output_json = '\"local result\"' WHERE tool_call_id = 'kept'",
	);
	await applyImport(preview.token, { include, importingUserId: "writer" });
	expect(sideOutput("kept")).toEqual({ o: '"local result"' });
	expect(sideCount()).toBe(1);
});
