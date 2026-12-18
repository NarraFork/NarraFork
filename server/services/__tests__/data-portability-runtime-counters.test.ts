/**
 * Archives still carry the counters as `narrators` columns (older importers read them there), but
 * the live database keeps them only in `narrator_runtime`. An import writes them there: a new
 * session takes the archive's values, and an overwrite moves past both sides, so the next claim
 * clears every merged ref and the sync token and model-history revision move on.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Every database/file belongs to this disposable fixture, never the running instance.
const previousHome = process.env.NARRAFORK_HOME;
const testHome = mkdtempSync(join(tmpdir(), "narrafork-portability-counters-"));
process.env.NARRAFORK_HOME = testHome;
const { sqlite } = await import("../../db");
const { applyImport, exportData, previewImport } = await import("../data-portability");
const { isNarratorSeqFloorHealed, markNarratorSeqFloorHealed } = await import(
	"../narrator-refs/seq-store"
);
const { messageCountSql, messageVersionSql, modelHistoryRevisionSql, nextSeqSql } = await import(
	"../narrator-runtime-counters"
);

const NOW = "2026-12-01T00:00:00Z";
const include = { sessions: true, requests: false, providers: false };

function narrator(id: string) {
	sqlite.run(
		`INSERT INTO narrators (id, type, owner_user_id, visibility, write_audience, created_at,
		 updated_at)
		 VALUES (?, 'primary', 'writer', 'private', 'owner', ?, ?)`,
		[id, NOW, NOW],
	);
}
function message(narratorId: string, seq: number) {
	const id = `${narratorId}-m${seq}`;
	sqlite.run(
		`INSERT INTO narrator_messages (id, narrator_id, role, content_json, created_at)
		 VALUES (?, ?, 'user', '[]', ?)`,
		[id, narratorId, NOW],
	);
	sqlite.run(
		"INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq) VALUES (?, ?, ?, ?)",
		[`${id}-ref`, narratorId, id, seq],
	);
}
function runtime(id: string, values: { seq: number; ver: number; cnt: number; rev: number }) {
	sqlite.run(
		`INSERT OR REPLACE INTO narrator_runtime
		 (narrator_id, model_history_revision, next_seq, message_version, message_count)
		 VALUES (?, ?, ?, ?, ?)`,
		[id, values.rev, values.seq, values.ver, values.cnt],
	);
}
const counters = (id: string) =>
	sqlite
		.query(
			`SELECT ${nextSeqSql("n")} AS seq, ${messageVersionSql("n")} AS ver,
			${messageCountSql("n")} AS cnt, ${modelHistoryRevisionSql("n")} AS rev
			FROM narrators n WHERE n.id = ?`,
		)
		.get(id) as { seq: number; ver: number; cnt: number; rev: number };

async function archive() {
	const bytes = await readFile((await exportData(include)).zipPath);
	return previewImport(
		bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
		"counters.zip",
	);
}

beforeEach(() => {
	sqlite.run("DELETE FROM narrator_message_refs");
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

test("an overwrite moves the runtime counters past the merged history", async () => {
	narrator("s");
	for (const seq of [0, 1, 2, 3]) message("s", seq);
	runtime("s", { seq: 4, ver: 6, cnt: 4, rev: 3 });
	const preview = await archive();

	// Locally the session lost its last two messages and was written this boot since the export.
	sqlite.run("DELETE FROM narrator_message_refs WHERE narrator_id = 's' AND seq >= 2");
	sqlite.run("DELETE FROM narrator_messages WHERE id IN ('s-m2', 's-m3')");
	runtime("s", { seq: 2, ver: 9, cnt: 2, rev: 5 });
	markNarratorSeqFloorHealed("s");

	const result = await applyImport(preview.token, {
		include,
		importingUserId: "writer",
		conflictDefault: "overwrite",
	});
	expect(result.sessionsOverwritten).toBe(1);
	const after = counters("s");
	// The archive's refs 2 and 3 came back: the next claim must not reuse them.
	expect(after.seq).toBe(4);
	// Past both the local token (9) and the archive's (6), so sync checks see new history.
	expect(after.ver).toBe(10);
	expect(after.cnt).toBe(4);
	expect(after.rev).toBeGreaterThan(5);
	// The next claim re-checks the floor rather than trusting the pre-import heal.
	expect(isNarratorSeqFloorHealed("s")).toBe(false);
});

test("an overwrite keeps local refs past the archive's high-water mark", async () => {
	narrator("t");
	for (const seq of [0, 1]) message("t", seq);
	runtime("t", { seq: 2, ver: 2, cnt: 2, rev: 1 });
	const preview = await archive();
	for (const seq of [2, 3, 4]) message("t", seq);
	runtime("t", { seq: 5, ver: 5, cnt: 5, rev: 1 });

	await applyImport(preview.token, {
		include,
		importingUserId: "writer",
		conflictDefault: "overwrite",
	});
	const after = counters("t");
	expect(after.seq).toBe(5);
	expect(after.ver).toBe(6);
	expect(after.cnt).toBe(5);
});

test("a session new to this database takes the archive's counters", async () => {
	narrator("u");
	for (const seq of [0, 1, 2]) message("u", seq);
	runtime("u", { seq: 3, ver: 8, cnt: 3, rev: 2 });
	const preview = await archive();
	sqlite.run("DELETE FROM narrator_message_refs WHERE narrator_id = 'u'");
	sqlite.run("DELETE FROM narrator_messages WHERE narrator_id = 'u'");
	sqlite.run("DELETE FROM narrator_runtime WHERE narrator_id = 'u'");
	sqlite.run("DELETE FROM narrators WHERE id = 'u'");

	const result = await applyImport(preview.token, {
		include,
		importingUserId: "writer",
		conflictDefault: "overwrite",
	});
	expect(result.sessionsOverwritten).toBe(0);
	const after = counters("u");
	expect(after.seq).toBe(3);
	expect(after.ver).toBe(8);
	expect(after.cnt).toBe(3);
});

test("the archive keeps the counter columns on narrators for older importers", async () => {
	narrator("v");
	message("v", 0);
	runtime("v", { seq: 1, ver: 4, cnt: 1, rev: 6 });
	narrator("w");
	const preview = await archive();
	const snapshot = new Database(preview.snapshotPath, { readonly: true });
	try {
		const row = (id: string) =>
			snapshot
				.query(
					`SELECT next_seq AS seq, message_version AS ver, message_count AS cnt,
					model_history_revision AS rev FROM narrators WHERE id = ?`,
				)
				.get(id);
		expect(row("v")).toEqual({ seq: 1, ver: 4, cnt: 1, rev: 6 });
		// No side row: the column defaults, which is what a new session reads.
		expect(row("w")).toEqual({ seq: 0, ver: 0, cnt: 0, rev: 0 });
	} finally {
		snapshot.close();
	}
});

test("an archive without counter columns imports with counters past its refs", async () => {
	narrator("x");
	for (const seq of [0, 1, 2]) message("x", seq);
	runtime("x", { seq: 3, ver: 5, cnt: 3, rev: 1 });
	const preview = await archive();
	const snapshot = new Database(preview.snapshotPath);
	try {
		for (const column of ["next_seq", "message_version", "message_count", "model_history_revision"])
			snapshot.run(`ALTER TABLE narrators DROP COLUMN ${column}`);
	} finally {
		snapshot.close();
	}
	sqlite.run("DELETE FROM narrator_message_refs");
	sqlite.run("DELETE FROM narrator_messages");
	sqlite.run("DELETE FROM narrator_runtime");
	sqlite.run("DELETE FROM narrators");
	await applyImport(preview.token, { include, importingUserId: "writer" });
	// The imported rows bump the revision through the triggers; the missing column only starts it at 0.
	expect(counters("x")).toMatchObject({ seq: 3, ver: 0, cnt: 0 });
});

test("a request-only archive still has the counter columns an older importer names", async () => {
	narrator("y");
	const bytes = await readFile(
		(await exportData({ sessions: false, requests: true, providers: false })).zipPath,
	);
	const preview = await previewImport(
		bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
		"requests.zip",
	);
	const snapshot = new Database(preview.snapshotPath, { readonly: true });
	try {
		expect(snapshot.query("SELECT count(*) AS n FROM narrators").get()).toEqual({ n: 0 });
		// The previous release's preview conflict query, verbatim apart from the schema name.
		expect(() =>
			snapshot
				.prepare(
					`SELECT i.id AS id, i.title AS title, i.message_count AS messageCount
					   FROM main.narrators i
					   JOIN main.narrators m ON m.id = i.id`,
				)
				.all(),
		).not.toThrow();
		const columns = (
			snapshot.query("PRAGMA table_info(narrators)").all() as { name: string }[]
		).map((row) => row.name);
		expect(columns).toEqual(
			expect.arrayContaining(["next_seq", "message_version", "message_count"]),
		);
	} finally {
		snapshot.close();
	}
});
