import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { PretextDocumentPageResult } from "@frontend/lib/api/types";
import { decodeBlockPage } from "@frontend/lib/block-protocol";
import { NARRATOR_WINDOW_MANIFEST_LIMIT, windowDisplayKey } from "@shared/narrator-window";
import { drizzle as drizzlePg } from "drizzle-orm/pg-proxy";
import { Hono } from "hono";
import { cleanDb } from "../../../tests/setup";
import { captureWorkerRejection, getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
const original = { ...(await import("../../db")) };
const isolated = { ...original, db, sqlite };
mock.module("../../db", () => isolated);
const { narratorService } = await import("../narrator-service");
const { narratorStore } = await import("../narrator-store");
const { narratorRoutes } = await import("../../routes/narrators");
const { buildAppErrorResponse } = await import("../../lib/app-error-response");
const pool = await import("../../lib/db-worker/pool");
const { stopBlockSyncSweep } = await import("../narrator-block-sync");
const manifest = narratorService.getPretextWindowManifest;
const start = { afterSeq: -1 };
const path = "/api/narrators/holder/pretext-document";
const app = new Hono();
app.onError((error, c) => buildAppErrorResponse(error, c) ?? c.json({ error: String(error) }, 500));
app.use("*", async (c, next) => {
	c.set("user", { sub: "viewer", role: "user", iat: 0, exp: Number.MAX_SAFE_INTEGER });
	await next();
});
app.route("/api/narrators", narratorRoutes);

beforeEach(() => {
	cleanDb(sqlite);
	sqlite.run(`INSERT INTO users (id, username, password_hash, created_at)
		VALUES ('viewer','viewer','secret','now'),('other','other','secret','now')`);
	sqlite.run(`INSERT INTO narrators (id, owner_user_id, visibility, created_at, updated_at)
		VALUES ('holder','viewer','private','now','now'),('source','other','private','now','now')`);
});
afterEach(() => mock.restore());
afterAll(async () => {
	stopBlockSyncSweep();
	mock.module("../../db", () => original);
	await fixture.close();
});

function message(id: string, seq: number, parent: string | null = null, holder = "holder") {
	sqlite.run(
		`INSERT INTO narrator_messages(id, narrator_id, parent_tool_use_id, role, content_json, created_at)
		VALUES (?, 'source', ?, 'assistant', '[{"type":"text","text":"not in manifest"}]', 'now')`,
		[id, parent],
	);
	sqlite.run(
		`INSERT INTO narrator_message_refs(id, narrator_id, message_id, seq) VALUES (?, ?, ?, ?)`,
		[`ref-${id}`, holder, id, seq],
	);
}

test("one upward request crosses a folded trace and commits the contiguous older window", async () => {
	const { installCanvasStub } =
		await import("@frontend/components/narrator/vlist/measure/test-canvas-stub");
	const { PretextLayoutCoordinator } =
		await import("@frontend/components/narrator/vlist/pretext-layout-coordinator");
	const { businessTransport } = await import("@frontend/lib/business-transport");
	const { bareRowMetrics } = await import("@shared/pretext-layout/row-metrics");
	const restoreCanvas = installCanvasStub();
	const co = new PretextLayoutCoordinator();
	const requests: URLSearchParams[] = [];
	spyOn(businessTransport, "request").mockImplementation(async (url, init) => {
		requests.push(new URL(url, "http://localhost").searchParams);
		return app.request(url, init);
	});
	try {
		sqlite.transaction(() => {
			for (let i = 0; i < 320; i++) {
				message(`m-${i}`, i * 2);
				if (i >= 120 && i < 220)
					sqlite.run("UPDATE narrator_messages SET content_json=? WHERE id=?", [
						JSON.stringify([
							{ type: "tool_use", name: "Read", id: `read-${i}`, input: { file_path: "file.ts" } },
						]),
						`m-${i}`,
					]);
			}
		})();
		const options = { contentWidth: 360, widthBucket: "360", viewportHeight: 720, lod: 2 as const };
		await co.load("holder", options);
		expect(requests).toHaveLength(1);
		expect(requests[0].has("visibleRows")).toBe(false);
		const before = co.getSnapshot().index!.totalHeight;
		const view = () => ({ scrollTop: 300, pinnedToBottom: false, viewportHeight: 600 });
		expect(await co.loadOlder(options, view)).toBe(200);
		expect(requests).toHaveLength(2);
		expect(Object.fromEntries(requests[1])).toMatchObject({
			beforeSeq: "440",
			historyLod: "2",
			visibleRows: String(Math.ceil(1800 / bareRowMetrics().height)),
		});
		const next = co.getSnapshot();
		expect(next.index!.totalHeight - before).toBeGreaterThan(1800);
		expect(next.input?.messages.map((row) => row.seq)).toEqual(
			Array.from({ length: 300 }, (_, i) => (i + 20) * 2),
		);
		expect(next.input?.hasPrev).toBe(true);
		expect(await co.loadOlder(options, view)).toBe(20);
		expect(requests[2].get("beforeSeq")).toBe("40");
		expect(co.getSnapshot().input?.hasPrev).toBe(false);
	} finally {
		co.cancel();
		restoreCanvas();
	}
});

test("only a bounded compact beforeSeq request can extend the normal 100-ref page", async () => {
	for (const query of [
		"historyLod=2&visibleRows=20",
		"beforeSeq=4&historyLod=2",
		"beforeSeq=4&historyLod=3&visibleRows=1",
		"beforeSeq=4&historyLod=1&visibleRows=513",
		"beforeSeq=4&historyLod=1&visibleRows=20&afterSeq=-1",
	]) {
		expect((await app.request(`${path}?${query}`)).status).toBe(400);
	}
	sqlite.transaction(() => {
		for (let i = 0; i < 520; i++) message(`m-${i}`, i);
	})();
	const query = `${path}?beforeSeq=520&limit=999`;
	const get = async (extra: string) => {
		const response = await app.request(query + extra);
		expect(response.status).toBe(200);
		return (await response.json()) as PretextDocumentPageResult;
	};
	expect((await get("")).minSeq).toBe(420);
	expect((await get("&historyLod=2&visibleRows=100")).minSeq).toBe(420);
	// L1 treats intermediate assistant text as a single round, not 500 replies.
	expect(await get("&historyLod=1&visibleRows=100")).toMatchObject({
		minSeq: 20,
		maxSeq: 519,
		hasPrev: true,
	});
});

test("byte-limited compact windows resume at the admitted suffix, even across sparse seqs", async () => {
	const body = JSON.stringify([{ type: "reasoning", text: "x".repeat(140 * 1024) }]);
	sqlite.transaction(() => {
		for (let i = 0; i < 30; i++) {
			message(`large-${i}`, i * 3);
			sqlite.run("UPDATE narrator_messages SET content_json=? WHERE id=?", [body, `large-${i}`]);
		}
	})();
	const read = async (beforeSeq: number) => {
		const response = await app.request(
			`${path}?beforeSeq=${beforeSeq}&historyLod=2&visibleRows=100`,
		);
		expect(response.status).toBe(200);
		return decodeBlockPage((await response.json()) as PretextDocumentPageResult);
	};
	const first = await read(90);
	expect(first.hasPrev).toBe(true);
	// One 512 KiB projection fits only three; 2 MiB must stop the walk before eight full batches.
	expect(first.messages.length).toBeGreaterThan(3);
	expect(first.messages.length).toBeLessThan(24);
	const next = await read(first.minSeq!);
	const rows = [...next.messages, ...first.messages];
	expect(rows.map((row) => row.seq)).toEqual(
		Array.from({ length: rows.length }, (_, i) => (30 - rows.length + i) * 3),
	);
});
test("empty and sparse fixed windows follow document visibility, not authorship or contiguous seq", async () => {
	expect(await manifest("holder", start)).toEqual({
		kind: "narrator-window",
		throughSeq: -1,
		messageVersion: 0,
		hasNext: false,
		rows: [],
	});
	sqlite.run("UPDATE narrators SET runtime_registration_json = ? WHERE id='holder'", [
		JSON.stringify({
			version: 1,
			historyPlacement: { toolUseId: "history" },
			run: { logicalRunId: "live", deliverTo: { narratorId: "source", toolUseId: "current" } },
		}),
	]);
	message("first", 0);
	message("shared", 105, "history");
	message("nested", 120, "other");
	message("marker", 210);
	message("last", 300, "current");
	message("hidden", 421);
	message("private", 501, null, "source");
	sqlite.run(
		"UPDATE narrator_message_refs SET segment_compact_id = 'marker' WHERE message_id = 'hidden'",
	);
	sqlite.run("UPDATE narrator_message_refs SET is_compact = 1 WHERE message_id = 'marker'");
	const expected = await narratorService.getPretextDocumentPage("holder", start);
	const first = await manifest("holder", { ...start, limit: 2 });
	expect(first).toMatchObject({
		throughSeq: 300,
		hasNext: true,
		messageVersion: expected.messageVersion,
	});
	expect(first.rows.map((row) => row.seq)).toEqual([0, 105]);
	message("arrived", 999);
	const next = await manifest("holder", { afterSeq: 105, limit: 2, throughSeq: first.throughSeq });
	expect(next).toMatchObject({ throughSeq: 300, hasNext: false });
	expect(next.rows.map((row) => row.seq)).toEqual([210, 300]);
	const all = [...first.rows, ...next.rows];
	expect(all.map((row) => row.id)).toEqual(expected.messages.map((message) => message.id));
	expect(all.every((row) => !row.reusable)).toBe(true);
	expect(await manifest("holder", { afterSeq: 300, throughSeq: 300 })).toMatchObject({
		rows: [],
		hasNext: false,
	});
	expect(await manifest("holder", { afterSeq: 300 })).toMatchObject({
		throughSeq: 999,
		rows: [{ id: "arrived" }],
	});
});

test("a racing append cannot move the first ceiling; a changed own-turn placement fails closed", async () => {
	message("first", 1);
	const run = pool.runReadTask;
	let append = true;
	spyOn(pool, "runReadTask").mockImplementation((...args) => {
		const task = args[1];
		if (task.kind === "selectRows" && task.sql.includes("m.body_revision")) {
			if (append) {
				message("new", 3);
				sqlite.run("UPDATE narrator_runtime SET message_version=24 WHERE narrator_id='holder'");
			} else {
				sqlite.run("UPDATE narrators SET runtime_registration_json=? WHERE id='holder'", [
					JSON.stringify({ version: 1, historyPlacement: { toolUseId: "historical" } }),
				]);
			}
		}
		return run(...args);
	});
	expect(await manifest("holder", start)).toMatchObject({
		throughSeq: 1,
		messageVersion: 0,
		hasNext: false,
		rows: [{ id: "first" }],
	});
	append = false;
	expect(await captureWorkerRejection(manifest("holder", start))).toMatchObject({
		code: "DISPLAY_PAGE_REFERENCES_CHANGED",
	});
});

test("a non-unique seq across the page edge cannot be acknowledged as a complete prefix", async () => {
	message("a", 1);
	message("b", 1);
	expect(await captureWorkerRejection(manifest("holder", { ...start, limit: 1 }))).toMatchObject({
		code: "DISPLAY_PAGE_REFERENCES_CHANGED",
	});
});

test("limit+1 and indexed worker seeks avoid bodies and do not borrow a different holder's refs", async () => {
	sqlite.transaction(() => {
		for (let i = 0; i <= NARRATOR_WINDOW_MANIFEST_LIMIT; i++) message(`msg-${i}`, i);
	})();
	const reads: string[] = [];
	const plans: string[] = [];
	const deadlines = new Set<number | undefined>();
	const run = pool.runReadTask;
	spyOn(pool, "runReadTask").mockImplementation((...args) => {
		const [, params, options] = args;
		if (params.kind === "selectRows") {
			reads.push(params.sql);
			deadlines.add(options?.deadlineAt);
			if (params.sql.includes("narrator_message_refs")) {
				const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${params.sql}`).all(...params.params);
				plans.push(JSON.stringify(plan));
			}
		}
		return run(...args);
	});
	const first = await manifest("holder", { ...start, limit: 50000 });
	expect(first.rows).toHaveLength(NARRATOR_WINDOW_MANIFEST_LIMIT);
	expect(first.hasNext).toBe(true);
	expect(reads.join(" ")).not.toMatch(
		/\b(content_json|content_text|input_json|output_json|payload|provider_meta)\b|count\(/i,
	);
	expect(plans).toHaveLength(2);
	for (const plan of plans) expect(plan).toContain("idx_narrator_refs_seq");
	expect(deadlines.size).toBe(1);
	expect([...deadlines][0]).toBeGreaterThan(0);
	expect(JSON.stringify(first)).not.toContain("not in manifest");
});

test("REST display identity matches a sealed text block; unversioned metadata changes invalidate it", async () => {
	const { id } = await narratorStore.openStep("holder", { uuid: "step", session_id: "s" });
	await narratorStore.writeStepItem(id, "holder", {
		type: "text",
		id: "text",
		text: "normal",
		completed: true,
		outputIndex: 0,
	});
	await narratorStore.sealStepMeta(id, { turnUsageJson: { input_tokens: 9 } });
	await narratorStore.appendInput("holder", "next");
	const response = await app.request(`${path}?afterSeq=-1`);
	expect(response.status).toBe(200);
	const page = decodeBlockPage((await response.json()) as PretextDocumentPageResult);
	const cached = page.messages[0];
	const initial = (await manifest("holder", start)).rows[0];
	expect(initial).toMatchObject({
		id,
		reusable: true,
		bodyRevision: cached.bodyRevision,
		stateRevision: cached.stateRevision,
	});
	expect(initial.displayKey).toBeDefined();
	expect(windowDisplayKey(cached)).toEqual(initial.displayKey);
	sqlite.run("UPDATE narrator_messages SET tokens_in=45 WHERE id=?", [id]);
	const changed = (await manifest("holder", start)).rows[0];
	expect(changed.bodyRevision).toBe(initial.bodyRevision);
	expect(changed.displayKey).not.toEqual(windowDisplayKey(cached));
	sqlite.run("UPDATE narrator_messages SET state_revision=state_revision+1 WHERE id=?", [id]);
	expect((await manifest("holder", start)).rows[0].stateRevision).toBe(initial.stateRevision + 1);
	sqlite.run("UPDATE narrator_messages SET commit_sha='change' WHERE id=?", [id]);
	expect((await manifest("holder", start)).rows[0].reusable).toBe(false);
});

test("unverified labels and unbounded or unknown usage details are never reusable or exposed", async () => {
	const { id } = await narratorStore.appendInput("holder", "private-body");
	for (const usage of [{ nested: "private-metadata" }, { input_tokens: "private".repeat(1000) }]) {
		sqlite.run("UPDATE narrator_messages SET turn_usage_json=? WHERE id=?", [
			JSON.stringify(usage),
			id,
		]);
		const current = await manifest("holder", start);
		expect(current.rows[0].reusable).toBe(false);
		expect(JSON.stringify(current)).not.toContain("private");
	}
	sqlite.run("UPDATE narrator_messages SET turn_usage_json=NULL, created_by='viewer' WHERE id=?", [
		id,
	]);
	expect((await manifest("holder", start)).rows[0].reusable).toBe(false);
});

test("a new open block, sync in progress, or new ledger entry invalidates an unchanged envelope", async () => {
	const { id } = await narratorStore.appendInput("holder", "a");
	const row = async () => (await manifest("holder", start)).rows[0];
	const initial = await row();
	expect(initial.reusable).toBe(true);
	sqlite.run(
		`INSERT INTO narrator_blocks(id,message_id,ordinal,kind,phase,payload,created_at)
		VALUES ('new',?,1,'output','open','{}','now')`,
		[id],
	);
	expect(await row()).toEqual({ ...initial, displayKey: undefined, reusable: false });
	sqlite.run("DELETE FROM narrator_blocks WHERE id='new'");
	expect(await row()).toEqual(initial);
	sqlite.run("INSERT INTO narrator_block_sync_queue(message_id) VALUES (?)", [id]);
	expect((await row()).reusable).toBe(false);
	sqlite.run(
		`INSERT INTO narrator_tool_calls(id,narrator_id,message_id,tool_use_id,tool_name,status,created_at)
		VALUES ('tool','source',?,'wire','Bash','success','now')`,
		[id],
	);
	sqlite.run("DELETE FROM narrator_block_sync_queue WHERE message_id=?", [id]);
	expect(await row()).toMatchObject({ reusable: false, bodyRevision: initial.bodyRevision });
});

test("the manifest route validates cursors and checks access both before and after the async read", async () => {
	message("shared", 5);
	const route = `${path}?manifest=1&afterSeq=-1&throughSeq=5&limit=1`;
	const result = await app.request(route);
	expect(result.status).toBe(200);
	expect(result.headers.get("cache-control")).toBe("no-store");
	expect(await result.json()).toEqual(await manifest("holder", start));
	for (const value of [
		"afterSeq=-2",
		"afterSeq=5xx",
		"throughSeq=1.2",
		"limit=0",
		"ids=shared",
		"beforeSeq=9",
	])
		expect((await app.request(`${path}?manifest=1&${value}`)).status).toBe(400);
	const read = spyOn(narratorService, "getPretextWindowManifest").mockImplementation(
		async (...args) => {
			const result = await manifest(...args);
			sqlite.run("UPDATE narrators SET owner_user_id='other' WHERE id='holder'");
			return result;
		},
	);
	for (let i = 0; i < 2; i++) {
		const denied = await app.request(route);
		expect([403, 404]).toContain(denied.status);
		expect(await denied.text()).not.toContain("shared");
	}
	expect(read).toHaveBeenCalledTimes(1);
});

test("cancelled or failed worker reads do not return partial manifests or retry on the main connection", async () => {
	const cancelled = new AbortController();
	cancelled.abort();
	expect(
		await captureWorkerRejection(manifest("holder", { ...start, signal: cancelled.signal })),
	).toMatchObject({ code: "DISPLAY_PAGE_CANCELLED" });
	const failure = new Error("unavailable");
	const read = spyOn(pool, "runReadTask").mockRejectedValue(failure);
	expect(await captureWorkerRejection(manifest("holder", start))).toBe(failure);
	expect(read).toHaveBeenCalledTimes(1);
});

test("PostgreSQL service uses asynchronous driver SQL and no lazy SQLite lineage", async () => {
	const seen: string[] = [];
	const pg = drizzlePg(async (sql) => {
		seen.push(sql);
		if (sql.includes("n.runtime_registration_json")) return { rows: [[null, 10]] };
		if (sql.includes("ORDER BY r.seq DESC")) return { rows: [[415]] };
		return { rows: [] };
	});
	const runtime = {
		client: { db: { transaction: (read: (tx: typeof pg) => unknown) => read(pg) } },
	};
	mock.module("../../db", () => ({
		...isolated,
		activeDatabaseBackend: "postgres",
		postgresRuntime: runtime,
	}));
	try {
		const read = spyOn(pool, "runReadTask");
		// The general HTTP admission still refuses every PG narrator route before any ACL work.
		const refused = await app.request(`${path}?manifest=1&afterSeq=-1`);
		expect(refused.status).toBe(503);
		expect(await refused.json()).toMatchObject({ code: "POSTGRES_UNSUPPORTED" });
		expect(seen).toHaveLength(0);
		expect(await manifest("holder", start)).toMatchObject({ throughSeq: 415, messageVersion: 10 });
		expect(seen.some((sql) => sql.includes("m.body_revision") && sql.includes("$1"))).toBe(true);
		expect(read).not.toHaveBeenCalled();
	} finally {
		mock.module("../../db", () => isolated);
	}
});

test("reconnected document repairs a tool appended to its anchor while the next tool keeps streaming", async () => {
	const { installCanvasStub } =
		await import("@frontend/components/narrator/vlist/measure/test-canvas-stub");
	const restoreCanvas = installCanvasStub();
	const { PretextLayoutCoordinator } =
		await import("@frontend/components/narrator/vlist/pretext-layout-coordinator");
	const { patchToolLiveOutput } =
		await import("@frontend/components/narrator/vlist/vlist-live-patch");
	const { messageBody } = await import("@shared/narrator-blocks/message-blocks");
	const { NarratorWSManager } = await import("@frontend/lib/narrator-ws-manager");
	const { handleNarratorWS } = await import("../../websocket/narrator-ws");
	const manager = new NarratorWSManager();
	const co = new PretextLayoutCoordinator();
	const wire = manager as unknown as {
		ws: { readyState: 1; send(raw: string): void };
		_dispatchImmediate(frame: Record<string, unknown>): void;
	};
	const serverSocket = {
		data: {
			channel: "narrator",
			connectedAt: Date.now(),
			lastPongAt: Date.now(),
			subscribedNarrators: new Set<string>(),
			catchingUpNarrators: new Map(),
			catchUpBuffers: new Map(),
			userId: "viewer",
		},
		send(raw: string) {
			wire._dispatchImmediate(JSON.parse(raw));
			return Buffer.byteLength(raw);
		},
	} as unknown as Parameters<typeof handleNarratorWS.open>[0];
	const clientFrames: Record<string, unknown>[] = [];
	wire.ws = {
		readyState: 1,
		send(raw) {
			clientFrames.push(JSON.parse(raw));
		},
	};
	const view = () => ({ scrollTop: 0, pinnedToBottom: true, viewportHeight: 720 });
	const ownership = (id: string) => ({ uuid: id, session_id: "session" });
	const write = (id: string, tool: string) =>
		narratorStore.writeStepItem(id, "holder", {
			type: "tool_use",
			name: "Bash",
			id: tool,
			input: { command: "example" },
		});
	const { id } = await narratorStore.openStep("holder", ownership("first"));
	await write(id, "A");
	const options = { contentWidth: 800, widthBucket: "800", viewportHeight: 720, lod: 5 as const };
	const pending = Promise.withResolvers<void>();
	const changed = Promise.withResolvers<void>();
	const projected = () =>
		co.getSnapshot().input?.messages.flatMap((m) => messageBody(m).map((e) => e.id));
	let hold = false;
	const get = async (query: string) => {
		const response = await app.request(`${path}?${query}`);
		if (!response.ok) throw new Error(`history ${response.status}`);
		return response.json();
	};
	await co.load("holder", options, {
		fetchPage: async (_, q) => {
			const params = new URLSearchParams({ limit: String(q.limit) });
			if (q.afterSeq != null) params.set("afterSeq", String(q.afterSeq));
			const result = decodeBlockPage((await get(String(params))) as PretextDocumentPageResult);
			if (hold) {
				changed.resolve();
				await pending.promise;
			}
			return result;
		},
		fetchManifest: async (_, q) => {
			const params = new URLSearchParams({
				manifest: "1",
				limit: String(q.limit),
				afterSeq: String(q.afterSeq),
			});
			if (q.throughSeq != null) params.set("throughSeq", String(q.throughSeq));
			return (await get(String(params))) as Awaited<ReturnType<typeof manifest>>;
		},
	});
	expect(projected()).toEqual(["A"]);
	await write(id, "B");
	const next = await narratorStore.openStep("holder", ownership("next"));
	await write(next.id, "C");
	manager.updateMessageVersion("holder", await narratorService.getMessageVersion("holder"));
	manager.updateLastMessageId("holder", next.id);
	let check: Promise<boolean> | undefined;
	handleNarratorWS.open(serverSocket);
	const handle = manager.subscribe(["holder"], {
		kind: "messages",
		onHistoryRecovery: (phase) => {
			check = co.historyRecovery(phase, view);
		},
	});
	try {
		await Promise.resolve();
		const request = clientFrames[0];
		expect(request.type).toBe("subscribe");
		expect(request).not.toHaveProperty("version");
		expect(request).not.toHaveProperty("catchUpCursor");
		const subscribe = () =>
			handleNarratorWS.message(
				serverSocket,
				request as Parameters<typeof handleNarratorWS.message>[1],
			);
		await subscribe();
		expect(await check).toBe(true);
		expect(projected()).toEqual(["A", "B", "C"]);
		hold = true;
		manager.checkSync("holder");
		await changed.promise;
		for (let i = 1; i <= 20; i++)
			expect(
				co.applyLivePatch((rows) => patchToolLiveOutput(rows, "C", { output: `line-${i}` }), view),
			).toBe(true);
		pending.resolve();
		expect(await check).toBe(true);
		expect(projected()).toEqual(["A", "B", "C"]);
		expect(messageBody(co.getSnapshot().input?.messages.at(-1))[0]._streamingOutput).toBe(
			"line-20",
		);
	} finally {
		pending.resolve();
		manager.unsubscribe(handle);
		co.cancel();
		handleNarratorWS.close(serverSocket);
		restoreCanvas();
	}
}, 15000);
