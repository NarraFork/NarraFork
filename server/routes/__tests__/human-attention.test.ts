import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { HUMAN_ATTENTION_DETAIL_MAX_BYTES, type HumanAttentionPage } from "@shared/human-attention";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { cleanDb } from "../../../tests/setup";
import {
	narratorMessages,
	narratorQuestions,
	narrators,
	narratorToolCalls,
	users,
} from "../../db/schema";
import type { PermissionResult } from "../../lib/agent";
import { AppError } from "../../lib/errors";
import { getNarratorWorkerTestDb } from "../../services/__tests__/narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
afterAll(() => fixture.close());
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite }));
const { narratorRoutes } = await import("../narrators");
const { pendingPermissions } = await import("../../services/narrator-session-state");

const OWNER = "attention-route-owner";
const VIEWER = "attention-route-viewer";
const ROOT = "attention-route-parent";
const CHILD = "attention-route-child";
const NOW = "2026-09-07T00:00:00.000Z";
const decisions: PermissionResult[] = [];

function appAs(userId: string) {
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

beforeEach(async () => {
	await db.insert(users).values([
		{ id: OWNER, username: OWNER, passwordHash: "test", createdAt: NOW },
		{ id: VIEWER, username: VIEWER, passwordHash: "test", createdAt: NOW },
	]);
	await db.insert(narrators).values({
		id: ROOT,
		title: "Idle parent",
		ownerUserId: OWNER,
		visibility: "private",
		writeAudience: "owner",
		status: "idle",
		createdAt: NOW,
		updatedAt: NOW,
	});
	await db.insert(narrators).values({
		id: CHILD,
		title: "Background child",
		type: "subagent",
		variant: "subagent:general",
		traits: ["background"],
		parentNarratorId: ROOT,
		aclRootNarratorId: ROOT,
		ownerUserId: OWNER,
		status: "waiting",
		createdAt: NOW,
		updatedAt: NOW,
	});
});

afterEach(() => {
	for (const [id, pending] of pendingPermissions) {
		if (pending.narratorId === CHILD) pendingPermissions.delete(id);
	}
	decisions.length = 0;
	cleanDb(sqlite);
});

afterAll(() => {
	mock.module("../../db", () => realDb);
	mock.restore();
});

async function seedTool(
	id: string,
	toolName: string,
	status: "pending" | "success",
	input: Record<string, unknown>,
) {
	await db.insert(narratorMessages).values({
		id: `message-${id}`,
		narratorId: CHILD,
		role: "assistant",
		contentJson: [],
		parentToolUseId: "spawn-child",
		createdAt: NOW,
	});
	await db.insert(narratorToolCalls).values({
		id,
		narratorId: CHILD,
		messageId: `message-${id}`,
		toolUseId: `tool-${id}`,
		toolName,
		status,
		inputJson: input,
		permissionStartedAt: status === "pending" ? NOW : null,
		createdAt: NOW,
	});
}

async function seedPermission(input: Record<string, unknown> = { command: "git status" }) {
	const id = "attention-permission";
	await seedTool(id, "Bash", "pending", input);
	pendingPermissions.set(id, {
		narratorId: CHILD,
		broadcastTargetId: ROOT,
		parentToolUseId: "spawn-child",
		toolName: "Bash",
		toolUseId: `tool-${id}`,
		input,
		cwd: "/work",
		locale: "en",
		signal: new AbortController().signal,
		resolve: (result) => decisions.push(result),
		cleanup: () => {
			pendingPermissions.delete(id);
		},
	});
	return id;
}

async function seedInlinePlan() {
	const id = "attention-inline-plan";
	const input = { plan: "# Secret /private/plan\nAPI_KEY=do-not-leak\u202e" };
	await seedTool(id, "ExitPlanMode", "pending", input);
	pendingPermissions.set(id, {
		narratorId: CHILD,
		broadcastTargetId: ROOT,
		toolName: "ExitPlanMode",
		toolUseId: `tool-${id}`,
		input,
		planSource: { kind: "inline" },
		cwd: "/work",
		locale: "en",
		signal: new AbortController().signal,
		resolve: (result) => decisions.push(result),
		cleanup: () => pendingPermissions.delete(id),
	});
	return id;
}

function quickDecide(attentionId: string, body: unknown, userId = OWNER) {
	return appAs(userId).request(
		`/narrators/human-attention/${encodeURIComponent(attentionId)}/decide`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		},
	);
}

async function seedQuestion() {
	const question = {
		question: "direction",
		header: "Which option?",
		options: [{ label: "A" }, { label: "B" }],
	};
	await seedTool("attention-question-call", "AskUserQuestion", "success", {
		questions: [question],
		async: true,
	});
	await db.insert(narratorQuestions).values({
		id: "attention-question",
		narratorId: CHILD,
		toolCallId: "attention-question-call",
		toolUseId: "tool-attention-question-call",
		questionsJson: [question],
		status: "open",
		createdAt: NOW,
	});
}

async function readPage(userId = OWNER, query = "") {
	const response = await appAs(userId).request(`/narrators/human-attention${query}`);
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("no-store");
	return (await response.json()) as HumanAttentionPage;
}

describe("HumanAttention routes", () => {
	test("lists a background child's real decisions without a recent tab or busy parent", async () => {
		await seedPermission();
		await seedQuestion();
		const page = await readPage();
		expect(page.items.map((item) => item.kind).sort()).toEqual(["async_question", "permission"]);
		for (const item of page.items) {
			expect(item.narratorId).toBe(CHILD);
			expect(item.parentNarratorId).toBe(ROOT);
			expect(item.canAct).toBe(true);
			expect(item).not.toHaveProperty("inputJson");
			expect(item).not.toHaveProperty("questions");
		}
		const item = page.items.find((candidate) => candidate.kind === "permission");
		expect(item).toBeDefined();
		if (!item) throw new Error("Permission item missing from inbox");
		const detailResponse = await appAs(OWNER).request(
			`/narrators/human-attention/${encodeURIComponent(item.id)}`,
		);
		expect(detailResponse.status).toBe(200);
		expect(detailResponse.headers.get("cache-control")).toBe("no-store");
		expect(await detailResponse.json()).toMatchObject({
			permission: { inputJson: { command: "git status" } },
		});
	});

	test("keeps private child rows out of another user's list and detail", async () => {
		await seedPermission();
		const item = (await readPage()).items[0];
		expect((await readPage(VIEWER)).items).toEqual([]);
		const denied = await appAs(VIEWER).request(
			`/narrators/human-attention/${encodeURIComponent(item.id)}`,
		);
		expect(denied.status).toBe(404);
	});

	test("uses the existing guarded decision route and removes resolved details", async () => {
		await seedPermission();
		const item = (await readPage()).items[0];
		const approved = await appAs(OWNER).request(
			`/narrators/permissions/${item.requestId}/approve`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			},
		);
		expect(approved.status).toBe(200);
		expect(decisions).toHaveLength(1);
		expect(decisions[0].behavior).toBe("allow");
		expect((await readPage()).items).toEqual([]);
		expect(
			(await appAs(OWNER).request(`/narrators/human-attention/${encodeURIComponent(item.id)}`))
				.status,
		).toBe(404);
		expect(
			(
				await db.query.narrators.findFirst({
					where: eq(narrators.id, ROOT),
					columns: { status: true },
				})
			)?.status,
		).toBe("idle");
	});

	test("read visibility never grants the ability to approve", async () => {
		await seedPermission();
		await db.update(narrators).set({ visibility: "public" }).where(eq(narrators.id, ROOT));
		const item = (await readPage(VIEWER)).items[0];
		expect(item.canAct).toBe(false);
		const denied = await appAs(VIEWER).request(`/narrators/permissions/${item.requestId}/approve`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
		});
		expect([403, 404]).toContain(denied.status);
		expect(decisions).toHaveLength(0);
		expect(pendingPermissions.has(item.requestId)).toBe(true);
	});

	test("does not return a partially reviewable oversized approval payload", async () => {
		await seedPermission({ command: "x".repeat(HUMAN_ATTENTION_DETAIL_MAX_BYTES + 1) });
		const item = (await readPage()).items[0];
		const response = await appAs(OWNER).request(
			`/narrators/human-attention/${encodeURIComponent(item.id)}`,
		);
		expect(response.status).toBe(200);
		const detail = await response.json();
		expect(detail.tooLarge).toBe(true);
		expect(detail.permission).toBeUndefined();
	});

	test("rejects unbounded list requests before querying", async () => {
		const response = await appAs(OWNER).request("/narrators/human-attention?limit=100000");
		expect(response.status).toBe(400);
	});

	test("projects the same safe frozen-plan decision in list and detail and returns an exact receipt", async () => {
		const id = await seedInlinePlan();
		const item = (await readPage()).items[0];
		const quick = item.quickDecision;
		expect(quick?.verb).toBe("approvePlan");
		expect(quick?.revision).toMatch(/^[0-9a-f]{64}$/);
		expect(quick?.summary.length).toBeGreaterThan(0);
		expect(quick?.summary.length).toBeLessThanOrEqual(120);
		expect(quick?.summary).not.toMatch(/Secret|private|API_KEY|do-not-leak|\p{Cc}|\p{Cf}/u);
		const detail = await appAs(OWNER).request(
			`/narrators/human-attention/${encodeURIComponent(item.id)}`,
		);
		expect((await detail.json()).item.quickDecision).toEqual(quick);
		const body = { verb: "approvePlan", revision: quick?.revision, operationId: "a".repeat(32) };
		const response = await quickDecide(item.id, body);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true, attentionId: item.id, ...body });
		expect((await quickDecide(item.id, body)).status).toBe(409);
		expect(decisions).toHaveLength(1);
		expect(decisions[0]).toMatchObject({
			behavior: "allow",
			updatedInput: { plan: "# Secret /private/plan\nAPI_KEY=do-not-leak\u202e" },
		});
		expect(pendingPermissions.has(id)).toBe(false);
		expect(
			db.select().from(narratorToolCalls).where(eq(narratorToolCalls.id, id)).get()
				?.permissionDecidedBy,
		).toBe("user");
	});

	test("rejects changed content and simultaneous decisions without a second business effect", async () => {
		const id = await seedInlinePlan();
		const first = (await readPage()).items[0];
		const pending = pendingPermissions.get(id);
		if (!pending) throw new Error("missing pending plan");
		pending.input.plan = "A different frozen plan";
		expect(
			(
				await quickDecide(first.id, {
					...first.quickDecision,
					summary: undefined,
					operationId: "b".repeat(32),
				})
			).status,
		).toBe(409);
		expect(decisions).toHaveLength(0);
		const current = (await readPage()).items[0];
		const body = {
			verb: "approvePlan",
			revision: current.quickDecision?.revision,
			operationId: "c".repeat(32),
		};
		const responses = await Promise.all([
			quickDecide(current.id, body),
			quickDecide(current.id, body),
		]);
		expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
		expect(decisions).toHaveLength(1);
	});

	test("binds revisions to the authenticated decider, including another allowed writer", async () => {
		await seedInlinePlan();
		await db
			.update(narrators)
			.set({ visibility: "public", writeAudience: "public" })
			.where(eq(narrators.id, ROOT));
		const mine = (await readPage()).items[0];
		const theirs = (await readPage(VIEWER)).items[0];
		expect(theirs.canAct).toBe(true);
		expect(theirs.quickDecision?.revision).not.toBe(mine.quickDecision?.revision);
		expect(
			(
				await quickDecide(
					mine.id,
					{
						verb: "approvePlan",
						revision: mine.quickDecision?.revision,
						operationId: "d".repeat(32),
					},
					VIEWER,
				)
			).status,
		).toBe(409);
		expect(decisions).toHaveLength(0);
	});

	test("never offers or converts files, unknown sources, active reviews, read-only rows, or ordinary permissions", async () => {
		const id = await seedInlinePlan();
		const pending = pendingPermissions.get(id);
		if (!pending) throw new Error("missing pending plan");
		for (const source of [
			undefined,
			{ kind: "file" as const, path: "/secret", resolvedPath: "/secret", custom: false },
		]) {
			pending.planSource = source;
			expect((await readPage()).items[0].quickDecision).toBeUndefined();
		}
		pending.planSource = { kind: "inline" };
		pending.planReflectionRunning = true;
		expect((await readPage()).items[0].quickDecision).toBeUndefined();
		pending.planReflectionRunning = false;
		await db.update(narrators).set({ visibility: "public" }).where(eq(narrators.id, ROOT));
		expect((await readPage(VIEWER)).items[0].quickDecision).toBeUndefined();
		await seedPermission();
		expect(
			(
				await quickDecide("permission:attention-permission", {
					verb: "approvePlan",
					revision: "a".repeat(64),
					operationId: "e".repeat(32),
				})
			).status,
		).toBe(409);
		expect(decisions).toHaveLength(0);
		expect(pendingPermissions.has("attention-permission")).toBe(true);
	});

	test("strictly rejects unknown fields, invalid hex, non-JSON and oversized requests", async () => {
		await seedInlinePlan();
		const item = (await readPage()).items[0];
		const body = {
			verb: "approvePlan",
			revision: item.quickDecision?.revision,
			operationId: "f".repeat(32),
		};
		for (const invalid of [
			{ ...body, compactAfter: true },
			{ ...body, operationId: "F".repeat(32) },
			{ ...body, revision: "A".repeat(64) },
			{ ...body, verb: "allow" },
		])
			expect((await quickDecide(item.id, invalid)).status).toBe(400);
		const path = `/narrators/human-attention/${encodeURIComponent(item.id)}/decide`;
		expect((await appAs(OWNER).request(path, { method: "POST", body: "{" })).status).toBe(400);
		expect((await quickDecide(item.id, { ...body, extra: "x".repeat(2_000) })).status).toBe(413);
		expect(
			(
				await appAs(OWNER).request(path, {
					method: "POST",
					headers: { "content-type": "application/json", "content-length": "1" },
					body: JSON.stringify({ ...body, extra: "x".repeat(2_000) }),
				})
			).status,
		).toBe(413);
		expect(decisions).toHaveLength(0);
	});
});
