/**
 * A run stays open until its session answers or stops. One task has one open run at a time, and a
 * run whose session went quiet without an end (a crash, a deleted session) is ended by the tick.
 */
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { agentMessageTasks, narrators, scheduledTaskRuns, scheduledTasks } from "../../db/schema";

// The isolated file database, which the read workers share.
const { db, sqlite } = await import("../../db");
const { scheduledTaskService } = await import("../scheduled-task-service");
const { openScheduledRuns, scheduledRunContext, settleScheduledRun } =
	await import("../scheduled-task-runs");
const { shutdownDbWorkerPool } = await import("../../lib/db-worker/pool");
const { activeNarrators } = await import("../narrator-session-state");
const { backgroundOccupancyStore } = await import("../background-occupancy-store");

const NOW = () => new Date().toISOString();
let sent: string[];

beforeEach(async () => {
	cleanDb(sqlite);
	backgroundOccupancyStore.resetForTests();
	await backgroundOccupancyStore.start();
	db.insert(narrators)
		.values(["s1", "s2", "peer"].map((id) => ({ id, createdAt: NOW(), updatedAt: NOW() })))
		.run();
	db.insert(scheduledTasks)
		.values({
			id: "t",
			name: "Daily digest",
			cronExpr: "0 3 * * *",
			prompt: "<b>sum up</b> the news",
			createdAt: NOW(),
			updatedAt: NOW(),
		})
		.run();
	sent = [];
	spyOn(scheduledTaskService, "launchNarrator").mockImplementation(async (_task, onDispatch) => {
		const id = `s${sent.length + 1}`;
		onDispatch?.(id);
		sent.push(id);
		return { status: "running", narratorId: id };
	});
});
afterEach(() => {
	activeNarrators.delete("s1");
	mock.restore();
});
afterAll(async () => {
	backgroundOccupancyStore.resetForTests();
	await shutdownDbWorkerPool();
});

const go = () => scheduledTaskService.runTask("t", { manual: true });
const runs = () => db.select().from(scheduledTaskRuns).orderBy(scheduledTaskRuns.createdAt).all();
const statuses = () => runs().map((run) => run.status);
const task = () => db.select().from(scheduledTasks).get();
const work = () => activeNarrators.set("s1", { alive: true, _loopRunning: true } as never);
const tick = () => scheduledTaskService.settleQuietRuns();

test("a dispatched run is open: the session reads it, and nothing says it is done", async () => {
	await go();
	expect(runs()).toMatchObject([
		{ status: "running", narratorId: "s1", finishedAt: null, durationMs: null, manual: true },
	]);
	expect(task()).toMatchObject({ lastStatus: "running", lastNarratorId: "s1" });
	const open = await openScheduledRuns("s1");
	expect(open).toEqual([
		{ id: runs()[0].id, taskName: "Daily digest", preview: "<b>sum up</b> the news" },
	]);
	const context = scheduledRunContext(open, "en");
	expect(context).toContain(`"runId":"${runs()[0].id}"`);
	expect(context).not.toContain("<b>");
	expect(await openScheduledRuns("s2")).toEqual([]);
});

test("a prompt that cannot be sent ends the run it opened", async () => {
	spyOn(scheduledTaskService, "launchNarrator").mockImplementation(async (_task, onDispatch) => {
		onDispatch?.("s1");
		throw new Error("no model");
	});
	await go();
	expect(runs()).toMatchObject([{ status: "failed", error: "no model", narratorId: "s1" }]);
	expect(task()).toMatchObject({ lastStatus: "failed", lastError: "no model" });
});

test("the next run is skipped while the last one is still going, and its later end still shows", async () => {
	await go();
	work();
	await go();
	expect(sent).toEqual(["s1"]);
	expect(statuses()).toEqual(["running", "skipped"]);
	expect(runs()[1]).toMatchObject({ narratorId: "s1", error: expect.stringContaining("still") });
	expect(task()?.lastStatus).toBe("skipped");

	settleScheduledRun(runs()[0].id, { status: "delivered", result: "x".repeat(5000) });
	expect(runs()[0].result?.length).toBe(4001);
	expect(task()?.lastStatus).toBe("delivered");
});

test("a last run that nothing moves any more is undelivered, and the next one starts", async () => {
	await go();
	await go();
	expect(sent).toEqual(["s1", "s2"]);
	expect(statuses()).toEqual(["undelivered", "running"]);
	// An older run's late result does not replace the news of the newer one.
	settleScheduledRun(runs()[0].id, { status: "delivered", result: "late" });
	expect(statuses()).toEqual(["delivered", "running"]);
	expect(task()?.lastStatus).toBe("running");
});

test("a quiet run ends on the second tick that finds it quiet", async () => {
	await go();
	await tick();
	expect(statuses()).toEqual(["running"]);
	work();
	await tick();
	activeNarrators.delete("s1");
	await tick();
	expect(statuses()).toEqual(["running"]);
	await tick();
	expect(statuses()).toEqual(["undelivered"]);
	expect(runs()[0].error).toBeTruthy();
	expect(task()?.lastStatus).toBe("undelivered");
});

test("a session that waits for work it handed out is not quiet, for a day", async () => {
	await go();
	db.insert(agentMessageTasks)
		.values({
			sourceInboxId: "d",
			senderId: "s1",
			recipientId: "peer",
			text: "part of it",
			createdAt: NOW(),
		})
		.run();
	await tick();
	await tick();
	expect(statuses()).toEqual(["running"]);
	db.update(scheduledTaskRuns)
		.set({ createdAt: new Date(Date.now() - 25 * 3_600_000).toISOString() })
		.where(eq(scheduledTaskRuns.taskId, "t"))
		.run();
	await tick();
	await tick();
	expect(statuses()).toEqual(["undelivered"]);
});
