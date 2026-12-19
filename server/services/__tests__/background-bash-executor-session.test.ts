import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { db, sqlite } from "../../db";
import { backgroundTasks, executorSessionCleanups, narrators } from "../../db/schema";
import { localBackend } from "../../lib/agent/execution/registry";
import { detectShell } from "../../lib/agent/shell";
import { eventBus } from "../../lib/event-bus";
import { resetLocalExecutorAvailability } from "../../lib/local-executor/availability";
import { LOCAL_EXECUTOR_ENDPOINT_ID } from "../../lib/local-executor/endpoint";
import { localExecutorSupervisor } from "../../lib/local-executor/supervisor";
import { settings } from "../../lib/settings";
import { backgroundTaskService } from "../background-task-service";
import type { SendRpcOptions } from "../device-connection-service";
import * as deviceConnections from "../device-connection-service";
import { ExecutorBackend } from "../executor-backend";
import { backgroundSessionId } from "../remote-session-exec";

const PARENT = "parent-bg-session";
const DEVICE = "dev-bg";
const now = "2026-01-01T00:00:00.000Z";

interface Call {
	method: string;
	params: Record<string, unknown>;
	options?: SendRpcOptions;
	endpoint?: string;
}
const calls: Call[] = [];
const order: string[] = [];
let attach:
	| {
			stream: NonNullable<SendRpcOptions["onStream"]>;
			end: (result: unknown) => void;
			fail: (e: Error) => void;
	  }
	| undefined;
let attachFailure: Error | undefined;
let heldOpen: ((value: unknown) => void) | undefined;
let holdOpen = false;

const defaultRpc: typeof deviceConnections.sendRpc = (endpoint, method, params, options) => {
	calls.push({ method, params, options, endpoint });
	order.push(method);
	if (method === "session.open" && holdOpen)
		return new Promise((resolve) => {
			heldOpen = resolve;
		});
	if (method === "session.attach") {
		if (attachFailure) return Promise.reject(attachFailure);
		return new Promise((resolve, reject) => {
			attach = { stream: options?.onStream ?? (() => {}), end: resolve, fail: reject };
		});
	}
	return Promise.resolve({});
};
const sendRpc = spyOn(deviceConnections, "sendRpc").mockImplementation(defaultRpc);
let online = true;
const isOnline = spyOn(deviceConnections, "isDeviceOnline").mockImplementation(() => online);
let features = ["session.durable.v1", "session.exec.v1"];
const hasFeature = spyOn(deviceConnections, "hasDeviceProtocolFeature").mockImplementation(
	(_deviceId, feature) => features.includes(feature),
);
const generation = spyOn(deviceConnections, "getDeviceConnectionGeneration").mockImplementation(
	() => 1,
);

const encode = (text: string) => new TextEncoder().encode(text);

async function until(cond: () => boolean) {
	const deadline = Date.now() + 3_000;
	while (!cond()) {
		if (Date.now() > deadline) throw new Error("condition not reached");
		await Bun.sleep(5);
	}
}

function row(id: string) {
	return db.select().from(backgroundTasks).where(eq(backgroundTasks.id, id)).get();
}
function cleanups() {
	return db.select().from(executorSessionCleanups).all();
}

async function runningTask(
	id: string,
	backgroundKind: "task" | "service" = "task",
	timing: { timeoutMs: number; startedAt: string } = {
		timeoutMs: 600_000,
		startedAt: new Date().toISOString(),
	},
) {
	await backgroundTaskService.createBashTask({
		id,
		parentNarratorId: PARENT,
		command: "make build",
		backgroundKind,
	});
	await backgroundTaskService.bindExecutorSession(id, {
		deviceId: DEVICE,
		sessionId: backgroundSessionId(id),
		...timing,
	});
}

beforeEach(() => {
	calls.length = 0;
	order.length = 0;
	attach = undefined;
	attachFailure = undefined;
	heldOpen = undefined;
	holdOpen = false;
	online = true;
	features = ["session.durable.v1", "session.exec.v1"];
	sendRpc.mockImplementation(defaultRpc);
	db.insert(narrators)
		.values({ id: PARENT, variant: "primary", status: "idle", createdAt: now, updatedAt: now })
		.run();
});

afterEach(() => {
	// Going offline ends any cleanup retry a test left scheduled.
	eventBus.emit({ type: "device:status", deviceId: DEVICE, status: "offline" });
	cleanDb(sqlite);
});

afterAll(() => {
	sendRpc.mockRestore();
	isOnline.mockRestore();
	hasFeature.mockRestore();
	generation.mockRestore();
});

describe("local background Bash in sessions of the local executor", () => {
	const supervisor = localExecutorSupervisor();
	let ensure: ReturnType<typeof spyOn<typeof supervisor, "ensure">> | undefined;
	beforeEach(() => {
		settings.workspace.localExecutor = true;
		// Each test answers for itself, not after an earlier one's "unavailable".
		resetLocalExecutorAvailability();
		features = ["session.durable.v1", "session.exec.v1", "session.exec.exact.v1"];
		ensure = spyOn(supervisor, "ensure").mockResolvedValue({
			status: "ready",
			endpointId: LOCAL_EXECUTOR_ENDPOINT_ID,
			started: false,
		});
	});
	afterEach(() => {
		settings.workspace.localExecutor = false;
		ensure?.mockRestore();
		eventBus.emit({
			type: "device:status",
			deviceId: LOCAL_EXECUTOR_ENDPOINT_ID,
			status: "offline",
		});
	});

	function background(taskId: string, log: string[]) {
		return {
			taskId,
			timeoutMs: 600_000,
			bind: async (binding: { deviceId: string }) => {
				log.push(`bind:${binding.deviceId}`);
			},
			unbind: async () => {
				log.push("unbind");
			},
		};
	}

	test("runs in the local executor with this process's shell argv and whole environment", async () => {
		const log: string[] = [];
		const handle = await localBackend.execCommand({
			command: "make build",
			cwd: process.cwd(),
			env: { CI: "1" },
			backgroundSession: background("bash_local", log),
		});
		expect(log).toEqual([`bind:${LOCAL_EXECUTOR_ENDPOINT_ID}`]);
		const open = calls.find((call) => call.method === "session.open");
		expect(open?.endpoint).toBe(LOCAL_EXECUTOR_ENDPOINT_ID);
		expect(open?.params).toMatchObject({
			sessionId: "nf-bash-bash_local",
			kind: "exec",
			command: "make build",
			cmd: [detectShell().path, "-c", "make build"],
			cwd: process.cwd(),
			exactEnv: true,
			timeoutMs: 600_000,
		});
		const env = open?.params.env as Record<string, string>;
		expect(env.CI).toBe("1");
		expect(env.HOME).toBeString();
		expect(open?.params.freshEnv).toBeUndefined();
		expect(open?.options?.requiredFeatures).toContain("session.exec.exact.v1");
		await until(() => attach !== undefined);
		attach?.stream("session.data", encode("built\n"));
		attach?.end({ exitCode: 0, endSeq: 6 });
		expect(await handle.exited).toBe(0);
	});

	test("a session the executor refuses is unbound and the command runs here", async () => {
		sendRpc.mockImplementation((endpoint, method, params, options) =>
			method === "session.open"
				? Promise.reject(new deviceConnections.DeviceRpcError("too many sessions"))
				: defaultRpc(endpoint, method, params, options),
		);
		const log: string[] = [];
		const handle = await localBackend.execCommand({
			command: "exit 3",
			cwd: process.cwd(),
			backgroundSession: background("bash_refused", log),
		});
		expect(log).toEqual([`bind:${LOCAL_EXECUTOR_ENDPOINT_ID}`, "unbind"]);
		expect(await handle.exited).toBe(3);
	});

	test("a start whose answer timed out is reconciled: the running session is used, nothing runs here", async () => {
		sendRpc.mockImplementation((endpoint, method, params, options) => {
			if (method === "session.open") {
				calls.push({ method, params, options, endpoint });
				return Promise.reject(
					new deviceConnections.DeviceRpcTimeoutError("RPC session.open timed out after 120000ms"),
				);
			}
			return defaultRpc(endpoint, method, params, options);
		});
		const log: string[] = [];
		const handle = await localBackend.execCommand({
			command: "echo once >> build.log",
			cwd: process.cwd(),
			backgroundSession: background("bash_slow", log),
		});
		expect(log).toEqual([`bind:${LOCAL_EXECUTOR_ENDPOINT_ID}`]);
		expect(calls.map((call) => call.method)).toEqual([
			"session.open",
			"session.info",
			"session.attach",
		]);
		attach?.end({ exitCode: 0, endSeq: 0 });
		expect(await handle.exited).toBe(0);
		expect(handle.pid).toBeUndefined();
	});

	test("a timed-out start the executor does not report is unknown, not run here", async () => {
		sendRpc.mockImplementation((endpoint, method, params, options) => {
			if (method === "session.open")
				return Promise.reject(
					new deviceConnections.DeviceRpcTimeoutError("RPC session.open timed out after 120000ms"),
				);
			if (method === "session.info")
				return Promise.reject(new deviceConnections.DeviceRpcError("session not found"));
			return defaultRpc(endpoint, method, params, options);
		});
		const log: string[] = [];
		await expect(
			localBackend.execCommand({
				command: "echo once >> build.log",
				cwd: process.cwd(),
				backgroundSession: background("bash_slow_unknown", log),
			}),
		).rejects.toThrow("start was not confirmed");
		expect(log).toEqual([`bind:${LOCAL_EXECUTOR_ENDPOINT_ID}`]);
		// The stop is delivered at once, not left for the next reconnect: an executor
		// still starting the command stops it as soon as it runs.
		await until(() =>
			calls.some(
				(call) =>
					call.method === "session.kill" &&
					call.endpoint === LOCAL_EXECUTOR_ENDPOINT_ID &&
					call.params.sessionId === "nf-bash-bash_slow_unknown" &&
					call.params.release === true,
			),
		);
		await until(() => cleanups().length === 0);
	});

	test("a session whose start is unknown keeps its stop intent and does not run here", async () => {
		sendRpc.mockImplementation((endpoint, method, params, options) => {
			if (method === "session.open") {
				const lost = new Error("connection changed");
				lost.name = "DeviceConnectionChangedError";
				return Promise.reject(lost);
			}
			if (method === "session.info") return Promise.reject(new Error("internal error"));
			return defaultRpc(endpoint, method, params, options);
		});
		const log: string[] = [];
		await expect(
			localBackend.execCommand({
				command: "rm -rf build",
				cwd: process.cwd(),
				backgroundSession: background("bash_unknown", log),
			}),
		).rejects.toThrow("start was not confirmed");
		expect(log).toEqual([`bind:${LOCAL_EXECUTOR_ENDPOINT_ID}`]);
		// The stop is delivered at once, not left for the next reconnect: an executor
		// still starting the command stops it as soon as it runs.
		await until(() =>
			calls.some(
				(call) =>
					call.method === "session.kill" &&
					call.endpoint === LOCAL_EXECUTOR_ENDPOINT_ID &&
					call.params.sessionId === "nf-bash-bash_unknown" &&
					call.params.release === true,
			),
		);
		await until(() => cleanups().length === 0);
	});

	test("an executor that cannot run the exact argv and environment is not used", async () => {
		features = ["session.durable.v1", "session.exec.v1"];
		const log: string[] = [];
		const handle = await localBackend.execCommand({
			command: "exit 4",
			cwd: process.cwd(),
			backgroundSession: background("bash_older", log),
		});
		expect(await handle.exited).toBe(4);
		expect(log).toEqual([]);
		expect(calls).toEqual([]);
	});

	test("without a ready local executor nothing is bound", async () => {
		ensure?.mockResolvedValue({ status: "unavailable", reason: "Go is not installed" });
		const log: string[] = [];
		const handle = await localBackend.execCommand({
			command: "true",
			cwd: process.cwd(),
			backgroundSession: background("bash_plain", log),
		});
		expect(await handle.exited).toBe(0);
		expect(log).toEqual([]);
		expect(calls).toEqual([]);
	});

	test("after a restart a local command is re-attached through the local executor", async () => {
		await backgroundTaskService.createBashTask({
			id: "bash_local_live",
			parentNarratorId: PARENT,
			command: "make build",
			backgroundKind: "task",
		});
		await backgroundTaskService.bindExecutorSession("bash_local_live", {
			deviceId: LOCAL_EXECUTOR_ENDPOINT_ID,
			sessionId: backgroundSessionId("bash_local_live"),
			timeoutMs: 600_000,
			startedAt: new Date().toISOString(),
		});
		expect(await backgroundTaskService.recoverStaleTasksAfterRestart()).toBe(1);
		await until(() => attach !== undefined);
		expect(calls.find((call) => call.method === "session.attach")?.endpoint).toBe(
			LOCAL_EXECUTOR_ENDPOINT_ID,
		);
		attach?.stream("session.data", encode("done\n"));
		attach?.end({ exitCode: 0, endSeq: 5 });
		await until(() => row("bash_local_live")?.status === "completed");
	});
});

describe("remote background Bash on durable executor sessions", () => {
	test("the session is bound to the task before it is opened, with the task's deadline", async () => {
		const backend = new ExecutorBackend(DEVICE, { connectionGeneration: 1 });
		const bound: unknown[] = [];
		const handle = await backend.execCommand({
			command: "make build",
			cwd: "/work",
			env: { CI: "1" },
			backgroundSession: {
				taskId: "bash_1",
				timeoutMs: 600_000,
				bind: async (binding) => {
					order.push("bind");
					bound.push(binding);
				},
			},
		});
		expect(order.slice(0, 2)).toEqual(["bind", "session.open"]);
		expect(bound).toMatchObject([
			{ deviceId: DEVICE, sessionId: "nf-bash-bash_1", timeoutMs: 600_000 },
		]);
		const open = calls.find((call) => call.method === "session.open");
		expect(open?.params).toEqual({
			sessionId: "nf-bash-bash_1",
			kind: "exec",
			command: "make build",
			cwd: "/work",
			env: { CI: "1" },
			timeoutMs: 600_000,
			reportStarting: true,
		});
		expect(open?.options?.requiredFeatures).toEqual(["session.durable.v1", "session.exec.v1"]);

		const chunks: string[] = [];
		handle.onData((chunk) => chunks.push(new TextDecoder().decode(chunk)));
		await until(() => attach !== undefined);
		attach?.stream("session.data", encode("compiling\n"));
		attach?.end({ exitCode: 0, endSeq: 10 });
		expect(await handle.exited).toBe(0);
		expect(chunks.join("")).toBe("compiling\n");
		expect(handle.outputIncomplete?.()).toBe(false);
	});

	test("an executor without exec sessions keeps the request-bound exec.start", async () => {
		features = ["session.durable.v1"];
		const backend = new ExecutorBackend(DEVICE, { connectionGeneration: 1 });
		const handle = await backend.execCommand({
			command: "true",
			cwd: "/work",
			backgroundSession: {
				taskId: "bash_2",
				bind: async () => {
					throw new Error("must not bind");
				},
			},
		});
		await handle.exited;
		expect(calls.map((call) => call.method)).toEqual(["exec.start"]);
	});

	test("after a restart the command is re-attached, completed from the executor, then released", async () => {
		await runningTask("bash_live");
		expect(await backgroundTaskService.recoverStaleTasksAfterRestart()).toBe(1);
		await until(() => attach !== undefined);
		expect(calls.find((call) => call.method === "session.attach")?.params).toEqual({
			sessionId: "nf-bash-bash_live",
			since: 0,
		});
		expect(row("bash_live")?.status).toBe("running");
		// Everything the executor retained is replayed, including output from before the restart.
		attach?.stream("session.data", encode("step 1\nstep 2\n"));
		attach?.end({ exitCode: 0, endSeq: 14 });
		await until(() => row("bash_live")?.status === "completed");
		expect(row("bash_live")?.output).toContain("step 1\nstep 2");
		// Released only once the result is persisted.
		await until(() => calls.some((call) => call.method === "session.kill"));
		expect(calls.find((call) => call.method === "session.kill")?.params).toEqual({
			sessionId: "nf-bash-bash_live",
			release: true,
		});
		await until(() => cleanups().length === 0);
	});

	test("a held narrator's protected command is still re-attached", async () => {
		await runningTask("bash_held");
		expect(await backgroundTaskService.recoverStaleTasksAfterRestart(new Set(["bash_held"]))).toBe(
			1,
		);
		await until(() => attach !== undefined);
		expect(row("bash_held")?.status).toBe("running");
		attach?.end({ exitCode: 0, endSeq: 0 });
		await until(() => row("bash_held")?.status === "completed");
	});

	test("a command lost to an executor restart fails with its recorded output and the reason", async () => {
		await runningTask("bash_crashed");
		await backgroundTaskService.recoverStaleTasksAfterRestart();
		await until(() => attach !== undefined);
		attach?.stream("session.data", encode("migrating 3/10\n"));
		attach?.end({ exitCode: -1, endSeq: 15, lost: true });
		await until(() => row("bash_crashed")?.status === "failed");
		expect(row("bash_crashed")?.output).toContain("migrating 3/10");
		expect(row("bash_crashed")?.output).toContain("its executor restarted while it was running");
	});

	test("an exit restored with incomplete output completes, marked incomplete", async () => {
		await runningTask("bash_partial");
		await backgroundTaskService.recoverStaleTasksAfterRestart();
		await until(() => attach !== undefined);
		attach?.stream("session.data", encode("first part\n"));
		attach?.end({ exitCode: 0, endSeq: 11, outputIncomplete: true });
		await until(() => row("bash_partial")?.status === "completed");
		expect(row("bash_partial")?.output).toContain("first part");
		expect(row("bash_partial")?.output).toContain("could not record all of this output");
		expect(row("bash_partial")?.output).toContain("Output is incomplete");
	});

	test("a session the executor no longer has fails the task with the reason", async () => {
		await runningTask("bash_lost", "service");
		attachFailure = new Error("session not found");
		await backgroundTaskService.recoverStaleTasksAfterRestart();
		await until(() => row("bash_lost")?.status === "failed");
		expect(row("bash_lost")?.output).toContain(
			"the device no longer has this command's session: session not found",
		);
	});

	test("cancelling while the device is away keeps a durable stop until the device confirms it", async () => {
		await runningTask("bash_away");
		online = false;
		await backgroundTaskService.recoverStaleTasksAfterRestart();
		expect(calls).toEqual([]);
		expect(await backgroundTaskService.cancel("bash_away")).toBe(true);
		await until(() => row("bash_away")?.status === "cancelled");
		expect(cleanups()).toMatchObject([{ deviceId: DEVICE, sessionId: "nf-bash-bash_away" }]);
		online = true;
		eventBus.emit({ type: "device:status", deviceId: DEVICE, status: "online" });
		await until(() => cleanups().length === 0);
		expect(
			calls.filter((call) => call.method === "session.kill").map((call) => call.params),
		).toEqual([{ sessionId: "nf-bash-bash_away", release: true }]);
	});

	test("a command that finished on time is completed even when the restart comes after its deadline", async () => {
		await runningTask("bash_late", "task", {
			timeoutMs: 60_000,
			startedAt: new Date(Date.now() - 90_000).toISOString(),
		});
		await backgroundTaskService.recoverStaleTasksAfterRestart();
		await until(() => attach !== undefined);
		attach?.stream("session.data", encode("build ok\n"));
		attach?.end({ exitCode: 0, endSeq: 9 });
		await until(() => row("bash_late")?.status === "completed");
		expect(row("bash_late")?.output).toContain("build ok");
		expect(calls.filter((call) => call.method === "session.kill")).toEqual([
			expect.objectContaining({ params: { sessionId: "nf-bash-bash_late", release: true } }),
		]);
	});

	test("the executor's deadline verdict times the task out with its output", async () => {
		await runningTask("bash_deadline");
		await backgroundTaskService.recoverStaleTasksAfterRestart();
		await until(() => attach !== undefined);
		attach?.stream("session.data", encode("still going\n"));
		attach?.end({ exitCode: 137, endSeq: 12, timedOut: true });
		await until(() => row("bash_deadline")?.status === "timeout");
		expect(row("bash_deadline")?.output).toContain("still going");
		expect(row("bash_deadline")?.output).toContain("Background command timed out");
	});

	test("a stop is sent only once the open has an answer", async () => {
		holdOpen = true;
		const { RemoteSessionExecHandle } = await import("../remote-session-exec");
		const handle = new RemoteSessionExecHandle(
			{ deviceId: DEVICE, sessionId: "nf-bash-bash_race", startedAt: now },
			{ open: { kind: "exec", command: "make build", cwd: "/work" } },
		);
		await until(() => heldOpen !== undefined);
		const killed = handle.kill();
		await until(() => cleanups().length === 1);
		// The open is still in flight: an executor that has not seen it would answer
		// "not found" and the stop would be dropped.
		await Bun.sleep(20);
		expect(calls.some((call) => call.method === "session.kill")).toBe(false);
		heldOpen?.({});
		await killed;
		await until(() => calls.some((call) => call.method === "session.kill"));
		await until(() => cleanups().length === 0);
	});

	// Last: shutting down stops Bash admission for the rest of this process.
	test("shutting this server down detaches the command instead of stopping it", async () => {
		await runningTask("bash_shutdown", "service");
		await backgroundTaskService.recoverStaleTasksAfterRestart();
		await until(() => attach !== undefined);
		backgroundTaskService.stopBashCollectors();
		await Bun.sleep(30);
		expect(calls.some((call) => call.method === "session.kill")).toBe(false);
		expect(cleanups()).toEqual([]);
		expect(row("bash_shutdown")?.status).toBe("running");
		await backgroundTaskService.drainBashCollectors({ deadlineAt: Date.now() + 1_000 });
	});
});
