/**
 * Questions put to people through the `Ask` tool and the inbox (outline P2 PR 7), on the isolated
 * SQLite database: asking under the session's task in progress (who is asked, what waits),
 * answering a group at once (one `answer` commit as the person: their confirmation), telling the
 * asker (once per answer commit, as the person its turn ran for; nobody for a decision it went
 * ahead with and got; the session doing the task when the asker is archived), relaying an answer
 * given in the conversation, withdrawing, the inbox rows (questions, changes to confirm, the
 * digest) and `AskUserQuestion`'s async mode refused in an outline session.
 *
 * ISOLATION: the isolated database from `tests/preload.ts`; every case makes its own users,
 * projects and sessions. The delivery to sessions is replaced through its seam.
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { sessionAttentionCursor } from "@shared/human-attention";
import { eq, inArray } from "drizzle-orm";
import { db, sqlite } from "../../../db";
import {
	narratorMessages,
	narrators,
	outlineBlocks,
	outlineCommits,
	outlinePending,
	outlineQuestions,
	projects,
	users,
} from "../../../db/schema";
import * as workerRead from "../../../db/worker-read";
import { askUserQuestionTool } from "../../../lib/agent/tools/ask-user-question";
import { askTool, outlineEditTool, outlineReadTool } from "../../../lib/agent/tools/outline";
import type { ToolContext, ToolResult } from "../../../lib/agent/types";
import { generateId } from "../../../lib/id";
import { settings } from "../../../lib/settings";
import { buildAgentMessageOrigin } from "../../agent-message-origin";
import {
	getHumanAttentionForPrincipal as detail,
	listHumanAttentionForPrincipal,
} from "../../human-attention-service";
import { deliverInjection } from "../../narrator-injection";
import { narratorService } from "../../narrator-service";
import { narratorStore } from "../../narrator-store";
import { endTurn, startTurn } from "../../narrator-turns";
import { stopEditTextWorker } from "../edit-text-runner";
import { listOutlineAttention, markOutlineDigestSeen, readOutlineDigest } from "../inbox";
import { confirmOutlinePending, lockOutlineTask } from "../pending";
import {
	answerOutlineQuestions,
	deliverOutlineAnswers,
	OUTLINE_QUESTION_LIMITS,
	OutlineQuestionError,
	readQuestionsUnder,
	setOutlineAnswerDelivery,
	sweepOutlineAnswerDeliveries,
	withdrawArchivedSessionQuestions,
} from "../questions";
import { clearOutlineReads } from "../read-ledger";
import { invalidateSessionReadScopes } from "../session-scope";
import { ensureProjectSpace } from "../spaces";
import { outlineStore } from "../store";
import { deriveOutlineTaskWaits, releaseOutlineSessionTaskClaims } from "../tasks";
import { writeOutline } from "../write";

const NOW = "2026-11-03T00:00:00.000Z";

async function user(label: string): Promise<string> {
	const id = generateId();
	await db
		.insert(users)
		.values({ id, username: `${label}-${id}`, passwordHash: "x", role: "user", createdAt: NOW });
	return id;
}

async function narrator(owner: string, projectId: string, title: string): Promise<string> {
	const id = generateId();
	await db.insert(narrators).values({
		id,
		title,
		ownerUserId: owner,
		visibility: "private",
		contextProjectId: projectId,
		taskBackend: "outline",
		createdAt: NOW,
		updatedAt: NOW,
	});
	return id;
}

function ctx(narratorId: string, userId: string): ToolContext {
	return {
		narratorId,
		cwd: "/",
		signal: new AbortController().signal,
		locale: "en",
		userId,
		requestPermission: async () => ({ behavior: "allow" }),
	} as ToolContext;
}

async function ask(c: ToolContext, args: Record<string, unknown>): Promise<ToolResult> {
	return await askTool.execute(args, c);
}

/**
 * What the person sends to the session, written as the runtime writes it (a top-level user row
 * with its ref): by default their own words; `origin` for a routine or an agent's message.
 */
async function says(
	narratorId: string,
	userId: string,
	text: string,
	origin?: { origin: "user" | "system" | "assistant"; originLabel: string },
): Promise<string> {
	const written = await narratorStore.appendInput(
		narratorId,
		text,
		undefined,
		null,
		userId,
		origin,
	);
	return written.id;
}

/**
 * One run of the session, as the orchestrator opens and closes it: its trigger is the input that
 * woke it (the newest envelope, when that is a user input no earlier run took).
 */
async function inRun<T>(narratorId: string, work: () => Promise<T>): Promise<T> {
	const turnId = startTurn(narratorId);
	try {
		return await work();
	} finally {
		endTurn(narratorId, turnId, { status: "completed", stopReason: "test" });
	}
}

/** Let the clock move on, so what is written next is later than what was written before. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/** Deliveries the answers make, captured instead of written. */ /** Deliveries the answers make, captured instead of written. */
type Delivered = {
	narratorId: string;
	content: string;
	createdBy: string | null;
	executionUserId: string | null;
};
let delivered: Delivered[] = [];

/**
 * A project of alice's with a task she wrote ("Ship the importer"), which session `a` is doing.
 * Bob is a person of the instance who is not in the project.
 */
async function world() {
	const alice = await user("alice");
	const bob = await user("bob");
	const projectId = generateId();
	await db.insert(projects).values({
		id: projectId,
		name: "Importer",
		ownerUserId: alice,
		visibility: "private",
		createdAt: NOW,
		updatedAt: NOW,
	});
	const a = await narrator(alice, projectId, "worker");
	const c = await narrator(alice, projectId, "other worker");
	const space = await ensureProjectSpace(projectId);
	const written = await writeOutline({
		spaceId: space.id,
		ops: [
			{ op: "insert", tempId: "page", parent: null, content: "Importer" },
			{
				op: "insert",
				parent: { tempId: "page" },
				content: "Ship the importer",
				task: { status: "todo" },
			},
		],
		actor: { kind: "human", id: alice },
		responsibleUserId: alice,
	});
	const task = written.results[1] as { blockId: string; sid: string };
	// Session `a` starts the task: it holds it.
	await writeOutline({
		spaceId: space.id,
		ops: [{ op: "setTask", block: { id: task.blockId }, task: { status: "doing" } }],
		actor: { kind: "agent", id: a },
		narratorId: a,
		responsibleUserId: alice,
	});
	return { alice, bob, projectId, space, task, a, c, ca: ctx(a, alice) };
}

async function taskWaits(w: Awaited<ReturnType<typeof world>>) {
	const meta = (await outlineStore.getBlockMetas(w.space.id, { ids: [w.task.blockId] }))[0];
	return (
		await deriveOutlineTaskWaits(
			[{ id: w.task.blockId, spaceId: w.space.id, taskJson: meta?.taskJson ?? null }],
			{ store: outlineStore },
		)
	).get(w.task.blockId);
}

beforeEach(() => {
	settings.outline.enabled = true;
	invalidateSessionReadScopes();
	clearOutlineReads();
	delivered = [];
	setOutlineAnswerDelivery({
		async deliver(narratorId, message) {
			delivered.push({ narratorId, ...message });
			return { written: true, woke: false };
		},
	});
});

afterEach(() => {
	setOutlineAnswerDelivery(null);
	invalidateSessionReadScopes();
	stopEditTextWorker();
});

describe("Ask", () => {
	test("puts questions under the task in progress for its manager; the task waits; the inbox groups them", async () => {
		const w = await world();
		const result = await ask(w.ca, {
			questions: [
				{
					question: "Which export format do we read first?",
					options: ["v1", "v2"],
					recommend: 2,
					reason: "every export since March is v2",
					items: [{ question: "Keep reading v1 at all?", recommend: "yes, read-only" }],
				},
				{ question: "Fail on unknown columns?", recommend: "warn and skip them" },
			],
		});
		expect(result.isError).toBeUndefined();
		expect(result.output).toContain("Asked Q1");
		expect(result.output).toContain(`[${w.task.sid}] now waits for the answer`);
		const ids = result.metadata?.blockIds as string[];
		expect(ids).toHaveLength(3);
		const rows = await outlineStore.getQuestions(ids);
		expect(rows.map((r) => [r.state, r.toUserId, r.askerNarratorId, r.askerUserId])).toEqual(
			ids.map(() => ["open", w.alice, w.a, w.alice]),
		);
		expect((await taskWaits(w))?.people).toBe(true);

		// The agent reads the question with its choices and recommendation.
		const read = (await outlineReadTool.execute({ address: w.task.sid, view: "all" }, w.ca)).output;
		expect(read).toContain("Which export format do we read first?");
		expect(read).toMatch(/‹question for human:\S+ · 1\. v1 {2}2\. v2 · recommended: option 2/);

		// Alice's inbox: one row for the three questions under the task.
		const items = await listOutlineAttention({ userId: w.alice, isAdmin: false });
		const row = items.find((i) => i.id === `outline:q:${w.task.blockId}`);
		expect(row).toMatchObject({
			kind: "outline_decision",
			source: "outline",
			canAct: true,
			narratorId: w.a,
			summary: "Ship the importer",
			outline: { what: "questions", blockId: w.task.blockId, count: 3 },
		});
		const sessionPage = await listHumanAttentionForPrincipal(
			{ userId: w.alice, isAdmin: false },
			{ cursor: sessionAttentionCursor(w.a) },
		);
		expect(sessionPage.items).toMatchObject([
			{ id: row?.id, narratorId: w.a, canAct: true, outline: { count: 3 } },
		]);
		expect(sessionPage.nextCursor).toBeNull();
		const page = await listHumanAttentionForPrincipal({ userId: w.alice, isAdmin: false });
		expect(page.items.find((i) => i.id === row?.id)).toMatchObject({
			projectId: w.projectId,
			projectName: "Importer",
		});
		expect(await listOutlineAttention({ userId: w.bob, isAdmin: false })).toEqual([]);

		const group = await readQuestionsUnder(w.task.blockId, { userId: w.alice, isAdmin: false });
		expect(group?.questions.map((q) => [q.alias, q.canAnswer, q.recommend.option])).toEqual([
			["Q1", true, 2],
			["Q2", true, null],
			["Q3", true, null],
		]);
		expect(group?.questions[1]?.parentId).toBe(ids[0]);
	});

	test("a cross-space parent cannot supply a group or title in either inbox", async () => {
		const w = await world();
		const other = await world();
		const asked = await ask(w.ca, { questions: [{ question: "Format?", recommend: "v2" }] });
		const [id] = asked.metadata?.blockIds as [string];
		await db
			.update(outlineBlocks)
			.set({ parentId: other.task.blockId })
			.where(eq(outlineBlocks.id, id));
		const actor = { userId: w.alice, isAdmin: false };
		const titles = spyOn(outlineStore, "getContentHeads");
		try {
			for (const cursor of [undefined, sessionAttentionCursor(w.a)]) {
				const page = await listHumanAttentionForPrincipal(actor, { cursor });
				expect(page.items).toEqual([]);
			}
			expect(titles).not.toHaveBeenCalled();
		} finally {
			titles.mockRestore();
		}
	});

	test("a group wider than the detail scan cannot be a verified session decision", async () => {
		const w = await world();
		await writeOutline({
			spaceId: w.space.id,
			ops: [{ op: "insert", parent: { id: w.task.blockId }, content: "Not a question" }],
			actor: { kind: "human", id: w.alice },
			responsibleUserId: w.alice,
		});
		await ask(w.ca, { questions: [{ question: "Which format?", recommend: "v2" }] });
		const actor = { userId: w.alice, isAdmin: false };
		const session = { cursor: sessionAttentionCursor(w.a) };
		expect((await listHumanAttentionForPrincipal(actor, session)).items).toHaveLength(1);
		const limits = OUTLINE_QUESTION_LIMITS as { childScan: number };
		const original = limits.childScan;
		try {
			limits.childScan = 1;
			expect((await listHumanAttentionForPrincipal(actor, session)).items).toEqual([]);
			const [row] = (await listHumanAttentionForPrincipal(actor)).items;
			if (!row) throw new Error("The global row must still be readable");
			expect(row.outline?.count).toBe(1);
			expect((await detail(actor, row.id)).item).toEqual(row);
			expect(await detail({ userId: w.bob, isAdmin: true }, row.id).catch((e) => e)).toMatchObject({
				statusCode: 404,
			});
			await db.update(projects).set({ ownerUserId: w.bob }).where(eq(projects.id, w.projectId));
			expect(await detail(actor, row.id).catch((e) => e)).toMatchObject({ statusCode: 404 });
		} finally {
			limits.childScan = original;
		}
	});

	test("answered history over the group limit does not hide an open route in either inbox", async () => {
		const w = await world();
		const actor = { userId: w.alice, isAdmin: false };
		const result = await ask(w.ca, {
			questions: [
				{ question: "One?", recommend: "yes" },
				{ question: "Two?", recommend: "yes" },
			],
		});
		const [first, second] = result.metadata?.blockIds as [string, string];
		await answerOutlineQuestions({ userId: w.alice, answers: [{ blockId: first, adopt: true }] });
		const id = `outline:q:${w.task.blockId}`;
		const limits = OUTLINE_QUESTION_LIMITS as { group: number };
		const original = limits.group;
		try {
			limits.group = 1;
			const inSession = (
				await listHumanAttentionForPrincipal(actor, { cursor: sessionAttentionCursor(w.a) })
			).items;
			expect(inSession.map((item) => [item.id, item.outline?.count])).toEqual([[id, 1]]);
			const global = (await listHumanAttentionForPrincipal(actor)).items;
			expect(global[0]?.outline?.count).toBe(1);
			expect((await detail(actor, id)).item).toEqual(global[0]);
			await db
				.update(outlineQuestions)
				.set({ state: "withdrawn" })
				.where(eq(outlineQuestions.blockId, second));
			expect(await detail(actor, id).catch((e) => e)).toMatchObject({ statusCode: 404 });
		} finally {
			limits.group = original;
		}
	});

	test("a group with two asking sessions stays in the global inbox only", async () => {
		const w = await world();
		const actor = { userId: w.alice, isAdmin: false };
		for (const id of [w.a, w.c]) {
			const result = await ask(ctx(id, w.alice), {
				under: w.task.sid,
				questions: [{ question: `Decision from ${id}?`, recommend: "yes" }],
			});
			expect(result.isError).toBeUndefined();
		}
		expect((await listOutlineAttention(actor))[0]?.outline?.count).toBe(2);
		for (const id of [w.a, w.c]) {
			const page = await listHumanAttentionForPrincipal(actor, {
				cursor: sessionAttentionCursor(id),
			});
			expect(page.items).toEqual([]);
		}
	});

	test("a group is answered at once, as the person's confirmation, and the asker is told once", async () => {
		const w = await world();
		const asked = await ask(w.ca, {
			questions: [
				{ question: "Format?", options: ["v1", "v2"], recommend: 2 },
				{ question: "Unknown columns?", recommend: "skip them" },
			],
		});
		const [q1, q2] = asked.metadata?.blockIds as [string, string];
		// Adopt all recommendations: one request.
		const done = await answerOutlineQuestions({
			userId: w.alice,
			answers: [
				{ blockId: q1, adopt: true },
				{ blockId: q2, adopt: true },
			],
		});
		expect(done.answered.sort()).toEqual([q1, q2].sort());
		const [commit] = await db
			.select()
			.from(outlineCommits)
			.where(eq(outlineCommits.id, done.commitId as string));
		expect(commit).toMatchObject({
			kind: "answer",
			actorKind: "human",
			actorId: w.alice,
			responsibleUserId: w.alice,
		});
		const block = await outlineStore.getBlock(q1);
		expect(block?.askJson?.answer).toMatchObject({
			option: 2,
			adopted: true,
			by: { kind: "human", id: w.alice },
		});
		expect((await taskWaits(w))?.people).toBe(false);
		// One message to the asking session, run as the person its turn ran for.
		expect(delivered).toHaveLength(1);
		expect(delivered[0]).toMatchObject({
			narratorId: w.a,
			createdBy: w.alice,
			executionUserId: w.alice,
		});
		expect(delivered[0]?.content).toContain("answered your questions");
		expect(delivered[0]?.content).toContain("option 2 (v2), your recommendation");
		expect((await outlineStore.getQuestions([q1, q2])).map((r) => r.deliveredAt)).not.toContain(
			null,
		);
		// Delivered once: delivering again finds nothing to do.
		expect((await deliverOutlineAnswers([q1, q2])).delivered).toBe(0);
		expect(delivered).toHaveLength(1);
		expect(await listOutlineAttention({ userId: w.alice, isAdmin: false })).toEqual([]);
	});

	test("only the person asked answers; a decided question is not answered again", async () => {
		const w = await world();
		const asked = await ask(w.ca, {
			questions: [{ question: "Format?", options: ["v1", "v2"], recommend: 2 }],
		});
		const [q] = asked.metadata?.blockIds as [string];
		const notYours = await answerOutlineQuestions({
			userId: w.bob,
			answers: [{ blockId: q, option: 1 }],
		}).catch((e) => e);
		// Bob cannot read the space: to him there is no such question (review S8).
		expect(notYours).toBeInstanceOf(OutlineQuestionError);
		expect((notYours as OutlineQuestionError).statusCode).toBe(404);
		const badOption = await answerOutlineQuestions({
			userId: w.alice,
			answers: [{ blockId: q, option: 3 }],
		}).catch((e) => e);
		expect((badOption as OutlineQuestionError).questionCode).toBe("OUTLINE_QUESTION_INVALID");
		await answerOutlineQuestions({
			userId: w.alice,
			answers: [{ blockId: q, option: 1, text: "v1 until the migration lands" }],
		});
		const again = await answerOutlineQuestions({
			userId: w.alice,
			answers: [{ blockId: q, adopt: true }],
		}).catch((e) => e);
		expect((again as OutlineQuestionError).statusCode).toBe(409);
		expect(delivered[0]?.content).toContain('option 1 (v1): "v1 until the migration lands"');
		// `to` names a person who cannot write the space: refused.
		const toBob = await ask(w.ca, {
			questions: [{ question: "Ask Bob?", recommend: "no" }],
			to: `human:${(await db.select().from(users).where(eq(users.id, w.bob)))[0]?.username}`,
		});
		expect(toBob.isError).toBe(true);
		expect(toBob.output).toContain("cannot write this space");
	});

	test("proceed: nothing waits; answered as recommended tells nobody, otherwise wakes the asker", async () => {
		const w = await world();
		const asked = await ask(w.ca, {
			proceed: true,
			questions: [
				{ question: "Name the flag --strict?", recommend: "yes" },
				{ question: "Log skipped rows?", options: ["no", "yes"], recommend: 2 },
			],
		});
		expect(asked.output).toContain("nothing waits");
		const [q1, q2] = asked.metadata?.blockIds as [string, string];
		expect((await taskWaits(w))?.people).toBe(false);
		await answerOutlineQuestions({ userId: w.alice, answers: [{ blockId: q1, adopt: true }] });
		expect(delivered).toHaveLength(0);
		expect((await outlineStore.getQuestions([q1]))[0]?.deliveredAt).not.toBeNull();
		await answerOutlineQuestions({ userId: w.alice, answers: [{ blockId: q2, option: 1 }] });
		expect(delivered).toHaveLength(1);
		expect(delivered[0]?.content).toContain("change what you did");
	});

	test("an answer the person gave in the conversation is written down for them, without waking anyone", async () => {
		const w = await world();
		const asked = await ask(w.ca, {
			questions: [{ question: "Format?", options: ["v1", "v2"], recommend: 2 }],
		});
		const [q] = asked.metadata?.blockIds as [string];
		await tick();
		// Alice answers in the conversation: her message starts the run that relays it.
		const said = await says(w.a, w.alice, "v1, please");
		const relayed = await inRun(w.a, () =>
			ask(w.ca, { answered: [{ question: "Q1", option: 1 }] }),
		);
		expect(relayed.isError).toBeUndefined();
		expect(relayed.output).toContain("as the person's (relayed");
		const answer = (await outlineStore.getBlock(q))?.askJson?.answer;
		expect(answer).toMatchObject({ option: 1, by: { kind: "human", id: w.alice } });
		// The message it came from is named: hers, in this session, the one that started the run.
		expect(answer?.relayed).toEqual({ narratorId: w.a, messageId: said });
		expect((await outlineStore.getQuestions([q]))[0]).toMatchObject({ state: "answered" });
		expect((await outlineStore.getQuestions([q]))[0]?.deliveredAt).not.toBeNull();
		expect(delivered).toHaveLength(0);
		expect((await taskWaits(w))?.people).toBe(false);

		// Only the turn's own person's question, asked by this session.
		const other = await ask(w.ca, { questions: [{ question: "Again?", recommend: "no" }] });
		const [q2] = other.metadata?.blockIds as [string];
		const sid2 = (await outlineStore.getBlock(q2))?.sid as string;
		await tick();
		await says(w.a, w.alice, "no");
		await inRun(w.a, async () => {
			const asBob = await ask(ctx(w.a, w.bob), { answered: [{ question: sid2, adopt: true }] });
			expect(asBob.isError).toBe(true);
			const fromC = await ask(ctx(w.c, w.alice), { answered: [{ question: sid2, adopt: true }] });
			expect(fromC.isError).toBe(true);
			expect(fromC.output).toContain("was not asked by this session");
		});
	});

	test("a relay is accepted only in a run the person's own message started after the question (review B1)", async () => {
		const w = await world();
		const relay = () => ask(w.ca, { answered: [{ question: "Q1", adopt: true }] });
		const notTheirs = "was not started by a message from the person asked";
		// Probe P1: Alice's message started the run, and the question was asked in it afterwards.
		await says(w.a, w.alice, "build it");
		const asked = await inRun(w.a, async () => {
			await tick();
			const result = await ask(w.ca, {
				questions: [{ question: "Drop the legacy table?", options: ["no", "yes"], recommend: 2 }],
			});
			const before = await relay();
			expect(before.isError).toBe(true);
			expect(before.output).toContain("written before the question was asked");
			return result;
		});
		const [q] = asked.metadata?.blockIds as [string];
		// Outside any run, nothing started a turn.
		expect((await relay()).output).toContain(notTheirs);

		// Probe R1: Alice says something else after the question; that run ends without a relay.
		await tick();
		await says(w.a, w.alice, "also fix the typo in the README");
		await inRun(w.a, async () => {});
		// Runs nobody typed, written as the runtime writes them. Each runs as alice; none is hers.
		const runs: Array<{ what: string; write: () => Promise<unknown> }> = [
			{
				what: "a continuation (a sys row, as narrator-session writes it)",
				write: () =>
					deliverInjection(w.a, {
						content: "Outline task continuation: keep working on the task.",
						source: "spec_continuation",
						schedule: "none",
						originSource: "autoContinuation",
					}),
			},
			{
				what: "a continuation through persistSystemMessage",
				write: () =>
					narratorStore.appendNotice(w.a, "Continue the task.", [
						{
							type: "spec_continuation",
							task: "Ship the importer",
							protected: false,
							modelText: "Continue the task.",
						},
					]),
			},
			{
				what: "a wake (probe R1b: a sys injection)",
				write: () =>
					deliverInjection(w.a, {
						content: "A background job finished.",
						source: "outline_answer",
						schedule: "none",
					}),
			},
			{
				what: "an injected user turn on alice's behalf (an answer delivered)",
				write: () =>
					deliverInjection(w.a, {
						content: "alice answered your questions in the outline",
						source: "outline_answer",
						role: "user",
						schedule: "none",
						createdBy: w.alice,
					}),
			},
			{
				what: "a routine",
				write: () =>
					says(w.a, w.alice, "Run the nightly check", {
						origin: "system",
						originLabel: "scheduledTask:nightly",
					}),
			},
			{
				what: "another agent's message",
				write: () =>
					says(w.a, w.alice, "Go ahead", {
						origin: "assistant",
						originLabel: "agentMessage:planner",
					}),
			},
			{ what: "another person's message", write: () => says(w.a, w.bob, "yes, drop it") },
		];
		for (const run of runs) {
			await run.write();
			const refused = await inRun(w.a, relay);
			expect({ what: run.what, refused: refused.isError }).toEqual({
				what: run.what,
				refused: true,
			});
			expect(refused.output).toContain(notTheirs);
		}
		expect((await outlineStore.getQuestions([q]))[0]?.state).toBe("open");

		// Her own words after the question, through a gateway too, start a run that may relay.
		const said = await says(w.a, w.alice, "yes", {
			origin: "user",
			originLabel: "gateway:telegram @alice_im",
		});
		const relayed = await inRun(w.a, relay);
		expect(relayed.isError).toBeUndefined();
		// The record names the message and the door it came through (review N-1).
		expect((await outlineStore.getBlock(q))?.askJson?.answer?.relayed).toEqual({
			narratorId: w.a,
			messageId: said,
			via: "gateway:telegram @alice_im",
		});
		const read = await readQuestionsUnder(w.task.blockId, { userId: w.alice, isAdmin: false });
		expect(read?.questions[0]?.answer?.relayedVia).toBe("gateway:telegram @alice_im");
	});

	test("a relay is refused once the run goes on past the pass the person's message started (review S-1)", async () => {
		const w = await world();
		await ask(w.ca, {
			questions: [
				{ question: "Drop the legacy table?", options: ["no", "yes"], recommend: 2 },
				{ question: "Keep the backups?", recommend: "yes" },
			],
		});
		const relay = (question: string) => ask(w.ca, { answered: [{ question, adopt: true }] });
		const passOver = "went on past the part their message started";
		const prompt = "Outline task continuation: keep working on the task.";
		// Probe R1c: Alice's unrelated message after the question starts the run; the outline's
		// continuation then goes on inside the same run, written as narrator-session writes it.
		await tick();
		await says(w.a, w.alice, "also fix the typo in the README");
		await inRun(w.a, async () => {
			await narratorService.persistSystemMessage(w.a, prompt, [
				{
					type: "spec_continuation",
					task: "Ship the importer",
					protected: false,
					modelText: prompt,
				},
			]);
			const refused = await relay("Q1");
			expect(refused.isError).toBe(true);
			expect(refused.output).toContain(passOver);
		});
		// The same continuation through deliverInjection (the bounded and subagent form).
		await tick();
		await says(w.a, w.alice, "and the changelog");
		await inRun(w.a, async () => {
			await deliverInjection(w.a, {
				content: prompt,
				source: "spec_continuation",
				schedule: "none",
				originSource: "autoContinuation",
			});
			expect((await relay("Q1")).output).toContain(passOver);
		});
		// A held run resumed by another agent's Send, written with the attribution Send carries.
		await tick();
		await says(w.a, w.alice, "carry on");
		await inRun(w.a, async () => {
			await narratorStore.appendInput(
				w.a,
				"The migration is ready",
				undefined,
				null,
				w.alice,
				buildAgentMessageOrigin({
					id: w.c,
					label: "other worker",
					title: "other worker",
					isParent: false,
				}),
			);
			expect((await relay("Q1")).output).toContain(passOver);
		});
		// The clock steps back before the continuation is written (review round 4): its time sorts
		// before Alice's message, but the history's order still puts it after.
		await tick();
		const lastWord = await says(w.a, w.alice, "one more thing");
		await inRun(w.a, async () => {
			setSystemTime(new Date(Date.now() - 10 * 60_000));
			let continuation: { id: string };
			try {
				continuation = await narratorService.persistSystemMessage(w.a, prompt, [
					{
						type: "spec_continuation",
						task: "Ship the importer",
						protected: false,
						modelText: prompt,
					},
				]);
			} finally {
				setSystemTime();
			}
			const times = new Map(
				(
					await db
						.select({ id: narratorMessages.id, createdAt: narratorMessages.createdAt })
						.from(narratorMessages)
						.where(inArray(narratorMessages.id, [lastWord, continuation.id]))
				).map((r) => [r.id, r.createdAt]),
			);
			expect((times.get(continuation.id) as string) < (times.get(lastWord) as string)).toBe(true);
			expect((await relay("Q1")).output).toContain(passOver);
		});
		// Alice's own pass relays, her own further words in it included.
		await tick();
		const said = await says(w.a, w.alice, "yes, drop it");
		await inRun(w.a, async () => {
			await says(w.a, w.alice, "and keep the backups");
			const relayed = await relay("Q1");
			expect(relayed.isError).toBeUndefined();
		});
		const q1 = (await outlineStore.getQuestions(
			(
				await readQuestionsUnder(w.task.blockId, { userId: w.alice, isAdmin: false })
			)?.questions.map((q) => q.blockId) ?? [],
		)) as Array<{ blockId: string; state: string }>;
		expect(q1.map((r) => r.state).sort()).toEqual(["answered", "open"]);
		const answered = await outlineStore.getBlock(
			q1.find((r) => r.state === "answered")?.blockId as string,
		);
		expect(answered?.askJson?.answer?.relayed?.messageId).toBe(said);
	});

	test("a relay with no message from the person at all is refused (probe P1b)", async () => {
		const w = await world();
		await ask(w.ca, { questions: [{ question: "Ship it?", recommend: "yes" }] });
		const relayed = await inRun(w.a, () =>
			ask(w.ca, { answered: [{ question: "Q1", text: "yes" }] }),
		);
		expect(relayed.isError).toBe(true);
		expect(relayed.output).toContain("was not started by a message from the person asked");
	});

	test("relays work with message bodies kept only in rows, and still refuse injected turns there (review N-d)", async () => {
		settings.narratorBlocks.compactJson = true;
		try {
			const w = await world();
			await ask(w.ca, {
				questions: [
					{ question: "One?", recommend: "yes" },
					{ question: "Two?", recommend: "no" },
				],
			});
			await tick();
			await deliverInjection(w.a, {
				content: "alice answered your questions in the outline",
				source: "outline_answer",
				role: "user",
				schedule: "none",
				createdBy: w.alice,
			});
			const injected = await inRun(w.a, () =>
				ask(w.ca, { answered: [{ question: "Q1", adopt: true }] }),
			);
			expect(injected.isError).toBe(true);
			const said = await says(w.a, w.alice, "yes to the first");
			const [row] = await db
				.select({ rowsOnly: narratorMessages.bodyRowsOnly })
				.from(narratorMessages)
				.where(eq(narratorMessages.id, said));
			expect(row?.rowsOnly).toBe(1);
			const relayed = await inRun(w.a, () =>
				ask(w.ca, { answered: [{ question: "Q1", adopt: true }] }),
			);
			expect(relayed.isError).toBeUndefined();
		} finally {
			settings.narratorBlocks.compactJson = false;
		}
	});

	test("withdraw and archive: withdrawn questions make nothing wait and leave the inbox", async () => {
		const w = await world();
		const asked = await ask(w.ca, { questions: [{ question: "Format?", recommend: "v2" }] });
		const [q] = asked.metadata?.blockIds as [string];
		const fromC = await ask(ctx(w.c, w.alice), { withdraw: ["Q1"] });
		expect(fromC.isError).toBe(true);
		const withdrawn = await ask(w.ca, { withdraw: ["Q1"] });
		expect(withdrawn.isError).toBeUndefined();
		expect((await outlineStore.getQuestions([q]))[0]?.state).toBe("withdrawn");
		expect((await taskWaits(w))?.people).toBe(false);
		expect(await listOutlineAttention({ userId: w.alice, isAdmin: false })).toEqual([]);

		// A question in the session's own space is withdrawn when the session is archived.
		const session = await outlineStore.ensureSpace({ kind: "session", narratorId: w.a }, NOW);
		const note = await writeOutline({
			spaceId: session.id,
			ops: [{ op: "insert", parent: null, content: "Scratch" }],
			actor: { kind: "agent", id: w.a },
			narratorId: w.a,
			responsibleUserId: w.alice,
		});
		const own = await ask(w.ca, {
			under: `${session.key}/${note.results[0]?.sid}`,
			questions: [{ question: "Keep notes here?", recommend: "yes" }],
		});
		expect(own.output).toContain("nothing waits for it");
		const [q2] = own.metadata?.blockIds as [string];
		expect(await withdrawArchivedSessionQuestions(w.a)).toBe(1);
		expect((await outlineStore.getQuestions([q2]))[0]?.state).toBe("withdrawn");
	});

	test("an archived asker is not woken: the session now doing the task is", async () => {
		const w = await world();
		const asked = await ask(w.ca, { questions: [{ question: "Format?", recommend: "v2" }] });
		const [q] = asked.metadata?.blockIds as [string];
		await db.update(narrators).set({ status: "archived" }).where(eq(narrators.id, w.a));
		await releaseOutlineSessionTaskClaims(w.a, "archived");
		// Session `c` takes the task over.
		await writeOutline({
			spaceId: w.space.id,
			ops: [{ op: "setTask", block: { id: w.task.blockId }, task: { status: "doing" } }],
			actor: { kind: "agent", id: w.c },
			narratorId: w.c,
			responsibleUserId: w.alice,
		});
		await answerOutlineQuestions({ userId: w.alice, answers: [{ blockId: q, adopt: true }] });
		expect(delivered.map((d) => [d.narratorId, d.executionUserId])).toEqual([[w.c, null]]);
	});

	test("an answer whose delivery failed is retried by the sweep", async () => {
		const w = await world();
		const asked = await ask(w.ca, { questions: [{ question: "Format?", recommend: "v2" }] });
		const [q] = asked.metadata?.blockIds as [string];
		await answerOutlineQuestions({
			userId: w.alice,
			answers: [{ blockId: q, adopt: true }],
			deliver: false,
			now: () => new Date("2026-11-03T00:00:00.000Z"),
		});
		expect((await outlineStore.getQuestions([q]))[0]?.deliveredAt).toBeNull();
		// Too young: left to the commit's own delivery.
		expect(
			await sweepOutlineAnswerDeliveries({ now: () => new Date("2026-11-03T00:00:30Z") }),
		).toBe(0);
		expect(
			await sweepOutlineAnswerDeliveries({ now: () => new Date("2026-11-03T00:05:00Z") }),
		).toBe(1);
		expect(delivered.map((d) => d.narratorId)).toEqual([w.a]);
	});

	test("OutlineEdit cannot make a question a task", async () => {
		const w = await world();
		const asked = await ask(w.ca, { questions: [{ question: "Format?", recommend: "v2" }] });
		const sid = (await outlineStore.getBlock((asked.metadata?.blockIds as string[])[0] as string))
			?.sid;
		const result = await outlineEditTool.execute({ edits: [{ set: sid, checkbox: " " }] }, w.ca);
		expect(result.isError).toBe(true);
		expect(result.output).toContain("is a question");
	});

	test("AskUserQuestion's async mode is refused in an outline session, kept in a spec one", async () => {
		const w = await world();
		const input = {
			async: true,
			context: "Choosing the format while the importer is built",
			questions: [{ header: "Format?", options: [{ header: "v1" }, { header: "v2" }] }],
		};
		const refused = await askUserQuestionTool.execute(input, w.ca);
		expect(refused.isError).toBe(true);
		expect(refused.output).toContain("use Ask");
		await db.update(narrators).set({ taskBackend: "spec" }).where(eq(narrators.id, w.a));
		const spec = await askUserQuestionTool.execute(input, w.ca);
		expect(spec.output).not.toContain("use Ask");
	});
});

describe("bounded session outline reads", () => {
	test("pending detail is by identity after 100 earlier changes elsewhere, with receiver and space checks", async () => {
		const w = await world();
		const principal = { userId: w.alice, isAdmin: false };
		const rows = Array.from({ length: 103 }, (_, index): typeof outlinePending.$inferInsert => {
			const session = index < 100 ? w.c : w.a;
			return {
				id: generateId(),
				spaceId: w.space.id,
				pageId: w.task.blockId,
				rootBlockId: generateId(),
				kind: "locked_plan",
				status: "open",
				opCount: 1,
				opsJson: [{ private: "never fetched" }],
				baseJson: {},
				subtreeJson: {},
				blockIdsJson: [],
				addsJson: [],
				summary: `row-${index}`,
				requesterSession: session,
				requestedByJson: {
					kind: "agent",
					id: session,
					narratorId: session,
					responsibleUserId: w.alice,
					messageId: null,
					toolCallId: null,
				},
				deciderUserId: w.alice,
				deciderJson: { by: { kind: "human", id: w.alice }, delegate: null },
				createdAt: new Date(Date.parse(NOW) + index).toISOString(),
				updatedAt: NOW,
			};
		});
		await db.insert(outlinePending).values(rows);
		const wanted = `outline:p:${rows[100]?.id}`;
		expect((await listOutlineAttention(principal)).map((i) => i.id)).not.toContain(wanted);
		const reads = spyOn(workerRead, "readQuery");
		try {
			const signal = new AbortController().signal;
			const many = await listHumanAttentionForPrincipal(principal, {
				cursor: sessionAttentionCursor(w.c),
				limit: 1,
				signal,
			});
			expect(many.items.map((item) => item.summary)).toEqual(["row-0"]);
			expect(many.nextCursor).not.toBeNull();
			let cursor: string | null = sessionAttentionCursor(w.a);
			const summaries: string[] = [];
			while (cursor && summaries.length < 4) {
				const page = await listHumanAttentionForPrincipal(principal, { cursor, limit: 1, signal });
				expect(page.items).toHaveLength(1);
				summaries.push(page.items[0]?.summary ?? "");
				cursor = page.nextCursor;
			}
			expect(summaries).toEqual(["row-100", "row-101", "row-102"]);
			const result = await detail(principal, wanted, { signal });
			expect(result.item).toMatchObject({
				id: wanted,
				narratorId: w.a,
				canAct: true,
				projectId: w.projectId,
			});
			const pendingReads = reads.mock.calls
				.map(([query, options]) => ({ ...query.toSQL(), options }))
				.filter((q) => q.sql.includes('from "outline_pending"'));
			expect(pendingReads).toHaveLength(5);
			for (const read of pendingReads) {
				expect(read.options).toMatchObject({
					signal,
					executionPolicy: "worker-required",
					deadlineAt: expect.any(Number),
				});
				expect(read.sql).not.toMatch(/ops_json|subtree_json|base_json/);
				const plan = JSON.stringify(
					sqlite.prepare(`explain query plan ${read.sql}`).all(...(read.params as never[])),
				);
				expect(plan).toContain("SEARCH outline_pending");
			}
			expect(pendingReads.at(-1)?.params).toContain(rows[100]?.id);
		} finally {
			reads.mockRestore();
		}
		const bob = { userId: w.bob, isAdmin: false };
		expect(await detail({ ...bob, isAdmin: true }, wanted).catch((e) => e)).toMatchObject({
			statusCode: 404,
		});
		// Still the named decider, but the project is no longer readable.
		await db.update(projects).set({ ownerUserId: w.bob }).where(eq(projects.id, w.projectId));
		expect(await detail(principal, wanted).catch((e) => e)).toMatchObject({ statusCode: 404 });
	});

	async function seedGroups(amount: number) {
		const w = await world();
		const askResult = await ask(w.ca, { questions: [{ question: "Which?", recommend: "v2" }] });
		const id = (askResult.metadata?.blockIds as string[])[0] as string;
		const parent = db
			.select()
			.from(outlineBlocks)
			.where(eq(outlineBlocks.id, w.task.blockId))
			.get();
		const block = db.select().from(outlineBlocks).where(eq(outlineBlocks.id, id)).get();
		const question = db
			.select()
			.from(outlineQuestions)
			.where(eq(outlineQuestions.blockId, id))
			.get();
		if (!parent || !block || !question) throw new Error("Missing first group");
		const copies = Array.from({ length: amount - 1 }, () => ({
			rootId: generateId(),
			id: generateId(),
		}));
		await db.insert(outlineBlocks).values(
			copies.flatMap(({ rootId, id }) => [
				{ ...parent, id: rootId, sid: rootId, alias: null },
				{ ...block, id, sid: id, parentId: rootId, alias: null },
			]),
		);
		await db
			.insert(outlineQuestions)
			.values(copies.map(({ id }) => ({ ...question, blockId: id })));
		return { w, block, question, copies };
	}

	test("reopened routes beyond the admission cap page by user and group even at one timestamp", async () => {
		const { w, block, question, copies } = await seedGroups(101);
		const actor = { userId: w.alice, isAdmin: false };
		// The first 50 routes are for another recipient, then 51 independent groups tied
		// on createdAt. Neither the first 50 nor question IDs define this user's keyset.
		await db
			.update(outlineQuestions)
			.set({ toUserId: w.bob, createdAt: "2000-01-01T00:00:00.000Z" })
			.where(
				inArray(
					outlineQuestions.blockId,
					copies.slice(0, 50).map((q) => q.id),
				),
			);
		const expected = [w.task.blockId, ...copies.slice(50).map((q) => q.rootId)].sort();
		// A later question on the first group falls in a later window. Its entire
		// group must appear only at the original position and include both questions.
		const later = generateId();
		await db
			.insert(outlineBlocks)
			.values({ ...block, id: later, sid: later, parentId: expected[0], alias: null });
		await db
			.insert(outlineQuestions)
			.values({ ...question, blockId: later, createdAt: "2099-01-01T00:00:00.000Z" });
		const read = spyOn(outlineStore, "listQuestionRoutes");
		try {
			for (const limit of [100, 7]) {
				let cursor: string | null = sessionAttentionCursor(w.a);
				const found: string[] = [];
				for (let n = 0; cursor && n < 12; n++) {
					const page = await listHumanAttentionForPrincipal(actor, { cursor, limit });
					if (n === 0) {
						expect(page.items).toHaveLength(Math.min(50, limit));
						expect(page.items[0]?.outline?.count).toBe(2);
						expect(page.nextCursor).not.toBeNull();
					}
					found.push(...page.items.map((i) => i.id));
					cursor = page.nextCursor;
				}
				expect(cursor).toBeNull();
				expect(found).toEqual(expected.map((id) => `outline:q:${id}`));
			}
			for (const [query] of read.mock.calls)
				expect(query).toMatchObject({ userId: w.alice, narratorId: w.a, limit: 51 });
			expect(read.mock.calls[1]?.[0]).toMatchObject({ after: { id: `outline:q:${expected[49]}` } });
		} finally {
			read.mockRestore();
		}
	});

	test("a 50-group session batches tree levels and verifies only the requested window", async () => {
		const { w } = await seedGroups(50);
		const actor = { userId: w.alice, isAdmin: false };
		const queries = spyOn(workerRead, "readDbAll");
		const links = spyOn(outlineStore, "listQuestionLinks");
		try {
			const signal = new AbortController().signal;
			const cursor = sessionAttentionCursor(w.a);
			const page = await listHumanAttentionForPrincipal(actor, { cursor, signal });
			expect(page.items).toHaveLength(50);
			expect(page.nextCursor).toBeNull();
			const reads = queries.mock.calls.filter(
				([, , opts]) => opts?.diagnosticSource === "outline-attention",
			);
			expect(reads.length).toBeLessThanOrEqual(12);
			expect(reads.length).toBeGreaterThan(0);
			for (const [, , opts] of reads)
				expect(opts).toMatchObject({
					signal,
					executionPolicy: "worker-required",
					deadlineAt: expect.any(Number),
				});
			links.mockClear();
			const first = await listHumanAttentionForPrincipal(actor, { cursor, limit: 1 });
			if (!first.nextCursor) throw new Error("Missing next group");
			const second = await listHumanAttentionForPrincipal(actor, {
				cursor: first.nextCursor,
				limit: 1,
			});
			expect([...first.items, ...second.items]).toEqual(page.items.slice(0, 2));
			for (const [by] of links.mock.calls)
				if ("branches" in by) expect(by.branches).toHaveLength(1);
			const global = spyOn(outlineStore, "listOpenQuestionsForUser").mockRejectedValue(
				new Error("global scan"),
			);
			try {
				const target = page.items[45]?.id as string;
				expect((await detail(actor, target)).item.id).toBe(target);
				expect(
					await detail({ userId: w.bob, isAdmin: true }, target).catch((e) => e),
				).toMatchObject({ statusCode: 404 });
				expect(global).not.toHaveBeenCalled();
			} finally {
				global.mockRestore();
			}
		} finally {
			queries.mockRestore();
			links.mockRestore();
		}
	});

	test("global open rows, live ancestors and pending changes share the request's deadline and signal", async () => {
		const w = await world();
		await ask(w.ca, { questions: [{ question: "Format?", recommend: "v2" }] });
		const actor = { userId: w.alice, isAdmin: false };
		const { signal } = new AbortController();
		const queries = spyOn(workerRead, "readDbAll");
		const sorted = spyOn(workerRead, "readQuery");
		try {
			await listHumanAttentionForPrincipal(actor, { signal });
			const reads = queries.mock.calls.filter(
				([, , opts]) => opts?.diagnosticSource === "outline-attention",
			);
			// One recursive read resolves the question and all live same-space ancestors.
			expect(reads).toHaveLength(1);
			const deadlineAt = reads[0]?.[2]?.deadlineAt;
			expect(deadlineAt).toBeNumber();
			for (const [, , opts] of reads)
				expect(opts).toMatchObject({ signal, deadlineAt, executionPolicy: "worker-required" });
			const ordered = sorted.mock.calls.filter(
				([, opts]) => opts?.diagnosticSource === "outline-attention",
			);
			expect(ordered).toHaveLength(2);
			for (const [, opts] of ordered)
				expect(opts).toMatchObject({ signal, deadlineAt, executionPolicy: "worker-required" });
			queries.mockRejectedValue(new Error("worker refused"));
			expect(await listHumanAttentionForPrincipal(actor).catch((e) => e)).toMatchObject({
				message: "worker refused",
			});
		} finally {
			queries.mockRestore();
			sorted.mockRestore();
		}
	});

	test("cancellation after the pending read prevents projecting the next space", async () => {
		const w = await world();
		await ask(w.ca, { questions: [{ question: "Format?", recommend: "v2" }] });
		const actor = { userId: w.alice, isAdmin: false };
		const controller = new AbortController();
		const spaces = spyOn(outlineStore, "getSpace");
		const rows = spyOn(outlineStore, "listOpenPendingForDecider").mockImplementationOnce(
			async () => {
				controller.abort(new Error("cancel projection"));
				return [];
			},
		);
		try {
			const read = { signal: controller.signal, deadlineAt: Date.now() + 2_000 };
			expect(await listOutlineAttention(actor, { read }).catch((e) => e)).toBe(
				controller.signal.reason,
			);
			expect(rows).toHaveBeenCalledTimes(1);
			expect(spaces).not.toHaveBeenCalled();
		} finally {
			spaces.mockRestore();
			rows.mockRestore();
		}
	});

	test("a refused, cancelled or timed out worker read never falls back to synchronous projection", async () => {
		const w = await world();
		const abort = new AbortController();
		abort.abort(new Error("cancelled"));
		const read = { deadlineAt: Date.now() + 2_000 };
		const queries = spyOn(workerRead, "readDbAll").mockRejectedValue(new Error("worker refused"));
		const pending = spyOn(workerRead, "readQuery").mockRejectedValue(new Error("worker refused"));
		try {
			const ids = [w.task.blockId];
			expect(
				await outlineStore
					.listQuestionLinks({ ids }, { ...read, signal: abort.signal })
					.catch((e) => e),
			).toMatchObject({ message: "cancelled" });
			expect(
				await outlineStore
					.listOpenPendingForDecider(w.alice, 1, { narratorId: w.a, read: { deadlineAt: 1 } })
					.catch((e) => e),
			).toMatchObject({ code: "DB_READ_TASK_TIMEOUT" });
			expect(queries).not.toHaveBeenCalled();
			expect(pending).not.toHaveBeenCalled();
			expect(await outlineStore.listQuestionLinks({ ids }, read).catch((e) => e)).toMatchObject({
				message: "worker refused",
			});
			expect(
				await outlineStore
					.listOpenPendingForDecider(w.alice, 1, { narratorId: w.a, read })
					.catch((e) => e),
			).toMatchObject({ message: "worker refused" });
		} finally {
			queries.mockRestore();
			pending.mockRestore();
		}
	});
});

describe("the inbox's other outline rows", () => {
	test("a change to the locker's plan, then what the delegate confirmed for them (the digest)", async () => {
		const w = await world();
		const lead = await narrator(w.alice, w.projectId, "lead");
		const plan = await writeOutline({
			spaceId: w.space.id,
			ops: [
				{ op: "insert", tempId: "r", parent: null, content: "Plan", task: { status: "todo" } },
				{ op: "insert", parent: { tempId: "r" }, content: "Step one", task: { status: "todo" } },
				{ op: "insert", parent: { tempId: "r" }, content: "Step two", task: { status: "todo" } },
			],
			actor: { kind: "human", id: w.alice },
			responsibleUserId: w.alice,
		});
		await lockOutlineTask({
			blockId: plan.results[0]?.blockId as string,
			userId: w.alice,
			delegate: lead,
		});
		const proposed = await writeOutline({
			spaceId: w.space.id,
			ops: [
				{
					op: "update",
					block: { id: plan.results[1]?.blockId as string },
					content: "Step one, done right",
				},
			],
			actor: { kind: "agent", id: w.a },
			narratorId: w.a,
			responsibleUserId: w.alice,
		});
		const pendingId = proposed.pending?.id as string;
		const items = await listOutlineAttention({ userId: w.alice, isAdmin: false });
		expect(items.find((i) => i.id === `outline:p:${pendingId}`)).toMatchObject({
			kind: "outline_decision",
			toolName: "OutlineEdit",
			narratorId: w.a,
			outline: { what: "pending", pendingId, count: 1 },
		});
		const sessionItems = async (id: string) =>
			(
				await listHumanAttentionForPrincipal(
					{ userId: w.alice, isAdmin: false },
					{ cursor: sessionAttentionCursor(id) },
				)
			).items;
		expect(await sessionItems(w.a)).toMatchObject([{ id: `outline:p:${pendingId}`, canAct: true }]);
		expect(await sessionItems(w.c)).toEqual([]);
		const inbox = await listHumanAttentionForPrincipal({ userId: w.alice, isAdmin: false });
		expect(inbox.items.find((i) => i.id === `outline:p:${pendingId}`)).toMatchObject({
			projectId: w.projectId,
			projectName: "Importer",
		});
		await confirmOutlinePending({
			pendingId,
			by: { kind: "agent", narratorId: lead, responsibleUserId: w.alice },
		});
		const after = await listOutlineAttention({ userId: w.alice, isAdmin: false });
		expect(await sessionItems(w.a)).toEqual([]);
		expect(after.map((i) => i.id)).toEqual(["outline:d:digest"]);
		expect(after[0]).toMatchObject({ kind: "outline_digest", outline: { count: 1 } });
		const digest = await readOutlineDigest({ userId: w.alice, isAdmin: false });
		expect(digest.items).toHaveLength(1);
		expect(digest.items[0]).toMatchObject({ pendingId, decidedBy: { narratorId: lead } });
		expect(digest.items[0]?.commitId).not.toBeNull();
		expect(await markOutlineDigestSeen({ userId: w.alice, isAdmin: false }, [pendingId])).toBe(1);
		expect(await listOutlineAttention({ userId: w.alice, isAdmin: false })).toEqual([]);
	});

	test("a readable asker does not expose an unreadable primary project", async () => {
		const w = await world();
		await ask(w.ca, { questions: [{ question: "Which format?", recommend: "v2" }] });
		const privateProject = generateId();
		await db.insert(projects).values({
			id: privateProject,
			name: "Private",
			ownerUserId: w.bob,
			visibility: "private",
			createdAt: NOW,
			updatedAt: NOW,
		});
		await db
			.update(narrators)
			.set({ contextProjectId: privateProject })
			.where(eq(narrators.id, w.a));
		const page = await listHumanAttentionForPrincipal({ userId: w.alice, isAdmin: false });
		const item = page.items.find((i) => i.id === `outline:q:${w.task.blockId}`);
		expect(item).toMatchObject({ narratorId: w.a, canAct: true });
		expect(item?.projectId ?? null).toBeNull();
		expect(item?.projectName ?? null).toBeNull();
	});
	test("a hidden asker never lends its project or session identity to an outline decision", async () => {
		const w = await world();
		await ask(w.ca, { questions: [{ question: "Which format?", recommend: "v2" }] });
		// Alice can still decide in her space but no longer reads the asking session.
		await db.update(narrators).set({ ownerUserId: w.bob }).where(eq(narrators.id, w.a));
		const principal = { userId: w.alice, isAdmin: false };
		const id = `outline:q:${w.task.blockId}`;
		const item = (await listHumanAttentionForPrincipal(principal)).items.find((i) => i.id === id);
		if (!item) throw new Error("Missing outline decision");
		expect(item).toMatchObject({
			narratorId: "",
			narratorTitle: null,
			canAct: true,
			outline: { sessionHidden: true },
		});
		expect(item.projectId ?? null).toBeNull();
		expect(item.projectName ?? null).toBeNull();
		const { getHumanAttentionForPrincipal } = await import("../../human-attention-service");
		expect(await getHumanAttentionForPrincipal(principal, id)).toEqual({ item });
	});

	test("outline rows page with the rest of the inbox; the detail of a row is the row", async () => {
		const w = await world();
		await ask(w.ca, { questions: [{ question: "One?", recommend: "yes" }] });
		await ask(w.ca, {
			under: "Importer",
			questions: [{ question: "Two?", recommend: "yes" }],
		});
		const first = await listHumanAttentionForPrincipal(
			{ userId: w.alice, isAdmin: false },
			{ limit: 1 },
		);
		expect(first.items).toHaveLength(1);
		expect(first.nextCursor).not.toBeNull();
		const second = await listHumanAttentionForPrincipal(
			{ userId: w.alice, isAdmin: false },
			{ limit: 1, cursor: first.nextCursor as string },
		);
		expect(second.items).toHaveLength(1);
		expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
		const principal = { userId: w.alice, isAdmin: false };
		const sessionFirst = await listHumanAttentionForPrincipal(principal, {
			limit: 1,
			cursor: sessionAttentionCursor(w.a),
		});
		if (!sessionFirst.nextCursor) throw new Error("Missing outline continuation");
		const sessionLast = await listHumanAttentionForPrincipal(principal, {
			limit: 1,
			cursor: sessionFirst.nextCursor,
		});
		expect(sessionLast.nextCursor).toBeNull();
		expect([...sessionFirst.items, ...sessionLast.items].map((i) => i.id).sort()).toEqual(
			[first.items[0]?.id, second.items[0]?.id].sort(),
		);
		const { getHumanAttentionForPrincipal } = await import("../../human-attention-service");
		const detail = await getHumanAttentionForPrincipal(
			{ userId: w.alice, isAdmin: false },
			first.items[0]?.id as string,
		);
		expect(detail.item.id).toBe(first.items[0]?.id);
		expect(detail.item).toMatchObject({ projectId: w.projectId, projectName: "Importer" });
		settings.outline.enabled = false;
		try {
			expect(
				(await listHumanAttentionForPrincipal({ userId: w.alice, isAdmin: false })).items,
			).toEqual([]);
		} finally {
			settings.outline.enabled = true;
		}
	});
});
