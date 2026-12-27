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
	MODEL_HISTORY_REVISION_CONTRACT_V10,
	renderModelHistoryReinstallSql,
	renderModelHistoryReinstallSqlV3,
	renderModelHistoryReinstallSqlV4,
	renderModelHistoryReinstallSqlV5,
	renderModelHistoryReinstallSqlV6,
	renderModelHistoryReinstallSqlV7,
	renderModelHistoryReinstallSqlV8,
	renderModelHistoryRevisionSql,
	renderModelHistoryRevisionSqlV1,
	renderModelHistoryRevisionSqlV2,
	renderModelHistoryRevisionSqlV3,
	renderModelHistoryRevisionSqlV4,
	renderModelHistoryRevisionSqlV5,
	renderModelHistoryRevisionSqlV6,
	renderModelHistoryRevisionSqlV7,
	renderModelHistoryRevisionSqlV8,
	renderModelHistoryRevisionSqlV9,
	renderModelHistoryRevisionSqlV10,
} from "../../server/services/agent-runtime/model-history-revision-sql";

export type MigrationDialect = "sqlite" | "postgres";
type Snapshot = { tables?: unknown };
const revisionColumns = {
	narrator_messages: ["body_revision"],
	narrator_tool_calls: ["model_revision"],
	model_history_revision_contracts: ["id", "installed_version"],
} as const;
/** Where a narrator's revision is kept: the legacy column (v1 to v6), or only the runtime row (v7). */
const legacyRevisionColumns = { narrators: ["model_history_revision"] } as const;
const runtimeRevisionColumns = {
	narrator_runtime: ["narrator_id", "model_history_revision"],
} as const;
/** What the v2 contract reads beyond v1: the block table, the envelope format, the ledger's block. */
const blockColumns = {
	narrator_messages: ["body_format", "author_narrator_id"],
	narrator_tool_calls: ["block_id", "is_internal"],
	narrator_block_sync_queue: ["message_id"],
	narrator_blocks: [
		"message_id",
		"payload",
		"model_text",
		"provider_meta",
		"kind",
		"subtype",
		"ordinal",
		"phase",
	],
} as const;
/** What v8 reads beyond v7: a tool call's result in its side row. */
const toolOutputColumns = { narrator_tool_outputs: ["tool_call_id", "output_json"] } as const;
/** Where v8 also reads a result; v9 has none there. */
const legacyToolOutputColumns = { narrator_tool_calls: ["output_json"] } as const;
/** Tables the current contract's (v11, as v8 to v10) triggers are attached to or name in their bodies. */
export const MODEL_HISTORY_TRIGGER_TABLES = [
	"narrators",
	"narrator_messages",
	"narrator_tool_calls",
	"narrator_message_refs",
	"users",
	"narrator_blocks",
	"narrator_block_sync_queue",
	"narrator_context_blobs",
	"narrator_runtime",
	"narrator_tool_outputs",
] as const;
/** What v2 added; v1's triggers neither live on nor name these. */
const V2_ONLY_TRIGGER_TABLES: readonly string[] = ["narrator_blocks", "narrator_block_sync_queue"];
/** What v5 added; v2, v3 and v4 neither live on nor name it. */
const V5_ONLY_TRIGGER_TABLES: readonly string[] = ["narrator_context_blobs"];
/** What v6 added (v7 keeps it); v5 and older neither live on nor name it. */
const V6_ONLY_TRIGGER_TABLES: readonly string[] = ["narrator_runtime"];
/** What v8 added; v7 and older neither live on nor name it. */
const V8_ONLY_TRIGGER_TABLES: readonly string[] = ["narrator_tool_outputs"];

function columnsOf(snapshot: Snapshot, name: string, dialect: MigrationDialect) {
	if (!snapshot.tables || typeof snapshot.tables !== "object") return undefined;
	const tables = snapshot.tables as Record<string, { columns?: Record<string, unknown> }>;
	return tables[dialect === "postgres" ? `public.${name}` : name]?.columns;
}

function hasColumns(
	snapshot: Snapshot,
	dialect: MigrationDialect,
	required: Record<string, readonly string[]>,
): boolean {
	return Object.entries(required).every(([name, columns]) => {
		const tableColumns = columnsOf(snapshot, name, dialect);
		return tableColumns && columns.every((column) => Object.hasOwn(tableColumns, column));
	});
}

export function hasModelHistoryRevisionSchema(
	snapshot: Snapshot,
	dialect: MigrationDialect,
): boolean {
	return (
		hasColumns(snapshot, dialect, revisionColumns) &&
		(hasColumns(snapshot, dialect, legacyRevisionColumns) ||
			hasColumns(snapshot, dialect, runtimeRevisionColumns))
	);
}

/** Whether the schema carries what the v2 contract's triggers read. */
export function hasModelHistoryBlockSchema(snapshot: Snapshot, dialect: MigrationDialect): boolean {
	return (
		hasModelHistoryRevisionSchema(snapshot, dialect) && hasColumns(snapshot, dialect, blockColumns)
	);
}

/** Whether the schema carries what the v3 contract reads beyond v2: the state-write counter. */
export function hasModelHistoryStateSchema(snapshot: Snapshot, dialect: MigrationDialect): boolean {
	return (
		hasModelHistoryBlockSchema(snapshot, dialect) &&
		hasColumns(snapshot, dialect, { narrator_messages: ["state_revision"] })
	);
}

/** Whether the schema carries what the v4 contract reads beyond v3: the session tombstone. */
export function hasModelHistoryTombstoneSchema(
	snapshot: Snapshot,
	dialect: MigrationDialect,
): boolean {
	return (
		hasModelHistoryStateSchema(snapshot, dialect) &&
		hasColumns(snapshot, dialect, { narrators: ["deleted_at"] })
	);
}

/** Whether the schema carries what the v5 contract reads beyond v4: the summary's side row. */
export function hasModelHistorySummarySchema(
	snapshot: Snapshot,
	dialect: MigrationDialect,
): boolean {
	return (
		hasModelHistoryTombstoneSchema(snapshot, dialect) &&
		hasColumns(snapshot, dialect, { narrator_context_blobs: ["narrator_id", "context_summary"] })
	);
}

/** Whether the schema carries what the v6 contract writes beyond v5: the narrow runtime row. */
export function hasModelHistoryRuntimeSchema(
	snapshot: Snapshot,
	dialect: MigrationDialect,
): boolean {
	return (
		hasModelHistorySummarySchema(snapshot, dialect) &&
		hasColumns(snapshot, dialect, runtimeRevisionColumns)
	);
}

/** Whether the schema is v7's: the runtime row, with the legacy revision column gone. */
export function hasModelHistoryRuntimeOnlySchema(
	snapshot: Snapshot,
	dialect: MigrationDialect,
): boolean {
	return (
		hasModelHistoryRuntimeSchema(snapshot, dialect) &&
		!hasColumns(snapshot, dialect, legacyRevisionColumns)
	);
}

/** Whether the schema carries what the v8 contract reads beyond v7: the tool result side row. */
export function hasModelHistoryToolOutputSchema(
	snapshot: Snapshot,
	dialect: MigrationDialect,
): boolean {
	return (
		hasModelHistoryRuntimeOnlySchema(snapshot, dialect) &&
		hasColumns(snapshot, dialect, toolOutputColumns)
	);
}

/** Whether the schema is v9's: results in their side rows, with the legacy ledger column gone. */
export function hasModelHistoryToolOutputOnlySchema(
	snapshot: Snapshot,
	dialect: MigrationDialect,
): boolean {
	return (
		hasModelHistoryToolOutputSchema(snapshot, dialect) &&
		!hasColumns(snapshot, dialect, legacyToolOutputColumns)
	);
}

/** Tables a contract's triggers live on or name; a schema rebuild of one needs a reinstall. */
export function modelHistoryTriggerTables(contract: string): readonly string[] {
	if (
		contract === MODEL_HISTORY_REVISION_CONTRACT ||
		contract === MODEL_HISTORY_REVISION_CONTRACT_V10 ||
		contract === MODEL_HISTORY_REVISION_CONTRACT_V9 ||
		contract === MODEL_HISTORY_REVISION_CONTRACT_V8
	)
		return MODEL_HISTORY_TRIGGER_TABLES;
	const runtimeTables = MODEL_HISTORY_TRIGGER_TABLES.filter(
		(table) => !V8_ONLY_TRIGGER_TABLES.includes(table),
	);
	if (
		contract === MODEL_HISTORY_REVISION_CONTRACT_V7 ||
		contract === MODEL_HISTORY_REVISION_CONTRACT_V6
	)
		return runtimeTables;
	const summaryTables = runtimeTables.filter((table) => !V6_ONLY_TRIGGER_TABLES.includes(table));
	if (contract === MODEL_HISTORY_REVISION_CONTRACT_V5) return summaryTables;
	const blockTables = summaryTables.filter((table) => !V5_ONLY_TRIGGER_TABLES.includes(table));
	return contract === MODEL_HISTORY_REVISION_CONTRACT_V1
		? blockTables.filter((table) => !V2_ONLY_TRIGGER_TABLES.includes(table))
		: blockTables;
}

/**
 * The contract a schema transition installs, if any. Only the migration that introduces a
 * contract's schema carries its triggers; v2 to v11 are versioned reinstalls (each drops
 * the contracts before it). Never inferred from a process flag, never added to an
 * already-published migration. v8 has no schema transition of its own (its side table came
 * with an earlier migration that kept v7): a trigger-only migration installs it, see
 * {@link modelHistoryContractOnlyContract}. v9 comes with the drop of the legacy result column;
 * v10 and v11 read the same schema, so a trigger-only migration installs each of them too.
 */
export function generatedModelHistoryTriggerContract(
	before: Snapshot,
	after: Snapshot,
	dialect: MigrationDialect,
): string | undefined {
	if (
		hasModelHistoryToolOutputOnlySchema(after, dialect) &&
		!hasModelHistoryToolOutputOnlySchema(before, dialect)
	)
		return MODEL_HISTORY_REVISION_CONTRACT_V9;
	if (
		hasModelHistoryRuntimeOnlySchema(after, dialect) &&
		!hasModelHistoryRuntimeOnlySchema(before, dialect)
	)
		return MODEL_HISTORY_REVISION_CONTRACT_V7;
	if (
		hasModelHistoryRuntimeSchema(after, dialect) &&
		!hasModelHistoryRuntimeSchema(before, dialect)
	)
		return MODEL_HISTORY_REVISION_CONTRACT_V6;
	if (
		hasModelHistorySummarySchema(after, dialect) &&
		!hasModelHistorySummarySchema(before, dialect)
	)
		return MODEL_HISTORY_REVISION_CONTRACT_V5;
	if (
		hasModelHistoryTombstoneSchema(after, dialect) &&
		!hasModelHistoryTombstoneSchema(before, dialect)
	)
		return MODEL_HISTORY_REVISION_CONTRACT_V4;
	if (hasModelHistoryStateSchema(after, dialect) && !hasModelHistoryStateSchema(before, dialect))
		return MODEL_HISTORY_REVISION_CONTRACT_V3;
	if (hasModelHistoryBlockSchema(after, dialect) && !hasModelHistoryBlockSchema(before, dialect))
		return MODEL_HISTORY_REVISION_CONTRACT_V2;
	if (
		hasModelHistoryRevisionSchema(after, dialect) &&
		!hasModelHistoryRevisionSchema(before, dialect)
	)
		return MODEL_HISTORY_REVISION_CONTRACT_V1;
	return undefined;
}

export function generatedModelHistoryTriggerSuffix(
	before: Snapshot,
	after: Snapshot,
	dialect: MigrationDialect,
): string {
	const contract = generatedModelHistoryTriggerContract(before, after, dialect);
	return contract ? modelHistoryTriggerSuffix(dialect, contract) : "";
}

/** The renderer output of one contract; receipts pin its digest. */
export function renderModelHistoryContractSql(dialect: MigrationDialect, contract: string): string {
	if (contract === MODEL_HISTORY_REVISION_CONTRACT_V1)
		return renderModelHistoryRevisionSqlV1(dialect);
	if (contract === MODEL_HISTORY_REVISION_CONTRACT_V2)
		return renderModelHistoryRevisionSqlV2(dialect);
	if (contract === MODEL_HISTORY_REVISION_CONTRACT_V3)
		return renderModelHistoryRevisionSqlV3(dialect);
	if (contract === MODEL_HISTORY_REVISION_CONTRACT_V4)
		return renderModelHistoryRevisionSqlV4(dialect);
	if (contract === MODEL_HISTORY_REVISION_CONTRACT_V5)
		return renderModelHistoryRevisionSqlV5(dialect);
	if (contract === MODEL_HISTORY_REVISION_CONTRACT_V6)
		return renderModelHistoryRevisionSqlV6(dialect);
	if (contract === MODEL_HISTORY_REVISION_CONTRACT_V7)
		return renderModelHistoryRevisionSqlV7(dialect);
	if (contract === MODEL_HISTORY_REVISION_CONTRACT_V8)
		return renderModelHistoryRevisionSqlV8(dialect);
	if (contract === MODEL_HISTORY_REVISION_CONTRACT_V9)
		return renderModelHistoryRevisionSqlV9(dialect);
	if (contract === MODEL_HISTORY_REVISION_CONTRACT_V10)
		return renderModelHistoryRevisionSqlV10(dialect);
	if (contract === MODEL_HISTORY_REVISION_CONTRACT) return renderModelHistoryRevisionSql(dialect);
	throw new Error(`Unknown model-history contract ${contract}`);
}

export function modelHistoryTriggerSuffix(
	dialect: MigrationDialect,
	contract: string = MODEL_HISTORY_REVISION_CONTRACT,
): string {
	return `\n--> statement-breakpoint\n${renderModelHistoryContractSql(dialect, contract).trimEnd()}\n`;
}

/**
 * The contract a trigger-only migration may install between two snapshots, if any: the contract
 * whose schema is in place on both sides, v11 (the current one, over v9's schema, as the published
 * v10 was: 0292, PG 0109) or v8 (the published 0284, PG 0101, whose side table came with an earlier
 * migration). Such a migration changes no table; its whole SQL is
 * {@link modelHistoryContractOnlySql}. The generators only ever write the current contract's.
 */
export function modelHistoryContractOnlyContract(
	before: Snapshot,
	after: Snapshot,
	dialect: MigrationDialect,
): string | undefined {
	if (
		hasModelHistoryToolOutputOnlySchema(before, dialect) &&
		hasModelHistoryToolOutputOnlySchema(after, dialect)
	)
		return MODEL_HISTORY_REVISION_CONTRACT;
	return hasModelHistoryToolOutputSchema(before, dialect) &&
		hasModelHistoryToolOutputSchema(after, dialect) &&
		!hasModelHistoryToolOutputOnlySchema(before, dialect) &&
		!hasModelHistoryToolOutputOnlySchema(after, dialect)
		? MODEL_HISTORY_REVISION_CONTRACT_V8
		: undefined;
}

/**
 * Whether an earlier migration already installs `contract`. Each contract's installer ends by
 * recording itself in model_history_revision_contracts, and renders plain CREATE statements for
 * its own objects, so a second installer of the same contract fails on replay: a trigger-only
 * migration is refused once the journal holds one.
 */
export function modelHistoryContractInstalled(
	priorSql: Iterable<string>,
	contract: string,
): boolean {
	const seed = `VALUES ('model-history', '${contract}')`;
	for (const sql of priorSql) if (sql.includes(seed)) return true;
	return false;
}

/**
 * The contract an earlier migration installs that a trigger-only migration would install again:
 * the current one once the legacy column drop (which installs v9) is in the journal, v8 before it.
 */
export function modelHistoryTriggerOnlyConflict(priorSql: readonly string[]): string | undefined {
	const next = modelHistoryContractInstalled(priorSql, MODEL_HISTORY_REVISION_CONTRACT_V9)
		? MODEL_HISTORY_REVISION_CONTRACT
		: MODEL_HISTORY_REVISION_CONTRACT_V8;
	return modelHistoryContractInstalled(priorSql, next) ? next : undefined;
}

/** The byte-exact SQL of a trigger-only migration: the contract's renderer output alone. */
export function modelHistoryContractOnlySql(dialect: MigrationDialect, contract: string): string {
	return `${renderModelHistoryContractSql(dialect, contract).trimEnd()}\n`;
}

/**
 * The versioned reinstall a SQLite rebuild of a current-contract trigger table needs: the
 * previous schema already carries the installed contract's schema (an earlier migration
 * installed it) and this transition keeps it. That is v11 once tool results live only in their
 * side row (no rebuild was generated while v9 or v10 was current), and the frozen v8, v7, v6, v5,
 * v4 or v3 reinstall for a database still on that contract whose transition does not introduce the
 * next one, so a rebuild generated before the seed drop, runtime, summary or tombstone migration is
 * still wrapped. An
 * older contract is never reinstalled: its rebuilds stay refused. A transition that installs
 * a contract and also rebuilds one of its tables is refused too: generate those separately.
 * The generator wraps the schema SQL in exactly `prefix` + `suffix`; the finalizer accepts
 * such a rebuild only inside this byte-exact wrapper and nowhere else.
 */
export function modelHistoryReinstall(
	before: Snapshot,
	after: Snapshot,
	dialect: MigrationDialect,
): { prefix: string; suffix: string; contract: string } | undefined {
	if (dialect !== "sqlite") return undefined;
	let contract: string;
	let rendered: { before: string; after: string };
	if (
		hasModelHistoryToolOutputOnlySchema(before, dialect) &&
		hasModelHistoryToolOutputOnlySchema(after, dialect)
	) {
		contract = MODEL_HISTORY_REVISION_CONTRACT;
		rendered = renderModelHistoryReinstallSql(dialect);
	} else if (
		hasModelHistoryToolOutputSchema(before, dialect) &&
		hasModelHistoryToolOutputSchema(after, dialect) &&
		!hasModelHistoryToolOutputOnlySchema(before, dialect) &&
		!hasModelHistoryToolOutputOnlySchema(after, dialect)
	) {
		contract = MODEL_HISTORY_REVISION_CONTRACT_V8;
		rendered = renderModelHistoryReinstallSqlV8(dialect);
	} else if (
		hasModelHistoryRuntimeOnlySchema(before, dialect) &&
		hasModelHistoryRuntimeOnlySchema(after, dialect) &&
		!hasModelHistoryToolOutputSchema(before, dialect) &&
		!hasModelHistoryToolOutputSchema(after, dialect)
	) {
		contract = MODEL_HISTORY_REVISION_CONTRACT_V7;
		rendered = renderModelHistoryReinstallSqlV7(dialect);
	} else if (
		hasModelHistoryRuntimeSchema(before, dialect) &&
		hasModelHistoryRuntimeSchema(after, dialect) &&
		!hasModelHistoryRuntimeOnlySchema(before, dialect) &&
		!hasModelHistoryRuntimeOnlySchema(after, dialect)
	) {
		contract = MODEL_HISTORY_REVISION_CONTRACT_V6;
		rendered = renderModelHistoryReinstallSqlV6(dialect);
	} else if (
		hasModelHistorySummarySchema(before, dialect) &&
		hasModelHistorySummarySchema(after, dialect) &&
		!hasModelHistoryRuntimeSchema(before, dialect) &&
		!hasModelHistoryRuntimeSchema(after, dialect)
	) {
		contract = MODEL_HISTORY_REVISION_CONTRACT_V5;
		rendered = renderModelHistoryReinstallSqlV5(dialect);
	} else if (
		hasModelHistoryTombstoneSchema(before, dialect) &&
		hasModelHistoryTombstoneSchema(after, dialect) &&
		!hasModelHistorySummarySchema(before, dialect) &&
		!hasModelHistorySummarySchema(after, dialect)
	) {
		contract = MODEL_HISTORY_REVISION_CONTRACT_V4;
		rendered = renderModelHistoryReinstallSqlV4(dialect);
	} else if (
		hasModelHistoryStateSchema(before, dialect) &&
		hasModelHistoryStateSchema(after, dialect) &&
		!hasModelHistoryTombstoneSchema(before, dialect) &&
		!hasModelHistoryTombstoneSchema(after, dialect)
	) {
		contract = MODEL_HISTORY_REVISION_CONTRACT_V3;
		rendered = renderModelHistoryReinstallSqlV3(dialect);
	} else return undefined;
	const { before: drops, after: install } = rendered;
	return {
		prefix: `${drops}\n--> statement-breakpoint\n`,
		suffix: `\n--> statement-breakpoint\n${install.trimEnd()}\n`,
		contract,
	};
}

/** Identity of every renderer a pending generation may append; a change refuses resume. */
export function modelHistoryRendererFingerprint(dialect: MigrationDialect): string {
	const contracts = [
		MODEL_HISTORY_REVISION_CONTRACT_V1,
		MODEL_HISTORY_REVISION_CONTRACT_V2,
		MODEL_HISTORY_REVISION_CONTRACT_V3,
		MODEL_HISTORY_REVISION_CONTRACT_V4,
		MODEL_HISTORY_REVISION_CONTRACT_V5,
		MODEL_HISTORY_REVISION_CONTRACT_V6,
		MODEL_HISTORY_REVISION_CONTRACT_V7,
		MODEL_HISTORY_REVISION_CONTRACT_V8,
		MODEL_HISTORY_REVISION_CONTRACT_V9,
		MODEL_HISTORY_REVISION_CONTRACT_V10,
		MODEL_HISTORY_REVISION_CONTRACT,
	]
		.map((contract) => `${contract}\n${renderModelHistoryContractSql(dialect, contract)}`)
		.join("\n");
	if (dialect !== "sqlite") return contracts;
	const reinstall = renderModelHistoryReinstallSql(dialect);
	const reinstallV3 = renderModelHistoryReinstallSqlV3(dialect);
	const reinstallV4 = renderModelHistoryReinstallSqlV4(dialect);
	const reinstallV5 = renderModelHistoryReinstallSqlV5(dialect);
	const reinstallV6 = renderModelHistoryReinstallSqlV6(dialect);
	const reinstallV7 = renderModelHistoryReinstallSqlV7(dialect);
	const reinstallV8 = renderModelHistoryReinstallSqlV8(dialect);
	return `${contracts}\nreinstall\n${reinstall.before}\n${reinstall.after}\nreinstall-v3\n${reinstallV3.before}\n${reinstallV3.after}\nreinstall-v4\n${reinstallV4.before}\n${reinstallV4.after}\nreinstall-v5\n${reinstallV5.before}\n${reinstallV5.after}\nreinstall-v6\n${reinstallV6.before}\n${reinstallV6.after}\nreinstall-v7\n${reinstallV7.before}\n${reinstallV7.after}\nreinstall-v8\n${reinstallV8.before}\n${reinstallV8.after}`;
}

/** Byte-exact allowlist, not a CREATE TRIGGER grammar relaxation. The ordinary SQL
 * parser must still reject unknown DDL, extra statements, and altered trigger bodies. */
export function splitGeneratedModelHistoryTriggers(sql: string, suffix: string) {
	if (!suffix) return { schemaSql: sql, triggerSql: "" };
	if (!sql.endsWith(suffix))
		throw new Error("Missing or noncanonical generated model-history trigger suffix");
	return { schemaSql: sql.slice(0, -suffix.length), triggerSql: suffix };
}

export function appendGeneratedModelHistoryTriggers(sql: string, suffix: string): string {
	if (!suffix || sql.endsWith(suffix)) return sql;
	return `${sql.trimEnd()}${suffix}`;
}

export {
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
	MODEL_HISTORY_REVISION_CONTRACT_V10,
	renderModelHistoryRevisionSql,
	renderModelHistoryRevisionSqlV1,
	renderModelHistoryRevisionSqlV2,
	renderModelHistoryRevisionSqlV3,
	renderModelHistoryRevisionSqlV4,
	renderModelHistoryRevisionSqlV5,
	renderModelHistoryRevisionSqlV6,
	renderModelHistoryRevisionSqlV7,
	renderModelHistoryRevisionSqlV8,
	renderModelHistoryRevisionSqlV9,
	renderModelHistoryRevisionSqlV10,
};
