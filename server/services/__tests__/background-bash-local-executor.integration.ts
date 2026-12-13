/**
 * Local background Bash in local executor sessions, end to end with the real
 * executor built from source.
 *
 * Needs Go, so it is not a `*.test.ts` file: the remote-executor workflow runs it
 * explicitly with
 *   bun test ./server/services/__tests__/background-bash-local-executor.integration.ts
 * on Linux and on its Windows runners (Git Bash there).
 */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../db";
import { backgroundTasks, narrators } from "../../db/schema";
import type { ExecHandle } from "../../lib/agent/execution/backend";
import { localBackend } from "../../lib/agent/execution/registry";
import { LOCAL_EXECUTOR_ENDPOINT_ID } from "../../lib/local-executor/endpoint";
import {
	localExecutorPaths,
	localExecutorSupervisor,
	readProcessRecord,
} from "../../lib/local-executor/supervisor";
import { settings } from "../../lib/settings";
import { backgroundTaskService } from "../background-task-service";
import { sendRpc } from "../device-connection-service";
import { backgroundSessionId } from "../remote-session-exec";

const PARENT = "parent-local-bg";
const windows = process.platform === "win32";
const supervisor = localExecutorSupervisor();

// The test preload turns the local executor off and restores that after every test.
beforeEach(() => {
	settings.workspace.localExecutor = true;
});

beforeAll(() => {
	const now = new Date().toISOString();
	db.insert(narrators)
		.values({ id: PARENT, variant: "primary", status: "idle", createdAt: now, updatedAt: now })
		.run();
});

afterAll(async () => {
	supervisor.stop();
	const record = await readProcessRecord(localExecutorPaths().processFile);
	if (record) {
		try {
			process.kill(record.pid, "SIGTERM");
		} catch {
			// gone
		}
	}
});

async function until(what: string, cond: () => Promise<boolean> | boolean, timeoutMs = 15_000) {
	const deadline = Date.now() + timeoutMs;
	while (!(await cond())) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(50);
	}
}

const row = (id: string) =>
	db.select().from(backgroundTasks).where(eq(backgroundTasks.id, id)).get();

const released = (taskId: string) =>
	sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "session.info", {
		sessionId: backgroundSessionId(taskId),
	}).then(
		() => false,
		() => true,
	);

async function start(taskId: string, command: string, env?: Record<string, string>) {
	await backgroundTaskService.createBashTask({
		id: taskId,
		parentNarratorId: PARENT,
		command,
		backgroundKind: "task",
	});
	const handle = await localBackend.execCommand({
		command,
		cwd: process.cwd(),
		...(env ? { env } : {}),
		backgroundSession: {
			taskId,
			timeoutMs: 60_000,
			bind: (binding) => backgroundTaskService.bindExecutorSession(taskId, binding),
			unbind: () => backgroundTaskService.unbindExecutorSession(taskId),
		},
	});
	let output = "";
	const decoder = new TextDecoder();
	handle.onData((chunk) => {
		output += decoder.decode(chunk, { stream: true });
	});
	return { handle, output: () => output };
}

test(
	"a local background command runs in the executor with its environment and exit code",
	async () => {
		// Only the executor has LANG: the command gets exactly NarraFork's environment,
		// which has none, not the executor's (nor, on Unix, a default filled in for it;
		// Git Bash's login profile sets its own on Windows).
		const lang = process.env.LANG;
		process.env.LANG = "executor-lang";
		try {
			expect((await supervisor.ensure()).status).toBe("ready");
		} finally {
			delete process.env.LANG;
		}
		const executor = await readProcessRecord(localExecutorPaths().processFile);

		const { handle, output } = await start(
			"bash_e2e_run",
			'echo "parent=$PPID"; echo "lang=$LANG."; echo "value=$NF_E2E_VALUE"; exit 7',
			{ NF_E2E_VALUE: "from-narrafork" },
		);
		expect(row("bash_e2e_run")?.executorSessionJson).toMatchObject({
			deviceId: LOCAL_EXECUTOR_ENDPOINT_ID,
			sessionId: backgroundSessionId("bash_e2e_run"),
		});
		expect(await handle.exited).toBe(7);
		await until("the output", () => output().includes("value="));
		// Git Bash's $PPID is an MSYS pid, not the executor's Windows pid.
		if (!windows) expect(output()).toContain(`parent=${executor?.pid}`);
		expect(output()).toContain("value=from-narrafork");
		expect(output()).not.toContain("lang=executor-lang");
		if (!windows) expect(output()).toContain("lang=.");
		if (lang !== undefined) process.env.LANG = lang;

		await handle.afterTerminalCommitted?.();
		await until("the session to be released", () => released("bash_e2e_run"));
	},
	{ timeout: 180_000 },
);

test("stopping a local background command stops it in the executor", async () => {
	const { handle, output } = await start("bash_e2e_kill", "echo started; exec sleep 60");
	await until("the command to start", () => output().includes("started"));
	await handle.kill();
	expect(await handle.exited).not.toBe(0);
	await handle.afterTerminalCommitted?.();
	await until("the session to be released", () => released("bash_e2e_kill"));
});

test("after a NarraFork restart the command is re-attached and finishes", async () => {
	// The earlier tasks were driven here directly, without a collector to record their end.
	db.delete(backgroundTasks).run();
	const { handle, output } = await start("bash_e2e_restart", "echo early; sleep 1; echo late");
	await until("the command to start", () => output().includes("early"));
	// NarraFork goes away: the collector stops reading, the command keeps running.
	(handle as ExecHandle & { detachForShutdown(): void }).detachForShutdown();
	expect(await backgroundTaskService.recoverStaleTasksAfterRestart()).toBe(1);
	await until("the task to finish", () => row("bash_e2e_restart")?.status === "completed");
	expect(row("bash_e2e_restart")?.output).toContain("late");
	await until("the session to be released", () => released("bash_e2e_restart"));
});
