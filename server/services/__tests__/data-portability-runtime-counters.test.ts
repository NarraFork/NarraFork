/**
 * An overwrite import merges the archive's refs into a session and writes the archive's counters
 * to the legacy `narrators` columns. A local `narrator_runtime` row must not keep shadowing them:
 * the next claim clears every merged ref, and the sync token and model-history revision move on.
 */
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
		`INSERT INTO narrators (id, type, owner_user_id, visibility, write_audience, next_seq,
		 message_version, message_count, created_at, updated_at)
		 VALUES (?, 'primary', 'writer', 'private', 'owner', 0, 0, 0, ?, ?)`,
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
