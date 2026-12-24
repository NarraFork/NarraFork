import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { postgresPlaceholders } from "../context-composition-history";

mock.module("../../db", () => ({
	activeDatabaseBackend: "sqlite",
	sqlite: null,
	db: null,
	postgresRuntime: null,
}));
const { createContextCharacterService } = await import("../narrator-context-composition");

let database: Database;
let service: ReturnType<typeof createContextCharacterService>;

beforeEach(() => {
	database = new Database(":memory:");
	database.run(`CREATE TABLE narrators (
		id TEXT PRIMARY KEY, type TEXT DEFAULT 'primary', variant TEXT DEFAULT 'primary',
		parent_narrator_id TEXT, runtime_registration_json TEXT, context_char_revision INTEGER DEFAULT 0, context_system_chars INTEGER DEFAULT 0,
		context_summary_chars INTEGER DEFAULT 0, context_tools_chars INTEGER DEFAULT 0,
		context_usage_snapshot_json TEXT, system_prompt TEXT, context_char_cache_json TEXT,
		context_summary TEXT);
	 CREATE TABLE narrator_context_blobs (
		narrator_id TEXT PRIMARY KEY REFERENCES narrators(id) ON DELETE CASCADE,
		system_prompt TEXT, context_usage_snapshot_json TEXT, context_char_cache_json TEXT,
		context_summary TEXT);
	 CREATE TABLE narrator_message_refs (
		narrator_id TEXT, message_id TEXT, seq INTEGER, is_compact INTEGER DEFAULT 0, segment_compact_id TEXT);
	 CREATE INDEX refs_seq ON narrator_message_refs(narrator_id, seq);
	 CREATE TABLE narrator_message_context_stats (
		message_id TEXT PRIMARY KEY, role TEXT, parent_tool_use_id TEXT, segments_json TEXT);
	 CREATE TABLE narrator_tool_calls (
		id TEXT PRIMARY KEY, narrator_id TEXT, message_id TEXT, tool_use_id TEXT,
		execution_attempt INTEGER DEFAULT 0, created_at TEXT DEFAULT '2026-01-01',
		input_chars INTEGER DEFAULT 0, output_chars INTEGER DEFAULT 0);
	 CREATE INDEX tools_message ON narrator_tool_calls(message_id);
	 CREATE TABLE narrator_context_pins (
		generation TEXT PRIMARY KEY, narrator_id TEXT, segments_json TEXT);
	 INSERT INTO narrators(id) VALUES ('n');`);
	service = createContextCharacterService(database);
});
afterEach(() => database.close());

function message(id: string, seq: number, segments: unknown = null, role = "user") {
	database
		.query(
			"INSERT INTO narrator_message_context_stats(message_id,role,segments_json) VALUES (?,?,?)",
		)
		.run(id, role, segments === null ? null : JSON.stringify({ segments }));
	database
		.query("INSERT INTO narrator_message_refs(narrator_id,message_id,seq) VALUES ('n',?,?)")
		.run(id, seq);
}

test("post-compact history is returned in one response", async () => {
	database.run(
		"UPDATE narrators SET context_system_chars=7, context_summary_chars=11, context_tools_chars=13 WHERE id='n'",
	);
	for (let i = 0; i < 300; i++)
		message(`m${i}`, i, [{ category: i % 2 ? "assistant" : "user", chars: 1 }]);
	const result = await service.get("n");
	expect(result.nextCursor).toBeNull();
	expect(result.pending).toBe(false);
	expect(result.segments).toHaveLength(303);
	expect(result.totalChars).toBe(7 + 11 + 13 + 300);
	expect(result.segments.slice(0, 3).map((segment) => segment.category)).toEqual([
		"system",
		"summary",
		"toolDefinition",
	]);
});

test("latest compact boundary drops older messages", async () => {
	message("old", 1, [{ category: "user", chars: 10 }]);
	message("compact", 2, [], "system");
	database.run("UPDATE narrator_message_refs SET is_compact=1 WHERE message_id='compact'");
	message("next", 3, [{ category: "user", chars: 4 }]);
	expect((await service.get("n")).totalChars).toBe(4);
});

const deliversTo = (toolUseId: string) =>
	JSON.stringify({
		version: 1,
		run: { logicalRunId: "r", deliverTo: { narratorId: "caller", toolUseId } },
	});

test("only the session's own turns count: no placement, or placed under its run's destination", async () => {
	message("top", 1, [{ category: "user", chars: 3 }]);
	message("own-turn", 2, [{ category: "assistant", chars: 5 }], "assistant");
	message("nested", 3, [{ category: "assistant", chars: 13 }], "assistant");
	database.run(`UPDATE narrator_message_context_stats SET parent_tool_use_id='dest-tool' WHERE message_id='own-turn';
	 UPDATE narrator_message_context_stats SET parent_tool_use_id='other-tool' WHERE message_id='nested';`);
	// No registered destination: placed rows are nested, not own turns.
	expect((await service.get("n")).totalChars).toBe(3);
	// Registering a destination (no parent, ordinary type) makes rows under it own turns.
	database
		.query("UPDATE narrators SET runtime_registration_json=? WHERE id='n'")
		.run(deliversTo("dest-tool"));
	expect((await service.get("n")).totalChars).toBe(8);
	// A delegated shape adds no placement: it counts exactly the rows the ordinary
	// session does, before and after a destination is registered.
	database.run(`INSERT INTO narrators(id,type,variant,parent_narrator_id) VALUES ('child','subagent','subagent:general','caller');
	 INSERT INTO narrator_message_refs SELECT 'child',message_id,seq,is_compact,segment_compact_id FROM narrator_message_refs WHERE narrator_id='n';`);
	expect((await service.get("child")).totalChars).toBe(3);
	database
		.query("UPDATE narrators SET runtime_registration_json=? WHERE id='child'")
		.run(deliversTo("dest-tool"));
	expect((await service.get("child")).totalChars).toBe(8);
});

test("a request pin stays put after later messages arrive", async () => {
	message("question", 1, [{ category: "user", chars: 8 }]);
	const pin = await service.freezeForRequest(
		"n",
		{ totalChars: 100, systemChars: 3, toolsChars: 2 },
		"request-1",
		"2026-10-05T00:00:00Z",
	);
	expect(pin?.totalChars).toBe(13);
	message("later", 2, [{ category: "assistant", chars: 50 }]);
	const shown = await service.get("n");
	expect(shown.generation).toBe(pin?.generation ?? null);
	expect(shown.totalChars).toBe(13);
	expect(shown.segments.some((segment) => segment.chars === 50)).toBe(false);
});

test("compact calibration keeps each request's token/character pair and counts the live tail", async () => {
	const startedAt = "2026-10-05T00:00:00Z";
	await service.storeFinalUsage("n", {
		requestId: "measured",
		startedAt,
		source: "usage",
		percentage: 50,
		contextWindow: 1000,
		occupiedTokens: 500,
		inputCharacters: { totalChars: 2000, systemChars: 50, toolsChars: 20 },
		composition: null,
	});
	database.run("UPDATE narrators SET context_summary_chars=15 WHERE id='n'");
	message("old", 1, [{ category: "user", chars: 100 }]);
	await service.freezeForRequest(
		"n",
		{ totalChars: 3000, systemChars: 51, toolsChars: 22 },
		"next",
		startedAt,
		15,
	);
	const basis = await service.compactBasis("n");
	expect(basis).toEqual({
		tokensPerChar: 0.25,
		systemChars: 36,
		toolsChars: 22,
	});
	message("boundary", 2, [], "system");
	database.run("UPDATE narrator_message_refs SET is_compact=1 WHERE message_id='boundary'");
	database.run("UPDATE narrators SET context_summary_chars=17 WHERE id='n'");
	message("new", 3, [{ category: "user", chars: 70 }]);
	expect((await service.get("n")).totalChars).toBe(173);
	expect(await service.liveCharacters("n")).toMatchObject({ summaryChars: 17, historyChars: 70 });
	await service.flushUsage("n");
	expect((await service.compactBasis("n")).tokensPerChar).toBeUndefined();
});

test("a multimodal prompt is not a measure of token density for retained text", async () => {
	await service.storeFinalUsage("n", {
		requestId: "with-image",
		startedAt: "2026-10-05T00:00:00Z",
		source: "usage",
		percentage: 50,
		contextWindow: 20_000,
		occupiedTokens: 10_000,
		inputCharacters: { totalChars: 20_000, systemChars: 1000, toolsChars: 200, hasMedia: true },
		composition: null,
	});
	expect(await service.compactBasis("n")).toEqual({
		tokensPerChar: undefined,
		systemChars: 1000,
		toolsChars: 200,
	});
});

test("never publishes a partial compact estimate when history exceeds the viewer limit", async () => {
	for (let i = 0; i < 17; i++) {
		message(
			`m${i}`,
			i,
			Array.from({ length: 256 }, () => ({ category: "user", chars: 1 })),
		);
	}
	expect(await service.liveCharacters("n")).toBeNull();
});

test("request pin retains tool attribution after flush, without leaking payloads or changing totals", async () => {
	const { countInputCharacters } = await import("../../lib/agent/input-characters");
	const counts = await countInputCharacters(
		{
			system: "system",
			tools: [{ name: "Read", description: "private definition" }],
			input: [
				{ type: "function_call", call_id: "private-id", name: "Read", arguments: "private input" },
				{ type: "function_call_output", call_id: "private-id", output: { name: "private result" } },
			],
		},
		undefined,
		{ includeComposition: true },
	);
	if (!counts) throw new Error("Missing provider character counts");
	const pin = await service.freezeForRequest("n", counts, "request", "2026-10-05T00:00:00Z", 2);
	await service.flushUsage("n");
	expect(storedUsage()).not.toContain("Read");
	const result = await createContextCharacterService(database).get("n");
	expect(result.generation).toBe(pin?.generation ?? null);
	expect(result.totalChars).toBe(counts.totalChars);
	expect(JSON.stringify(result)).not.toContain("private");
	expect(result.segments.slice(2).map((s) => s.category)).toEqual([
		"toolCall",
		"toolResult",
		"toolDefinition",
	]);
	for (const segment of result.segments.slice(2)) {
		expect(segment.tools).toEqual([{ name: "Read", chars: segment.chars }]);
	}
	expect(result.totals.every((s) => !s.tools)).toBe(true);
});

test("a shared write during pinning leaves the request unclassified", async () => {
	message("shared", 1, [{ category: "user", chars: 5 }]);
	const pending = service.freezeForRequest(
		"n",
		{ totalChars: 100, systemChars: 1, toolsChars: 1 },
		"request-2",
		"2026-10-05T00:00:00Z",
	);
	const { queueContextCharacterRefresh } = await import("../../lib/context-characters");
	queueContextCharacterRefresh("n", "shared");
	expect(await pending).toBeNull();
	expect((await service.get("n")).usage?.composition).toBeNull();
	expect((await service.get("n")).totalChars).toBe(5);
});

test("postgres placeholders stay positional", () => {
	expect(postgresPlaceholders("SELECT * FROM t WHERE a = ? AND (b, c) > (?, ?) LIMIT ?")).toBe(
		"SELECT * FROM t WHERE a = $1 AND (b, c) > ($2, $3) LIMIT $4",
	);
});

test("provider classification is pinned without reading history", async () => {
	message("ignored", 1, [{ category: "user", chars: 99 }]);
	const pin = await service.freezeForRequest(
		"n",
		{
			totalChars: 30,
			systemChars: 12,
			toolsChars: 4,
			compositionSegments: [
				{ category: "system", chars: 12 },
				{ category: "toolDefinition", chars: 4 },
				{ category: "user", chars: 14 },
			],
		},
		"request-3",
		"2026-10-05T00:00:00Z",
		5,
	);
	expect(pin?.totals.find((segment) => segment.category === "summary")?.chars).toBe(5);
	expect(pin?.totals.find((segment) => segment.category === "system")?.chars).toBe(7);
	expect(pin?.totals.find((segment) => segment.category === "user")?.chars).toBe(14);
	expect((await service.get("n")).totalChars).toBe(30);
});

/** The stored snapshot as readers see it: the side row when present, else the legacy column. */
function storedUsage(): string | null {
	return (
		database
			.query(
				`SELECT CASE WHEN b.narrator_id IS NOT NULL THEN b.context_usage_snapshot_json
					ELSE n.context_usage_snapshot_json END AS json
				FROM narrators n LEFT JOIN narrator_context_blobs b ON b.narrator_id = n.id
				WHERE n.id = 'n'`,
			)
			.get() as { json: string | null }
	).json;
}

function legacyUsage(): string | null {
	return (
		database
			.query("SELECT context_usage_snapshot_json AS json FROM narrators WHERE id = 'n'")
			.get() as { json: string | null }
	).json;
}

const CLEAR_STORED_USAGE =
	"UPDATE narrator_context_blobs SET context_usage_snapshot_json = NULL WHERE narrator_id = 'n'";

test("an unsplit narrator's legacy snapshot is read, and the next write moves it to the side row", async () => {
	const legacy = {
		requestId: "legacy-request",
		startedAt: "2026-10-01T00:00:00Z",
		source: "usage",
		percentage: 40,
		contextWindow: 1000,
		occupiedTokens: 400,
		inputCharacters: null,
		composition: null,
	};
	database.run(
		"UPDATE narrators SET context_usage_snapshot_json = ?, system_prompt = 'p' WHERE id = 'n'",
		[JSON.stringify(legacy)],
	);
	expect((await service.get("n")).usage?.requestId).toBe("legacy-request");
	message("question", 1, [{ category: "user", chars: 8 }]);
	await service.freezeForRequest(
		"n",
		{ totalChars: 100, systemChars: 3, toolsChars: 2 },
		"request-legacy",
		"2026-10-05T00:00:00Z",
	);
	await service.flushUsage("n");
	expect(JSON.parse(storedUsage() ?? "null")).toMatchObject({ requestId: "request-legacy" });
	expect(legacyUsage()).toBeNull();
	// The prompt moved with it: the side row was seeded from every legacy column.
	expect(
		database
			.query("SELECT system_prompt AS p FROM narrator_context_blobs WHERE narrator_id = 'n'")
			.get(),
	).toEqual({ p: "p" });
	expect(database.query("SELECT system_prompt AS p FROM narrators WHERE id = 'n'").get()).toEqual({
		p: null,
	});
});

test("a request writes its usage snapshot once, at its end, and get reads the held one meanwhile", async () => {
	message("question", 1, [{ category: "user", chars: 8 }]);
	const pin = await service.freezeForRequest(
		"n",
		{ totalChars: 100, systemChars: 3, toolsChars: 2 },
		"request-4",
		"2026-10-05T00:00:00Z",
	);
	// The pin is published; the estimate is held, not written onto the narrator row.
	expect(storedUsage()).toBeNull();
	const shown = await service.get("n");
	expect(shown.generation).toBe(pin?.generation ?? null);
	expect(shown.usage?.requestId).toBe("request-4");
	const reported = {
		...(shown.usage as NonNullable<typeof shown.usage>),
		source: "usage" as const,
		percentage: 12,
		contextWindow: 1000,
		occupiedTokens: 120,
	};
	await service.storeUsage("n", reported);
	expect(storedUsage()).toBeNull();
	expect((await service.get("n")).usage?.percentage).toBe(12);
	await service.storeFinalUsage("n", { ...reported, percentage: 13 });
	expect(JSON.parse(storedUsage() ?? "null")).toMatchObject({
		requestId: "request-4",
		percentage: 13,
	});
	// Nothing is held after the end: the column is authoritative again.
	database.run(CLEAR_STORED_USAGE);
	expect((await service.get("n")).usage).toBeNull();
});

test("a run end writes what a request left held, once", async () => {
	message("question", 1, [{ category: "user", chars: 8 }]);
	await service.freezeForRequest(
		"n",
		{ totalChars: 100, systemChars: 3, toolsChars: 2 },
		"request-5",
		"2026-10-05T00:00:00Z",
	);
	expect(storedUsage()).toBeNull();
	await service.flushUsage("n");
	expect(JSON.parse(storedUsage() ?? "null")).toMatchObject({ requestId: "request-5" });
	database.run(CLEAR_STORED_USAGE);
	await service.flushUsage("n");
	expect(storedUsage()).toBeNull();
});

/** A file database (so reads can go to a worker) with this file's schema and history. */
async function withFileDatabase(
	run: (file: Database, mainSql: () => string[]) => Promise<void>,
): Promise<void> {
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "context-composition-worker-"));
	const memory = database;
	try {
		database = new Database(join(dir, "db.sqlite"));
		database.run("PRAGMA journal_mode=WAL");
		for (const { sql } of memory
			.query("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL")
			.all() as { sql: string }[])
			database.run(sql);
		database.run("INSERT INTO narrators(id) VALUES ('n')");
		for (let i = 0; i < 100; i++) message(`m${i}`, i, [{ category: "user", chars: 2 }]);
		const file = database;
		const query = mock(file.query.bind(file));
		const prepare = mock(file.prepare.bind(file));
		file.query = query as typeof file.query;
		file.prepare = prepare as typeof file.prepare;
		await run(file, () =>
			[...query.mock.calls, ...prepare.mock.calls]
				.map(([sql]) => String(sql))
				.filter((sql) => /narrator_message_refs|FROM narrators/.test(sql)),
		);
	} finally {
		database.close();
		database = memory;
		rmSync(dir, { recursive: true, force: true });
	}
}

test("the viewer's composition reads history in a database worker", async () => {
	await withFileDatabase(async (file, mainSql) => {
		const result = await createContextCharacterService(file).get("n");
		expect(result.totalChars).toBe(200);
		expect(mainSql()).toEqual([]);
	});
});

test("without a worker the viewer's read fails instead of running on the main connection", async () => {
	const previous = process.env.NARRAFORK_DB_WORKER;
	process.env.NARRAFORK_DB_WORKER = "off";
	const { resetDbWorkerPoolForTest } = await import("../../lib/db-worker/pool");
	await resetDbWorkerPoolForTest();
	try {
		await withFileDatabase(async (file, mainSql) => {
			await expect(createContextCharacterService(file).get("n")).rejects.toThrow();
			expect(mainSql()).toEqual([]);
		});
	} finally {
		if (previous === undefined) delete process.env.NARRAFORK_DB_WORKER;
		else process.env.NARRAFORK_DB_WORKER = previous;
		await resetDbWorkerPoolForTest();
	}
});

test("a cancelled viewer read cancels its worker read", async () => {
	const { workerReadContextQuery } = await import("../context-composition-history");
	await withFileDatabase(async (file, mainSql) => {
		const controller = new AbortController();
		const reading = workerReadContextQuery(file, controller.signal).all(
			"SELECT message_id FROM narrator_message_refs WHERE narrator_id = ?",
			["n"],
		);
		controller.abort();
		await expect(reading).rejects.toThrow();
		expect(await workerReadContextQuery(file).all("SELECT 1 AS one", [])).toEqual([{ one: 1 }]);
		expect(mainSql()).toEqual([]);
	});
});
