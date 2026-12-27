import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readSqliteModelHistorySignature } from "../../../server/services/agent-runtime/model-history-revision";
import {
	MODEL_HISTORY_SQLITE_TRIGGERS,
	renderModelHistoryRevisionSql,
	renderModelHistoryRevisionSqlV7,
	renderModelHistoryRevisionSqlV8,
	renderModelHistoryRevisionSqlV9,
	renderModelHistoryRevisionSqlV10,
} from "../../../server/services/agent-runtime/model-history-revision-sql";
import { modelHistoryRevisionSql } from "../../../server/services/narrator-runtime-counters";
import {
	appendModelHistoryReinstall,
	assertResourceMigrationValidated,
	finalizeResourceMigration,
	type ResourceMigrationSnapshot,
} from "../../finalize-sqlite-resource-migration";
import { generatePostgresSchema } from "../../generate-postgres-schema";
import {
	appendGeneratedModelHistoryTriggers,
	generatedModelHistoryTriggerSuffix,
	modelHistoryContractOnlyContract,
	modelHistoryContractOnlySql,
	modelHistoryReinstall,
} from "../generated-model-history-triggers";
import { migrationBackfillPrefix, prependMigrationBackfills } from "../migration-backfills";
import {
	narratorCounterRetirementSql,
	narratorRetirementStatements,
	narratorRevisionRetirementStatements,
} from "../narrator-counter-retirement";
import {
	modelHistoryBlockSnapshot,
	modelHistoryRuntimeOnlySnapshot,
	modelHistoryRuntimeSnapshot,
	modelHistorySnapshots,
	modelHistoryStateSnapshot,
	modelHistorySummarySnapshot,
	modelHistoryTombstoneSnapshot,
	modelHistoryToolOutputOnlySnapshot,
	modelHistoryToolOutputSnapshot,
	revisionMigrationSql,
} from "./model-history-migration-fixture";

test("only the exact generated trigger suffix is allowed, installed and validated read-only", () => {
	const { before, after, previousDDL } = modelHistorySnapshots();
	const suffix = generatedModelHistoryTriggerSuffix(before, after, "sqlite");
	const input = appendGeneratedModelHistoryTriggers(revisionMigrationSql, suffix);
	const finalized = finalizeResourceMigration(input, before, after);
	expect(finalized.endsWith(suffix)).toBe(true);
	expect(finalizeResourceMigration(finalized, before, after)).toBe(finalized);
	expect(() => assertResourceMigrationValidated(finalized, before, after)).not.toThrow();
	const db = new Database(":memory:");
	try {
		db.exec(previousDDL);
		db.exec(finalized);
		expect(db.query("SELECT count(*) AS n FROM sqlite_master WHERE type='trigger'").get()).toEqual({
			n: 11,
		});
		expect(db.query("SELECT * FROM model_history_revision_contracts").get()).toEqual({
			id: "model-history",
			installed_version: "model-history-v1",
		});
		db.exec(
			"INSERT INTO narrators(id) VALUES('owner'); INSERT INTO narrator_messages(id,narrator_id,content_json) VALUES('message','owner','[]');",
		);
		expect(db.query("SELECT body_revision FROM narrator_messages").get()).toEqual({
			body_revision: 1,
		});
		expect(db.query("SELECT model_history_revision FROM narrators").get()).toEqual({
			model_history_revision: 1,
		});
	} finally {
		db.close();
	}
	for (const changed of [
		revisionMigrationSql,
		input.replace("model_history_revision + 1", "model_history_revision + 2"),
		`${input}ATTACH DATABASE 'user.db' AS victim;`,
		appendGeneratedModelHistoryTriggers(
			`${revisionMigrationSql}\nCREATE TRIGGER untrusted AFTER UPDATE ON narrators BEGIN DELETE FROM users; END;`,
			suffix,
		),
	])
		expect(() => finalizeResourceMigration(changed, before, after)).toThrow();
});

test("machine triggers are compiled against every target column and later destructive rebuilds fail closed", () => {
	const { before, after } = modelHistorySnapshots();
	const brokenBefore = structuredClone(before),
		brokenAfter = structuredClone(after);
	delete brokenBefore.tables.narrator_messages.columns.origin_label;
	delete brokenAfter.tables.narrator_messages.columns.origin_label;
	const input = appendGeneratedModelHistoryTriggers(
		revisionMigrationSql,
		generatedModelHistoryTriggerSuffix(brokenBefore, brokenAfter, "sqlite"),
	);
	expect(() => finalizeResourceMigration(input, brokenBefore, brokenAfter)).toThrow("origin_label");
	expect(() => finalizeResourceMigration("DROP TABLE narrator_messages;", after, after)).toThrow(
		"versioned reinstall",
	);
});

/** Plain DDL of a fixture snapshot (text/integer columns, single-column FKs). */
function fixtureDDL(snapshot: ResourceMigrationSnapshot): string {
	return Object.entries(snapshot.tables)
		.map(([name, table]) => {
			const columns = Object.values(table.columns).map(
				(column) =>
					`"${column.name}" ${column.type}${column.primaryKey ? " PRIMARY KEY" : ""}${column.notNull ? " NOT NULL" : ""}${column.default !== undefined ? ` DEFAULT ${column.default}` : ""}`,
			);
			const foreignKeys = Object.values(table.foreignKeys).map(
				(fk) =>
					`FOREIGN KEY ("${fk.columnsFrom[0]}") REFERENCES "${fk.tableTo}"("${fk.columnsTo[0]}")`,
			);
			return `CREATE TABLE "${name}" (${[...columns, ...foreignKeys].join(", ")});`;
		})
		.join("\n");
}
/** A current-contract (v8) database whose narrators still carry a chapter FK, and Drizzle's
 * raw rebuild batch. */
function narratorRebuildFixture() {
	const after = modelHistoryToolOutputOnlySnapshot();
	const before = structuredClone(after);
	before.tables.chapters = {
		columns: { id: { name: "id", type: "text", primaryKey: true } },
		foreignKeys: {},
	};
	before.tables.narrators.columns.chapter_id = { name: "chapter_id", type: "text" };
	before.tables.narrators.foreignKeys = {
		narrators_chapter_id_chapters_id_fk: {
			columnsFrom: ["chapter_id"],
			tableTo: "chapters",
			columnsTo: ["id"],
			onDelete: "no action",
			onUpdate: "no action",
		},
	};
	const kept = Object.keys(after.tables.narrators.columns);
	const list = kept.map((column) => `"${column}"`).join(", ");
	// Drizzle's own order: the plain drop precedes its first PRAGMA, which the finalizer hoists.
	const raw = [
		"DROP TABLE `chapters`;",
		"PRAGMA foreign_keys=OFF;",
		"CREATE TABLE `__new_narrators` (\n\t`id` text PRIMARY KEY,\n\t`title` text,\n\t`context_summary` text,\n\t`deleted_at` text\n);",
		`INSERT INTO \`__new_narrators\`(${list}) SELECT ${list} FROM \`narrators\`;`,
		"DROP TABLE `narrators`;",
		"ALTER TABLE `__new_narrators` RENAME TO `narrators`;",
		"PRAGMA foreign_keys=ON;",
	].join("--> statement-breakpoint\n");
	return { before, after, raw };
}
/** The previous migration's end state: tables, the installed contract and history rows. */
function installedContractDatabase(before: ResourceMigrationSnapshot): Database {
	const db = new Database(":memory:");
	db.exec(fixtureDDL(before));
	db.exec(renderModelHistoryRevisionSql("sqlite"));
	db.exec(`INSERT INTO users(id, username) VALUES ('user', 'name');
		INSERT INTO chapters(id) VALUES ('chapter');
		INSERT INTO narrators(id, title, chapter_id) VALUES ('owner', 'kept', 'chapter'), ('holder', 'fork', NULL);
		INSERT INTO narrator_messages(id, narrator_id, content_json, body_format) VALUES ('message', 'owner', '[]', 1);
		INSERT INTO narrator_message_refs(id, narrator_id, message_id, seq) VALUES ('own', 'owner', 'message', 0), ('held', 'holder', 'message', 0);
		INSERT INTO narrator_tool_calls(id, message_id, narrator_id, tool_use_id, status) VALUES ('tool', 'message', 'owner', 'use', 'success');`);
	return db;
}
const triggerCatalog = (db: Database) =>
	db
		.query("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
		.all();
const historyRows = (db: Database) => ({
	narrators: db
		.query(
			`SELECT id, title, ${modelHistoryRevisionSql("n")} AS model_history_revision FROM narrators n ORDER BY id`,
		)
		.all(),
	messages: db.query("SELECT id, narrator_id, body_revision FROM narrator_messages").all(),
	refs: db.query("SELECT id, narrator_id, message_id FROM narrator_message_refs ORDER BY id").all(),
	tools: db.query("SELECT id, model_revision FROM narrator_tool_calls").all(),
});

test("a rebuild of a current-contract trigger table is a canonical versioned reinstall", () => {
	const { before, after, raw } = narratorRebuildFixture();
	const reinstall = modelHistoryReinstall(before, after, "sqlite");
	if (!reinstall) throw new Error("current fixture must offer a reinstall");
	expect(() => finalizeResourceMigration(raw, before, after)).toThrow("versioned reinstall");
	const wrapped = appendModelHistoryReinstall(raw, before, after);
	expect(wrapped.startsWith(reinstall.prefix)).toBe(true);
	expect(wrapped.endsWith(reinstall.suffix)).toBe(true);
	const finalized = finalizeResourceMigration(wrapped, before, after);
	expect(finalized.startsWith(`${reinstall.prefix}PRAGMA foreign_keys=OFF;`)).toBe(true);
	expect(finalized.endsWith(`PRAGMA foreign_keys=ON;${reinstall.suffix}`)).toBe(true);
	expect(finalizeResourceMigration(finalized, before, after)).toBe(finalized);
	expect(appendModelHistoryReinstall(finalized, before, after)).toBe(finalized);
	expect(() => assertResourceMigrationValidated(finalized, before, after)).not.toThrow();
	// Every current-contract trigger is dropped ahead of the rebuild and recreated after it.
	for (const name of MODEL_HISTORY_SQLITE_TRIGGERS) {
		expect(reinstall.prefix).toContain(`DROP TRIGGER IF EXISTS ${name};`);
		expect(reinstall.suffix).toContain(`DROP TRIGGER IF EXISTS ${name};`);
	}
	expect(reinstall.suffix.endsWith(`${renderModelHistoryRevisionSql("sqlite").trimEnd()}\n`)).toBe(
		true,
	);

	const db = installedContractDatabase(before);
	const clean = new Database(":memory:");
	try {
		db.run("PRAGMA foreign_keys=ON");
		const rows = historyRows(db);
		db.exec(finalized);
		// No FK action or revision bump touched the copied rows.
		expect(historyRows(db)).toEqual(rows);
		expect(db.query("PRAGMA table_info(narrators)").all()).not.toContainEqual(
			expect.objectContaining({ name: "chapter_id" }),
		);
		expect(db.query("SELECT name FROM sqlite_master WHERE name = 'chapters'").get()).toBeNull();
		clean.exec(fixtureDDL(after));
		clean.exec(renderModelHistoryRevisionSql("sqlite"));
		expect(triggerCatalog(db)).toEqual(triggerCatalog(clean));
		expect(readSqliteModelHistorySignature(db, "owner").trusted).toBe(true);
		expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
		// The reinstalled contract is live: an edited message bumps its owner and every holder.
		const revisions = () =>
			db
				.query<{ id: string; model_history_revision: number }, []>(
					`SELECT id, ${modelHistoryRevisionSql("n")} AS model_history_revision FROM narrators n ORDER BY id`,
				)
				.all()
				.map((row) => row.model_history_revision);
		const [holder, owner] = revisions();
		db.run("UPDATE narrator_messages SET content_json = '[1]' WHERE id = 'message'");
		const [holderAfter, ownerAfter] = revisions();
		expect(holderAfter).toBeGreaterThan(holder);
		expect(ownerAfter).toBeGreaterThan(owner);
	} finally {
		clean.close();
		db.close();
	}
});

test("a reinstall suffix alone cannot rebuild: SQLite refuses the RENAME while triggers name the table", () => {
	const { before, after, raw } = narratorRebuildFixture();
	const reinstall = modelHistoryReinstall(before, after, "sqlite");
	if (!reinstall) throw new Error("current fixture must offer a reinstall");
	const finalized = finalizeResourceMigration(
		appendModelHistoryReinstall(raw, before, after),
		before,
		after,
	);
	const suffixOnly = finalized.slice(reinstall.prefix.length);
	const db = installedContractDatabase(before);
	try {
		expect(() => db.exec(suffixOnly)).toThrow("no such table: main.narrators");
	} finally {
		db.close();
	}
	expect(() => finalizeResourceMigration(suffixOnly, before, after)).toThrow();
});

test("model-history reinstall wrappers fail closed unless byte-exact and needed", () => {
	const { before, after, raw } = narratorRebuildFixture();
	const reinstall = modelHistoryReinstall(before, after, "sqlite");
	if (!reinstall) throw new Error("current fixture must offer a reinstall");
	const finalized = finalizeResourceMigration(
		appendModelHistoryReinstall(raw, before, after),
		before,
		after,
	);
	const firstDrop = `DROP TRIGGER IF EXISTS ${MODEL_HISTORY_SQLITE_TRIGGERS[0]};\n--> statement-breakpoint\n`;
	for (const damaged of [
		finalized.replace(firstDrop, ""),
		finalized.slice(0, -reinstall.suffix.length),
		`${finalized.trimEnd()}\n--> statement-breakpoint\nDELETE FROM narrators;\n`,
		finalized.replace("model_history_revision + 1", "model_history_revision + 2"),
		finalized.replace(
			"PRAGMA foreign_keys=OFF;",
			"PRAGMA foreign_keys=OFF;\n--> statement-breakpoint\nCREATE TRIGGER untrusted AFTER UPDATE ON users BEGIN DELETE FROM narrators; END;",
		),
	]) {
		expect(() => finalizeResourceMigration(damaged, before, after)).toThrow();
		expect(() => assertResourceMigrationValidated(damaged, before, after)).toThrow();
	}
	// A wrapper without a trigger-table rebuild is not a canonical migration.
	const noRebuild = `${reinstall.prefix}DROP TABLE \`chapters\`;${reinstall.suffix}`;
	const plainBefore = structuredClone(before);
	plainBefore.tables.narrators = after.tables.narrators;
	expect(appendModelHistoryReinstall("DROP TABLE `chapters`;", plainBefore, after)).toBe(
		"DROP TABLE `chapters`;",
	);
	expect(() => finalizeResourceMigration(noRebuild, plainBefore, after)).toThrow(
		"without a trigger table rebuild",
	);
	// The block sync queue is named by the block contracts' trigger bodies, so its rebuild is
	// guarded too.
	expect(() =>
		finalizeResourceMigration(
			'CREATE TABLE `__new_narrator_block_sync_queue` (`message_id` text PRIMARY KEY); INSERT INTO `__new_narrator_block_sync_queue`("message_id") SELECT "message_id" FROM `narrator_block_sync_queue`; DROP TABLE `narrator_block_sync_queue`; ALTER TABLE `__new_narrator_block_sync_queue` RENAME TO `narrator_block_sync_queue`;',
			after,
			after,
		),
	).toThrow("versioned reinstall");
	// Only the current (v11) contract, and v8, v7, v6, v5, v4 and v3 until a database moves on, is
	// reinstalled:
	// v1 and v2 databases keep refusing rebuilds.
	const { after: v1 } = modelHistorySnapshots();
	const v2 = modelHistoryBlockSnapshot();
	const v3 = modelHistoryStateSnapshot();
	const v4 = modelHistoryTombstoneSnapshot();
	const v5 = modelHistorySummarySnapshot();
	const v6 = modelHistoryRuntimeSnapshot();
	const v7 = modelHistoryRuntimeOnlySnapshot();
	const v8 = modelHistoryToolOutputSnapshot();
	expect(modelHistoryReinstall(v3, v3, "sqlite")?.contract).toBe("model-history-v3");
	expect(modelHistoryReinstall(v4, v4, "sqlite")?.contract).toBe("model-history-v4");
	expect(modelHistoryReinstall(v5, v5, "sqlite")?.contract).toBe("model-history-v5");
	expect(modelHistoryReinstall(v6, v6, "sqlite")?.contract).toBe("model-history-v6");
	expect(modelHistoryReinstall(v7, v7, "sqlite")?.contract).toBe("model-history-v7");
	expect(modelHistoryReinstall(v8, v8, "sqlite")?.contract).toBe("model-history-v8");
	expect(reinstall.contract).toBe("model-history-v11");
	expect(modelHistoryReinstall(after, after, "postgres")).toBeUndefined();
	for (const older of [v1, v2]) {
		expect(modelHistoryReinstall(older, older, "sqlite")).toBeUndefined();
		expect(appendModelHistoryReinstall("DROP TABLE narrators;", older, older)).toBe(
			"DROP TABLE narrators;",
		);
		expect(() => finalizeResourceMigration("DROP TABLE narrators;", older, older)).toThrow(
			"versioned reinstall",
		);
	}
	// The migration introducing a contract carries its install suffix, never a reinstall wrapper.
	expect(modelHistoryReinstall(v2, v3, "sqlite")).toBeUndefined();
	expect(modelHistoryReinstall(v3, after, "sqlite")).toBeUndefined();
	expect(modelHistoryReinstall(v4, after, "sqlite")).toBeUndefined();
	expect(modelHistoryReinstall(v5, after, "sqlite")).toBeUndefined();
	expect(modelHistoryReinstall(v6, after, "sqlite")).toBeUndefined();
	// Nor the migration that adds the v8 side table: v8 comes in a trigger-only migration.
	expect(modelHistoryReinstall(v7, after, "sqlite")).toBeUndefined();
});

const before: ResourceMigrationSnapshot = {
	tables: {
		users: { columns: { id: { name: "id", type: "text", primaryKey: true } }, foreignKeys: {} },
		resources: {
			columns: {
				id: { name: "id", type: "text", primaryKey: true },
				owner: { name: "owner", type: "text" },
			},
			foreignKeys: {},
		},
	},
};
const after: ResourceMigrationSnapshot = {
	tables: {
		...before.tables,
		resources: {
			columns: {
				...before.tables.resources.columns,
				scope_kind: { name: "scope_kind", type: "text", notNull: true, default: "'unknown'" },
				new_owner: { name: "new_owner", type: "text" },
			},
			foreignKeys: {
				new_owner: {
					columnsFrom: ["new_owner"],
					tableTo: "users",
					columnsTo: ["id"],
					onDelete: "restrict",
					onUpdate: "no action",
				},
			},
		},
	},
};
const create = `CREATE TABLE \`__new_resources\` (id text primary key, owner text, scope_kind text not null default 'unknown', new_owner text, FOREIGN KEY (new_owner) REFERENCES users(id) ON UPDATE no action ON DELETE restrict);`;
const copy =
	'INSERT INTO `__new_resources`("id", "owner", "scope_kind", "new_owner") SELECT "id", "owner", "scope_kind", "new_owner" FROM `resources`;';
const sql = `${create}\n${copy}\nDROP TABLE resources; ALTER TABLE \`__new_resources\` RENAME TO resources;`;
test("pure additions keep data and use DDL defaults in real memory SQLite, without missing-column string literals", () => {
	const finalized = finalizeResourceMigration(sql, before, after);
	expect(finalized).toContain(
		'INSERT INTO `__new_resources`("id", "owner") SELECT "id", "owner" FROM `resources`;',
	);
	expect(finalizeResourceMigration(finalized, before, after)).toBe(finalized);
	expect(() => assertResourceMigrationValidated(sql, before, after)).toThrow("Unvalidated");
	expect(() => assertResourceMigrationValidated(finalized, before, after)).not.toThrow();
	const sqlite = new Database(":memory:");
	try {
		sqlite.exec(
			"CREATE TABLE users(id text primary key); CREATE TABLE resources(id text primary key, owner text); INSERT INTO resources VALUES ('fixture','真实owner');",
		);
		sqlite.exec(finalized);
		expect(sqlite.query("SELECT * FROM resources").get()).toEqual({
			id: "fixture",
			owner: "真实owner",
			scope_kind: "unknown",
			new_owner: null,
		});
		sqlite.exec("INSERT INTO users VALUES ('user'); UPDATE resources SET new_owner='user';");
		expect(sqlite.query("PRAGMA foreign_key_list(resources)").all()).toContainEqual(
			expect.objectContaining({
				table: "users",
				from: "new_owner",
				to: "id",
				on_update: "NO ACTION",
				on_delete: "RESTRICT",
			}),
		);
		expect(() => sqlite.exec("DELETE FROM users WHERE id='user'")).toThrow("FOREIGN KEY");
		expect(sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
	} finally {
		sqlite.close();
	}
});
const q = (name: string) => `"${name.replaceAll('"', '""')}"`;
function renameFixture(table: string, from: string, to: string) {
	const previous: ResourceMigrationSnapshot = {
		tables: {
			[table]: {
				columns: {
					id: { name: "id", type: "text", primaryKey: true },
					[from]: { name: from, type: "text" },
				},
				foreignKeys: {},
			},
		},
	};
	const next: ResourceMigrationSnapshot = {
		tables: {
			[table]: {
				columns: {
					id: { name: "id", type: "text", primaryKey: true },
					[to]: { name: to, type: "text" },
					added: { name: "added", type: "text", default: "'new-default'" },
				},
				foreignKeys: {},
			},
		},
	};
	const temp = `__new_${table}`;
	const source = `ALTER TABLE ${q(table)} RENAME COLUMN ${q(from)} TO ${q(to)};
		CREATE TABLE ${q(temp)} (id text primary key, ${q(to)} text, added text default 'new-default');
		INSERT INTO ${q(temp)}("id", ${q(to)}, "added") SELECT "id", ${q(to)}, "added" FROM ${q(table)};
		DROP TABLE ${q(table)}; ALTER TABLE ${q(temp)} RENAME TO ${q(table)};`;
	const finalized = finalizeResourceMigration(source, previous, next);
	const sqlite = new Database(":memory:");
	try {
		sqlite.exec(`CREATE TABLE ${q(table)}(id text primary key, ${q(from)} text);`);
		sqlite
			.prepare(`INSERT INTO ${q(table)} VALUES (?,?)`)
			.run("fixture", '{"原文":"保留", "raw":"a; b"}');
		sqlite.exec(finalized);
		expect(sqlite.query(`SELECT ${q(to)} as value, added FROM ${q(table)}`).get()).toEqual({
			value: '{"原文":"保留", "raw":"a; b"}',
			added: "new-default",
		});
		expect(finalizeResourceMigration(finalized, previous, next)).toBe(finalized);
		expect(sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
		// Reject an already-damaged artifact too: omitting a live renamed column is not a safe default.
		const damaged = source
			.replace(`"id", ${q(to)}, "added"`, '"id", "added"')
			.replace(`SELECT "id", ${q(to)}, "added"`, 'SELECT "id", "added"');
		expect(() => assertResourceMigrationValidated(damaged, previous, next)).toThrow(
			"Existing source column omitted",
		);
	} finally {
		sqlite.close();
	}
}
test("rename then rebuild preserves the renamed nullable value rather than silently writing NULL", () =>
	renameFixture("resources", "old", "renamed"));
test("escaped identifiers containing quotes, commas, semicolons and breakpoint text are lossless", () =>
	renameFixture(
		'资源; --> statement-breakpoint "`',
		'old,; "` 名',
		'renamed; --> statement-breakpoint "` 名',
	));
test("quoted punctuation in identifiers, defaults and CHECK literals is never treated as delimiters", () => {
	renameFixture("resource ( )", "old ( ; )", "renamed ) ( ,");
	const next = structuredClone(after);
	next.tables.resources.columns.scope_kind.default = "'a; (, )'";
	next.tables.resources.checkConstraints = { ck: { name: "ck", value: "scope_kind <> ')'" } };
	const source = sql
		.replace("scope_kind text", "scope_kind text check(scope_kind <> ')')")
		.replace("default 'unknown'", "default 'a; (, )'");
	const valid = finalizeResourceMigration(source, before, next);
	expect(() => assertResourceMigrationValidated(valid, before, next)).not.toThrow();
	const db = new Database(":memory:");
	try {
		db.exec(
			"CREATE TABLE users(id text primary key); CREATE TABLE resources(id text primary key, owner text); INSERT INTO resources VALUES('fixture','keep');",
		);
		db.exec(valid);
		expect(db.query("SELECT scope_kind FROM resources").get()).toEqual({ scope_kind: "a; (, )" });
	} finally {
		db.close();
	}
});
test("table rename and chained column rename are tracked in statement order", () => {
	const previous: ResourceMigrationSnapshot = {
		tables: {
			old_table: {
				columns: {
					id: { name: "id", type: "text", primaryKey: true },
					old: { name: "old", type: "text" },
				},
				foreignKeys: {},
			},
		},
	};
	const next: ResourceMigrationSnapshot = {
		tables: {
			resources: {
				columns: {
					id: { name: "id", type: "text", primaryKey: true },
					renamed: { name: "renamed", type: "text" },
					added: { name: "added", type: "text", default: "'default'" },
				},
				foreignKeys: {},
			},
		},
	};
	const source = `ALTER TABLE old_table RENAME TO resources; ALTER TABLE resources RENAME COLUMN old TO intermediate; ALTER TABLE resources RENAME COLUMN intermediate TO renamed;
	CREATE TABLE __new_resources(id text primary key, renamed text, added text default 'default');
	INSERT INTO __new_resources(id, renamed, added) SELECT id, renamed, added FROM resources; DROP TABLE resources; ALTER TABLE __new_resources RENAME TO resources;`;
	const finalized = finalizeResourceMigration(source, previous, next);
	const sqlite = new Database(":memory:");
	try {
		sqlite.exec(
			"CREATE TABLE old_table(id text primary key, old text); INSERT INTO old_table VALUES ('fixture','data');",
		);
		sqlite.exec(finalized);
		expect(sqlite.query("SELECT * FROM resources").get()).toEqual({
			id: "fixture",
			renamed: "data",
			added: "default",
		});
	} finally {
		sqlite.close();
	}
});
test("ADD before rebuild makes its real default column available to copy", () => {
	const source = `ALTER TABLE resources ADD scope_kind text not null default 'unknown'; ${sql}`;
	const finalized = finalizeResourceMigration(source, before, after);
	expect(finalized).toContain('SELECT "id", "owner", "scope_kind" FROM `resources`');
});
test("added escaped FK derives snapshot actions and actual SQLite deletion is restricted", () => {
	const table = 'resource " name';
	const column = 'owner, " key';
	const target = 'user; " name';
	const previous: ResourceMigrationSnapshot = {
		tables: {
			[table]: { columns: { id: { name: "id", type: "text", primaryKey: true } }, foreignKeys: {} },
		},
	};
	const next: ResourceMigrationSnapshot = {
		tables: {
			[table]: {
				columns: {
					id: { name: "id", type: "text", primaryKey: true },
					[column]: { name: column, type: "text" },
				},
				foreignKeys: {
					fk: {
						columnsFrom: [column],
						tableTo: target,
						columnsTo: ["id"],
						onDelete: "restrict",
						onUpdate: "no action",
					},
				},
			},
		},
	};
	const finalized = finalizeResourceMigration(
		`ALTER TABLE ${q(table)} ADD ${q(column)} text REFERENCES ${q(target)}(id);`,
		previous,
		next,
	);
	expect(finalized).toContain("ON UPDATE no action ON DELETE restrict;");
	expect(finalizeResourceMigration(finalized, previous, next)).toBe(finalized);
	const sqlite = new Database(":memory:");
	try {
		sqlite.exec(
			`PRAGMA foreign_keys=ON; CREATE TABLE ${q(table)}(id text primary key); CREATE TABLE ${q(target)}(id text primary key); INSERT INTO ${q(target)} VALUES ('user');`,
		);
		sqlite.exec(finalized);
		sqlite.prepare(`INSERT INTO ${q(table)} VALUES (?,?)`).run("fixture", "user");
		expect(() => sqlite.exec(`DELETE FROM ${q(target)}`)).toThrow("FOREIGN KEY");
		expect(sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
	} finally {
		sqlite.close();
	}
});
test("unknown SQL, ambiguous renames, expression copies and FK suffixes fail closed", () => {
	for (const source of [
		"UPDATE resources SET owner = NULL;",
		"ALTER TABLE resources RENAME COLUMN owner TO renamed EXTRA;",
		"ALTER TABLE resources RENAME COLUMN missing TO renamed;",
		"ALTER TABLE resources RENAME COLUMN owner TO id;",
		`${create} INSERT INTO __new_resources(id,owner) SELECT id,coalesce(owner,'x') FROM resources;`,
		"ALTER TABLE resources ADD new_owner text REFERENCES users(id) DEFERRABLE;",
		"ALTER TABLE resources ADD new_owner text REFERENCES wrong(id);",
	])
		expect(() => finalizeResourceMigration(source, before, after)).toThrow();
	expect(() =>
		finalizeResourceMigration(
			`${create} INSERT INTO __new_resources(id,owner) SELECT id,owner FROM wrong;`,
			before,
			after,
		),
	).toThrow("source");
	const required = structuredClone(after);
	required.tables.resources.columns.scope_kind.default = undefined;
	expect(() =>
		finalizeResourceMigration(sql.replace(" default 'unknown'", ""), before, required),
	).toThrow("Unbackfilled");
});
test.each([
	[
		"missing FK",
		(source: string) =>
			source.replace(
				", FOREIGN KEY (new_owner) REFERENCES users(id) ON UPDATE no action ON DELETE restrict",
				"",
			),
	],
	[
		"wrong FK delete action",
		(source: string) => source.replace("ON DELETE restrict", "ON DELETE cascade"),
	],
	[
		"wrong FK update action",
		(source: string) => source.replace("ON UPDATE no action", "ON UPDATE cascade"),
	],
	[
		"wrong FK target table",
		(source: string) => source.replace("REFERENCES users(id)", "REFERENCES resources(id)"),
	],
	[
		"wrong FK target column",
		(source: string) => source.replace("REFERENCES users(id)", "REFERENCES users(wrong)"),
	],
	["wrong default", (source: string) => source.replace("default 'unknown'", "default 'wrong'")],
	["missing default", (source: string) => source.replace(" default 'unknown'", "")],
	["missing not-null", (source: string) => source.replace("not null ", "")],
	["extra not-null", (source: string) => source.replace("owner text,", "owner text not null,")],
	["wrong type", (source: string) => source.replace("scope_kind text", "scope_kind integer")],
	["missing primary key", (source: string) => source.replace(" primary key", "")],
	[
		"unexpected uniqueness",
		(source: string) => source.replace("owner text,", "owner text unique,"),
	],
	[
		"unexpected check",
		(source: string) =>
			source.replace("scope_kind text", "scope_kind text check (scope_kind is null)"),
	],
] as const)(
	"CREATE target semantics reject %s in generation and receipt-less validation",
	(_label, alter) => {
		const valid = finalizeResourceMigration(sql, before, after);
		const damaged = alter(valid);
		const db = new Database(":memory:");
		try {
			db.exec(
				"CREATE TABLE users(id text primary key); CREATE TABLE resources(id text primary key, owner text);",
			);
			// All negative artifacts are syntactically executable SQLite DDL, not text-only probes.
			db.exec(damaged);
			expect(db.query("PRAGMA table_xinfo(resources)").all().length).toBe(4);
			expect(() => finalizeResourceMigration(damaged, before, after)).toThrow("Target DDL differs");
			expect(() => assertResourceMigrationValidated(damaged, before, after)).toThrow(
				"Target DDL differs",
			);
		} finally {
			db.close();
		}
	},
);
test("snapshot PK, unique, CHECK and partial/composite indices are verified in real SQLite", () => {
	const next = structuredClone(after);
	next.tables.resources.uniqueConstraints = { unique: { columns: ["owner", "scope_kind"] } };
	next.tables.resources.checkConstraints = {
		ck: { name: "ck", value: "scope_kind in ('unknown', 'project')" },
	};
	next.tables.resources.indexes = {
		idx: {
			name: "idx",
			columns: ["owner", "new_owner"],
			isUnique: true,
			where: "new_owner is not null",
		},
	};
	const source = `${sql.replace(
		"new_owner text,",
		"new_owner text, CONSTRAINT uq UNIQUE(owner, scope_kind), CONSTRAINT ck CHECK(scope_kind in ('unknown', 'project')),",
	)} CREATE UNIQUE INDEX idx ON resources(owner, new_owner) WHERE new_owner is not null;`;
	const valid = finalizeResourceMigration(source, before, next);
	expect(() => assertResourceMigrationValidated(valid, before, next)).not.toThrow();
	for (const damaged of [
		valid.replace("CONSTRAINT uq UNIQUE(owner, scope_kind), ", ""),
		valid.replace("CONSTRAINT ck CHECK(scope_kind in ('unknown', 'project')), ", ""),
		valid.replace("'project'", "'wrong'"),
		valid.replace("CREATE UNIQUE INDEX", "CREATE INDEX"),
		valid.replace("(owner, new_owner) WHERE", "(new_owner, owner) WHERE"),
		valid.replace("new_owner is not null;", "new_owner is null;"),
		valid.replace(
			"CREATE UNIQUE INDEX idx ON resources(owner, new_owner) WHERE new_owner is not null;",
			"",
		),
	]) {
		const db = new Database(":memory:");
		try {
			db.exec(
				"CREATE TABLE users(id text primary key); CREATE TABLE resources(id text primary key, owner text);",
			);
			db.exec(damaged);
			expect(() => finalizeResourceMigration(damaged, before, next)).toThrow("Target DDL differs");
		} finally {
			db.close();
		}
	}
});
test("rebuild repairs a quoted constant term only with exact snapshot expression provenance", () => {
	const previous = structuredClone(before);
	const next = structuredClone(after);
	for (const snapshot of [previous, next]) {
		snapshot.tables.resources.indexes = {
			singleton: {
				name: "singleton",
				columns: ["(1)"],
				isUnique: true,
				where: "owner is not null",
			},
		};
		snapshot.internal = { indexes: { singleton: { columns: { "(1)": { isExpression: true } } } } };
	}
	const source = `${sql} CREATE UNIQUE INDEX singleton ON resources(\`(1)\`) WHERE owner is not null;`;
	const valid = finalizeResourceMigration(source, previous, next);
	expect(valid).toContain("CREATE UNIQUE INDEX singleton ON resources(1) WHERE owner is not null;");
	expect(finalizeResourceMigration(valid, previous, next)).toBe(valid);
	expect(() => assertResourceMigrationValidated(source, previous, next)).toThrow("Unvalidated");
	expect(() => assertResourceMigrationValidated(valid, previous, next)).not.toThrow();
	const db = new Database(":memory:");
	try {
		db.exec(
			"CREATE TABLE users(id text primary key); CREATE TABLE resources(id text primary key, owner text); CREATE UNIQUE INDEX singleton ON resources((1)) WHERE owner is not null; INSERT INTO resources VALUES('a', 'owner');",
		);
		db.exec(valid);
		expect(db.query("SELECT id, owner FROM resources").get()).toEqual({ id: "a", owner: "owner" });
		expect(() => db.exec("INSERT INTO resources(id, owner) VALUES('b', 'other');")).toThrow(
			"UNIQUE",
		);
	} finally {
		db.close();
	}
	for (const marked of [undefined, false]) {
		const untrusted = structuredClone(next);
		untrusted.internal =
			marked === undefined
				? undefined
				: { indexes: { singleton: { columns: { "(1)": { isExpression: marked } } } } };
		expect(() => finalizeResourceMigration(source, previous, untrusted)).toThrow();
	}
	for (const damaged of [
		source.replace("`(1)`", "`1`"),
		source.replace("`(1)`", "`(2)`"),
		source.replace("CREATE UNIQUE INDEX", "CREATE INDEX"),
		source.replace("WHERE owner is not null", "WHERE owner is null"),
	])
		expect(() => finalizeResourceMigration(damaged, previous, next)).toThrow();
	const unknown = structuredClone(next);
	unknown.tables.resources.indexes = {
		singleton: {
			name: "singleton",
			columns: ["abs(1)"],
			isUnique: true,
			where: "owner is not null",
		},
	};
	unknown.internal = { indexes: { singleton: { columns: { "abs(1)": { isExpression: true } } } } };
	expect(() =>
		finalizeResourceMigration(source.replace("`(1)`", "`abs(1)`"), previous, unknown),
	).toThrow();
});

test.each(["1", "(1)", "(( 1 ))"])(
	"single constant index %s validates exactly and enforces partial uniqueness",
	(term) => {
		const next = structuredClone(before);
		next.tables.resources.indexes = {
			singleton: { name: "singleton", columns: [term], isUnique: true, where: "owner is not null" },
		};
		const source = `CREATE UNIQUE INDEX singleton ON resources ((${term})) WHERE owner is not null;`;
		const valid = finalizeResourceMigration(source, before, next);
		expect(() => assertResourceMigrationValidated(valid, before, next)).not.toThrow();
		expect(finalizeResourceMigration(valid, before, next)).toBe(valid);
		// Existing expression indexes must also survive unrelated subsequent migrations.
		expect(() => finalizeResourceMigration("", next, next)).not.toThrow();
		const db = new Database(":memory:");
		try {
			db.exec("CREATE TABLE resources(id text primary key, owner text);");
			db.exec(valid);
			db.exec("INSERT INTO resources VALUES('a', NULL), ('b', NULL), ('c', 'owner');");
			expect(() => db.exec("INSERT INTO resources VALUES('d', 'another');")).toThrow("UNIQUE");
		} finally {
			db.close();
		}
		for (const damaged of [
			source.replace(`((${term}))`, "(owner)"),
			source.replace("CREATE UNIQUE INDEX", "CREATE INDEX"),
			source.replace("owner is not null", "owner is null"),
			"",
		])
			expect(() => finalizeResourceMigration(damaged, before, next)).toThrow("Target DDL differs");
		for (const expression of [
			"2",
			"1 + 0",
			"true",
			"'1'",
			'"1"',
			"abs(1)",
			"lower(owner)",
			"1, owner",
			"1 DESC",
		]) {
			const damaged = source.replace(`((${term}))`, `(${expression})`);
			expect(() => finalizeResourceMigration(damaged, before, next)).toThrow();
			expect(() => assertResourceMigrationValidated(damaged, before, next)).toThrow();
		}
	},
);

test("unknown snapshot index expressions and multi-term constant indexes fail closed", () => {
	for (const columns of [["2"], ["1 + 0"], ["true"], ["lower(owner)"], ["1", "owner"]]) {
		const next = structuredClone(before);
		next.tables.resources.indexes = { idx: { name: "idx", columns, isUnique: true } };
		expect(() =>
			finalizeResourceMigration("CREATE UNIQUE INDEX idx ON resources(1);", before, next),
		).toThrow();
	}
});

test("a real column named 1 never compares equal to the constant expression 1", () => {
	const previous = structuredClone(before);
	previous.tables.resources.columns["1"] = { name: "1", type: "integer" };
	const next = structuredClone(previous);
	next.tables.resources.indexes = { idx: { name: "idx", columns: ["1"], isUnique: true } };
	const valid = 'CREATE UNIQUE INDEX idx ON resources("1");';
	expect(() => finalizeResourceMigration(valid, previous, next)).not.toThrow();
	expect(() => finalizeResourceMigration(valid.replace('("1")', "(1)"), previous, next)).toThrow(
		"Target DDL differs",
	);
});

test("composite primary key order is semantic; unsupported expressions/constraints fail closed", () => {
	const next = structuredClone(before);
	next.tables.resources.columns.id.primaryKey = false;
	next.tables.resources.compositePrimaryKeys = { pk: { columns: ["id", "owner"] } };
	const source =
		"CREATE TABLE __new_resources(id text, owner text, PRIMARY KEY(id,owner)); INSERT INTO __new_resources(id,owner) SELECT id,owner FROM resources; DROP TABLE resources; ALTER TABLE __new_resources RENAME TO resources;";
	const valid = finalizeResourceMigration(source, before, next);
	expect(() => assertResourceMigrationValidated(valid, before, next)).not.toThrow();
	expect(() =>
		finalizeResourceMigration(
			valid.replace("PRIMARY KEY(id,owner)", "PRIMARY KEY(owner,id)"),
			before,
			next,
		),
	).toThrow("Target DDL differs");
	const unknown = structuredClone(after);
	unknown.tables.resources.columns.scope_kind.default = "(random())";
	expect(() => finalizeResourceMigration(sql, before, unknown)).toThrow(
		"Unsupported schema expression",
	);
	expect(() =>
		finalizeResourceMigration(
			sql.replace("ON DELETE restrict", "ON DELETE restrict DEFERRABLE INITIALLY DEFERRED"),
			before,
			after,
		),
	).toThrow("Unsupported schema DDL");
});
test.each(["virtual", "stored"] as const)(
	"generated %s columns verify expression/mode and recompute in real SQLite",
	(mode) => {
		const next = structuredClone(after);
		next.tables.resources.columns.new_owner.generated = { as: "lower(owner)", type: mode };
		const generated = `GENERATED ALWAYS AS (lower(owner)) ${mode}`;
		const source = sql.replace("new_owner text,", `new_owner text ${generated},`);
		const valid = finalizeResourceMigration(source, before, next);
		expect(() => assertResourceMigrationValidated(valid, before, next)).not.toThrow();
		// SQLite permits the AS shorthand too: table_xinfo, not a GENERATED keyword,
		// determines whether a column is derived.
		expect(() =>
			assertResourceMigrationValidated(valid.replace("GENERATED ALWAYS AS", "AS"), before, next),
		).not.toThrow();
		const sqlite = new Database(":memory:");
		try {
			sqlite.exec(
				"CREATE TABLE users(id text primary key); INSERT INTO users VALUES ('mixed'),('changed'); CREATE TABLE resources(id text primary key, owner text); INSERT INTO resources VALUES ('fixture','Mixed');",
			);
			sqlite.exec(valid);
			expect(sqlite.query("PRAGMA table_xinfo(resources)").all()).toContainEqual(
				expect.objectContaining({ name: "new_owner", hidden: mode === "virtual" ? 2 : 3 }),
			);
			expect(sqlite.query("SELECT new_owner FROM resources").get()).toEqual({ new_owner: "mixed" });
			sqlite.exec("UPDATE resources SET owner='Changed';");
			expect(sqlite.prepare("SELECT new_owner FROM resources").get()).toEqual({
				new_owner: "changed",
			});
		} finally {
			sqlite.close();
		}
		for (const damaged of [
			valid.replace(` ${generated}`, ""),
			valid.replace("lower(owner)", "upper(owner)"),
			valid.replace(` ${mode},`, ` ${mode === "virtual" ? "stored" : "virtual"},`),
		]) {
			const sqlite = new Database(":memory:");
			try {
				sqlite.exec(
					"CREATE TABLE users(id text primary key); CREATE TABLE resources(id text primary key, owner text);",
				);
				sqlite.exec(damaged);
				expect(() => finalizeResourceMigration(damaged, before, next)).toThrow(
					"Target DDL differs",
				);
				expect(() => assertResourceMigrationValidated(damaged, before, next)).toThrow(
					"Target DDL differs",
				);
			} finally {
				sqlite.close();
			}
		}
	},
);
test("rebuild never inserts an existing generated source column into a generated target", () => {
	const previous = structuredClone(before),
		next = structuredClone(after);
	const generated = { as: "lower(owner)", type: "virtual" as const };
	previous.tables.resources.columns.new_owner = { name: "new_owner", type: "text", generated };
	next.tables.resources.columns.new_owner.generated = generated;
	const source = sql.replace("new_owner text,", "new_owner text AS(lower(owner)) VIRTUAL,");
	const valid = finalizeResourceMigration(source, previous, next);
	expect(valid).toContain(
		'INSERT INTO `__new_resources`("id", "owner") SELECT "id", "owner" FROM `resources`;',
	);
	expect(() => assertResourceMigrationValidated(valid, previous, next)).not.toThrow();
	const sqlite = new Database(":memory:");
	try {
		sqlite.exec(
			"CREATE TABLE users(id text primary key); INSERT INTO users VALUES ('mixed'); CREATE TABLE resources(id text primary key, owner text, new_owner text AS(lower(owner)) VIRTUAL); INSERT INTO resources(id,owner) VALUES('fixture','Mixed');",
		);
		sqlite.exec(valid);
		expect(sqlite.query("SELECT new_owner FROM resources").get()).toEqual({ new_owner: "mixed" });
	} finally {
		sqlite.close();
	}
});
test("real ownership migration remains valid with both pre-existing generated expressions preserved", () => {
	const read = (path: string) => readFileSync(resolve(import.meta.dir, "../../..", path), "utf8");
	const journal = JSON.parse(read("drizzle/meta/_journal.json")) as {
		entries: { idx: number; tag: string }[];
	};
	const target = journal.entries.find((entry) => entry.tag === "0191_worktree_resource_ownership");
	if (!target) throw new Error("Missing generated ownership migration");
	const snapshot = (idx: number) =>
		JSON.parse(
			read(`drizzle/meta/${String(idx).padStart(4, "0")}_snapshot.json`),
		) as ResourceMigrationSnapshot;
	const previous = snapshot(target.idx - 1);
	const next = snapshot(target.idx);
	expect(next.tables.narrator_messages.columns.compact_pending.generated?.type).toBe("virtual");
	expect(next.tables.narrator_tool_calls.columns.started_at.generated?.type).toBe("virtual");
	expect(() =>
		assertResourceMigrationValidated(read(`drizzle/${target.tag}.sql`), previous, next),
	).not.toThrow();
});
test("every real reinstall migration is the canonical wrapper around a trigger-table rebuild", () => {
	const read = (path: string) => readFileSync(resolve(import.meta.dir, "../../..", path), "utf8");
	const journal = JSON.parse(read("drizzle/meta/_journal.json")) as {
		entries: { idx: number; tag: string }[];
	};
	const snapshot = (idx: number) =>
		JSON.parse(
			read(`drizzle/meta/${String(idx).padStart(4, "0")}_snapshot.json`),
		) as ResourceMigrationSnapshot;
	// A reinstall opens by dropping the triggers of the contract it reinstalls, whichever
	// version that was (0218 reinstalls v3; the current contract may be newer).
	const marker = /^DROP TRIGGER IF EXISTS model_history_v\d+_/;
	// A trigger-only install opens the same way; it rebuilds nothing and has its own test.
	// So does a column retirement that drops the triggers naming the column; it has its own test.
	const reinstalls = journal.entries.filter((entry) => {
		const sql = read(`drizzle/${entry.tag}.sql`);
		if (!marker.test(sql)) return false;
		const retirement = migrationBackfillPrefix(
			snapshot(entry.idx - 1),
			snapshot(entry.idx),
			"sqlite",
		);
		if (retirement && sql.startsWith(retirement)) return false;
		const only = modelHistoryContractOnlyContract(
			snapshot(entry.idx - 1),
			snapshot(entry.idx),
			"sqlite",
		);
		// v10 (0292) and the current contract install over the same schema.
		return !(
			only &&
			[only, "model-history-v10"].some(
				(contract) => sql === modelHistoryContractOnlySql("sqlite", contract),
			)
		);
	});
	// Retiring the narrative line rebuilt `narrators` (its chapter FK column went away).
	expect(reinstalls.map((entry) => entry.tag)).toContain("0218_retire_narrative_line");
	for (const entry of reinstalls) {
		const before = snapshot(entry.idx - 1);
		const after = snapshot(entry.idx);
		const sql = read(`drizzle/${entry.tag}.sql`);
		const wrapper = modelHistoryReinstall(before, after, "sqlite");
		expect(wrapper && sql.startsWith(wrapper.prefix) && sql.endsWith(wrapper.suffix)).toBe(true);
		expect(() => assertResourceMigrationValidated(sql, before, after)).not.toThrow();
		expect(finalizeResourceMigration(sql, before, after)).toBe(sql);
	}
});
test("PG maps exact UTC text defaults and byte rather than character budgets", () => {
	const source = `import { sql } from "drizzle-orm"; import { check, sqliteTable, text } from "drizzle-orm/sqlite-core";
	export const resources = sqliteTable("resources", { config: text("config", {mode:"json"}), createdAt: text("created_at").notNull().default(sql\`(datetime('now'))\`) }, (table) => [ check("config_bytes", sql\`\${table.config} is null or length(cast(\${table.config} as blob)) <= 16384\`) ]);`;
	const generated = generatePostgresSchema(source);
	expect(generated.coverage.tables[0]?.columns[1]?.defaultExpression).toBe(
		'sql.raw("CURRENT_TIMESTAMP::text")',
	);
	expect(generated.coverage.tables[0]?.checkDefinitions[0]?.expression).toBe(
		'"config" is null or octet_length("config") <= 16384',
	);
});

test("both owner FK migrations clear orphaned IDs before enforcing the constraint", () => {
	const read = (path: string) => readFileSync(resolve(import.meta.dir, "../../..", path), "utf8");
	const before = JSON.parse(read("drizzle/meta/0289_snapshot.json"));
	const after = JSON.parse(read("drizzle/meta/0290_snapshot.json"));
	const sql = read("drizzle/0290_artifact_owner_kit.sql");
	const prefix = migrationBackfillPrefix(before, after, "sqlite");
	expect(prefix).toContain("UPDATE artifacts SET owner_user_id = NULL");
	expect(sql.startsWith(prefix)).toBe(true);
	expect(read("drizzle-postgres/0107_artifact_owner_kit.sql").startsWith(prefix)).toBe(true);
	expect(migrationBackfillPrefix(after, after, "sqlite")).toBe("");
	expect(finalizeResourceMigration(sql, before, after)).toBe(sql);
	expect(() => finalizeResourceMigration(sql.slice(prefix.length), before, after)).toThrow(
		"orphaned owners",
	);
});

test("dropping the narrators counters needs the exact narrator_runtime backfill in front", () => {
	const read = (path: string) => readFileSync(resolve(import.meta.dir, "../../..", path), "utf8");
	const journal = JSON.parse(read("drizzle/meta/_journal.json")) as {
		entries: { idx: number; tag: string }[];
	};
	const snapshot = (idx: number) =>
		JSON.parse(
			read(`drizzle/meta/${String(idx).padStart(4, "0")}_snapshot.json`),
		) as ResourceMigrationSnapshot;
	const target = journal.entries.find((entry) =>
		/ALTER TABLE `narrators` DROP COLUMN `next_seq`/.test(read(`drizzle/${entry.tag}.sql`)),
	);
	if (!target) throw new Error("No counter retirement migration in the journal");
	const before = snapshot(target.idx - 1);
	const after = snapshot(target.idx);
	const sql = read(`drizzle/${target.tag}.sql`);
	const prefix = migrationBackfillPrefix(before, after, "sqlite");
	expect(prefix).not.toBe("");
	expect(sql.startsWith(prefix)).toBe(true);
	expect(() => assertResourceMigrationValidated(sql, before, after)).not.toThrow();
	expect(finalizeResourceMigration(sql, before, after)).toBe(sql);
	expect(prependMigrationBackfills(sql, before, after, "sqlite")).toBe(sql);

	// Drizzle's bare DROP would lose every legacy counter: refused, then repaired by the generator.
	const bare = sql.slice(prefix.length);
	expect(() => finalizeResourceMigration(bare, before, after)).toThrow(
		"requires the narrator_runtime backfill first",
	);
	expect(prependMigrationBackfills(bare, before, after, "sqlite")).toBe(sql);
	// A reworded backfill is not the canonical one.
	const reworded = sql.replace("COALESCE(`message_count`, 0)", "`message_count`");
	expect(() => finalizeResourceMigration(reworded, before, after)).toThrow();

	// Unrelated transitions need nothing; a partial retirement is refused outright.
	expect(narratorCounterRetirementSql(before, before, "sqlite")).toBeUndefined();
	const partial = structuredClone(before);
	const narrators = (partial.tables as Record<string, { columns: Record<string, unknown> }>)
		.narrators;
	delete narrators.columns.next_seq;
	expect(() => narratorCounterRetirementSql(before, partial, "sqlite")).toThrow("dropped together");
});

test("the PostgreSQL counter retirement opens with the backfill", () => {
	const read = (path: string) => readFileSync(resolve(import.meta.dir, "../../..", path), "utf8");
	const journal = JSON.parse(read("drizzle-postgres/meta/_journal.json")) as {
		entries: { tag: string }[];
	};
	const target = journal.entries.find((entry) =>
		/ALTER TABLE "narrators" DROP COLUMN "next_seq"/.test(
			read(`drizzle-postgres/${entry.tag}.sql`),
		),
	);
	if (!target) throw new Error("No PostgreSQL counter retirement migration in the journal");
	const sql = read(`drizzle-postgres/${target.tag}.sql`);
	const columns = { next_seq: {}, message_version: {}, message_count: {} };
	const before = {
		tables: {
			"public.narrators": { columns: { ...columns, model_history_revision: {} } },
			"public.narrator_runtime": { columns },
		},
	};
	const after = {
		tables: {
			"public.narrators": { columns: { model_history_revision: {} } },
			"public.narrator_runtime": { columns },
		},
	};
	expect(sql.startsWith(migrationBackfillPrefix(before, after, "postgres"))).toBe(true);
});

test("dropping narrators.model_history_revision needs the backfill and the v6 trigger drops in front", () => {
	const read = (path: string) => readFileSync(resolve(import.meta.dir, "../../..", path), "utf8");
	const journal = JSON.parse(read("drizzle/meta/_journal.json")) as {
		entries: { idx: number; tag: string }[];
	};
	const snapshot = (idx: number) =>
		JSON.parse(
			read(`drizzle/meta/${String(idx).padStart(4, "0")}_snapshot.json`),
		) as ResourceMigrationSnapshot;
	const target = journal.entries.find((entry) =>
		/ALTER TABLE `narrators` DROP COLUMN `model_history_revision`/.test(
			read(`drizzle/${entry.tag}.sql`),
		),
	);
	if (!target) throw new Error("No revision retirement migration in the journal");
	const before = snapshot(target.idx - 1);
	const after = snapshot(target.idx);
	const sql = read(`drizzle/${target.tag}.sql`);
	const prefix = migrationBackfillPrefix(before, after, "sqlite");
	expect(prefix.startsWith("INSERT INTO `narrator_runtime`")).toBe(true);
	expect(prefix).toContain("DROP TRIGGER IF EXISTS model_history_v6_narrator;");
	expect(sql.startsWith(prefix)).toBe(true);
	expect(() => assertResourceMigrationValidated(sql, before, after)).not.toThrow();
	expect(finalizeResourceMigration(sql, before, after)).toBe(sql);
	expect(prependMigrationBackfills(sql, before, after, "sqlite")).toBe(sql);

	// The bare drop is refused, then repaired by the generator.
	const bare = sql.slice(prefix.length);
	expect(() => finalizeResourceMigration(bare, before, after)).toThrow(
		"requires the narrator_runtime backfill first",
	);
	expect(prependMigrationBackfills(bare, before, after, "sqlite")).toBe(sql);
	// A backfill that would overwrite the current side row is not the canonical one.
	const overwrite = sql.replace(
		"ON CONFLICT (`narrator_id`) DO NOTHING;",
		"ON CONFLICT (`narrator_id`) DO UPDATE SET `model_history_revision` = excluded.`model_history_revision`;",
	);
	expect(() => finalizeResourceMigration(overwrite, before, after)).toThrow();

	// The revision moves only where narrator_runtime already carries it.
	const noRuntime = structuredClone(after);
	const runtime = (noRuntime.tables as Record<string, { columns: Record<string, unknown> }>)
		.narrator_runtime;
	delete runtime.columns.model_history_revision;
	expect(() => narratorRevisionRetirementStatements(before, noRuntime, "sqlite")).toThrow(
		"narrator_runtime carries it",
	);
	expect(narratorRevisionRetirementStatements(after, after, "sqlite")).toBeUndefined();

	// The counter backfill seeds new side rows from the legacy revision, so the revision goes
	// only after the counters.
	const withCounters = structuredClone(before);
	const narrators = (withCounters.tables as Record<string, { columns: Record<string, unknown> }>)
		.narrators;
	narrators.columns.next_seq = {};
	narrators.columns.message_version = {};
	narrators.columns.message_count = {};
	const withCountersAfter = structuredClone(withCounters);
	delete (withCountersAfter.tables as Record<string, { columns: Record<string, unknown> }>)
		.narrators.columns.model_history_revision;
	expect(() =>
		narratorRevisionRetirementStatements(withCounters, withCountersAfter, "sqlite"),
	).toThrow("only after the narrators counter columns");
});

test("the PostgreSQL revision retirement opens with the backfill alone", () => {
	const read = (path: string) => readFileSync(resolve(import.meta.dir, "../../..", path), "utf8");
	const journal = JSON.parse(read("drizzle-postgres/meta/_journal.json")) as {
		entries: { tag: string }[];
	};
	const target = journal.entries.find((entry) =>
		/ALTER TABLE "narrators" DROP COLUMN "model_history_revision"/.test(
			read(`drizzle-postgres/${entry.tag}.sql`),
		),
	);
	if (!target) throw new Error("No PostgreSQL revision retirement migration in the journal");
	const sql = read(`drizzle-postgres/${target.tag}.sql`);
	const runtime = { "public.narrator_runtime": { columns: { model_history_revision: {} } } };
	const before = {
		tables: { "public.narrators": { columns: { model_history_revision: {} } }, ...runtime },
	};
	const after = { tables: { "public.narrators": { columns: {} }, ...runtime } };
	const statements = narratorRetirementStatements(before, after, "postgres");
	expect(statements).toHaveLength(1);
	expect(statements[0]?.startsWith('INSERT INTO "narrator_runtime"')).toBe(true);
	expect(sql.startsWith(migrationBackfillPrefix(before, after, "postgres"))).toBe(true);
	// Retiring the counters and the revision in one migration is refused.
	const counters = { next_seq: {}, message_version: {}, message_count: {} };
	expect(() =>
		narratorRetirementStatements(
			{
				tables: {
					"public.narrators": { columns: { ...counters, model_history_revision: {} } },
					"public.narrator_runtime": { columns: { ...counters, model_history_revision: {} } },
				},
			},
			{
				tables: {
					"public.narrators": { columns: {} },
					"public.narrator_runtime": { columns: { ...counters, model_history_revision: {} } },
				},
			},
			"postgres",
		),
	).toThrow("separate migrations");
});

test("a trigger-only migration is the current contract's SQL alone, over unchanged tables", () => {
	const schema = modelHistoryToolOutputSnapshot();
	const contract = modelHistoryContractOnlyContract(schema, schema, "sqlite");
	expect(contract).toBe("model-history-v8");
	const only = modelHistoryContractOnlySql("sqlite", contract as string);
	expect(finalizeResourceMigration(only, schema, schema)).toBe(only);
	expect(() => assertResourceMigrationValidated(only, schema, schema)).not.toThrow();
	// The generator adds no reinstall wrapper around it.
	expect(appendModelHistoryReinstall(only, schema, schema)).toBe(only);
	for (const changed of [
		only.replace("model_revision + 1", "model_revision + 2"),
		`${only}--> statement-breakpoint\nDROP TABLE narrator_tool_outputs;\n`,
		`PRAGMA foreign_keys=OFF;\n--> statement-breakpoint\n${only}`,
	])
		expect(() => finalizeResourceMigration(changed, schema, schema)).toThrow();
	// Not before the side table exists, nor in the migration that adds it.
	const v7 = modelHistoryRuntimeOnlySnapshot();
	expect(modelHistoryContractOnlyContract(v7, v7, "sqlite")).toBeUndefined();
	expect(modelHistoryContractOnlyContract(v7, schema, "sqlite")).toBeUndefined();
	expect(() => finalizeResourceMigration(only, v7, v7)).toThrow();
	expect(() => finalizeResourceMigration(only, v7, schema)).toThrow();
});

test("over the v9 schema a trigger-only migration installs the current contract in v10's place", () => {
	const schema = modelHistoryToolOutputOnlySnapshot();
	const contract = modelHistoryContractOnlyContract(schema, schema, "sqlite");
	expect(contract).toBe("model-history-v11");
	const only = modelHistoryContractOnlySql("sqlite", contract as string);
	expect(finalizeResourceMigration(only, schema, schema)).toBe(only);
	expect(appendModelHistoryReinstall(only, schema, schema)).toBe(only);
	// Neither the v9 install nor the published v10 one is what the generator may write now.
	for (const older of ["model-history-v9", "model-history-v10"])
		expect(() =>
			finalizeResourceMigration(modelHistoryContractOnlySql("sqlite", older), schema, schema),
		).toThrow();
	const migrated = new Database(":memory:");
	const clean = new Database(":memory:");
	try {
		for (const db of [migrated, clean]) db.exec(fixtureDDL(schema));
		migrated.exec(renderModelHistoryRevisionSqlV10("sqlite"));
		migrated.exec(only);
		clean.exec(renderModelHistoryRevisionSql("sqlite"));
		expect(triggerCatalog(migrated)).toEqual(triggerCatalog(clean));
	} finally {
		migrated.close();
		clean.close();
	}
});

test("the real trigger-only migration replaces v7 with a clean v8 install", () => {
	const read = (path: string) => readFileSync(resolve(import.meta.dir, "../../..", path), "utf8");
	const journal = JSON.parse(read("drizzle/meta/_journal.json")) as {
		entries: { idx: number; tag: string }[];
	};
	const snapshot = (idx: number) =>
		JSON.parse(
			read(`drizzle/meta/${String(idx).padStart(4, "0")}_snapshot.json`),
		) as ResourceMigrationSnapshot;
	const entry = journal.entries.find((item) => item.tag === "0284_tool-outputs-v8");
	if (!entry) throw new Error("missing 0284_tool-outputs-v8");
	const before = snapshot(entry.idx - 1);
	const after = snapshot(entry.idx);
	const sql = read(`drizzle/${entry.tag}.sql`);
	expect(sql).toBe(modelHistoryContractOnlySql("sqlite", "model-history-v8"));
	expect(finalizeResourceMigration(sql, before, after)).toBe(sql);
	expect(() => assertResourceMigrationValidated(sql, before, after)).not.toThrow();
	const migrated = new Database(":memory:");
	const clean = new Database(":memory:");
	try {
		const fixture = modelHistoryToolOutputSnapshot();
		for (const db of [migrated, clean]) db.exec(fixtureDDL(fixture));
		migrated.exec(renderModelHistoryRevisionSqlV7("sqlite"));
		migrated.exec(sql);
		clean.exec(renderModelHistoryRevisionSqlV8("sqlite"));
		expect(triggerCatalog(migrated)).toEqual(triggerCatalog(clean));
		expect(
			migrated.query("SELECT installed_version FROM model_history_revision_contracts").get(),
		).toEqual({
			installed_version: "model-history-v8",
		});
	} finally {
		migrated.close();
		clean.close();
	}
});

test("dropping narrator_tool_calls.output_json needs the side copy and every superseded trigger drop in front", () => {
	const read = (path: string) => readFileSync(resolve(import.meta.dir, "../../..", path), "utf8");
	const journal = JSON.parse(read("drizzle/meta/_journal.json")) as {
		entries: { idx: number; tag: string }[];
	};
	const snapshot = (idx: number) =>
		JSON.parse(
			read(`drizzle/meta/${String(idx).padStart(4, "0")}_snapshot.json`),
		) as ResourceMigrationSnapshot;
	const target = journal.entries.find((entry) =>
		/ALTER TABLE `narrator_tool_calls` DROP COLUMN `output_json`/.test(
			read(`drizzle/${entry.tag}.sql`),
		),
	);
	if (!target) throw new Error("No legacy tool result retirement in the journal");
	const before = snapshot(target.idx - 1);
	const after = snapshot(target.idx);
	const sql = read(`drizzle/${target.tag}.sql`);
	const prefix = migrationBackfillPrefix(before, after, "sqlite");
	// Every superseded contract's triggers go first: a hash hole can replay v6 or v7 on a v8
	// database in the same batch, and their triggers name the column too.
	expect(prefix.startsWith("DROP TRIGGER IF EXISTS model_history_v1_")).toBe(true);
	const head = prefix.slice(0, prefix.indexOf("INSERT INTO `narrator_tool_outputs`"));
	for (const version of [6, 7, 8])
		expect(head).toContain(`DROP TRIGGER IF EXISTS model_history_v${version}_tool_update;`);
	expect(prefix).toContain("INSERT INTO `narrator_tool_outputs`");
	expect(prefix).toContain("ON CONFLICT (`tool_call_id`) DO NOTHING;");
	expect(prefix).toContain("SET output_cleared = TRUE");
	expect(sql.startsWith(prefix)).toBe(true);
	expect(sql.endsWith(generatedModelHistoryTriggerSuffix(before, after, "sqlite"))).toBe(true);
	expect(() => assertResourceMigrationValidated(sql, before, after)).not.toThrow();
	expect(finalizeResourceMigration(sql, before, after)).toBe(sql);
	expect(prependMigrationBackfills(sql, before, after, "sqlite")).toBe(sql);

	// The bare drop is refused, then repaired by the generator.
	const bare = sql.slice(prefix.length);
	expect(() => finalizeResourceMigration(bare, before, after)).toThrow(
		"requires the narrator_tool_outputs copy first",
	);
	expect(prependMigrationBackfills(bare, before, after, "sqlite")).toBe(sql);
	// A copy that would overwrite the side row (the current result) is not the canonical one.
	const overwrite = sql.replace(
		"ON CONFLICT (`tool_call_id`) DO NOTHING;",
		"ON CONFLICT (`tool_call_id`) DO UPDATE SET `output_json` = excluded.`output_json`;",
	);
	expect(() => finalizeResourceMigration(overwrite, before, after)).toThrow();

	// The drop runs on a v8 database: the v8 triggers go first, the copy lands, v9 replaces them.
	const fixtureBefore = modelHistoryToolOutputSnapshot();
	const fixtureAfter = modelHistoryToolOutputOnlySnapshot();
	const retirement = migrationBackfillPrefix(fixtureBefore, fixtureAfter, "sqlite");
	const migrated = new Database(":memory:");
	const clean = new Database(":memory:");
	try {
		migrated.exec(fixtureDDL(fixtureBefore));
		migrated.exec(renderModelHistoryRevisionSqlV8("sqlite"));
		migrated.exec(`INSERT INTO narrators(id, title) VALUES ('n', 'a');
			INSERT INTO narrator_messages(id, narrator_id, content_json, body_format) VALUES ('m', 'n', '[]', 1);
			INSERT INTO narrator_tool_calls(id, message_id, narrator_id, tool_use_id, status, output_json) VALUES ('legacy', 'm', 'n', 'u1', 'success', '"old"'), ('moved', 'm', 'n', 'u2', 'success', '"stale"');
			INSERT INTO narrator_tool_outputs(tool_call_id, output_json) VALUES ('moved', '"current"');`);
		migrated.exec(retirement);
		migrated.exec("ALTER TABLE narrator_tool_calls DROP COLUMN output_json");
		migrated.exec(renderModelHistoryRevisionSqlV9("sqlite"));
		expect(
			migrated
				.query(
					"SELECT tool_call_id AS id, output_json AS output FROM narrator_tool_outputs ORDER BY id",
				)
				.all(),
		).toEqual([
			{ id: "legacy", output: '"old"' },
			{ id: "moved", output: '"current"' },
		]);
		clean.exec(fixtureDDL(fixtureAfter));
		clean.exec(renderModelHistoryRevisionSqlV9("sqlite"));
		expect(triggerCatalog(migrated)).toEqual(triggerCatalog(clean));
	} finally {
		migrated.close();
		clean.close();
	}
});
