import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { cleanDb } from "../../../tests/setup";
import {
	narratorMessageRefs,
	narratorMessages,
	narratorQuestions,
	narrators,
	narratorToolCalls,
	users,
} from "../../db/schema";
import * as pool from "../../lib/db-worker/pool";
import { AppError } from "../../lib/errors";
import { getNarratorWorkerTestDb } from "../../services/__tests__/narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
afterAll(() => fixture.close());
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite }));
const { narratorRoutes } = await import("../narrators");

const OWNER = "question-route-owner";
const VIEWER = "question-route-viewer";
const ROOT = "question-route-root";
const PUBLIC = "question-route-public";
const PRIVATE = "question-route-private";
const NOW = "2026-10-05T00:00:00.000Z";
const SECRET = "credential-only-visible-in-details";
let nextSeq = 0;

function appAs(userId = OWNER) {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("user", { sub: userId, role: "user", iat: 0, exp: Number.MAX_SAFE_INTEGER });
		await next();
	});
	app.onError(
		(error) =>
			new Response(JSON.stringify({ error: error.message }), {
				status: error instanceof AppError ? error.statusCode : 500,
				headers: { "content-type": "application/json" },
			}),
	);
	app.route("/narrators", narratorRoutes);
	return app;
}

async function seedQuestion(
	id: string,
	narratorId = ROOT,
	status: "open" | "answered" | "dismissed" | "withdrawn" = "open",
	resolved = false,
) {
	await db.insert(narratorMessages).values({
		id: `message-${id}`,
		narratorId,
		role: "assistant",
		contentJson: [],
		createdAt: NOW,
	});
	await db.insert(narratorMessageRefs).values({
		id: `ref-${id}`,
		narratorId,
		messageId: `message-${id}`,
		seq: ++nextSeq,
	});
	await db.insert(narratorToolCalls).values({
		id: `call-${id}`,
		narratorId,
		messageId: `message-${id}`,
		toolUseId: `tool-${id}`,
		toolName: "AskUserQuestion",
		status: "success",
		inputJson: { async: true, context: "采样登录，等待期间继续静态调查" },
		createdAt: NOW,
	});
	const questions = [
		{
			id: "login",
			header: "如何登录？",
			description: "为只读采样选择登录方式",
			options: [{ header: "正常登录", description: "由用户登录", preview: "large-preview" }],
		},
	];
	await db.insert(narratorQuestions).values({
		id,
		narratorId,
		toolCallId: `call-${id}`,
		toolUseId: `tool-${id}`,
		questionsJson: questions,
		summaryJson: questions.map((question) => ({
			...question,
			options: question.options.map(({ header, description }) => ({ header, description })),
		})),
		context: "采样登录，等待期间继续静态调查",
		status,
		answersJson: status === "answered" ? { login: SECRET } : null,
		answerMessageId: status === "answered" ? `answer-${id}` : null,
		resolutionJson: resolved
			? { answerMessageId: `answer-${id}`, note: "采样已结束", resolvedAt: NOW, actor: narratorId }
			: null,
		createdAt: NOW,
	});
}

beforeEach(async () => {
	await db.insert(users).values([
		{ id: OWNER, username: OWNER, passwordHash: "test", createdAt: NOW },
		{ id: VIEWER, username: VIEWER, passwordHash: "test", createdAt: NOW },
	]);
	await db.insert(narrators).values([
		{
			id: ROOT,
			ownerUserId: OWNER,
			visibility: "private",
			writeAudience: "owner",
			title: "Private owner session",
			createdAt: NOW,
			updatedAt: NOW,
		},
		{
			id: PUBLIC,
			ownerUserId: OWNER,
			visibility: "public",
			writeAudience: "owner",
			title: "Readable session",
			createdAt: NOW,
			updatedAt: NOW,
		},
		{
			id: PRIVATE,
			ownerUserId: VIEWER,
			visibility: "private",
			writeAudience: "owner",
			title: "Other private session",
			createdAt: NOW,
			updatedAt: NOW,
		},
	]);
});

afterEach(() => cleanDb(sqlite));
afterAll(() => {
	mock.module("../../db", () => realDb);
	mock.restore();
});

describe("async question lifecycle HTTP API", () => {
	test("summary pages retain terminal cards without exposing answers or previews", async () => {
		await seedQuestion("open");
		await seedQuestion("answered", ROOT, "answered");
		const response = await appAs().request(`/narrators/${ROOT}/questions?filter=all`);
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("no-store");
		const text = await response.text();
		expect(text).not.toContain(SECRET);
		expect(text).not.toContain("large-preview");
		const page = JSON.parse(text);
		expect(page.items.map((item: { id: string }) => item.id).sort()).toEqual(["answered", "open"]);
	});

	test("a full tool-id batch reaches older questions in one indexed Worker read without snapshots", async () => {
		await seedQuestion("a-old", ROOT, "answered");
		await seedQuestion("a-legacy");
		sqlite.run("UPDATE narrator_questions SET summary_json = NULL WHERE id = 'a-legacy'");
		for (let i = 0; i < 34; i++) await seedQuestion(`new-${i}`);
		const base = `/narrators/${ROOT}/questions?filter=all&limit=32`;
		const first = await (await appAs().request(base)).json();
		expect(first.nextCursor).toBeTruthy();
		expect(first.items.some((row: { id: string }) => row.id.startsWith("a-"))).toBe(false);
		const ids = ["a-old", "a-legacy", ...Array.from({ length: 30 }, (_, i) => `new-${i}`)];
		const query = ids.map((id) => `&toolCallIds=call-${id}`).join("");
		const dispatch = spyOn(pool, "runReadTask");
		try {
			const response = await appAs().request(base + query);
			expect(response.status).toBe(200);
			expect(response.headers.get("cache-control")).toBe("no-store");
			const text = await response.text();
			expect(text).not.toContain(SECRET);
			expect(text).not.toContain("large-preview");
			const page = JSON.parse(text);
			expect(page.nextCursor).toBeNull();
			expect(page.openCount).toBe(31);
			expect(page.items.map((row: { id: string }) => row.id).sort()).toEqual(ids.sort());
			expect(page.items).toContainEqual(
				expect.objectContaining({
					id: "a-old",
					toolCallId: "call-a-old",
					toolUseId: "tool-a-old",
					narratorId: ROOT,
					status: "answered",
					questions: [{ id: "login", header: "如何登录？" }],
				}),
			);
			expect(page.items).toContainEqual(expect.objectContaining({ id: "a-legacy", questions: [] }));
			const tasks = dispatch.mock.calls.flatMap(([, task]) =>
				task.kind === "selectRows" && task.sql.includes("narrator_questions") ? [task] : [],
			);
			expect(tasks).toHaveLength(1);
			const [task] = tasks;
			expect(task.maxRows).toBe(32);
			expect(task.sql).not.toMatch(
				/questions_json|answers_json|annotations_json|input_json|output_json|count\(/i,
			);
			const plan = sqlite
				.prepare<{ detail: string }, typeof task.params>(`EXPLAIN QUERY PLAN ${task.sql}`)
				.all(...task.params);
			expect(plan.some(({ detail }) => detail.includes("idx_narrator_questions_tool_call"))).toBe(
				true,
			);
			expect(plan.some(({ detail }) => detail.startsWith("SCAN "))).toBe(false);
		} finally {
			dispatch.mockRestore();
		}
	});

	test("tool-id lookup requires an original visible Ask row in the authorized session", async () => {
		const ids = [
			"deferred",
			"copy",
			"detached",
			"mismatch",
			"wrong-owner",
			"wrong-tool",
			"form",
			"internal",
			"checkpoint",
		];
		for (const id of ids) await seedQuestion(id, PUBLIC);
		await seedQuestion("hidden", PRIVATE);
		sqlite.run("UPDATE narrator_questions SET origin = 'user_deferred' WHERE id = 'deferred'");
		sqlite.run("UPDATE narrator_questions SET origin = 'input_request' WHERE id = 'form'");
		sqlite.run(
			"UPDATE narrator_tool_calls SET execution_origin_tool_call_id = 'call-deferred' WHERE id = 'call-copy'",
		);
		sqlite.run("DELETE FROM narrator_message_refs WHERE id = 'ref-detached'");
		sqlite.run("UPDATE narrator_questions SET tool_use_id = 'tool-deferred' WHERE id = 'mismatch'");
		sqlite.run("UPDATE narrator_questions SET narrator_id = ? WHERE id = 'wrong-owner'", [ROOT]);
		sqlite.run("UPDATE narrator_tool_calls SET tool_name = 'Bash' WHERE id = 'call-wrong-tool'");
		sqlite.run("UPDATE narrator_tool_calls SET is_internal = 1 WHERE id = 'call-internal'");
		sqlite.run(
			"UPDATE narrator_tool_calls SET is_file_history_checkpoint = 1 WHERE id = 'call-checkpoint'",
		);
		const params = new URLSearchParams({ filter: "all" });
		for (const id of [...ids, "deferred", "hidden"]) params.append("toolCallIds", `call-${id}`);
		const response = await appAs(VIEWER).request(`/narrators/${PUBLIC}/questions?${params}`);
		expect(response.status).toBe(200);
		const page = await response.json();
		expect(page.items).toEqual([expect.objectContaining({ id: "deferred", canAct: false })]);
		expect((await appAs().request(`/narrators/${PRIVATE}/questions?${params}`)).status).toBe(404);
	});

	test("a row copied by an edit finds the question of the original it replaced, with its background", async () => {
		for (const id of ["edited", "both"]) {
			await seedQuestion(id);
			await db.insert(narratorMessages).values({
				id: `message-copy-${id}`,
				narratorId: ROOT,
				role: "assistant",
				contentJson: [],
				createdAt: NOW,
			});
			await db.insert(narratorMessageRefs).values({
				id: `ref-copy-${id}`,
				narratorId: ROOT,
				messageId: `message-copy-${id}`,
				seq: ++nextSeq,
			});
			await db.insert(narratorToolCalls).values({
				id: `copy-${id}`,
				narratorId: ROOT,
				messageId: `message-copy-${id}`,
				toolUseId: `tool-${id}`,
				toolName: "AskUserQuestion",
				status: "success",
				executionOriginToolCallId: `call-${id}`,
				createdAt: NOW,
			});
		}
		// Only the edit's session lost its original row; the other one still shows it.
		sqlite.run("DELETE FROM narrator_message_refs WHERE id = 'ref-edited'");
		const read = async (id: string) => {
			const response = await appAs().request(
				`/narrators/${ROOT}/questions?filter=all&toolCallIds=copy-${id}&toolCallIds=call-${id}`,
			);
			expect(response.status).toBe(200);
			return (await response.json()).items;
		};
		expect(await read("edited")).toEqual([
			expect.objectContaining({
				id: "edited",
				toolCallId: "call-edited",
				visibleToolCallId: "copy-edited",
				context: "采样登录，等待期间继续静态调查",
				canAct: true,
			}),
		]);
		const both = await read("both");
		expect(both).toEqual([expect.objectContaining({ id: "both", toolCallId: "call-both" })]);
		expect(both[0].visibleToolCallId).toBeUndefined();
	});

	test("empty, oversized, legacy or global row lookups cannot become a general list", async () => {
		const base = `/narrators/${ROOT}/questions?`;
		for (const query of [
			"toolCallIds=",
			"status=open&toolCallIds=a",
			"toolCallIds=a&".repeat(33),
		]) {
			expect((await appAs().request(base + query)).status).toBe(400);
		}
		expect((await appAs().request("/narrators/questions?toolCallIds=a")).status).toBe(400);
	});

	test("pending and history views classify current processing confirmation", async () => {
		await seedQuestion("pending", ROOT, "answered");
		await seedQuestion("handled", ROOT, "answered", true);
		await seedQuestion("skipped", ROOT, "dismissed");
		for (const [filter, expected] of [
			["pending", ["pending"]],
			["history", ["handled", "skipped"]],
		] as const) {
			const response = await appAs().request(`/narrators/${ROOT}/questions?filter=${filter}`);
			expect(response.status).toBe(200);
			const page = await response.json();
			expect(page.items.map((item: { id: string }) => item.id).sort()).toEqual([...expected]);
		}
	});

	test("global pages respect narrator read ACL and show read-only capabilities", async () => {
		await seedQuestion("owned", ROOT, "answered");
		await seedQuestion("public", PUBLIC, "answered");
		await seedQuestion("hidden", PRIVATE, "answered");
		const ownerResponse = await appAs().request("/narrators/questions?filter=pending");
		expect(ownerResponse.status).toBe(200);
		const ownerPage = await ownerResponse.json();
		expect(ownerPage.items.map((item: { id: string }) => item.id).sort()).toEqual([
			"owned",
			"public",
		]);
		const viewerResponse = await appAs(VIEWER).request("/narrators/questions?filter=pending");
		const viewerPage = await viewerResponse.json();
		const readable = viewerPage.items.find((item: { id: string }) => item.id === "public");
		expect(readable.canAct).toBe(false);
		expect(viewerPage.items.some((item: { id: string }) => item.id === "owned")).toBe(false);
	});

	test("detail reads are scoped to the authorized narrator", async () => {
		await seedQuestion("detail", PUBLIC, "answered");
		const response = await appAs(VIEWER).request(`/narrators/${PUBLIC}/questions/detail`);
		expect(response.status).toBe(200);
		const detail = await response.json();
		expect(detail.question.answers).toEqual({ login: SECRET });
		expect(detail.question.questions[0].options[0].preview).toBe("large-preview");
		expect(detail.supplements).toEqual([]);
		expect(detail.canAct).toBe(false);
		expect((await appAs().request(`/narrators/${ROOT}/questions/detail`)).status).toBe(404);
	});

	test("supplement write requires permission and matching question ownership", async () => {
		await seedQuestion("answer", PUBLIC, "answered");
		const body = { text: "更正：采用正常登录", answerMessageId: "answer-answer" };
		const request = {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		};
		const denied = await appAs(VIEWER).request(
			`/narrators/${PUBLIC}/questions/answer/supplement`,
			request,
		);
		expect([403, 404]).toContain(denied.status);
		const wrongOwner = await appAs().request(
			`/narrators/${ROOT}/questions/answer/supplement`,
			request,
		);
		expect(wrongOwner.status).toBe(404);
	});

	test("supplement creates a linked user event and reopens processing confirmation", async () => {
		await seedQuestion("supplement", ROOT, "answered", true);
		const response = await appAs().request(`/narrators/${ROOT}/questions/supplement/supplement`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				text: "  更正：采用正常登录。  ",
				answerMessageId: "answer-supplement",
			}),
		});
		expect(response.status).toBe(200);
		const result = await response.json();
		expect(result.question.resolution).toBeNull();
		expect(result.question.answers).toEqual({ login: SECRET });
		expect(result.question.answerMessageId).not.toBe("answer-supplement");
		const detailResponse = await appAs().request(`/narrators/${ROOT}/questions/supplement`);
		const detail = await detailResponse.json();
		expect(detail.supplements).toHaveLength(1);
		expect(detail.supplements[0].text).toBe("  更正：采用正常登录。  ");
		expect(detail.supplements[0].messageId).toBe(result.question.answerMessageId);
	});

	test("a stale supplement reference returns conflict without adding a user event", async () => {
		await seedQuestion("stale", ROOT, "answered");
		const response = await appAs().request(`/narrators/${ROOT}/questions/stale/supplement`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "更正", answerMessageId: "old-answer" }),
		});
		expect(response.status).toBe(409);
		const detail = await (await appAs().request(`/narrators/${ROOT}/questions/stale`)).json();
		expect(detail.question.answerMessageId).toBe("answer-stale");
		expect(detail.supplements).toEqual([]);
	});

	test("invalid event cursors and multibyte budgets return validation errors", async () => {
		await seedQuestion("bounded", ROOT, "answered");
		expect(
			(await appAs().request(`/narrators/${ROOT}/questions/bounded?cursor=invalid`)).status,
		).toBe(400);
		const response = await appAs().request(`/narrators/${ROOT}/questions/bounded/supplement`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "中".repeat(6000) }),
		});
		expect(response.status).toBe(400);
		const detail = await (await appAs().request(`/narrators/${ROOT}/questions/bounded`)).json();
		expect(detail.question.answerMessageId).toBe("answer-bounded");
		expect(detail.supplements).toEqual([]);
	});

	test("rejects excessive page sizes and empty supplements", async () => {
		await seedQuestion("answer", ROOT, "answered");
		expect((await appAs().request(`/narrators/${ROOT}/questions?filter=all&limit=33`)).status).toBe(
			400,
		);
		expect((await appAs().request(`/narrators/${ROOT}/questions/answer?limit=33`)).status).toBe(
			400,
		);
		const response = await appAs().request(`/narrators/${ROOT}/questions/answer/supplement`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "  " }),
		});
		expect(response.status).toBe(400);
	});

	test("ignore closes an open question without an answer message", async () => {
		await seedQuestion("ignorable", ROOT);
		const response = await appAs().request(`/narrators/${ROOT}/questions/ignorable/ignore`, {
			method: "POST",
		});
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.ok).toBe(true);
		expect(body.question.status).toBe("withdrawn");
		// Ignore is inbox hygiene, not a decision the model hears about.
		expect(body.question.answerMessageId).toBeNull();
		expect(body.question.decidedBy).toBe(OWNER);
		// A second ignore loses the race against the first one's terminal state.
		expect(
			(await appAs().request(`/narrators/${ROOT}/questions/ignorable/ignore`, { method: "POST" }))
				.status,
		).toBe(409);
	});

	test("ignore is scoped to the question's own narrator and existing rows", async () => {
		await seedQuestion("foreign-owned", PRIVATE);
		// The caller may not name a narrator they can reach to close somebody else's question.
		expect(
			(
				await appAs().request(`/narrators/${PUBLIC}/questions/foreign-owned/ignore`, {
					method: "POST",
				})
			).status,
		).toBe(404);
		expect(
			(await appAs().request(`/narrators/${ROOT}/questions/ghost/ignore`, { method: "POST" }))
				.status,
		).toBe(404);
	});
});
