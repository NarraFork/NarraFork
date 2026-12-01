/**
 * Startup stale-task recovery for background agents whose projection was never settled.
 *
 * A recovered run that ends with delivery disabled used to leave its `background_tasks` row and
 * the narrator's `background_status` at `running` forever: the released publication reservation
 * left no terminal to commit, the sweep skipped the row as protected, and a manual cancel threw
 * "Publication requires a startup reservation". These tests pin the repaired contract:
 * a finished run settles with its own answer, a cut-off run keeps the restart notice, a run that
 * can still be resumed keeps its protection, and a cancel without a reservation settles instead
 * of throwing.
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import {
	backgroundTasks,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorTurns,
} from "../../db/schema";
import { getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
afterAll(() => fixture.close());
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDbModule, db, sqlite }));

const PARENT = "stale-parent";
const CHILD = "stale-child";
const RUN = "stale-run";
const ANSWER = "The work is finished; here is what changed.";
const ENDED_AT = "2026-12-01T00:10:00.000Z";

const { backgroundTaskService } = await import("../background-task-service");

async function seedAgent(
	options: {
		narratorStatus?: "idle" | "working" | "waiting";
		narratorSubstatus?: string;
		turnStatus?: "completed" | "interrupted" | "failed";
		turnStopReason?: string | null;
		taskRunId?: string;
		taskStatus?: "running";
		withTask?: boolean;
	} = {},
): Promise<void> {
	const now = new Date().toISOString();
	const taskRunId = options.taskRunId ?? RUN;
	await db.insert(narrators).values([
		{ id: PARENT, variant: "primary", status: "idle", createdAt: now, updatedAt: now },
		{
			id: CHILD,
			type: "subagent",
			variant: "subagent:general",
			title: "Reclaimed child",
			parentNarratorId: PARENT,
			aclRootNarratorId: PARENT,
			policySourceNarratorId: PARENT,
			runtimeRegistrationJson: {
				version: 1,
				run: {
					logicalRunId: RUN,
					deliverTo: { narratorId: PARENT, toolUseId: "tool-use-1", viaTask: true },
					principal: { userId: null },
					historyStartSeq: 1,
				},
			},
			isBackground: true,
			backgroundStatus: "running",
			status: options.narratorStatus ?? "idle",
			substatus: options.narratorSubstatus ?? '["unread"]',
			logicalRunId: RUN,
			lastMessageAt: ENDED_AT,
			lastStopReason: "normal",
			createdAt: now,
			updatedAt: now,
		},
	]);
	if (options.withTask === false) return;
	await db.insert(backgroundTasks).values({
		id: CHILD,
		parentNarratorId: PARENT,
		type: "agent",
		subagentNarratorId: CHILD,
		subagentType: "general",
		logicalRunId: taskRunId,
		status: options.taskStatus ?? "running",
		startedAt: now,
		createdAt: now,
		updatedAt: now,
	});
}

async function seedFinishedRun(): Promise<void> {
	await db.insert(narratorTurns).values({
		id: "turn-1",
		narratorId: CHILD,
		status: "completed",
		startedAt: "2026-12-01T00:09:00.000Z",
		endedAt: ENDED_AT,
		stopReason: "end_turn",
	});
	await db.insert(narratorMessages).values({
		id: "message-1",
		narratorId: CHILD,
		role: "assistant",
		contentJson: JSON.stringify([{ type: "text", text: ANSWER }]),
		contentText: ANSWER,
		createdAt: ENDED_AT,
	});
	await db.insert(narratorMessageRefs).values({
		id: "ref-1",
		narratorId: CHILD,
		messageId: "message-1",
		seq: 5,
	});
}

async function readTask() {
	return (await db.select().from(backgroundTasks).where(eq(backgroundTasks.id, CHILD)).limit(1))[0];
}

async function readChild() {
	return (await db.select().from(narrators).where(eq(narrators.id, CHILD)).limit(1))[0];
}

beforeEach(async () => {
	cleanDb(sqlite);
});

afterEach(() => {
	cleanDb(sqlite);
});

describe("startup stale recovery of a background agent projection", () => {
	test("a finished run settles as completed with its own answer", async () => {
		await seedAgent();
		await seedFinishedRun();

		// The continuation still "protects" this row, but its run can no longer be resumed.
		await backgroundTaskService.recoverStaleTasksAfterRestart(new Set([CHILD]));

		const task = await readTask();
		expect(task.status).toBe("completed");
		expect(task.output).toBe(ANSWER);
		expect(task.completedAt).toBeTruthy();
		const child = await readChild();
		expect(child.backgroundStatus).toBe("completed");
		expect(child.backgroundResult).toBe(ANSWER);
		expect(child.backgroundCompletedAt).toBeTruthy();
	});

	test("a run cut off by the restart keeps the restart notice", async () => {
		await seedAgent({ narratorSubstatus: '["interrupted"]' });
		await db.insert(narratorTurns).values({
			id: "turn-cut",
			narratorId: CHILD,
			status: "interrupted",
			startedAt: "2026-12-01T00:09:00.000Z",
			endedAt: ENDED_AT,
			stopReason: "restart",
		});

		// An interrupted run is resumable, so it is only swept when nothing protects it.
		await backgroundTaskService.recoverStaleTasksAfterRestart(new Set());

		const task = await readTask();
		expect(task.status).toBe("cancelled");
		expect(task.output).toContain("interrupted by a server restart");
		const child = await readChild();
		expect(child.backgroundStatus).toBe("cancelled");
	});

	test("a protected run that can still be resumed keeps its row running", async () => {
		await seedAgent({ narratorStatus: "working" });

		await backgroundTaskService.recoverStaleTasksAfterRestart(new Set([CHILD]));

		const task = await readTask();
		expect(task.status).toBe("running");
		const child = await readChild();
		expect(child.backgroundStatus).toBe("running");
		expect(child.status).toBe("working");
	});

	test("a run a person holds keeps its row running", async () => {
		await seedAgent({ narratorSubstatus: '["interrupted","taken_over"]' });

		await backgroundTaskService.recoverStaleTasksAfterRestart(new Set([CHILD]));

		const task = await readTask();
		expect(task.status).toBe("running");
	});

	test("a task whose projection belongs to another run is never settled as this run", async () => {
		await seedAgent({ taskRunId: "another-run" });
		await seedFinishedRun();

		// The row and its narrator disagree about the run: recovery must refuse, not guess.
		await expect(backgroundTaskService.recoverStaleTasksAfterRestart(new Set())).rejects.toThrow();

		const task = await readTask();
		expect(task.status).toBe("running");
		expect(task.output).toBeNull();
	});
});

describe("terminal settlement without a publication reservation", () => {
	test("cancel settles the row instead of throwing", async () => {
		await seedAgent();

		await expect(backgroundTaskService.cancel(CHILD)).resolves.toBe(true);

		const task = await readTask();
		expect(task.status).toBe("cancelled");
		const child = await readChild();
		expect(child.backgroundStatus).toBe("cancelled");
	});

	test("completion settles the row instead of throwing", async () => {
		await seedAgent();

		await expect(backgroundTaskService.markCompleted(CHILD, ANSWER)).resolves.toBe(true);

		const task = await readTask();
		expect(task.status).toBe("completed");
		expect(task.output).toBe(ANSWER);
	});
});

describe("stale repair evidence", () => {
	test("a newer open turn outranks the previous answer", async () => {
		await seedAgent();
		await seedFinishedRun();
		// The follow-up run started its turn and the process died before it could close it.
		await db.insert(narratorTurns).values({
			id: "turn-open",
			narratorId: CHILD,
			status: "running",
			startedAt: "2026-12-01T00:11:00.000Z",
			endedAt: null,
			stopReason: null,
		});

		await backgroundTaskService.recoverStaleTasksAfterRestart(new Set());

		const task = await readTask();
		expect(task.status).toBe("cancelled");
		expect(task.output).toContain("interrupted by a server restart");
		expect(task.output).not.toBe(ANSWER);
	});

	test("one narrator's long turn history never hides another candidate", async () => {
		await seedAgent();
		await seedFinishedRun();
		const now = new Date().toISOString();
		// The same session ran many turns; the page limit must not starve the other candidate.
		const history = Array.from({ length: 120 }, (_, index) => ({
			id: `history-${index}`,
			narratorId: CHILD,
			status: "completed" as const,
			startedAt: `2026-11-01T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
			endedAt: `2026-11-01T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.500Z`,
			stopReason: "end_turn",
		}));
		await db.insert(narratorTurns).values(history);
		await db.insert(narrators).values({
			id: "other-child",
			type: "subagent",
			variant: "subagent:general",
			parentNarratorId: PARENT,
			policySourceNarratorId: PARENT,
			isBackground: true,
			backgroundStatus: "running",
			status: "idle",
			substatus: '["unread"]',
			logicalRunId: "other-run",
			lastMessageAt: ENDED_AT,
			createdAt: now,
			updatedAt: now,
		});
		await db.insert(backgroundTasks).values({
			id: "other-child",
			parentNarratorId: PARENT,
			type: "agent",
			subagentNarratorId: "other-child",
			logicalRunId: "other-run",
			status: "running",
			startedAt: now,
			createdAt: now,
			updatedAt: now,
		});

		await backgroundTaskService.recoverStaleTasksAfterRestart(new Set());

		expect((await readTask()).status).toBe("completed");
		const other = (
			await db
				.select()
				.from(backgroundTasks)
				.where(eq(backgroundTasks.id, "other-child"))
				.limit(1)
		)[0];
		expect(other.status).toBe("cancelled");
	});

	test("an already-assigned legacy run without a reservation settles instead of throwing", async () => {
		await seedAgent({ taskRunId: "legacy:released" });
		await db
			.update(narrators)
			.set({ logicalRunId: "legacy:released" })
			.where(eq(narrators.id, CHILD));

		await expect(backgroundTaskService.recoverStaleTasksAfterRestart(new Set())).resolves
			.toBeDefined();

		const task = await readTask();
		expect(task.status).toBe("cancelled");
	});
});
