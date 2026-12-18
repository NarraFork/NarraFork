/**
 * Data portability and moved tool results: a result in `narrator_tool_outputs` is written back
 * into the archive's `narrator_tool_calls.output_json`, so the archive format stays the same and
 * any importer, older ones included, gets every result. Clearing sessions removes moved results,
 * and an import walks the background move again for the results it brings.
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
const {
	resetToolOutputsBackfillState,
	runToolOutputsTick,
	stopToolOutputsBackfill,
	TOOL_OUTPUTS_JOB,
} = await import("../tool-outputs-backfill");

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
function call(id: string, legacy: string | null) {
	sqlite.run(
		`INSERT INTO narrator_tool_calls (id, narrator_id, message_id, tool_use_id, tool_name, output_json, status, created_at)
		 VALUES (?, 'n', 'm', ?, 'Bash', ?, 'success', ?)`,
		[id, `use-${id}`, legacy, NOW],
	);
}
const legacyOutput = (database: Database, id: string) =>
	database.query("SELECT output_json AS o FROM narrator_tool_calls WHERE id = ?").get(id);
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
afterAll(async () => {
	await stopToolOutputsBackfill();
	if (previousHome === undefined) delete process.env.NARRAFORK_HOME;
	else process.env.NARRAFORK_HOME = previousHome;
	rmSync(testHome, { recursive: true, force: true });
});

test("the archive carries moved results in the ledger column and no side table", async () => {
	session();
	call("moved", null);
	sqlite.run(
		"INSERT INTO narrator_tool_outputs (tool_call_id, output_json) VALUES ('moved', '\"side result\"')",
	);
	call("legacy", '"legacy result"');
	const preview = await archive();
	const snapshot = new Database(preview.snapshotPath, { readonly: true });
	try {
		expect(legacyOutput(snapshot, "moved")).toEqual({ o: '"side result"' });
		expect(legacyOutput(snapshot, "legacy")).toEqual({ o: '"legacy result"' });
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
	expect(legacyOutput(sqlite, "moved")).toEqual({ o: null });
	expect(sideCount()).toBe(1);

	await clearData("sessions");
	expect(sideCount()).toBe(0);
	// A finished move: the import's legacy results need another walk.
	sqlite.run(
		`INSERT INTO maintenance_jobs (job, cursor, complete, updated_at) VALUES (?, 99, 1, ?)
		ON CONFLICT(job) DO UPDATE SET cursor = 99, complete = 1`,
		[TOOL_OUTPUTS_JOB, NOW],
	);
	await applyImport(preview.token, { include, importingUserId: "writer" });
	expect(legacyOutput(sqlite, "moved")).toEqual({ o: '"side result"' });
	expect(legacyOutput(sqlite, "legacy")).toEqual({ o: '"legacy result"' });
	expect(sideCount()).toBe(0);
	expect(
		sqlite
			.query("SELECT cursor, complete FROM maintenance_jobs WHERE job = ?")
			.get(TOOL_OUTPUTS_JOB),
	).toEqual({ cursor: 0, complete: 0 });
	// The background move then takes them to the side table, as readers already see them.
	await stopToolOutputsBackfill();
	resetToolOutputsBackfillState();
	expect(await runToolOutputsTick()).toEqual({ moved: 2, complete: true });
	expect(legacyOutput(sqlite, "moved")).toEqual({ o: null });
	expect(sideCount()).toBe(2);
});
