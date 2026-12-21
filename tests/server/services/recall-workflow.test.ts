/** The agent's actual search -> source -> context -> tool-evidence workflow, on committed fixtures. */
import { afterAll, expect, mock, test } from "bun:test";
import { composerQuoteBlock } from "@shared/composer-document";
import { narratorMessageRefs, narratorMessages, narrators } from "../../../server/db/schema";
import type { RecallMessagePage } from "../../../server/lib/recall-contract";
import { getNarratorWorkerTestDb } from "../../../server/services/__tests__/narrator-worker-fixture";
import { resolvePlanApprovalAttribution } from "../../../server/services/plan-approval-attribution";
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
afterAll(async () => {
	await fixture.close();
	mock.module("../../../server/db", () => realDb);
});

const createdAt = "2026-07-01T00:00:00.000Z";
const source = `requirements: 原始用户约束\n${"保持原文\u{1F600}与中文完整；".repeat(80)}`;
for (const [id, title] of [
	["owner", "Original owner"],
	["fork", "Readable fork"],
]) {
	fixture.db.insert(narrators).values({ id, title, createdAt, updatedAt: createdAt }).run();
}
for (const [id, owner, role, origin, text, seq] of [
	["original", "owner", "user", "user", source, 0],
	["automatic", "fork", "user", "system", "requirements automatic restart", 50],
	["assistant", "fork", "assistant", "assistant", "requirements repeated by assistant", 100],
] as const) {
	fixture.db
		.insert(narratorMessages)
		.values({
			id,
			narratorId: owner,
			role,
			origin,
			contentJson: [{ type: "text", text }],
			contentText: text,
			createdAt,
		})
		.run();
	// The owner has rolled back/unlinked its ref, while the fork retained the original.
	fixture.db
		.insert(narratorMessageRefs)
		.values({ id: `ref-${id}`, narratorId: "fork", messageId: id, seq })
		.run();
}
insertToolCalls(fixture.db, {
	id: "question-ledger",
	toolUseId: "question-use",
	narratorId: "fork",
	messageId: "assistant",
	toolName: "AskUserQuestion",
	status: "success",
	inputJson: {
		questions: [{ header: "Boundary", description: "Which boundary?", options: [] }],
		answers: { Boundary: "Only communication" },
	},
	outputJson: { _text: "Recorded answer" },
	permissionDecidedBy: "reflection",
	permissionDecidedAt: createdAt,
	createdAt,
});
function run(input: Record<string, unknown>) {
	return recallTool.execute(input, {
		narratorId: "fork",
		signal: new AbortController().signal,
	} as never);
}
function hint(output: string, prefix: string): Record<string, unknown> {
	const line = output.split("\n").find((item) => item.startsWith(prefix));
	if (!line) throw new Error(`Missing follow-up: ${prefix}`);
	return JSON.parse(line.slice(prefix.length));
}

test("documented recipes find genuine input in a surviving fork and read all four source types", async () => {
	const found = await run({
		action: "search",
		query: "requirements",
		roles: ["user"],
		origins: ["user"],
		all_narrators: true,
		sort: "oldest",
	});
	expect(found.isError).not.toBe(true);
	const results = found.metadata?.results as {
		id: string;
		narratorId: string;
		ownerNarratorId: string;
	}[];
	expect(results).toHaveLength(1);
	expect(results[0]).toMatchObject({
		id: "original",
		narratorId: "fork",
		ownerNarratorId: "owner",
	});
	const fragment = found.output.split("Read the first hit: ")[1]?.split(". Use each hit's IDs")[0];
	if (!fragment) throw new Error("Missing source-read recipe");
	let input: Record<string, unknown> = { ...JSON.parse(fragment), max_chars: 80 };
	let original = "";
	for (let pages = 0; pages < 100; pages++) {
		const result = await run(input);
		expect(result.isError).not.toBe(true);
		const page = result.metadata as unknown as RecallMessagePage;
		expect(page.narratorId).toBe("fork");
		original += page.text;
		if (!page.hasMore) break;
		input = hint(result.output, "Continue this message: ");
	}
	expect(original).toBe(source);

	const chronology = await run({
		action: "read_conversation",
		direction: "newer",
		roles: ["user"],
		origins: ["user"],
		limit: 1,
	});
	expect((chronology.metadata?.messages as { id: string }[]).map((item) => item.id)).toEqual([
		"original",
	]);
	const execution = await run({
		action: "read_conversation",
		message_id: "assistant",
		roles: ["assistant"],
		include_tool_calls: true,
		limit: 1,
	});
	const calls = (
		execution.metadata?.messages as { toolCalls: { toolUseId: string; summary: string }[] }[]
	)[0].toolCalls;
	expect(calls).toHaveLength(1);
	expect(calls[0]).toMatchObject({ toolUseId: "question-use", summary: "Boundary" });
	const evidence = await run({
		action: "read_tool_call",
		tool_call_id: calls[0].toolUseId,
		part: "input",
	});
	expect(evidence.isError).not.toBe(true);
	expect(evidence.metadata?.permissionDecidedBy).toBe("reflection");
	expect(evidence.metadata?.question).toMatchObject({ decidedBy: "reflection" });
	expect(evidence.output).toContain("Only communication");
});

// Exercise the provider-facing defaults, not a custom conversation reader.
test("a topic recovers adjacent discussion across tools, marks focus and never invents approval", async () => {
	const result = await run({ query: "requirements" });
	expect(result.isError).not.toBe(true);
	expect(result.metadata?.action).toBe("dialogue");
	expect(result.output).toContain("inherited original");
	expect(result.output).not.toContain("automatic restart");
	expect(result.output).toContain("permission=reflection");
	expect(result.output).toContain("unverified input");
	expect(result.output.match(/\[\*/g)).toHaveLength(2);
	expect(result.output.match(/repeated by assistant/g)).toHaveLength(1);
	expect(result.output).not.toContain("Only communication");
	expect([...result.output].length).toBeLessThanOrEqual(8000);
	const latest = await run({ limit: 1 });
	expect(latest.output).toContain("repeated by assistant");
	const older = await run(hint(latest.output, "older: "));
	expect(older.output).toContain("原始用户约束");
	expect(older.output).not.toContain("repeated by assistant");
});

test("a long proposal, a follow-up and a separate request survive the same hit without a tool echo", async () => {
	const { users } = await import("../../../server/db/schema");
	fixture.db
		.insert(users)
		.values({ id: "dom", username: "dom", passwordHash: "x", createdAt })
		.run();
	fixture.db
		.insert(narrators)
		.values({ id: "discussion", title: "Discussion", createdAt, updatedAt: createdAt })
		.run();
	const proposal = `${"previous paragraph ".repeat(100)}原方案：让用户只需知道在问什么、给我看什么。`;
	const reply =
		"> [quote] 简化 @@m:proposal\n> 让用户只需知道在问什么、给我看什么。\n\n这样很好。然后就是通知中心需要重新设计，像背词卡一样逐项处理。";
	for (const [id, role, text, seq] of [
		["request", "user", "概念太多了", 93],
		["proposal", "assistant", proposal, 107],
		["follow-up", "user", reply, 108],
		["commentary", "assistant", "我会先做原型。", 109],
		["only-tools", "assistant", "", 110],
		["solution", "assistant", "通知中心按项目聚合，每次一张背词卡。", 122],
		["decision", "user", "可以开始正式设计和实施了", 123],
		["unavailable", "user", "> [quote] stale @@m:original\n> requirements\n\n看这里", 124],
	] as const) {
		fixture.db
			.insert(narratorMessages)
			.values({
				id,
				narratorId: "discussion",
				role,
				origin: role,
				createdBy: role === "user" ? "dom" : null,
				contentText: text,
				contentJson: [{ type: "text", text }],
				createdAt,
			})
			.run();
		fixture.db
			.insert(narratorMessageRefs)
			.values({ id: `ref-${id}`, narratorId: "discussion", messageId: id, seq })
			.run();
	}
	insertToolCalls(fixture.db, {
		id: "raw-recall",
		toolUseId: "recall-use",
		narratorId: "discussion",
		messageId: "only-tools",
		toolName: "Recall",
		status: "success",
		inputJson: { query: "背词卡" },
		outputJson: { _text: "背词卡 echo" },
		createdAt,
	});
	const ask = (input: Record<string, unknown>) =>
		recallTool.execute(input, {
			narratorId: "discussion",
			signal: new AbortController().signal,
		} as never);
	const found = await ask({ query: "背词卡" });
	expect(found.isError).not.toBe(true);
	expect(found.output).toContain("原方案：");
	expect(found.output).toContain("这样很好。然后就是通知中心");
	expect(found.output).toContain("可以开始正式设计和实施了");
	expect(found.output.match(/每次一张背词卡/g)).toHaveLength(1);
	expect(found.output).not.toContain("only-tools");
	expect(found.output).not.toContain("echo");
	const focused = await ask({ message_id: "follow-up" });
	expect(focused.output).toContain("Quotes proposal");
	expect(focused.output).toContain("[*108 unverified input; account:dom");
	const stale = await ask({ message_id: "unavailable" });
	expect(stale.output).toContain("Unverified message quote");
	expect(stale.output).not.toContain("原始用户约束");
	const small = await ask({ message_id: "follow-up", options: { max_chars: 512 } });
	expect([...small.output].length).toBeLessThanOrEqual(512);
	expect(small.output).toContain("这样很好");
});

test("recent and neighbouring replies preserve short quotes and excerpt long ones without following their targets", async () => {
	const id = "quoted-context";
	fixture.db
		.insert(narrators)
		.values({ id, title: "Quote test", createdAt, updatedAt: createdAt })
		.run();
	const quote = composerQuoteBlock({
		label: "Draft",
		anchor: "m:earlier",
		text: "Long proposal ".repeat(100),
	});
	const shortQuote =
		"Run the integration suite before shipping. " +
		"Keep the test database isolated from other users and verify the new migration.";
	const shortReply =
		composerQuoteBlock({ label: "Tests", anchor: "m:outside-window", text: shortQuote }) +
		"Do this first.";
	const mediumQuote = "Q".repeat(140) + " END QUOTE";
	const recoveredReply =
		composerQuoteBlock({
			label: "Selected proposal to be implemented first",
			anchor: "m:outside-window",
			text: mediumQuote,
		}) + "R".repeat(320);
	expect([...recoveredReply].length).toBeGreaterThan(500);
	const alternative = "Use the alternative with the compact tab.";
	const comparison =
		composerQuoteBlock({ label: "Proposal", anchor: "m:first", text: "A".repeat(490) }) +
		composerQuoteBlock({ label: "Alternative", anchor: "m:other", text: alternative }) +
		"Choose the second option.";
	for (const [messageId, role, text, seq] of [
		["earlier", "assistant", "A previous discussion", 1],
		["quote-reply", "user", quote + "Keep the layout but remove notifications.", 2],
		["after-quote", "assistant", "I will update the layout.", 3],
		["short-reply", "user", shortReply, 4],
		["recovered-reply", "user", recoveredReply, 5],
		["comparison", "user", comparison, 6],
	] as const) {
		fixture.db
			.insert(narratorMessages)
			.values({
				id: messageId,
				narratorId: id,
				role,
				origin: role,
				contentText: text,
				contentJson: [{ type: "text", text }],
				createdAt,
			})
			.run();
		fixture.db
			.insert(narratorMessageRefs)
			.values({ id: "ref-" + messageId, narratorId: id, messageId, seq })
			.run();
	}
	for (const input of [{}, { message_id: "after-quote" }, { query: "update" }]) {
		const { output } = await recallTool.execute(input, {
			narratorId: id,
			signal: new AbortController().signal,
		} as never);
		expect(output).toContain("Keep the layout but remove notifications.");
		expect(output).toContain("Do this first.");
		expect(output).toContain(shortQuote);
		expect(output).toContain(mediumQuote);
		expect(output).toContain("Choose the second option.");
		expect(output).toContain("1. Quoted: AAA");
		expect(output).toContain(`2. Quoted: ${alternative}`);
		expect(output.indexOf("1. Quoted: AAA")).toBeLessThan(output.indexOf(alternative));
		expect([...output].length).toBeLessThanOrEqual(8000);
		expect(output).toContain("Long proposal");
		expect(output).not.toContain("Long proposal ".repeat(12));
		expect(output.indexOf("Keep the layout")).toBeLessThan(output.indexOf("Long proposal"));
		expect(output).not.toContain("Unverified message quote");
	}
});

test("a focused reply keeps each verified selection before spending space on nearby source text", async () => {
	const narratorId = "focused-quotations";
	fixture.db
		.insert(narrators)
		.values({ id: narratorId, title: "Comparison", createdAt, updatedAt: createdAt })
		.run();
	function add(id: string, seq: number, role: "assistant" | "user", text: string) {
		fixture.db
			.insert(narratorMessages)
			.values({
				id,
				narratorId,
				role,
				origin: role,
				contentText: text,
				contentJson: [{ type: "text", text }],
				createdAt,
			})
			.run();
		fixture.db
			.insert(narratorMessageRefs)
			.values({ id: `ref-${id}`, narratorId, messageId: id, seq })
			.run();
	}
	const selections = [
		"Keep offline access.",
		"Group by workspace.",
		"保留原文\u{20000}及其来源。",
		"Prefer a compact tab.",
	];
	const blocks = selections.map((text, i) => {
		const id = `source-${i}`.padEnd(21, "x");
		const before = i === 2 ? "前文\n".repeat(120) : "a".repeat(200);
		add(id, i + 1, "assistant", `${before}before: ${text} after${"z".repeat(200)}`);
		return composerQuoteBlock({ label: "Draft", anchor: `m:${id}`, text });
	});
	add("compare-four", 5, "user", blocks.join("") + "r".repeat(825) + " Use all four.");
	const focus = (max_chars: number) =>
		recallTool.execute({ message_id: "compare-four", limit: 1, options: { max_chars } }, {
			narratorId,
			signal: new AbortController().signal,
		} as never);
	const { output } = await focus(8000);
	expect(output).toContain("Use all four.");
	expect(output.match(/Quotes source-/g)).toHaveLength(4);
	for (const text of selections) expect(output).toContain(`before: ${text} after`);
	expect(output).not.toContain("[1 AI source-");
	const row = output.split("compare-four] ")[1].split("\nolder:")[0];
	expect([...row].length).toBeLessThanOrEqual(1500);

	// Even when the selections themselves have to be abbreviated, don't spend
	// their space on preceding source paragraphs.
	const tight = await focus(1310);
	expect([...tight.output].length).toBeLessThanOrEqual(1310);
	for (const text of selections) expect(tight.output).toContain([...text].slice(0, 5).join(""));
	expect(tight.output).not.toContain("before:");

	// The display's two-space indent makes the first call look like a second
	// match for the selected line. Only the literal source decides uniqueness.
	add("code-source", 6, "assistant", "setup();\nrun();\nif (ready) {\n  run();\n}\nfinish();");
	const conditional = composerQuoteBlock({
		label: "Code",
		anchor: "m:code-source",
		text: "  run();",
	});
	add("code-reply", 7, "user", conditional + "Keep this call.");
	const code = await recallTool.execute({ message_id: "code-reply", limit: 1 }, {
		narratorId,
		signal: new AbortController().signal,
	} as never);
	expect(code.output).toContain("Quotes code-source");
	expect(code.output).toContain("setup();\n  run();\n  if (ready) {\n    run();\n  }\n  finish();");
});

test("approval account attribution is not proof of text authorship", async () => {
	const id = "approvals";
	const { users } = await import("../../../server/db/schema");
	fixture.db
		.insert(users)
		.values({ id: "alice", username: "alice", passwordHash: "x", createdAt })
		.run();
	fixture.db
		.insert(narrators)
		.values({ id, title: "Approvals", createdAt, updatedAt: createdAt })
		.run();
	const approval = resolvePlanApprovalAttribution({
		hasFeedback: false,
		approverId: "alice",
		approverSource: "user",
	});
	const text = "Start executing the plan now.";
	for (const [messageId, seq] of [
		["generated", 1],
		["authored", 2],
	] as const) {
		fixture.db
			.insert(narratorMessages)
			.values({
				id: messageId,
				narratorId: id,
				role: "user",
				createdBy: approval.createdBy,
				origin: approval.originOptions.origin,
				contentText: text,
				contentJson: [{ type: "text", text }],
				createdAt,
				composerDocument:
					messageId === "authored"
						? { version: 1, paragraphs: [{ children: [{ type: "text", text }] }], assets: [] }
						: null,
			})
			.run();
		fixture.db
			.insert(narratorMessageRefs)
			.values({ id: "ref-" + messageId, narratorId: id, messageId, seq })
			.run();
	}
	const { output } = await recallTool.execute({}, {
		narratorId: id,
		signal: new AbortController().signal,
	} as never);
	expect(output).toContain("[1 unverified input; account:alice generated]");
	expect(output).not.toContain("input:alice generated");
	expect(output).toContain("[2 input:alice authored]");
});
