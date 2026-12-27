/** Tasks that stop by themselves: once, a number of times, or until a day. */
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { cleanDb } from "../../../tests/setup";
import { scheduledTaskRuns, scheduledTasks, users } from "../../db/schema";
import { createScheduledTaskSchema, updateScheduledTaskSchema } from "../../lib/validators";

const { db, sqlite } = await import("../../db");
const { shutdownDbWorkerPool } = await import("../../lib/db-worker/pool");
const { scheduledTaskService } = await import("../scheduled-task-service");

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
let launched = 0;

beforeEach(() => {
	cleanDb(sqlite);
	db.insert(users)
		.values({ id: "u", username: "u", passwordHash: "x", createdAt: ago(0) })
		.run();
	launched = 0;
	spyOn(scheduledTaskService, "launchNarrator").mockImplementation(async () => {
		launched++;
		return { status: "skipped", narratorId: null, error: "busy" };
	});
});
afterEach(() => mock.restore());
afterAll(() => shutdownDbWorkerPool());

const create = (fields: { cronExpr?: string; runsLeft?: number; endsOn?: string }) =>
	scheduledTaskService.create({
		name: "t",
		cronExpr: "0 3 * * *",
		prompt: "p",
		locale: "en",
		createdBy: "u",
		...fields,
	});
const row = () => db.select().from(scheduledTasks).get();
async function comeDue(id: string, late = 1000) {
	db.update(scheduledTasks)
		.set({ nextRunAt: ago(late) })
		.run();
	await scheduledTaskService.runTask(id);
}

test("a skipped time uses one up, Run now does not, and after the last one the task has ended", async () => {
	const { id } = await create({ runsLeft: 2 });
	await scheduledTaskService.runTask(id, { manual: true });
	expect(row()?.runsLeft).toBe(2);
	await comeDue(id);
	expect(row()).toMatchObject({ runsLeft: 1, enabled: true, nextRunAt: expect.any(String) });
	await comeDue(id);
	expect(launched).toBe(3);
	expect(row()).toMatchObject({ runsLeft: 0, enabled: false, nextRunAt: null });

	// It stays ended until what decides its runs changes.
	await expect(scheduledTaskService.setEnabled(id, true)).rejects.toThrow("has ended");
	expect(await scheduledTaskService.update(id, { name: "renamed" })).toMatchObject({ runsLeft: 0 });
	expect(await scheduledTaskService.update(id, { runsLeft: 4, enabled: true })).toMatchObject({
		runsLeft: 4,
		enabled: true,
		nextRunAt: expect.any(String),
	});
});

test("two claims of one due time use up one run", async () => {
	const { id } = await create({ runsLeft: 5 });
	db.update(scheduledTasks)
		.set({ nextRunAt: ago(1000) })
		.run();
	await Promise.all([scheduledTaskService.runTask(id), scheduledTaskService.runTask(id)]);
	expect(launched).toBe(1);
	expect(row()?.runsLeft).toBe(4);
});

test("a task that runs once ends at its time; a new time starts it again", async () => {
	const { id, runsLeft } = await create({ cronExpr: "2099-01-03T07:00:00" });
	expect(runsLeft).toBe(1);
	db.update(scheduledTasks).set({ cronExpr: "2020-01-03T07:00:00" }).run();
	await comeDue(id);
	expect(launched).toBe(1);
	expect(row()).toMatchObject({ runsLeft: 0, enabled: false });
	expect(
		await scheduledTaskService.update(id, { cronExpr: "2099-02-03T07:00:00", enabled: true }),
	).toMatchObject({ runsLeft: 1, enabled: true });
	// Back to a pattern: no limit is left over.
	expect(await scheduledTaskService.update(id, { cronExpr: "0 3 * * *" })).toMatchObject({
		runsLeft: null,
		enabled: true,
	});
});

test("one time missed while the server was down is recorded, not run late", async () => {
	const { id } = await create({ cronExpr: "2099-01-03T07:00:00" });
	db.update(scheduledTasks)
		.set({ cronExpr: "2020-01-03T07:00:00", nextRunAt: ago(3_600_000) })
		.run();
	await scheduledTaskService.recoverOnStartup();
	expect((await scheduledTaskService.listDue()).map((task) => task.id)).toEqual([id]);
	await scheduledTaskService.runTask(id);
	expect(launched).toBe(0);
	expect(row()).toMatchObject({ enabled: false, runsLeft: 0, lastStatus: "skipped" });
	expect(db.select().from(scheduledTaskRuns).get()?.error).toContain("missed");
});

test("a last day that passed while the server was down ends the task at startup", async () => {
	await create({ endsOn: "2099-01-01" });
	db.update(scheduledTasks).set({ endsOn: "2020-01-01" }).run();
	await scheduledTaskService.recoverOnStartup();
	expect(row()).toMatchObject({ enabled: false, runsLeft: 0, nextRunAt: null });
	expect(await scheduledTaskService.listDue()).toEqual([]);
});

test("a limit that leaves no run is refused, as are values that are not limits", async () => {
	await expect(create({ endsOn: "2020-01-01" })).rejects.toThrow("last day");
	await expect(create({ cronExpr: "2020-01-01T07:00:00" })).rejects.toThrow("already passed");
	const base = { name: "t", cronExpr: "0 3 * * *", prompt: "p" };
	const ok = (fields: object) =>
		createScheduledTaskSchema.safeParse({ ...base, ...fields }).success;
	expect(ok({ runsLeft: 3, endsOn: "2099-01-31" })).toBe(true);
	expect(ok({ cronExpr: "2099-01-31T07:00:00", timezone: "Asia/Shanghai" })).toBe(true);
	expect([ok({ runsLeft: 0 }), ok({ endsOn: "2099-02-31" }), ok({ endsOn: "soon" })]).toEqual([
		false,
		false,
		false,
	]);
	expect(updateScheduledTaskSchema.safeParse({ runsLeft: null, endsOn: null }).success).toBe(true);
});
