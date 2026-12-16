import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import {
	SESSION_DURABLE_FEATURE,
	SESSION_EXEC_EXACT_FEATURE,
	SESSION_EXEC_FEATURE,
} from "../../../../shared/executor-protocol";

const asked: Array<readonly string[]> = [];
let available: string | null = "local-executor";
mock.module("../availability", () => ({
	LOCAL_EXECUTOR_WAIT_MS: 3_000,
	localExecutorEndpointWithin: async (features: readonly string[]) => {
		asked.push(features);
		return available;
	},
}));
const { EXECUTOR_ROUTES, localExecutorEndpointFor } = await import("../routes");

afterAll(() => mock.restore());

beforeEach(() => {
	asked.length = 0;
	available = "local-executor";
});

describe("local executor routes", () => {
	test("S0 capabilities stay in-process without asking for the executor", async () => {
		for (const capability of [
			"fs.read",
			"fs.write",
			"search",
			"git.workspace",
			"exec.foreground",
		] as const) {
			expect(EXECUTOR_ROUTES[capability].stage).toBe("S0");
			expect(await localExecutorEndpointFor(capability)).toBeNull();
		}
		expect(asked).toEqual([]);
	});

	test("terminals and background commands ask for the features they need", async () => {
		expect(await localExecutorEndpointFor("terminal")).toBe("local-executor");
		expect(await localExecutorEndpointFor("exec.background")).toBe("local-executor");
		expect(asked).toEqual([
			[SESSION_DURABLE_FEATURE],
			[SESSION_DURABLE_FEATURE, SESSION_EXEC_FEATURE, SESSION_EXEC_EXACT_FEATURE],
		]);
	});

	test("an unavailable executor sends S2 capabilities in-process", async () => {
		available = null;
		expect(await localExecutorEndpointFor("terminal")).toBeNull();
		expect(await localExecutorEndpointFor("exec.background")).toBeNull();
	});
});
