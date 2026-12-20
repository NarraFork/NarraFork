import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { HISTORY_DETAIL_MAX_BYTES, type HistoryDetailPage } from "@shared/history-display";
import { Hono } from "hono";
import { cleanDb } from "../../../tests/setup";
import { buildAppErrorResponse } from "../../lib/app-error-response";
import * as pool from "../../lib/db-worker/pool";
import { NotFoundError } from "../../lib/errors";
import { getNarratorWorkerTestDb } from "../../services/__tests__/narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite, activeDatabaseBackend: "sqlite" }));
const { narratorRoutes } = await import("../narrators");
const { readHistoryDetail } = await import("../../services/narrator-history-detail");
const app = new Hono();
app.use("*", async (c, next) => {
	c.set("user", { sub: "alice", role: "user", iat: 0, exp: 0 });
	await next();
});
app.route("/api/narrators", narratorRoutes);
app.onError(
	(error, c) => buildAppErrorResponse(error, c) ?? c.json({ error: "Internal error" }, 500),
);
const path = "/api/narrators/fork/history-detail/shared";
// Inserting the envelope bumps the model-history body revision to 1.
const query = { bodyRevision: "1", stateRevision: "0" };
const versions = new URLSearchParams(query).toString();
const noOp = async () => {};

beforeEach(() => {
	cleanDb(sqlite);
	sqlite.run(`INSERT INTO users(id,username,password_hash,created_at) VALUES
		('alice','alice','unused','now'), ('bob','bob','unused','now')`);
	sqlite.run(`INSERT INTO narrators(id,owner_user_id,visibility,created_at,updated_at) VALUES
		('author','bob','private','now','now'), ('fork','alice','private','now','now'),
		('empty','alice','private','now','now')`);
});
afterEach(() => mock.restore());
afterAll(async () => {
	mock.module("../../db", () => realDb);
	await fixture.close();
});

function seed(text: string | null, content: unknown[] = []) {
	sqlite.run(
		`INSERT INTO narrator_messages(id,narrator_id,role,content_json,content_text,created_at)
		VALUES ('shared','author','assistant',?,?,'now')`,
		[JSON.stringify(content), text],
	);
	sqlite.run(`INSERT INTO narrator_message_refs(id,narrator_id,message_id,seq) VALUES
		('original','author','shared',1),('visible','fork','shared',3)`);
}

async function page(suffix = "", revision = versions): Promise<HistoryDetailPage> {
	const response = await app.request(`${path}?${revision}${suffix}`);
	expect(response.status).toBe(200);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	const raw = await response.text();
	expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(HISTORY_DETAIL_MAX_BYTES);
	expect(raw).not.toContain("SECRET");
	return JSON.parse(raw);
}

test("fork reads Unicode text independently of real-id tool pages, off-main without tool I/O or a sort", async () => {
	const first = `${"\u0001".repeat(32767)}𐐀`;
	seed(`${first}尾𐐀`, [{ type: "file_reference", snapshot: "SECRET".repeat(300_000) }]);
	const add = sqlite.query(`INSERT INTO narrator_tool_calls
		(id,narrator_id,message_id,tool_use_id,tool_name,status,is_file_history_checkpoint,is_internal,input_json,created_at)
		VALUES (?,'author','shared',?,'Bash','success',?,?,?,'now')`);
	add.run("a", "checkpoint", 1, 0, null);
	add.run("b", "internal", 0, 1, null);
	const raw = JSON.stringify({ nested: "SECRET".repeat(200_000) });
	for (let i = 51; i >= 0; i--)
		add.run(`tool-${String(i).padStart(2, "0")}`, `use-${i}`, 0, 0, i ? null : raw);
	sqlite.run(
		"INSERT INTO narrator_tool_outputs (tool_call_id, output_json) VALUES ('tool-00', ?)",
		[raw],
	);
	const dispatch = spyOn(pool, "runReadTask");
	const prepare = spyOn(sqlite, "prepare");
	const query = spyOn(sqlite, "query");
	const initial = await page();
	expect(initial.text === first).toBe(true);
	expect(initial.nextOffset).toBe(32768);
	expect(initial.nextToolId).toBe("tool-49");
	expect(initial.tools).toHaveLength(50);
	expect(initial.tools[0]).toEqual({
		id: "tool-00",
		toolUseId: "use-0",
		toolName: "Bash",
		status: "success",
	});
	const textOnly = await page(`&offset=${initial.nextOffset}`);
	expect(textOnly).toEqual({ ...initial, text: "尾𐐀", nextOffset: null });
	const end = await page(`&offset=${initial.nextOffset}&afterToolId=${initial.nextToolId}`);
	expect(end.text).toBe(textOnly.text);
	expect(end.tools.map((row) => row.id)).toEqual(["tool-50", "tool-51"]);
	expect(end.nextToolId).toBeNull();
	expect(prepare).not.toHaveBeenCalled();
	expect(query).not.toHaveBeenCalled();
	const reads = dispatch.mock.calls.filter(
		([, , opts]) => opts?.diagnosticSource === "narrator.history-detail",
	);
	expect(reads).toHaveLength(9);
	for (const [, task, options] of reads) {
		expect(options?.signal).toBeInstanceOf(AbortSignal);
		expect(task.kind).toBe("selectValues");
		if (task.kind !== "selectValues") throw new Error("Missing strict worker read");
		expect(task.sql).not.toMatch(/input_json|output_json|provider_meta|original_content_json/i);
		if (!task.sql.includes("narrator_tool_calls")) continue;
		expect(task.maxRows).toBe(51);
		const plan = sqlite
			.query(`EXPLAIN QUERY PLAN ${task.sql}`)
			.all(...(task.params as (string | number)[]));
		expect(JSON.stringify(plan)).toContain("idx_toolcalls_context_id");
		expect(JSON.stringify(plan)).not.toContain("TEMP B-TREE");
	}
});

test("no flat text: only small unambiguous text elements are projected", async () => {
	seed(null, [{ type: "text", text: "正文", providerMetadata: { secret: "SECRET" } }]);
	expect(await page()).toEqual({ text: "正文", nextOffset: null, tools: [], nextToolId: null });
});

test("rows-only body uses the sole current output block and no original or provider data", async () => {
	sqlite.run(`INSERT INTO narrator_messages(id,narrator_id,role,content_json,body_format,body_rows_only,created_at)
		VALUES ('shared','author','assistant','[]',2,1,'now')`);
	sqlite.run(
		"INSERT INTO narrator_message_refs(id,narrator_id,message_id,seq) VALUES ('visible','fork','shared',1)",
	);
	sqlite.run(`INSERT INTO narrator_blocks(id,message_id,ordinal,kind,payload,provider_meta,created_at)
		VALUES ('b','shared',2,'output','{"raw":[{"type":"text","text":"block"}]}','{"key":"SECRET"}','now')`);
	// Inserting the output block advances body_revision again.
	expect((await page("", "bodyRevision=2&stateRevision=0")).text).toBe("block");
	sqlite.run(`INSERT INTO narrator_blocks(id,message_id,ordinal,kind,payload,created_at)
		VALUES ('c','shared',3,'reasoning','{"raw":[{"type":"reasoning","text":"SECRET"}]}','now')`);
	expect((await page("", "bodyRevision=3&stateRevision=0")).text).toBeNull();
});

test("a single text block larger than the timeline budget stays readable in slices", async () => {
	const body = "页".repeat(500_000);
	seed(null, [{ type: "text", text: body, providerMetadata: { secret: "SECRET" } }]);
	const first = await page();
	expect(first.nextOffset).toBe(32768);
	expect(first.text === body.slice(0, 32768)).toBe(true);
	expect(await page("&offset=499999")).toMatchObject({ text: "页", nextOffset: null });
});

test("absent flat text never causes an oversized JSON block to be decoded", async () => {
	seed(null, [{ type: "text", text: "SECRET".repeat(800_000) }]);
	expect((await page()).text).toBeNull();
});

test.each(["reasoning", "file_reference", "tool_use"])(
	"never interprets %s as a text block",
	async (type) => {
		seed(null, [{ type, text: "SECRET" }]);
		expect(await page()).toEqual({ text: null, nextOffset: null, tools: [], nextToolId: null });
	},
);

test("the public share token cannot open either a private detail or an anonymous equivalent", async () => {
	seed("SECRET");
	const { app: sessionApp } = await import("../../app");
	const { createPublicShare } = await import("../../services/public-narrator-share-service");
	const { share, token } = await createPublicShare(
		"fork",
		{ userId: "alice", isAdmin: false },
		{ guestName: "Guest" },
	);
	const auth = { headers: { Authorization: `Share ${token}` } };
	const restricted = await sessionApp.request(`${path}?${versions}`, auth);
	expect(restricted.status).toBe(401);
	const publicResponse = await sessionApp.request(
		`/api/public/narrator-shares/${share.id}/history-detail/shared?${versions}`,
		auth,
	);
	expect(publicResponse.status).toBe(404);
	expect(await publicResponse.json()).toMatchObject({ code: "PUBLIC_SHARE_NOT_FOUND" });
});

test("oversized opaque tool identifiers are rejected, never silently shortened", async () => {
	seed(null);
	sqlite.run(
		`INSERT INTO narrator_tool_calls(id,narrator_id,message_id,tool_use_id,tool_name,status,created_at)
		VALUES ('tool','author','shared',?,'Read','success','now')`,
		["SECRET".repeat(100)],
	);
	const response = await app.request(`${path}?${versions}`);
	expect(response.status).toBe(413);
	expect(await response.json()).toMatchObject({ code: "HISTORY_DETAIL_TOO_LARGE" });
});

test("private gate, visible ref and exact revisions are mandatory", async () => {
	seed("SECRET");
	for (const query of [
		"",
		"stateRevision=0",
		"bodyRevision=0",
		`${versions}&offset=-1`,
		`${versions}&offset=2.4`,
		`${versions}&afterToolId=`,
		`${versions}&afterToolId=${"i".repeat(129)}`,
		"bodyRevision=0x1&stateRevision=0",
	]) {
		expect((await app.request(`${path}?${query}`)).status).toBe(400);
	}
	for (const stale of ["bodyRevision=0&stateRevision=0", "bodyRevision=1&stateRevision=1"]) {
		const response = await app.request(`${path}?${stale}`);
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({ code: "HISTORY_DETAIL_CHANGED" });
	}
	for (const id of ["author", "empty"]) {
		expect((await app.request(`${path.replace("fork", id)}?${versions}`)).status).toBe(404);
	}
	sqlite.run("UPDATE narrator_message_refs SET segment_compact_id='compact' WHERE id='visible'");
	expect((await app.request(`${path}?${versions}`)).status).toBe(404);
});

test.each([
	["UPDATE narrator_messages SET body_revision=body_revision+1 WHERE id='shared'", 409],
	["UPDATE narrator_messages SET state_revision=state_revision+1 WHERE id='shared'", 409],
	["UPDATE narrator_message_refs SET id='new-ref' WHERE id='visible'", 409],
	["UPDATE narrator_message_refs SET segment_compact_id='hidden' WHERE id='visible'", 404],
	["DELETE FROM narrator_message_refs WHERE id='visible'", 404],
	["", 404],
] as const)("post-read fence catches %s", async (change, statusCode) => {
	seed("SECRET");
	const error = await readHistoryDetail(
		"fork",
		"shared",
		query,
		new AbortController().signal,
		async () => {
			if (!change) throw new NotFoundError("Narrator", "fork");
			sqlite.run(change);
		},
	).catch((error: unknown) => error);
	expect(error).toMatchObject({ statusCode });
});

test.each([
	[new pool.WorkersUnavailableError("disabled"), 503],
	[new pool.WorkersUnavailableError("worker_unavailable"), 503],
	[new pool.DbReadTaskExecutionError("crashed"), 503],
	[new pool.DbReadTaskTimeoutError("expired"), 504],
] as const)("worker failures never run an inline read (%s)", async (failure, statusCode) => {
	seed("SECRET");
	spyOn(pool, "runReadTask").mockRejectedValue(failure);
	const prepare = spyOn(sqlite, "prepare");
	const nativeQuery = spyOn(sqlite, "query");
	const error = await readHistoryDetail(
		"fork",
		"shared",
		query,
		new AbortController().signal,
		noOp,
	).catch((error: unknown) => error);
	expect(error).toMatchObject({ statusCode });
	expect(prepare).not.toHaveBeenCalled();
	expect(nativeQuery).not.toHaveBeenCalled();
});
