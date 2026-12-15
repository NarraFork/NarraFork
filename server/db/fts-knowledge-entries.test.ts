/**
 * The knowledge entry FTS update trigger (v2) re-indexes an entry only when an indexed column
 * changes: v1 fired on every column, so a metadata write re-tokenized the whole current_content.
 */

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { ensureFts } from "./fts";

const V1_ENTRY_UPDATE = `
	CREATE TRIGGER knowledge_entries_fts_update AFTER UPDATE ON knowledge_entries BEGIN
		INSERT INTO knowledge_entries_fts(knowledge_entries_fts, rowid, title, current_content, current_keywords)
		VALUES ('delete', OLD.rowid, OLD.title, OLD.current_content, OLD.current_keywords);
		INSERT INTO knowledge_entries_fts(rowid, title, current_content, current_keywords)
		VALUES (NEW.rowid, NEW.title, NEW.current_content, NEW.current_keywords);
	END
`;

function fixture(): Database {
	const sqlite = new Database(":memory:");
	sqlite.exec(`
		CREATE TABLE narrators(id TEXT PRIMARY KEY, title TEXT);
		CREATE TABLE narrator_messages(id TEXT PRIMARY KEY, content_text TEXT);
		CREATE TABLE knowledge_entries(
			id TEXT PRIMARY KEY, title TEXT NOT NULL, current_content TEXT NOT NULL,
			current_keywords TEXT, classification TEXT, next_version INTEGER NOT NULL DEFAULT 1
		);
	`);
	return sqlite;
}

function triggerSql(sqlite: Database, name: string): string | undefined {
	return (
		sqlite.query("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name) as
			| { sql: string }
			| undefined
	)?.sql;
}

function hits(sqlite: Database, query: string): string[] {
	return (
		sqlite
			.query(
				`SELECT e.id FROM knowledge_entries_fts JOIN knowledge_entries e
				 ON e.rowid = knowledge_entries_fts.rowid
				 WHERE knowledge_entries_fts MATCH ? ORDER BY e.id`,
			)
			.all(query) as Array<{ id: string }>
	).map((row) => row.id);
}

/** FTS5 rows of the index's own docsize table: one per indexed entry version written. */
function indexWrites(sqlite: Database): number {
	return (
		sqlite.query("SELECT count(*) AS n FROM knowledge_entries_fts_docsize").get() as { n: number }
	).n;
}

describe("knowledge entry FTS update trigger v2", () => {
	test("an installed v1 definition is replaced, and only once", () => {
		const sqlite = fixture();
		sqlite.exec(`
			CREATE VIRTUAL TABLE knowledge_entries_fts USING fts5(
				title, current_content, current_keywords, content='knowledge_entries',
				content_rowid=rowid, tokenize='trigram'
			);
			${V1_ENTRY_UPDATE};
		`);
		ensureFts(sqlite, { wasClean: true });
		const installed = triggerSql(sqlite, "knowledge_entries_fts_update");
		expect(installed).toContain(
			"AFTER UPDATE OF title, current_content, current_keywords ON knowledge_entries",
		);
		expect(installed).toContain("narrafork:trigger-version 2");
		ensureFts(sqlite, { wasClean: true });
		expect(triggerSql(sqlite, "knowledge_entries_fts_update")).toBe(installed);
	});

	test("indexed columns re-index the entry; metadata writes leave the index alone", () => {
		const sqlite = fixture();
		ensureFts(sqlite, { wasClean: true });
		sqlite.run(
			"INSERT INTO knowledge_entries (id, title, current_content) VALUES ('k1', 'Deploy guide', 'original steps')",
		);
		sqlite.run("UPDATE knowledge_entries SET current_content = 'revised steps' WHERE id = 'k1'");
		expect(hits(sqlite, "original")).toEqual([]);
		expect(hits(sqlite, "revised")).toEqual(["k1"]);
		sqlite.run("UPDATE knowledge_entries SET current_keywords = 'rollout' WHERE id = 'k1'");
		expect(hits(sqlite, "rollout")).toEqual(["k1"]);
		sqlite.run("UPDATE knowledge_entries SET title = 'Release guide' WHERE id = 'k1'");
		expect(hits(sqlite, "Release")).toEqual(["k1"]);
		expect(hits(sqlite, "Deploy")).toEqual([]);

		// Drop the entry from the index: a v1 trigger would put it back on any update.
		sqlite.run(
			"INSERT INTO knowledge_entries_fts(knowledge_entries_fts, rowid, title, current_content, current_keywords) SELECT 'delete', rowid, title, current_content, current_keywords FROM knowledge_entries WHERE id = 'k1'",
		);
		const writes = indexWrites(sqlite);
		sqlite.run(
			"UPDATE knowledge_entries SET classification = 'internal', next_version = next_version + 1 WHERE id = 'k1'",
		);
		sqlite.run("UPDATE knowledge_entries SET current_content = current_content WHERE id = 'k1'");
		expect(indexWrites(sqlite)).toBe(writes);
		expect(hits(sqlite, "revised")).toEqual([]);
	});
});
