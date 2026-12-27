/**
 * Model-history contract v2 (docs/BLOCK_STORAGE-DESIGN.md §4.5), as v3 installs it on the
 * migrated schema.
 *
 * A native envelope's (`body_format = 2`) blocks count once they leave `open`; `state` never
 * counts. Its `content_json` still counts too (the compatibility projection), and flipping the
 * format alone counts for nothing. Block rows of a legacy envelope never count. A tool
 * block's phase follows its newest ledger attempt. v3: a state-only write (it moves
 * `state_revision`) neither counts nor queues a sync (§5.4). v4: a tombstoned holder
 * (`narrators.deleted_at`) is never bumped. v5: the compaction summary counts where readers see
 * it, its side row's value or else the legacy `narrators` column. v6: every bump lands on the
 * narrow `narrator_runtime` row and never rewrites `narrators`. v7: that row is the only home
 * of the revision (no row reads 0). v9: a call's result lives only on its `narrator_tool_outputs`
 * row, and writes there count. v10: a summary counts for its owner alone. v11: a
 * title counts for nobody, since no history carries one.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { cleanDb, getTestDb } from "../../../tests/setup";
import { writeNarratorContextBlobsNative } from "../narrator-context-blobs";
import { modelHistoryRevisionSql } from "../narrator-runtime-counters";
import { queryModelHistory, sqliteHistoryQuery } from "./model-history-query";
import { readSqliteModelHistorySignature } from "./model-history-revision";
import {
	MODEL_HISTORY_REVISION_CONTRACT,
	MODEL_HISTORY_SQLITE_TRIGGERS,
} from "./model-history-revision-sql";

const { sqlite } = getTestDb();
const NOW = "2026-10-22T00:00:00.000Z";

beforeEach(() => {
	cleanDb(sqlite);
	sqlite
		.query(
			"INSERT INTO model_history_revision_contracts (id, installed_version) VALUES ('model-history', ?)",
		)
		.run(MODEL_HISTORY_REVISION_CONTRACT);
	sqlite.run("INSERT INTO narrators (id, created_at, updated_at) VALUES ('n1', ?, ?)", [NOW, NOW]);
	sqlite.run("INSERT INTO narrators (id, created_at, updated_at) VALUES ('fork', ?, ?)", [
		NOW,
		NOW,
	]);
});

function envelope(id: string, bodyFormat: 1 | 2, role = "user") {
	sqlite.run(
		"INSERT INTO narrator_messages (id, narrator_id, role, content_json, content_text, body_format, created_at) VALUES (?, 'n1', ?, '[]', '', ?, ?)",
		[id, role, bodyFormat, NOW],
	);
	sqlite.run(
		"INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq) VALUES (?, 'n1', ?, (SELECT coalesce(max(seq), 0) + 1 FROM narrator_message_refs WHERE narrator_id = 'n1'))",
		[`ref-${id}`, id],
	);
}

function block(
	id: string,
	messageId: string,
	fields: { kind?: string; subtype?: string | null; phase?: string; wireId?: string } = {},
) {
	const kind = fields.kind ?? "output";
	sqlite.run(
		"INSERT INTO narrator_blocks (id, message_id, ordinal, kind, subtype, phase, wire_id, payload, created_at) VALUES (?, ?, (SELECT count(*) FROM narrator_blocks WHERE message_id = ?), ?, ?, ?, ?, '{}', ?)",
		[
			id,
			messageId,
			messageId,
			kind,
			fields.subtype ?? (kind === "tool" ? "Read" : kind === "context" ? "info" : null),
			fields.phase ?? "done",
			fields.wireId ?? (kind === "tool" ? `wire-${id}` : null),
			NOW,
		],
	);
}

function revision(): number {
	return (
		sqlite
			.prepare(`SELECT ${modelHistoryRevisionSql("n")} AS r FROM narrators n WHERE n.id = 'n1'`)
			.get() as {
			r: number;
		}
	).r;
}

/** Whether running `action` bumped the holder's model-history revision. */
function bumps(action: () => void): boolean {
	const before = revision();
	action();
	return revision() !== before;
}

function phase(id: string): string {
	return (
		sqlite.prepare("SELECT phase FROM narrator_blocks WHERE id = ?").get(id) as { phase: string }
	).phase;
}

describe("model-history v2 triggers", () => {
	test("the migrated contract is trusted", () => {
		expect(readSqliteModelHistorySignature(sqlite, "n1").trusted).toBe(true);
	});

	test("a native block counts once it leaves open, and state never counts", () => {
		envelope("m1", 2, "assistant");
		expect(bumps(() => block("b1", "m1", { phase: "open" }))).toBe(false);
		expect(
			bumps(() => sqlite.run(`UPDATE narrator_blocks SET payload = '{"x":1}' WHERE id = 'b1'`)),
		).toBe(false);
		expect(
			bumps(() => sqlite.run("UPDATE narrator_blocks SET phase = 'done' WHERE id = 'b1'")),
		).toBe(true);
		expect(
			bumps(() => sqlite.run(`UPDATE narrator_blocks SET state = '{"t":1}' WHERE id = 'b1'`)),
		).toBe(false);
		expect(
			bumps(() => sqlite.run(`UPDATE narrator_blocks SET payload = '{"x":2}' WHERE id = 'b1'`)),
		).toBe(true);
		expect(bumps(() => block("b2", "m1"))).toBe(true);
		expect(bumps(() => sqlite.run("DELETE FROM narrator_blocks WHERE id = 'b2'"))).toBe(true);
		block("b3", "m1", { phase: "open" });
		expect(bumps(() => sqlite.run("DELETE FROM narrator_blocks WHERE id = 'b3'"))).toBe(false);
	});

	test("a native envelope's body and identity both count while readers read content_json", () => {
		envelope("m1", 2);
		expect(
			bumps(() =>
				sqlite.run(
					`UPDATE narrator_messages SET content_json = '[{"type":"text","text":"x"}]', content_text = 'x' WHERE id = 'm1'`,
				),
			),
		).toBe(true);
		expect(
			bumps(() => sqlite.run("UPDATE narrator_messages SET origin = 'system' WHERE id = 'm1'")),
		).toBe(true);
		expect(
			bumps(() =>
				sqlite.run("UPDATE narrator_messages SET author_narrator_id = 'fork' WHERE id = 'm1'"),
			),
		).toBe(true);
	});

	test("v11: a rename changes no history that holds the session's messages, and bumps none", async () => {
		// n1 owns m1 and m2, fork shares them, and n1 also holds m3, a copy whose author is fork.
		for (const id of ["m1", "m2", "m3"]) envelope(id, 2, id === "m1" ? "user" : "assistant");
		for (const id of ["m1", "m2"])
			sqlite.run(
				"INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq) VALUES (?, 'fork', ?, (SELECT coalesce(max(seq), 0) + 1 FROM narrator_message_refs WHERE narrator_id = 'fork'))",
				[`ref-fork-${id}`, id],
			);
		sqlite.run("UPDATE narrator_messages SET author_narrator_id = 'fork' WHERE id = 'm3'");
		const read = async () =>
			Object.fromEntries(
				await Promise.all(
					["n1", "fork"].map(async (narratorId) => [
						narratorId,
						{
							revision: readSqliteModelHistorySignature(sqlite, narratorId).revision,
							rows: (
								await queryModelHistory(sqliteHistoryQuery(sqlite), { narratorId, versioned: true })
							).messages,
						},
					]),
				),
			);
		const before = await read();
		expect(before.n1.rows).toHaveLength(3);
		expect(before.fork.rows).toHaveLength(2);
		for (const id of ["n1", "fork"])
			sqlite.run("UPDATE narrators SET title = 'Renamed' WHERE id = ?", [id]);
		// Everything the model reads of a history comes from these rows: equal rows, equal text.
		expect(await read()).toEqual(before);
	});

	test("v11: a rename never looks up the session's messages", () => {
		const { sql } = sqlite
			.query<{ sql: string }, []>(
				"SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name GLOB 'model_history_v*_narrator'",
			)
			.get() as { sql: string };
		expect(sql).not.toMatch(/narrator_message|title/);
	});

	test("v4: a deleted (tombstoned) holder is never bumped; a live reader still is", () => {
		// The purge job deletes a tombstone's history row by row; none of it may write the
		// tombstone's own row, while a session that still reads a message keeps counting.
		envelope("m1", 2, "assistant");
		sqlite.run(
			"INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq) VALUES ('ref-fork-m1', 'fork', 'm1', 1)",
		);
		sqlite.run("UPDATE narrators SET deleted_at = ? WHERE id = 'n1'", [NOW]);
		const forkRevision = () =>
			(
				sqlite
					.prepare(
						`SELECT ${modelHistoryRevisionSql("n")} AS r FROM narrators n WHERE n.id = 'fork'`,
					)
					.get() as { r: number }
			).r;
		const fork = forkRevision();
		expect(bumps(() => block("b1", "m1"))).toBe(false);
		expect(forkRevision()).toBeGreaterThan(fork);
		expect(bumps(() => sqlite.run("DELETE FROM narrator_message_refs WHERE id = 'ref-m1'"))).toBe(
			false,
		);
		expect(bumps(() => sqlite.run("DELETE FROM narrator_blocks WHERE id = 'b1'"))).toBe(false);
	});

	test("a legacy envelope counts its body and ignores block rows", () => {
		envelope("m1", 1);
		expect(
			bumps(() => sqlite.run("UPDATE narrator_messages SET content_text = 'y' WHERE id = 'm1'")),
		).toBe(true);
		// Materialization inserts blocks under the legacy format, then flips it: neither counts.
		expect(bumps(() => block("b1", "m1", { kind: "input" }))).toBe(false);
		expect(
			bumps(() => sqlite.run("UPDATE narrator_messages SET body_format = 2 WHERE id = 'm1'")),
		).toBe(false);
	});

	test("a tool block's phase follows its newest ledger attempt", () => {
		envelope("m1", 2, "assistant");
		block("t1", "m1", { kind: "tool", phase: "done", wireId: "call-1" });
		const attempt = (id: string, n: number) =>
			sqlite.run(
				"INSERT INTO narrator_tool_calls (id, narrator_id, message_id, tool_use_id, tool_name, status, execution_attempt, block_id, created_at) VALUES (?, 'n1', 'm1', 'call-1', 'Read', 'running', ?, 't1', ?)",
				[id, n, NOW],
			);
		// A writer stores the result on its side row, then the status.
		const settle = (id: string, status: string, output: string) => {
			sqlite.run(
				"INSERT INTO narrator_tool_outputs (tool_call_id, output_json) VALUES (?, ?) ON CONFLICT (tool_call_id) DO UPDATE SET output_json = excluded.output_json",
				[id, output],
			);
			sqlite.run("UPDATE narrator_tool_calls SET status = ? WHERE id = ?", [status, id]);
		};
		expect(bumps(() => attempt("a1", 1))).toBe(true);
		expect(phase("t1")).toBe("open");
		settle("a1", "success", '"ok"');
		expect(phase("t1")).toBe("done");
		settle("a1", "fail", '{"_text":"bad","_broken":true}');
		expect(phase("t1")).toBe("failed");
		attempt("a2", 2);
		expect(phase("t1")).toBe("open");
		// The older attempt no longer moves the block.
		settle("a1", "success", '"late"');
		expect(phase("t1")).toBe("open");
		settle("a2", "success", "not json");
		expect(phase("t1")).toBe("done");
	});

	test("internal executions and unbound rows never move a block", () => {
		envelope("m1", 2, "assistant");
		block("t1", "m1", { kind: "tool", phase: "done", wireId: "call-1" });
		sqlite.run(
			"INSERT INTO narrator_tool_calls (id, narrator_id, message_id, tool_use_id, tool_name, status, execution_attempt, block_id, is_internal, created_at) VALUES ('i1', 'n1', 'm1', 'internal_read_1', 'Read', 'running', 1, 't1', 1, ?)",
			[NOW],
		);
		expect(phase("t1")).toBe("done");
	});

	test("block-format envelopes whose stored body or ledger changes are queued for sync", () => {
		const queued = () =>
			(
				sqlite
					.prepare("SELECT message_id FROM narrator_block_sync_queue ORDER BY message_id")
					.all() as Array<{ message_id: string }>
			).map((row) => row.message_id);
		envelope("legacy", 1);
		envelope("native", 2, "assistant");
		expect(queued()).toEqual(["native"]);
		sqlite.run("DELETE FROM narrator_block_sync_queue");
		sqlite.run("UPDATE narrator_messages SET content_text = 'x' WHERE id = 'legacy'");
		expect(queued()).toEqual([]);
		sqlite.run("UPDATE narrator_messages SET content_text = 'x' WHERE id = 'native'");
		expect(queued()).toEqual(["native"]);
		sqlite.run("DELETE FROM narrator_block_sync_queue");
		// Revision bookkeeping is not a stored-body change.
		sqlite.run(
			"UPDATE narrator_messages SET body_revision = body_revision + 1 WHERE id = 'native'",
		);
		expect(queued()).toEqual([]);
		sqlite.run(
			"INSERT INTO narrator_tool_calls (id, narrator_id, message_id, tool_use_id, tool_name, status, execution_attempt, created_at) VALUES ('a1', 'n1', 'native', 'call-1', 'Read', 'running', 1, ?)",
			[NOW],
		);
		expect(queued()).toEqual(["native"]);
		sqlite.run("DELETE FROM narrator_block_sync_queue");
		sqlite.run("UPDATE narrator_tool_calls SET status = 'success' WHERE id = 'a1'");
		expect(queued()).toEqual(["native"]);
		sqlite.run("DELETE FROM narrator_block_sync_queue");
		sqlite.run(
			"INSERT INTO narrator_tool_calls (id, narrator_id, message_id, tool_use_id, tool_name, status, execution_attempt, created_at) VALUES ('a2', 'n1', 'legacy', 'call-2', 'Read', 'running', 1, ?)",
			[NOW],
		);
		expect(queued()).toEqual([]);
		// Flipping a legacy envelope to blocks queues it as well.
		sqlite.run("UPDATE narrator_messages SET body_format = 2 WHERE id = 'legacy'");
		expect(queued()).toEqual(["legacy"]);
	});

	test("a state-only write moves state_revision and neither counts nor queues a sync", () => {
		const queued = () =>
			(sqlite.prepare("SELECT count(*) AS n FROM narrator_block_sync_queue").get() as { n: number })
				.n;
		for (const [id, format] of [
			["native", 2],
			["legacy", 1],
		] as const) {
			envelope(id, format);
			sqlite.run("DELETE FROM narrator_block_sync_queue");
			const body = () =>
				sqlite.prepare("SELECT body_revision AS r FROM narrator_messages WHERE id = ?").get(id) as {
					r: number;
				};
			const before = body().r;
			expect(
				bumps(() =>
					sqlite.run(
						`UPDATE narrator_messages SET content_json = '[{"type":"text","text":"","translatedText":"t"}]', state_revision = state_revision + 1 WHERE id = ?`,
						[id],
					),
				),
			).toBe(false);
			expect(body().r).toBe(before);
			expect(queued()).toBe(0);
			// The same body change without the state counter is a body write again.
			expect(
				bumps(() =>
					sqlite.run(`UPDATE narrator_messages SET content_json = '[]' WHERE id = ?`, [id]),
				),
			).toBe(true);
			expect(queued()).toBe(format === 2 ? 1 : 0);
			// An identity change counts even inside a state write.
			expect(
				bumps(() =>
					sqlite.run(
						"UPDATE narrator_messages SET origin = 'x', state_revision = state_revision + 1 WHERE id = ?",
						[id],
					),
				),
			).toBe(true);
		}
	});

	test("v5: the summary counts where readers see it, on its side row or its legacy column", () => {
		envelope("m1", 2, "assistant");
		sqlite.run(
			"INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq) VALUES ('ref-fork-m1', 'fork', 'm1', 1)",
		);
		const forkRevision = () =>
			(
				sqlite
					.prepare(
						`SELECT ${modelHistoryRevisionSql("n")} AS r FROM narrators n WHERE n.id = 'fork'`,
					)
					.get() as { r: number }
			).r;
		const side = (sql: string) => () => sqlite.run(sql);
		// Unsplit: the legacy column is what readers see.
		expect(bumps(side("UPDATE narrators SET context_summary = 'legacy' WHERE id = 'n1'"))).toBe(
			true,
		);
		// Moving it to the side row changes nothing a reader sees, in either order.
		expect(
			bumps(
				side(
					"INSERT INTO narrator_context_blobs (narrator_id, context_summary) VALUES ('n1', 'legacy')",
				),
			),
		).toBe(false);
		expect(bumps(side("UPDATE narrators SET context_summary = NULL WHERE id = 'n1'"))).toBe(false);
		// Split: the side value counts for the owner. A session holding its message never reads it.
		const fork = forkRevision();
		expect(
			bumps(
				side("UPDATE narrator_context_blobs SET context_summary = 'new' WHERE narrator_id = 'n1'"),
			),
		).toBe(true);
		expect(forkRevision()).toBe(fork);
		expect(
			bumps(
				side("UPDATE narrator_context_blobs SET context_summary = 'new' WHERE narrator_id = 'n1'"),
			),
		).toBe(false);
		// A stray legacy write under a side value is invisible.
		expect(bumps(side("UPDATE narrators SET context_summary = 'hidden' WHERE id = 'n1'"))).toBe(
			false,
		);
		expect(bumps(side("UPDATE narrators SET context_summary = 'new' WHERE id = 'n1'"))).toBe(false);
		// Clearing the side value shows the legacy one again; dropping the side row does too.
		expect(
			bumps(
				side("UPDATE narrator_context_blobs SET context_summary = NULL WHERE narrator_id = 'n1'"),
			),
		).toBe(false);
		expect(bumps(side("UPDATE narrators SET context_summary = NULL WHERE id = 'n1'"))).toBe(true);
		sqlite.run(
			"UPDATE narrator_context_blobs SET context_summary = 'last' WHERE narrator_id = 'n1'",
		);
		expect(bumps(side("DELETE FROM narrator_context_blobs WHERE narrator_id = 'n1'"))).toBe(true);
		// The writer the app uses moves and clears without a spurious bump.
		sqlite.run("UPDATE narrators SET context_summary = 'kept' WHERE id = 'n1'");
		expect(
			bumps(() => writeNarratorContextBlobsNative(sqlite, "n1", { systemPrompt: "prompt" })),
		).toBe(false);
		expect(
			bumps(() => writeNarratorContextBlobsNative(sqlite, "n1", { contextSummary: null })),
		).toBe(true);
		// A tombstoned owner is not bumped.
		sqlite.run("UPDATE narrators SET deleted_at = ? WHERE id = 'n1'", [NOW]);
		expect(
			bumps(
				side("UPDATE narrator_context_blobs SET context_summary = 'gone' WHERE narrator_id = 'n1'"),
			),
		).toBe(false);
	});

	test("v10: a summary change stops at its owner", () => {
		for (const id of ["m1", "m2"]) {
			envelope(id, 2, "assistant");
			sqlite.run(
				"INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq) VALUES (?, 'fork', ?, (SELECT coalesce(max(seq), 0) + 1 FROM narrator_message_refs WHERE narrator_id = 'fork'))",
				[`ref-fork-${id}`, id],
			);
		}
		const forkBumps = (action: () => void) => {
			const read = () => readSqliteModelHistorySignature(sqlite, "fork").revision;
			const before = read();
			const owner = bumps(action);
			return { owner, holder: read() !== before };
		};
		const legacy = (value: string | null) => () =>
			sqlite.run("UPDATE narrators SET context_summary = ? WHERE id = 'n1'", [value]);
		const compact = (contextSummary: string | null) => () =>
			writeNarratorContextBlobsNative(sqlite, "n1", { contextSummary });
		// An unsplit session's legacy column, then every write a compact or a clear makes.
		for (const change of [legacy("legacy"), legacy(null), compact("one"), compact("two")])
			expect(forkBumps(change)).toEqual({ owner: true, holder: false });
		expect(forkBumps(compact(null))).toEqual({ owner: true, holder: false });
		// Compacting writes the summary, the owner's runtime row and nothing else.
		const changes = () => (sqlite.prepare("SELECT total_changes() AS c").get() as { c: number }).c;
		const before = changes();
		compact("three")();
		expect(changes() - before).toBe(2);
	});

	test("v10: a compact never looks up the session's messages", () => {
		const bodies = sqlite
			.query<{ name: string; sql: string }, []>(
				"SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND name GLOB 'model_history_v*_summary_*'",
			)
			.all();
		expect(bodies).toHaveLength(3);
		for (const { sql } of bodies) expect(sql).not.toMatch(/narrator_message/);
	});

	test("v7: a bump writes the narrow runtime row, starting from 0, and narrators has no revision", () => {
		expect(
			sqlite
				.prepare(
					"SELECT 1 FROM pragma_table_info('narrators') WHERE name = 'model_history_revision'",
				)
				.get(),
		).toBeNull();
		const runtimeRow = () =>
			sqlite
				.prepare(
					"SELECT model_history_revision AS r FROM narrator_runtime WHERE narrator_id = 'n1'",
				)
				.get();
		const changes = () => (sqlite.prepare("SELECT total_changes() AS c").get() as { c: number }).c;
		// No row yet: the revision reads 0.
		expect(runtimeRow()).toBeNull();
		expect(revision()).toBe(0);
		envelope("m1", 2, "assistant");
		// The first bump creates the row at 1; later ones count up from it.
		expect(runtimeRow()).not.toBeNull();
		const first = revision();
		expect(first).toBeGreaterThan(0);
		expect(bumps(() => block("b1", "m1"))).toBe(true);
		expect(revision()).toBeGreaterThan(first);
		// A block bump is the block row, its envelope's body_revision and one runtime upsert.
		const before = changes();
		block("b2", "m1");
		expect(changes() - before).toBe(3);
		const summarized = revision();
		sqlite.run("UPDATE narrators SET context_summary = 'legacy' WHERE id = 'n1'");
		expect(revision()).toBe(summarized + 1);
		expect(readSqliteModelHistorySignature(sqlite, "n1").revision).toBe(String(revision()));
	});

	test("v9: a result counts on its side row", () => {
		envelope("m1", 2, "assistant");
		block("t1", "m1", { kind: "tool", phase: "done", wireId: "call-1" });
		sqlite.run(
			`INSERT INTO narrator_tool_calls (id, narrator_id, message_id, tool_use_id, tool_name, status, execution_attempt, block_id, created_at) VALUES ('a1', 'n1', 'm1', 'call-1', 'Read', 'running', 1, 't1', ?)`,
			[NOW],
		);
		sqlite.run(
			`INSERT INTO narrator_tool_outputs (tool_call_id, output_json) VALUES ('a1', '"ok"')`,
		);
		sqlite.run("UPDATE narrator_tool_calls SET status = 'success' WHERE id = 'a1'");
		expect(phase("t1")).toBe("done");
		const queued = () =>
			(sqlite.prepare("SELECT count(*) AS n FROM narrator_block_sync_queue").get() as { n: number })
				.n;
		const modelRevision = () =>
			(
				sqlite
					.prepare("SELECT model_revision AS r FROM narrator_tool_calls WHERE id = 'a1'")
					.get() as {
					r: number;
				}
			).r;
		const side =
			(sql: string, ...params: string[]) =>
			() =>
				sqlite.run(sql, params);
		sqlite.run("DELETE FROM narrator_block_sync_queue");
		const calls = modelRevision();
		// Rewriting the same value changes nothing readers see.
		expect(
			bumps(
				side(`UPDATE narrator_tool_outputs SET output_json = '"ok"' WHERE tool_call_id = 'a1'`),
			),
		).toBe(false);
		expect(queued()).toBe(0);
		expect(modelRevision()).toBe(calls);
		// A new value counts and queues the block.
		expect(
			bumps(
				side(`UPDATE narrator_tool_outputs SET output_json = '"new"' WHERE tool_call_id = 'a1'`),
			),
		).toBe(true);
		expect(modelRevision()).toBe(calls + 1);
		expect(queued()).toBe(1);
		sqlite.run("DELETE FROM narrator_block_sync_queue");
		expect(
			bumps(
				side(
					`UPDATE narrator_tool_outputs SET output_json = '{"_text":"bad","_broken":true}' WHERE tool_call_id = 'a1'`,
				),
			),
		).toBe(true);
		expect(phase("t1")).toBe("failed");
		// Deleting the side row leaves the call with no result.
		expect(bumps(side("DELETE FROM narrator_tool_outputs WHERE tool_call_id = 'a1'"))).toBe(true);
		expect(phase("t1")).toBe("done");
		// Inserting one counts by itself.
		sqlite.run("DELETE FROM narrator_block_sync_queue");
		expect(
			bumps(
				side(
					`INSERT INTO narrator_tool_outputs (tool_call_id, output_json) VALUES ('a1', '"again"')`,
				),
			),
		).toBe(true);
		expect(queued()).toBe(1);
		// A status change still counts and queues under a side row.
		sqlite.run("DELETE FROM narrator_block_sync_queue");
		expect(
			bumps(() => sqlite.run("UPDATE narrator_tool_calls SET status = 'fail' WHERE id = 'a1'")),
		).toBe(true);
		expect(queued()).toBe(1);
		// A writer's upsert enqueues a message already queued without a conflict: an outer
		// upsert overrides a trigger's OR IGNORE.
		expect(queued()).toBe(1);
		expect(
			bumps(() =>
				sqlite.run(
					`INSERT INTO narrator_tool_outputs (tool_call_id, output_json) VALUES ('a1', '"upserted"') ON CONFLICT (tool_call_id) DO UPDATE SET output_json = excluded.output_json`,
				),
			),
		).toBe(true);
		expect(queued()).toBe(1);
		// Deleting the call cascades to its side row without failing.
		sqlite.run("DELETE FROM narrator_tool_calls WHERE id = 'a1'");
		expect(
			sqlite.prepare("SELECT count(*) AS n FROM narrator_tool_outputs").get() as { n: number },
		).toEqual({ n: 0 });
		expect(readSqliteModelHistorySignature(sqlite, "n1").trusted).toBe(true);
	});

	test("the installed contract is exactly the rendered trigger set", () => {
		const names = (
			sqlite
				.prepare(
					"SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name GLOB 'model_history_v*' ORDER BY name",
				)
				.all() as Array<{ name: string }>
		).map((row) => row.name);
		expect(names).toEqual([...MODEL_HISTORY_SQLITE_TRIGGERS].sort());
	});
});
