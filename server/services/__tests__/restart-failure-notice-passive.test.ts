/**
 * A server restart settles a leftover background command or Watch as failed. Its notice still
 * reaches the parent's inbox, so the parent reads it on its next run, but it is passive:
 * it never starts a run of an idle parent, live or at the startup re-probe.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { db, sqlite } from "../../db";
import { backgroundTasks, narratorBufferedMessages, narrators } from "../../db/schema";
import { watchTool } from "../../lib/agent/tools/watch";
import type { ToolContext } from "../../lib/agent/types";
import {
	hasWakeEligibleInboxWork,
	wakeQueuedTaskNoticeRecipientsOnStartup,
} from "../agent-runtime/inbox";
import { isPassiveTaskNotice } from "../agent-runtime/mailbox-shared";
import { flushRuntimePublications, runtimePublication } from "../agent-runtime/publication";
import { backgroundTaskService } from "../background-task-service";
import { clearAliasRegistry } from "../subagent-alias";
import {
	resumeWatchObservationsForTests,
	suspendWatchObservationsForShutdown,
} from "../watch-observation";

const PARENT = "restart-notice-parent";
const TARGET = "restart-notice-target";
const LIVE = "restart-notice-live";
const wakes: string[] = [];

runtimePublication.stop();
backgroundTaskService.setBroadcastFnForTests(() => {});

async function notices() {
	await flushRuntimePublications(PARENT);
	return db
		.select()
		.from(narratorBufferedMessages)
		.where(eq(narratorBufferedMessages.narratorId, PARENT))
		.all()
		.map((row) => ({ ...row, metadata: JSON.parse(row.metadataJson ?? "{}") }));
}

function noticeFor(rows: Awaited<ReturnType<typeof notices>>, taskId: string) {
	return rows.find((row) => row.metadata.taskId === taskId);
}

/** What startup does to a recipient with a queued notice: probe it once. */
async function startupProbes(): Promise<string[]> {
	const probed: string[] = [];
	await wakeQueuedTaskNoticeRecipientsOnStartup({
		wake: async (narratorId) => {
			probed.push(narratorId);
			return false;
		},
	});
	return probed;
}

beforeEach(() => {
	resumeWatchObservationsForTests();
	wakes.length = 0;
	runtimePublication.setWake((id) => {
		wakes.push(id);
	});
	const now = new Date().toISOString();
	db.insert(narrators)
		.values({ id: PARENT, variant: "primary", status: "idle", createdAt: now, updatedAt: now })
		.run();
});

afterEach(async () => {
	for (const row of db.select().from(backgroundTasks).all()) {
		if (row.status === "running") await backgroundTaskService.cancel(row.id);
	}
	clearAliasRegistry(PARENT);
	runtimePublication.setWake(undefined);
	cleanDb(sqlite);
	resumeWatchObservationsForTests();
});

/** Watch a background command for text, then restart: missed output cannot be replayed. */
async function interruptedTextWatch(): Promise<string> {
	await backgroundTaskService.createBashTask({
		id: TARGET,
		parentNarratorId: PARENT,
		command: "fixture-command",
	});
	const result = await watchTool.execute({ type: "bash", id: TARGET, pattern: "READY" }, {
		narratorId: PARENT,
		signal: new AbortController().signal,
	} as ToolContext);
	const watchId = (result.metadata as { watchId?: string } | undefined)?.watchId;
	if (!watchId) throw new Error(`No observation registered: ${result.output}`);
	suspendWatchObservationsForShutdown();
	await backgroundTaskService.killAll();
	resumeWatchObservationsForTests();
	clearAliasRegistry(PARENT);
	await backgroundTaskService.recoverStaleTasksAfterRestart();
	return watchId;
}

describe("restart-settled background command notices", () => {
	test("a Watch the restart settled as failed leaves a passive notice that wakes no one", async () => {
		const watchId = await interruptedTextWatch();
		const row = db.select().from(backgroundTasks).where(eq(backgroundTasks.id, watchId)).get();
		expect(row?.status).toBe("failed");
		expect(row?.output).toMatch(/interrupted.*server restart/i);

		const notice = noticeFor(await notices(), watchId);
		// The parent still learns the outcome on its next run.
		expect(notice?.state).toBe("queued");
		expect(notice?.metadata).toMatchObject({ eventKind: "failed", passive: true });
		// But the bounce never starts that run by itself.
		expect(wakes).toEqual([]);
		expect(await hasWakeEligibleInboxWork(PARENT)).toBe(false);
		expect(await startupProbes()).toEqual([]);
	});

	test("an ordinary failure still wakes the parent, even behind a passive notice", async () => {
		const watchId = await interruptedTextWatch();
		expect(noticeFor(await notices(), watchId)?.metadata.passive).toBe(true);
		expect(wakes).toEqual([]);

		await backgroundTaskService.createBashTask({
			id: LIVE,
			parentNarratorId: PARENT,
			command: "fixture-command",
		});
		expect(await backgroundTaskService.markFailed(LIVE, "exit 1", 1)).toBe(true);
		const notice = noticeFor(await notices(), LIVE);
		expect(notice?.metadata.eventKind).toBe("failed");
		expect(notice?.metadata.passive).toBeUndefined();
		expect(wakes).toEqual([PARENT]);
		expect(await hasWakeEligibleInboxWork(PARENT)).toBe(true);
		expect(await startupProbes()).toEqual([PARENT]);
	});
});

describe("isPassiveTaskNotice", () => {
	test("started, cancelled and marked notices are passive; other terminals are not", () => {
		expect(isPassiveTaskNotice({ eventKind: "started" })).toBe(true);
		expect(isPassiveTaskNotice({ eventKind: "cancelled" })).toBe(true);
		expect(isPassiveTaskNotice({ eventKind: "failed", passive: true })).toBe(true);
		expect(isPassiveTaskNotice({ eventKind: "failed" })).toBe(false);
		expect(isPassiveTaskNotice({ eventKind: "completed", passive: false })).toBe(false);
		expect(isPassiveTaskNotice(undefined)).toBe(false);
	});
});
