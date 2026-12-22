import type { MigrationDialect } from "./generated-model-history-triggers";
import { narratorRetirementStatements } from "./narrator-counter-retirement";

type Snapshot = { tables?: unknown };

/** Before the owner FK is added, a deleted user can still be recorded on a detached
 * artifact. Clear only dangling IDs, never the creator, delivery, or its grants. */
export function addsArtifactOwnerFk(
	before: Snapshot,
	after: Snapshot,
	dialect: MigrationDialect,
): boolean {
	type Table = { columns?: Record<string, unknown>; foreignKeys?: Record<string, unknown> };
	const table = dialect === "postgres" ? "public.artifacts" : "artifacts";
	const artifact = (snapshot: Snapshot) =>
		(snapshot.tables as Record<string, Table> | undefined)?.[table];
	const fk = "artifacts_owner_user_id_users_id_fk";
	const previous = artifact(before);
	return (
		!!previous?.columns?.owner_user_id &&
		!previous.foreignKeys?.[fk] &&
		!!artifact(after)?.foreignKeys?.[fk]
	);
}

/** Exact SQL accepted by the SQLite finalizer, also generated before publishing PG receipts. */
export function migrationBackfillPrefix(
	before: Snapshot,
	after: Snapshot,
	dialect: MigrationDialect,
): string {
	const statements = narratorRetirementStatements(before, after, dialect);
	if (addsArtifactOwnerFk(before, after, dialect)) {
		statements.push(
			`UPDATE artifacts SET owner_user_id = NULL WHERE owner_user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users WHERE users.id = artifacts.owner_user_id);`,
		);
	}
	return statements.map((statement) => `${statement}\n--> statement-breakpoint\n`).join("");
}

/** Put the backfill in front of a freshly generated migration (idempotent). */
export function prependMigrationBackfills(
	sql: string,
	before: Snapshot,
	after: Snapshot,
	dialect: MigrationDialect,
): string {
	const prefix = migrationBackfillPrefix(before, after, dialect);
	return !prefix || sql.startsWith(prefix) ? sql : `${prefix}${sql}`;
}
