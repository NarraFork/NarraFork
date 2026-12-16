/**
 * The shared backend cases against the local executor, built from source and reached
 * through ExecutorBackend exactly as a routed call would be.
 *
 * Needs Go, so it is not a `*.test.ts` file: the executor workflow runs it explicitly with
 *   bun test ./server/lib/agent/execution/__tests__/backend-consistency.executor.integration.ts
 */
import { afterAll, beforeAll, beforeEach } from "bun:test";
import { executorBackendFor } from "../../../../services/device-connection-service";
import type { ExecutorBackend } from "../../../../services/executor-backend";
import { LOCAL_EXECUTOR_ENDPOINT_ID } from "../../../local-executor/endpoint";
import {
	localExecutorPaths,
	localExecutorSupervisor,
	readProcessRecord,
} from "../../../local-executor/supervisor";
import { settings } from "../../../settings";
import { describeBackendConsistency } from "./backend-consistency.cases";

const supervisor = localExecutorSupervisor();
let backend: ExecutorBackend | null = null;

// The test preload turns the local executor off and restores that after every test.
beforeEach(() => {
	settings.workspace.localExecutor = true;
});

beforeAll(async () => {
	settings.workspace.localExecutor = true;
	const state = await supervisor.ensure();
	if (state.status !== "ready") throw new Error(`local executor is ${state.status}`);
	backend = executorBackendFor(LOCAL_EXECUTOR_ENDPOINT_ID);
	if (!backend) throw new Error("local executor connected without a backend");
}, 180_000);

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

describeBackendConsistency(
	"local ExecutorBackend",
	() => {
		if (!backend) throw new Error("local executor backend is not ready");
		return backend;
	},
	{ timeoutMs: 60_000, shell: process.platform === "win32" ? "powershell" : "posix" },
);
