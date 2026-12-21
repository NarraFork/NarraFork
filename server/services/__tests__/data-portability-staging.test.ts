import { Database } from "bun:sqlite";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ARTIFACT_CHUNK_BYTES } from "@shared/artifacts";

const previousHome = process.env.NARRAFORK_HOME;
const fixture = mkdtempSync(join(tmpdir(), "narrafork-staging-portability-"));
const home = join(fixture, "app");
const project = join(fixture, "project");
const staging = join(project, ".narrafork", "git-staging");
process.env.NARRAFORK_HOME = home;
const { sqlite } = await import("../../db");
const { SNAPSHOT_TABLES } = await import("../../db/snapshot-protocol");
const { applyImport, clearData, exportData, previewImport } = await import("../data-portability");
const selection = { sessions: true, requests: false, providers: false };
const sessionTables = [
	"narrators",
	"narrator_context_blobs",
	"narrator_communication_nodes",
	"narrator_communication_peers",
	"agent_message_tasks",
	"artifacts",
	"artifact_chunks",
	"narrator_messages",
	"narrator_message_refs",
	"narrator_tool_calls",
	"narrator_questions",
	"narrator_blocks",
	"narrator_text_snapshots",
	"recent_tab_archive_marks",
	"folder_git_identity_bindings",
];
// Portability treats project files as opaque; it must not parse or recover these fixtures.
const projectFiles = {
	"lists.json": Buffer.from('{"revision":7,"pendingOperationId":"pending"}\n'),
	[`indexes/${"1".repeat(40)}.index`]: Buffer.from([68, 73, 82, 67, 0, 1, 2, 3]),
	"execution/pending.json": Buffer.from('{"operationId":"pending","state":"prepared"}\n'),
};

beforeEach(async () => {
	sqlite.run("DELETE FROM artifact_shares");
	sqlite.run("DELETE FROM artifact_chunks");
	sqlite.run("DELETE FROM artifacts");
	sqlite.run("DELETE FROM narrators");
	sqlite.run(
		"INSERT INTO narrators (id,type,cwd,created_at,updated_at) VALUES ('portable-session','primary',?,'now','now')",
		[project],
	);
	for (const [relative, bytes] of Object.entries(projectFiles)) {
		const path = join(staging, relative);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, bytes);
	}
});
afterAll(() => {
	if (previousHome === undefined) delete process.env.NARRAFORK_HOME;
	else process.env.NARRAFORK_HOME = previousHome;
	try {
		rmSync(fixture, { recursive: true, force: true });
	} catch {
		/* open Windows fixture handles are cleaned by the runner */
	}
});

async function expectProjectFiles(expected: Record<string, Buffer> = projectFiles) {
	for (const [relative, bytes] of Object.entries(expected)) {
		expect((await readFile(join(staging, relative))).toString("hex")).toBe(bytes.toString("hex"));
	}
	expect((await readdir(staging)).sort()).toEqual(["execution", "indexes", "lists.json"]);
}

async function exported() {
	const bytes = await readFile((await exportData(selection)).zipPath);
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

test("session snapshots retain the application database table contract", () => {
	expect({
		requests: Array.from<string>(SNAPSHOT_TABLES.requests),
		sessions: Array.from<string>(SNAPSHOT_TABLES.sessions),
	}).toEqual({ requests: ["api_requests"], sessions: sessionTables });
	expect(
		sqlite
			.query("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'git_staging_*'")
			.all(),
	).toEqual([]);
});

const fileContent = Buffer.from(
	JSON.stringify({ kind: "file", name: "report.txt", bytes: 1 }),
).toString("base64");
function seedDelivery() {
	sqlite.run(`INSERT INTO artifacts (id, resource_key, narrator_id, root_id, owner_user_id, creator_id,
		title, description, usage, format, revision, created_at, updated_at) VALUES ('delivery', 'key',
		'portable-session','portable-session','creator','creator','Title','','long_term','document','live','now','now')`);
	sqlite.run(
		`INSERT INTO artifact_chunks (artifact_id,revision,kind,part,data,created_at) VALUES
		('delivery','live','content',0,?,'now'),('delivery','live','download',0,'YQ==','now'),
		('delivery','old','content',0,'Yg==','now')`,
		[fileContent],
	);
	sqlite.run(`INSERT INTO artifact_shares (id,artifact_id,token_hash,created_by,revision,created_at)
		VALUES ('secret-share','delivery','digest','creator','old','now')`);
}

function transferDelivery() {
	sqlite.run(
		`INSERT OR IGNORE INTO users (id,username,password_hash,created_at) VALUES ('new-owner','new-owner','x','now')`,
	);
	sqlite.run("UPDATE narrators SET owner_user_id='new-owner'");
}

test("artifact snapshots restore the current delivery only, not old pins or share capabilities", async () => {
	seedDelivery();
	const preview = await previewImport(await exported(), "sessions.zip");
	await clearData("sessions");
	expect(sqlite.query("SELECT owner_user_id, root_id, narrator_id FROM artifacts").get()).toEqual({
		owner_user_id: null,
		root_id: null,
		narrator_id: null,
	});
	expect(sqlite.query("SELECT id FROM artifact_shares").get()).toEqual({ id: "secret-share" });
	expect(sqlite.query("SELECT revision FROM artifact_chunks").all()).toHaveLength(3);
	await clearData("all");
	for (const table of ["artifacts", "artifact_chunks", "artifact_shares"])
		expect(sqlite.query(`SELECT 1 FROM ${table}`).get()).toBeNull();
	await applyImport(preview.token, { conflictDefault: "skip", include: selection });
	expect(sqlite.query("SELECT id, revision FROM artifacts").get()).toEqual({
		id: "delivery",
		revision: "live",
	});
	expect(sqlite.query("SELECT revision, data FROM artifact_chunks ORDER BY kind").all()).toEqual([
		{ revision: "live", data: fileContent },
		{ revision: "live", data: "YQ==" },
	]);
	expect(sqlite.query("SELECT 1 FROM artifact_shares").get()).toBeNull();
});

test("session clearing preserves detached artifacts and the last root owner, even on repeat", async () => {
	seedDelivery();
	transferDelivery();
	await clearData("sessions");
	expect((await clearData("sessions")).deleted.sessions).toBe(0);
	expect(
		sqlite.query("SELECT owner_user_id, creator_id, root_id, narrator_id FROM artifacts").get(),
	).toEqual({
		owner_user_id: "new-owner",
		creator_id: "creator",
		root_id: null,
		narrator_id: null,
	});
	expect(sqlite.query("SELECT revision FROM artifact_shares").get()).toEqual({ revision: "old" });
	expect(sqlite.query("SELECT revision FROM artifact_chunks").all()).toHaveLength(3);
});

for (const owner of [null, "new-owner"]) {
	test(`snapshot pruning freezes the last owner (${owner}) before dropping the root`, async () => {
		seedDelivery();
		if (owner) transferDelivery();
		sqlite.run("UPDATE narrators SET deleted_at='now'");
		const preview = await previewImport(await exported(), "sessions.zip");
		expect(preview.counts.sessions).toBe(0);
		await clearData("all");
		await applyImport(preview.token, { include: selection });
		expect(sqlite.query("SELECT owner_user_id, root_id, narrator_id FROM artifacts").get()).toEqual(
			{ owner_user_id: owner, root_id: null, narrator_id: null },
		);
	});
}

test("overwriting a purging root cannot change ownership or attach an incoming delivery", async () => {
	seedDelivery();
	sqlite.run("UPDATE artifacts SET narrator_id = NULL");
	const preview = await previewImport(await exported(), "sessions.zip");
	await clearData("all");
	sqlite.run(
		`INSERT INTO narrators (id,type,cwd,created_at,updated_at,deleted_at)
		VALUES ('portable-session','primary',?,'now','now','now')`,
		[project],
	);
	transferDelivery();
	const result = await applyImport(preview.token, {
		include: selection,
		conflictDefault: "overwrite",
	});
	expect(result.sessionsSkipped).toBe(1);
	expect(sqlite.query("SELECT owner_user_id FROM narrators").get()).toEqual({
		owner_user_id: "new-owner",
	});
	expect(sqlite.query("SELECT id FROM artifacts").get()).toBeNull();
	expect(sqlite.query("SELECT revision FROM artifact_chunks").get()).toBeNull();
});

test("malformed deliveries fail atomically and the complete version remains importable", async () => {
	seedDelivery();
	const bytes = await exported();
	await clearData("all");
	for (const damage of [
		"DROP TABLE artifact_chunks",
		"CREATE TRIGGER change_on_merge AFTER UPDATE ON narrators BEGIN DELETE FROM artifact_chunks; END",
		"DELETE FROM artifact_chunks WHERE kind = 'content'",
		"DELETE FROM artifact_chunks WHERE kind = 'download'",
		"UPDATE artifact_chunks SET part = 1 WHERE kind = 'content'",
		"UPDATE artifact_chunks SET kind = 'unknown' WHERE kind = 'download'",
		"UPDATE artifact_chunks SET data = 'e30=' WHERE kind = 'content'",
		"UPDATE artifact_chunks SET data = 'YQ==?' WHERE kind = 'download'",
		"UPDATE artifact_chunks SET data = 'YWI=' WHERE kind = 'download'",
		`UPDATE artifact_chunks SET data = hex(zeroblob(${ARTIFACT_CHUNK_BYTES})) WHERE kind = 'download'`,
		"INSERT INTO artifact_chunks SELECT * FROM artifact_chunks WHERE kind = 'content'",
	]) {
		const preview = await previewImport(bytes, "damaged.zip");
		const snapshot = new Database(preview.snapshotPath);
		try {
			snapshot.run(damage);
		} finally {
			snapshot.close();
		}
		await expect(applyImport(preview.token, { include: selection })).rejects.toMatchObject({
			code: "IMPORT_ARTIFACT_INVALID",
		});
		for (const table of ["narrators", "artifacts", "artifact_chunks"])
			expect(sqlite.query(`SELECT 1 FROM ${table}`).get()).toBeNull();
	}
	const valid = await previewImport(bytes, "complete.zip");
	await applyImport(valid.token, { include: selection });
	expect(sqlite.query("SELECT revision FROM artifact_chunks").all()).toHaveLength(2);
});

test("multipart apps require the entire bundle and the source manifest", async () => {
	seedDelivery();
	sqlite.run("UPDATE artifacts SET format = 'canvas'");
	sqlite.run("DELETE FROM artifact_chunks");
	const bytes = Buffer.from(
		JSON.stringify({ kind: "app", js: "a".repeat(ARTIFACT_CHUNK_BYTES), css: "" }),
	);
	const parts = [bytes.subarray(0, ARTIFACT_CHUNK_BYTES), bytes.subarray(ARTIFACT_CHUNK_BYTES)];
	for (const [part, data] of parts.entries()) {
		sqlite.run("INSERT INTO artifact_chunks VALUES ('delivery','live','content',?,?,'now')", [
			part,
			data.toString("base64"),
		]);
	}
	const sources = Buffer.from(JSON.stringify([{ path: "App.tsx", data: "YQ==" }])).toString(
		"base64",
	);
	sqlite.run("INSERT INTO artifact_chunks VALUES ('delivery','live','sources',0,?,'now')", [
		sources,
	]);
	const archive = await exported();
	await clearData("all");
	for (const removed of ["kind = 'sources'", "part = 1", "part = 0"]) {
		const preview = await previewImport(archive, "partial.zip");
		const snapshot = new Database(preview.snapshotPath);
		try {
			snapshot.run(`DELETE FROM artifact_chunks WHERE ${removed}`);
		} finally {
			snapshot.close();
		}
		await expect(applyImport(preview.token, { include: selection })).rejects.toMatchObject({
			code: "IMPORT_ARTIFACT_INVALID",
		});
	}
	const preview = await previewImport(archive, "complete.zip");
	await applyImport(preview.token, { include: selection });
	expect(sqlite.query("SELECT part FROM artifact_chunks").all()).toHaveLength(3);
});

test("local staged bytes cannot silently extend an imported revision", async () => {
	seedDelivery();
	const preview = await previewImport(await exported(), "sessions.zip");
	await clearData("all");
	sqlite.run(`INSERT INTO artifact_chunks (artifact_id,revision,kind,part,data,created_at) VALUES
		('delivery','live','download',1,'Yg==','now')`);
	await expect(applyImport(preview.token, { include: selection })).rejects.toMatchObject({
		code: "IMPORT_ARTIFACT_CONFLICT",
	});
	expect(sqlite.query("SELECT id FROM artifacts").get()).toBeNull();
	expect(sqlite.query("SELECT part FROM artifact_chunks").all()).toEqual([{ part: 1 }]);
});

test("session export and import preserve the current project stage files", async () => {
	const bytes = await exported();
	await expectProjectFiles();
	const preview = await previewImport(bytes, "sessions.zip");
	const snapshot = new Database(preview.snapshotPath, { readonly: true });
	try {
		expect(
			(
				snapshot
					.query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
					.all() as Array<{ name: string }>
			).map((row) => row.name),
		).toEqual(["api_requests", ...sessionTables].sort());
	} finally {
		snapshot.close();
	}

	const latest = { ...projectFiles, "lists.json": Buffer.from('{"revision":8}\n') };
	await writeFile(join(staging, "lists.json"), latest["lists.json"]);
	await clearData("sessions");
	expect(sqlite.query("SELECT id FROM narrators").get()).toBeNull();
	const result = await applyImport(preview.token, { conflictDefault: "skip", include: selection });
	expect(result.sessionsInserted).toBe(1);
	expect(sqlite.query("SELECT cwd FROM narrators WHERE id='portable-session'").get()).toEqual({
		cwd: project,
	});
	await expectProjectFiles(latest);
});

for (const target of ["sessions", "all"] as const) {
	test(`clear ${target} preserves project stage metadata, indexes and pending receipts`, async () => {
		expect((await clearData(target)).deleted.sessions).toBe(1);
		expect(sqlite.query("SELECT id FROM narrators").get()).toBeNull();
		await expectProjectFiles();
	});
}

test("session clearing leaves malformed project metadata available for reconciliation", async () => {
	const malformed = { ...projectFiles, "lists.json": Buffer.from("{unfinished") };
	await writeFile(join(staging, "lists.json"), malformed["lists.json"]);
	expect((await clearData("sessions")).deleted.sessions).toBe(1);
	await expectProjectFiles(malformed);
});
