/**
 * The backfill that has to run before the `narrators` counter columns are dropped.
 *
 * `next_seq`, `message_version` and `message_count` moved to nullable `narrator_runtime`
 * columns (NULL: the `narrators` column is still current). Before the `narrators` columns go,
 * every NULL or missing side value takes the legacy one, so nothing a reader saw is lost. A side
 * value that already moved is kept. A narrator with no side row gets one, seeded with its legacy
 * model-history revision as the v6 triggers would seed it.
 *
 * Drizzle emits schema DDL only, so the generators put this statement in front of the generated
 * migration (SQLite and PostgreSQL) and the SQLite finalizer accepts it there, byte for byte,
 * and nowhere else. A transition that drops the columns without it is refused.
 */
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

/** The statement plus its breakpoint, as it stands at the start of a migration file. */
export function narratorCounterRetirementPrefix(
	before: Snapshot,
	after: Snapshot,
	dialect: MigrationDialect,
): string {
	const statement = narratorCounterRetirementSql(before, after, dialect);
	return statement ? `${statement}\n--> statement-breakpoint\n` : "";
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
