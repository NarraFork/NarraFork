import { expect, test } from "bun:test";
import { migrate } from "drizzle-orm/bun-sql/migrator";
import { withPostgres } from "../../../tests/db/pg-test-harness";
import { createPostgresClient } from "../../db/postgres-client";
import { readHistoryDetail } from "../narrator-history-detail";

// Exercise the service port, not the SQLite-only narrator HTTP surface.
(process.env.PG_INTEGRATION === "1" ? test : test.skip)(
	"PostgreSQL history detail: held reference, text-only projection, keysets and revocation",
	async () => {
		let callbackError: unknown;
		const result = await withPostgres(async ({ port, credentials }) => {
			const url = `postgres://${encodeURIComponent(credentials.user)}:${encodeURIComponent(credentials.password)}@127.0.0.1:${port}/${credentials.database}`;
			const client = createPostgresClient({ driver: "bun-sql", url, max: 1 });
			const { sql } = client;
			try {
				await migrate(client.db, { migrationsFolder: "drizzle-postgres" } as Parameters<
					typeof migrate
				>[1]);
				await sql.unsafe(
					"INSERT INTO narrators(id, created_at, updated_at) VALUES ('author','now','now'),('fork','now','now')",
				);
				await sql.unsafe(`INSERT INTO narrator_messages(id,narrator_id,role,content_json,content_text,created_at) VALUES
					('large','author','assistant','[]',repeat('𐐀',32768)||'尾','now'),
					('small','author','assistant','[{"type":"text","text":"正文","providerMetadata":{"key":"SECRET"}}]',NULL,'now')`);
				await sql.unsafe(`INSERT INTO narrator_message_refs(id,narrator_id,message_id,seq) VALUES
					('a','fork','large',1),('b','fork','small',2)`);
				await sql.unsafe(`INSERT INTO narrator_tool_calls(id,narrator_id,message_id,tool_use_id,tool_name,status,input_json,is_file_history_checkpoint,created_at)
					SELECT lpad(i::text,3,'0'),'author','large',i::text,'Read','success',repeat('SECRET', 10000),i=0,'now'
					FROM generate_series(0,51) AS i`);
				async function read(messageId: string, cursors = {}, authorize = async () => {}) {
					const [row] = await sql.unsafe(
						"SELECT body_revision, state_revision FROM narrator_messages WHERE id = $1",
						[messageId],
					);
					return readHistoryDetail(
						"fork",
						messageId,
						{
							bodyRevision: String(row.body_revision),
							stateRevision: String(row.state_revision),
							...cursors,
						},
						new AbortController().signal,
						authorize,
						{ backend: "postgres", client: sql },
					);
				}
				expect(await read("small")).toEqual({
					text: "正文",
					nextOffset: null,
					tools: [],
					nextToolId: null,
				});
				const first = await read("large");
				expect(first.nextOffset).toBe(32768);
				expect(first.nextToolId).toBe("050");
				expect(first.tools).toHaveLength(50);
				expect(await read("large", { offset: "32768", afterToolId: "050" })).toEqual({
					text: "尾",
					nextOffset: null,
					tools: [{ id: "051", toolName: "Read", toolUseId: "51", status: "success" }],
					nextToolId: null,
				});
				const denied = await read("large", {}, async () => {
					await sql.unsafe(
						"UPDATE narrator_message_refs SET segment_compact_id='hidden' WHERE id='a'",
					);
				}).catch((error: unknown) => error);
				expect(denied).toMatchObject({ statusCode: 404 });
				return { status: "verified" as const };
			} catch (error) {
				callbackError = error;
				throw error;
			} finally {
				await client.close();
			}
		});
		if (callbackError) throw callbackError;
		expect(result.status).toBe("verified");
	},
	120_000,
);
