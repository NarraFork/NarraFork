/**
 * Data portability carries the narrator context blobs: an archive brings its side rows, an
 * overwritten session drops the local side row (it would shadow the incoming values), and an
 * archive from before the side table imports its legacy columns, which readers fall back to and
 * the background split is reset to move.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Every database/file belongs to this disposable fixture, never the running instance.
const previousHome = process.env.NARRAFORK_HOME;
const testHome = mkdtempSync(join(tmpdir(), "narrafork-portability-blobs-"));
process.env.NARRAFORK_HOME = testHome;
const { db, sqlite } = await import("../../db");
const { applyImport, clearData, exportData, previewImport } = await import("../data-portability");
const { readNarratorContextBlobSync } = await import("../narrator-context-blobs");
const { NARRATOR_CONTEXT_BLOBS_JOB, stopNarratorContextBlobsBackfill } = await import(
	"../narrator-context-blobs-backfill"
);

const NOW = "2026-12-01T00:00:00Z";
const include = { sessions: true, requests: false, providers: false };

function narrator(id: string, legacyPrompt: string | null = null) {
	sqlite.run(
		`INSERT INTO narrators (id, type, owner_user_id, visibility, write_audience, system_prompt,
		 created_at, updated_at) VALUES (?, 'primary', 'writer', 'private', 'owner', ?, ?, ?)`,
		[id, legacyPrompt, NOW, NOW],
	);
}
function sideRow(id: string, prompt: string | null) {
	sqlite.run(
		"INSERT OR REPLACE INTO narrator_context_blobs (narrator_id, system_prompt) VALUES (?, ?)",
		[id, prompt],
	);
}
const side = (id: string) =>
	sqlite
		.query("SELECT system_prompt AS p FROM narrator_context_blobs WHERE narrator_id = ?")
		.get(id);
const legacy = (id: string) =>
	sqlite.query("SELECT system_prompt AS p FROM narrators WHERE id = ?").get(id);
const job = () =>
	sqlite
		.query("SELECT cursor, complete FROM maintenance_jobs WHERE job = ?")
		.get(NARRATOR_CONTEXT_BLOBS_JOB);

async function archive() {
	const bytes = await readFile((await exportData(include)).zipPath);
	return previewImport(
		bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
		"blobs.zip",
	);
}
function alterSnapshot(snapshotPath: string, change: (snapshot: Database) => void) {
	const snapshot = new Database(snapshotPath);
	try {
		change(snapshot);
	} finally {
		snapshot.close();
	}
}

beforeEach(async () => {
	await stopNarratorContextBlobsBackfill();
	sqlite.run("DELETE FROM narrator_context_blobs");
	sqlite.run("DELETE FROM narrator_runtime");
	sqlite.run("DELETE FROM narrators");
	sqlite.run("DELETE FROM maintenance_jobs");
	sqlite.run(
		"INSERT OR IGNORE INTO users (id, username, password_hash, role, created_at) VALUES ('writer', 'writer', 'x', 'admin', ?)",
		[NOW],
	);
});
afterAll(async () => {
	await stopNarratorContextBlobsBackfill();
	if (previousHome === undefined) delete process.env.NARRAFORK_HOME;
	else process.env.NARRAFORK_HOME = previousHome;
	rmSync(testHome, { recursive: true, force: true });
});

test("an archive round-trips split and unsplit narrators as they read", async () => {
	narrator("split");
	sideRow("split", "side prompt");
	narrator("unsplit", "legacy prompt");
	const preview = await archive();
	await clearData("sessions");
	expect(side("split")).toBeNull();
	await applyImport(preview.token, { include, importingUserId: "writer" });
	expect(side("split")).toEqual({ p: "side prompt" });
	expect(readNarratorContextBlobSync(db, "split")?.systemPrompt).toBe("side prompt");
	expect(readNarratorContextBlobSync(db, "unsplit")?.systemPrompt).toBe("legacy prompt");
	// Legacy values came in, so the background split walks the table again.
	expect(job()).toEqual({ cursor: 0, complete: 0 });
});

test("an overwrite replaces the local side row with the archive's values", async () => {
	narrator("s", "archived legacy prompt");
	const preview = await archive();
	// Locally the session was split and rewritten since the export.
	sqlite.run("UPDATE narrators SET system_prompt = NULL WHERE id = 's'");
	sideRow("s", "local prompt");
	await applyImport(preview.token, {
		include,
		importingUserId: "writer",
		conflictDefault: "overwrite",
	});
	expect(side("s")).toBeNull();
	expect(legacy("s")).toEqual({ p: "archived legacy prompt" });
	expect(readNarratorContextBlobSync(db, "s")?.systemPrompt).toBe("archived legacy prompt");
});

test("an archive from before the side table imports its legacy columns", async () => {
	narrator("old", "old archive prompt");
	const preview = await archive();
	alterSnapshot(preview.snapshotPath, (snapshot) =>
		snapshot.run("DROP TABLE narrator_context_blobs"),
	);
	await clearData("sessions");
	await applyImport(preview.token, { include, importingUserId: "writer" });
	expect(side("old")).toBeNull();
	expect(readNarratorContextBlobSync(db, "old")?.systemPrompt).toBe("old archive prompt");
	expect(job()).toEqual({ cursor: 0, complete: 0 });
});

test("the archive also carries side rows in the legacy columns for a pre-split importer", async () => {
	narrator("split");
	sideRow("split", "side prompt");
	narrator("cleared", "stale legacy prompt");
	sideRow("cleared", null);
	narrator("unsplit", "legacy prompt");
	const preview = await archive();
	const snapshot = new Database(preview.snapshotPath, { readonly: true });
	try {
		const prompt = (id: string) =>
			snapshot.query("SELECT system_prompt AS p FROM narrators WHERE id = ?").get(id);
		expect(prompt("split")).toEqual({ p: "side prompt" });
		// A side row's NULL is the value, not a gap to fill from the legacy column.
		expect(prompt("cleared")).toEqual({ p: null });
		expect(prompt("unsplit")).toEqual({ p: "legacy prompt" });
		// The build-only index is gone again: the archive's schema is unchanged.
		expect(snapshot.query("SELECT name FROM sqlite_master WHERE type = 'index'").all()).toEqual([]);
	} finally {
		snapshot.close();
	}
	// The live database is untouched.
	expect(legacy("split")).toEqual({ p: null });
	expect(legacy("cleared")).toEqual({ p: "stale legacy prompt" });
});

test("the summary travels like the other blobs, and an older side row keeps its legacy summary", async () => {
	narrator("moved");
	sqlite.run(
		"INSERT INTO narrator_context_blobs (narrator_id, context_summary) VALUES ('moved', 'side summary')",
	);
	// Split before the summary moved: the side row has none, the legacy column still has it.
	narrator("older");
	sideRow("older", "side prompt");
	sqlite.run("UPDATE narrators SET context_summary = 'legacy summary' WHERE id = 'older'");
	const preview = await archive();
	const snapshot = new Database(preview.snapshotPath, { readonly: true });
	try {
		const summary = (id: string) =>
			snapshot.query("SELECT context_summary AS s FROM narrators WHERE id = ?").get(id);
		expect(summary("moved")).toEqual({ s: "side summary" });
		expect(summary("older")).toEqual({ s: "legacy summary" });
	} finally {
		snapshot.close();
	}
	await clearData("sessions");
	await applyImport(preview.token, { include, importingUserId: "writer" });
	expect(readNarratorContextBlobSync(db, "moved")?.contextSummary).toBe("side summary");
	expect(readNarratorContextBlobSync(db, "older")?.contextSummary).toBe("legacy summary");
	expect(readNarratorContextBlobSync(db, "older")?.systemPrompt).toBe("side prompt");
});

test("the archive carries the runtime revision in the legacy column, and clearing drops runtime rows", async () => {
	narrator("bumped");
	narrator("seed");
	sqlite.run("UPDATE narrators SET model_history_revision = 5 WHERE id IN ('bumped', 'seed')");
	sqlite.run(
		"INSERT OR REPLACE INTO narrator_runtime (narrator_id, model_history_revision) VALUES ('bumped', 77)",
	);
	const preview = await archive();
	const snapshot = new Database(preview.snapshotPath, { readonly: true });
	try {
		const revision = (id: string) =>
			snapshot.query("SELECT model_history_revision AS r FROM narrators WHERE id = ?").get(id);
		expect(revision("bumped")).toEqual({ r: 77 });
		expect(revision("seed")).toEqual({ r: 5 });
	} finally {
		snapshot.close();
	}
	// The counter is a local cache key: it stays out of the archive's tables.
	expect(
		sqlite.query("SELECT model_history_revision AS r FROM narrators WHERE id = 'bumped'").get(),
	).toEqual({ r: 5 });
	await clearData("sessions");
	expect(sqlite.query("SELECT COUNT(*) AS n FROM narrator_runtime").get()).toEqual({ n: 0 });
});
