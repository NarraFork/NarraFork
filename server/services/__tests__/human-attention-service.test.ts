import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { narratorsApi } from "@frontend/lib/api/narrators";
import {
	HUMAN_ATTENTION_DETAIL_MAX_BYTES,
	type HumanAttentionItem,
	type HumanAttentionPage,
	sessionAttentionCursor,
	sessionQuestionCursor,
} from "@shared/human-attention";
import { eq } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { Hono } from "hono";
import { cleanDb } from "../../../tests/setup";
import {
	aclGrants,
	artifacts,
	narratorMessageRefs,
	narratorMessages,
	narratorProjectLinks,
	narratorQuestions,
	narrators,
	narratorToolCalls,
	projects,
	projectTeams,
	users,
} from "../../db/schema";
import * as workerRead from "../../db/worker-read";
import { buildAppErrorResponse } from "../../lib/app-error-response";
import { DbReadError } from "../../lib/db-worker/errors";
import { logger } from "../../lib/logger";
import type { PendingDangerReflection, PendingPermission } from "../narrator-session-state";
import { checkAttentionRead } from "../outline/store/attention-read";
import {
	captureWorkerRejection,
	captureWorkerRejectionThrower,
	getNarratorWorkerTestDb,
} from "./narrator-worker-fixture";

const dbFixture = getNarratorWorkerTestDb();
const { db, sqlite } = dbFixture;
await dbFixture.ready;
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite }));
const { listHumanAttentionForPrincipal: list, getHumanAttentionForPrincipal: detail } =
	await import("../human-attention-service");
const { pendingPermissions, pendingDangerReflections, pendingDangerConfirmations } =
	await import("../narrator-session-state");
const {
	createTaskReflectionDecision,
	cleanupTaskReflection,
	getTaskReflectionAwaitingUser,
	takeOverTaskReflection,
	confirmTaskReflection,
} = await import("../../lib/agent/tools/task-reflection");
const { createExitPlanReflectionDecision, cleanupExitPlanReflection, takeOverExitPlanReflection } =
	await import("../../lib/agent/tools/exit-plan-reflection");
const { awaitAsyncQuestion, isAsyncQuestionAwaited, setQuestionServiceSeam } =
	await import("../narrator-question-service");
const { AppError, NotFoundError } = await import("../../lib/errors");
const { narratorRoutes } = await import("../../routes/narrators");
const now = "2026-09-07T00:00:00.000Z";
const owner = { userId: "owner", isAdmin: false };
const reader = { userId: "reader", isAdmin: false };
const outsider = { userId: "outsider", isAdmin: false };
let sequence = 0;
const tasks = new Set<string>();
const plans = new Set<string>();
const controllers: AbortController[] = [];

async function narrator(id: string, values: Partial<typeof narrators.$inferInsert> = {}) {
	await db.insert(narrators).values({
		id,
		ownerUserId: owner.userId,
		visibility: "private",
		writeAudience: "owner",
		title: `Title ${id}`,
		createdAt: now,
		updatedAt: now,
		...values,
	});
	await db.insert(narratorMessages).values({
		id: `message-${id}`,
		narratorId: id,
		role: "assistant",
		contentJson: [],
		createdAt: now,
	});
	return id;
}

async function call(
	narratorId: string,
	values: Partial<typeof narratorToolCalls.$inferInsert> = {},
) {
	const id = `call-${++sequence}`;
	await db.insert(narratorToolCalls).values({
		id,
		narratorId,
		messageId: `message-${narratorId}`,
		toolUseId: `tool-${id}`,
		toolName: "Bash",
		status: "pending",
		createdAt: now,
		...values,
	});
	const row = db
		.select()
		.from(narratorToolCalls)
		.where(eq(narratorToolCalls.id, values.id ?? id))
		.get();
	if (!row) throw new Error("Missing tool fixture");
	return row;
}

async function permission(
	narratorId: string,
	opts: {
		id?: string;
		toolName?: string;
		input?: Record<string, unknown>;
		live?: Partial<PendingPermission>;
	} = {},
) {
	const row = await call(narratorId, {
		...(opts.id ? { id: opts.id } : {}),
		toolName: opts.toolName ?? "Bash",
		inputJson: { oldPersistedInput: true },
	});
	const controller = new AbortController();
	controllers.push(controller);
	const pending: PendingPermission = {
		input: opts.input ?? { command: "pwd" },
		narratorId,
		toolUseId: row.toolUseId,
		toolName: row.toolName,
		cwd: "/test",
		locale: "en",
		signal: controller.signal,
		broadcastTargetId: narratorId,
		resolve: () => {},
		cleanup: () => pendingPermissions.delete(row.id),
		...opts.live,
	};
	pendingPermissions.set(row.id, pending);
	return { row, pending, controller };
}

async function question(
	narratorId: string,
	id = `question-${++sequence}`,
	questions: unknown = [
		{ header: "Secret question body", id: "key", options: [{ header: "yes" }] },
	],
) {
	const row = await call(narratorId, { toolName: "AskUserQuestion", status: "success" });
	await db.insert(narratorQuestions).values({
		id,
		narratorId,
		toolCallId: row.id,
		toolUseId: row.toolUseId,
		questionsJson: questions,
		createdAt: now,
	});
	return id;
}

async function inputRequest(narratorId: string, id: string, assignedUserId: string | null) {
	const row = await call(narratorId, { toolName: "Canvas", status: "success" });
	await db.insert(narratorQuestions).values({
		id,
		narratorId,
		toolCallId: row.id,
		toolUseId: row.toolUseId,
		origin: "input_request",
		assignedUserId,
		summaryJson: [{ id: "form", header: `Title ${id}` }],
		questionsJson: { source: "Secret frozen form" },
		createdAt: now,
	});
	return row;
}

async function canvasRequest(asker: string, source: string, assignedUserId: string) {
	const request = await inputRequest(asker, "decision", assignedUserId);
	const show = await call(source, {
		id: "secret-show",
		toolUseId: "secret-use",
		toolName: "Canvas",
		status: "success",
	});
	await db.insert(narratorMessageRefs).values(
		[asker, source].map((id) => ({
			id: `ref-${id}`,
			narratorId: id,
			messageId: `message-${id}`,
			seq: 1,
		})),
	);
	await db
		.update(narratorQuestions)
		.set({
			canvasToolCallId: show.id,
			assignmentVersion: 3,
			summaryJson: [{ id: "form", header: "Secret display title" }],
		})
		.where(eq(narratorQuestions.id, "decision"));
	return {
		request,
		canvas: { narratorId: source, toolCallId: show.id, toolUseId: show.toolUseId },
	};
}

beforeEach(async () => {
	mock.restore();
	for (const id of tasks) cleanupTaskReflection(id);
	for (const id of plans) cleanupExitPlanReflection(id);
	tasks.clear();
	plans.clear();
	for (const controller of controllers) controller.abort();
	controllers.length = 0;
	pendingPermissions.clear();
	pendingDangerReflections.clear();
	pendingDangerConfirmations.clear();
	cleanDb(sqlite);
	sequence = 0;
	await db.insert(users).values(
		[owner, reader, outsider].map((user) => ({
			id: user.userId,
			username: user.userId,
			passwordHash: "test",
			createdAt: now,
		})),
	);
	setQuestionServiceSeam({
		isLoopRunning: () => false,
		broadcastToNarrator: () => {},
		emitAttention: () => {},
		emitAttentionResolved: () => {},
	});
});

afterAll(async () => {
	for (const id of tasks) cleanupTaskReflection(id);
	for (const id of plans) cleanupExitPlanReflection(id);
	for (const controller of controllers) controller.abort();
	pendingPermissions.clear();
	pendingDangerReflections.clear();
	pendingDangerConfirmations.clear();
	setQuestionServiceSeam(null);
	mock.restore();
	mock.module("../../db", () => realDb);
	cleanDb(sqlite);
	await dbFixture.close();
});

// Exercise the same route the browser calls against the isolated SQLite Worker database.
function attentionApp(actor: typeof owner) {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("user", {
			sub: actor.userId,
			role: actor.isAdmin ? "admin" : "user",
			iat: 0,
			exp: Number.MAX_SAFE_INTEGER,
		});
		await next();
	});
	app.onError((error) => {
		if (!(error instanceof AppError)) throw error;
		return Response.json({ error: error.message }, { status: error.statusCode });
	});
	app.route("/api/narrators", narratorRoutes);
	return app;
}

describe("session question attention", () => {
	test("the API pages only this session's actionable open questions and assigned forms", async () => {
		await narrator("current");
		await narrator("other");
		await permission("current");
		await question("other", "other-question");
		await inputRequest("other", "other-form", owner.userId);
		await question("current", "a");
		await inputRequest("current", "b", reader.userId);
		await inputRequest("current", "c", null);
		const form = await inputRequest("current", "d", owner.userId);
		await question("current", "e");
		await db
			.update(narratorQuestions)
			.set({ status: "withdrawn" })
			.where(eq(narratorQuestions.id, "e"));
		const app = attentionApp(owner);
		const original = globalThis.fetch;
		globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
			const url = new URL(String(input), "http://localhost");
			expect([...url.searchParams.keys()].sort()).toEqual(["cursor", "limit"]);
			const response = await app.request(url, init);
			expect(response.headers.get("Cache-Control")).toBe("no-store");
			return response;
		}) as typeof fetch;
		try {
			const params = { narratorId: "current", limit: 1 };
			const gates = await narratorsApi.getHumanAttention(params);
			expect(gates.items).toMatchObject([
				{ source: "permission", blocking: true, narratorId: "current" },
			]);
			if (!gates.nextCursor) throw new Error("Missing gates continuation");
			const first = await narratorsApi.getHumanAttention({ ...params, cursor: gates.nextCursor });
			expect(first.items.map((item) => item.id)).toEqual(["question:a"]);
			if (!first.nextCursor) throw new Error("Missing session continuation");
			const cursor = first.nextCursor;
			expect(
				await captureWorkerRejectionThrower(
					narratorsApi.getHumanAttention({ narratorId: "other", cursor }),
				),
			).toThrow("Invalid session question cursor");
			// The anchor can be answered while the next page is in flight.
			await db
				.update(narratorQuestions)
				.set({ status: "answered" })
				.where(eq(narratorQuestions.id, "a"));
			const last = await narratorsApi.getHumanAttention({ ...params, cursor });
			expect(last.nextCursor).toBeNull();
			expect(last.items).toHaveLength(1);
			expect(last.items[0]).toMatchObject({
				id: "question:d",
				narratorId: "current",
				toolName: "Canvas",
				toolUseId: form.toolUseId,
				toolCallId: form.id,
				assignmentVersion: 1,
				canAct: true,
				summary: "Title d",
			});
			expect(JSON.stringify(last)).not.toContain("Secret frozen form");
		} finally {
			globalThis.fetch = original;
		}
	});

	test("readers get no actionable page; write revocation also applies to continuations", async () => {
		await narrator("n", { visibility: "public" });
		await narrator("private");
		await question("private", "hidden");
		await question("n", "a");
		await inputRequest("n", "b", reader.userId);
		const app = attentionApp(reader);
		const page = async (cursor: string) => {
			const response = await app.request(`/api/narrators/human-attention?cursor=${cursor}&limit=1`);
			expect(response.status).toBe(200);
			return (await response.json()) as HumanAttentionPage;
		};
		const empty = { items: [], nextCursor: null };
		expect(await page(sessionQuestionCursor("private"))).toEqual(empty);
		const start = sessionQuestionCursor("n");
		expect(await page(start)).toEqual(empty);
		expect((await list(reader)).items[0]).toMatchObject({ id: "question:a", canAct: false });
		await db.insert(aclGrants).values({
			id: "drive",
			scopeType: "narrator",
			scopeId: "n",
			principalType: "user",
			principalId: reader.userId,
			capability: "write",
			createdAt: now,
		});
		const first = await page(start);
		if (!first.nextCursor) throw new Error("Missing session continuation");
		expect((await page(first.nextCursor)).items[0]).toMatchObject({
			id: "question:b",
			canAct: true,
		});
		const merged = await page(sessionAttentionCursor("n"));
		if (!merged.nextCursor) throw new Error("Missing merged continuation");
		expect(merged.items).toEqual(first.items);
		await db.delete(aclGrants).where(eq(aclGrants.id, "drive"));
		expect(await page(first.nextCursor)).toEqual(empty);
		expect(await page(merged.nextCursor)).toEqual(empty);
	});

	test("the route rejects malformed, cross-session and unassigned anchors without restarting", async () => {
		await narrator("n");
		await narrator("other");
		await question("n", "a");
		await question("other", "foreign");
		await inputRequest("n", "hidden", reader.userId);
		const app = attentionApp(owner);
		const start = { v: 1, phase: "session_questions", narratorId: "n", questionId: "" };
		for (const change of [
			{ narratorId: "" },
			{ narratorId: "n/other" },
			{ questionId: null },
			{ questionId: "a?" },
			{ questionId: "missing" },
			{ questionId: "foreign" },
			{ questionId: "hidden" },
		]) {
			const cursor = Buffer.from(JSON.stringify({ ...start, ...change })).toString("base64url");
			const response = await app.request(`/api/narrators/human-attention?cursor=${cursor}`);
			expect(response.status).toBe(400);
		}
		expect(() => sessionQuestionCursor("")).toThrow();
		const global = await list(owner, { limit: 1 });
		if (!global.nextCursor) throw new Error("Missing global continuation");
		expect(() => sessionQuestionCursor("n", global.nextCursor ?? undefined)).toThrow();
	});
});

describe("session attention", () => {
	const page = (narratorId: string, cursor?: string, limit = 1, principal = owner) =>
		list(principal, { cursor: sessionAttentionCursor(narratorId, cursor), limit });

	test("queries only this owner's indexed open sets in the Worker, not bodies or live registries", async () => {
		await narrator("local");
		await narrator("foreign");
		await permission("foreign");
		await permission("local");
		await question("local");
		const capture = spyOn(workerRead, "readQuery");
		const permissions = spyOn(pendingPermissions, Symbol.iterator);
		const dangers = spyOn(pendingDangerReflections, Symbol.iterator);
		try {
			const result = await page("local", undefined, 20);
			expect(result.items).toHaveLength(2);
			expect(permissions).not.toHaveBeenCalled();
			expect(dangers).not.toHaveBeenCalled();
			const reads = capture.mock.calls
				.map(([query, opts]) => ({ ...query.toSQL(), opts }))
				.filter(({ sql }) => /from "narrator_(questions|tool_calls)"/.test(sql));
			expect(reads).toHaveLength(2);
			for (const query of reads) {
				expect(query.opts).toMatchObject({ executionPolicy: "worker-required" });
				// The page's own rows are not bound to the optional sources' 2 s.
				expect(query.opts).not.toHaveProperty("deadlineAt");
				expect(query.sql).not.toMatch(
					/questions_json|input_json|output_json|permission_suggestions|content_json/,
				);
				expect(query.sql).toContain(" limit ");
				const plan = JSON.stringify(
					sqlite.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...(query.params as never[])),
				);
				expect(plan).toMatch(
					/SEARCH narrator_(?:questions|tool_calls) USING INDEX idx_(?:narrator_questions_narrator_status|toolcalls_status(?:_narrator_created)?)/,
				);
				expect(plan).not.toMatch(/SCAN narrator_(questions|tool_calls)/);
			}
		} finally {
			capture.mockRestore();
			permissions.mockRestore();
			dangers.mockRestore();
		}
	});

	test("kit approvals join writable session pages only, never the global or permission APIs", async () => {
		await narrator("n", { visibility: "public" });
		await permission("n", { id: "gate" });
		const kit = await import("../gen-ui/kit-requests");
		const request = kit.requestKitBuild("n", "w", "build", "private reason");
		const lookup = kit.getSessionKitAttention;
		const read = spyOn(kit, "getSessionKitAttention").mockImplementation((id) =>
			lookup(id, async () => ({
				contextKey: "key",
				revision: 1,
				deviceId: "local",
				cwd: "/project",
				pathFlavor: "posix",
				git: { workspaceKey: "w", repositoryKey: "repo", rootPath: "/project" },
				capabilities: { switchDirectory: true },
			})),
		);
		try {
			expect((await list(owner)).items.map((item) => item.id)).toEqual(["permission:gate"]);
			expect((await page("n", undefined, 1, reader)).items).toEqual([]);
			expect(read).not.toHaveBeenCalled();
			const first = await page("n");
			expect(first.items[0]?.id).toBe("permission:gate");
			if (!first.nextCursor) throw new Error("Missing kit continuation");
			const last = await page("n", first.nextCursor);
			expect(last.items).toMatchObject([
				{ id: `kit:${request.id}`, blocking: false, narratorId: "n" },
			]);
			expect(last.nextCursor).toBeNull();
			expect(JSON.stringify(last)).not.toContain("private reason");
			expect(await captureWorkerRejection(detail(owner, `kit:${request.id}`))).toBeInstanceOf(
				NotFoundError,
			);
			kit.dismissKitRequest("n", request.id);
			expect((await page("n", first.nextCursor)).items).toEqual([]);
		} finally {
			read.mockRestore();
			kit.resetKitRequestsForTest();
		}
	});

	test("worker-visible pending calls require a matching live owner and identity, not the broadcast target", async () => {
		await narrator("root");
		await narrator("child", {
			type: "subagent",
			aclRootNarratorId: "root",
			parentNarratorId: "root",
		});
		await db
			.insert(narratorMessageRefs)
			.values({ id: "ref", narratorId: "child", messageId: "message-child", seq: 1 });
		const live = await permission("child", { live: { broadcastTargetId: "root" } });
		await permission("child", { live: { toolUseId: "another" } });
		await permission("root", { live: { narratorId: "child" } });
		await permission("child", { live: { narratorId: "root" } });
		expect((await page("root")).items).toEqual([]);
		expect((await page("child", undefined, 10)).items).toEqual([
			expect.objectContaining({
				narratorId: "child",
				id: `permission:${live.row.id}`,
				messageId: "message-child",
				toolUseId: live.row.toolUseId,
			}),
		]);
		live.controller.abort();
		expect((await page("child")).items).toEqual([]);
	});

	test("stale rows yield an opaque advancing empty page; account, scope and ACL are rechecked", async () => {
		await narrator("n", { visibility: "public", writeAudience: "public" });
		await narrator("other");
		for (let i = 0; i < 36; i++) await call("n", { id: `private-${i}` });
		await permission("n", { id: "visible" });
		await question("n", "later");
		const first = await page("n");
		expect(first.items).toEqual([]);
		if (!first.nextCursor) throw new Error("No continuation for stale rows");
		const cursor = first.nextCursor;
		const raw = Buffer.from(cursor, "base64url").toString();
		expect(raw).not.toContain("private-");
		const parsed = JSON.parse(raw);
		for (const next of [
			{ ...parsed, narratorId: "other" },
			{ ...parsed, after: parsed.after.slice(1) },
			{ ...parsed, extra: 1 },
		]) {
			expect(
				await captureWorkerRejectionThrower(
					list(owner, { cursor: Buffer.from(JSON.stringify(next)).toString("base64url") }),
				),
			).toThrow("Invalid human attention cursor");
		}
		expect(await captureWorkerRejectionThrower(page("n", cursor, 1, reader))).toThrow(
			"Invalid human attention cursor",
		);
		const second = await page("n", cursor);
		expect(second.items.map((item) => item.id)).toEqual(["permission:visible"]);
		expect((await page("n", second.nextCursor ?? undefined)).items.map((item) => item.id)).toEqual([
			"question:later",
		]);
		await db.update(narrators).set({ status: "archived" }).where(eq(narrators.id, "n"));
		expect(await page("n", cursor)).toEqual({ items: [], nextCursor: null });
	});

	test("orders across pages by blocking, timestamp and ID, retaining the old question partition", async () => {
		await narrator("n", { visibility: "public" });
		await permission("n", {
			id: "plan",
			toolName: "ExitPlanMode",
			input: { plan: "private plan" },
		});
		await permission("n", {
			id: "ask",
			toolName: "AskUserQuestion",
			input: { questions: [{ header: "Choice", description: "private question" }] },
		});
		await question("n", "new");
		await question("n", "old");
		const earlier = "2026-08-01T00:00:00.000Z";
		await db
			.update(narratorQuestions)
			.set({ createdAt: earlier })
			.where(eq(narratorQuestions.id, "old"));
		await db
			.update(narratorToolCalls)
			.set({ permissionStartedAt: earlier })
			.where(eq(narratorToolCalls.id, "plan"));
		const order: string[] = [];
		let cursor: string | undefined;
		for (let i = 0; i < 6; i++) {
			const result = await page("n", cursor);
			expect(JSON.stringify(result)).not.toContain("private");
			order.push(...result.items.map((item) => item.id));
			if (!result.nextCursor) break;
			cursor = result.nextCursor;
		}
		expect(order).toEqual(["permission:plan", "permission:ask", "question:old", "question:new"]);
		const legacy = await list(owner, { cursor: sessionQuestionCursor("n"), limit: 1 });
		expect(legacy.items.map((item) => item.id)).toEqual(["question:new"]);
		const next = legacy.nextCursor;
		if (!next || !cursor) throw new Error("Missing session continuations");
		expect(() => sessionAttentionCursor("n", next)).toThrow();
		expect(() => sessionQuestionCursor("n", cursor)).toThrow();
		const last = await list(owner, { cursor: sessionQuestionCursor("n", next) });
		expect(last.items.map((item) => item.id)).toEqual(["question:old"]);
		expect(last.nextCursor).toBeNull();
		expect((await page("n", undefined, 10, reader)).items).toHaveLength(0);
	});
});

describe("session attention without an optional source", () => {
	const page = (cursor?: string, limit = 20, signal?: AbortSignal) =>
		list(owner, { cursor: sessionAttentionCursor("n", cursor), limit, signal });
	const ids = (result: HumanAttentionPage) => result.items.map((item) => item.id);
	const timeout = new DbReadError("DB_READ_TASK_TIMEOUT", "deadline");

	async function seed() {
		await narrator("n");
		await permission("n", { id: "gate" });
		await question("n", "a");
		await question("n", "b");
		const inbox = await import("../outline/inbox");
		const decision: HumanAttentionItem = {
			id: "outline:q:one",
			kind: "outline_decision",
			source: "outline",
			requestId: "q:one",
			toolCallId: "",
			toolName: "Ask",
			narratorId: "n",
			narratorTitle: null,
			parentNarratorId: null,
			rootNarratorId: null,
			// Before both questions, so a page that returned them has passed it.
			createdAt: "2026-01-01T00:00:00.000Z",
			blocking: false,
			canAct: true,
			summary: "",
		};
		return {
			outline: spyOn(inbox, "sessionOutlineDecisions").mockResolvedValue({
				items: [decision],
				boundary: null,
			}),
		};
	}

	test("a hanging outline gives up at the page budget and keeps every row already read", async () => {
		const { outline } = await seed();
		outline.mockReturnValueOnce(new Promise(() => {}));
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const partial = await page();
			expect(ids(partial)).toEqual(["permission:gate", "question:a", "question:b"]);
			expect(partial).toMatchObject({ nextCursor: null, incomplete: true });
			expect(
				warn.mock.calls.filter(([, data]) => (data as { source?: string })?.source !== undefined),
			).toEqual([
				[expect.any(String), expect.objectContaining({ source: "outline", narratorId: "n" })],
			]);
			// The next change event or retry starts over and finds the decision.
			const fresh = await page();
			expect(ids(fresh)).toEqual(["permission:gate", "outline:q:one", "question:a", "question:b"]);
			expect(fresh).not.toHaveProperty("incomplete");
		} finally {
			warn.mockRestore();
			outline.mockRestore();
		}
	});

	test("cursors return to the outline from blocking rows, and end while it stays unavailable", async () => {
		const { outline } = await seed();
		try {
			outline.mockRejectedValueOnce(timeout);
			const gate = await page(undefined, 1);
			expect(ids(gate)).toEqual(["permission:gate"]);
			// Decisions sort after every blocking row, so none was passed over.
			expect(gate).not.toHaveProperty("incomplete");
			const cursor = gate.nextCursor;
			if (!cursor) throw new Error("Missing continuation");
			expect(ids(await page(cursor, 1))).toEqual(["outline:q:one"]);

			outline.mockRejectedValue(timeout);
			const seen: string[] = [];
			let next: string | null = cursor;
			for (let i = 0; next && i < 5; i++) {
				const result: HumanAttentionPage = await page(next, 1);
				expect(result.incomplete).toBe(true);
				seen.push(...ids(result));
				next = result.nextCursor;
			}
			expect(next).toBeNull();
			expect(seen).toEqual(["question:a", "question:b"]);
		} finally {
			outline.mockRestore();
		}
	});

	test("an unavailable kit lookup leaves the rest; a defect or a cancellation does not pass", async () => {
		const { outline } = await seed();
		const kit = await import("../gen-ui/kit-requests");
		const lookup = spyOn(kit, "getSessionKitAttention");
		try {
			lookup.mockRejectedValueOnce(new DbReadError("DB_READ_UNAVAILABLE", "no reader"));
			const partial = await page();
			expect(ids(partial)).toEqual([
				"permission:gate",
				"outline:q:one",
				"question:a",
				"question:b",
			]);
			expect(partial).toMatchObject({ nextCursor: null, incomplete: true });

			const defect = new TypeError("defect");
			lookup.mockRejectedValueOnce(defect);
			expect(await captureWorkerRejection(page())).toBe(defect);

			const controller = new AbortController();
			lookup.mockImplementationOnce(async () => {
				controller.abort(new Error("cancelled"));
				throw timeout;
			});
			// The cancelled required reads can report it first, with the pool's own error.
			const cancelled = await captureWorkerRejection(page(undefined, 20, controller.signal));
			expect([controller.signal.reason.message, "database read task aborted"]).toContain(
				(cancelled as Error).message,
			);
		} finally {
			lookup.mockRestore();
			outline.mockRestore();
		}
	});
});

describe("human attention discovery", () => {
	test("background subagent belongs to its true owner even with an idle parent and no subscriptions", async () => {
		await narrator("parent", { status: "idle" });
		await narrator("child", {
			type: "subagent",
			parentNarratorId: "parent",
			aclRootNarratorId: "parent",
			ownerUserId: outsider.userId,
			isBackground: true,
			status: "idle",
		});
		const p = await permission("child", {
			live: { broadcastTargetId: "parent", parentToolUseId: "parent-tool" },
		});
		const page = await list(owner);
		expect(page.nextCursor).toBeNull();
		expect(page.items).toHaveLength(1);
		expect(page.items[0]).toMatchObject({
			id: `permission:${p.row.id}`,
			narratorId: "child",
			parentNarratorId: "parent",
			rootNarratorId: "parent",
			canAct: true,
		});
		expect((await detail(owner, `permission:${p.row.id}`)).permission).toMatchObject({
			id: p.row.id,
			ownerNarratorId: "child",
			subagentNarratorId: "child",
			parentToolUseId: "parent-tool",
			inputJson: { command: "pwd" },
		});
		expect((await list(outsider)).items).toHaveLength(0);
		expect(await captureWorkerRejection(detail(outsider, `permission:${p.row.id}`))).toBeInstanceOf(
			NotFoundError,
		);
	});

	test("ordinary forks do not inherit grouping or parent ACL", async () => {
		await narrator("parent", { ownerUserId: outsider.userId });
		await narrator("fork", { parentNarratorId: "parent", aclRootNarratorId: "parent" });
		const id = await question("fork");
		expect((await list(owner)).items[0]).toMatchObject({
			id: `question:${id}`,
			parentNarratorId: null,
			rootNarratorId: null,
		});
		expect((await list(outsider)).items).toHaveLength(0);
	});

	test("read does not imply write, root changes take effect on every new request", async () => {
		await narrator("root", { visibility: "public" });
		await narrator("child", {
			type: "subagent",
			parentNarratorId: "root",
			aclRootNarratorId: "root",
		});
		const id = await question("child");
		expect((await list(reader)).items[0]?.canAct).toBe(false);
		expect((await detail(reader, `question:${id}`)).item.canAct).toBe(false);
		await db.insert(aclGrants).values({
			id: "grant-write",
			scopeType: "narrator",
			scopeId: "root",
			principalType: "user",
			principalId: reader.userId,
			capability: "write",
			createdAt: now,
		});
		expect((await list(reader)).items[0]?.canAct).toBe(true);
		await db.delete(aclGrants).where(eq(aclGrants.id, "grant-write"));
		await db.update(narrators).set({ visibility: "private" }).where(eq(narrators.id, "root"));
		expect((await list(reader)).items).toHaveLength(0);
		expect(await captureWorkerRejection(detail(reader, `question:${id}`))).toBeInstanceOf(
			NotFoundError,
		);
	});

	test("project membership gates read and write separately, for cwd-derived and explicit project context", async () => {
		await db.insert(projects).values({
			id: "p",
			name: "Project",
			gitPath: "/unused",
			ownerUserId: owner.userId,
			visibility: "private",
			createdAt: now,
			updatedAt: now,
		});
		// Sessions whose working directory the project index placed in the project.
		const linkToProject = (narratorId: string) =>
			db.insert(narratorProjectLinks).values({
				narratorId,
				projectId: "p",
				role: "primary",
				source: "cwd",
				directory: "/unused/work",
				updatedAt: now,
			});
		await narrator("project-n", {
			cwd: "/unused/work",
			visibility: "project",
			writeAudience: "project",
		});
		await linkToProject("project-n");
		await narrator("context-n", {
			contextProjectId: "p",
			visibility: "project",
			writeAudience: "project",
		});
		await narrator("private-n", { cwd: "/unused/work", visibility: "private" });
		await linkToProject("private-n");
		await question("project-n");
		await question("context-n");
		await question("private-n");
		expect((await list(reader)).items).toHaveLength(0);
		await db.insert(aclGrants).values({
			id: "project-read",
			scopeType: "project",
			scopeId: "p",
			principalType: "user",
			principalId: reader.userId,
			capability: "read",
			createdAt: now,
		});
		const readPage = await list(reader);
		expect(readPage.items).toHaveLength(2);
		for (const item of readPage.items) {
			expect(item).toMatchObject({ projectId: "p", projectName: "Project", canAct: false });
			expect((await detail(reader, item.id)).item).toEqual(item);
		}
		await db.update(aclGrants).set({ capability: "write" }).where(eq(aclGrants.id, "project-read"));
		expect((await list(reader)).items.every((item) => item.canAct)).toBe(true);
		await db.delete(aclGrants).where(eq(aclGrants.id, "project-read"));
		expect((await list(reader)).items).toHaveLength(0);
		expect((await list({ ...outsider, isAdmin: true })).items).toHaveLength(3);
	});

	test("a readable child never exposes a hidden project or falls back to its root or other links", async () => {
		const secretName = "Private project".repeat(100);
		await db.insert(projects).values([
			{ id: "shown", name: "Root project", visibility: "public", createdAt: now, updatedAt: now },
			{
				id: "hidden",
				name: secretName,
				visibility: "private",
				ownerUserId: outsider.userId,
				createdAt: now,
				updatedAt: now,
			},
		]);
		await narrator("root", { contextProjectId: "shown", visibility: "public" });
		await narrator("child", {
			type: "subagent",
			parentNarratorId: "root",
			aclRootNarratorId: "root",
			contextProjectId: "hidden",
		});
		await narrator("additional-only", { visibility: "public" });
		await db.insert(narratorProjectLinks).values([
			// Even a stale primary link must not override an explicit context.
			{ narratorId: "child", projectId: "shown", role: "primary", source: "cwd", updatedAt: now },
			{
				narratorId: "additional-only",
				projectId: "shown",
				role: "additional",
				source: "cwd",
				updatedAt: now,
			},
		]);
		await question("child");
		await permission("child");
		await question("additional-only");
		const page = await list(reader);
		expect(page.items).toHaveLength(3);
		for (const item of page.items) {
			expect(item).toMatchObject({ projectId: null, projectName: null });
			expect((await detail(reader, item.id)).item).toEqual(item);
		}
		expect(JSON.stringify(page)).not.toContain("hidden");
		expect(JSON.stringify(page)).not.toContain("Private project");
		const children = (await list(outsider)).items.filter((item) => item.narratorId === "child");
		expect(children).toHaveLength(2);
		for (const item of children) {
			expect(item).toMatchObject({ projectId: "hidden", projectName: secretName.slice(0, 160) });
		}
	});

	test("coordinator decisions need project write as well as session write, unlike worker decisions", async () => {
		await db.insert(projects).values({
			id: "team-project",
			name: "Team",
			visibility: "public",
			ownerUserId: owner.userId,
			createdAt: now,
			updatedAt: now,
		});
		await narrator("lead", { contextProjectId: "team-project", visibility: "public" });
		await db.insert(projectTeams).values({
			narratorId: "lead",
			projectId: "team-project",
			baseBranch: "main",
			createdAt: now,
			updatedAt: now,
		});
		await narrator("worker", {
			type: "subagent",
			parentNarratorId: "lead",
			aclRootNarratorId: "lead",
		});
		await db.insert(aclGrants).values({
			id: "session-write",
			scopeType: "narrator",
			scopeId: "lead",
			principalType: "user",
			principalId: reader.userId,
			capability: "write",
			createdAt: now,
		});
		await question("lead");
		await permission("lead");
		await question("worker");
		await inputRequest("lead", "assigned", reader.userId);
		const session = { cursor: sessionQuestionCursor("lead") };
		expect((await list(reader, session)).items).toEqual([]);
		expect(await captureWorkerRejection(detail(reader, "question:assigned"))).toBeInstanceOf(
			NotFoundError,
		);
		expect((await list(outsider)).items).toEqual([]);
		const page = await list(reader);
		expect(page.items).toHaveLength(3);
		for (const item of page.items) {
			expect(item.canAct).toBe(item.narratorId === "worker");
			expect((await detail(reader, item.id)).item.canAct).toBe(item.canAct);
		}
		await db.insert(aclGrants).values({
			id: "project-write",
			scopeType: "project",
			scopeId: "team-project",
			principalType: "user",
			principalId: reader.userId,
			capability: "write",
			createdAt: now,
		});
		expect((await list(reader)).items.map((item) => item.canAct)).toEqual([true, true, true, true]);
		expect((await detail(reader, "question:assigned")).item.toolName).toBe("Canvas");
		expect((await list(reader, session)).items).toHaveLength(2);

		// A worker can still ask after its coordinator's independent drive gate closes.
		const { canvas } = await canvasRequest("worker", "lead", reader.userId);
		const id = "question:decision";
		expect((await detail(reader, id)).item).toMatchObject({ canAct: true, canvas });
		await db.delete(aclGrants).where(eq(aclGrants.id, "project-write"));
		const { item } = await detail(reader, id);
		expect(item).toMatchObject({
			narratorId: "worker",
			canvasUnavailable: true,
			canAct: false,
			summary: "",
			assignmentVersion: 3,
		});
		expect(item).not.toHaveProperty("canvas");
		expect(JSON.stringify(item)).not.toContain("lead");
		expect((await list(reader, { cursor: sessionQuestionCursor("worker") })).items).toContainEqual(
			item,
		);
		await db.delete(aclGrants).where(eq(aclGrants.id, "session-write"));
		expect(await captureWorkerRejection(detail(reader, id))).toBeInstanceOf(NotFoundError);
		expect((await list(reader)).items).toEqual([]);
	});

	test("a lost canvas stays assigned without exposing its source and recovers on refresh", async () => {
		await narrator("asker");
		await narrator("secret-source", {
			type: "subagent",
			parentNarratorId: "asker",
			aclRootNarratorId: "asker",
		});
		const { request, canvas } = await canvasRequest("asker", "secret-source", owner.userId);
		const canvasId = "secret-canvas";
		await db.insert(artifacts).values({
			...canvas,
			id: canvasId,
			rootId: "asker",
			resourceKey: "secret-resource",
			creatorId: owner.userId,
			title: "Secret display title",
			description: "",
			usage: "temporary",
			format: "canvas",
			revision: "1",
			sourceHash: "a".repeat(64),
			createdAt: now,
			updatedAt: now,
		});
		await db.update(narratorQuestions).set({ canvasId });
		const id = "question:decision";
		const session = { cursor: sessionQuestionCursor("asker") };
		const active = await detail(owner, id);
		expect(active.item).toMatchObject({
			canvas: { ...canvas, canvasId },
			summary: "Secret display title",
			assignmentVersion: 3,
			canAct: true,
		});
		expect(active.item).not.toHaveProperty("canvasUnavailable");
		const source = eq(narrators.id, canvas.narratorId);
		await db.update(narrators).set({ status: "archived" }).where(source);
		const page = await list(owner);
		expect(page.items).toMatchObject([
			{
				id,
				narratorId: "asker",
				requestId: "decision",
				assignmentVersion: 3,
				toolName: "Canvas",
				toolCallId: request.id,
				toolUseId: request.toolUseId,
				messageId: request.messageId,
				canAct: false,
				canvasUnavailable: true,
				summary: "",
			},
		]);
		expect(page.items[0]).not.toHaveProperty("canvas");
		expect(JSON.stringify(page)).not.toMatch(/secret/i);
		expect(await list(owner, session)).toEqual(page);
		expect(await list(owner, { cursor: sessionAttentionCursor("asker") })).toEqual(page);
		expect(await detail(owner, id)).toEqual({ item: page.items[0] });
		const admin = { ...outsider, isAdmin: true };
		expect((await list(admin)).items).toEqual([]);
		expect(await captureWorkerRejection(detail(admin, id))).toBeInstanceOf(NotFoundError);

		await db.update(narrators).set({ status: "idle" }).where(source);
		expect(await detail(owner, id)).toEqual(active);
		await db.update(narrators).set({ deletedAt: now }).where(source);
		expect(await list(owner)).toEqual(page);
		await db.update(narrators).set({ deletedAt: null }).where(source);
		await db
			.update(narratorToolCalls)
			.set({ outputCleared: true })
			.where(eq(narratorToolCalls.id, canvas.toolCallId));
		expect(await list(owner)).toEqual(page);
		await db
			.update(narratorToolCalls)
			.set({ outputCleared: false })
			.where(eq(narratorToolCalls.id, canvas.toolCallId));
		expect((await list(owner, session)).items).toEqual([active.item]);
		// A missing publication must not fall back to the still visible original show.
		await db.delete(artifacts).where(eq(artifacts.id, canvasId));
		expect(await list(owner)).toEqual(page);
		await db.update(narratorQuestions).set({ status: "withdrawn" });
		expect((await list(owner)).items).toEqual([]);
		expect(await captureWorkerRejection(detail(owner, id))).toBeInstanceOf(NotFoundError);
	});

	test("GenUI exposes only a summary to the assignee with current drive rights, never a proxy", async () => {
		await narrator("n", { visibility: "public" });
		const row = await inputRequest("n", "form", reader.userId);
		await inputRequest("n", "unassigned", null);
		const id = "question:form";
		const admin = { ...outsider, isAdmin: true };
		for (const actor of [reader, owner, admin]) {
			expect((await list(actor)).items).toEqual([]);
			expect(await captureWorkerRejection(detail(actor, id))).toBeInstanceOf(NotFoundError);
		}
		await db.insert(aclGrants).values({
			id: "form-write",
			scopeType: "narrator",
			scopeId: "n",
			principalType: "user",
			principalId: reader.userId,
			capability: "write",
			createdAt: now,
		});
		const page = await list(reader);
		expect(page.items).toHaveLength(1);
		expect(page.items[0]).toMatchObject({
			id,
			source: "question",
			kind: "async_question",
			requestId: "form",
			toolName: "Canvas",
			toolCallId: row.id,
			toolUseId: row.toolUseId,
			summary: "Title form",
			canAct: true,
			blocking: false,
		});
		expect(JSON.stringify(page)).not.toContain("Secret frozen form");
		expect(await detail(reader, id)).toEqual({ item: page.items[0] });
		expect(await captureWorkerRejection(detail(reader, "question:unassigned"))).toBeInstanceOf(
			NotFoundError,
		);
		await db.delete(aclGrants).where(eq(aclGrants.id, "form-write"));
		expect((await list(reader)).items).toEqual([]);
		expect(await captureWorkerRejection(detail(reader, id))).toBeInstanceOf(NotFoundError);
	});

	test("mixed question pages skip unassigned and other users' forms before choosing a cursor", async () => {
		await narrator("n");
		await question("n", "a");
		await inputRequest("n", "b", reader.userId);
		await inputRequest("n", "c", owner.userId);
		await inputRequest("n", "d", null);
		await question("n", "e");
		const first = await list(owner, { limit: 1 });
		expect(first.items.map((it) => it.id)).toEqual(["question:a"]);
		expect(first.nextCursor).toBeTruthy();
		const second = await list(owner, { limit: 1, cursor: first.nextCursor ?? undefined });
		expect(second.items.map((it) => it.id)).toEqual(["question:c"]);
		expect(second.nextCursor).toBeTruthy();
		const third = await list(owner, { limit: 1, cursor: second.nextCursor ?? undefined });
		expect(third.items.map((it) => it.id)).toEqual(["question:e"]);
		expect(third.nextCursor).toBeNull();
		expect((await detail(owner, "question:e")).question?.questions[0]?.header).toBe(
			"Secret question body",
		);
	});

	test("only live, undecided requests appear; aborted, removed, and stale rows disappear", async () => {
		await narrator("n", { status: "waiting" });
		await call("n"); // Persisted pending alone is NOT a decision.
		const p = await permission("n");
		const id = await question("n");
		expect((await list(owner)).items).toHaveLength(2);
		await db
			.update(narratorToolCalls)
			.set({ status: "success" })
			.where(eq(narratorToolCalls.id, p.row.id));
		await db
			.update(narratorQuestions)
			.set({ status: "answered" })
			.where(eq(narratorQuestions.id, id));
		expect((await list(owner)).items).toHaveLength(0);
		expect(await captureWorkerRejection(detail(owner, `permission:${p.row.id}`))).toBeInstanceOf(
			NotFoundError,
		);
		expect(await captureWorkerRejection(detail(owner, `question:${id}`))).toBeInstanceOf(
			NotFoundError,
		);
		await db
			.update(narratorToolCalls)
			.set({ status: "pending" })
			.where(eq(narratorToolCalls.id, p.row.id));
		p.controller.abort();
		expect((await list(owner)).items).toHaveLength(0);
		expect(await captureWorkerRejection(detail(owner, `permission:${p.row.id}`))).toBeInstanceOf(
			NotFoundError,
		);
	});

	test("task takeover uses synthetic decision id, hides automatic reflection and resolves through the existing registry", async () => {
		await narrator("n");
		const row = await call("n", { toolName: "Edit" });
		const requestId = "task_reflection_synthetic";
		tasks.add(requestId);
		const decision = createTaskReflectionDecision(requestId, {
			narratorId: "n",
			broadcastTargetId: "n",
			toolCallId: row.id,
			toolUseId: row.toolUseId,
			toolName: "Edit",
			inputJson: { file_path: "spec://tasks.json" },
			mutations: [{ text: "protected work" }],
		});
		expect(getTaskReflectionAwaitingUser(requestId)).toBeNull();
		expect((await list(owner)).items).toHaveLength(0);
		const session = { cursor: sessionAttentionCursor("n") };
		expect((await list(owner, session)).items).toEqual([]);
		await takeOverTaskReflection(requestId);
		expect(await list(owner, session)).toEqual(await list(owner));
		expect((await list(owner)).items[0]).toMatchObject({
			id: `permission:${requestId}`,
			requestId,
			toolCallId: row.id,
			kind: "reflection",
		});
		expect((await detail(owner, `permission:${requestId}`)).permission).toMatchObject({
			id: requestId,
			suggestions: [
				expect.objectContaining({ type: "task_reflection", status: "awaiting_user", requestId }),
			],
		});
		expect(await captureWorkerRejection(detail(owner, `permission:${row.id}`))).toBeInstanceOf(
			NotFoundError,
		);
		await confirmTaskReflection(requestId, "User approved the protected work", undefined, "user");
		expect((await decision).action).toBe("confirm");
		expect((await list(owner)).items).toHaveLength(0);
	});

	test("danger confirmation cache and automatic danger/plan/Ask reflections are not human decisions", async () => {
		await narrator("n");
		const row = await call("n");
		const danger: PendingDangerReflection = {
			requestId: row.id,
			toolCallId: row.id,
			narratorId: "n",
			broadcastTargetId: "n",
			toolUseId: row.toolUseId,
			toolName: "Bash",
			input: { command: "rm ./x" },
			fingerprint: "f",
			danger: { severity: "high", summary: "Danger", consequences: [], saferAlternatives: [] },
			startedAt: Date.now(),
			resolve: () => {},
			cleanup: () => {},
		};
		pendingDangerReflections.set(row.id, danger);
		pendingDangerConfirmations.set("cache", {
			narratorId: "n",
			fingerprint: "cache",
			expiresAt: Date.now() + 1000,
			summary: "already allowed",
		});
		const plan = await call("n", { toolName: "ExitPlanMode" });
		plans.add("exit_plan_synthetic");
		createExitPlanReflectionDecision("exit_plan_synthetic", {
			narratorId: "n",
			broadcastTargetId: "n",
			toolCallId: plan.id,
			toolUseId: plan.toolUseId,
			toolName: plan.toolName,
			inputJson: { plan: "plan" },
		});
		await takeOverExitPlanReflection("exit_plan_synthetic");
		const ask = await permission("n", {
			toolName: "AskUserQuestion",
			live: { questionReflectionAbort: new AbortController() },
		});
		expect((await list(owner)).items).toHaveLength(0);
		expect(
			await captureWorkerRejection(detail(owner, "permission:exit_plan_synthetic")),
		).toBeInstanceOf(NotFoundError);
		danger.reflectionStoppedByUser = true;
		ask.pending.questionReflectionStoppedByUser = true;
		expect((await list(owner)).items.map((i) => i.kind).sort()).toEqual([
			"blocking_question",
			"reflection",
		]);
		expect(
			(await list(owner, { cursor: sessionAttentionCursor("n") })).items.map((i) => i.kind).sort(),
		).toEqual(["blocking_question", "reflection"]);
		const realPlan = await permission("n", {
			toolName: "ExitPlanMode",
			input: { plan: "real approvable plan" },
		});
		expect((await detail(owner, `permission:${realPlan.row.id}`)).item.kind).toBe("plan_approval");
	});
});

describe("bounded paging and detail", () => {
	test("a plan approval carries 计划反思 availability only while its runner is live", async () => {
		await narrator("n");
		const plan = await permission("n", {
			toolName: "ExitPlanMode",
			input: { plan: "real approvable plan" },
			live: {
				planReflection: async (input) => ({ decision: { action: "manual" }, input }),
			},
		});
		const available = await detail(owner, `permission:${plan.row.id}`);
		expect(available.permission?.planReflectionAvailable).toBe(true);
		plan.pending.planReflectionRunning = true;
		const running = await detail(owner, `permission:${plan.row.id}`);
		expect(running.permission?.planReflectionAvailable).toBe(false);
		const bash = await permission("n");
		const other = await detail(owner, `permission:${bash.row.id}`);
		expect(other.permission).toBeDefined();
		expect(other.permission && "planReflectionAvailable" in other.permission).toBe(false);
	});

	test("more than 200 unreadable async rows cannot hide a readable question", async () => {
		await narrator("a-hidden", { ownerUserId: outsider.userId });
		await narrator("z-visible");
		for (let i = 0; i < 240; i++) await question("a-hidden", `hidden-${i}`);
		const id = await question("z-visible");
		const page = await list(owner, { limit: 1 });
		expect(page.items.map((item) => item.id)).toEqual([`question:${id}`]);
		expect(page.nextCursor).toBeNull();
	});

	test("live candidates are ACL filtered without truncating discovery at 200", async () => {
		await narrator("hidden", { ownerUserId: outsider.userId });
		await narrator("visible");
		for (let i = 0; i < 220; i++)
			await permission("hidden", { id: `a-${String(i).padStart(3, "0")}` });
		const visible = await permission("visible", { id: "z-visible" });
		expect((await list(owner, { limit: 1 })).items[0]?.id).toBe(`permission:${visible.row.id}`);
	});

	test("short/empty bounded live pages continue rather than lose visible data", async () => {
		await narrator("hidden", { ownerUserId: outsider.userId });
		await narrator("visible");
		for (let i = 0; i < 420; i++)
			await permission("hidden", { id: `a-${String(i).padStart(3, "0")}` });
		await permission("visible", { id: "z-visible" });
		const first = await list(owner);
		expect(first.items).toHaveLength(0);
		expect(first.nextCursor).not.toBeNull();
		const second = await list(owner, { cursor: first.nextCursor ?? undefined });
		expect(second.items.map((item) => item.id)).toEqual(["permission:z-visible"]);
		expect(second.nextCursor).toBeNull();
	});

	test("an unavailable outline is retried once after live gates, then left out of the inbox", async () => {
		await narrator("visible");
		await permission("visible", { id: "urgent" });
		await question("visible", "normal");
		const inbox = await import("../outline/inbox");
		const controller = new AbortController();
		const timeout = new DbReadError("DB_READ_TASK_TIMEOUT", "outline deadline");
		const read = spyOn(inbox, "listOutlineAttention").mockRejectedValue(timeout);
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const first = await list(owner);
			expect(first.items.map((i) => i.id)).toEqual(["permission:urgent"]);
			// Nothing was passed over yet: the outline comes next.
			expect(first).not.toHaveProperty("incomplete");
			if (!first.nextCursor) throw new Error("Missing outline continuation");
			const cursor = first.nextCursor;
			expect(JSON.parse(Buffer.from(cursor, "base64url").toString())).toEqual({
				v: 1,
				phase: "outline",
				after: "",
			});
			warn.mockClear();
			const partial = await list(owner, { cursor });
			expect(partial.items.map((i) => i.id)).toEqual(["question:normal"]);
			expect(partial).toMatchObject({ nextCursor: null, incomplete: true });
			expect(
				warn.mock.calls.filter(([, data]) => (data as { source?: string })?.source === "outline"),
			).toEqual([
				[expect.any(String), expect.objectContaining({ phase: "outline", code: timeout.code })],
			]);
			read.mockRejectedValueOnce(new DbReadError("DB_READ_UNAVAILABLE", "worker unavailable"));
			expect(await list(owner)).toEqual(first);
			// Only reader failures are optional. A defect and a cancellation still surface.
			const defect = new Error("defect");
			read.mockRejectedValueOnce(defect);
			expect(await list(owner, { cursor }).catch((e) => e)).toBe(defect);
			read.mockImplementationOnce(async () => {
				controller.abort(new Error("cancelled"));
				throw timeout;
			});
			expect(await list(owner, { cursor, signal: controller.signal }).catch((e) => e)).toBe(
				controller.signal.reason,
			);
			read.mockResolvedValueOnce([
				{
					...first.items[0]!,
					id: "outline:q:one",
					kind: "outline_decision",
					source: "outline",
					requestId: "q:one",
					blocking: false,
				},
			]);
			const second = await list(owner, { cursor });
			expect(second.items.map((i) => i.id)).toEqual(["outline:q:one", "question:normal"]);
			expect(second.nextCursor).toBeNull();
			expect(second).not.toHaveProperty("incomplete");
		} finally {
			warn.mockRestore();
			read.mockRestore();
		}
	});

	test("an outline that spent the whole page budget does not keep the questions out of the page", async () => {
		await narrator("visible");
		await question("visible", "normal");
		const inbox = await import("../outline/inbox");
		const read = spyOn(inbox, "listOutlineAttention").mockReturnValue(new Promise(() => {}));
		try {
			const page = await list(owner);
			expect(page.items.map((i) => i.id)).toEqual(["question:normal"]);
			expect(page).toMatchObject({ nextCursor: null, incomplete: true });
		} finally {
			read.mockRestore();
		}
	});

	test("a spent outline deadline answers 503, as the reader's own timeout does", async () => {
		const app = new Hono();
		app.onError((error, c) => buildAppErrorResponse(error, c) ?? c.text("unmapped", 500));
		app.get("/", (c) => {
			checkAttentionRead({ deadlineAt: 0 });
			return c.text("ok");
		});
		const response = await app.request("/");
		expect(response.status).toBe(503);
		expect(response.headers.get("Retry-After")).toBeTruthy();
		expect(await response.json()).toMatchObject({ code: "DB_READ_TASK_TIMEOUT" });
	});

	test("stable cursors cross live/async phases without duplicates, with live and awaited priority", async () => {
		await narrator("a");
		await narrator("b");
		await question("a", "a");
		await question("a", "b");
		const awaitedId = await question("b", "c");
		await db
			.update(narratorQuestions)
			.set({
				summaryJson: [{ id: "key", header: "Priority heading" }],
			})
			.where(eq(narratorQuestions.id, awaitedId));
		const p = await permission("b", { id: "urgent" });
		const abort = new AbortController();
		controllers.push(abort);
		const registered = Promise.withResolvers<void>();
		setQuestionServiceSeam({
			isLoopRunning: () => false,
			broadcastToNarrator: () => {},
			emitAttention: () => registered.resolve(),
			emitAttentionResolved: () => {},
		});
		const wait = awaitAsyncQuestion({
			questionId: awaitedId,
			narratorId: "b",
			timeoutMs: 0,
			signal: abort.signal,
		});
		await registered.promise;
		expect(isAsyncQuestionAwaited(awaitedId)).toBe(true);
		const merged = await list(owner, { cursor: sessionAttentionCursor("b"), limit: 1 });
		expect(merged.items[0]?.id).toBe("permission:urgent");
		if (!merged.nextCursor) throw new Error("Missing awaited continuation");
		expect((await list(owner, { cursor: merged.nextCursor })).items[0]).toMatchObject({
			id: "question:c",
			blocking: true,
		});
		const session = await list(owner, { cursor: sessionQuestionCursor("b") });
		expect(session.nextCursor).toBeNull();
		expect(session.items).toHaveLength(1);
		expect(session.items[0]).toMatchObject({ id: "question:c", blocking: true, canAct: true });
		const seen: string[] = [];
		let cursor: string | undefined;
		for (let i = 0; i < 8; i++) {
			const page = await list(owner, { limit: 1, cursor });
			if (i === 1) expect(page.items[0]?.summary).toBe("Priority heading");
			seen.push(...page.items.map((item) => item.id));
			if (!page.nextCursor) break;
			cursor = page.nextCursor;
		}
		expect(seen).toEqual([`permission:${p.row.id}`, "question:c", "question:a", "question:b"]);
		abort.abort();
		await wait;
	});

	test("invalid IDs/cursors fail closed, limit is clamped, cancellation is honored", async () => {
		expect(await captureWorkerRejection(detail(owner, "tool:123"))).toBeInstanceOf(NotFoundError);
		expect(await captureWorkerRejection(detail(owner, "permission:"))).toBeInstanceOf(
			NotFoundError,
		);
		expect(await captureWorkerRejectionThrower(list(owner, { cursor: "!bad" }))).toThrow(
			"Invalid human attention cursor",
		);
		expect(await captureWorkerRejectionThrower(list(owner, { cursor: "x".repeat(1025) }))).toThrow(
			"Invalid human attention cursor",
		);
		await narrator("n");
		for (let i = 0; i < 105; i++) await question("n");
		expect((await list(owner, { limit: 10_000 })).items).toHaveLength(100);
		expect((await list(owner, { limit: 0 })).items).toHaveLength(1);
		const controller = new AbortController();
		controller.abort();
		expect(
			await captureWorkerRejectionThrower(list(owner, { signal: controller.signal })),
		).toThrow();
	});

	test("list rows never read input, plans or forms; titles and summaries are clamped", async () => {
		await narrator("n", { title: "t".repeat(5000) });
		const p = await permission("n", {
			toolName: "ExitPlanMode",
			input: { plan: "secret plan body" },
		});
		await db
			.update(narratorToolCalls)
			.set({ permissionDecisionReason: "r".repeat(5000) })
			.where(eq(narratorToolCalls.id, p.row.id));
		await question("n");
		const page = await list(owner);
		expect(
			page.items.every((i) => (i.narratorTitle?.length ?? 0) <= 160 && i.summary.length <= 240),
		).toBe(true);
		expect(JSON.stringify(page)).not.toContain("secret plan body");
		expect(JSON.stringify(page)).not.toContain("Secret question body");
		expect(JSON.stringify(page)).not.toContain("inputJson");
	});

	test("only short question headings reach the list; context and full forms stay in the detail", async () => {
		await narrator("n");
		const context = "Only open the next card after the task finishes";
		const input = {
			context,
			questions: [{ header: "Live heading", description: "Full prompt" }],
		};
		const p = await permission("n", { toolName: "AskUserQuestion", input });
		const id = await question("n");
		await db
			.update(narratorQuestions)
			.set({
				context,
				summaryJson: [{ id: "key", header: "h".repeat(500), description: "Secret description" }],
			})
			.where(eq(narratorQuestions.id, id));
		const page = await list(owner);
		expect(page.items.map((item) => item.summary)).toEqual(["Live heading", "h".repeat(120)]);
		for (const text of [context, "Full prompt", "Secret description", "Secret question body"]) {
			expect(JSON.stringify(page)).not.toContain(text);
		}
		expect(await detail(owner, `permission:${p.row.id}`)).toMatchObject({
			item: { summary: "Live heading" },
			permission: { inputJson: input, decisionReason: "" },
		});
		expect(await detail(owner, `question:${id}`)).toMatchObject({
			item: { summary: "h".repeat(120) },
			question: { context },
		});
	});

	test("bad summary projections never fall back to the full form, or break a page", async () => {
		await narrator("n");
		for (const invalid of [
			"not JSON",
			'[{"header":{"body":"private"}}]',
			JSON.stringify([{ header: "x".repeat(16384) }]),
		]) {
			const id = await question("n");
			sqlite.run("update narrator_questions set summary_json = ? where id = ?", [invalid, id]);
		}
		await question("n"); // Legacy row without a summary.
		const page = await list(owner);
		expect(page.items.map((item) => item.summary)).toEqual(["", "", "", ""]);
		for (const item of page.items) expect((await detail(owner, item.id)).item.summary).toBe("");
	});

	test("blocking summaries never enumerate or copy the rest of a live form", async () => {
		await narrator("n");
		const first = { header: "x".repeat(1000) };
		const fail = () => {
			throw new Error("Read beyond the header");
		};
		const questions = [first];
		Object.defineProperty(first, "options", { enumerable: true, get: fail });
		Object.defineProperty(questions, "1", { enumerable: true, get: fail });
		await permission("n", { toolName: "AskUserQuestion", input: { questions } });
		const reads = spyOn(workerRead, "readQueryFirst");
		try {
			expect((await list(owner)).items[0]?.summary).toBe("x".repeat(120));
			const tools = reads.mock.calls.filter(([query]) =>
				query.toSQL().sql.includes("narrator_tool_calls"),
			);
			expect(tools).toHaveLength(1);
			for (const [query, options] of tools) {
				expect(query.toSQL().sql).not.toContain("input_json");
				expect(options?.executionPolicy).toBe("worker-required");
			}
		} finally {
			reads.mockRestore();
		}
	});

	test("oversized live inputs are rejected before enumeration/serialization of their tail", async () => {
		await narrator("n");
		let getterRead = false;
		const input: Record<string, unknown> = {
			plan: "x".repeat(HUMAN_ATTENTION_DETAIL_MAX_BYTES + 1),
		};
		Object.defineProperty(input, "tail", {
			enumerable: true,
			get() {
				getterRead = true;
				throw new Error("must not inspect tail");
			},
		});
		const p = await permission("n", { toolName: "ExitPlanMode", input });
		const result = await detail(owner, `permission:${p.row.id}`);
		expect(result.tooLarge).toBe(true);
		expect(result.permission).toBeUndefined();
		expect(getterRead).toBe(false);
		expect((await list(owner)).items).toHaveLength(1);
	});

	test("byte/escape/node/depth limits reject entire payloads, not partial approvals", async () => {
		await narrator("n");
		for (const input of [
			{ value: "中".repeat(90_000) },
			{ value: "\u0000".repeat(45_000) },
			{ value: Array(40_000).fill(null) },
		]) {
			const p = await permission("n", { input });
			expect(await detail(owner, `permission:${p.row.id}`)).toMatchObject({ tooLarge: true });
		}
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		const p = await permission("n", { input: cyclic });
		expect((await detail(owner, `permission:${p.row.id}`)).permission).toBeUndefined();
	});

	test("oversized persisted questions/target JSON never reach JSON.parse", async () => {
		await narrator("n");
		const marker = "HUGE-BODY-NEVER-PARSED";
		const id = await question("n", undefined, [
			{ id: "key", header: marker + "x".repeat(HUMAN_ATTENTION_DETAIL_MAX_BYTES) },
		]);
		const p = await permission("n");
		await db
			.update(narratorToolCalls)
			.set({
				executionTargetsJson: {
					oversized: marker + "x".repeat(HUMAN_ATTENTION_DETAIL_MAX_BYTES),
				} as never,
			})
			.where(eq(narratorToolCalls.id, p.row.id));
		const original = JSON.parse;
		const parse = spyOn(JSON, "parse").mockImplementation((text, reviver) => {
			if (typeof text === "string" && text.includes(marker))
				throw new Error("oversized JSON crossed SQL boundary");
			return original(text, reviver);
		});
		try {
			expect(await detail(owner, `question:${id}`)).toMatchObject({ tooLarge: true });
			expect(await detail(owner, `permission:${p.row.id}`)).toMatchObject({ tooLarge: true });
		} finally {
			parse.mockRestore();
		}
	});

	test("safe detail preserves full form, live input and frozen remote target, within the byte budget", async () => {
		await narrator("n");
		const frozen = {
			deviceId: "remote-device",
			backendKind: "remote" as const,
			cwd: "C:\\project",
			pathFlavor: "windows" as const,
			runtimeGeneration: 41,
			canonicalPath: "C:\\project\\plan.md",
			lexicalPath: "C:\\project\\plan.md",
			selectionSource: "explicit" as const,
		};
		const p = await permission("n", {
			toolName: "ExitPlanMode",
			input: { plan: "完整计划" },
			live: { executionTarget: frozen },
		});
		const result = await detail(owner, `permission:${p.row.id}`);
		expect(result.permission?.executionTarget).toEqual(frozen);
		expect(result.permission?.executionCwd).toBe(frozen.cwd);
		expect(result.permission?.inputJson).toEqual({ plan: "完整计划" });
		expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
			HUMAN_ATTENTION_DETAIL_MAX_BYTES,
		);
		const id = await question("n");
		expect((await detail(owner, `question:${id}`)).question?.questions[0]?.header).toBe(
			"Secret question body",
		);
	});

	test("ACL write checks are cached once per owner within a request, never across requests", async () => {
		await narrator("n", { visibility: "public" });
		for (let i = 0; i < 12; i++) await permission("n");
		await question("n");
		const acl = await import("../narrator-acl");
		const check = spyOn(acl, "canWriteNarrator");
		try {
			expect((await list(reader)).items).toHaveLength(13);
			expect(check).toHaveBeenCalledTimes(1);
			await list(reader);
			expect(check).toHaveBeenCalledTimes(2);
		} finally {
			check.mockRestore();
		}
	});

	test("the exact serialized detail budget is accepted, the next byte is rejected", async () => {
		await narrator("n");
		const input = { value: "" };
		const p = await permission("n", { input });
		const initial = await detail(owner, `permission:${p.row.id}`);
		const metadataBytes = Buffer.byteLength(JSON.stringify(initial));
		input.value = "x".repeat(HUMAN_ATTENTION_DETAIL_MAX_BYTES - metadataBytes);
		const exact = await detail(owner, `permission:${p.row.id}`);
		expect(exact.tooLarge).toBeUndefined();
		expect(Buffer.byteLength(JSON.stringify(exact))).toBe(HUMAN_ATTENTION_DETAIL_MAX_BYTES);
		input.value += "x";
		const over = await detail(owner, `permission:${p.row.id}`);
		expect(over.tooLarge).toBe(true);
		expect(over.permission).toBeUndefined();
	});

	test("query plan seeks narrators then probes open-question index, never historical question bodies", async () => {
		await narrator("n");
		await question("n");
		// The page query runs through the Worker read bridge; capture it there.
		const all = workerRead.readDbAll;
		const queries: { sql: string; params: unknown[] }[] = [];
		const dialect = new SQLiteSyncDialect();
		const capture = spyOn(workerRead, "readDbAll").mockImplementation(((source, query, options) => {
			queries.push(dialect.sqlToQuery(query.getSQL()));
			return all(source, query, options);
		}) as typeof workerRead.readDbAll);
		try {
			await list(owner);
			await list(owner, { cursor: sessionQuestionCursor("n") });
		} finally {
			capture.mockRestore();
		}
		const pages = queries.filter((q) => q.sql.includes("cross join"));
		expect(pages).toHaveLength(2);
		for (const [index, query] of pages.entries()) {
			expect(query.sql).not.toContain("questions_json");
			expect(query.sql).not.toContain("input_json");
			expect(query.sql).toContain("assigned_user_id");
			const plan = sqlite
				.prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
				.all(...(query.params as never[]));
			const text = JSON.stringify(plan);
			expect(text).toContain("SEARCH narrators");
			if (index === 1) expect(text).toMatch(/SEARCH narrators [^"]*\(id=\?\)/);
			expect(text).toContain("idx_narrator_questions_narrator_status (narrator_id=? AND status=?)");
			expect(text).not.toContain("SCAN narrator_questions");
		}
	});
});
