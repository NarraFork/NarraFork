/**
 * narrator-context-blobs.test.ts — the side table that holds a narrator's system prompt and
 * context snapshots: readers prefer a side row (even one holding NULL) and fall back to the
 * legacy `narrators` columns; a write splits the narrator (side row seeded from the legacy
 * values, legacy columns nulled); creation and forks write the side row; the public narrator
 * shape (worker reads included) keeps the historical field names and decoded values.
 */
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import type { ContextUsageSnapshot } from "@shared/context-usage";
import { cleanDb } from "../../../tests/setup";
import { sqliteContextQuery } from "../context-composition-history";
import {
	readNarratorContextBlobSync,
	readNarratorContextBlobsQuery,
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
			context_usage_snapshot_json, context_char_cache_json)
		VALUES (?, '["standalone"]', ?, ?, ?, ?, ?)`,
		[id, now, now, prompt, JSON.stringify(snapshot), '{"generation":"g1"}'],
	);
}

function legacyColumns(id: string) {
	return sqlite
		.query(
			`SELECT system_prompt AS prompt, context_usage_snapshot_json AS usage,
				context_char_cache_json AS cache FROM narrators WHERE id = ?`,
		)
		.get(id);
}

function sideRow(id: string) {
	return sqlite
		.query(
			`SELECT system_prompt AS prompt, context_usage_snapshot_json AS usage,
				context_char_cache_json AS cache FROM narrator_context_blobs WHERE narrator_id = ?`,
		)
		.get(id) as { prompt: string | null; usage: string | null; cache: string | null } | null;
}

test("an unsplit narrator reads its legacy values, decoded, through every read path", async () => {
	legacyNarrator("legacy");
	expect(readNarratorContextBlobSync(db, "legacy")).toEqual({
		systemPrompt: "legacy prompt",
		contextUsageSnapshotJson: snapshot,
		contextCharCacheJson: { generation: "g1" } as never,
	});
	// The worker read (relational query + correlated extras) decodes JSON like a column.
	const viaWorker = await narratorService.getById("legacy");
	expect(viaWorker.systemPrompt).toBe("legacy prompt");
	expect(viaWorker.contextUsageSnapshotJson).toEqual(snapshot);
	expect("legacySystemPrompt" in viaWorker).toBe(false);
	const columns = await narratorService.getColumns("legacy", {
		systemPrompt: true,
		contextUsageSnapshotJson: true,
		title: true,
	});
	expect(columns.systemPrompt).toBe("legacy prompt");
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
	});
	// Reading never splits.
	expect(sideRow("legacy")).toBeNull();
});

test("a side row wins over the legacy columns even where it holds NULL", async () => {
	legacyNarrator("split");
	// An inconsistent state the write path never leaves, set by hand: COALESCE would leak the
	// legacy prompt; the presence check must not.
	sqlite.run("INSERT INTO narrator_context_blobs (narrator_id) VALUES ('split')");
	expect(readNarratorContextBlobSync(db, "split")).toEqual({
		systemPrompt: null,
		contextUsageSnapshotJson: null,
		contextCharCacheJson: null,
	});
	const viaWorker = await narratorService.getById("split");
	expect(viaWorker.systemPrompt).toBeNull();
	expect(viaWorker.contextUsageSnapshotJson).toBeNull();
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
	});
	expect(legacyColumns("w")).toEqual({ prompt: null, usage: null, cache: null });
	// A second write touches only the side row.
	writeNarratorContextBlobsSync(db, "w", { systemPrompt: "new" });
	expect(sideRow("w")?.prompt).toBe("new");
	expect(sideRow("w")?.cache).toBe('{"generation":"g1"}');
});

test("the native and dialect-neutral writers split the same way", async () => {
	legacyNarrator("native");
	writeNarratorContextBlobsNative(sqlite, "native", { contextCharCacheJson: null });
	expect(sideRow("native")).toMatchObject({ prompt: "legacy prompt", cache: null });
	expect(legacyColumns("native")).toEqual({ prompt: null, usage: null, cache: null });

	legacyNarrator("query");
	const changed = { ...snapshot, requestId: "req-2" };
	await writeNarratorContextBlobsQuery(sqliteContextQuery(sqlite), "query", {
		contextUsageSnapshotJson: changed,
	});
	expect(JSON.parse(sideRow("query")?.usage ?? "null")).toEqual(changed);
	expect(sideRow("query")?.prompt).toBe("legacy prompt");
	expect(legacyColumns("query")).toEqual({ prompt: null, usage: null, cache: null });
});

test("creation and forks write the side row in the same transaction", async () => {
	const created = await narratorService.create({ title: "With prompt", systemPrompt: "Be brief." });
	expect(created.systemPrompt).toBe("Be brief.");
	expect(sideRow(created.id)?.prompt).toBe("Be brief.");
	expect(legacyColumns(created.id)).toEqual({ prompt: null, usage: null, cache: null });

	const child = await narratorService.forkNarrator(created.id, null, { inheritMode: "fresh" });
	expect(child.systemPrompt).toBe("Be brief.");
	expect(sideRow(child.id)?.prompt).toBe("Be brief.");
	expect(legacyColumns(child.id)).toEqual({ prompt: null, usage: null, cache: null });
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
