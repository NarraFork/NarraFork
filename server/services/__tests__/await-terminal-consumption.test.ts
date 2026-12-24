import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { backgroundTasks, narrators } from "../../db/schema";
import type { ToolContext } from "../../lib/agent/types";
import { getNarratorWorkerTestDb } from "./narrator-worker-fixture";

const fixture = getNarratorWorkerTestDb();
const { db, sqlite } = fixture;
await fixture.ready;
afterAll(() => fixture.close());
const realDbModule = { ...(await import("../../db")) };
mock.module("../../db", () => ({ db, sqlite }));
const { eventBus } = await import("../../lib/event-bus");
const { backgroundTaskService } = await import("../background-task-service");
const { getRuntimePublicationService, runtimePublication } =
	await import("../agent-runtime/publication");
const { awaitTool, listRunningAwaits } = await import("../../lib/agent/tools/await");
const parent = "await-receipt-parent";
const taskId = "await-receipt-bash";
const run = {
	producerKind: "bash" as const,
	taskId,
	recipientId: parent,
	logicalRunId: "bash-run-1",
};
beforeEach(async () => {
	const now = new Date().toISOString();
	await db
		.insert(narrators)
		.values([{ id: parent, variant: "primary", type: "primary", createdAt: now, updatedAt: now }]);
	await db.insert(backgroundTasks).values({
		id: taskId,
		type: "bash",
		parentNarratorId: parent,
		status: "completed",
		output: "final needle",
		logicalRunId: run.logicalRunId,
		startedAt: now,
		createdAt: now,
		updatedAt: now,
	});
});
afterEach(() => {
	mock.restore();
	cleanDb(sqlite);
});
afterAll(() => {
	mock.module("../../db", () => realDbModule);
});
const ctx = () => ({ narratorId: parent, signal: new AbortController().signal }) as ToolContext;

function waitForSubscription(eventType: Parameters<typeof eventBus.on>[0]): Promise<void> {
	const subscribed = Promise.withResolvers<void>();
	const subscribe = eventBus.on.bind(eventBus);
	spyOn(eventBus, "on").mockImplementation((type, handler) => {
		subscribe(type, handler);
		if (type === eventType) subscribed.resolve();
	});
	return subscribed.promise;
}

for (const type of ["agent", "bash", "question", "transfer"] as const) {
	test(`retired Await(${type}) never waits, creates a timer or consumes a completion`, async () => {
		const wait = spyOn(backgroundTaskService, "waitForCompletion");
		const text = spyOn(backgroundTaskService, "waitForText");
		const publication = await getRuntimePublicationService();
		const consume = spyOn(publication, "consumeAwaitedTerminal");
		const timer = spyOn(globalThis, "setTimeout");
		const result = await awaitTool.execute({ type, id: taskId, timeout: 600000 }, ctx());
		expect(result.isError).toBe(true);
		expect(result.output).toContain("Await is retired");
		expect(wait).not.toHaveBeenCalled();
		expect(text).not.toHaveBeenCalled();
		expect(consume).not.toHaveBeenCalled();
		expect(timer).not.toHaveBeenCalled();
		expect(listRunningAwaits()).toEqual([]);
	});
}

for (const method of ["completion", "text"] as const) {
	test(`bash ${method} fast path returns a same-row terminal receipt`, async () => {
		const result =
			method === "text"
				? await backgroundTaskService.waitForText(taskId, "needle", 100)
				: await backgroundTaskService.waitForCompletion(taskId, 100);
		expect(result).toMatchObject({
			terminalResultReceived: true,
			publicationRun: run,
			output: "final needle",
		});
	});
	test(`bash ${method} event keeps old result/run even after a continuation`, async () => {
		await db
			.update(backgroundTasks)
			.set({ status: "running", output: null })
			.where(eq(backgroundTasks.id, taskId));
		const row = await backgroundTaskService.getById(taskId);
		const initialRead = Promise.withResolvers<typeof row>();
		spyOn(backgroundTaskService, "getById").mockReturnValueOnce(initialRead.promise);
		const subscribed = waitForSubscription("background_task:completed");
		const waiting =
			method === "text"
				? backgroundTaskService.waitForText(taskId, "needle", 1000)
				: backgroundTaskService.waitForCompletion(taskId, 1000);
		// Worker reads may outlast a fixed sleep; publish only after the actual subscription.
		initialRead.resolve(row);
		await subscribed;
		await db
			.update(backgroundTasks)
			.set({ logicalRunId: "bash-run-2" })
			.where(eq(backgroundTasks.id, taskId));
		eventBus.emit({
			type: "background_task:completed",
			taskId,
			parentNarratorId: parent,
			taskType: "bash",
			output: "old needle",
			publicationRun: run,
		});
		expect(await waiting).toMatchObject({
			publicationRun: run,
			terminalResultReceived: true,
			output: "old needle",
		});
	});
	test(`bash ${method} subscribe recheck binds its terminal row`, async () => {
		const row = await backgroundTaskService.getById(taskId);
		if (!row) throw new Error("Missing seeded task");
		spyOn(backgroundTaskService, "getById")
			.mockResolvedValueOnce({ ...row, status: "running" })
			.mockResolvedValueOnce(row);
		const result =
			method === "text"
				? await backgroundTaskService.waitForText(taskId, "needle", 1000)
				: await backgroundTaskService.waitForCompletion(taskId, 1000);
		expect(result).toMatchObject({ publicationRun: run, terminalResultReceived: true });
	});
}

test("running text match and aborted/deadline waits have no terminal receipt", async () => {
	await db.update(backgroundTasks).set({ status: "running" }).where(eq(backgroundTasks.id, taskId));
	spyOn(backgroundTaskService, "getOutputBuffer").mockReturnValue("needle");
	expect(
		(await backgroundTaskService.waitForText(taskId, "needle", 10)).terminalResultReceived,
	).toBeUndefined();
	expect((await backgroundTaskService.waitForCompletion(taskId, 1)).publicationRun).toBeUndefined();
	const controller = new AbortController();
	controller.abort();
	expect(
		(await backgroundTaskService.waitForCompletion(taskId, 10, controller.signal))
			.terminalResultReceived,
	).toBeUndefined();
});

for (const outcome of ["failed", "timeout", "cancelled"] as const) {
	test(`bash ${outcome} producer event binds the committed run`, async () => {
		db.transaction((tx) => runtimePublication.reserve(run, tx));
		await db
			.update(backgroundTasks)
			.set({ status: "running", output: null })
			.where(eq(backgroundTasks.id, taskId));
		const subscribed = waitForSubscription("background_task:completed");
		const waiting = backgroundTaskService.waitForCompletion(taskId, 1000);
		await subscribed;
		if (outcome === "failed") await backgroundTaskService.markFailed(taskId, "failure");
		else if (outcome === "timeout")
			await backgroundTaskService.markTimedOut(taskId, "execution limit");
		else await backgroundTaskService.markCancelled(taskId);
		expect(await waiting).toMatchObject({
			status: outcome === "timeout" ? "timed_out" : outcome,
			terminalResultReceived: true,
			publicationRun: run,
		});
	});
}

test("bash text wait finds a match split across output chunks", async () => {
	await db
		.update(backgroundTasks)
		.set({ status: "running", output: null })
		.where(eq(backgroundTasks.id, taskId));
	const subscribed = waitForSubscription("background_task:output");
	const waiting = backgroundTaskService.waitForText(taskId, "needle", 1000);
	await subscribed;
	// Each chunk is searched with the end of the previous one, not the whole buffer again.
	for (const chunk of ["x".repeat(4096), "hay nee", "dle tail"])
		eventBus.emit({ type: "background_task:output", taskId, parentNarratorId: parent, chunk });
	expect((await waiting).status).toBe("found");
});
