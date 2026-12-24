import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	MODEL_HISTORY_SQLITE_TRIGGERS,
	MODEL_HISTORY_V2_SQLITE_TRIGGERS,
	MODEL_HISTORY_V3_SQLITE_TRIGGERS,
	MODEL_HISTORY_V4_SQLITE_TRIGGERS,
	MODEL_HISTORY_V5_SQLITE_TRIGGERS,
	MODEL_HISTORY_V6_SQLITE_TRIGGERS,
	MODEL_HISTORY_V7_SQLITE_TRIGGERS,
	MODEL_HISTORY_V8_SQLITE_TRIGGERS,
	MODEL_HISTORY_V9_SQLITE_TRIGGERS,
} from "../../../server/services/agent-runtime/model-history-revision-sql";
import { generateSqliteMigrations } from "../../generate-sqlite-migrations";
import {
	MODEL_HISTORY_REVISION_CONTRACT,
	MODEL_HISTORY_REVISION_CONTRACT_V1,
	MODEL_HISTORY_REVISION_CONTRACT_V2,
	MODEL_HISTORY_REVISION_CONTRACT_V3,
	MODEL_HISTORY_REVISION_CONTRACT_V4,
	MODEL_HISTORY_REVISION_CONTRACT_V5,
	MODEL_HISTORY_REVISION_CONTRACT_V6,
	MODEL_HISTORY_REVISION_CONTRACT_V7,
	MODEL_HISTORY_REVISION_CONTRACT_V8,
	MODEL_HISTORY_REVISION_CONTRACT_V9,
	modelHistoryContractOnlySql,
	modelHistoryReinstall,
	modelHistoryTriggerSuffix,
} from "../generated-model-history-triggers";
import { readPgMetadata } from "../postgres-migration-metadata";
import { executePostgresMigrations } from "../postgres-migration-transaction";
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
} from "./model-history-migration-fixture";

const repository = resolve(import.meta.dir, "../../..");
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(dialect: "sqlite" | "postgres") {
	const root = mkdtempSync(join(repository, ".narrafork/model-history-kit-fixture-"));
	roots.push(root);
	mkdirSync(join(root, "server/db"), { recursive: true });
	symlinkSync(join(repository, "node_modules"), join(root, "node_modules"), "junction");
	const folder = join(root, dialect === "sqlite" ? "drizzle" : "drizzle-postgres");
	mkdirSync(join(folder, "meta"), { recursive: true });
	writeFileSync(join(folder, "0000_empty.sql"), "-- immutable empty fixture baseline\n");
	writeFileSync(
		join(folder, "meta/_journal.json"),
		JSON.stringify({
			version: "7",
			dialect: dialect === "sqlite" ? "sqlite" : "postgresql",
			entries: [
				{
					idx: 0,
					version: dialect === "sqlite" ? "6" : "7",
					when: 1700000000000,
					tag: "0000_empty",
					breakpoints: true,
				},
			],
		}),
	);
	writeFileSync(
		join(folder, "meta/0000_snapshot.json"),
		JSON.stringify({
			version: dialect === "sqlite" ? "6" : "7",
			dialect: dialect === "sqlite" ? "sqlite" : "postgresql",
			id: randomUUID(),
			prevId: "00000000-0000-0000-0000-000000000000",
			tables: {},
			views: {},
			enums: {},
			_meta: { schemas: {}, tables: {}, columns: {} },
			...(dialect === "sqlite"
				? { internal: { indexes: {} } }
				: { schemas: {}, sequences: {}, roles: {}, policies: {} }),
		}),
	);
	if (dialect === "sqlite")
		writeFileSync(
			join(root, "drizzle.config.ts"),
			`import { defineConfig } from "drizzle-kit"; export default defineConfig({ dialect: "sqlite", schema: "./server/db/schema.ts", out: "./drizzle" });`,
		);
	else
		writeFileSync(
			join(root, "drizzle.pg.config.ts"),
			`import { defineConfig } from "drizzle-kit"; import { resolvePgStageOut, resolvePgSchemaPath } from ${JSON.stringify(join(repository, "scripts/lib/postgres-kit.ts"))}; export default defineConfig({ dialect: "postgresql", schema: resolvePgSchemaPath(process.cwd()), out: resolvePgStageOut(process.cwd()) });`,
		);
	return { root, folder };
}

function writeSchema(
	root: string,
	dialect: "sqlite" | "postgres",
	stage:
		| "base"
		| "revisions"
		| "blocks"
		| "state"
		| "tombstone"
		| "summary"
		| "runtime"
		| "runtimeOnly"
		| "toolOutputs"
		| "toolOutputsOnly"
		| "rebuild",
) {
	const snapshots = modelHistorySnapshots();
	const snapshot =
		stage === "toolOutputsOnly"
			? modelHistoryToolOutputOnlySnapshot()
			: stage === "toolOutputs" || stage === "rebuild"
				? modelHistoryToolOutputSnapshot()
				: stage === "runtimeOnly"
					? modelHistoryRuntimeOnlySnapshot()
					: stage === "runtime"
						? modelHistoryRuntimeSnapshot()
						: stage === "summary"
							? modelHistorySummarySnapshot()
							: stage === "tombstone"
								? modelHistoryTombstoneSnapshot()
								: stage === "state"
									? modelHistoryStateSnapshot()
									: stage === "blocks"
										? modelHistoryBlockSnapshot()
										: stage === "revisions"
											? snapshots.after
											: snapshots.before;
	// SQLite cannot alter a default in place, so Kit rebuilds the trigger table `narrators`.
	if (stage === "rebuild")
		snapshot.tables.narrators.columns.title = {
			...snapshot.tables.narrators.columns.title,
			default: "untitled",
		};
	const tableFunction = dialect === "sqlite" ? "sqliteTable" : "pgTable";
	const schema = [
		`import { ${tableFunction}, integer, text } from "drizzle-orm/${dialect === "sqlite" ? "sqlite" : "pg"}-core";`,
		...Object.entries(snapshot.tables).map(([name, table]) => {
			const columns = Object.entries(table.columns).map(
				([column, meta]) =>
					`${JSON.stringify(column)}: ${meta.type === "integer" ? "integer" : "text"}(${JSON.stringify(column)})${meta.primaryKey ? ".primaryKey()" : ""}${meta.notNull ? ".notNull()" : ""}${meta.default !== undefined ? `.default(${JSON.stringify(meta.default)})` : ""}`,
			);
			return `export const ${name} = ${tableFunction}(${JSON.stringify(name)}, { ${columns.join(", ")} });`;
		}),
	].join("\n");
	writeFileSync(
		join(root, dialect === "sqlite" ? "server/db/schema.ts" : "server/db/postgres-schema.ts"),
		schema,
	);
}

test("real SQLite Kit through the official wrapper publishes fields and triggers in one new immutable batch", async () => {
	const { root, folder } = fixture("sqlite");
	writeSchema(root, "sqlite", "base");
	await generateSqliteMigrations(["--name", "model_base"], { root });
	const baseline = readFileSync(join(folder, "0001_model_base.sql"), "utf8");
	writeSchema(root, "sqlite", "revisions");
	await generateSqliteMigrations(["--name", "model_revision"], { root });
	const generated = readFileSync(join(folder, "0002_model_revision.sql"), "utf8");
	expect(
		generated.endsWith(modelHistoryTriggerSuffix("sqlite", MODEL_HISTORY_REVISION_CONTRACT_V1)),
	).toBe(true);
	writeSchema(root, "sqlite", "blocks");
	await generateSqliteMigrations(["--name", "model_blocks"], { root });
	const reinstall = readFileSync(join(folder, "0003_model_blocks.sql"), "utf8");
	expect(
		reinstall.endsWith(modelHistoryTriggerSuffix("sqlite", MODEL_HISTORY_REVISION_CONTRACT_V2)),
	).toBe(true);
	writeSchema(root, "sqlite", "state");
	await generateSqliteMigrations(["--name", "model_state"], { root });
	const stateReinstall = readFileSync(join(folder, "0004_model_state.sql"), "utf8");
	expect(
		stateReinstall.endsWith(
			modelHistoryTriggerSuffix("sqlite", MODEL_HISTORY_REVISION_CONTRACT_V3),
		),
	).toBe(true);
	writeSchema(root, "sqlite", "tombstone");
	await generateSqliteMigrations(["--name", "model_tombstone"], { root });
	const tombstoneReinstall = readFileSync(join(folder, "0005_model_tombstone.sql"), "utf8");
	expect(
		tombstoneReinstall.endsWith(
			modelHistoryTriggerSuffix("sqlite", MODEL_HISTORY_REVISION_CONTRACT_V4),
		),
	).toBe(true);
	writeSchema(root, "sqlite", "summary");
	await generateSqliteMigrations(["--name", "model_summary"], { root });
	const summaryReinstall = readFileSync(join(folder, "0006_model_summary.sql"), "utf8");
	expect(
		summaryReinstall.endsWith(
			modelHistoryTriggerSuffix("sqlite", MODEL_HISTORY_REVISION_CONTRACT_V5),
		),
	).toBe(true);
	writeSchema(root, "sqlite", "runtime");
	await generateSqliteMigrations(["--name", "model_runtime"], { root });
	const runtimeReinstall = readFileSync(join(folder, "0007_model_runtime.sql"), "utf8");
	expect(
		runtimeReinstall.endsWith(
			modelHistoryTriggerSuffix("sqlite", MODEL_HISTORY_REVISION_CONTRACT_V6),
		),
	).toBe(true);
	writeSchema(root, "sqlite", "runtimeOnly");
	await generateSqliteMigrations(["--name", "model_runtime_only"], { root });
	const runtimeOnlyReinstall = readFileSync(join(folder, "0008_model_runtime_only.sql"), "utf8");
	expect(
		runtimeOnlyReinstall.endsWith(
			modelHistoryTriggerSuffix("sqlite", MODEL_HISTORY_REVISION_CONTRACT_V7),
		),
	).toBe(true);
	// The legacy column is copied to the runtime row before the v6 triggers that name it go.
	expect(runtimeOnlyReinstall.startsWith("INSERT INTO `narrator_runtime`")).toBe(true);
	// The tool result side table comes alone; v8 follows in a trigger-only migration.
	writeSchema(root, "sqlite", "toolOutputs");
	await generateSqliteMigrations(["--name", "model_tool_outputs"], { root });
	const toolOutputs = readFileSync(join(folder, "0009_model_tool_outputs.sql"), "utf8");
	expect(toolOutputs).toContain("CREATE TABLE `narrator_tool_outputs`");
	expect(toolOutputs).not.toContain("TRIGGER");
	await generateSqliteMigrations(["--triggers-only", "--name", "model_tool_outputs_v8"], { root });
	const triggersOnly = readFileSync(join(folder, "0010_model_tool_outputs_v8.sql"), "utf8");
	expect(triggersOnly).toBe(
		modelHistoryContractOnlySql("sqlite", MODEL_HISTORY_REVISION_CONTRACT_V8),
	);
	// A second trigger-only run would install v8 twice, so it is refused.
	await expect(
		generateSqliteMigrations(["--triggers-only", "--name", "model_tool_outputs_v8_again"], {
			root,
		}),
	).rejects.toThrow(`already installs ${MODEL_HISTORY_REVISION_CONTRACT_V8}`);
	// Dropping the legacy result column: the copy and the v8 drops in front, v9 at the end.
	writeSchema(root, "sqlite", "toolOutputsOnly");
	await generateSqliteMigrations(["--name", "model_tool_outputs_only"], { root });
	const toolOutputsOnly = readFileSync(join(folder, "0011_model_tool_outputs_only.sql"), "utf8");
	// Every superseded contract's triggers (a hash hole can replay v6 or v7) go before the copy.
	const toolOutputsHead = toolOutputsOnly.slice(
		0,
		toolOutputsOnly.indexOf("INSERT INTO `narrator_tool_outputs`"),
	);
	expect(toolOutputsHead.startsWith("DROP TRIGGER IF EXISTS model_history_v1_")).toBe(true);
	for (const version of [6, 7, 8])
		expect(toolOutputsHead).toContain(
			`DROP TRIGGER IF EXISTS model_history_v${version}_tool_update;`,
		);
	expect(toolOutputsOnly).toContain("INSERT INTO `narrator_tool_outputs`");
	expect(toolOutputsOnly).toContain("ALTER TABLE `narrator_tool_calls` DROP COLUMN `output_json`;");
	expect(
		toolOutputsOnly.endsWith(
			modelHistoryTriggerSuffix("sqlite", MODEL_HISTORY_REVISION_CONTRACT_V9),
		),
	).toBe(true);
	// The current contract reads v9's schema, so it follows in a trigger-only migration, once.
	await generateSqliteMigrations(["--triggers-only", "--name", "model_current"], { root });
	const currentTriggersOnly = readFileSync(join(folder, "0012_model_current.sql"), "utf8");
	expect(currentTriggersOnly).toBe(
		modelHistoryContractOnlySql("sqlite", MODEL_HISTORY_REVISION_CONTRACT),
	);
	await expect(
		generateSqliteMigrations(["--triggers-only", "--name", "model_current_again"], { root }),
	).rejects.toThrow(`already installs ${MODEL_HISTORY_REVISION_CONTRACT}`);
	const db = new Database(":memory:");
	try {
		db.exec(baseline);
		db.exec(generated);
		const triggers = () =>
			db
				.query<{ name: string }, []>(
					"SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name",
				)
				.all()
				.map((row) => row.name);
		const contract = () =>
			db.query("SELECT installed_version AS v FROM model_history_revision_contracts").all();
		expect(triggers()).toHaveLength(11);
		// The block-storage migration is a versioned reinstall: v1 is dropped, v2 replaces it.
		db.exec(reinstall);
		expect(triggers()).toEqual([...MODEL_HISTORY_V2_SQLITE_TRIGGERS].sort());
		expect(triggers().every((name) => name.startsWith("model_history_v2_"))).toBe(true);
		expect(contract()).toEqual([{ v: MODEL_HISTORY_REVISION_CONTRACT_V2 }]);
		// So is the state-write migration: v2 is dropped, v3 replaces it.
		db.exec(stateReinstall);
		expect(triggers()).toEqual([...MODEL_HISTORY_V3_SQLITE_TRIGGERS].sort());
		expect(triggers().every((name) => name.startsWith("model_history_v3_"))).toBe(true);
		expect(contract()).toEqual([{ v: MODEL_HISTORY_REVISION_CONTRACT_V3 }]);
		// And the tombstone migration: v3 is dropped, v4 replaces it.
		db.exec(tombstoneReinstall);
		expect(triggers()).toEqual([...MODEL_HISTORY_V4_SQLITE_TRIGGERS].sort());
		expect(triggers().every((name) => name.startsWith("model_history_v4_"))).toBe(true);
		expect(contract()).toEqual([{ v: MODEL_HISTORY_REVISION_CONTRACT_V4 }]);
		// And the summary migration: v4 is dropped, v5 replaces it with the side-row triggers.
		db.exec(summaryReinstall);
		expect(triggers()).toEqual([...MODEL_HISTORY_V5_SQLITE_TRIGGERS].sort());
		expect(triggers().every((name) => name.startsWith("model_history_v5_"))).toBe(true);
		expect(contract()).toEqual([{ v: MODEL_HISTORY_REVISION_CONTRACT_V5 }]);
		// And the runtime migration: v5 is dropped, v6 bumps the narrow runtime row instead.
		db.exec(runtimeReinstall);
		expect(triggers()).toEqual([...MODEL_HISTORY_V6_SQLITE_TRIGGERS].sort());
		expect(triggers().every((name) => name.startsWith("model_history_v6_"))).toBe(true);
		expect(contract()).toEqual([{ v: MODEL_HISTORY_REVISION_CONTRACT_V6 }]);
		db.exec(
			"INSERT INTO narrators(id, title) VALUES ('legacy', 'a'), ('both', 'b'), ('zero', 'c')",
		);
		db.exec("UPDATE narrators SET model_history_revision = 4 WHERE id IN ('legacy', 'both')");
		db.exec("INSERT INTO narrator_runtime(narrator_id, model_history_revision) VALUES ('both', 9)");
		// And the retirement: the legacy column moves to the runtime row, then v7 replaces v6.
		db.exec(runtimeOnlyReinstall);
		expect(triggers()).toEqual([...MODEL_HISTORY_V7_SQLITE_TRIGGERS].sort());
		expect(triggers().every((name) => name.startsWith("model_history_v7_"))).toBe(true);
		expect(contract()).toEqual([{ v: MODEL_HISTORY_REVISION_CONTRACT_V7 }]);
		// The side table keeps v7; the trigger-only migration then replaces it with v8.
		db.exec(toolOutputs);
		expect(contract()).toEqual([{ v: MODEL_HISTORY_REVISION_CONTRACT_V7 }]);
		db.exec(triggersOnly);
		expect(triggers()).toEqual([...MODEL_HISTORY_V8_SQLITE_TRIGGERS].sort());
		expect(triggers().every((name) => name.startsWith("model_history_v8_"))).toBe(true);
		expect(contract()).toEqual([{ v: MODEL_HISTORY_REVISION_CONTRACT_V8 }]);
		// A result still on the ledger moves to its side row; then v9 replaces v8.
		db.exec(
			`INSERT INTO narrator_tool_calls (id, message_id, narrator_id, tool_use_id, output_json)
			 VALUES ('tool', 'message', 'both', 'use', '"result"')`,
		);
		db.exec(toolOutputsOnly);
		expect(triggers()).toEqual([...MODEL_HISTORY_V9_SQLITE_TRIGGERS].sort());
		expect(triggers().every((name) => name.startsWith("model_history_v9_"))).toBe(true);
		expect(contract()).toEqual([{ v: MODEL_HISTORY_REVISION_CONTRACT_V9 }]);
		// And the trigger-only migration replaces v9 with the current contract.
		db.exec(currentTriggersOnly);
		expect(triggers()).toEqual([...MODEL_HISTORY_SQLITE_TRIGGERS].sort());
		expect(triggers().every((name) => name.startsWith("model_history_v10_"))).toBe(true);
		expect(contract()).toEqual([{ v: MODEL_HISTORY_REVISION_CONTRACT }]);
		expect(db.query("SELECT tool_call_id, output_json FROM narrator_tool_outputs").all()).toEqual([
			{ tool_call_id: "tool", output_json: '"result"' },
		]);
		expect(
			db
				.query(
					"SELECT narrator_id, model_history_revision FROM narrator_runtime ORDER BY narrator_id",
				)
				.all(),
		).toEqual([
			// The tool row counts once; the migration's copy runs with no trigger in place.
			{ narrator_id: "both", model_history_revision: 10 },
			{ narrator_id: "legacy", model_history_revision: 4 },
		]);
		expect(
			db
				.query(
					"SELECT name FROM pragma_table_info('narrators') WHERE name = 'model_history_revision'",
				)
				.all(),
		).toEqual([]);
	} finally {
		db.close();
	}
	await generateSqliteMigrations(["--name", "model_tool_outputs_v8"], { root });
	expect(readFileSync(join(folder, "0001_model_base.sql"), "utf8")).toBe(baseline);
	expect(readFileSync(join(folder, "0002_model_revision.sql"), "utf8")).toBe(generated);
	expect(readFileSync(join(folder, "0003_model_blocks.sql"), "utf8")).toBe(reinstall);
	expect(readFileSync(join(folder, "0004_model_state.sql"), "utf8")).toBe(stateReinstall);
	expect(readFileSync(join(folder, "0005_model_tombstone.sql"), "utf8")).toBe(tombstoneReinstall);
	expect(readFileSync(join(folder, "0006_model_summary.sql"), "utf8")).toBe(summaryReinstall);
	expect(readFileSync(join(folder, "0007_model_runtime.sql"), "utf8")).toBe(runtimeReinstall);
	expect(readFileSync(join(folder, "0008_model_runtime_only.sql"), "utf8")).toBe(
		runtimeOnlyReinstall,
	);
	expect(readFileSync(join(folder, "0009_model_tool_outputs.sql"), "utf8")).toBe(toolOutputs);
	expect(readFileSync(join(folder, "0010_model_tool_outputs_v8.sql"), "utf8")).toBe(triggersOnly);
	expect(readFileSync(join(folder, "0011_model_tool_outputs_only.sql"), "utf8")).toBe(
		toolOutputsOnly,
	);
	expect(readFileSync(join(folder, "0012_model_current.sql"), "utf8")).toBe(currentTriggersOnly);
}, 60_000);

test("real SQLite Kit wraps a rebuild of an installed contract's table in its versioned reinstall", async () => {
	const { root, folder } = fixture("sqlite");
	const migrations: string[] = [];
	for (const [stage, name] of [
		["base", "model_base"],
		["revisions", "model_revision"],
		["blocks", "model_blocks"],
		["state", "model_state"],
		["tombstone", "model_tombstone"],
		["summary", "model_summary"],
		["runtime", "model_runtime"],
		["runtimeOnly", "model_runtime_only"],
		["toolOutputs", "model_tool_outputs"],
		["toolOutputs", "model_tool_outputs_v8"],
		["rebuild", "model_rebuild"],
	] as const) {
		writeSchema(root, "sqlite", stage);
		await generateSqliteMigrations(
			name === "model_tool_outputs_v8" ? ["--triggers-only", "--name", name] : ["--name", name],
			{ root },
		);
		const idx = String(migrations.length + 1).padStart(4, "0");
		migrations.push(readFileSync(join(folder, `${idx}_${name}.sql`), "utf8"));
	}
	const rebuild = migrations[10];
	const current = modelHistoryToolOutputSnapshot();
	const wrapper = modelHistoryReinstall(current, current, "sqlite");
	if (!wrapper) throw new Error("v8 schema must offer a reinstall");
	expect(rebuild.startsWith(wrapper.prefix)).toBe(true);
	expect(rebuild.endsWith(wrapper.suffix)).toBe(true);
	expect(rebuild).toContain("DROP TABLE `narrators`;");
	const db = new Database(":memory:");
	const clean = new Database(":memory:");
	const catalog = (database: Database) =>
		database
			.query("SELECT name, tbl_name, sql FROM sqlite_master WHERE type='trigger' ORDER BY name")
			.all();
	try {
		for (const migration of migrations.slice(0, 10)) db.exec(migration);
		db.exec("INSERT INTO narrators(id, title) VALUES ('owner', 'kept')");
		const kept = db.query("SELECT id, title FROM narrators").all();
		db.exec(rebuild);
		expect(db.query("SELECT id, title FROM narrators").all()).toEqual(kept);
		// Byte-identical to a database that installed the contract without any rebuild.
		for (const migration of migrations.slice(0, 10)) clean.exec(migration);
		expect(catalog(db)).toEqual(catalog(clean));
		expect(catalog(db).map((row) => (row as { name: string }).name)).toEqual(
			[...MODEL_HISTORY_V8_SQLITE_TRIGGERS].sort(),
		);
		expect(
			db.query("SELECT installed_version AS v FROM model_history_revision_contracts").all(),
		).toEqual([{ v: MODEL_HISTORY_REVISION_CONTRACT_V8 }]);
	} finally {
		clean.close();
		db.close();
	}
	// History stays immutable: a no-change run only validates the wrapped batch read-only.
	await generateSqliteMigrations(["--name", "model_rebuild"], { root });
	expect(readFileSync(join(folder, "0011_model_rebuild.sql"), "utf8")).toBe(rebuild);
}, 60_000);

test("real PG Kit through the official wrapper binds fields and trigger functions to the same convergent snapshot", async () => {
	const { root, folder } = fixture("postgres");
	await executePostgresMigrations("baseline", [], { root });
	writeSchema(root, "postgres", "base");
	await executePostgresMigrations("generate", ["--name", "model_base"], { root });
	const baseline = readPgMetadata(folder);
	const baselineSql = readFileSync(
		join(folder, `${baseline.journal.entries.at(-1)?.tag}.sql`),
		"utf8",
	);
	writeSchema(root, "postgres", "revisions");
	await executePostgresMigrations("generate", ["--name", "model_revision"], { root });
	const metadata = readPgMetadata(folder);
	const generated = readFileSync(
		join(folder, `${metadata.journal.entries.at(-1)?.tag}.sql`),
		"utf8",
	);
	expect(
		generated.endsWith(modelHistoryTriggerSuffix("postgres", MODEL_HISTORY_REVISION_CONTRACT_V1)),
	).toBe(true);
	expect(metadata.journal.entries).toHaveLength(3);
	writeSchema(root, "postgres", "blocks");
	await executePostgresMigrations("generate", ["--name", "model_blocks"], { root });
	const blocks = readPgMetadata(folder);
	const reinstall = readFileSync(join(folder, `${blocks.journal.entries.at(-1)?.tag}.sql`), "utf8");
	expect(
		reinstall.endsWith(modelHistoryTriggerSuffix("postgres", MODEL_HISTORY_REVISION_CONTRACT_V2)),
	).toBe(true);
	expect(blocks.journal.entries).toHaveLength(4);
	expect(blocks.snapshot.prevId).toBe(metadata.snapshot.id);
	writeSchema(root, "postgres", "state");
	await executePostgresMigrations("generate", ["--name", "model_state"], { root });
	const state = readPgMetadata(folder);
	const stateReinstall = readFileSync(
		join(folder, `${state.journal.entries.at(-1)?.tag}.sql`),
		"utf8",
	);
	expect(
		stateReinstall.endsWith(
			modelHistoryTriggerSuffix("postgres", MODEL_HISTORY_REVISION_CONTRACT_V3),
		),
	).toBe(true);
	expect(state.journal.entries).toHaveLength(5);
	expect(state.snapshot.prevId).toBe(blocks.snapshot.id);
	writeSchema(root, "postgres", "tombstone");
	await executePostgresMigrations("generate", ["--name", "model_tombstone"], { root });
	const tombstone = readPgMetadata(folder);
	const tombstoneReinstall = readFileSync(
		join(folder, `${tombstone.journal.entries.at(-1)?.tag}.sql`),
		"utf8",
	);
	expect(
		tombstoneReinstall.endsWith(
			modelHistoryTriggerSuffix("postgres", MODEL_HISTORY_REVISION_CONTRACT_V4),
		),
	).toBe(true);
	expect(tombstone.journal.entries).toHaveLength(6);
	expect(tombstone.snapshot.prevId).toBe(state.snapshot.id);
	writeSchema(root, "postgres", "summary");
	await executePostgresMigrations("generate", ["--name", "model_summary"], { root });
	const summary = readPgMetadata(folder);
	const summaryReinstall = readFileSync(
		join(folder, `${summary.journal.entries.at(-1)?.tag}.sql`),
		"utf8",
	);
	expect(
		summaryReinstall.endsWith(
			modelHistoryTriggerSuffix("postgres", MODEL_HISTORY_REVISION_CONTRACT_V5),
		),
	).toBe(true);
	expect(summary.journal.entries).toHaveLength(7);
	expect(summary.snapshot.prevId).toBe(tombstone.snapshot.id);
	writeSchema(root, "postgres", "runtime");
	await executePostgresMigrations("generate", ["--name", "model_runtime"], { root });
	const runtime = readPgMetadata(folder);
	const runtimeReinstall = readFileSync(
		join(folder, `${runtime.journal.entries.at(-1)?.tag}.sql`),
		"utf8",
	);
	expect(
		runtimeReinstall.endsWith(
			modelHistoryTriggerSuffix("postgres", MODEL_HISTORY_REVISION_CONTRACT_V6),
		),
	).toBe(true);
	expect(runtime.journal.entries).toHaveLength(8);
	expect(runtime.snapshot.prevId).toBe(summary.snapshot.id);
	writeSchema(root, "postgres", "runtimeOnly");
	await executePostgresMigrations("generate", ["--name", "model_runtime_only"], { root });
	const runtimeOnly = readPgMetadata(folder);
	const runtimeOnlyReinstall = readFileSync(
		join(folder, `${runtimeOnly.journal.entries.at(-1)?.tag}.sql`),
		"utf8",
	);
	expect(runtimeOnlyReinstall.startsWith('INSERT INTO "narrator_runtime"')).toBe(true);
	expect(
		runtimeOnlyReinstall.endsWith(
			modelHistoryTriggerSuffix("postgres", MODEL_HISTORY_REVISION_CONTRACT_V7),
		),
	).toBe(true);
	expect(runtimeOnly.journal.entries).toHaveLength(9);
	expect(runtimeOnly.snapshot.prevId).toBe(runtime.snapshot.id);
	// The side table comes alone; v8 follows in a trigger-only migration.
	writeSchema(root, "postgres", "toolOutputs");
	await executePostgresMigrations("generate", ["--name", "model_tool_outputs"], { root });
	const toolOutputs = readPgMetadata(folder);
	const toolOutputsSql = readFileSync(
		join(folder, `${toolOutputs.journal.entries.at(-1)?.tag}.sql`),
		"utf8",
	);
	expect(toolOutputsSql).toContain('CREATE TABLE "narrator_tool_outputs"');
	expect(toolOutputsSql).not.toContain("TRIGGER");
	await executePostgresMigrations("generate", ["--triggers-only", "--name", "model_v8"], { root });
	const triggersOnly = readPgMetadata(folder);
	expect(
		readFileSync(join(folder, `${triggersOnly.journal.entries.at(-1)?.tag}.sql`), "utf8"),
	).toBe(modelHistoryContractOnlySql("postgres", MODEL_HISTORY_REVISION_CONTRACT_V8));
	expect(triggersOnly.journal.entries).toHaveLength(11);
	expect(triggersOnly.snapshot.prevId).toBe(toolOutputs.snapshot.id);
	// A second trigger-only run would install v8 twice, so it is refused and publishes nothing.
	await expect(
		executePostgresMigrations("generate", ["--triggers-only", "--name", "model_v8_again"], {
			root,
		}),
	).rejects.toThrow(`already installs ${MODEL_HISTORY_REVISION_CONTRACT_V8}`);
	expect(readPgMetadata(folder).journal.entries).toHaveLength(11);
	// Dropping the legacy result column: the copy and the v8 drops in front, v9 at the end.
	writeSchema(root, "postgres", "toolOutputsOnly");
	await executePostgresMigrations("generate", ["--name", "model_tool_outputs_only"], { root });
	const toolOutputsOnly = readPgMetadata(folder);
	const toolOutputsOnlySql = readFileSync(
		join(folder, `${toolOutputsOnly.journal.entries.at(-1)?.tag}.sql`),
		"utf8",
	);
	expect(toolOutputsOnlySql.startsWith("DROP TRIGGER IF EXISTS model_history_v8_")).toBe(true);
	expect(toolOutputsOnlySql).toContain('INSERT INTO "narrator_tool_outputs"');
	expect(toolOutputsOnlySql).toContain('DROP COLUMN "output_json"');
	expect(
		toolOutputsOnlySql.endsWith(
			modelHistoryTriggerSuffix("postgres", MODEL_HISTORY_REVISION_CONTRACT_V9),
		),
	).toBe(true);
	expect(toolOutputsOnly.journal.entries).toHaveLength(12);
	expect(toolOutputsOnly.snapshot.prevId).toBe(triggersOnly.snapshot.id);
	// The current contract follows in a trigger-only migration, once.
	await executePostgresMigrations("generate", ["--triggers-only", "--name", "model_current"], {
		root,
	});
	const current = readPgMetadata(folder);
	expect(readFileSync(join(folder, `${current.journal.entries.at(-1)?.tag}.sql`), "utf8")).toBe(
		modelHistoryContractOnlySql("postgres", MODEL_HISTORY_REVISION_CONTRACT),
	);
	expect(current.journal.entries).toHaveLength(13);
	await expect(
		executePostgresMigrations("generate", ["--triggers-only", "--name", "model_current_again"], {
			root,
		}),
	).rejects.toThrow(`already installs ${MODEL_HISTORY_REVISION_CONTRACT}`);
	expect(await executePostgresMigrations("generate", [], { root })).toMatchObject({
		changed: false,
	});
	expect(readFileSync(join(folder, `${baseline.journal.entries.at(-1)?.tag}.sql`), "utf8")).toBe(
		baselineSql,
	);
}, 60_000);
