/** A task for a session that a person chose: it keeps to that session, and waits while it is busy. */
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import {
	narratorMessages,
	narrators,
	scheduledTaskRuns,
	scheduledTasks,
	users,
} from "../../db/schema";
import { eventBus } from "../../lib/event-bus";

const { db, sqlite } = await import("../../db");
const { shutdownDbWorkerPool } = await import("../../lib/db-worker/pool");
const { backgroundOccupancyStore } = await import("../background-occupancy-store");
const { enqueueBufferedMessage, getBufferedMessagesAsync, removeBufferedMessage } =
	await import("../narrator-buffer");
const { activeNarrators } = await import("../narrator-session-state");
const { resumeBufferedMessagesIfIdle } = await import("../narrator-session");
const { isScheduledRunOpen, openScheduledRuns, settleScheduledRun, startScheduledRun } =
	await import("../scheduled-task-runs");
const { scheduledTaskService } = await import("../scheduled-task-service");

const NOW = () => new Date().toISOString();

beforeEach(async () => {
	cleanDb(sqlite);
	backgroundOccupancyStore.resetForTests();
	await backgroundOccupancyStore.start();
	for (const id of ["u", "other"])
		db.insert(users).values({ id, username: id, passwordHash: "x", createdAt: NOW() }).run();
	for (const [id, ownerUserId] of [
		["mine", "u"],
		["mine2", "u"],
		["theirs", "other"],
	] as const)
		db.insert(narrators)
			.values({
				id,
				title: id,
				cwd: "/tmp",
				ownerUserId,
				visibility: "private",
				writeAudience: "owner",
				createdAt: NOW(),
				updatedAt: NOW(),
			})
			.run();
});
afterEach(() => activeNarrators.clear());
afterAll(async () => {
	backgroundOccupancyStore.resetForTests();
	await shutdownDbWorkerPool();
});

const create = (narratorId?: string) =>
	scheduledTaskService.create({
		name: "Standup",
		cronExpr: "0 3 * * *",
		prompt: "Write the standup.",
		locale: "en",
		narratorMode: "existing",
		narratorId,
		createdBy: "u",
	});
const run = (id: string) => scheduledTaskService.runTask(id, { manual: true });
const runs = () => db.select().from(scheduledTaskRuns).orderBy(scheduledTaskRuns.createdAt).all();
const row = () => db.select().from(scheduledTasks).get();
const busy = (id: string) =>
	activeNarrators.set(id, {
		alive: true,
		_loopRunning: true,
		abortController: new AbortController(),
	} as never);

test("only a session the creator can write to, and that is not archived, can be chosen", async () => {
	await expect(create()).rejects.toThrow("Choose a session");
	await expect(create("theirs")).rejects.toThrow("cannot write");
	await expect(create("nowhere")).rejects.toThrow("cannot write");
	db.update(narrators).set({ status: "archived" }).where(eq(narrators.id, "mine2")).run();
	await expect(create("mine2")).rejects.toThrow("archived");
	const task = await create("mine");
	expect(task.reuseNarratorId).toBe("mine");
	// An administrator who edits it does not lend it their own access.
	await expect(scheduledTaskService.update(task.id, { narratorId: "theirs" })).rejects.toThrow(
		"cannot write",
	);
	// Changing something else keeps it, and leaving the mode does not go on using that session.
	expect((await scheduledTaskService.update(task.id, { name: "x" })).reuseNarratorId).toBe("mine");
	expect(
		(await scheduledTaskService.update(task.id, { narratorMode: "reuse" })).reuseNarratorId,
	).toBeNull();
});

test("when the chosen session is gone the task pauses, and takes no other", async () => {
	const { id } = await create("mine");
	db.update(narrators).set({ status: "archived" }).where(eq(narrators.id, "mine")).run();
	await run(id);
	expect(runs()).toMatchObject([{ status: "skipped", narratorId: null }]);
	expect(row()).toMatchObject({ enabled: false, reuseNarratorId: "mine" });
	expect(row()?.lastError).toContain("archived");
	expect(db.select().from(narrators).all()).toHaveLength(3);
	await expect(scheduledTaskService.setEnabled(id, true)).rejects.toThrow("archived");
});

test("a busy session gets the prompt in its queue, and owes nothing before it starts", async () => {
	const { id } = await create("mine");
	busy("mine");
	await run(id);
	expect(await getBufferedMessagesAsync("mine")).toMatchObject([{ text: "Write the standup." }]);
	expect(runs()).toMatchObject([{ status: "running", narratorId: "mine", startedAt: null }]);
	expect(row()?.lastError).toContain("busy");
	expect(await openScheduledRuns("mine")).toEqual([]);

	// Due again: one queued run is enough.
	await run(id);
	expect(runs().map((entry) => entry.status)).toEqual(["running", "skipped"]);
	expect(runs()[1]?.error).toContain("still queued");
	expect(await getBufferedMessagesAsync("mine")).toHaveLength(1);

	startScheduledRun(id, "mine");
	expect(runs()[0]).toMatchObject({ error: null, startedAt: expect.any(String) });
	expect(row()).toMatchObject({ lastStatus: "running", lastError: null });
	expect(await openScheduledRuns("mine")).toMatchObject([{ taskName: "Standup" }]);
});

test("a queued prompt that a person removes ends its run", async () => {
	const { id } = await create("mine");
	busy("mine");
	await run(id);
	const [queued] = await getBufferedMessagesAsync("mine");
	await removeBufferedMessage("mine", queued?.id ?? "");
	activeNarrators.clear();
	await scheduledTaskService.settleQuietRuns();
	await scheduledTaskService.settleQuietRuns();
	expect(runs()).toMatchObject([{ status: "undelivered" }]);
	expect(runs()[0]?.error).toContain("before it started");
});

const queue = () => getBufferedMessagesAsync("mine");
async function queued(): Promise<string> {
	const { id } = await create("mine");
	busy("mine");
	await run(id);
	expect(await queue()).toHaveLength(1);
	return id;
}

test("turning a task off or giving it to another session takes back what is still queued", async () => {
	const id = await queued();
	const ended: unknown[] = [];
	const listen = (event: unknown) => void ended.push(event);
	eventBus.on("scheduled_task:run_ended", listen);
	await scheduledTaskService.setEnabled(id, false);
	expect(await queue()).toEqual([]);
	// It did not run, and nothing went wrong: not a failure that counts towards pausing.
	expect(runs()).toMatchObject([{ status: "skipped", startedAt: null }]);
	expect(row()).toMatchObject({ lastStatus: "skipped", enabled: false });

	await scheduledTaskService.setEnabled(id, true);
	await run(id);
	expect(await queue()).toHaveLength(1);
	await scheduledTaskService.update(id, { narratorId: "mine2" });
	expect(await queue()).toEqual([]);
	expect(runs().map((entry) => entry.status)).toEqual(["skipped", "skipped"]);
	expect(ended).toEqual([]);
	eventBus.off("scheduled_task:run_ended", listen);
});

test("deleting a task takes back what is still queued", async () => {
	const id = await queued();
	await scheduledTaskService.delete(id);
	expect(await queue()).toEqual([]);
});

test("a queued prompt follows an edit of the task, and other edits leave it alone", async () => {
	const id = await queued();
	await scheduledTaskService.update(id, { name: "Renamed" });
	expect(await queue()).toMatchObject([{ text: "Write the standup." }]);
	await scheduledTaskService.update(id, { prompt: "Write it shorter." });
	expect(await queue()).toMatchObject([
		{ text: "Write it shorter.", executionIntent: { scheduledTaskId: id } },
	]);
	expect(runs()).toMatchObject([{ status: "running", startedAt: null }]);
});

test("Run now on a task that is off may wait in the queue", async () => {
	const { id } = await create("mine");
	await scheduledTaskService.setEnabled(id, false);
	busy("mine");
	await run(id);
	expect(await isScheduledRunOpen(id, "mine")).toBe(true);
	expect(await queue()).toHaveLength(1);
});

test("a prompt whose run is over is dropped when its turn comes, and never starts", async () => {
	const id = await queued();
	// Taken back while it could not be removed (someone edits it, or a crash in between).
	settleScheduledRun(runs()[0]?.id ?? "", { status: "skipped", error: "off" });
	expect(await isScheduledRunOpen(id, "mine")).toBe(false);
	activeNarrators.clear();
	db.update(narrators).set({ status: "idle" }).where(eq(narrators.id, "mine")).run();
	await resumeBufferedMessagesIfIdle("mine", "en");
	expect(await queue()).toEqual([]);
	expect(db.select().from(narrators).where(eq(narrators.id, "mine")).get()?.status).toBe("idle");
	expect(db.select().from(narratorMessages).all()).toEqual([]);
	expect(runs()).toMatchObject([{ status: "skipped", startedAt: null }]);
});

test("a run that waits a day behind a person's message ends, and is not held for good", async () => {
	const { id } = await create("mine");
	busy("mine");
	await enqueueBufferedMessage("mine", "Wait for me", undefined, null, "u");
	await run(id);
	activeNarrators.clear();
	await scheduledTaskService.settleQuietRuns();
	await scheduledTaskService.settleQuietRuns();
	expect(runs()).toMatchObject([{ status: "running" }]);
	db.update(scheduledTaskRuns)
		.set({ createdAt: new Date(Date.now() - 25 * 3_600_000).toISOString() })
		.run();
	busy("mine");
	await scheduledTaskService.settleQuietRuns();
	await scheduledTaskService.settleQuietRuns();
	expect(runs()).toMatchObject([{ status: "running" }]);
	activeNarrators.clear();
	await scheduledTaskService.settleQuietRuns();
	await scheduledTaskService.settleQuietRuns();
	expect(runs()).toMatchObject([{ status: "undelivered", startedAt: null }]);
	expect(runs()[0]?.error).toContain("for a day");
	expect(await queue()).toMatchObject([{ text: "Wait for me" }]);
});
