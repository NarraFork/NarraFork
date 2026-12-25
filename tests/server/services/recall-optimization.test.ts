/** End-to-end verification of Recall optimization features on committed SQLite worker fixtures. */
import { afterAll, expect, mock, test } from "bun:test";
import {
	narratorBlocks,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	users,
} from "../../../server/db/schema";
import { measureSerializedCharacters } from "../../../server/lib/context-characters";
import { getNarratorWorkerTestDb } from "../../../server/services/__tests__/narrator-worker-fixture";
import { insertToolCalls } from "../../tool-output";

const fixture = getNarratorWorkerTestDb();
await fixture.ready;
const realDb = { ...(await import("../../../server/db")) };
mock.module("../../../server/db", () => ({
	...realDb,
	db: fixture.db,
	sqlite: fixture.sqlite,
	activeDatabaseBackend: "sqlite",
	postgresRuntime: null,
}));
const { ensureFts } = await import("../../../server/db/fts");
ensureFts(fixture.sqlite, { skipUncleanShutdownRebuild: true });
const { createSqliteSearchStore } = await import("../../../server/services/search/sqlite-store");
const { createSqliteSearchQueryExecutor } =
	await import("../../../server/services/search/sqlite-worker-runner");
const searchStore = createSqliteSearchStore(
	createSqliteSearchQueryExecutor(fixture.sqlite.filename),
);
mock.module("../../../server/services/search/backend", () => ({ searchStore }));
const { recallTool } = await import("../../../server/lib/agent/tools/recall");
const { resolvePermissionDecision } = await import("../../../server/services/narrator-permission");

afterAll(async () => {
	await fixture.close();
	mock.module("../../../server/db", () => realDb);
});

const T1 = "2026-08-01T10:00:00.000Z";
const T2 = "2026-08-01T10:05:00.000Z";
const T3 = "2026-08-01T10:10:00.000Z";
const T4 = "2026-08-01T10:15:00.000Z";
const T5 = "2026-08-01T10:20:00.000Z";

fixture.db
	.insert(users)
	.values([
		{ id: "u-alice", username: "alice", passwordHash: "x", createdAt: T1 },
		{ id: "u-bob", username: "bob", passwordHash: "x", createdAt: T1 },
	])
	.run();

fixture.db
	.insert(narrators)
	.values([
		{ id: "ancestor", title: "Ancestor Session", createdAt: T1, updatedAt: T1 },
		{
			id: "child-fork",
			title: "Forked Session",
			refsInheritedFrom: "ancestor",
			refsBackfillCursor: 20,
			createdAt: T3,
			updatedAt: T3,
		},
		{
			id: "sub-explore",
			title: "Explore Subagent",
			type: "subagent",
			subagentType: "explore",
			parentNarratorId: "child-fork",
			createdAt: T4,
			updatedAt: T4,
		},
		{ id: "other-session", title: "Other Session", createdAt: T2, updatedAt: T2 },
	])
	.run();

// Ancestor messages (seq 0 and 10, inherited by child-fork since forkedAtSeq = 20)
fixture.db
	.insert(narratorMessages)
	.values([
		{
			id: "m-alice",
			narratorId: "ancestor",
			role: "user",
			origin: "user",
			createdBy: "u-alice",
			contentJson: [{ type: "text", text: "deploy constraint: zero downtime" }],
			contentText: "deploy constraint: zero downtime",
			createdAt: T1,
		},
		{
			id: "m-ancestor-tool",
			narratorId: "ancestor",
			role: "assistant",
			origin: "assistant",
			authorNarratorId: "ancestor",
			contentJson: [{ type: "text", text: "Ran migration check and edited config." }],
			contentText: "Ran migration check and edited config.",
			createdAt: T2,
		},
		// Child-fork own messages
		{
			id: "m-bob",
			narratorId: "child-fork",
			role: "user",
			origin: "user",
			createdBy: "u-bob",
			contentJson: [{ type: "text", text: "deploy constraint: also verify rollback" }],
			contentText: "deploy constraint: also verify rollback",
			createdAt: T3,
		},
		{
			id: "m-sub-report",
			narratorId: "child-fork",
			role: "user",
			origin: "assistant",
			authorNarratorId: "sub-explore",
			contentJson: [{ type: "text", text: "deploy constraint report from subagent" }],
			contentText: "deploy constraint report from subagent",
			createdAt: T4,
		},
		{
			id: "m-sys",
			narratorId: "child-fork",
			role: "user",
			origin: "system",
			contentJson: [{ type: "text", text: "deploy constraint system reminder" }],
			contentText: "deploy constraint system reminder",
			createdAt: T5,
		},
		// Other session messages for group_by testing
		{
			id: "m-other-1",
			narratorId: "other-session",
			role: "user",
			origin: "user",
			createdBy: "u-alice",
			contentJson: [{ type: "text", text: "deploy constraint in other session 1" }],
			contentText: "deploy constraint in other session 1",
			createdAt: T2,
		},
	])
	.run();

fixture.db
	.insert(narratorMessageRefs)
	.values([
		{ id: "r-1", narratorId: "ancestor", messageId: "m-alice", seq: 0 },
		{ id: "r-2", narratorId: "ancestor", messageId: "m-ancestor-tool", seq: 10 },
		{ id: "r-3", narratorId: "child-fork", messageId: "m-bob", seq: 20 },
		{ id: "r-4", narratorId: "child-fork", messageId: "m-sub-report", seq: 30 },
		{ id: "r-5", narratorId: "child-fork", messageId: "m-sys", seq: 40 },
		{ id: "r-6", narratorId: "other-session", messageId: "m-other-1", seq: 0 },
	])
	.run();

// Tool calls: one inherited on ancestor, two on child-fork
insertToolCalls(fixture.db, [
	{
		id: "tc-row-1",
		toolUseId: "tu-bash-fail",
		narratorId: "ancestor",
		messageId: "m-ancestor-tool",
		toolName: "Bash",
		status: "fail",
		inputJson: { command: "bun test server/deploy.test.ts" },
		outputJson: { stderr: "migration lock timeout" },
		// Writers store these counters with the JSON; list_tool_calls reads them, not the JSON.
		inputChars: measureSerializedCharacters({ command: "bun test server/deploy.test.ts" }),
		outputChars: measureSerializedCharacters({ stderr: "migration lock timeout" }),
		errorMessage: "migration lock timeout",
		createdAt: T2,
	},
	{
		id: "tc-row-2",
		toolUseId: "tu-edit-cfg",
		narratorId: "child-fork",
		messageId: "m-sub-report",
		toolName: "Edit",
		status: "success",
		resolvedFilePath: "/repo/server/config/deploy.ts",
		inputJson: { file_path: "/repo/server/config/deploy.ts", old_string: "a", new_string: "b" },
		outputJson: { ok: true },
		createdAt: T4,
	},
	{
		id: "tc-row-3",
		toolUseId: "tu-ask-q",
		narratorId: "child-fork",
		messageId: "m-sub-report",
		toolName: "AskUserQuestion",
		status: "success",
		inputJson: {
			questions: [{ header: "Rollout Window", description: "When?", options: [] }],
		},
		outputJson: { answers: { "Rollout Window": "Tonight" } },
		createdAt: T4,
	},
]);

// Add a tool block to narrator_blocks for tool-hit metadata verification
fixture.db
	.insert(narratorBlocks)
	.values({
		id: "blk-tool-1",
		messageId: "m-ancestor-tool",
		ordinal: 0,
		kind: "tool",
		subtype: "Bash",
		wireId: "tu-bash-fail",
		payload: JSON.stringify({
			command: "bun test server/deploy.test.ts",
			output: "migration lock timeout",
		}),
		createdAt: T2,
	})
	.run();

function run(input: Record<string, unknown>, narratorId = "child-fork") {
	return recallTool.execute(input, {
		narratorId,
		signal: new AbortController().signal,
	} as never);
}

test("overview returns participants, tool stats, anchors, and subagents across fork lineage", async () => {
	const res = await run({ action: "overview" });
	expect(res.isError).not.toBe(true);
	const meta = res.metadata as {
		messageCount: number;
		participants: Array<{ kind: string; id?: string; name?: string; messageCount: number }>;
		toolStats: Array<{ toolName: string; total: number; failed: number }>;
		anchors: Array<{ kind: string; messageId: string }>;
		subagents: Array<{ narratorId: string; subagentType: string | null }>;
	};
	expect(meta.messageCount).toBe(5);
	expect(meta.participants.some((p) => p.kind === "human" && p.id === "u-alice")).toBe(true);
	expect(meta.participants.some((p) => p.kind === "human" && p.id === "u-bob")).toBe(true);
	expect(meta.participants.some((p) => p.kind === "agent" && p.id === "sub-explore")).toBe(true);
	expect(meta.toolStats).toEqual(
		expect.arrayContaining([
			{ toolName: "Bash", total: 1, failed: 1 },
			{ toolName: "Edit", total: 1, failed: 0 },
		]),
	);
	expect(meta.anchors.some((a) => a.kind === "ask_user_question")).toBe(true);
	expect(meta.subagents).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ narratorId: "sub-explore", subagentType: "explore" }),
		]),
	);
});

test("sender_kinds and sender_ids filter search and read_conversation cleanly", async () => {
	const humanSearch = await run({
		action: "search",
		query: "deploy constraint",
		sender_kinds: ["human"],
		sort: "oldest",
	});
	expect(humanSearch.isError).not.toBe(true);
	const humanIds = (
		humanSearch.metadata as {
			results: Array<{ id: string; sender?: { kind: string; id?: string }; seq?: number }>;
		}
	).results;
	expect(humanIds.map((r) => r.id)).toEqual(["m-alice", "m-bob"]);
	expect(humanIds[0].sender).toMatchObject({ kind: "human", id: "u-alice", name: "alice" });
	expect(humanIds[0].seq).toBe(0);

	const bobConv = await run({
		action: "read_conversation",
		sender_ids: ["u-bob"],
	});
	expect(bobConv.isError).not.toBe(true);
	const bobMsgs = (
		bobConv.metadata as { messages: Array<{ id: string; sender?: { kind: string } }> }
	).messages;
	expect(bobMsgs.map((m) => m.id)).toEqual(["m-bob"]);
	expect(bobMsgs[0].sender?.kind).toBe("human");

	const agentConv = await run({
		action: "read_conversation",
		sender_kinds: ["agent"],
		sender_ids: ["sub-explore"],
	});
	expect(agentConv.isError).not.toBe(true);
	expect(
		(agentConv.metadata as { messages: Array<{ id: string }> }).messages.map((m) => m.id),
	).toEqual(["m-sub-report"]);
});

test("list_tool_calls filters by name, status, path, query and resolves inherited fork tools", async () => {
	const failedBash = await run({
		action: "list_tool_calls",
		tool_names: ["Bash"],
		tool_statuses: ["fail"],
		query: "timeout",
	});
	expect(failedBash.isError).not.toBe(true);
	const items = (
		failedBash.metadata as {
			items: Array<{
				toolUseId: string;
				toolName: string;
				status: string;
				summary: string;
				inputChars: number;
				outputChars: number;
			}>;
		}
	).items;
	expect(items).toHaveLength(1);
	expect(items[0]).toMatchObject({
		toolUseId: "tu-bash-fail",
		toolName: "Bash",
		status: "fail",
	});
	expect(items[0].summary).toContain("bun test server/deploy.test.ts");
	expect(items[0].inputChars).toBeGreaterThan(0);
	expect(items[0].outputChars).toBeGreaterThan(0);

	const editByPath = await run({
		action: "list_tool_calls",
		path: "config/deploy.ts",
	});
	expect(editByPath.isError).not.toBe(true);
	expect(
		(editByPath.metadata as { items: Array<{ toolUseId: string }> }).items.map((i) => i.toolUseId),
	).toEqual(["tu-edit-cfg"]);
});

test("read_conversation tool_names, read_message summaries, and read_tool_call work across fork lineage", async () => {
	const conv = await run({
		action: "read_conversation",
		tool_names: ["Bash"],
	});
	expect(conv.isError).not.toBe(true);
	const msgs = (
		conv.metadata as {
			messages: Array<{ id: string; toolCalls?: Array<{ toolUseId: string; summary: string }> }>;
		}
	).messages;
	expect(msgs.map((m) => m.id)).toEqual(["m-ancestor-tool"]);
	expect(msgs[0].toolCalls?.[0]).toMatchObject({
		toolUseId: "tu-bash-fail",
	});
	expect(msgs[0].toolCalls?.[0]?.summary).toContain("bun test");

	// read_message on inherited ancestor message gets meaningful summary (not "Bash")
	const msg = await run({ action: "read_message", message_id: "m-ancestor-tool" });
	expect(msg.isError).not.toBe(true);
	expect(msg.output).toContain("bun test server/deploy.test.ts");
	expect(msg.output).toContain("sender: agent:");

	// read_tool_call on child-fork resolves inherited ancestor tool call without all_narrators
	const tc = await run({ action: "read_tool_call", tool_call_id: "tu-bash-fail" });
	expect(tc.isError).not.toBe(true);
	expect(tc.output).toContain("migration lock timeout");
});

test("search supports narrator_ids, group_by conversation, and batch reads work", async () => {
	const grouped = await run({
		action: "search",
		query: "deploy constraint",
		narrator_ids: ["child-fork", "other-session"],
		all_narrators: true,
		group_by: "conversation",
		limit: 3,
	});
	expect(grouped.isError).not.toBe(true);
	const hits = (grouped.metadata as { results: Array<{ narratorId: string }> }).results;
	expect(new Set(hits.map((h) => h.narratorId))).toEqual(new Set(["child-fork", "other-session"]));

	const batchMsg = await run({
		action: "read_message",
		message_ids: ["m-alice", "m-bob"],
	});
	expect(batchMsg.isError).not.toBe(true);
	expect(batchMsg.output).toContain("zero downtime");
	expect(batchMsg.output).toContain("also verify rollback");

	const batchTool = await run({
		action: "read_tool_call",
		tool_call_ids: ["tu-bash-fail", "tu-edit-cfg"],
	});
	expect(batchTool.isError).not.toBe(true);
	expect(batchTool.output).toContain("migration lock timeout");
	expect(batchTool.output).toContain("deploy.ts");
});

test("permission allows Recall list_conversations with scope subagents without prompting", () => {
	expect(
		resolvePermissionDecision({
			toolName: "Recall",
			input: { action: "list_conversations", scope: "subagents" },
			permMode: "default",
			cwd: "/repo",
		}),
	).toBe("allow");
	expect(
		resolvePermissionDecision({
			toolName: "Recall",
			input: { action: "list_conversations", scope: "subagents", all_narrators: true },
			permMode: "default",
			cwd: "/repo",
		}),
	).toBe("allow");
	expect(
		resolvePermissionDecision({
			toolName: "Recall",
			input: { action: "list_conversations", scope: "project", all_narrators: true },
			permMode: "default",
			cwd: "/repo",
		}),
	).toBe("ask");
});

test("scoped multi-query CJK+ASCII search avoids global FTS scan and stays fast with unrelated noise", async () => {
	// Seed many unrelated conversations saturated with high-frequency "USER" tokens.
	fixture.db
		.insert(narrators)
		.values({
			id: "target-cjk-perf",
			title: "验证修复并打包换版",
			type: "primary",
			createdAt: "2026-07-02T00:00:00.000Z",
			updatedAt: "2026-07-02T00:00:00.000Z",
		})
		.run();
	fixture.db
		.insert(narratorMessages)
		.values({
			id: "m-target-cjk",
			narratorId: "target-cjk-perf",
			role: "user",
			origin: "user",
			contentJson: [],
			contentText: "请确认用户名USER和账号USER的权限配置",
			createdAt: "2026-07-02T00:01:00.000Z",
			bodyFormat: 2,
		})
		.run();
	fixture.db
		.insert(narratorMessageRefs)
		.values({
			id: "ref-target-cjk",
			narratorId: "target-cjk-perf",
			messageId: "m-target-cjk",
			seq: 1,
		})
		.run();
	fixture.db
		.insert(narratorBlocks)
		.values({
			id: "blk-target-cjk",
			messageId: "m-target-cjk",
			ordinal: 0,
			kind: "output",
			payload: JSON.stringify({ text: "请确认用户名USER和账号USER的权限配置" }),
			createdAt: "2026-07-02T00:01:00.000Z",
		})
		.run();

	fixture.sqlite.transaction(() => {
		for (let c = 0; c < 40; c++) {
			const nid = `noise-conv-${c}`;
			fixture.db
				.insert(narrators)
				.values({
					id: nid,
					title: `Noise ${c}`,
					type: "primary",
					createdAt: "2026-07-01T00:00:00.000Z",
					updatedAt: "2026-07-01T00:00:00.000Z",
				})
				.run();
			for (let i = 0; i < 20; i++) {
				const mid = `m-noise-${c}-${i}`;
				fixture.db
					.insert(narratorMessages)
					.values({
						id: mid,
						narratorId: nid,
						role: "assistant",
						origin: "assistant",
						contentJson: [],
						contentText: `USER=root username=noise_${c}_${i} user_id=${i} 和 用户名 账号`,
						createdAt: "2026-07-01T00:00:00.000Z",
						bodyFormat: 2,
					})
					.run();
				fixture.db
					.insert(narratorMessageRefs)
					.values({ id: `ref-noise-${c}-${i}`, narratorId: nid, messageId: mid, seq: i + 1 })
					.run();
			}
		}
	})();

	const start = performance.now();
	const res = await run(
		{
			action: "search",
			query: ["USER@", "用户名USER", "用户名 USER", "USER 和", "账号USER"],
			roles: ["user"],
		},
		"target-cjk-perf",
	);
	const elapsedMs = performance.now() - start;
	expect(res.isError).not.toBe(true);
	const results = (res.metadata as { results: Array<{ id: string; matchedQueries: string[] }> })
		.results;
	expect(results.map((r) => r.id)).toEqual(["m-target-cjk"]);
	expect(results[0]?.matchedQueries).toEqual(
		expect.arrayContaining(["USER@", "用户名USER", "用户名 USER", "USER 和", "账号USER"]),
	);
	expect(elapsedMs).toBeLessThan(1000);
});

test("relevance puts a recent match above a somewhat stronger one from months ago", async () => {
	const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
	const created = { createdAt: daysAgo(200), updatedAt: daysAgo(200) };
	fixture.db
		.insert(narrators)
		.values({ id: "scoped-recency", title: "Scoped Recency", type: "primary", ...created })
		.run();
	const messages = [
		{ id: "m-rec-old", text: "tariff tariff tariff exceeded once more", at: daysAgo(120) },
		{ id: "m-rec-new", text: "the tariff limit was raised for everyone", at: daysAgo(1) },
	];
	for (const [index, { id, text, at }] of messages.entries()) {
		fixture.db
			.insert(narratorMessages)
			.values({
				id,
				narratorId: "scoped-recency",
				role: "assistant",
				origin: "assistant",
				contentJson: [],
				contentText: text,
				createdAt: at,
				bodyFormat: 2,
			})
			.run();
		fixture.db
			.insert(narratorMessageRefs)
			.values({ id: `ref-${id}`, narratorId: "scoped-recency", messageId: id, seq: index + 1 })
			.run();
		fixture.db
			.insert(narratorBlocks)
			.values({
				id: `blk-${id}`,
				messageId: id,
				ordinal: 0,
				kind: "output",
				payload: JSON.stringify({ raw: [{ type: "text", text }] }),
				createdAt: at,
			})
			.run();
	}
	for (const input of [
		{ action: "search", query: "tariff" },
		{ action: "search", query: "tariff", all_narrators: true },
	]) {
		const found = await run(input, "scoped-recency");
		expect(
			(found.metadata as { results: Array<{ id: string }> }).results.map((row) => row.id),
		).toEqual(["m-rec-new", "m-rec-old"]);
	}
});

test("scoped search honours relevance ranking, literal underscore/Unicode case, and avoids JSON key false hits", async () => {
	fixture.db
		.insert(narrators)
		.values({
			id: "scoped-accuracy",
			title: "Scoped Accuracy",
			type: "primary",
			createdAt: "2026-07-03T00:00:00.000Z",
			updatedAt: "2026-07-03T00:00:00.000Z",
		})
		.run();
	const msgs = [
		{
			id: "m-acc-strong",
			text: "quota quota quota foo_bar Saint-Étienne",
			at: "2026-07-03T00:01:00.000Z",
			seq: 1,
		},
		{
			id: "m-acc-weak",
			text: "quota once fooXbar",
			at: "2026-07-03T00:02:00.000Z",
			seq: 2,
		},
	];
	for (const m of msgs) {
		fixture.db
			.insert(narratorMessages)
			.values({
				id: m.id,
				narratorId: "scoped-accuracy",
				role: "assistant",
				origin: "assistant",
				contentJson: [],
				contentText: m.text,
				createdAt: m.at,
				bodyFormat: 2,
			})
			.run();
		fixture.db
			.insert(narratorMessageRefs)
			.values({
				id: `ref-${m.id}`,
				narratorId: "scoped-accuracy",
				messageId: m.id,
				seq: m.seq,
			})
			.run();
		fixture.db
			.insert(narratorBlocks)
			.values({
				id: `blk-${m.id}`,
				messageId: m.id,
				ordinal: 0,
				kind: "output",
				payload: JSON.stringify({ raw: [{ type: "text", text: m.text }] }),
				createdAt: m.at,
			})
			.run();
	}

	// Relevance ranks repeated match ahead of newer weaker match
	const rel = await run(
		{ action: "search", query: "quota", sort: "relevance", limit: 1 },
		"scoped-accuracy",
	);
	expect((rel.metadata as { results: Array<{ id: string }> }).results.map((r) => r.id)).toEqual([
		"m-acc-strong",
	]);

	// Literal underscore does not match fooXbar
	const lit = await run({ action: "search", query: "foo_bar" }, "scoped-accuracy");
	expect((lit.metadata as { results: Array<{ id: string }> }).results.map((r) => r.id)).toEqual([
		"m-acc-strong",
	]);

	// Mixed-case accented SAINT-ÉTIENNE matches Saint-Étienne in raw payload block
	const uni = await run({ action: "search", query: "SAINT-ÉTIENNE" }, "scoped-accuracy");
	expect((uni.metadata as { results: Array<{ id: string }> }).results.map((r) => r.id)).toEqual([
		"m-acc-strong",
	]);
});

test("segment-compact markers project as system in every Recall read and are not human", async () => {
	const at = "2026-07-04T00:00:00.000Z";
	fixture.db
		.insert(narrators)
		.values({ id: "segment-session", title: "Segment Session", createdAt: at, updatedAt: at })
		.run();
	// The marker is a user row with a NULL origin, exactly as a segment compact writes it.
	fixture.db
		.insert(narratorMessages)
		.values([
			{
				id: "m-seg-hidden",
				narratorId: "segment-session",
				role: "user",
				origin: "user",
				createdBy: "u-alice",
				contentJson: [{ type: "text", text: "segmentneedle original request" }],
				contentText: "segmentneedle original request",
				createdAt: at,
			},
			{
				id: "m-seg-marker",
				narratorId: "segment-session",
				role: "user",
				origin: null,
				contentJson: [{ type: "text", text: "segmentneedle compacted summary" }],
				contentText: "segmentneedle compacted summary",
				createdAt: at,
			},
		])
		.run();
	fixture.db
		.insert(narratorMessageRefs)
		.values([
			{
				id: "r-seg-hidden",
				narratorId: "segment-session",
				messageId: "m-seg-hidden",
				seq: 1,
				segmentCompactId: "m-seg-marker",
			},
			{ id: "r-seg-marker", narratorId: "segment-session", messageId: "m-seg-marker", seq: 2 },
		])
		.run();
	for (const [id, text] of [
		["m-seg-hidden", "segmentneedle original request"],
		["m-seg-marker", "segmentneedle compacted summary"],
	] as const) {
		fixture.db
			.insert(narratorBlocks)
			.values({
				id: `blk-${id}`,
				messageId: id,
				ordinal: 0,
				kind: "input",
				payload: JSON.stringify({ modelText: text }),
				createdAt: at,
			})
			.run();
	}

	const conv = await run({ action: "read_conversation" }, "segment-session");
	const senders = Object.fromEntries(
		(conv.metadata as { messages: Array<{ id: string; sender?: { kind: string } }> }).messages.map(
			(m) => [m.id, m.sender?.kind],
		),
	);
	expect(senders).toEqual({ "m-seg-hidden": "human", "m-seg-marker": "system" });

	const msg = await run({ action: "read_message", message_id: "m-seg-marker" }, "segment-session");
	expect(msg.output).toContain("sender: system");

	const found = await run({ action: "search", query: "segmentneedle" }, "segment-session");
	const results = (found.metadata as { results: Array<{ id: string; sender?: { kind: string } }> })
		.results;
	expect(results.find((r) => r.id === "m-seg-marker")?.sender?.kind).toBe("system");

	const human = await run(
		{ action: "search", query: "segmentneedle", sender_kinds: ["human"] },
		"segment-session",
	);
	expect((human.metadata as { results: Array<{ id: string }> }).results.map((r) => r.id)).toEqual([
		"m-seg-hidden",
	]);

	const overview = await run({ action: "overview" }, "segment-session");
	const participants = (overview.metadata as { participants: Array<{ kind: string }> })
		.participants;
	expect(participants.map((p) => p.kind).sort()).toEqual(["human", "system"]);
});
