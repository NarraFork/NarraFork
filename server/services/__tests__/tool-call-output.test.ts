/**
 * tool-call-output.test.ts — a tool call's result is read from `narrator_tool_outputs` when the
 * call has a side row there, and from the legacy ledger column otherwise, through every read
 * shape: core selects (Drizzle and PostgreSQL-neutral raw SQL), relational queries (top level
 * and nested under a message), and byte budgets. Deleting the ledger row deletes its side row.
 */
import { afterAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { narratorMessages, narratorToolCalls } from "../../db/schema";
import {
	decodeRelationalToolOutputs,
	toolCallRowColumns,
	toolCallRowQueryOptions,
	toolOutputJson,
	toolOutputSideBytes,
	toolOutputSql,
} from "../tool-call-output";
import { getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;

afterAll(async () => {
	await fixture.close();
});

const now = "2026-12-17T00:00:00.000Z";

beforeEach(() => {
	cleanDb(sqlite);
	sqlite.run(
		`INSERT INTO narrators (id, traits, created_at, updated_at) VALUES ('n', '["standalone"]', ?, ?)`,
		[now, now],
	);
	db.insert(narratorMessages)
		.values({ id: "m", narratorId: "n", role: "assistant", contentJson: [], createdAt: now })
		.run();
	for (const [id, output] of [
		["legacy", "legacy result"],
		["moved", null],
		["none", null],
	] as const) {
		db.insert(narratorToolCalls)
			.values({
				id,
				narratorId: "n",
				messageId: "m",
				toolUseId: `use-${id}`,
				toolName: "Read",
				legacyOutputJson: output,
				status: "success",
				createdAt: now,
			})
			.run();
	}
	// The moved call: its result lives only in the side table (the legacy column is NULL).
	sqlite.run(`INSERT INTO narrator_tool_outputs (tool_call_id, output_json) VALUES ('moved', ?)`, [
		JSON.stringify({ text: "123", lines: 2 }),
	]);
});

const expected = {
	legacy: "legacy result",
	moved: { text: "123", lines: 2 },
	none: null,
};

test("a core select reads the side row first and the legacy column otherwise", () => {
	const rows = db
		.select({ id: narratorToolCalls.id, outputJson: toolOutputJson })
		.from(narratorToolCalls)
		.orderBy(narratorToolCalls.id)
		.all();
	expect(Object.fromEntries(rows.map((row) => [row.id, row.outputJson]))).toEqual(expected);
});

test("whole-row columns carry the effective result under its historical name", () => {
	const row = db
		.select(toolCallRowColumns)
		.from(narratorToolCalls)
		.where(eq(narratorToolCalls.id, "moved"))
		.get();
	expect(row?.outputJson).toEqual(expected.moved);
	expect(row).not.toHaveProperty("legacyOutputJson");
	expect(row?.toolName).toBe("Read");
});

test("raw SQL reads the effective result, by table name or alias", () => {
	const byName = sqlite
		.query(`SELECT id, ${toolOutputSql()} AS output FROM narrator_tool_calls ORDER BY id`)
		.all() as Array<{ id: string; output: string | null }>;
	const byAlias = sqlite
		.query(`SELECT t.id, ${toolOutputSql("t")} AS output FROM narrator_tool_calls t ORDER BY t.id`)
		.all() as Array<{ id: string; output: string | null }>;
	for (const rows of [byName, byAlias]) {
		expect(
			Object.fromEntries(
				rows.map((row) => [row.id, row.output === null ? null : JSON.parse(row.output)]),
			),
		).toEqual(expected);
	}
});

test("relational queries return the effective result once decoded, top level and nested", async () => {
	const calls = decodeRelationalToolOutputs(
		await db.query.narratorToolCalls.findMany({
			...toolCallRowQueryOptions(),
			orderBy: (t, { asc }) => [asc(t.id)],
		}),
	);
	expect(Object.fromEntries(calls.map((row) => [row.id, row.outputJson]))).toEqual(expected);
	expect(calls[0]).not.toHaveProperty("legacyOutputJson");

	const message = await db.query.narratorMessages.findFirst({
		where: eq(narratorMessages.id, "m"),
		with: { toolCalls: toolCallRowQueryOptions() },
	});
	decodeRelationalToolOutputs(message?.toolCalls);
	expect(
		Object.fromEntries((message?.toolCalls ?? []).map((row) => [row.id, row.outputJson])),
	).toEqual(expected);
});

test("side-row bytes count toward a call's stored size", () => {
	const rows = db
		.select({ id: narratorToolCalls.id, side: toolOutputSideBytes })
		.from(narratorToolCalls)
		.orderBy(narratorToolCalls.id)
		.all();
	expect(Object.fromEntries(rows.map((row) => [row.id, row.side]))).toEqual({
		legacy: 0,
		moved: JSON.stringify(expected.moved).length,
		none: 0,
	});
});

test("deleting a ledger row deletes its side row", () => {
	db.delete(narratorToolCalls).where(eq(narratorToolCalls.id, "moved")).run();
	expect(sqlite.query("SELECT count(*) AS n FROM narrator_tool_outputs").get()).toEqual({ n: 0 });
});
