import { afterAll, expect, test } from "bun:test";
import { migrate } from "drizzle-orm/bun-sql/migrator";
import { createPostgresClient } from "../../../server/db/postgres-client";
import { readDomainTask } from "../../../server/db/worker-read";
import { createDomainReadParams } from "../../../server/lib/db-worker/domain-protocol";
import { runRecallPgProjection } from "../../../server/lib/db-worker/recall-pg-projection-client";
import {
	type RecallConversationInput,
	recallConversationQueries,
	type RecallConversationSnapshot,
} from "../../../server/lib/db-worker/recall-reader";
import { getNarratorWorkerTestDb } from "../../../server/services/__tests__/narrator-worker-fixture";
import { withPostgres } from "../../db/pg-test-harness";

const fixture = getNarratorWorkerTestDb();
await fixture.ready;
afterAll(() => fixture.close());
const { sqlite } = fixture;
const seed = [
	`INSERT INTO narrators(id, created_at, updated_at) VALUES ('owner','now','now'),('noise','now','now')`,
	`INSERT INTO narrators(id, refs_inherited_from, refs_backfill_cursor, created_at, updated_at)
	 VALUES ('fork','owner',5,'now','now')`,
	`INSERT INTO narrator_messages(id, narrator_id, role, origin, content_text, content_json, created_at, turn_id, body_revision)
	 VALUES ('a','owner','user','user','request','[{"type":"text","text":"request"}]','01',NULL,3),
	 ('b','owner','user',NULL,'notice','[{"type":"tool_loaded"}]','02',NULL,0),
	 ('c','owner','assistant',NULL,NULL,'[]','03',NULL,0),
	 ('d','owner','assistant','assistant',NULL,'[]','04','turn',0),
	 ('e','owner','user','user','hidden-answer','[{"type":"system_injection","source":"async_question"}]','05',NULL,0),
	 ('f','owner','user','user','unrelated','[{"type":"system_injection"}]','06',NULL,0),
	 ('g','owner','user','system','reminder','[]','07',NULL,0),
	 ('h','owner','user',NULL,'compact','[]','08',NULL,0),
	 ('i','owner','assistant',NULL,'reply','[]','09','turn',7),
	 ('j','owner','assistant',NULL,NULL,'[]','10',NULL,0),
	 ('k','owner','assistant',NULL,NULL,'[]','11',NULL,0),
	 ('l','fork','assistant',NULL,'own','[]','12','private-trigger',0)`,
	`INSERT INTO narrator_message_refs(id,narrator_id,message_id,seq,is_compact)
	 SELECT 'ref-' || id,narrator_id,id,CASE WHEN id IN ('a','b','c','d') THEN 4 ELSE 5 END,
	 CASE WHEN id='h' THEN 1 ELSE 0 END FROM narrator_messages WHERE narrator_id IN ('owner','fork')`,
	`INSERT INTO narrator_turns(id,narrator_id,status,trigger_message_id,started_at)
	 VALUES ('turn','owner','completed','a','01'),('private-trigger','fork','completed','e','05')`,
	`INSERT INTO narrator_tool_calls(id,narrator_id,message_id,tool_use_id,tool_name,input_json,status,permission_decided_by,created_at)
	 VALUES ('read','owner','c','read-use','Read','{}','success',NULL,'03'),
	 ('ask','owner','d','ask-use','AskUserQuestion','{"questions":[{"header":"Select"}]}','success','auto','04'),
	 ('bash','owner','d','bash-use','Bash','{}','success',NULL,'04'),
	 ('ui','owner','j','ui-use','GenUI','{"action":"request","source":"private-source"}','success',NULL,'10'),
	 ('plan','owner','k','plan-use','ExitPlanMode','{"plan":"private-plan"}','success','reflection','11')`,
	`INSERT INTO narrator_questions(id,narrator_id,tool_call_id,tool_use_id,questions_json,answers_json,status,answer_message_id,decided_by,created_at)
	 VALUES ('q','owner','ask','ask-use','[]','{"private":"answer-json"}','answered','e','original-user','04')`,
];
for (const sql of seed) sqlite.run(sql);
const base: RecallConversationInput = {
	narratorId: "owner",
	messageId: null,
	limit: 10,
	dialogue: true,
	includeToolCalls: true,
};
function read(options: Partial<RecallConversationInput> = {}) {
	return readDomainTask(
		sqlite,
		"recallConversation",
		{ ...base, ...options },
		{
			executionPolicy: "worker-required",
		},
	);
}
const ids = (result: RecallConversationSnapshot) => result.rows.map(({ id }) => id);

async function checkHistory(page: typeof read) {
	const all = await page();
	expect(ids(all)).toEqual(["a", "d", "e", "i", "j", "k"]);
	expect(all.rows[2]).toMatchObject({ questionMessageId: "d", origin: "user" });
	// Inserting its first ref advances the seeded body revision once on both databases.
	expect(all.rows[3]).toMatchObject({ inherited: false, triggerMessageId: "a", bodyRevision: 8 });
	expect(all.tools).toMatchObject([
		{
			tool_use_id: "ask-use",
			summary: "Select",
			permissionDecidedBy: "auto",
			questionStatus: "answered",
			questionDecidedBy: "original-user",
			answerMessageId: "e",
		},
		{ tool_use_id: "ui-use", summary: "Canvas request" },
		{ tool_use_id: "plan-use", summary: "Plan ready", permissionDecidedBy: "reflection" },
	]);
	expect(JSON.stringify(all)).not.toMatch(/answer-json|private-source|private-plan/);
	const fork = await page({ narratorId: "fork" });
	expect(ids(fork)).toEqual(["a", "d", "l"]);
	expect(fork.rows[1]).toMatchObject({ inherited: true, triggerMessageId: "a" });
	expect(fork.rows[2]).not.toHaveProperty("triggerMessageId");
	expect(fork.tools).toMatchObject([
		{
			tool_use_id: "ask-use",
			questionStatus: null,
			questionDecidedBy: null,
			answerMessageId: null,
		},
	]);
	expect(JSON.stringify(fork)).not.toMatch(/hidden-answer|original-user/);
	expect((await page({ narratorId: "fork", messageId: "e" })).messageMissing).toBe(true);
}

test("worker loads dialogue with scoped question, answer and trigger links", () =>
	checkHistory(read));

test("standalone dialogue bounds refs on the sequence index and follows indexed question links", () => {
	const plan = recallConversationQueries(base);
	let step = plan.next();
	const details: string[] = [];
	while (!step.done) {
		const { sql, params } = step.value;
		const explain = sqlite.query<{ detail: string }, typeof params>(`EXPLAIN QUERY PLAN ${sql}`);
		details.push(...explain.all(...params).map((row) => row.detail));
		step = plan.next(sqlite.query<Record<string, unknown>, typeof params>(sql).all(...params));
	}
	expect(details.join("\n")).toContain("idx_narrator_refs_seq");
	expect(details.join("\n")).toContain("idx_narrator_questions_answer_message");
	const toolReads = details.filter((detail) => /^(SCAN|SEARCH) tc\b/.test(detail));
	expect(toolReads.length).toBeGreaterThan(0);
	for (const detail of toolReads) expect(detail).toMatch(/\b(?:message_id|id)=\?/);
});

test("filters and around anchors span tool-only rows; raw history is unchanged", async () => {
	expect(ids(await read({ senderKinds: ["human"] }))).toEqual(["a", "e"]);
	expect(ids(await read({ direction: "around", messageId: "c", limit: 3 }))).toEqual([
		"a",
		"d",
		"e",
	]);
	const first = await read({ direction: "newer", limit: 1 });
	expect(first.pagination).toMatchObject({
		hasOlder: false,
		hasNewer: true,
		newerCursor: { seq: 4, messageId: "a" },
	});
	const next = await read({ direction: "newer", cursor: first.pagination.newerCursor!, limit: 1 });
	expect(ids(next)).toEqual(["d"]);
	expect(ids(await read({ cursor: next.pagination.olderCursor!, limit: 1 }))).toEqual(["a"]);
	const raw = await read({ dialogue: false, limit: 20 });
	expect(raw.rows).toHaveLength(11);
	expect(raw.rows[0]).not.toHaveProperty("bodyRevision");
	expect(raw.tools).toHaveLength(5);
	expect(() =>
		createDomainReadParams("recallConversation", { ...base, dialogue: 1 } as never),
	).toThrow();
});

test("a materialized fork links an earlier receipt without exposing a later supplement", async () => {
	sqlite.exec(`INSERT INTO narrators(id,parent_narrator_id,fork_message_id,created_at,updated_at)
		VALUES ('copy','owner','d','now','now');
		INSERT INTO narrator_messages(id,narrator_id,role,origin,content_text,content_json,created_at)
		VALUES ('prior','owner','user','user','initial answer','[{"type":"system_injection"}]','04');
		INSERT INTO narrator_message_refs(id,narrator_id,message_id,seq)
		VALUES ('copy-ref-a','copy','a',1),('copy-ref-d','copy','d',2),('copy-ref-prior','copy','prior',3);
		INSERT INTO narrator_question_events(question_id,message_id,kind,created_at)
		VALUES ('q','prior','answer','04');`);
	const copy = await read({ narratorId: "copy" });
	expect(ids(copy)).toEqual(["a", "d", "prior"]);
	expect(copy.rows[2]).toMatchObject({ inherited: true, questionMessageId: "d" });
	expect(copy.tools).toMatchObject([
		{ tool_use_id: "ask-use", questionStatus: null, answerMessageId: null },
	]);
});

test("a capped, empty scan can continue through same-seq noise in both directions", async () => {
	sqlite.exec(`WITH RECURSIVE nums(n) AS (VALUES (0) UNION ALL SELECT n+1 FROM nums WHERE n < 1100)
		INSERT INTO narrator_messages(id, narrator_id, role, content_json, content_text, created_at)
		SELECT 'noise-' || printf('%04d', n), 'noise', 'assistant', '[]', CASE WHEN n = 550 THEN 'middle' END, 'now' FROM nums;
		INSERT INTO narrator_message_refs(id,narrator_id,message_id,seq)
		SELECT 'ref-' || id,narrator_id,id,9 FROM narrator_messages WHERE narrator_id='noise';`);
	for (const direction of ["older", "newer"] as const) {
		const options = { narratorId: "noise", direction, limit: 1 };
		const empty = await read(options);
		expect(empty.rows).toEqual([]);
		expect(empty.scanTruncated).toBe(true);
		expect(direction === "older" ? empty.pagination.hasOlder : empty.pagination.hasNewer).toBe(
			true,
		);
		const cursor =
			direction === "older" ? empty.pagination.olderCursor : empty.pagination.newerCursor;
		expect(cursor?.seq).toBe(9);
		const middle = await read({ ...options, cursor: cursor! });
		expect(ids(middle)).toEqual(["noise-0550"]);
		const last = await read({
			...options,
			cursor: (direction === "older"
				? middle.pagination.olderCursor
				: middle.pagination.newerCursor)!,
		});
		expect(last.rows).toEqual([]);
		expect(direction === "older" ? last.pagination.hasOlder : last.pagination.hasNewer).toBe(false);
	}
});

(process.env.PG_INTEGRATION === "1" ? test : test.skip)(
	"real PG uses identical dialogue scope and bounded summary projection",
	async () => {
		let failure: unknown;
		const result = await withPostgres(async ({ port, credentials }) => {
			const url = `postgres://${credentials.user}:${encodeURIComponent(credentials.password)}@127.0.0.1:${port}/${credentials.database}`;
			const client = createPostgresClient({ driver: "bun-sql", url, max: 1 });
			try {
				await migrate(client.db, { migrationsFolder: "drizzle-postgres" });
				for (const sql of seed) await client.sql.unsafe(sql);
				await checkHistory(async (options) => {
					const plan = recallConversationQueries({ ...base, ...options }, true);
					let step = plan.next();
					while (!step.done) {
						const { sql, params } = step.value;
						expect(sql).not.toMatch(/::jsonb?\b|answers_json|output_json|questions_json/);
						const rows = await client.sql.unsafe(sql, params as never);
						step = plan.next(
							sql.includes("recall_summary_input")
								? await runRecallPgProjection<Record<string, unknown>[]>(async () => ({
										kind: "summaries",
										rows,
									}))
								: rows,
						);
					}
					return step.value;
				});
				return { status: "verified" };
			} catch (error) {
				failure = error;
				throw error;
			} finally {
				await client.close();
			}
		});
		if (failure) throw failure;
		expect(result.status).toBe("verified");
	},
	120_000,
);
