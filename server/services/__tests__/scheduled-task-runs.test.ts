/**
 * A run stays open until its session answers or stops. One task has one open run at a time, and a
 * run whose session went quiet without an end (a crash, a deleted session) is ended by the tick.
 */
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import {
	agentMessageTasks,
	narrators,
	scheduledTaskRuns,
	scheduledTasks,
	users,
} from "../../db/schema";
import { eventBus } from "../../lib/event-bus";

// The isolated file database, which the read workers share.
const { db, sqlite } = await import("../../db");
const { scheduledTaskService } = await import("../scheduled-task-service");
const { openScheduledRuns, pausesTask, scheduledRunContext, settleScheduledRun } =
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
	db.insert(users)
		.values(
			["u", "admin"].map((id) => ({
				id,
				username: id,
				passwordHash: "x",
				role: id === "admin" ? ("admin" as const) : ("user" as const),
				createdAt: NOW(),
			})),
		)
		.run();
	db.insert(scheduledTasks)
		.values({
			id: "t",
			name: "Daily digest",
			cronExpr: "0 3 * * *",
			prompt: "<b>sum up</b> the news",
			createdBy: "u",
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

const end = (status: "failed" | "undelivered") =>
	settleScheduledRun(runs().at(-1)?.id as string, { status, error: "stuck" });

test("five bad runs in a row pause the task; turning it on again gives it five more", async () => {
	const ended: boolean[] = [];
	const listen = (event: { paused: boolean }) => ended.push(event.paused);
	eventBus.on("scheduled_task:run_ended", listen);
	// A result in between starts the count again.
	await go();
	end("failed");
	await go();
	settleScheduledRun(runs()[1].id, { status: "delivered", result: "ok" });
	for (let i = 0; i < 5; i++) {
		expect(task()?.enabled).toBe(true);
		await Bun.sleep(2);
		await go();
		end(i % 2 ? "failed" : "undelivered");
	}
	expect(task()).toMatchObject({
		enabled: false,
		nextRunAt: null,
		lastError: "Paused after 5 runs in a row without a result. stuck",
	});
	expect(runs().at(-1)?.error).toBe("stuck");
	expect(ended).toEqual([false, false, false, false, false, false, true]);
	eventBus.off("scheduled_task:run_ended", listen);

	expect(await scheduledTaskService.setEnabled("t", true)).toMatchObject({
		enabled: true,
		lastError: null,
	});
	await go();
	end("failed");
	expect(task()?.enabled).toBe(true);
	expect([0, 4, 5, 6, 9, 10].filter(pausesTask)).toEqual([5, 10]);
});

test("a due task whose creator is gone is paused, and belongs to who turns it on again", async () => {
	db.update(scheduledTasks).set({ createdBy: null, nextRunAt: "2020-01-01T00:00:00.000Z" }).run();
	await scheduledTaskService.runTask("t");
	expect(sent).toEqual([]);
	expect(task()).toMatchObject({ enabled: false, nextRunAt: null, lastStatus: "skipped" });
	expect(statuses()).toEqual(["skipped"]);
	await scheduledTaskService.setEnabled("t", true, { actorUserId: "admin" });
	expect(task()).toMatchObject({ enabled: true, createdBy: "admin", lastError: null });
	// Turning on a task that has a creator does not change whose it is.
	await scheduledTaskService.setEnabled("t", false, { actorUserId: "u" });
	await scheduledTaskService.setEnabled("t", true, { actorUserId: "u" });
	expect(task()?.createdBy).toBe("admin");
});

test("a task whose project is gone is paused at once: trying again would not help", async () => {
	mock.restore();
	db.update(scheduledTasks).set({ runContext: "project", projectId: null }).run();
	await go();
	expect(task()).toMatchObject({
		enabled: false,
		nextRunAt: null,
		lastStatus: "skipped",
		lastError: expect.stringContaining("It has no project"),
	});
});
