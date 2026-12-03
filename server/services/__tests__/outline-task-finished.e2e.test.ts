/** Finishing a task notifies its creator through outline:committed and SQLite injection
 * delivery. No Agent call or model run is needed for this notification. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { readTestMessageContent } from "../../../tests/setup";
import { db, sqlite } from "../../db";
import { narratorMessageRefs, narratorMessages } from "../../db/schema";
import { type InjectionScheduler, setInjectionScheduler } from "../narrator-injection";
import { ensureSessionSpace } from "../outline/spaces";
import {
	deliverOutlineTaskFinished,
	OUTLINE_TASK_FINISHED_SOURCE,
	settleOutlineTaskFinishedForTests,
	startOutlineTaskFinishedNotices,
} from "../outline/task-finished";
import { enableOutlineForTests, rootSession, user, write } from "./outline-delegation.fixture";

enableOutlineForTests();

let wakes: string[] = [];
let previous: InjectionScheduler | null = null;

beforeEach(() => {
	startOutlineTaskFinishedNotices();
	wakes = [];
	previous = setInjectionScheduler({
		requestSoftStop: () => false,
		wakeIfIdle: async (narratorId) => {
			wakes.push(narratorId);
			return { started: false };
		},
	});
});

afterEach(() => {
	setInjectionScheduler(previous);
});

async function notices(narratorId: string) {
	const rows = await db
		.select({ id: narratorMessages.id })
		.from(narratorMessageRefs)
		.innerJoin(narratorMessages, eq(narratorMessages.id, narratorMessageRefs.messageId))
		.where(eq(narratorMessageRefs.narratorId, narratorId));
	return rows.flatMap((row) =>
		readTestMessageContent(sqlite, row.id)
			.filter((b) => b.type === "system_injection" && b.source === OUTLINE_TASK_FINISHED_SOURCE)
			.map((b) => ({ id: row.id, text: String(b.modelText) })),
	);
}

describe("Outline task completion notices", () => {
	test("when another session finishes the task, only the creating session is told, once", async () => {
		const owner = await user();
		const root = await rootSession(owner, { title: "Worker" });
		const planner = await rootSession(owner, { title: "Planner" });
		// The planner sets the task; the worker takes it up.
		const space = await ensureSessionSpace(root);
		const seeded = await write(space.id, planner, owner, [
			{ op: "insert", tempId: "page", parent: null, content: "Auth work" },
			{
				op: "insert",
				parent: { tempId: "page" },
				content: "Fix the refresh race",
				task: { status: "todo" },
			},
		]);
		const task = seeded.results[1];
		if (!task) throw new Error("seed");
		await write(space.id, root, owner, [
			{ op: "setTask", block: { id: task.blockId }, task: { status: "doing" } },
		]);
		// Claiming is not finishing: nobody is told yet.
		await settleOutlineTaskFinishedForTests();
		expect(await notices(planner)).toEqual([]);

		const done = await write(space.id, root, owner, [
			{ op: "setTask", block: { id: task.blockId }, task: { status: "done" } },
		]);
		await settleOutlineTaskFinishedForTests();
		const [note, ...rest] = await notices(planner);
		expect(rest).toEqual([]);
		expect(note?.text).toContain(
			`- \`${task.address}\` Fix the refresh race: ticked done by session "Worker"`,
		);
		expect(wakes).toEqual([planner]);
		expect(await notices(root)).toEqual([]);

		// The same commit delivered again (a retry): one row still, no second wake.
		const commit = done.commit;
		if (!commit) throw new Error("no commit");
		await deliverOutlineTaskFinished({
			spaceId: done.spaceId,
			commitId: commit.id,
			seq: commit.seq,
			actorKind: "agent",
			actorId: root,
		});
		expect(await notices(planner)).toHaveLength(1);
		expect(wakes).toEqual([planner]);
	});

	test("a session finishing its own task tells nobody", async () => {
		const owner = await user();
		const root = await rootSession(owner);
		const space = await ensureSessionSpace(root);
		const seeded = await write(space.id, root, owner, [
			{ op: "insert", tempId: "page", parent: null, content: "Work" },
			{ op: "insert", parent: { tempId: "page" }, content: "Own task", task: { status: "todo" } },
		]);
		const task = seeded.results[1];
		if (!task) throw new Error("seed");

		await write(space.id, root, owner, [
			{ op: "setTask", block: { id: task.blockId }, task: { status: "done" } },
		]);
		await settleOutlineTaskFinishedForTests();
		expect(await notices(root)).toEqual([]);
		expect(wakes).toEqual([]);
	});
});
