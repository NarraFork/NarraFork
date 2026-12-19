/**
 * The shared git.workspace cases against the local executor, built from source and
 * reached through gitManagementService with `git.workspace` routed to it, exactly as a
 * request from the Git panel would be. Ends with a small latency comparison of the
 * status read, printed for the design's S1 → S2 latency check (§7.5); it asserts only
 * that both paths answer.
 *
 * Needs Go, so it is not a `*.test.ts` file: the executor workflow runs it explicitly with
 *   bun test ./server/services/__tests__/git-workspace-consistency.executor.integration.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { targetPathSemantics } from "../../lib/agent/execution/path-semantics";
import { LOCAL_EXECUTOR_ENDPOINT_ID } from "../../lib/local-executor/endpoint";
import {
	localExecutorPaths,
	localExecutorSupervisor,
	readProcessRecord,
} from "../../lib/local-executor/supervisor";
import { settings } from "../../lib/settings";
import { executorBackendFor } from "../device-connection-service";
import { gitManagementService } from "../git-management-service";
import { gitService } from "../git-service";
import { clearStatusCache } from "../git-status-cache";
import {
	describeGitWorkspaceConsistency,
	type GitWorkspaceService,
} from "./git-workspace-consistency.cases";

const supervisor = localExecutorSupervisor();

function route() {
	settings.workspace.localExecutor = true;
	settings.workspace.executorRoutes = { "git.workspace": "executor" };
}

// The test preload turns the local executor off and restores that after every test.
beforeEach(route);

beforeAll(async () => {
	route();
	const state = await supervisor.ensure();
	if (state.status !== "ready")
		throw new Error(`local executor is ${state.status}: ${state.reason}`);
}, 180_000);

afterAll(async () => {
	settings.workspace.executorRoutes = undefined;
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

/** The service a request for this local tree gets; never the in-process one here. */
async function executorService(root: string): Promise<GitWorkspaceService> {
	const target = {
		backend: {
			kind: "local",
			deviceId: "local",
			paths: targetPathSemantics(process.platform === "win32" ? "windows" : "posix"),
		},
		workspace: { deviceId: "local", cwd: root, rootPath: root },
	} as unknown as Parameters<typeof gitManagementService>[0];
	const service = await gitManagementService(target);
	if (service === gitService) throw new Error("git.workspace did not route to the executor");
	return service;
}

describeGitWorkspaceConsistency("local executor", executorService, { timeoutMs: 60_000 });

describe("git.workspace status latency", () => {
	const ROUNDS = 30;
	let root = "";

	beforeAll(async () => {
		// Canonical, as in the shared cases (no Windows 8.3 alias).
		root = await realpath(mkdtempSync(join(tmpdir(), "nf-git-latency-")));
		const git = (...args: string[]) => {
			const result = Bun.spawnSync(["git", ...args], { cwd: root, stderr: "pipe" });
			if (result.exitCode !== 0)
				throw new Error(
					`git ${args[0]} exited ${result.exitCode}: ${result.stderr.toString().slice(-2000)}`,
				);
		};
		git("init", "-q", "-b", "main");
		git("config", "user.name", "Latency");
		git("config", "user.email", "latency@example.invalid");
		git("config", "commit.gpgsign", "false");
		git("config", "core.autocrlf", "false");
		// A mid-sized tree: 2,000 tracked files in 40 folders, 50 of them edited, 10 new.
		for (let dir = 0; dir < 40; dir++) {
			mkdirSync(join(root, `d${dir}`));
			for (let file = 0; file < 50; file++)
				writeFileSync(join(root, `d${dir}`, `f${file}.txt`), `line ${dir}/${file}\n`);
		}
		git("add", ".");
		git("commit", "-q", "-m", "tree");
		for (let file = 0; file < 50; file++)
			writeFileSync(join(root, `d${file % 40}`, `f${file}.txt`), `edited ${file}\n`);
		for (let file = 0; file < 10; file++) writeFileSync(join(root, `new${file}.txt`), "new\n");
		// Adding and committing 2,000 files takes well over the default 5 s hook budget on
		// Windows runners.
	}, 180_000);
	afterAll(() => {
		try {
			rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
		} catch (error) {
			// On Windows the executor can still hold the tree until the file's afterAll stops
			// it; it is a temporary directory, so leave it.
			console.warn(`could not remove ${root}: ${String(error)}`);
		}
	});

	async function measure(service: GitWorkspaceService) {
		const times: number[] = [];
		// One warm-up read, then uncached reads.
		for (let round = 0; round <= ROUNDS; round++) {
			clearStatusCache();
			const started = performance.now();
			const summary = await service.getStatusSummary(root, { ttlMs: 0 });
			if (round > 0) times.push(performance.now() - started);
			expect(summary.totalFiles).toBe(60);
		}
		times.sort((a, b) => a - b);
		const at = (q: number) => times[Math.min(times.length - 1, Math.floor(q * times.length))] ?? 0;
		return { p50: at(0.5), p95: at(0.95) };
	}

	test("in-process and executor status reads", async () => {
		const inProcess = await measure(gitService);
		const executor = await measure(await executorService(root));
		const ms = (value: number) => `${value.toFixed(1)} ms`;
		console.log(
			[
				`git.workspace status, ${ROUNDS} uncached reads, 2,000 files with 60 changes (${process.platform})`,
				`  in-process  p50 ${ms(inProcess.p50)}  p95 ${ms(inProcess.p95)}`,
				`  executor    p50 ${ms(executor.p50)}  p95 ${ms(executor.p95)}`,
				`  ratio       p50 ${(executor.p50 / inProcess.p50).toFixed(2)}x  p95 ${(executor.p95 / inProcess.p95).toFixed(2)}x`,
			].join("\n"),
		);
		// DIAG (temporary): where the executor's time goes.
		const backend = executorBackendFor(LOCAL_EXECUTOR_ENDPOINT_ID);
		if (!backend?.gitWorkspace) throw new Error("no backend");
		const time = async (name: string, fn: () => Promise<unknown>) => {
			await fn();
			const t: number[] = [];
			for (let i = 0; i < 15; i++) {
				const s = performance.now();
				await fn();
				t.push(performance.now() - s);
			}
			t.sort((a, b) => a - b);
			console.log(`DIAG ${name.padEnd(36)} p50 ${t[7]?.toFixed(1)} ms  min ${t[0]?.toFixed(1)} ms`);
		};
		await time("rpc statFile", () => backend.statFile(join(root, "new0.txt")));
		const base = { cwd: root, expectedRoot: root, timeoutMs: 30_000, maxBytes: 1 << 20 };
		await time("rpc gitWorkspace probe", () =>
			backend.gitWorkspace!({ ...base, expectedRoot: undefined, operation: "probe" }),
		);
		await time("rpc gitWorkspace status", () =>
			backend.gitWorkspace!({ ...base, operation: "status" }),
		);
		const handleTime = async (command: string) =>
			time(`rpc exec ${command}`, async () => {
				const h = await backend.execCommand({ command, cwd: root });
				await new Promise<void>((resolve) => {
					const tick = () => (h.isExited() ? resolve() : setTimeout(tick, 1));
					tick();
				});
			});
		await handleTime("git --version");
		const log = await Bun.file(localExecutorPaths().log)
			.text()
			.catch(() => "");
		const durations = [...log.matchAll(/operation="(\w+)"[^\n]*duration_ms=(\d+)/g)]
			.slice(-60)
			.map((m) => `${m[1]}:${m[2]}`);
		console.log(`DIAG executor log durations ${durations.join(" ")}`);
		console.log(`DIAG executor log head ${log.slice(0, 1500).replace(/\n/g, " | ")}`);
	}, 180_000);
});
