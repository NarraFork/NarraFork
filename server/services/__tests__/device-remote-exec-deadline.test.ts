import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { ExecParams } from "../../lib/agent/execution/backend";
import { settings } from "../../lib/settings";
import type { SendRpcOptions } from "../device-connection-service";
import * as deviceConnections from "../device-connection-service";
import {
	ExecutorBackend,
	REMOTE_EXEC_DEADLINE_GRACE_MS,
	remoteExecDeadlineMs,
} from "../executor-backend";

const DEVICE = "dev-exec-deadline";
const MAX_TIMER_MS = 2_147_483_647;

interface Call {
	method: string;
	params: Record<string, unknown>;
	options?: SendRpcOptions;
}
const calls: Call[] = [];
const sendRpc = spyOn(deviceConnections, "sendRpc").mockImplementation(
	async (_endpoint, method, params, options) => {
		calls.push({ method, params: params as Record<string, unknown>, options });
		return { exitCode: 0 };
	},
);
// No durable sessions: background commands take the one-shot exec.start path too.
const hasFeature = spyOn(deviceConnections, "hasDeviceProtocolFeature").mockImplementation(
	() => false,
);
const generation = spyOn(deviceConnections, "getDeviceConnectionGeneration").mockImplementation(
	() => 1,
);

const originalRpcTimeoutMs = settings.devices?.rpcTimeoutMs;

beforeEach(() => {
	calls.length = 0;
	// Absent settings fall back to the same 120s default.
	if (settings.devices) settings.devices.rpcTimeoutMs = 120_000;
});
afterEach(() => {
	if (settings.devices && originalRpcTimeoutMs !== undefined)
		settings.devices.rpcTimeoutMs = originalRpcTimeoutMs;
});
afterAll(() => {
	sendRpc.mockRestore();
	hasFeature.mockRestore();
	generation.mockRestore();
});

const base: ExecParams = { command: "sleep 135", cwd: "/work" };
const background = (timeoutMs?: number): ExecParams => ({
	...base,
	backgroundSession: {
		taskId: "bash_deadline",
		...(timeoutMs !== undefined ? { timeoutMs } : {}),
		bind: async () => {
			throw new Error("must not bind without durable sessions");
		},
	},
});

describe("remoteExecDeadlineMs", () => {
	test("a call without a budget keeps devices.rpcTimeoutMs", () => {
		expect(remoteExecDeadlineMs(base, 120_000)).toBe(120_000);
		expect(remoteExecDeadlineMs(base, 30_000)).toBe(30_000);
	});

	test("a foreground budget past rpcTimeoutMs extends the executor deadline", () => {
		expect(remoteExecDeadlineMs({ ...base, timeoutMs: 200_000 }, 120_000)).toBe(
			200_000 + REMOTE_EXEC_DEADLINE_GRACE_MS,
		);
	});

	test("a short foreground budget never drops below rpcTimeoutMs", () => {
		// The Bash tool kills the command at its own deadline; the executor's is only a backstop.
		expect(remoteExecDeadlineMs({ ...base, timeoutMs: 5_000 }, 120_000)).toBe(120_000);
	});

	test("a background budget is used when the executor has no durable sessions", () => {
		expect(remoteExecDeadlineMs(background(5 * 60 * 60 * 1000), 120_000)).toBe(
			5 * 60 * 60 * 1000 + REMOTE_EXEC_DEADLINE_GRACE_MS,
		);
	});

	test("an unlimited background command gets the longest deadline a timer can hold", () => {
		const deadline = remoteExecDeadlineMs(background(), 120_000);
		expect(deadline).toBeGreaterThan(24 * 24 * 60 * 60 * 1000);
		expect(deadline + 10_000).toBeLessThanOrEqual(MAX_TIMER_MS);
	});

	test("an invalid rpcTimeoutMs falls back to 120s", () => {
		expect(remoteExecDeadlineMs(base, undefined)).toBe(120_000);
		expect(remoteExecDeadlineMs(base, Number.NaN)).toBe(120_000);
		expect(remoteExecDeadlineMs(base, -1)).toBe(120_000);
	});
});

describe("ExecutorBackend exec.start deadlines", () => {
	const backend = () => new ExecutorBackend(DEVICE, { connectionGeneration: 1 });

	test("a foreground command's timeout reaches the executor and the RPC deadline", async () => {
		const handle = await backend().execCommand({ ...base, timeoutMs: 200_000 });
		expect(await handle.exited).toBe(0);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.method).toBe("exec.start");
		const executorDeadline = 200_000 + REMOTE_EXEC_DEADLINE_GRACE_MS;
		expect(calls[0]?.params.timeoutMs).toBe(executorDeadline);
		// The RPC outlives the executor's deadline, so the executor reports its own timeout.
		expect(calls[0]?.options?.timeoutMs).toBe(executorDeadline + 10_000);
	});

	test("a foreground command without a budget keeps rpcTimeoutMs", async () => {
		await (
			await backend().execCommand(base)
		).exited;
		expect(calls[0]?.params.timeoutMs).toBe(120_000);
		expect(calls[0]?.options?.timeoutMs).toBe(130_000);
	});

	test("a background command on an executor without sessions keeps its own budget", async () => {
		await (
			await backend().execCommand(background(600_000))
		).exited;
		expect(calls.map((call) => call.method)).toEqual(["exec.start"]);
		expect(calls[0]?.params.timeoutMs).toBe(600_000 + REMOTE_EXEC_DEADLINE_GRACE_MS);
	});

	test("an unlimited background command is not cut at rpcTimeoutMs", async () => {
		await (
			await backend().execCommand(background())
		).exited;
		expect(calls[0]?.params.timeoutMs).toBe(MAX_TIMER_MS - 10_000);
		expect(calls[0]?.options?.timeoutMs).toBe(MAX_TIMER_MS);
	});
});
