import { afterAll, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { settings } from "../../settings";

let ready = false;
let answer: { status: "ready" } | { status: "unavailable"; reason: string } | "pending" = {
	status: "unavailable",
	reason: "no Go",
};
let ensured = 0;
let predatesIsReady = false;
mock.module("../supervisor", () => ({
	localExecutorSupervisor: () => ({
		...(predatesIsReady ? {} : { isReady: () => ready }),
		ensure: () => {
			ensured++;
			return answer === "pending" ? new Promise(() => {}) : Promise.resolve(answer);
		},
		hasFeature: () => true,
	}),
}));
const { LOCAL_EXECUTOR_RETRY_AFTER_MS, localExecutorAvailability, resetLocalExecutorAvailability } =
	await import("../availability");

const previousWorkspace = settings.workspace;
afterAll(() => {
	settings.workspace = previousWorkspace;
	mock.restore();
});

beforeEach(() => {
	settings.workspace = { ...previousWorkspace, localExecutor: true };
	ready = false;
	answer = { status: "unavailable", reason: "no Go" };
	ensured = 0;
	predatesIsReady = false;
	resetLocalExecutorAvailability();
});

test("after an unavailable answer, work takes its other path at once for a while", async () => {
	let now = 1_000_000;
	const clock = spyOn(Date, "now").mockImplementation(() => now);
	try {
		expect(await localExecutorAvailability([], 10)).toEqual({
			endpoint: null,
			reason: "unavailable",
		});
		expect(ensured).toBe(1);
		now += LOCAL_EXECUTOR_RETRY_AFTER_MS - 1;
		expect((await localExecutorAvailability([], 10)).endpoint).toBeNull();
		expect(ensured).toBe(1);
		now += 1;
		expect((await localExecutorAvailability([], 10)).endpoint).toBeNull();
		expect(ensured).toBe(2);
	} finally {
		clock.mockRestore();
	}
});

test("a start that outlasts the wait counts as unavailable too", async () => {
	answer = "pending";
	expect((await localExecutorAvailability([], 5)).endpoint).toBeNull();
	expect((await localExecutorAvailability([], 5)).endpoint).toBeNull();
	expect(ensured).toBe(1);
});

test("an executor that connected since is used at once", async () => {
	expect((await localExecutorAvailability([], 10)).endpoint).toBeNull();
	ready = true;
	answer = { status: "ready" };
	expect((await localExecutorAvailability([], 10)).endpoint).toBe("local-executor");
	expect(ensured).toBe(2);
	// Ready again: no waiting window remains.
	ready = false;
	answer = { status: "ready" };
	expect((await localExecutorAvailability([], 10)).endpoint).toBe("local-executor");
});

test("switched off, it is disabled without asking the supervisor", async () => {
	settings.workspace = { ...previousWorkspace, localExecutor: false };
	expect(await localExecutorAvailability([], 10)).toEqual({ endpoint: null, reason: "disabled" });
	expect(ensured).toBe(0);
});

test("a supervisor kept from before isReady existed (hot reload) still answers", async () => {
	predatesIsReady = true;
	answer = { status: "ready" };
	expect((await localExecutorAvailability([], 10)).endpoint).toBe("local-executor");
	answer = { status: "unavailable", reason: "gone" };
	expect((await localExecutorAvailability([], 10)).endpoint).toBeNull();
	// Within the window it counts as not connected, without calling a missing method.
	expect((await localExecutorAvailability([], 10)).endpoint).toBeNull();
	expect(ensured).toBe(2);
});
