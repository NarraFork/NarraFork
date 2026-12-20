import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { db } from "../../db";
import { narratorMessages, narrators, narratorToolCalls, users } from "../../db/schema";
import type { PermissionResult } from "../../lib/agent";
import { generateId } from "../../lib/id";
import { settings } from "../../lib/settings";
import {
	decideHumanAttentionForPrincipal as decide,
	getHumanAttentionForPrincipal as detail,
} from "../human-attention-service";
import { pendingPermissions } from "../narrator-session-state";
import { enterOutlinePlanMode } from "../outline-plan-mode";
import { lockOutlineTask, rejectOutlinePending } from "../outline/pending";
import { findPlanningRoot, readPlanSubmission } from "../outline/plans";
import { outlineStore as store } from "../outline/store";
import { type OutlineOp, writeOutline } from "../outline/write";

const NOW = "2026-12-01T00:00:00.000Z";
const calls = new Set<string>();
beforeEach(() => {
	settings.outline.enabled = true;
});
afterEach(() => {
	mock.restore();
	for (const id of calls) pendingPermissions.delete(id);
	calls.clear();
});

async function person() {
	const id = generateId();
	await db.insert(users).values({ id, username: id, passwordHash: "test", createdAt: NOW });
	return { userId: id, isAdmin: false };
}

async function narrator(owner: string, taskBackend: "outline" | "spec" = "outline") {
	const id = generateId();
	await db.insert(narrators).values({
		id,
		ownerUserId: owner,
		type: "primary",
		variant: "primary",
		traits: ["standalone"],
		taskBackend,
		visibility: "private",
		writeAudience: "owner",
		status: "waiting",
		createdAt: NOW,
		updatedAt: NOW,
	});
	return id;
}

async function wait(narratorId: string, input: Record<string, unknown>, inline = false) {
	const id = generateId();
	const messageId = generateId();
	const toolUseId = generateId();
	await db
		.insert(narratorMessages)
		.values({ id: messageId, narratorId, role: "assistant", contentJson: [], createdAt: NOW });
	await db.insert(narratorToolCalls).values({
		id,
		narratorId,
		messageId,
		toolUseId,
		toolName: "ExitPlanMode",
		inputJson: input,
		status: "pending",
		createdAt: NOW,
	});
	const outcomes: PermissionResult[] = [];
	pendingPermissions.set(id, {
		narratorId,
		toolUseId,
		toolName: "ExitPlanMode",
		input,
		cwd: "/test",
		locale: "en",
		broadcastTargetId: narratorId,
		signal: new AbortController().signal,
		...(inline ? { planSource: { kind: "inline" as const } } : {}),
		resolve: (result) => outcomes.push(result),
		cleanup: () => pendingPermissions.delete(id),
	});
	calls.add(id);
	return { id, attentionId: `permission:${id}`, outcomes };
}

function write(spaceId: string, actor: { kind: "human" | "agent"; id: string }, ops: OutlineOp[]) {
	return writeOutline({
		spaceId,
		actor,
		ops,
		responsibleUserId: actor.kind === "human" ? actor.id : null,
		...(actor.kind === "agent" ? { narratorId: actor.id } : {}),
	});
}

async function pendingFixture() {
	const owner = await person();
	const proposer = await narrator(owner.userId);
	const space = await store.ensureSpace({ kind: "personal", ownerUserId: owner.userId }, NOW);
	const created = await write(space.id, { kind: "human", id: owner.userId }, [
		{
			op: "insert",
			tempId: "root",
			parent: null,
			content: "Secret /private/root",
			task: { status: "todo" },
		},
		{ op: "insert", parent: { tempId: "root" }, content: "Old content" },
		{ op: "insert", parent: null, content: "Unrelated page" },
	]);
	const [root, target, unrelated] = created.results.map((row) => row.blockId as string);
	await lockOutlineTask({ blockId: root, userId: owner.userId });
	await write(space.id, { kind: "agent", id: proposer }, [
		{ op: "update", block: { id: target }, content: "Proposed content" },
	]);
	const pending = (await store.listOpenPendingByPage(root, 10))[0];
	if (!pending) throw new Error("missing proposal");
	return {
		owner,
		proposer,
		space,
		root,
		target,
		unrelated,
		pending,
		attentionId: `outline:p:${pending.id}`,
	};
}

async function planFixture() {
	const owner = await person();
	const narratorId = await narrator(owner.userId);
	await enterOutlinePlanMode({ narratorId, userId: owner.userId, input: {}, locale: "en" });
	const root = await findPlanningRoot(narratorId);
	if (!root) throw new Error("missing plan root");
	const written = await write(root.spaceId, { kind: "agent", id: narratorId }, [
		{ op: "update", block: { id: root.blockId }, content: "Secret /private/plan" },
		{ op: "insert", parent: { id: root.blockId }, content: "Background" },
		{
			op: "insert",
			parent: { id: root.blockId },
			content: "API_KEY=not-for-notifications",
			task: { status: "todo" },
		},
	]);
	const read = await readPlanSubmission({ session: narratorId });
	if (!read.ok) throw new Error("missing plan submission");
	const submission = read.submission;
	const input = {
		mode: "outline",
		plan: read.markdown,
		_planRoot: submission.root,
		_planSeq: submission.seq,
		_planBaseSeq: submission.baseSeq,
		_planDiff: { counts: submission.counts, truncated: submission.truncated },
		_planReview: null,
	};
	const waiting = await wait(narratorId, input);
	return {
		owner,
		narratorId,
		root,
		target: written.results[2].blockId as string,
		submission,
		input,
		...waiting,
	};
}

async function snapshot(owner: { userId: string; isAdmin: boolean }, id: string) {
	const item = (await detail(owner, id)).item;
	if (!item.quickDecision) throw new Error(`missing quick decision: ${id}`);
	return {
		verb: item.quickDecision.verb,
		revision: item.quickDecision.revision,
		operationId: "a".repeat(32),
	};
}

async function conflict(promise: Promise<unknown>) {
	const error = await promise.catch((error: unknown) => error);
	expect(error).toMatchObject({ statusCode: 409, code: "HUMAN_ATTENTION_DECISION_CONFLICT" });
}

describe("Conditional outline decisions", () => {
	test("confirms once and keeps the proposal revision stable across unrelated space commits", async () => {
		const f = await pendingFixture();
		const before = (await detail(f.owner, f.attentionId)).item.quickDecision;
		expect(before?.summary).toContain("1项操作");
		expect(before?.summary).not.toMatch(/Secret|private|Proposed/);
		const body = await snapshot(f.owner, f.attentionId);
		await write(f.space.id, { kind: "human", id: f.owner.userId }, [
			{ op: "update", block: { id: f.unrelated }, content: "Unrelated edit" },
		]);
		expect((await detail(f.owner, f.attentionId)).item.quickDecision).toEqual(before);
		const results = await Promise.allSettled([
			decide(f.owner, f.attentionId, body),
			decide(f.owner, f.attentionId, body),
		]);
		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
		expect((await store.getBlock(f.target))?.content).toBe("Proposed content");
		expect((await store.getPending([f.pending.id]))[0].status).toBe("confirmed");
		expect(
			(await store.listCommits(f.space.id, { afterSeq: 0, limit: 20 })).filter(
				(commit) => commit.kind === "confirm",
			),
		).toHaveLength(1);
		await conflict(decide(f.owner, f.attentionId, body));
	});

	test("refuses the same person's target edits rather than merging them", async () => {
		const f = await pendingFixture();
		const body = await snapshot(f.owner, f.attentionId);
		await write(f.space.id, { kind: "human", id: f.owner.userId }, [
			{ op: "update", block: { id: f.target }, content: "Person's edits" },
		]);
		expect((await detail(f.owner, f.attentionId)).item.quickDecision).toBeUndefined();
		await conflict(decide(f.owner, f.attentionId, body));
		expect((await store.getBlock(f.target))?.content).toBe("Person's edits");
		expect((await store.getPending([f.pending.id]))[0].status).toBe("open");
	});

	test("rejects a proposal appended inside the confirmation's transaction window", async () => {
		const f = await pendingFixture();
		const body = await snapshot(f.owner, f.attentionId);
		const apply = store.applyCommit.bind(store);
		let injected = false;
		spyOn(store, "applyCommit").mockImplementation(async (plan) => {
			if (plan.commit.kind === "confirm" && !injected) {
				injected = true;
				await write(f.space.id, { kind: "agent", id: f.proposer }, [
					{ op: "update", block: { id: f.target }, content: "Appended proposal" },
				]);
			}
			return apply(plan);
		});
		await conflict(decide(f.owner, f.attentionId, body));
		expect(injected).toBe(true);
		expect((await store.getBlock(f.target))?.content).toBe("Old content");
		expect((await store.getPending([f.pending.id]))[0]).toMatchObject({
			status: "open",
			rev: f.pending.rev + 1,
		});
	});

	test("rejects content edits or withdrawal inside the confirmation transaction window", async () => {
		for (const kind of ["edit", "withdraw"] as const) {
			const f = await pendingFixture();
			const body = await snapshot(f.owner, f.attentionId);
			const apply = store.applyCommit.bind(store);
			let injected = false;
			const spy = spyOn(store, "applyCommit").mockImplementation(async (plan) => {
				if (plan.commit.kind === "confirm" && !injected) {
					injected = true;
					if (kind === "edit")
						await write(f.space.id, { kind: "human", id: f.owner.userId }, [
							{ op: "update", block: { id: f.target }, content: "Concurrent content" },
						]);
					else
						await rejectOutlinePending({
							pendingId: f.pending.id,
							by: { kind: "agent", narratorId: f.proposer, responsibleUserId: f.owner.userId },
						});
				}
				return apply(plan);
			});
			await conflict(decide(f.owner, f.attentionId, body));
			expect(injected).toBe(true);
			expect((await store.getBlock(f.target))?.content).toBe(
				kind === "edit" ? "Concurrent content" : "Old content",
			);
			spy.mockRestore();
		}
	});

	test("executes only a draft of the exact current submission, once, without locking/resetting", async () => {
		const f = await planFixture();
		const quick = (await detail(f.owner, f.attentionId)).item.quickDecision;
		expect(quick?.verb).toBe("executeDraft");
		expect(quick?.summary).toContain("第1版");
		expect(quick?.summary).not.toMatch(/Secret|private|API_KEY/);
		const body = await snapshot(f.owner, f.attentionId);
		const response = await decide(f.owner, f.attentionId, body);
		expect(response).toEqual({ ok: true, attentionId: f.attentionId, ...body });
		await conflict(decide(f.owner, f.attentionId, body));
		const root = await store.getBlock(f.root.blockId);
		expect(root?.taskJson?.plan).toMatchObject({
			state: "approved",
			approvedBy: { kind: "human", id: f.owner.userId },
		});
		expect(root?.taskJson?.lock).toBeFalsy();
		expect(f.outcomes).toHaveLength(1);
		expect(f.outcomes[0].behavior).toBe("allow");
	});

	test("does not offer reviewed plans, and invalidates even the decider's own plan edits", async () => {
		const f = await planFixture();
		const body = await snapshot(f.owner, f.attentionId);
		const pending = pendingPermissions.get(f.id);
		if (!pending) throw new Error("missing permission");
		pending.input._planReview = { count: 1 };
		expect((await detail(f.owner, f.attentionId)).item.quickDecision).toBeUndefined();
		pending.input._planReview = null;
		await write(f.root.spaceId, { kind: "human", id: f.owner.userId }, [
			{ op: "update", block: { id: f.target }, content: "My newer plan" },
		]);
		expect((await detail(f.owner, f.attentionId)).item.quickDecision).toBeUndefined();
		await conflict(decide(f.owner, f.attentionId, body));
		expect((await store.getBlock(f.root.blockId))?.taskJson?.plan?.state).toBe("planning");
		expect(f.outcomes).toHaveLength(0);
	});

	test("checks the frozen plan's counter inside the approval transaction, not just before it", async () => {
		const f = await planFixture();
		const body = await snapshot(f.owner, f.attentionId);
		const apply = store.applyCommit.bind(store);
		let injected = false;
		spyOn(store, "applyCommit").mockImplementation(async (plan) => {
			if (plan.commit.kind === "plan" && plan.seq > f.submission.seq && !injected) {
				injected = true;
				await write(f.root.spaceId, { kind: "human", id: f.owner.userId }, [
					{ op: "update", block: { id: f.target }, content: "Concurrent plan edit" },
				]);
			}
			return apply(plan);
		});
		await conflict(decide(f.owner, f.attentionId, body));
		expect(injected).toBe(true);
		expect((await store.getBlock(f.root.blockId))?.taskJson?.plan?.state).toBe("planning");
		expect(f.outcomes).toHaveLength(0);
	});

	test("rechecks the ordinary frozen input after the final awaited authorization", async () => {
		const owner = await person();
		const id = await narrator(owner.userId, "spec");
		const f = await wait(id, { plan: "Frozen version" }, true);
		const body = await snapshot(owner, f.attentionId);
		await conflict(
			decide(owner, f.attentionId, body, {
				assertPermissionAllowed: async () => {
					const pending = pendingPermissions.get(f.id);
					if (pending) pending.input.plan = "Updated in the other client";
				},
			}),
		);
		expect(f.outcomes).toHaveLength(0);
		expect(pendingPermissions.has(f.id)).toBe(true);
	});
});
