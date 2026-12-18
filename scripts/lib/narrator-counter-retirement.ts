/**
 * The backfills that have to run before the `narrators` counter columns are dropped.
 *
 * `next_seq`, `message_version` and `message_count` moved to nullable `narrator_runtime`
 * columns (NULL: the `narrators` column is still current). Before the `narrators` columns go,
 * every NULL or missing side value takes the legacy one, so nothing a reader saw is lost. A side
 * value that already moved is kept. A narrator with no side row gets one, seeded with its legacy
 * model-history revision as the v6 triggers would seed it.
 *
 * `model_history_revision` followed with model-history contract v7: the v6 triggers already
 * write it to `narrator_runtime`, so before the legacy column goes every narrator whose side row
 * is still missing gets one with the legacy value (a side row that exists is the current value,
 * and a missing one reads 0 from v7 on). SQLite also drops the v6 triggers first: they name the
 * column, and SQLite refuses to drop a column a trigger names. The generated v7 install, at the
 * end of the same migration, puts the triggers back.
 *
 * `narrator_tool_calls.output_json` followed with model-history contract v9: tool results moved
 * to `narrator_tool_outputs` (contract v8, and a background job on SQLite), so before the legacy
 * column goes every result still on it gets a side row (a side row that exists is what readers
 * see, so it is kept), and every legacy cleared-output marker sets `output_cleared` (readers
 * probed the legacy column for it until v9). Both dialects drop the v8 triggers first: they name
 * the column (PostgreSQL ties `UPDATE OF output_json` triggers to it); SQLite drops every older
 * contract's too, since a hash hole can replay one in the same batch. The generated v9
 * install, at the end of the same migration, puts the triggers back.
 *
 * Drizzle emits schema DDL only, so the generators put these statements in front of the
 * generated migration (SQLite and PostgreSQL) and the SQLite finalizer accepts them there, byte
 * for byte, and nowhere else. A transition that drops the columns without them is refused.
 */
import {
	MODEL_HISTORY_V8_PG_TRIGGERS,
	renderModelHistoryReinstallSqlV6,
	supersededModelHistorySqliteTriggers,
} from "../../server/services/agent-runtime/model-history-revision-sql";
import type { MigrationDialect } from "./generated-model-history-triggers";

type Snapshot = { tables?: unknown };

export const RETIRED_NARRATOR_COUNTERS = ["next_seq", "message_version", "message_count"] as const;

function hasColumn(snapshot: Snapshot, dialect: MigrationDialect, table: string, column: string) {
	if (!snapshot.tables || typeof snapshot.tables !== "object") return false;
	const tables = snapshot.tables as Record<string, { columns?: Record<string, unknown> }>;
	const columns = tables[dialect === "postgres" ? `public.${table}` : table]?.columns;
	return !!columns && Object.hasOwn(columns, column);
}

const SQLITE_BACKFILL = `INSERT INTO \`narrator_runtime\` (\`narrator_id\`, \`model_history_revision\`, \`next_seq\`, \`message_version\`, \`message_count\`) SELECT \`id\`, \`model_history_revision\`, \`next_seq\`, \`message_version\`, COALESCE(\`message_count\`, 0) FROM \`narrators\` WHERE true ON CONFLICT (\`narrator_id\`) DO UPDATE SET \`next_seq\` = COALESCE(\`narrator_runtime\`.\`next_seq\`, excluded.\`next_seq\`), \`message_version\` = COALESCE(\`narrator_runtime\`.\`message_version\`, excluded.\`message_version\`), \`message_count\` = COALESCE(\`narrator_runtime\`.\`message_count\`, excluded.\`message_count\`);`;

const POSTGRES_BACKFILL = `INSERT INTO "narrator_runtime" ("narrator_id", "model_history_revision", "next_seq", "message_version", "message_count") SELECT "id", "model_history_revision", "next_seq", "message_version", COALESCE("message_count", 0) FROM "narrators" ON CONFLICT ("narrator_id") DO UPDATE SET "next_seq" = COALESCE("narrator_runtime"."next_seq", EXCLUDED."next_seq"), "message_version" = COALESCE("narrator_runtime"."message_version", EXCLUDED."message_version"), "message_count" = COALESCE("narrator_runtime"."message_count", EXCLUDED."message_count");`;

const SQLITE_REVISION_BACKFILL = `INSERT INTO \`narrator_runtime\` (\`narrator_id\`, \`model_history_revision\`) SELECT \`id\`, \`model_history_revision\` FROM \`narrators\` WHERE \`model_history_revision\` <> 0 ON CONFLICT (\`narrator_id\`) DO NOTHING;`;

const POSTGRES_REVISION_BACKFILL = `INSERT INTO "narrator_runtime" ("narrator_id", "model_history_revision") SELECT "id", "model_history_revision" FROM "narrators" WHERE "model_history_revision" <> 0 ON CONFLICT ("narrator_id") DO NOTHING;`;

/**
 * Frozen with the published migration that drops `narrator_tool_calls.output_json` (SQLite 0285,
 * PG 0102): the cleared-marker probe spelled out so a later change to the reader's probe
 * (`legacyClearedToolOutputSql()`) cannot change the migration's bytes. SQLite gets a `CASE`
 * because it evaluates both sides of a scalar `AND`, so an `AND` guard would still read every
 * large result; PostgreSQL stops at the false length check.
 */
const POSTGRES_LEGACY_CLEARED_PROBE = `coalesce((octet_length(output_json) <= 512 AND (substr(CAST(output_json AS TEXT), 1, 512) LIKE '{"!_text":"[Tool details cleared]","!_payloadClearedAt":"%' ESCAPE '!' OR substr(CAST(output_json AS TEXT), 1, 512) LIKE '{"!_payloadClearedAt":"%","!_text":"[Tool details cleared]"}' ESCAPE '!')), FALSE)`;
const SQLITE_LEGACY_CLEARED_PROBE = `CASE WHEN octet_length(output_json) <= 512 THEN coalesce((substr(CAST(output_json AS TEXT), 1, 512) LIKE '{"!_text":"[Tool details cleared]","!_payloadClearedAt":"%' ESCAPE '!' OR substr(CAST(output_json AS TEXT), 1, 512) LIKE '{"!_payloadClearedAt":"%","!_text":"[Tool details cleared]"}' ESCAPE '!'), FALSE) ELSE FALSE END`;

const SQLITE_TOOL_OUTPUT_COPY = `INSERT INTO \`narrator_tool_outputs\` (\`tool_call_id\`, \`output_json\`) SELECT \`id\`, \`output_json\` FROM \`narrator_tool_calls\` WHERE \`output_json\` IS NOT NULL ON CONFLICT (\`tool_call_id\`) DO NOTHING;`;
const POSTGRES_TOOL_OUTPUT_COPY = `INSERT INTO "narrator_tool_outputs" ("tool_call_id", "output_json") SELECT "id", "output_json" FROM "narrator_tool_calls" WHERE "output_json" IS NOT NULL ON CONFLICT ("tool_call_id") DO NOTHING;`;
const toolOutputCleared = (dialect: MigrationDialect) =>
	`UPDATE narrator_tool_calls SET output_cleared = TRUE WHERE output_cleared = FALSE AND output_json IS NOT NULL AND ${dialect === "postgres" ? POSTGRES_LEGACY_CLEARED_PROBE : SQLITE_LEGACY_CLEARED_PROBE};`;

function retiresToolOutput(before: Snapshot, after: Snapshot, dialect: MigrationDialect) {
	return (
		hasColumn(before, dialect, "narrator_tool_calls", "output_json") &&
		!hasColumn(after, dialect, "narrator_tool_calls", "output_json")
	);
}

/**
 * The statements that retire `narrator_tool_calls.output_json`, or undefined when the transition
 * keeps it. Only accepted while `narrator_tool_outputs` (where the v8 writers already write) is
 * there before and after, and the ledger keeps `output_cleared`.
 */
export function toolOutputRetirementStatements(
	before: Snapshot,
	after: Snapshot,
	dialect: MigrationDialect,
): string[] | undefined {
	if (!retiresToolOutput(before, after, dialect)) return undefined;
	if (
		!["tool_call_id", "output_json"].every(
			(column) =>
				hasColumn(before, dialect, "narrator_tool_outputs", column) &&
				hasColumn(after, dialect, "narrator_tool_outputs", column),
		) ||
		!hasColumn(before, dialect, "narrator_tool_calls", "output_cleared") ||
		!hasColumn(after, dialect, "narrator_tool_calls", "output_cleared")
	)
		throw new Error(
			"narrator_tool_calls.output_json is dropped only once narrator_tool_outputs carries the results",
		);
	const drops =
		dialect === "postgres"
			? MODEL_HISTORY_V8_PG_TRIGGERS.flatMap(([trigger, table]) => [
					`DROP TRIGGER IF EXISTS ${trigger} ON ${table};`,
					`DROP FUNCTION IF EXISTS ${trigger}();`,
				])
			: // Every superseded contract, not only v8: a hash hole can replay an older install
				// (v6 from 0279, v7 from 0282) on a v8 database in the same batch, and its triggers
				// name the column too (and v6's the retired narrators revision).
				supersededModelHistorySqliteTriggers(9).map(
					(trigger) => `DROP TRIGGER IF EXISTS ${trigger};`,
				);
	return [
		...drops,
		dialect === "postgres" ? POSTGRES_TOOL_OUTPUT_COPY : SQLITE_TOOL_OUTPUT_COPY,
		toolOutputCleared(dialect),
	];
}

function retiresRevision(before: Snapshot, after: Snapshot, dialect: MigrationDialect) {
	return (
		hasColumn(before, dialect, "narrators", "model_history_revision") &&
		!hasColumn(after, dialect, "narrators", "model_history_revision")
	);
}

/**
 * The statements that retire `narrators.model_history_revision`, or undefined when the
 * transition keeps it. Only a transition that keeps `narrator_runtime.model_history_revision`
 * (where the v6 triggers already write) is accepted, and only once the counter columns are gone
 * from `narrators`: their backfill seeds new side rows from the legacy revision.
 */
export function narratorRevisionRetirementStatements(
	before: Snapshot,
	after: Snapshot,
	dialect: MigrationDialect,
): string[] | undefined {
	if (!retiresRevision(before, after, dialect)) return undefined;
	if (RETIRED_NARRATOR_COUNTERS.some((column) => hasColumn(before, dialect, "narrators", column)))
		throw new Error(
			"narrators.model_history_revision is dropped only after the narrators counter columns",
		);
	if (
		!hasColumn(before, dialect, "narrator_runtime", "model_history_revision") ||
		!hasColumn(after, dialect, "narrator_runtime", "model_history_revision")
	)
		throw new Error(
			"narrators.model_history_revision is dropped only once narrator_runtime carries it",
		);
	if (dialect === "postgres") return [POSTGRES_REVISION_BACKFILL];
	return [
		SQLITE_REVISION_BACKFILL,
		...renderModelHistoryReinstallSqlV6("sqlite").before.split("\n--> statement-breakpoint\n"),
	];
}

/**
 * The backfill statement a transition needs, or undefined when it drops none of the counters.
 * Only the exact retirement is accepted: all three columns at once, while `narrator_runtime`
 * carries them (before and after) and `narrators` still has the revision seed.
 */
export function narratorCounterRetirementSql(
	before: Snapshot,
	after: Snapshot,
	dialect: MigrationDialect,
): string | undefined {
	const dropped = RETIRED_NARRATOR_COUNTERS.filter(
		(column) =>
			hasColumn(before, dialect, "narrators", column) &&
			!hasColumn(after, dialect, "narrators", column),
	);
	if (dropped.length === 0) return undefined;
	if (
		dropped.length !== RETIRED_NARRATOR_COUNTERS.length ||
		!hasColumn(before, dialect, "narrators", "model_history_revision") ||
		!RETIRED_NARRATOR_COUNTERS.every(
			(column) =>
				hasColumn(before, dialect, "narrator_runtime", column) &&
				hasColumn(after, dialect, "narrator_runtime", column),
		)
	)
		throw new Error(
			"The narrators counter columns are dropped together, once narrator_runtime carries them",
		);
	return dialect === "postgres" ? POSTGRES_BACKFILL : SQLITE_BACKFILL;
}

/** Every retirement statement a transition needs, in order (none: an empty list). */
export function narratorRetirementStatements(
	before: Snapshot,
	after: Snapshot,
	dialect: MigrationDialect,
): string[] {
	const counters = narratorCounterRetirementSql(before, after, dialect);
	if (counters && retiresRevision(before, after, dialect))
		throw new Error(
			"Drop the narrators counter columns and model_history_revision in separate migrations",
		);
	const toolOutput = toolOutputRetirementStatements(before, after, dialect);
	if (toolOutput && (counters || retiresRevision(before, after, dialect)))
		throw new Error(
			"Drop narrator_tool_calls.output_json and the narrators columns in separate migrations",
		);
	if (toolOutput) return toolOutput;
	return counters
		? [counters]
		: (narratorRevisionRetirementStatements(before, after, dialect) ?? []);
}

/** The statements plus their breakpoints, as they stand at the start of a migration file. */
export function narratorCounterRetirementPrefix(
	before: Snapshot,
	after: Snapshot,
	dialect: MigrationDialect,
): string {
	return narratorRetirementStatements(before, after, dialect)
		.map((statement) => `${statement}\n--> statement-breakpoint\n`)
		.join("");
}

/** Put the backfill in front of a freshly generated migration (idempotent). */
export function prependNarratorCounterRetirement(
	sql: string,
	before: Snapshot,
	after: Snapshot,
	dialect: MigrationDialect,
): string {
	const prefix = narratorCounterRetirementPrefix(before, after, dialect);
	return !prefix || sql.startsWith(prefix) ? sql : `${prefix}${sql}`;
}
