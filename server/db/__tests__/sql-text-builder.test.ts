import { expect, test } from "bun:test";
import {
	and,
	desc,
	eq,
	exists,
	gt,
	inArray,
	isNull,
	like,
	or,
	Placeholder,
	SQL,
	sql,
} from "drizzle-orm";
import {
	integer as pgInteger,
	PgDialect,
	pgEnum,
	pgSchema,
	QueryBuilder as PgQueryBuilder,
	timestamp,
} from "drizzle-orm/pg-core";
import { alias, SQLiteSyncDialect, sqliteView } from "drizzle-orm/sqlite-core";
import { db } from "..";
import { narratorMessages, narrators, narratorToolCalls } from "../schema";
import { drizzleBuild, installSqlTextBuilder } from "../sql-text-builder";

type Built = { sql: string; params: unknown[]; typings?: string[] };
const prototype = SQL.prototype as unknown as { buildQueryFromSourceParams: typeof drizzleBuild };

/** `make` builds the query afresh each time: some builders keep the SQL they made. */
function expectSame(make: () => Built): Built {
	const ours = make();
	prototype.buildQueryFromSourceParams = drizzleBuild;
	let theirs: Built;
	try {
		theirs = make();
	} finally {
		installSqlTextBuilder();
	}
	expect(ours).toEqual(theirs);
	return ours;
}
const sqlite = new SQLiteSyncDialect();
const pg = new PgDialect();
const inSqlite = (make: () => SQL) => expectSame(() => sqlite.sqlToQuery(make()));
const inPostgres = (make: () => SQL) => expectSame(() => pg.sqlToQuery(make()));

test("the main database uses it", () => {
	expect(prototype.buildQueryFromSourceParams).not.toBe(drizzleBuild);
});

test("selects, joins, subqueries and CTEs", () => {
	const child = alias(narrators, "child");
	const busy = db.$with("busy").as(
		db
			.select({ id: narrators.id, n: sql<number>`count(*)`.as("n") })
			.from(narrators)
			.where(eq(narrators.status, "working"))
			.groupBy(narrators.id),
	);
	const inner = db.select({ id: child.id }).from(child).where(isNull(child.title)).as("inner_q");
	expectSame(() =>
		db
			.with(busy)
			.select({ id: narratorMessages.id, n: busy.n, title: child.title, other: inner.id })
			.from(narratorMessages)
			.innerJoin(busy, eq(busy.id, narratorMessages.narratorId))
			.leftJoin(child, eq(child.id, narratorMessages.narratorId))
			.leftJoin(inner, eq(inner.id, child.id))
			.where(
				and(
					or(inArray(narratorMessages.id, ["a", "b", "c"]), like(child.title, "%x%")),
					exists(
						db
							.select({ one: sql`1` })
							.from(narratorToolCalls)
							.where(eq(narratorToolCalls.messageId, narratorMessages.id)),
					),
					gt(narratorMessages.createdAt, "2026-01-01"),
				),
			)
			.orderBy(desc(narratorMessages.createdAt))
			.limit(5)
			.toSQL(),
	);
});

test("relational queries, inserts, updates and deletes", () => {
	expectSame(() => db.query.narrators.findMany({ where: eq(narrators.id, "x"), limit: 1 }).toSQL());
	expectSame(() =>
		db
			.insert(narrators)
			.values([
				{ id: "a", type: "primary", createdAt: "t", updatedAt: "t" },
				{ id: "b", type: "subagent", title: "it's", createdAt: "t", updatedAt: "t" },
			] as never)
			.onConflictDoUpdate({ target: narrators.id, set: { title: sql`excluded.title` } })
			.returning({ id: narrators.id })
			.toSQL(),
	);
	expectSame(() =>
		db
			.update(narrators)
			.set({ title: null, updatedAt: sql`${narrators.createdAt}` })
			.where(eq(narrators.id, "a"))
			.toSQL(),
	);
	expectSame(() => db.delete(narrators).where(eq(narrators.id, "a")).toSQL());
});

test("every kind of chunk on its own", () => {
	const view = sqliteView("some_view").as((qb) => qb.select({ id: narrators.id }).from(narrators));
	const bytes = new Uint8Array([1, 2]);
	const wrapper = { getSQL: () => sql`a = ${1}` };
	const bare = { ...wrapper, shouldOmitSQLParens: () => true };
	const made = inSqlite(
		() =>
			sql`${"text"} ${1} ${null} ${undefined} ${true} ${bytes} ${[1, sql`x`, [2, 3]]} ${[]} ${sql.identifier('we"ird')} ${sql.raw("raw 'x'")} ${sql.placeholder("later")} ${sql.param(new Placeholder("p"))} ${sql.param({ a: 1 }, { mapToDriverValue: (value) => JSON.stringify(value) })} ${sql.param(1, { mapToDriverValue: () => sql`mapped(${7})` })} ${narrators} ${narrators.id} ${alias(narrators, "n2").id} ${view} ${sql`count(*)`.as("total")} ${wrapper} ${bare}`,
	);
	expect(made.params).toContain(bytes);
	inSqlite(() => sql``);
	inSqlite(() => sql.join([sql`a`, sql`b`, sql`c`], sql`, `));
});

test("inlined parameters, from the outside and from the inside", () => {
	const values = () => sql`${"it's"} ${1} ${false} ${null} ${{ a: 1 }} ${[1, "b"]}`;
	inSqlite(() => values().inlineParams());
	inSqlite(() => sql`${1} ${values().inlineParams()} ${2}`);
	inSqlite(() => sql`${1} ${sql`${2} ${values()}`}`.inlineParams());
	inSqlite(() => sql`${sql.param(3, { mapToDriverValue: (n) => sql`f(${n})` })}`.inlineParams());
});

test("PostgreSQL numbers its parameters, names schemas and enums, and reports typings", () => {
	const app = pgSchema("app");
	const mood = pgEnum("mood", ["ok", "bad"]);
	const appMood = app.enum("app_mood", ["ok"]);
	const events = app.table("events", {
		id: pgInteger("id"),
		at: timestamp("at"),
		mood: mood("mood"),
	});
	const made = inPostgres(
		() =>
			sql`${1} ${mood} ${appMood} ${events} ${events.at} ${sql.param(new Date(0), events.at)} ${[2, 3]} ${4}`,
	);
	expect(made.sql).toContain("$5");
	expect(made.typings).toHaveLength(5);
	expectSame(() =>
		new PgQueryBuilder()
			.select()
			.from(events)
			.where(eq(events.at, new Date(0)))
			.toSQL(),
	);
	expectSame(() =>
		(pg as unknown as { sqlToQuery(sql: SQL, source: string): Built }).sqlToQuery(
			sql`${events.id}`,
			"indexes",
		),
	);
});

test("a statement run through the main database returns what it did", () => {
	expect(db.values(sql`SELECT ${1}, ${"x"} WHERE 1 IN ${[1, 2]}`)).toEqual([[1, "x"]]);
});
