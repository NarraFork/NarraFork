import { describe, expect, test } from "bun:test";
import {
	checkParity,
	loadManifest,
	loadSource,
	normalizeCoverage,
	normalizeSqlExpression,
	PARITY_MUTATIONS,
	type RawColumn,
	type RawCoverage,
	validateCoverage,
} from "../../check-postgres-schema-parity";

/**
 * A minimal two-table coverage in the generator's own shape. Isolated fixtures keep every rule
 * provable on its own, so a rule stays tested even if the real schema stops exercising it.
 */
function fixture(): RawCoverage {
	return {
		tableCount: 2,
		columnCount: 4,
		tables: [
			{
				exportName: "users",
				name: "users",
				columns: [
					{
						property: "id",
						name: "id",
						kind: "text",
						pgType: "text",
						notNull: true,
						primary: true,
						unique: false,
					},
					{
						property: "email",
						name: "email",
						kind: "text",
						pgType: "text",
						notNull: true,
						primary: false,
						unique: false,
					},
				],
				indexes: [
					{
						name: "idx_users_email",
						columns: ["email"],
						unique: true,
						emitAsUniqueConstraint: true,
					},
				],
				checks: [],
				checkDefinitions: [],
				foreignKeys: [],
				uniqueConstraints: [],
				primaryKeys: [],
			},
			{
				exportName: "posts",
				name: "posts",
				columns: [
					{
						property: "id",
						name: "id",
						kind: "text",
						pgType: "text",
						notNull: true,
						primary: true,
						unique: false,
					},
					{
						property: "authorEmail",
						name: "author_email",
						kind: "text",
						pgType: "text",
						notNull: false,
						primary: false,
						unique: false,
						references: {
							table: "users",
							column: "email",
							onDelete: "cascade",
							constraintName: "posts_author_email_users_email_fk",
						},
						emitAsTableConstraint: false,
					},
				],
				indexes: [],
				checks: [],
				checkDefinitions: [],
				foreignKeys: [],
				uniqueConstraints: [],
				primaryKeys: [],
			},
		],
	};
}
/** Apply a mutation to the target side only; the source stays the untouched fixture. */
function mutate(apply: (target: RawCoverage) => void): string[] {
	const target = fixture();
	apply(target);
	return validateCoverage(fixture(), target);
}
const jsonColumn = (defaultExpression: string): RawColumn => ({
	property: "tags",
	name: "tags",
	kind: "text",
	mode: "json",
	pgType: "text",
	notNull: true,
	primary: false,
	unique: false,
	defaultValue: "[]",
	defaultExpression,
});

describe("parity fixture baseline", () => {
	test("an unmutated fixture compares clean", () => {
		expect(validateCoverage(fixture(), fixture())).toEqual([]);
	});
});

describe("table primary key parity", () => {
	const compositeFixture = () => {
		const source = fixture();
		source.tables[1].columns[0].primary = false;
		source.tables[1].primaryKeys = [{ name: "posts_scope_pk", columns: ["authorEmail", "id"] }];
		return source;
	};

	test("compares table-level PKs without requiring inline column primary flags", () => {
		const source = compositeFixture();
		expect(validateCoverage(source, structuredClone(source))).toEqual([]);
	});

	test.each(["name", "order", "wrong column", "missing key", "extra key"])(
		"detects %s drift",
		(change) => {
			const source = compositeFixture();
			const target = structuredClone(source);
			const table = target.tables[1];
			switch (change) {
				case "name":
					table.primaryKeys[0].name = "renamed_pk";
					break;
				case "order":
					table.primaryKeys[0].columns.reverse();
					break;
				case "wrong column":
					table.primaryKeys[0].columns = ["id"];
					break;
				case "missing key":
					table.primaryKeys = [];
					break;
				case "extra key":
					table.primaryKeys.push({ name: "extra_pk", columns: ["id"] });
					break;
			}
			expect(validateCoverage(source, target).join("\n")).toContain("primary key");
		},
	);

	test("retains inline column primary flag comparison", () => {
		const source = compositeFixture();
		const target = structuredClone(source);
		target.tables[1].columns[0].primary = true;
		expect(validateCoverage(source, target)).toContain("column mismatch posts.id");
	});
});

describe("constant expression index parity", () => {
	const expressionFixture = () => {
		const source = fixture();
		source.tables[1].indexes.push({
			name: "singleton",
			columns: [],
			expression: "1",
			unique: true,
			predicate: '"author_email" IS NOT NULL',
		});
		return source;
	};
	test("an exact constant expression retains a distinct structural signature", () => {
		const source = expressionFixture();
		expect(validateCoverage(source, structuredClone(source))).toEqual([]);
		expect(
			normalizeCoverage(source, "test").coverage.tables.find((table) => table.name === "posts")
				?.indexes[0].expression,
		).toBe("1");
	});
	test.each(["2", "1+0", "(1)", "lower(id)", "", "true"])(
		"rejects unknown expression %s even on both sides",
		(expression) => {
			const source = expressionFixture();
			source.tables[1].indexes[0].expression = expression;
			expect(validateCoverage(source, structuredClone(source)).join(" ")).toContain(
				"unsupported index expression",
			);
		},
	);
	test("removal or replacement with a column is a mismatch", () => {
		const source = expressionFixture();
		for (const columns of [[], ["id"]]) {
			const target = structuredClone(source);
			delete target.tables[1].indexes[0].expression;
			target.tables[1].indexes[0].columns = columns;
			expect(validateCoverage(source, target).length).toBeGreaterThan(0);
		}
	});
	test("mixed terms, unknown fields and promotion to a unique constraint fail closed", () => {
		for (const extras of [
			{ columns: ["id"] },
			{ unexpectedExpression: "1" },
			{ emitAsUniqueConstraint: true },
		]) {
			const source = expressionFixture();
			Object.assign(source.tables[1].indexes[0], extras);
			expect(validateCoverage(source, structuredClone(source)).length).toBeGreaterThan(0);
		}
	});
	test("a constant expression cannot cover a referenced column", () => {
		const source = fixture();
		source.tables[0].indexes[0] = {
			name: "idx_users_email",
			columns: [],
			expression: "1",
			unique: true,
		};
		expect(validateCoverage(source, structuredClone(source)).join(" ")).toContain(
			"no unique constraint",
		);
	});
});

describe("foreign key constraint names", () => {
	test("a renamed column-level constraint fails", () => {
		const errors = mutate((target) => {
			const column = target.tables[1].columns[1];
			if (column.references) column.references.constraintName = "zzz_posts_author_email";
		});
		expect(errors.join("\n")).toContain("does not match derived");
	});

	test("a renamed table-level constraint fails", () => {
		const source = fixture();
		source.tables[1].foreignKeys = [
			{
				name: "fk_posts_author",
				columns: ["authorEmail"],
				references: [{ table: "users", column: "email", constraintName: "fk_posts_author" }],
			},
		];
		const target = structuredClone(source);
		target.tables[1].foreignKeys[0].name = "zzz_fk_posts_author";
		for (const reference of target.tables[1].foreignKeys[0].references)
			reference.constraintName = "zzz_fk_posts_author";
		expect(validateCoverage(source, target).join("\n")).toContain("foreign key");
	});

	// PostgreSQL truncates at NAMEDATALEN-1 rather than rejecting, so an over-long name silently
	// becomes a different constraint than the one declared.
	test("a name over 63 bytes fails", () => {
		const errors = mutate((target) => {
			const column = target.tables[1].columns[1];
			if (column.references) column.references.constraintName = "x".repeat(64);
		});
		expect(errors.join("\n")).toContain("exceeds 63 bytes");
	});

	test("a name of exactly 63 bytes is accepted when it is the derived name", () => {
		const source = fixture();
		const table = source.tables[1];
		// Pad the column name so the derived constraint name lands exactly on the limit.
		const derived = (columnName: string) => `posts_${columnName}_users_email_fk`;
		let columnName = "author_email";
		while (Buffer.byteLength(derived(columnName)) < 63) columnName += "x";
		expect(Buffer.byteLength(derived(columnName))).toBe(63);
		table.columns[1].name = columnName;
		const reference = table.columns[1].references;
		if (reference) reference.constraintName = derived(columnName);
		expect(validateCoverage(source, structuredClone(source))).toEqual([]);
	});

	test("multi-byte names are measured in bytes, not characters", () => {
		const errors = mutate((target) => {
			const column = target.tables[1].columns[1];
			// 32 three-byte characters is 96 bytes but only 32 characters.
			if (column.references) column.references.constraintName = "名".repeat(32);
		});
		expect(errors.join("\n")).toContain("exceeds 63 bytes");
	});

	test("two constraints sharing one effective name fail as a collision", () => {
		const source = fixture();
		source.tables[1].columns.push({
			property: "editorEmail",
			name: "editor_email",
			kind: "text",
			pgType: "text",
			notNull: false,
			primary: false,
			unique: false,
			references: {
				table: "users",
				column: "email",
				constraintName: "posts_editor_email_users_email_fk",
			},
			emitAsTableConstraint: false,
		});
		source.columnCount = 5;
		const target = structuredClone(source);
		const clash = target.tables[1].columns[2].references;
		if (clash) clash.constraintName = "posts_author_email_users_email_fk";
		expect(validateCoverage(source, target).join("\n")).toContain("collision");
	});

	test("a retargeted reference fails even when its name is left intact", () => {
		const errors = mutate((target) => {
			const column = target.tables[1].columns[1];
			if (column.references) column.references.table = "posts";
		});
		expect(errors.length).toBeGreaterThan(0);
	});

	test("a dropped referential action fails", () => {
		const errors = mutate((target) => {
			const column = target.tables[1].columns[1];
			if (column.references) delete column.references.onDelete;
		});
		expect(errors.join("\n")).toContain("foreign key");
	});

	test("referential action case is treated as formatting", () => {
		const target = fixture();
		const column = target.tables[1].columns[1];
		if (column.references) column.references.onDelete = "CASCADE";
		expect(validateCoverage(fixture(), target)).toEqual([]);
	});
});

describe("foreign key emission shape", () => {
	// A column-level .references() cannot carry a name, so a shortened name has to be emitted as
	// a table-level constraint or PostgreSQL derives the unshortened name again.
	test("a shortened name must set emitAsTableConstraint", () => {
		const source = fixture();
		const column = source.tables[1].columns[1];
		column.name = `author_email_${"x".repeat(60)}`;
		if (column.references) {
			column.references.constraintName = `posts_${column.name}_users_email_fk`.slice(0, 20);
			column.emitAsTableConstraint = true;
		}
		const target = structuredClone(source);
		delete target.tables[1].columns[1].emitAsTableConstraint;
		expect(validateCoverage(source, target).join("\n")).toContain("emitAsTableConstraint");
	});

	test("a short name must not claim emitAsTableConstraint", () => {
		const errors = mutate((target) => {
			target.tables[1].columns[1].emitAsTableConstraint = true;
		});
		expect(errors.join("\n")).toContain("emitAsTableConstraint must be false");
	});

	// Drizzle Kit emits CREATE INDEX after ALTER TABLE ADD CONSTRAINT, so a unique index backing
	// a foreign key must become a table unique constraint or the constraint fails to apply.
	test("dropping emitAsUniqueConstraint on a covering index fails", () => {
		const errors = mutate((target) => {
			delete target.tables[0].indexes[0].emitAsUniqueConstraint;
		});
		expect(errors.join("\n")).toContain("emitAsUniqueConstraint");
	});

	test("an index nobody references does not need the flag", () => {
		const source = fixture();
		source.tables[1].columns[1].references = undefined;
		source.tables[1].columns[1].emitAsTableConstraint = undefined;
		delete source.tables[0].indexes[0].emitAsUniqueConstraint;
		expect(normalizeCoverage(source, "source").errors).toEqual([]);
	});

	test("a partial unique index cannot be promoted to a constraint", () => {
		const source = fixture();
		source.tables[0].indexes[0].predicate = '"email" IS NOT NULL';
		expect(normalizeCoverage(source, "source").errors.join("\n")).toContain(
			"requires an unconditional unique index",
		);
	});

	test("a foreign key target with no unique constraint at all fails", () => {
		const source = fixture();
		source.tables[0].indexes = [];
		expect(normalizeCoverage(source, "source").errors.join("\n")).toContain("no unique constraint");
	});
});

describe("json column defaults", () => {
	test("an encoded text literal through sql.raw is accepted", () => {
		const source = fixture();
		source.tables[0].columns.push(jsonColumn(`sql.raw("'[]'::text")`));
		source.columnCount = 5;
		expect(normalizeCoverage(source, "source").errors).toEqual([]);
	});

	for (const [label, expression] of [
		["a bare JS array", "[]"],
		["a bare JS object", "{}"],
		["an unquoted literal", `sql.raw("[]")`],
		["a literal without the text cast", `sql.raw("'[]'")`],
		["a JS value wrapped in sql.raw's place", `["a"]`],
	] as const) {
		test(`${label} default fails`, () => {
			const source = fixture();
			source.tables[0].columns.push(jsonColumn(expression));
			source.columnCount = 5;
			expect(normalizeCoverage(source, "source").errors.join("\n")).toContain(
				"json default must be an encoded text literal",
			);
		});
	}

	test("a double-encoded default fails", () => {
		const source = fixture();
		source.tables[0].columns.push(jsonColumn(`sql.raw("'\\"[]\\"'::text")`));
		source.columnCount = 5;
		expect(normalizeCoverage(source, "source").errors.join("\n")).toContain("exactly once");
	});

	test("a literal that does not encode the declared default fails", () => {
		const source = fixture();
		source.tables[0].columns.push(jsonColumn(`sql.raw("'[1]'::text")`));
		source.columnCount = 5;
		expect(normalizeCoverage(source, "source").errors.join("\n")).toContain("exactly once");
	});

	test("an embedded quote must stay doubled inside the literal", () => {
		const source = fixture();
		const column = jsonColumn(`sql.raw("'[\\"it''s\\"]'::text")`);
		column.defaultValue = `["it's"]`;
		source.tables[0].columns.push(column);
		source.columnCount = 5;
		expect(normalizeCoverage(source, "source").errors).toEqual([]);
	});

	test("a non-json column keeps its plain default", () => {
		const source = fixture();
		source.tables[0].columns[1].defaultExpression = '"anonymous@example.com"';
		expect(normalizeCoverage(source, "source").errors).toEqual([]);
	});
});

describe("normalisation stays semantic", () => {
	test("collapses whitespace between tokens", () => {
		expect(normalizeSqlExpression('  "a"   =\n\t1  ')).toBe('"a" = 1');
	});
	test("preserves whitespace and case inside literals", () => {
		expect(normalizeSqlExpression("'a  b'")).toBe("'a  b'");
		expect(normalizeSqlExpression("'active'")).not.toBe(normalizeSqlExpression("'ACTIVE'"));
	});
	test("preserves whitespace inside quoted identifiers", () => {
		expect(normalizeSqlExpression('"a  b"')).toBe('"a  b"');
	});
	test("does not strip parentheses", () => {
		expect(normalizeSqlExpression("(a) AND (b)")).toBe("(a) AND (b)");
	});
	test("a default differing only in case still fails parity", () => {
		const source = fixture();
		source.tables[0].columns[1].defaultExpression = "'active'";
		const target = structuredClone(source);
		target.tables[0].columns[1].defaultExpression = "'ACTIVE'";
		expect(validateCoverage(source, target).length).toBeGreaterThan(0);
	});
	test("a default differing only in whitespace passes", () => {
		const source = fixture();
		source.tables[0].columns[1].defaultExpression = "coalesce(a,  b)";
		const target = structuredClone(source);
		target.tables[0].columns[1].defaultExpression = "coalesce(a, b)";
		expect(validateCoverage(source, target)).toEqual([]);
	});
});

describe("field coverage", () => {
	// A generator field no signature mentions is exactly how the earlier checker went blind.
	test("an unhandled column field fails instead of being ignored", () => {
		const errors = mutate((target) => {
			(target.tables[0].columns[0] as Record<string, unknown>).sneaky = true;
		});
		expect(errors.join("\n")).toContain('unhandled schema field "sneaky"');
	});
	test("an unhandled index field fails", () => {
		const errors = mutate((target) => {
			(target.tables[0].indexes[0] as Record<string, unknown>).sneaky = true;
		});
		expect(errors.join("\n")).toContain('unhandled schema field "sneaky"');
	});
	test("an unhandled table field fails", () => {
		const errors = mutate((target) => {
			(target.tables[0] as Record<string, unknown>).sneaky = true;
		});
		expect(errors.join("\n")).toContain('unhandled schema field "sneaky"');
	});
	test("declared counts must match the tables actually present", () => {
		const errors = mutate((target) => {
			target.columnCount = 99;
		});
		expect(errors.join("\n")).toContain("columnCount");
	});
});

describe("real schema parity", () => {
	const source = loadSource();
	const target = loadManifest();

	test("the committed manifest matches the generated schema", () => {
		expect(validateCoverage(source, target)).toEqual([]);
	});

	test("covers 165 tables and 2082 columns", () => {
		expect(target.tables.length).toBe(165);
		// 1714 SQLite-derived columns include disk_outcome and the two editor recovery columns,
		// plus the three PG-only insert_seq identity columns.
		// The numeric context stats replace the 5-column page cache with pins (3) and stats (4).
		// Block storage (P1) adds 45: narrator_blocks (19), narrator_block_assets (3),
		// narrator_block_sync_queue (1), narrator_text_snapshots (4), narrator_turns (10), six
		// envelope columns and two ledger columns. The P2 backfill adds narrator_block_backfill (6)
		// and narrator_block_diagnostics (4).
		// Bot narrators add chat_messages.sender_narrator_id and reply_to_sender_narrator_id (2).
		// Retiring the narrative line drops six tables (102 columns) and 19 columns elsewhere; the
		// project index adds narrator_project_links (7) and projects.root_key. auth_sessions adds 8.
		// The block sync's cost bookkeeping adds narrator_block_index_queue (2),
		// narrator_blocks.ledger_revision and narrator_messages.blocks_content_hash.
		// Historical token recalculation adds api_requests.token_accounting_version (1).
		// Outline storage adds seven tables (67): outline_spaces (8), outline_blocks (14),
		// outline_block_versions (13), outline_links (8), outline_commits (12),
		// outline_live_updates (7) and outline_view_state (5).
		// Account-scoped Git identity entry visibility adds two user_preferences columns.
		// Native media adds narrator_buffered_messages.media_json.
		// Outline tasks (P2) add outline_task_claims (9), outline_blocks.in_process,
		// outline_spaces.in_process_ready and outline_spaces.in_process_epoch.
		// ModelTrace cabins add narrators.hidden_from_lists and narrators.modeltrace_key (2).
		// The outline task source (P2) adds narrators.task_backend.
		// Locks and pending confirmation (P2) add outline_pending (25).
		// Durable reply language adds narrators.reply_context without a NOT NULL constraint.
		// Questions and the inbox (P2) add outline_questions (12), ask_json on outline_blocks and
		// outline_block_versions, and outline_pending.digest_seen_at.
		// Output-speed timing adds api_requests.decode_ms (1).
		// The line-height rescale adds user_preferences.narrator_line_height_v2_percent (nullable).
		// Sidebar folders add four user_recent_tabs columns and user_recent_tabs_meta.folders_migrated.
		// Reports (outline P2 PR 11) add outline_digests (14), outline_spaces.last_commit_at and the
		// two user_preferences report settings (time zone and time, both nullable).
		// The board's 「新完成」 (outline P2 PR 9b) adds outline_task_seen (4).
		// Per-narrator question reflection adds narrators.question_reflection_override.
		// Submission outcome read receipts add knowledge_submissions.author_read_at (nullable).
		// Per-executor working directories add narrators.workspace_directories (1).
		// Folder Git identities add folder_git_identity_bindings (5) and one user preference.
		// Sidebar archive marks add recent_tab_archive_marks (5).
		// Workspace auto titles add title_source and title_revision (2).
		// Recent-tab directory visibility adds one account-scoped user preference.
		// The outline's default folding adds outline_view_state.expanded_json (nullable).
		// The Dynamic Spec import's state (outline P2 PR 12b2) adds outline_spec_imports (24).
		// Cache hit rate eligibility adds api_requests.cache_usage_reported (nullable).
		// The swallowed-content scan (outline P2 PR 12c) adds outline_spec_loss_findings (21) and
		// outline_spec_loss_scans (6).
		// Account appearance preferences add one bounded JSON text column.
		// Per-user plugin overlay visibility adds user_preferences.hidden_plugin_overlays.
		// Project teams (P1) add project_teams (9), team_work_items (21) and team_work_events (8).
		// Ask-in-passing groups add two nullable narrator links.
		// Watch registrants add background_tasks.principal_json (nullable).
		// Team tabs in the sidebar add user_recent_tabs.project_id (nullable).
		// Addressable alias lookup adds narrators.title_slug and narrators.alias_selector (2).
		// Communication inheritance adds 4 node columns and exact contacts add 8 peer columns.
		// Durable executor-session terminals add terminals.executor_session_id (nullable) and
		// executor_session_cleanups (3).
		// Work item dependencies (D) add team_work_item_dependencies (4).
		// Background Bash on executor sessions adds background_tasks.executor_session_json (nullable).
		// Scheduled-task execution devices add scheduled_tasks.device_id (nullable).
		// Explicit message tasks add six columns without a second completion status.
		// Write-time path locks add team_path_locks (6) and drop team_work_items.exclusive_key.
		// The composer's long-paste threshold adds user_preferences.composer_paste_attachment_chars.
		// Primary-model cached compaction adds narrators.compact_use_primary_model_override.
		// Schema prep adds maintenance_jobs (4), narrators.deleted_at and
		// narrator_tool_calls.output_cleared.
		// The narrator blob split adds narrator_context_blobs (4); the old narrators columns stay
		// (renamed legacy* in TypeScript only).
		// Restart-settled notices add runtime_publication_outbox.passive.
		// The summary move adds narrator_context_blobs.context_summary.
		// The runtime split adds narrator_runtime (2); narrators.model_history_revision stays as the seed.
		// The counters move adds narrator_runtime next_seq, message_version and message_count (3),
		// and retiring them drops the same three columns from narrators.
		// Contract v7 drops narrators.model_history_revision (1): the runtime row carries it alone.
		// Moving results adds narrator_tool_outputs (2) and drops narrator_tool_calls.output_json (1).
		// GenUI adds assignee, assignment version and submission ID to narrator_questions (3).
		// The local worktree retirement journal adds nine columns; no export/import projection.
		// Canvas adds the display and resource IDs on narrator_questions, plus the three tables below.
		// The knowledge file index adds project_knowledge_files (7) and project_knowledge_links (4).
		// Programmatic tool calls add narrators.code_mode_override.
		// The search index file adds narrator_block_index_changes (3; unused on PostgreSQL).
		// Scheduled runs keep their receipt in scheduled_task_runs.result.
		// Scheduled tasks end by themselves with runs_left and ends_on.
		// Per-user file open preferences add user_preferences.file_open_config.
		expect(target.tables.reduce((count, table) => count + table.columns.length, 0)).toBe(2082);
		const artifacts = target.tables.find((table) => table.name === "artifacts");
		expect(artifacts?.columns).toHaveLength(17);
		expect(artifacts?.columns.find((column) => column.property === "ownerUserId")).toMatchObject({
			name: "owner_user_id",
			notNull: false,
			references: { table: "users", column: "id", onDelete: "set null" },
		});
		expect(artifacts?.columns.find((column) => column.property === "kitHash")).toMatchObject({
			name: "kit_hash",
			pgType: "text",
			notNull: false,
		});
		expect(target.tables.find((table) => table.name === "artifact_chunks")?.columns).toHaveLength(
			6,
		);
		expect(target.tables.find((table) => table.name === "artifact_shares")?.columns).toHaveLength(
			9,
		);
		expect(
			target.tables.find((table) => table.name === "narrator_worktree_retirements")?.checks,
		).toContain("ck_worktree_retirement_bytes");
		expect(
			target.tables
				.find((table) => table.name === "user_recent_tabs")
				?.columns.find((column) => column.property === "projectId"),
		).toMatchObject({ name: "project_id", pgType: "text", notNull: false });
		expect(
			target.tables
				.find((table) => table.name === "user_preferences")
				?.columns.find((column) => column.property === "appearancePreferences"),
		).toMatchObject({
			name: "appearance_preferences",
			pgType: "text",
			notNull: true,
			defaultExpression: '"{}"',
		});
		expect(target.tables.find((table) => table.name === "narrators")?.columns).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					property: "askInPassingGroupId",
					name: "ask_in_passing_group_id",
					pgType: "text",
					notNull: false,
				}),
				expect.objectContaining({
					property: "archivedWithNarratorId",
					name: "archived_with_narrator_id",
					pgType: "text",
					notNull: false,
				}),
				expect.objectContaining({
					property: "replyContext",
					name: "reply_context",
					pgType: "text",
					notNull: false,
				}),
				expect.objectContaining({
					property: "hiddenFromLists",
					name: "hidden_from_lists",
					pgType: "boolean",
					notNull: true,
					defaultExpression: "false",
				}),
				expect.objectContaining({
					property: "modeltraceKey",
					name: "modeltrace_key",
					pgType: "text",
					notNull: false,
				}),
			]),
		);
		expect(
			target.tables.find((table) => table.name === "narrator_buffered_messages")?.columns,
		).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					property: "mediaJson",
					name: "media_json",
					pgType: "text",
					notNull: false,
				}),
			]),
		);
		expect(
			target.tables
				.find((table) => table.name === "narrator_context_pins")
				?.columns.map((column) => column.property),
		).toEqual(["generation", "narratorId", "segmentsJson"]);
		expect(
			target.tables
				.find((table) => table.name === "narrator_message_context_stats")
				?.columns.map((column) => column.property),
		).toEqual(["messageId", "role", "parentToolUseId", "segmentsJson"]);
		expect(target.tables.some((table) => table.name === "narrator_context_char_pages")).toBe(false);
		for (const name of ["narrator_drafts", "narrator_messages"]) {
			expect(
				target.tables
					.find((table) => table.name === name)
					?.columns.find((column) => column.property === "composerDocument"),
			).toMatchObject({
				name: "composer_document",
				mode: "json",
				pgType: "text",
				notNull: false,
			});
		}
		expect(
			target.tables
				.find((table) => table.name === "knowledge_injection_events")
				?.columns.find((column) => column.property === "personalEntryId"),
		).toMatchObject({
			name: "personal_entry_id",
			pgType: "text",
			notNull: false,
			references: { table: "knowledgeDrafts", column: "id", onDelete: "cascade" },
		});
		expect(target.tables.some((table) => table.name.startsWith("intelligent_ui_"))).toBe(false);
		expect(
			target.tables
				.find((table) => table.name === "model_history_revision_contracts")
				?.columns.map((column) => column.property),
		).toEqual(["id", "installedVersion"]);
		for (const [tableName, property, name] of [
			["narrator_runtime", "modelHistoryRevision", "model_history_revision"],
			["narrator_messages", "bodyRevision", "body_revision"],
			["narrator_tool_calls", "modelRevision", "model_revision"],
		]) {
			expect(
				target.tables
					.find((table) => table.name === tableName)
					?.columns.find((column) => column.property === property),
			).toMatchObject({ name, pgType: "integer", notNull: true, defaultExpression: "0" });
		}
		// The revision lives on the runtime row alone (contract v7).
		expect(
			target.tables
				.find((table) => table.name === "narrators")
				?.columns.some((column) => column.name === "model_history_revision"),
		).toBe(false);
		expect(
			target.tables
				.find((table) => table.name === "user_git_identities")
				?.columns.map((column) => column.property),
		).toEqual(["id", "userId", "name", "email", "isDefault", "createdAt"]);
		expect(
			target.tables
				.find((table) => table.name === "narrator_git_identity_bindings")
				?.columns.map((column) => column.property),
		).toEqual(["id", "narratorId", "userId", "identityId", "updatedAt"]);
		expect(
			target.tables
				.find((table) => table.name === "background_tasks")
				?.columns.find((column) => column.property === "backgroundKind"),
		).toMatchObject({ name: "background_kind", notNull: true, defaultExpression: '"task"' });
		for (const name of ["narrator_context_blobs", "api_requests"]) {
			expect(
				target.tables
					.find((table) => table.name === name)
					?.columns.map((column) => column.property),
			).toContain("contextUsageSnapshotJson");
		}
		// The split keeps the physical narrators column under its legacy TypeScript name.
		expect(
			target.tables
				.find((table) => table.name === "narrators")
				?.columns.find((column) => column.property === "legacyContextUsageSnapshotJson"),
		).toMatchObject({ name: "context_usage_snapshot_json" });
		expect(
			target.tables
				.find((table) => table.name === "narrator_worktree_resources")
				?.columns.map((column) => column.property),
		).toContain("scopeOwnerUserId");
		expect(
			target.tables
				.find((table) => table.name === "narrator_question_events")
				?.columns.map((column) => column.property),
		).toEqual(["questionId", "messageId", "kind", "resolutionJson", "createdAt"]);
		expect(
			target.tables
				.find((table) => table.name === "narrator_questions")
				?.columns.map((column) => column.property),
		).toEqual(
			expect.arrayContaining([
				"context",
				"resolutionJson",
				"withdrawReason",
				"summaryJson",
				"assignedUserId",
				"assignmentVersion",
				"submissionId",
				"canvasToolCallId",
				"canvasId",
			]),
		);
		expect(
			target.tables
				.find((table) => table.name === "narrators")
				?.columns.map((column) => column.property),
		).toContain("lastStopReason");
	});

	test("preserves the addressable alias columns and partial indexes", () => {
		const narrators = target.tables.find((table) => table.name === "narrators");
		expect(narrators?.columns).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					property: "titleSlug",
					name: "title_slug",
					pgType: "text",
					notNull: false,
				}),
				expect.objectContaining({
					property: "aliasSelector",
					name: "alias_selector",
					pgType: "text",
					notNull: false,
				}),
			]),
		);
		expect(narrators?.indexes).toEqual(
			expect.arrayContaining([
				{
					name: "idx_narrators_parent_title_slug",
					columns: ["parentNarratorId", "titleSlug"],
					unique: false,
					predicate: '"parent_narrator_id" IS NOT NULL AND "title_slug" IS NOT NULL',
				},
				{
					name: "idx_narrators_parent_alias_selector",
					columns: ["parentNarratorId", "aliasSelector"],
					unique: false,
					predicate: '"parent_narrator_id" IS NOT NULL AND "alias_selector" IS NOT NULL',
				},
				{
					name: "idx_narrators_addressable_parent_created",
					columns: ["parentNarratorId", "createdAt", "id"],
					unique: false,
					predicate: `"parent_narrator_id" IS NOT NULL AND "status" IN ('idle', 'working', 'waiting')`,
				},
			]),
		);
		const tasks = target.tables.find((table) => table.name === "background_tasks");
		expect(tasks?.indexes).toEqual(
			expect.arrayContaining([
				{
					name: "idx_bg_tasks_parent_alias",
					columns: ["parentNarratorId", "alias", "createdAt"],
					unique: false,
					predicate: '"alias" IS NOT NULL',
				},
				{
					name: "idx_bg_tasks_parent_live_alias",
					columns: ["parentNarratorId", "alias"],
					unique: false,
					predicate: `"alias" IS NOT NULL AND "status" IN ('running', 'paused')`,
				},
			]),
		);
	});

	test("preserves the communication tables, columns, and indexes", () => {
		const nodes = target.tables.find((table) => table.name === "narrator_communication_nodes");
		expect(nodes?.columns.map((column) => column.name)).toEqual([
			"narrator_id",
			"parent_narrator_id",
			"original_parent_narrator_id",
			"version",
		]);
		expect(nodes?.indexes).toEqual([
			{ name: "idx_communication_nodes_parent", columns: ["parentNarratorId"], unique: false },
			{
				name: "idx_communication_nodes_original_parent",
				columns: ["originalParentNarratorId"],
				unique: false,
			},
		]);
		const peers = target.tables.find((table) => table.name === "narrator_communication_peers");
		expect(peers?.columns.map((column) => column.name)).toEqual([
			"id",
			"endpoint_lo",
			"endpoint_hi",
			"created_by",
			"source",
			"admission_id",
			"message_id",
			"created_at",
		]);
		expect(peers?.indexes).toEqual([
			{ name: "uq_communication_peers_pair", columns: ["endpointLo", "endpointHi"], unique: true },
			{ name: "idx_communication_peers_hi", columns: ["endpointHi"], unique: false },
			{ name: "idx_communication_peers_created_by", columns: ["createdBy"], unique: false },
		]);
	});

	test("the PG-only insert_seq identity columns are present on exactly the three ordinal tables", () => {
		const identityColumns = target.tables.flatMap((table) =>
			table.columns
				.filter((column) => column.identity)
				.map((column) => `${table.name}.${column.name}:${column.identity?.type}`),
		);
		expect(identityColumns.sort()).toEqual([
			"background_tasks.insert_seq:byDefault",
			"narrator_tool_continuations.insert_seq:byDefault",
			"narrators.insert_seq:byDefault",
		]);
		// The ref seq counter lives in narrator_runtime only (NULL reads 0).
		const column = (table: string, name: string) =>
			target.tables
				.find((candidate) => candidate.name === table)
				?.columns.find((candidate) => candidate.name === name);
		expect(column("narrators", "next_seq")).toBeUndefined();
		expect(column("narrator_runtime", "next_seq")).toMatchObject({
			pgType: "integer",
			notNull: false,
		});
	});

	test.each(PARITY_MUTATIONS.map((mutation) => [mutation.name, mutation] as const))(
		"negative mutation is detected: %s",
		(_name, mutation) => {
			const mutated = structuredClone(target);
			mutation.apply(mutated);
			expect(validateCoverage(source, mutated).length).toBeGreaterThan(0);
		},
	);

	test("checkParity reports no differences and no undetected mutation", () => {
		expect(checkParity(source, target)).toEqual([]);
	});
});
