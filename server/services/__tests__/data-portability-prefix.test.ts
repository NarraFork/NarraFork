import { Database } from "bun:sqlite";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { clearedToolOutput } from "@shared/storage-retention";
import { sqlite } from "../../db";
import { prefixSnapshotStorePath } from "../../db/prefix-snapshot-store";
import { latestToolLoadingEpoch } from "../../lib/agent/tool-loading";
import { queryModelHistory, sqliteHistoryQuery } from "../agent-runtime/model-history-query";
import { applyImport, clearData, exportData, previewImport } from "../data-portability";
import { PrefixSnapshotCollector } from "../narrator-prefix-snapshot-gc";
import {
	cleanupPrefixSnapshots,
	closePrefixSnapshotStore,
	drainLegacyPrefixSnapshots,
	getPrefixJson,
	getPrefixText,
	holdPrefixSnapshotCollection,
	putPrefixJson,
	putPrefixText,
	putPrefixToolDefinitions,
} from "../narrator-prefix-snapshots";
import { openPrefixSnapshotStoreSqlite } from "../narrator-prefix-snapshots-worker";
import { attachPrefixHistorySource, loadPrefixState } from "../narrator-prefix-state";

const selection = { sessions: true, requests: false, providers: false };
const oldTime = "2000-01-01T00:00:00.000Z";
// Snapshot rows live in their own file; this handle sees it as `main` and the application
// database as `app`, exactly like the snapshot worker's connection.
const store = openPrefixSnapshotStoreSqlite(
	prefixSnapshotStorePath(sqlite.filename),
	sqlite.filename,
);
store.run("PRAGMA busy_timeout = 5000");
const count = (table: string) =>
	(
		(table === "narrator_text_snapshots" ? store : sqlite)
			.query(`SELECT count(*) AS n FROM ${table}`)
			.get() as { n: number }
	).n;

beforeEach(async () => {
	await closePrefixSnapshotStore();
	await clearData("all");
	sqlite.run("DELETE FROM narrator_text_snapshots");
	store.run("DELETE FROM narrator_text_snapshots");
});
afterAll(async () => {
	await closePrefixSnapshotStore();
	store.close();
});

function narrator(id = "owner", context: unknown = { locale: "zh-CN", replyInUserLanguage: true }) {
	sqlite.run(
		"INSERT INTO narrators (id, type, reply_context, created_at, updated_at) VALUES (?, 'primary', ?, ?, ?)",
		[id, JSON.stringify(context), oldTime, oldTime],
	);
}
function message(id: string, seq: number, body: unknown, rowsOnly: boolean, role = "system") {
	sqlite.run(
		"INSERT INTO narrator_messages (id, narrator_id, role, content_json, body_rows_only, created_at) VALUES (?, 'owner', ?, ?, ?, ?)",
		[id, role, JSON.stringify(rowsOnly ? [] : [body]), rowsOnly ? 1 : 0, oldTime],
	);
	if (rowsOnly) {
		sqlite.run("UPDATE narrator_messages SET body_format = 2 WHERE id = ?", [id]);
		sqlite.run(
			"INSERT INTO narrator_blocks (id, message_id, ordinal, kind, subtype, payload, created_at) VALUES (?, ?, 0, 'context', ?, ?, ?)",
			[
				`block:${id}`,
				id,
				(body as { type: string }).type,
				JSON.stringify({ raw: [body] }),
				oldTime,
			],
		);
	}
	sqlite.run(
		"INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq) VALUES (?, 'owner', ?, ?)",
		[`ref:${id}`, id, seq],
	);
}
async function seedPrefix(rowsOnly = false) {
	narrator();
	const prefix = {
		contract: await putPrefixText("immutable contract"),
		parts: [{ key: "workspace", hash: await putPrefixText("baseline workspace") }],
		tools: await putPrefixToolDefinitions([
			{ name: "Read", description: "read frozen", parameters: { type: "object" } },
		]),
	};
	const update = await putPrefixJson({
		changes: [{ key: "workspace", value: "updated workspace" }],
		modelText: "workspace updated",
	});
	const addition = await putPrefixToolDefinitions([
		{ name: "Write", description: "write frozen", parameters: { type: "object" } },
	]);
	message(
		"epoch",
		1,
		{ type: "epoch", epoch: { reason: "initial", toolNames: ["Read"], prefix } },
		rowsOnly,
	);
	message(
		"update",
		2,
		{ type: "context_update", epochId: "epoch", changes: [], snapshotRef: update },
		rowsOnly,
		"sys",
	);
	message("tool", 3, { type: "tool_loaded", definitionSnapshotRef: addition }, rowsOnly, "user");
	await closePrefixSnapshotStore();
	store.run("UPDATE narrator_text_snapshots SET created_at = ?", [oldTime]);
	return prefix;
}
async function archive() {
	const result = await exportData(selection);
	const bytes = await readFile(result.zipPath);
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}
async function recover() {
	const source = await queryModelHistory(sqliteHistoryQuery(sqlite), {
		narratorId: "owner",
		versioned: true,
		bodiesFromBlocks: true,
	});
	const messages = source.messages.map((row) => ({ ...row }));
	attachPrefixHistorySource(messages, source);
	const epoch = latestToolLoadingEpoch(messages);
	expect(epoch?.prefix).toBeDefined();
	if (!epoch?.prefix) throw new Error("Imported epoch missing");
	const state = await loadPrefixState({ ...epoch, prefix: epoch.prefix }, messages);
	expect(state.baselinePrompt).toContain("immutable contract");
	expect(state.baselinePrompt).toContain("baseline workspace");
	expect(state.parts.get("workspace")).toBe("updated workspace");
	expect(state.definitionSnapshots.map((tool) => tool.name)).toEqual(["Read", "Write"]);
}
function collector() {
	return new PrefixSnapshotCollector(
		async <T>(statement: string, params: Array<string | number>) =>
			store.query(statement).all(...params) as T[],
		{ legacyTable: "app.narrator_text_snapshots" },
	);
}
async function collect(gc = collector(), now = Date.now() + 2 * 86_400_000) {
	for (let i = 0; i < 100; i++) {
		if ((await gc.step({ now, batchSize: 128 })).phase === "done") return;
	}
	throw new Error("GC did not finish");
}

for (const rowsOnly of [false, true]) {
	test(`real export -> empty target -> prefix recovery (${rowsOnly ? "rows-only" : "legacy"})`, async () => {
		const prefix = await seedPrefix(rowsOnly);
		const total = count("narrator_text_snapshots");
		const bytes = await archive();
		await clearData("sessions");
		// Clearing sessions intentionally leaves shared content for GC. Remove it only in
		// this isolated test database to model a genuinely empty destination.
		expect(count("narrator_text_snapshots")).toBe(total);
		store.run("DELETE FROM narrator_text_snapshots");
		const preview = await previewImport(bytes, "prefix.zip");
		expect((await applyImport(preview.token, { include: selection })).sessionsInserted).toBe(1);
		expect(count("narrator_text_snapshots")).toBe(total);
		expect(count("narrator_block_assets")).toBe(0);
		const manifest = await getPrefixJson<{ definitions: string[] }>(prefix.tools);
		expect(manifest.definitions).toHaveLength(1);
		await closePrefixSnapshotStore();
		// Beyond import's grace period, legacy/rows-only roots plus manifest children
		// remain reachable even though no block_assets were exported or backfilled.
		await collect();
		expect(count("narrator_text_snapshots")).toBe(total);
		await recover();
	});
}

test("import renews new snapshots AND reused old orphan hashes after GC mark, before sweep", async () => {
	await seedPrefix();
	const total = count("narrator_text_snapshots");
	const bytes = await archive();
	await clearData("sessions");
	const reused = store.query("SELECT sha256 FROM narrator_text_snapshots LIMIT 1").get() as {
		sha256: string;
	};
	store.run("DELETE FROM narrator_text_snapshots WHERE sha256 <> ?", [reused.sha256]);
	const unrelated = await putPrefixText("unrelated old orphan");
	await closePrefixSnapshotStore();
	store.run("UPDATE narrator_text_snapshots SET created_at = ?", [oldTime]);
	const gc = collector();
	const now = Date.now();
	for (let i = 0; i < 100; i++) {
		if ((await gc.step({ now })).phase === "sweep") break;
		if (i === 99) throw new Error("GC did not reach sweep");
	}
	const preview = await previewImport(bytes, "prefix.zip");
	await applyImport(preview.token, { include: selection });
	await collect(gc, now);
	expect(count("narrator_text_snapshots")).toBe(total);
	expect(
		store.query("SELECT 1 FROM narrator_text_snapshots WHERE sha256 = ?").get(unrelated),
	).toBeNull();
	const renewed = store
		.query("SELECT created_at FROM narrator_text_snapshots WHERE sha256 = ?")
		.get(reused.sha256) as { created_at: string };
	expect(renewed.created_at >= new Date(now).toISOString()).toBe(true);
	await recover();
});

test("snapshot publication failure writes no session roots and leaves the store as it was", async () => {
	await seedPrefix();
	const bytes = await archive();
	await clearData("sessions");
	const reused = store.query("SELECT sha256 FROM narrator_text_snapshots LIMIT 1").get() as {
		sha256: string;
	};
	store.run("DELETE FROM narrator_text_snapshots WHERE sha256 <> ?", [reused.sha256]);
	const preview = await previewImport(bytes, "prefix.zip");
	// The merge runs in the snapshot worker's connection, so the failure is a file trigger.
	store.run(`CREATE TRIGGER fail_snapshot_publication BEFORE INSERT ON narrator_text_snapshots
		BEGIN SELECT RAISE(ABORT, 'snapshot publication failed'); END`);
	try {
		await expect(applyImport(preview.token, { include: selection })).rejects.toThrow(
			"Prefix snapshot worker failed",
		);
	} finally {
		store.run("DROP TRIGGER fail_snapshot_publication");
	}
	expect(count("narrators")).toBe(0);
	expect(count("narrator_messages")).toBe(0);
	expect(count("narrator_message_refs")).toBe(0);
	expect(count("narrator_text_snapshots")).toBe(1);
	expect(store.query("SELECT created_at FROM narrator_text_snapshots").get()).toEqual({
		created_at: oldTime,
	});
});

test("requests-only imports leave snapshot storage untouched", async () => {
	await seedPrefix();
	const bytes = await archive();
	store.run("DELETE FROM narrator_text_snapshots");
	const preview = await previewImport(bytes, "prefix.zip");
	await applyImport(preview.token, {
		include: { sessions: false, requests: true, providers: false },
		conflictDefault: "skip",
	});
	expect(count("narrator_text_snapshots")).toBe(0);
});

test("an all-skip session import leaves the snapshot store untouched", async () => {
	await seedPrefix();
	const total = count("narrator_text_snapshots");
	const bytes = await archive();
	await clearData("sessions");
	store.run("DELETE FROM narrator_text_snapshots");
	narrator();
	let preview = await previewImport(bytes, "prefix.zip");
	const result = await applyImport(preview.token, { include: selection, conflictDefault: "skip" });
	expect(result.sessionsSkipped).toBe(1);
	expect(result.sessionsInserted + result.sessionsOverwritten).toBe(0);
	// Every session was skipped, so nothing references the archive's content: no merge.
	expect(count("narrator_text_snapshots")).toBe(0);
	expect(count("narrator_messages")).toBe(0);
	// The same archive with an overwrite does write the session, so its content comes first.
	preview = await previewImport(bytes, "prefix.zip");
	const overwritten = await applyImport(preview.token, {
		include: selection,
		conflictDefault: "overwrite",
	});
	expect(overwritten.sessionsOverwritten).toBe(1);
	expect(count("narrator_text_snapshots")).toBe(total);
	await recover();
});

test("a session the importing user may not overwrite does not pull snapshots in", async () => {
	await seedPrefix();
	const bytes = await archive();
	await clearData("sessions");
	store.run("DELETE FROM narrator_text_snapshots");
	narrator();
	const preview = await previewImport(bytes, "prefix.zip");
	// An importing user that no longer exists resolves to no principal: every existing
	// session is skipped whatever the conflict decision says.
	const result = await applyImport(preview.token, {
		include: selection,
		conflictDefault: "overwrite",
		importingUserId: "missing-user",
	});
	expect(result.sessionsSkipped).toBe(1);
	expect(count("narrator_text_snapshots")).toBe(0);
});

test("partial import keeps skipped sessions intact and copies the complete shared content store", async () => {
	await seedPrefix();
	narrator("skip");
	const shared = await putPrefixText("shared store, not filtered per narrator");
	await closePrefixSnapshotStore();
	const bytes = await archive();
	await clearData("sessions");
	store.run("DELETE FROM narrator_text_snapshots");
	narrator("skip", { locale: "en", replyInUserLanguage: false });
	const preview = await previewImport(bytes, "prefix.zip");
	const result = await applyImport(preview.token, { include: selection, conflictDefault: "skip" });
	expect(result.sessionsInserted).toBe(1);
	expect(result.sessionsSkipped).toBe(1);
	expect(
		store.query("SELECT 1 FROM narrator_text_snapshots WHERE sha256 = ?").get(shared),
	).not.toBeNull();
	expect(replyContext("skip")).toEqual({ locale: "en", replyInUserLanguage: false });
	await recover();
});

function replyContext(id = "owner") {
	const row = sqlite.query("SELECT reply_context FROM narrators WHERE id = ?").get(id) as {
		reply_context: string | null;
	};
	return row.reply_context === null ? null : JSON.parse(row.reply_context);
}

function workspaceDirectories(id = "owner") {
	const row = sqlite.query("SELECT workspace_directories FROM narrators WHERE id = ?").get(id) as {
		workspace_directories: string;
	};
	return JSON.parse(row.workspace_directories) as Record<string, unknown>;
}

test("reply context survives new package insert/overwrite while skip preserves local values", async () => {
	narrator();
	const bytes = await archive();
	await clearData("sessions");
	let preview = await previewImport(bytes, "reply.zip");
	await applyImport(preview.token, { include: selection });
	expect(replyContext()).toEqual({ locale: "zh-CN", replyInUserLanguage: true });
	const local = { locale: "en", replyInUserLanguage: false };
	sqlite.run("UPDATE narrators SET reply_context = ?", [JSON.stringify(local)]);
	preview = await previewImport(bytes, "reply.zip");
	await applyImport(preview.token, { include: selection, conflictDefault: "skip" });
	expect(replyContext()).toEqual(local);
	preview = await previewImport(bytes, "reply.zip");
	await applyImport(preview.token, { include: selection, conflictDefault: "overwrite" });
	expect(replyContext()).toEqual({ locale: "zh-CN", replyInUserLanguage: true });
});

test("old packages without snapshots/new narrator columns use defaults and preserve local values", async () => {
	narrator();
	const bytes = await archive();
	await clearData("sessions");
	for (const conflictDefault of ["skip", "overwrite"] as const) {
		const preview = await previewImport(bytes, "legacy.zip");
		const incoming = new Database(preview.snapshotPath);
		incoming.run("DROP TABLE narrator_text_snapshots");
		incoming.run("DROP TABLE recent_tab_archive_marks");
		incoming.run("ALTER TABLE narrators DROP COLUMN reply_context");
		incoming.run("ALTER TABLE narrators DROP COLUMN workspace_directories");
		incoming.close();
		await applyImport(preview.token, { include: selection, conflictDefault });
		if (conflictDefault === "skip") {
			expect(replyContext()).toBeNull();
			// The old snapshot has no value to copy, so the new NOT NULL column must
			// be populated by its schema default rather than making the import fail.
			expect(workspaceDirectories()).toEqual({});
			sqlite.run("UPDATE narrators SET reply_context = ?, workspace_directories = ?", [
				JSON.stringify({ locale: "en", replyInUserLanguage: false }),
				JSON.stringify({ device: { cwd: "/local", pathFlavor: "posix" } }),
			]);
		} else {
			expect(replyContext()).toEqual({ locale: "en", replyInUserLanguage: false });
			expect(workspaceDirectories()).toEqual({
				device: { cwd: "/local", pathFlavor: "posix" },
			});
		}
	}
});

test("old packages without output_cleared derive the flag from the cleared marker", async () => {
	narrator();
	message("call", 1, { type: "text", text: "tool calls" }, false, "assistant");
	const marker = JSON.stringify(clearedToolOutput(oldTime));
	const tool = (id: string, output: string) => {
		sqlite.run(
			"INSERT INTO narrator_tool_calls (id, narrator_id, message_id, tool_use_id, tool_name, status, created_at) VALUES (?, 'owner', 'call', ?, 'Bash', 'success', ?)",
			[id, `use-${id}`, oldTime],
		);
		sqlite.run("INSERT INTO narrator_tool_outputs (tool_call_id, output_json) VALUES (?, ?)", [
			id,
			output,
		]);
	};
	tool("cleared", marker);
	tool("live", JSON.stringify({ text: "ordinary output" }));
	// Starts like the marker but is far larger than anything retention writes.
	tool("lookalike", `${marker.slice(0, -2)}${"x".repeat(1024)}"}`);
	const bytes = await archive();
	await clearData("sessions");
	const preview = await previewImport(bytes, "legacy-cleared.zip");
	const incoming = new Database(preview.snapshotPath);
	incoming.run("ALTER TABLE narrator_tool_calls DROP COLUMN output_cleared");
	incoming.close();
	await applyImport(preview.token, { include: selection, conflictDefault: "skip" });
	expect(
		sqlite.query("SELECT id, output_cleared AS cleared FROM narrator_tool_calls ORDER BY id").all(),
	).toEqual([
		{ id: "cleared", cleared: 1 },
		{ id: "live", cleared: 0 },
		{ id: "lookalike", cleared: 0 },
	]);
});

test("an imported cleared marker sets output_cleared even when the archive's flag is false", async () => {
	narrator();
	message("call", 1, { type: "text", text: "tool calls" }, false, "assistant");
	const marker = JSON.stringify(clearedToolOutput(oldTime));
	const tool = (id: string, output: string) => {
		sqlite.run(
			"INSERT INTO narrator_tool_calls (id, narrator_id, message_id, tool_use_id, tool_name, status, input_json, created_at) VALUES (?, 'owner', 'call', ?, 'Bash', 'success', ?, ?)",
			[id, `use-${id}`, JSON.stringify({ command: "kept for replay" }), oldTime],
		);
		sqlite.run("INSERT INTO narrator_tool_outputs (tool_call_id, output_json) VALUES (?, ?)", [
			id,
			output,
		]);
	};
	tool("cleared", marker);
	tool("live", JSON.stringify({ text: "ordinary output" }));
	const bytes = await archive();
	await clearData("sessions");
	const preview = await previewImport(bytes, "stale-flag.zip");
	const incoming = new Database(preview.snapshotPath);
	// An archive written before an older version had flagged every cleared row.
	incoming.run("UPDATE narrator_tool_calls SET output_cleared = 0");
	incoming.close();
	await applyImport(preview.token, { include: selection, conflictDefault: "skip" });
	expect(
		sqlite.query("SELECT id, output_cleared AS cleared FROM narrator_tool_calls ORDER BY id").all(),
	).toEqual([
		{ id: "cleared", cleared: 1 },
		{ id: "live", cleared: 0 },
	]);
});

test("clearing sessions releases roots but does not synchronously erase shared snapshots or requests", async () => {
	await seedPrefix(true);
	sqlite.run("INSERT INTO api_requests (id, created_at) VALUES ('keep-request', ?)", [oldTime]);
	const total = count("narrator_text_snapshots");
	await clearData("sessions");
	expect(count("narrator_messages")).toBe(0);
	expect(count("narrator_blocks")).toBe(0);
	expect(count("api_requests")).toBe(1);
	expect(count("narrator_text_snapshots")).toBe(total);
	// Orphan manifests conservatively protect children for one additional pass.
	await collect();
	await collect();
	expect(count("narrator_text_snapshots")).toBe(0);
});

// An older database keeps its snapshot rows in the main file until maintenance moves them.
function legacyRow(text: string, createdAt = oldTime): string {
	const hash = new Bun.CryptoHasher("sha256").update(text).digest("hex");
	sqlite.run(
		"INSERT INTO narrator_text_snapshots (sha256, text, byte_size, created_at) VALUES (?, ?, ?, ?)",
		[hash, text, Buffer.byteLength(text), createdAt],
	);
	return hash;
}
const legacyCount = () =>
	(sqlite.query("SELECT count(*) AS n FROM narrator_text_snapshots").get() as { n: number }).n;

test("new snapshot writes land in the separate store, not the main database", async () => {
	const hash = await putPrefixText("written after the split");
	await closePrefixSnapshotStore();
	expect(legacyCount()).toBe(0);
	expect(
		store.query("SELECT text FROM narrator_text_snapshots WHERE sha256 = ?").get(hash),
	).toEqual({ text: "written after the split" });
});

test("rows still in the main database are read through and copied on first use", async () => {
	const hash = legacyRow("old prompt section");
	expect(await getPrefixText(hash)).toBe("old prompt section");
	await closePrefixSnapshotStore();
	expect(
		store.query("SELECT created_at FROM narrator_text_snapshots WHERE sha256 = ?").get(hash),
	).toEqual({ created_at: oldTime });
	// The main thread deletes old rows only through the drain.
	expect(legacyCount()).toBe(1);
});

test("the drain moves every old row into the store and empties the main table", async () => {
	const hashes = Array.from({ length: 70 }, (_, index) => legacyRow(`old row ${index}`));
	let moved = 0;
	for (let slice = 0; slice < 10; slice++) {
		const count = await drainLegacyPrefixSnapshots();
		if (!count) break;
		moved += count;
	}
	expect(moved).toBe(70);
	expect(legacyCount()).toBe(0);
	await closePrefixSnapshotStore();
	expect(count("narrator_text_snapshots")).toBe(70);
	expect(
		store
			.query("SELECT DISTINCT created_at FROM narrator_text_snapshots WHERE sha256 IN (?, ?)")
			.all(hashes[0], hashes[69]),
	).toEqual([{ created_at: oldTime }]);
});

test("the collector sweeps nothing while old rows remain in the main database", async () => {
	const orphan = await putPrefixText("unreferenced store row");
	await closePrefixSnapshotStore();
	store.run("UPDATE narrator_text_snapshots SET created_at = ?", [oldTime]);
	legacyRow("not drained yet");
	await collect();
	expect(
		store.query("SELECT 1 AS kept FROM narrator_text_snapshots WHERE sha256 = ?").get(orphan),
	).toEqual({ kept: 1 });
	while (await drainLegacyPrefixSnapshots()) {}
	await closePrefixSnapshotStore();
	await collect();
	expect(count("narrator_text_snapshots")).toBe(0);
});

test("an export taken mid-drain carries rows from both files once", async () => {
	await seedPrefix();
	const stored = count("narrator_text_snapshots");
	const old = legacyRow("still in the main file");
	// A row present in both files, as during a drain slice, is exported once.
	const both = store
		.query("SELECT sha256, text, byte_size, created_at FROM narrator_text_snapshots LIMIT 1")
		.get() as { sha256: string; text: string; byte_size: number; created_at: string };
	sqlite.run(
		"INSERT INTO narrator_text_snapshots (sha256, text, byte_size, created_at) VALUES (?, ?, ?, ?)",
		[both.sha256, both.text, both.byte_size, both.created_at],
	);
	const preview = await previewImport(await archive(), "prefix.zip");
	const incoming = new Database(preview.snapshotPath, { readonly: true });
	try {
		expect(incoming.query("SELECT count(*) AS n FROM narrator_text_snapshots").get()).toEqual({
			n: stored + 1,
		});
		expect(
			incoming.query("SELECT count(DISTINCT sha256) AS n FROM narrator_text_snapshots").get(),
		).toEqual({ n: stored + 1 });
		expect(
			incoming.query("SELECT 1 AS present FROM narrator_text_snapshots WHERE sha256 = ?").get(old),
		).toEqual({ present: 1 });
	} finally {
		incoming.close();
	}
});

test("a collection hold keeps sweeps out until it is released", async () => {
	await putPrefixText("held orphan");
	store.run("UPDATE narrator_text_snapshots SET created_at = ?", [oldTime]);
	const release = await holdPrefixSnapshotCollection();
	try {
		for (let step = 0; step < 50; step += 1) {
			const result = await cleanupPrefixSnapshots();
			expect(result).toEqual({ phase: "done", visited: 0, deleted: 0 });
		}
		expect(count("narrator_text_snapshots")).toBe(1);
	} finally {
		release();
		release();
	}
	for (let step = 0; step < 50; step += 1)
		if ((await cleanupPrefixSnapshots()).phase === "done") break;
	expect(count("narrator_text_snapshots")).toBe(0);
});

test("a session export releases its collection hold once the copy is done", async () => {
	await putPrefixText("export orphan");
	store.run("UPDATE narrator_text_snapshots SET created_at = ?", [oldTime]);
	const { zipPath } = await exportData(selection);
	expect(zipPath).toBeTruthy();
	// A hold left open would stop collection for good.
	for (let step = 0; step < 50; step += 1)
		if ((await cleanupPrefixSnapshots()).phase === "done") break;
	expect(count("narrator_text_snapshots")).toBe(0);
});
