/**
 * The background compaction of stored execution targets: it rewrites the full primary target as
 * the marker the flat columns expand, leaves rows it cannot or need not compact as they are,
 * never overwrites a concurrent write, saves its cursor and resumes from it, and a reset walks
 * the ledger again.
 */
import { afterAll, beforeEach, expect, test } from "bun:test";
import { cleanDb } from "../../../tests/setup";
import { sqlite } from "../../db";
import { toolCallWithExecutionTargets } from "../../lib/tool-execution-target-projection";
import {
	EXECUTION_PLAN_COMPACTION_JOB,
	resetExecutionPlanCompaction,
	resetExecutionPlanCompactionState,
	runExecutionPlanCompactionShard,
	runExecutionPlanCompactionTick,
	SHARD_ROWS,
	stopExecutionPlanCompaction,
} from "../execution-plan-compaction";

const now = new Date().toISOString();

const target = {
	deviceId: "local",
	backendKind: "local",
	cwd: "/work/repo",
	pathFlavor: "posix",
	lexicalPath: "/work/repo/a.ts",
	resolvedFilePath: "/work/repo/a.ts",
	selectionSource: "session_default",
};
const fullPlan = {
	kind: "single",
	primaryKey: "file",
	endpoints: [{ key: "file", operation: "read", target }],
};
const compactPlan = {
	kind: "single",
	primaryKey: "file",
	endpoints: [{ key: "file", operation: "read", target: "row" }],
};

beforeEach(async () => {
	await stopExecutionPlanCompaction();
	cleanDb(sqlite);
	resetExecutionPlanCompactionState();
	sqlite
		.query("INSERT INTO narrators (id, created_at, updated_at) VALUES ('n', ?, ?)")
		.run(now, now);
	sqlite
		.query(
			"INSERT INTO narrator_messages (id, narrator_id, role, content_json, created_at) VALUES ('m', 'n', 'assistant', '[]', ?)",
		)
		.run(now);
});
afterAll(async () => {
	await stopExecutionPlanCompaction();
	cleanDb(sqlite);
});

function call(
	id: string,
	stored: unknown,
	flat: { device?: string | null; cwd?: string | null } = {},
): number {
	sqlite
		.query(
			`INSERT INTO narrator_tool_calls (id, narrator_id, message_id, tool_use_id, tool_name,
				execution_device_id, execution_cwd, execution_path_flavor, resolved_file_path,
				device_selection_source, execution_targets_json, created_at)
			VALUES (?, 'n', 'm', ?, 'Read', ?, ?, 'posix', '/work/repo/a.ts', 'session_default', ?, ?)`,
		)
		.run(
			id,
			id,
			flat.device === undefined ? "local" : flat.device,
			flat.cwd === undefined ? "/work/repo" : flat.cwd,
			stored === null ? null : JSON.stringify(stored),
			now,
		);
	return (
		sqlite.query("SELECT rowid AS r FROM narrator_tool_calls WHERE id = ?").get(id) as {
			r: number;
		}
	).r;
}

function stored(id: string): unknown {
	const row = sqlite
		.query("SELECT execution_targets_json AS json FROM narrator_tool_calls WHERE id = ?")
		.get(id) as { json: string | null };
	return row.json === null ? null : JSON.parse(row.json);
}

function job(): { cursor: number; complete: number } | null {
	return sqlite
		.query("SELECT cursor, complete FROM maintenance_jobs WHERE job = ?")
		.get(EXECUTION_PLAN_COMPACTION_JOB) as { cursor: number; complete: number } | null;
}

function projected(id: string) {
	const row = sqlite
		.query(
			`SELECT execution_device_id AS executionDeviceId, execution_cwd AS executionCwd,
				execution_path_flavor AS executionPathFlavor, resolved_file_path AS resolvedFilePath,
				canonical_file_path AS canonicalFilePath, runtime_generation AS runtimeGeneration,
				device_selection_source AS deviceSelectionSource, execution_targets_json AS json
			FROM narrator_tool_calls WHERE id = ?`,
		)
		.get(id) as Record<string, unknown> & { json: string | null };
	const { json, ...flat } = row;
	const { executionTarget, executionTargets, executionPlan } = toolCallWithExecutionTargets({
		...flat,
		executionTargetsJson: json === null ? null : JSON.parse(json),
	});
	return { executionTarget, executionTargets, executionPlan };
}

test("rewrites full primary targets as the marker; reads are unchanged", async () => {
	call("plan", fullPlan);
	call("array", [target]);
	call("compact", compactPlan);
	call("none", null);
	const before = projected("plan");
	const beforeArray = projected("array");

	expect(await runExecutionPlanCompactionTick()).toEqual({ compacted: 2, complete: true });
	expect(stored("plan")).toEqual(compactPlan);
	expect(stored("array")).toEqual(["row"]);
	expect(stored("compact")).toEqual(compactPlan);
	expect(stored("none")).toBeNull();
	expect(projected("plan")).toEqual(before);
	expect(projected("array")).toEqual(beforeArray);
	expect(job()?.complete).toBe(1);

	// Idempotent: a finished job does nothing.
	expect(await runExecutionPlanCompactionTick()).toEqual({ compacted: 0, complete: true });
});

test("keeps values the flat columns cannot rebuild", () => {
	call("other-cwd", {
		...fullPlan,
		endpoints: [{ ...fullPlan.endpoints[0], target: { ...target, cwd: "/elsewhere" } }],
	});
	call("no-flat", fullPlan, { device: null });
	call("malformed", "not a plan");
	sqlite.run(
		`INSERT INTO narrator_tool_calls (id, narrator_id, message_id, tool_use_id, tool_name,
			execution_device_id, execution_cwd, execution_targets_json, created_at)
		VALUES ('broken', 'n', 'm', 'broken', 'Read', 'local', '/work/repo', '{oops', '${now}')`,
	);
	expect(runExecutionPlanCompactionShard(0).compacted).toBe(0);
	expect((stored("other-cwd") as typeof fullPlan).endpoints[0]?.target.cwd).toBe("/elsewhere");
	expect(stored("no-flat")).toEqual(fullPlan);
	expect(stored("malformed")).toBe("not a plan");
});

test("a value written after the shard read it is left as written", () => {
	call("raced", fullPlan);
	const query = sqlite.query.bind(sqlite);
	let wrote = false;
	// Simulate a writer between the shard's read and its update: the CAS on the old text skips it.
	const spy = (sql: string) => {
		const statement = query(sql);
		if (!wrote && sql.trimStart().startsWith("UPDATE narrator_tool_calls")) {
			wrote = true;
			sqlite
				.query("UPDATE narrator_tool_calls SET execution_targets_json = ? WHERE id = 'raced'")
				.run(JSON.stringify([{ ...target, cwd: "/new" }]));
		}
		return statement;
	};
	(sqlite as unknown as { query: typeof spy }).query = spy;
	try {
		expect(runExecutionPlanCompactionShard(0).compacted).toBe(0);
	} finally {
		(sqlite as unknown as { query: typeof query }).query = query;
	}
	expect(stored("raced")).toEqual([{ ...target, cwd: "/new" }]);
});

test("works in rowid shards and resumes from the saved cursor", async () => {
	const first = call("first", fullPlan);
	// Push a row past the first shard.
	sqlite.run(`UPDATE narrator_tool_calls SET rowid = ${first + SHARD_ROWS + 5} WHERE id = 'first'`);
	call("second", fullPlan);
	const shard = runExecutionPlanCompactionShard(0);
	expect(shard.cursor).toBe(SHARD_ROWS);
	expect(stored("first")).toEqual(fullPlan);

	sqlite.run(
		`INSERT INTO maintenance_jobs (job, cursor, complete, updated_at) VALUES ('${EXECUTION_PLAN_COMPACTION_JOB}', ${SHARD_ROWS}, 0, '${now}')`,
	);
	await runExecutionPlanCompactionTick();
	expect(stored("first")).toEqual(compactPlan);
	expect(job()?.complete).toBe(1);
});

test("a reset walks the ledger again", async () => {
	call("a", fullPlan);
	expect((await runExecutionPlanCompactionTick()).complete).toBe(true);
	call("imported", fullPlan);
	resetExecutionPlanCompaction();
	await stopExecutionPlanCompaction();
	resetExecutionPlanCompactionState();
	expect(job()).toEqual({ cursor: 0, complete: 0 });
	expect(await runExecutionPlanCompactionTick()).toEqual({ compacted: 1, complete: true });
	expect(stored("imported")).toEqual(compactPlan);
});
