import { afterAll, expect, mock, test } from "bun:test";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql";
import { drizzle } from "drizzle-orm/pg-proxy";

// Exercise Drizzle's real PG query generation and row mapping, without opening a PG socket.
const real = { ...(await import("../../db")) };
const forbidden = new Proxy(
	{},
	{
		get() {
			throw new Error("Unexpected SQLite access");
		},
	},
);
mock.module("../../db", () => ({
	...real,
	activeDatabaseBackend: "postgres",
	db: forbidden,
	sqlite: forbidden,
}));
afterAll(() => {
	mock.module("../../db", () => real);
});

test("PostgreSQL startup uses bounded reads and CAS updates on the injected driver only", async () => {
	const { setMigrationPgHandle } = await import("../migration-db");
	const { planAggregationMigration, commitAggregationMigration } =
		await import("../aggregation-migration-service");
	const statements: string[] = [];
	const changes: unknown[][] = [];
	const commands = '[{"name":"c","modelOverride":{"model":"__agg__:old:nug:kiro:claude"}}]';
	const migrated = '[{"name":"c","modelOverride":{"model":"nug:kiro:claude"}}]';
	const pg = drizzle(async (query, params) => {
		statements.push(query);
		if (query.startsWith("update ")) {
			changes.push(params);
			return { rows: [[params[1]]] };
		}
		if (query.includes('from "user_preferences"')) return { rows: [["prefs", null, commands]] };
		if (query.includes('from "projects"'))
			return { rows: [["project", null, JSON.stringify(`{"commands":${commands}}`)]] };
		if (query.includes('from "narrators"'))
			return { rows: [["one", "__agg__:old:nug:kiro:claude", "__agg__:gone", null]] };
		if (query.includes('from "hooks"')) return { rows: [["two", "__agg__:old:auto:opaque:m"]] };
		return { rows: [] };
	});
	// pg-proxy supplies the PG dialect but no transaction transport.
	const transaction = mock((work: (tx: typeof pg) => Promise<number>) => work(pg));
	setMigrationPgHandle(Object.assign(pg, { transaction }) as unknown as BunSQLDatabase);
	const plan = await planAggregationMigration(undefined, new Map([["auto", "auto-2"]]));
	expect(await commitAggregationMigration(plan)).toBe(5);
	expect(transaction).toHaveBeenCalledTimes(1);
	expect(changes).toEqual([
		["nug:kiro:claude", "one", "__agg__:old:nug:kiro:claude"],
		["__unavailable__:gone", "one", "__agg__:gone"],
		["auto-2:opaque:m", "two", "__agg__:old:auto:opaque:m"],
		[
			JSON.stringify(`{"commands":${migrated}}`),
			"project",
			JSON.stringify(`{"commands":${commands}}`),
		],
		[migrated, "prefs", commands],
	]);
	for (const query of statements) {
		if (query.startsWith("select ")) expect(query).toMatch(/order by .* limit \$\d+/);
		else expect(query).toMatch(/where .* = \$2 and .* = \$3\) returning "id"/);
	}
});
