import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
	SESSION_DURABLE_FEATURE,
	SESSION_EXEC_EXACT_FEATURE,
	SESSION_EXEC_FEATURE,
} from "../../../../shared/executor-protocol";
import { EXECUTOR_ROUTE_CAPABILITIES } from "../../../../shared/executor-routes";
import { settings } from "../../settings";

const asked: Array<readonly string[]> = [];
let available: string | null = "local-executor";
let unavailableReason: "unavailable" | "missingFeature" = "unavailable";
mock.module("../availability", () => ({
	LOCAL_EXECUTOR_WAIT_MS: 3_000,
	localExecutorAvailability: async (features: readonly string[]) => {
		asked.push(features);
		if (settings.workspace?.localExecutor === false) {
			return { endpoint: null, reason: "disabled" };
		}
		return available ? { endpoint: available } : { endpoint: null, reason: unavailableReason };
	},
}));
const {
	EXECUTOR_ROUTES,
	LocalExecutorRouteUnavailableError,
	executorRouteStatuses,
	localExecutorEndpointFor,
	recordExecutorFallback,
	resetExecutorFallbacks,
} = await import("../routes");

const previousWorkspace = settings.workspace;

afterAll(() => mock.restore());

beforeEach(() => {
	asked.length = 0;
	available = "local-executor";
	unavailableReason = "unavailable";
	settings.workspace = { ...previousWorkspace, localExecutor: true, executorRoutes: {} };
	resetExecutorFallbacks();
});

afterEach(() => {
	settings.workspace = previousWorkspace;
});

function fallbacksOf(capability: string) {
	return executorRouteStatuses().find((route) => route.capability === capability)?.fallbacks;
}

describe("local executor routes", () => {
	test("the route table covers every capability the setting can name", () => {
		expect(Object.keys(EXECUTOR_ROUTES).sort()).toEqual([...EXECUTOR_ROUTE_CAPABILITIES].sort());
	});

	test("S0 capabilities stay in-process without asking for the executor", async () => {
		for (const capability of ["fs.read", "fs.write", "search", "exec.foreground"] as const) {
			expect(EXECUTOR_ROUTES[capability].stage).toBe("S0");
			expect(await localExecutorEndpointFor(capability)).toBeNull();
		}
		expect(asked).toEqual([]);
	});

	test("choosing the executor for an S0 capability changes nothing", async () => {
		settings.workspace.executorRoutes = { "fs.read": "executor" };
		expect(await localExecutorEndpointFor("fs.read")).toBeNull();
		expect(asked).toEqual([]);
	});

	test("an S1 capability runs on the executor only when chosen", async () => {
		// No capability is at S1 now; check the stage's rule on a row moved back.
		const route = EXECUTOR_ROUTES["git.workspace"] as { stage: string };
		const stage = route.stage;
		route.stage = "S1";
		try {
			expect(await localExecutorEndpointFor("git.workspace")).toBeNull();
			expect(asked).toEqual([]);
			settings.workspace.executorRoutes = { "git.workspace": "executor" };
			expect(await localExecutorEndpointFor("git.workspace")).toBe("local-executor");
			available = null;
			await expect(localExecutorEndpointFor("git.workspace")).rejects.toBeInstanceOf(
				LocalExecutorRouteUnavailableError,
			);
			expect(fallbacksOf("git.workspace")).toEqual({});
		} finally {
			route.stage = stage;
		}
	});

	test("local Git runs on the executor by default and in-process when it is unavailable", async () => {
		expect(EXECUTOR_ROUTES["git.workspace"].stage).toBe("S2");
		expect(await localExecutorEndpointFor("git.workspace")).toBe("local-executor");
		available = null;
		expect(await localExecutorEndpointFor("git.workspace")).toBeNull();
		expect(fallbacksOf("git.workspace")).toEqual({ unavailable: 1 });
		settings.workspace.executorRoutes = { "git.workspace": "inProcess" };
		available = "local-executor";
		asked.length = 0;
		expect(await localExecutorEndpointFor("git.workspace")).toBeNull();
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

	test("an unavailable executor sends S2 capabilities in-process and counts it", async () => {
		available = null;
		expect(await localExecutorEndpointFor("terminal")).toBeNull();
		expect(await localExecutorEndpointFor("terminal")).toBeNull();
		unavailableReason = "missingFeature";
		expect(await localExecutorEndpointFor("exec.background")).toBeNull();
		expect(fallbacksOf("terminal")).toEqual({ unavailable: 2 });
		expect(fallbacksOf("exec.background")).toEqual({ missingFeature: 1 });
	});

	test("inProcess keeps an S2 capability in-process without asking", async () => {
		settings.workspace.executorRoutes = { terminal: "inProcess" };
		expect(await localExecutorEndpointFor("terminal")).toBeNull();
		expect(asked).toEqual([]);
		expect(fallbacksOf("terminal")).toEqual({});
	});

	test("choosing the executor fails loudly instead of falling back", async () => {
		settings.workspace.executorRoutes = { terminal: "executor" };
		expect(await localExecutorEndpointFor("terminal")).toBe("local-executor");
		available = null;
		const error = await localExecutorEndpointFor("terminal").catch((err: unknown) => err);
		expect(error).toBeInstanceOf(LocalExecutorRouteUnavailableError);
		expect((error as InstanceType<typeof LocalExecutorRouteUnavailableError>).statusCode).toBe(503);
		unavailableReason = "missingFeature";
		await expect(localExecutorEndpointFor("terminal")).rejects.toThrow("does not support");
		expect(fallbacksOf("terminal")).toEqual({});
	});

	test("the master switch sends everything in-process, whatever was chosen", async () => {
		settings.workspace.localExecutor = false;
		settings.workspace.executorRoutes = { terminal: "executor" };
		expect(await localExecutorEndpointFor("terminal")).toBeNull();
		expect(await localExecutorEndpointFor("exec.background")).toBeNull();
		expect(fallbacksOf("exec.background")).toEqual({});
	});

	test("statuses report each capability's stage, choice and fallbacks", () => {
		settings.workspace.executorRoutes = { terminal: "inProcess" };
		recordExecutorFallback("exec.background", "refused");
		const terminal = executorRouteStatuses().find((route) => route.capability === "terminal");
		expect(terminal).toEqual({
			capability: "terminal",
			stage: "S2",
			choice: "inProcess",
			fallbacks: {},
		});
		expect(fallbacksOf("exec.background")).toEqual({ refused: 1 });
	});
});
