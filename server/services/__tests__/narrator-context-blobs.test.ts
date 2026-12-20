/**
 * narrator-context-blobs.test.ts — the side table that holds a narrator's system prompt,
 * context snapshots and compaction summary: readers prefer a side row (even one holding NULL;
 * only the summary, which moved later, falls back where the side value is NULL) and fall back
 * to the legacy `narrators` columns; a write splits the narrator (side row seeded from the legacy
 * values, legacy columns nulled); creation and forks write the side row; the public narrator
 * shape (worker reads included) keeps the historical field names and decoded values.
 */
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import type { ContextUsageSnapshot } from "@shared/context-usage";
import { cleanDb } from "../../../tests/setup";
import { sqliteContextQuery } from "../context-composition-history";
import {
	readNarratorContextBlobsQuery,
	readNarratorContextBlobSync,
	writeNarratorContextBlobsNative,
	writeNarratorContextBlobsQuery,
	writeNarratorContextBlobsSync,
} from "../narrator-context-blobs";
import { getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDbModule, db, sqlite }));
const { narratorService } = await import("../narrator-service");

afterAll(async () => {
	mock.module("../../db", () => realDbModule);
	await fixture.close();
});

const now = "2026-12-01T00:00:00.000Z";
const snapshot: ContextUsageSnapshot = {
	requestId: "req-1",
	startedAt: now,
	source: "usage",
	percentage: 12,
	contextWindow: 1000,
	occupiedTokens: 120,
	inputCharacters: null,
	composition: null,
};

beforeEach(() => cleanDb(sqlite));

/** A narrator written the old way: blobs only in the legacy columns, no side row. */
function legacyNarrator(id: string, prompt: string | null = "legacy prompt") {
	sqlite.run(
		`INSERT INTO narrators (id, traits, created_at, updated_at, system_prompt,
			context_usage_snapshot_json, context_char_cache_json, context_summary)
		VALUES (?, '["standalone"]', ?, ?, ?, ?, ?, 'legacy summary')`,
		[id, now, now, prompt, JSON.stringify(snapshot), '{"generation":"g1"}'],
	);
}

function legacyColumns(id: string) {
	return sqlite
		.query(
			`SELECT system_prompt AS prompt, context_usage_snapshot_json AS usage,
				context_char_cache_json AS cache, context_summary AS summary FROM narrators WHERE id = ?`,
		)
		.get(id) as Record<"prompt" | "usage" | "cache" | "summary", string | null> | null;
}

function sideRow(id: string) {
	return sqlite
		.query(
			`SELECT system_prompt AS prompt, context_usage_snapshot_json AS usage,
				context_char_cache_json AS cache, context_summary AS summary
				FROM narrator_context_blobs WHERE narrator_id = ?`,
		)
		.get(id) as {
		prompt: string | null;
		usage: string | null;
		cache: string | null;
		summary: string | null;
	} | null;
}

test("an unsplit narrator reads its legacy values, decoded, through every read path", async () => {
	legacyNarrator("legacy");
	expect(readNarratorContextBlobSync(db, "legacy")).toEqual({
		systemPrompt: "legacy prompt",
		contextUsageSnapshotJson: snapshot,
		contextCharCacheJson: { generation: "g1" } as never,
		contextSummary: "legacy summary",
	});
	// The worker read (relational query + correlated extras) decodes JSON like a column.
	const viaWorker = await narratorService.getById("legacy");
	expect(viaWorker.systemPrompt).toBe("legacy prompt");
	expect(viaWorker.contextUsageSnapshotJson).toEqual(snapshot);
	expect(viaWorker.contextSummary).toBe("legacy summary");
	expect("legacySystemPrompt" in viaWorker).toBe(false);
	expect("legacyContextSummary" in viaWorker).toBe(false);
	const columns = await narratorService.getColumns("legacy", {
		systemPrompt: true,
		contextUsageSnapshotJson: true,
		contextSummary: true,
		title: true,
	});
	expect(columns.systemPrompt).toBe("legacy prompt");
	expect(columns.contextSummary).toBe("legacy summary");
	expect(columns.contextUsageSnapshotJson).toEqual(snapshot);
	sqlite.run(
		`UPDATE narrators SET type = 'primary', handle = 'blobby', handle_fold = 'blobby',
			traits = '["standalone","named"]' WHERE id = 'legacy'`,
	);
	const [named] = await narratorService.listNamed();
	expect(named?.contextUsageSnapshotJson).toEqual(snapshot);
	expect((await narratorService.getByHandle("blobby"))?.contextUsageSnapshotJson).toEqual(snapshot);
	expect(await readNarratorContextBlobsQuery(sqliteContextQuery(sqlite), "legacy")).toMatchObject({
		systemPrompt: "legacy prompt",
		contextUsageSnapshotJson: snapshot,
		contextSummary: "legacy summary",
	});
	// Reading never splits.
	expect(sideRow("legacy")).toBeNull();
});

test("a side row wins over the legacy columns even where it holds NULL, but for the summary", async () => {
	legacyNarrator("split");
	// An inconsistent state the write path never leaves, set by hand: COALESCE would leak the
	// legacy prompt; the presence check must not. The summary is the one COALESCE: a side row
	// written before it moved has NULL there and the summary still in `narrators`.
	sqlite.run("INSERT INTO narrator_context_blobs (narrator_id) VALUES ('split')");
	expect(readNarratorContextBlobSync(db, "split")).toEqual({
		systemPrompt: null,
		contextUsageSnapshotJson: null,
		contextCharCacheJson: null,
		contextSummary: "legacy summary",
	});
	const viaWorker = await narratorService.getById("split");
	expect(viaWorker.systemPrompt).toBeNull();
	expect(viaWorker.contextUsageSnapshotJson).toBeNull();
	expect(viaWorker.contextSummary).toBe("legacy summary");
	expect(await readNarratorContextBlobsQuery(sqliteContextQuery(sqlite), "split")).toMatchObject({
		systemPrompt: null,
		contextSummary: "legacy summary",
	});
});

test("a side row from before the summary moved takes the legacy summary on its next write", async () => {
	for (const [id, write] of [
		["sync", () => writeNarratorContextBlobsSync(db, "sync", { systemPrompt: "new" })],
		["native", () => writeNarratorContextBlobsNative(sqlite, "native", { systemPrompt: "new" })],
		[
			"query",
			() =>
				writeNarratorContextBlobsQuery(sqliteContextQuery(sqlite), "query", {
					systemPrompt: "new",
				}),
		],
	] as const) {
		legacyNarrator(id);
		sqlite.run("INSERT INTO narrator_context_blobs (narrator_id) VALUES (?)", [id]);
		await write();
		expect(sideRow(id)).toMatchObject({ prompt: "new", summary: "legacy summary" });
		expect(legacyColumns(id)).toEqual({ prompt: null, usage: null, cache: null, summary: null });
		expect(readNarratorContextBlobSync(db, id)?.contextSummary).toBe("legacy summary");
	}
	// A patch that clears the summary clears it, legacy value and all.
	legacyNarrator("cleared");
	sqlite.run("INSERT INTO narrator_context_blobs (narrator_id) VALUES ('cleared')");
	writeNarratorContextBlobsSync(db, "cleared", { contextSummary: null });
	expect(readNarratorContextBlobSync(db, "cleared")?.contextSummary).toBeNull();
	expect(legacyColumns("cleared")?.summary).toBeNull();
});

test("a write seeds the side row from every legacy column, applies the patch and nulls legacy", () => {
	legacyNarrator("w");
	db.transaction((tx) => {
		writeNarratorContextBlobsSync(tx, "w", { contextUsageSnapshotJson: null });
	});
	expect(sideRow("w")).toEqual({
		prompt: "legacy prompt",
		usage: null,
		cache: '{"generation":"g1"}',
		summary: "legacy summary",
	});
	expect(legacyColumns("w")).toEqual({ prompt: null, usage: null, cache: null, summary: null });
	// A second write touches only the side row.
	writeNarratorContextBlobsSync(db, "w", { systemPrompt: "new" });
	expect(sideRow("w")?.prompt).toBe("new");
	expect(sideRow("w")?.cache).toBe('{"generation":"g1"}');
});

test("the native and dialect-neutral writers split the same way", async () => {
	legacyNarrator("native");
	writeNarratorContextBlobsNative(sqlite, "native", { contextCharCacheJson: null });
	expect(sideRow("native")).toMatchObject({ prompt: "legacy prompt", cache: null });
	expect(legacyColumns("native")).toEqual({
		prompt: null,
		usage: null,
		cache: null,
		summary: null,
	});

	legacyNarrator("query");
	const changed = { ...snapshot, requestId: "req-2" };
	await writeNarratorContextBlobsQuery(sqliteContextQuery(sqlite), "query", {
		contextUsageSnapshotJson: changed,
	});
	expect(JSON.parse(sideRow("query")?.usage ?? "null")).toEqual(changed);
	expect(sideRow("query")?.prompt).toBe("legacy prompt");
	expect(legacyColumns("query")).toEqual({ prompt: null, usage: null, cache: null, summary: null });
});

test("creation and forks write the side row in the same transaction", async () => {
	const created = await narratorService.create({ title: "With prompt", systemPrompt: "Be brief." });
	expect(created.systemPrompt).toBe("Be brief.");
	expect(sideRow(created.id)?.prompt).toBe("Be brief.");
	expect(legacyColumns(created.id)).toEqual({
		prompt: null,
		usage: null,
		cache: null,
		summary: null,
	});

	const child = await narratorService.forkNarrator(created.id, null, { inheritMode: "fresh" });
	expect(child.systemPrompt).toBe("Be brief.");
	expect(sideRow(child.id)?.prompt).toBe("Be brief.");
	expect(legacyColumns(child.id)).toEqual({
		prompt: null,
		usage: null,
		cache: null,
		summary: null,
	});
	// A fork reads its unsplit parent's legacy prompt and still writes the child split.
	legacyNarrator("old-parent", "old prompt");
	const fromLegacy = await narratorService.forkNarrator("old-parent", null, {
		inheritMode: "fresh",
	});
	expect(sideRow(fromLegacy.id)?.prompt).toBe("old prompt");
	expect(sideRow("old-parent")).toBeNull();
});

test("the side row goes with its narrator", () => {
	legacyNarrator("gone");
	writeNarratorContextBlobsSync(db, "gone", {});
	expect(sideRow("gone")).not.toBeNull();
	sqlite.run("DELETE FROM narrators WHERE id = 'gone'");
	expect(sideRow("gone")).toBeNull();
});
