/**
 * The search index file's steps (docs/BLOCK_STORAGE-DESIGN.md §4.6), run inline on a real
 * database and a real index file: what changed reaches the file, whatever happens in between, and
 * a file that does not belong to the database is started over.
 */

import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import { BLOCK_INDEX_TEXT_VERSION } from "@shared/narrator-blocks/plan";
import { cleanDb } from "../../../tests/setup";
import { getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDbModule, db, sqlite }));

// narrator-service must be imported before narrator-persistence (pre-existing cycle).
await import("../narrator-service");
const { narratorStore } = await import("../narrator-store");
const blockSync = await import("../narrator-block-sync");
const { ensureFts, retireBlockIndex } = await import("../../db/fts");
const store = await import("../../db/search-index-store");
const core = await import("../block-index-core");

const NOW = "2026-10-01T00:00:00.000Z";
const path = store.searchIndexStorePath(sqlite.filename);
const wait = { sleep: async () => {} };
let pacing = core.newBlockIndexPacing();
let file: Database | undefined;

function open() {
	file?.close();
	file = undefined;
	const opened = core.openSearchIndex(sqlite, path);
	file = opened.file;
	return { file: opened.file, rebuilt: opened.rebuilt };
}

const changes = () =>
	(sqlite.query("SELECT count(*) AS n FROM narrator_block_index_changes").get() as { n: number }).n;

async function settle(index: Database, main = false): Promise<number> {
	let applied = 0;
	let afterSeq = 0;
	for (;;) {
		const step = await core.applyBlockIndexChanges(
			{ app: sqlite, file: index },
			{ afterSeq, main },
			pacing,
			wait,
		);
		applied += step.applied;
		afterSeq = step.lastSeq;
		if (!step.more) return applied;
	}
}

async function fill(index: Database): Promise<number> {
	for (let steps = 1; steps < 200; steps++) {
		const step = await core.fillSearchIndex(sqlite, index, wait);
		expect(step.needsBytes).toBeUndefined();
		for (const id of step.resync) blockSync.reindexEnvelope(id);
		if (step.filled) return steps;
	}
	throw new Error("the fill does not end");
}

/** Block ids `index` finds for a word, a rowid without a block as null. */
function found(index: Database, word: string): Array<string | null> {
	const rows = index
		.query("SELECT rowid FROM narrator_blocks_fts WHERE narrator_blocks_fts MATCH ? ORDER BY rowid")
		.all(`"${word}"`) as Array<{ rowid: number }>;
	return rows.map(
		({ rowid }) =>
			(
				sqlite.query("SELECT id FROM narrator_blocks WHERE rowid = ?").get(rowid) as {
					id: string;
				} | null
			)?.id ?? null,
	);
}

const blockOf = (messageId: string) =>
	(
		sqlite.query("SELECT id FROM narrator_blocks WHERE message_id = ?").get(messageId) as {
			id: string;
		}
	).id;

function remove(messageId: string): void {
	sqlite.run("DELETE FROM narrator_message_refs WHERE message_id = ?", [messageId]);
	sqlite.run("DELETE FROM narrator_messages WHERE id = ?", [messageId]);
}

const say = async (text: string) => (await narratorStore.appendInput("n1", text)).id;

beforeEach(() => {
	file?.close();
	file = undefined;
	for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(path + suffix, { force: true });
	for (const name of store.retiredBlockIndexes(sqlite)) sqlite.run(`DROP TABLE ${name}`);
	cleanDb(sqlite);
	sqlite.run("DELETE FROM maintenance_jobs WHERE job LIKE 'block_index_file%'");
	ensureFts(sqlite, { wasClean: true });
	sqlite.run("DELETE FROM narrator_blocks_fts");
	sqlite.run("DELETE FROM narrator_block_index_changes");
	sqlite.run("INSERT INTO narrators (id, title, created_at, updated_at) VALUES ('n1', 'N', ?, ?)", [
		NOW,
		NOW,
	]);
	pacing = core.newBlockIndexPacing();
});
afterEach(() => {
	file?.close();
	file = undefined;
});
afterAll(async () => {
	blockSync.stopBlockSyncSweep();
	store.setBlockIndexInFile(false);
	mock.module("../../db", () => realDbModule);
	await fixture.close();
});

describe("changes", () => {
	test("a new, a changed and a deleted block reach the file, and their rows go", async () => {
		const { file: index } = open();
		const id = await say("gooseberries in the cellar");
		expect(changes()).toBeGreaterThan(0);
		expect(await settle(index)).toBeGreaterThan(0);
		expect(changes()).toBe(0);
		expect(found(index, "gooseberries")).toEqual([blockOf(id)]);
		// The main database's own index is not written unless asked to be.
		expect(found(sqlite, "gooseberries")).toEqual([]);

		sqlite.run(
			"UPDATE narrator_blocks SET payload = replace(payload, 'gooseberries', 'persimmons') WHERE message_id = ?",
			[id],
		);
		const { queueBlockIndex } = await import("../narrator-block-index");
		queueBlockIndex(blockOf(id));
		await settle(index, true);
		expect(found(index, "gooseberries")).toEqual([]);
		expect(found(index, "persimmons")).toHaveLength(1);
		expect(found(sqlite, "persimmons")).toHaveLength(1);

		remove(id);
		expect(sqlite.query("SELECT DISTINCT hidden FROM narrator_block_index_changes").all()).toEqual([
			{ hidden: 1 },
		]);
		await settle(index);
		expect(found(index, "persimmons")).toEqual([]);
	});

	test("a block that takes a deleted one's rowid is found by its own text only", async () => {
		const { file: index } = open();
		const old = await say("quince jam");
		await settle(index);
		const { rowid } = sqlite
			.query("SELECT rowid FROM narrator_blocks WHERE message_id = ?")
			.get(old) as { rowid: number };
		remove(old);
		const next = await say("medlar jelly");
		expect(
			sqlite.query("SELECT rowid FROM narrator_blocks WHERE message_id = ?").get(next),
		).toEqual({ rowid });
		await settle(index);
		expect(found(index, "quince")).toEqual([]);
		expect(found(index, "medlar")).toEqual([blockOf(next)]);
	});

	test("a change made while its block is being written is taken over next", async () => {
		const { file: index } = open();
		const id = await say("damson wine");
		// Between the read and the main database's commit: the first pause of a taken lock.
		const holder = new Database(sqlite.filename);
		const app = new Database(sqlite.filename);
		app.run("PRAGMA busy_timeout = 0");
		holder.run("BEGIN IMMEDIATE");
		let raced = false;
		const step = await core.applyBlockIndexChanges(
			{ app, file: index },
			{ afterSeq: 0, main: false },
			pacing,
			{
				sleep: async () => {
					if (raced) return;
					raced = true;
					holder.run("ROLLBACK");
					sqlite.run(
						"UPDATE narrator_blocks SET payload = replace(payload, 'damson', 'greengage') WHERE message_id = ?",
						[id],
					);
					const { hideBlockIndex } = await import("../narrator-block-index");
					hideBlockIndex(blockOf(id));
				},
			},
		);
		holder.close();
		app.close();
		expect(raced).toBe(true);
		expect(step.applied).toBeGreaterThan(0);
		expect(changes()).toBe(1);
		await settle(index);
		expect(found(index, "damson")).toEqual([]);
		expect(found(index, "greengage")).toEqual([blockOf(id)]);
	});

	test("an envelope waiting for its sync keeps its change, and does not stop the others", async () => {
		const { file: index } = open();
		const waiting = await say("sloe gin");
		const ready = await say("rowan jelly");
		sqlite.run("INSERT OR IGNORE INTO narrator_block_sync_queue (message_id) VALUES (?)", [
			waiting,
		]);
		await settle(index);
		expect(found(index, "sloe")).toEqual([]);
		expect(found(index, "rowan")).toEqual([blockOf(ready)]);
		expect(changes()).toBeGreaterThan(0);
		sqlite.run("DELETE FROM narrator_block_sync_queue");
		await settle(index);
		expect(found(index, "sloe")).toEqual([blockOf(waiting)]);
		expect(changes()).toBe(0);
	});

	test("much text is taken over in several transactions", async () => {
		const { file: index } = open();
		for (let i = 0; i < 6; i++) await say(`batch${i} ${"filler text ".repeat(10_000)}`);
		const link = () => store.readSearchIndexLink(sqlite)?.seq ?? 0;
		const before = link();
		await settle(index, true);
		expect(link() - before).toBeGreaterThan(2);
		for (let i = 0; i < 6; i++) expect(found(index, `batch${i}`)).toHaveLength(1);
	});

	test("what a version from before the file queues is taken over too", async () => {
		const { file: index } = open();
		const id = await say("bullace");
		await settle(index);
		sqlite.run(
			"UPDATE narrator_blocks SET payload = replace(payload, 'bullace', 'mirabelle') WHERE message_id = ?",
			[id],
		);
		const queue = sqlite.query(
			`INSERT INTO narrator_block_index_queue (block_id, version) VALUES (?, 1)
			 ON CONFLICT (block_id) DO UPDATE SET version = version + 1`,
		);
		queue.run(blockOf(id));
		expect(changes()).toBe(1);
		queue.run(blockOf(id));
		expect(changes()).toBe(2);
		await settle(index);
		expect(found(index, "mirabelle")).toEqual([blockOf(id)]);
		expect(found(index, "bullace")).toEqual([]);
	});
});

describe("pairing", () => {
	test("a crash between the two commits repeats the batch", async () => {
		const { file: index } = open();
		await say("apricots");
		await settle(index);
		const known = store.readSearchIndexLink(sqlite);
		const id = await say("cloudberries");
		// The file commits, then the main database's transaction fails.
		sqlite.run(
			"CREATE TRIGGER fail BEFORE DELETE ON narrator_block_index_changes BEGIN SELECT RAISE(ABORT, 'power cut'); END",
		);
		await expect(settle(index)).rejects.toThrow("power cut");
		sqlite.run("DROP TRIGGER fail");
		expect(store.readSearchIndexLink(sqlite)).toEqual(known);
		const again = open();
		expect(again.rebuilt).toBeNull();
		await settle(again.file);
		expect(found(again.file, "cloudberries")).toEqual([blockOf(id)]);
		expect(found(again.file, "apricots")).toHaveLength(1);
		expect(changes()).toBe(0);
	});

	test("a main database that lost its last commits has their blocks put right", async () => {
		const { file: index } = open();
		const id = await say("dewberries");
		await settle(index);
		const known = store.readSearchIndexLink(sqlite);
		if (!known) throw new Error("no link");
		const block = blockOf(id);
		const payload = sqlite.query("SELECT payload FROM narrator_blocks WHERE id = ?").get(block) as {
			payload: string;
		};
		sqlite.run(
			"UPDATE narrator_blocks SET payload = replace(payload, 'dewberries', 'elderberries') WHERE id = ?",
			[block],
		);
		(await import("../narrator-block-index")).queueBlockIndex(block);
		await settle(index);
		expect(found(index, "elderberries")).toHaveLength(1);
		// A backup from before that is put back: the row, the counter, no change recorded.
		sqlite.run("UPDATE narrator_blocks SET payload = ? WHERE id = ?", [payload.payload, block]);
		store.writeSearchIndexLink(sqlite, known);
		const again = open();
		expect(again.rebuilt).toBeNull();
		await settle(again.file);
		expect(found(again.file, "elderberries")).toEqual([]);
		expect(found(again.file, "dewberries")).toEqual([block]);
	});

	test.each([
		["missing", () => fs.rmSync(path), "missing"],
		["another database's", () => store.disownSearchIndex(sqlite), "another database"],
		[
			"older than the database",
			() => store.writeSearchIndexSeq(sqlite, 1_000_000),
			"older than the database",
		],
		[
			"not a database",
			() => fs.writeFileSync(path, "not a database, but long enough to have a header".repeat(100)),
			"not a database",
		],
	] as const)(
		"a file that is %s is started over and filled again",
		async (_name, spoil, reason) => {
			const { file: index } = open();
			const id = await say("huckleberries");
			await fill(index);
			await settle(index);
			file?.close();
			file = undefined;
			spoil();
			const again = open();
			expect(again.rebuilt).toContain(reason);
			expect(core.isSearchIndexFilled(again.file)).toBe(false);
			expect(found(again.file, "huckleberries")).toEqual([]);
			await fill(again.file);
			expect(found(again.file, "huckleberries")).toEqual([blockOf(id)]);
			// And it is this database's from here on.
			expect(open().rebuilt).toBeNull();
		},
	);

	test("where search reads survives a rebuild", () => {
		open();
		const link = store.readSearchIndexLink(sqlite);
		if (!link) throw new Error("no link");
		store.writeSearchIndexLink(sqlite, { ...link, inFile: true });
		file?.close();
		file = undefined;
		fs.rmSync(path);
		expect(open().rebuilt).toContain("missing");
		expect(store.readSearchIndexLink(sqlite)?.inFile).toBe(true);
	});

	test("block rows rebuilt by a migration disown the file", async () => {
		const { file: index } = open();
		await say("loganberries");
		await fill(index);
		// SQLite drops a table's triggers with it.
		sqlite.run("DROP TRIGGER narrator_blocks_index_delete");
		ensureFts(sqlite, { wasClean: true });
		expect(open().rebuilt).toContain("rows moved");
		const next = await say("tayberries");
		remove(next);
		expect(
			sqlite.query("SELECT 1 FROM narrator_block_index_changes WHERE hidden = 1").get(),
		).toBeTruthy();
	});
});

describe("filling the file", () => {
	test("covers every envelope in slices, and what changed meanwhile", async () => {
		const ids: string[] = [];
		for (let i = 0; i < 450; i++) ids.push(await say(`plum${i} from the orchard`));
		sqlite.run("DELETE FROM narrator_block_index_changes");
		const { file: index } = open();
		const first = await core.fillSearchIndex(sqlite, index, wait);
		expect(first.filled).toBe(false);
		// One already gone over, one still ahead.
		for (const id of [ids[0], ids[449]]) remove(id);
		expect(await fill(index)).toBeGreaterThan(1);
		expect(core.isSearchIndexFilled(index)).toBe(true);
		await settle(index);
		expect(found(index, "orchard")).toHaveLength(448);
		expect(found(index, "orchard")).not.toContain(null);
	});

	test("goes on where it was after a restart", async () => {
		for (let i = 0; i < 250; i++) await say(`pear${i} from the orchard`);
		const { file: index } = open();
		expect((await core.fillSearchIndex(sqlite, index, wait)).filled).toBe(false);
		const again = open();
		const done = found(again.file, "orchard").length;
		expect(done).toBe(200);
		expect(await fill(again.file)).toBe(1);
		expect(found(again.file, "orchard")).toHaveLength(250);
	});

	test("an envelope whose sync is owed goes to the main thread", async () => {
		const id = await say("whitecurrants");
		sqlite.run("DELETE FROM narrator_block_index_changes");
		sqlite.run("INSERT OR IGNORE INTO narrator_block_sync_queue (message_id) VALUES (?)", [id]);
		const { file: index } = open();
		const step = await core.fillSearchIndex(sqlite, index, wait);
		expect(step).toMatchObject({ filled: true, resync: [id] });
		blockSync.reindexEnvelope(id);
		sqlite.run("DELETE FROM narrator_block_sync_queue");
		await settle(index);
		expect(found(index, "whitecurrants")).toEqual([blockOf(id)]);
	});

	test("new text rules go over everything again, in the same file", async () => {
		const id = await say("redcurrants");
		const { file: index } = open();
		await fill(index);
		await settle(index);
		const { rowid } = sqlite
			.query("SELECT rowid FROM narrator_blocks WHERE message_id = ?")
			.get(id) as { rowid: number };
		index.run("DELETE FROM narrator_blocks_fts WHERE rowid = ?", [rowid]);
		index.run("INSERT INTO narrator_blocks_fts(rowid, text) VALUES (?, 'by the older rules')", [
			rowid,
		]);
		index.run("UPDATE block_index_state SET text_version = ?", [BLOCK_INDEX_TEXT_VERSION - 1]);
		const again = open();
		expect(again.rebuilt).toBeNull();
		expect(core.isSearchIndexFilled(again.file)).toBe(false);
		await fill(again.file);
		expect(found(again.file, "older rules")).toEqual([]);
		expect(found(again.file, "redcurrants")).toEqual([blockOf(id)]);
		expect(open().rebuilt).toBeNull();
		expect(core.isSearchIndexFilled(file as Database)).toBe(true);
	});

	test("waits for the disk space the index needs", async () => {
		await say(`blackcurrants ${"and more of them ".repeat(1_000)}`);
		const { file: index } = open();
		await settle(index, true);
		expect(core.indexedChars(sqlite)).toBeGreaterThan(17_000);
		const step = await core.fillSearchIndex(sqlite, index, {
			...wait,
			freeBytes: () => 512 * 1024 * 1024,
		});
		expect(step).toMatchObject({ filled: false, resync: [] });
		expect(step.needsBytes).toBeGreaterThan(0);
		expect(core.isSearchIndexFilled(index)).toBe(false);
		expect(await fill(index)).toBe(1);
	});
});

describe("the index left behind", () => {
	test("is cleared in small steps, while a new one in its place is left alone", async () => {
		sqlite.transaction(() => {
			for (let rowid = 1; rowid <= 3_000; rowid++)
				sqlite.run("INSERT INTO narrator_blocks_fts(rowid, text) VALUES (?, ?)", [
					rowid,
					`entry ${rowid} ${Bun.hash(String(rowid)).toString(36).repeat(8)}`,
				]);
		})();
		sqlite.transaction(() => retireBlockIndex(sqlite))();
		expect(store.retiredBlockIndexes(sqlite)).toEqual(["narrator_blocks_fts_old"]);
		// An older version ran, and started an index of its own.
		store.createBlockIndexTable(sqlite);
		sqlite.run("INSERT INTO narrator_blocks_fts(rowid, text) VALUES (1, 'written since')");
		const pauses: number[] = [];
		let steps = 0;
		while (
			await core.clearRetiredBlockIndex(sqlite, pacing, {
				sleep: async (ms) => {
					pauses.push(ms);
				},
			})
		)
			expect(++steps).toBeLessThan(100);
		expect(pauses.length).toBeGreaterThan(10);
		expect(store.retiredBlockIndexes(sqlite)).toEqual([]);
		expect(
			sqlite.query("SELECT count(*) AS n FROM sqlite_master WHERE name GLOB '*fts_old*'").get(),
		).toEqual({ n: 0 });
		expect(found(sqlite, "written since")).toHaveLength(1);
		// Its pages are free for reuse.
		expect(
			(sqlite.query("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count,
		).toBeGreaterThan(50);
	});

	test("goes on after a restart, and a second one waits its turn", async () => {
		for (const text of ["first", "second"]) {
			sqlite.transaction(() => {
				for (let rowid = 1; rowid <= 300; rowid++)
					sqlite.run("INSERT INTO narrator_blocks_fts(rowid, text) VALUES (?, ?)", [
						rowid,
						`${text} ${rowid}`,
					]);
			})();
			sqlite.transaction(() => retireBlockIndex(sqlite))();
			store.createBlockIndexTable(sqlite);
		}
		expect(store.retiredBlockIndexes(sqlite)).toHaveLength(2);
		const stop = new AbortController();
		expect(
			await core.clearRetiredBlockIndex(sqlite, pacing, {
				sleep: async () => stop.abort(),
				signal: stop.signal,
			}),
		).toBe(true);
		pacing = core.newBlockIndexPacing();
		for (let steps = 0; await core.clearRetiredBlockIndex(sqlite, pacing, wait);)
			expect(++steps).toBeLessThan(20);
		expect(store.retiredBlockIndexes(sqlite)).toEqual([]);
	});
});

describe("startup", () => {
	test("an older version's index is taken out of use once search reads the file", () => {
		open();
		const link = store.readSearchIndexLink(sqlite);
		if (!link) throw new Error("no link");
		store.writeSearchIndexLink(sqlite, { ...link, inFile: true });
		expect(ensureFts(sqlite, { wasClean: true })).toEqual({ rebuilt: false });
		expect(store.isBlockIndexInFile()).toBe(true);
		expect(store.retiredBlockIndexes(sqlite)).toEqual(["narrator_blocks_fts_old"]);
		expect(
			sqlite
				.query(
					"SELECT name FROM sqlite_master WHERE name LIKE 'narrator_blocks_fts%' AND name NOT GLOB '*_old*'",
				)
				.all(),
		).toEqual([]);
		store.setBlockIndexInFile(false);
	});
});
