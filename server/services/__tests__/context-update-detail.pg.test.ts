/**
 * The context update inspector's row read against a real PostgreSQL: the ref join, the
 * `octet_length` size check on the legacy text body and the host-role check run in the
 * database, so a type mismatch in that SQL fails here.
 *
 * Gated by PG_INTEGRATION=1: when integration is requested, an unavailable database must
 * FAIL the test, never pass as "blocked".
 */
import { afterAll, expect, mock, test } from "bun:test";
import { renderContextUpdate } from "@shared/prefix-context";
import type { PgRemoteDatabase } from "drizzle-orm/pg-proxy";
import { drizzle as drizzleProxy } from "drizzle-orm/pg-proxy";
import { migrate } from "drizzle-orm/pg-proxy/migrator";
import { migrationScript, psqlProxyCallback } from "../../../tests/db/pg-baseline-model";
import { withPostgres } from "../../../tests/db/pg-test-harness";
import * as pg from "../../db/postgres-schema";

const realDb = { ...(await import("../../db")) };
// The read takes `postgresRuntime.client.db` at call time; the client is set once the
// harness database exists.
const runtime: { client: { db: unknown } } = { client: { db: undefined } };
mock.module("../../db", () => ({ ...realDb, postgresRuntime: runtime }));
const realSnapshots = { ...(await import("../narrator-prefix-snapshots")) };
const changes = [{ key: "instructions.project", value: "Use tabs." }];
mock.module("../narrator-prefix-snapshots", () => ({
	...realSnapshots,
	getPrefixJson: async (hash: string) => {
		if (hash !== "snapshot-1") throw new Error("Prefix snapshot not found");
		return { changes, modelText: renderContextUpdate(changes) };
	},
}));
const { readContextUpdateDetail } = await import("../context-update-detail");
const { createPostgresClient } = await import("../../db/postgres-client");
afterAll(() => {
	mock.module("../../db", () => realDb);
	mock.module("../narrator-prefix-snapshots", () => realSnapshots);
	mock.restore();
});

const NOW = "2026-12-15T00:00:00.000Z";
const NOTICE = "Context updated: instructions.project";

test.skipIf(process.env.PG_INTEGRATION !== "1")(
	"PostgreSQL reads a context update row through its narrator's history only",
	async () => {
		const result = await withPostgres(async ({ port, exec }) => {
			const proxyDb = drizzleProxy(psqlProxyCallback(exec)) as unknown as PgRemoteDatabase;
			await migrate(
				proxyDb,
				async (queries) => {
					const applied = await exec(migrationScript(queries));
					if (applied.code !== 0) throw new Error(`migration failed: ${applied.stderr}`);
				},
				{ migrationsFolder: "drizzle-postgres" },
			);
			const password = "context-update-detail-test";
			await exec(`ALTER ROLE CURRENT_USER PASSWORD '${password}';`);
			const user = (await exec("SELECT current_user;")).stdout.trim();
			const client = createPostgresClient({
				driver: "bun-sql",
				url: `postgres://${encodeURIComponent(user)}:${password}@127.0.0.1:${port}/nf_harness`,
				max: 2,
				idleTimeout: 1,
				maxLifetime: 60,
				connectTimeout: 10,
			});
			runtime.client.db = client.db;
			try {
				const db = client.db;
				for (const id of ["host", "other"])
					await db.insert(pg.narrators).values({ id, createdAt: NOW, updatedAt: NOW });
				const message = async (id: string, role: string, contentJson: unknown, text = "") => {
					await db.insert(pg.narratorMessages).values({
						id,
						narratorId: "host",
						role,
						contentJson,
						contentText: text,
						createdAt: NOW,
					});
					await db
						.insert(pg.narratorMessageRefs)
						.values({ id: `${id}-ref`, narratorId: "host", messageId: id, seq: id.length });
				};
				const update = (snapshotRef: string) => [
					{ type: "text", text: NOTICE },
					{ type: "context_update", epochId: "e1", changes: [], snapshotRef },
				];
				await message("update", "sys", update("snapshot-1"), NOTICE);
				await message("user-row", "user", update("snapshot-1"), NOTICE);
				await message("big-update", "sys", update("snapshot-1"), "x".repeat(70 * 1024));
				await message("gone-update", "sys", update("snapshot-2"), NOTICE);
				const read = (narratorId: string, messageId: string) =>
					readContextUpdateDetail(narratorId, messageId, new AbortController().signal);

				expect(await read("host", "update")).toEqual({
					keys: ["instructions.project"],
					text: renderContextUpdate(changes),
					truncated: false,
				});
				// Not through a narrator whose history doesn't hold the row.
				await expect(read("other", "update")).rejects.toThrow();
				// Not a host row, larger than a notice row, or its snapshot gone.
				await expect(read("host", "user-row")).rejects.toThrow();
				await expect(read("host", "big-update")).rejects.toThrow();
				await expect(read("host", "gone-update")).rejects.toThrow();
				return "ok";
			} catch (error) {
				// The harness reports only "callback failed"; keep the assertion that failed.
				console.error("Context update detail PostgreSQL fixture failed", error);
				throw error;
			} finally {
				runtime.client.db = undefined;
				await client.close();
			}
		});
		if (typeof result !== "string") {
			throw new Error(
				`PostgreSQL integration unavailable: ${result.status === "blocked" || result.status === "failed" ? result.reason : "unexpected harness result"}`,
			);
		}
		expect(result).toBe("ok");
	},
	420_000,
);
