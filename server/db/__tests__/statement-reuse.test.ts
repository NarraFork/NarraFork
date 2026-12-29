import { Database, type Statement } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { STATEMENT_CACHE_SIZE, withStatementReuse } from "../statement-reuse";

const items = sqliteTable("items", { id: integer("id").primaryKey(), name: text("name") });

const defaultCacheSize = Database.MAX_QUERY_CACHE_SIZE;
let client: Database;
let prepared: string[];
const open = () => withStatementReuse(drizzle({ client }));
let db: ReturnType<typeof open>;

beforeEach(() => {
	client = new Database(":memory:");
	client.run("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)");
	prepared = [];
	const prepare = client.prepare.bind(client);
	client.prepare = ((text: string, ...rest: []) => {
		prepared.push(text);
		return prepare(text, ...rest);
	}) as typeof client.prepare;
	db = open();
});
afterEach(() => {
	client.close();
	Database.MAX_QUERY_CACHE_SIZE = defaultCacheSize;
});

test("the same query runs on one statement, with its own parameters and fresh rows", () => {
	const statements = new Set<Statement>();
	const query = client.query.bind(client);
	client.query = ((text: string) => {
		const statement = query(text);
		statements.add(statement);
		return statement;
	}) as typeof client.query;
	const named = (id: number) => db.select().from(items).where(eq(items.id, id)).all();
	db.insert(items).values({ id: 1, name: "a" }).run();
	db.insert(items).values({ id: 2, name: "b" }).run();
	expect(named(1)).toEqual([{ id: 1, name: "a" }]);
	expect(named(2)).toEqual([{ id: 2, name: "b" }]);
	db.update(items).set({ name: "c" }).where(eq(items.id, 1)).run();
	expect(named(1)).toEqual([{ id: 1, name: "c" }]);
	expect(named(3)).toEqual([]);
	// insert, select, update: three texts, three statements, none through prepare().
	expect(statements.size).toBe(3);
	expect(prepared).toEqual([]);
	// The read bridge identifies a database by the session's own connection.
	expect(db.$client).toBe(client);
	expect((db as unknown as { session: { client: Database } }).session.client).toBe(client);
});

test("two builders on one text, and one held across eviction, keep working", () => {
	db.insert(items)
		.values([
			{ id: 1, name: "a" },
			{ id: 2, name: "b" },
		])
		.run();
	const byId = () =>
		db
			.select()
			.from(items)
			.where(eq(items.id, sql.placeholder("id")))
			.prepare();
	const [first, second] = [byId(), byId()];
	expect(first.all({ id: 1 }).concat(second.all({ id: 2 }), first.all({ id: 1 }))).toEqual([
		{ id: 1, name: "a" },
		{ id: 2, name: "b" },
		{ id: 1, name: "a" },
	]);
	for (let n = 1; n <= STATEMENT_CACHE_SIZE + 5; n++)
		db.select()
			.from(items)
			.where(
				inArray(
					items.id,
					Array.from({ length: n }, (_, i) => i),
				),
			)
			.all();
	expect(first.get({ id: 2 })).toEqual({ id: 2, name: "b" });
});

test("a column added later is seen, and a failed run leaves the statement usable", () => {
	db.insert(items).values({ id: 1, name: "a" }).run();
	expect(db.select().from(items).all()).toHaveLength(1);
	expect(db.all(sql`SELECT * FROM items`)).toEqual([{ id: 1, name: "a" }]);
	client.run("ALTER TABLE items ADD COLUMN extra TEXT DEFAULT 'x'");
	expect(db.all(sql`SELECT * FROM items`)).toEqual([{ id: 1, name: "a", extra: "x" }]);
	const insert = (id: number) => db.insert(items).values({ id, name: "n" }).run();
	expect(() => insert(1)).toThrow();
	insert(2);
	db.transaction((tx) => {
		tx.insert(items).values({ id: 3, name: "n" }).run();
	});
	expect(() =>
		db.transaction((tx) => {
			tx.insert(items).values({ id: 4, name: "n" }).run();
			throw new Error("roll back");
		}),
	).toThrow("roll back");
	expect(db.select({ id: items.id }).from(items).all()).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
});
