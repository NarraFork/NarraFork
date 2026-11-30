/**
 * The local executor end to end, with the real program built from source.
 *
 * Needs Go, so it is not a `*.test.ts` file: the remote-executor workflow (which
 * has Go) runs it explicitly with
 *   bun test ./server/lib/local-executor/__tests__/supervisor.integration.ts
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { SESSION_DURABLE_FEATURE } from "../../../../shared/executor-protocol";
import {
	hasDeviceProtocolFeature,
	isDeviceOnline,
	sendRpc,
} from "../../../services/device-connection-service";
import { resolveLocalExecutorBinary } from "../binary";
import { LOCAL_EXECUTOR_ENDPOINT_ID } from "../endpoint";
import {
	LocalExecutorSupervisor,
	localExecutorPaths,
	type ProcessRecord,
	readProcessRecord,
} from "../supervisor";

// Short: the socket path must fit in sun_path.
const root = await mkdtemp("/tmp/nfle-");
const paths = localExecutorPaths(join(root, "x"));
const resolveBinary = () => resolveLocalExecutorBinary({ cacheDir: join(root, "cache") });
const started: number[] = [];
const supervisors: LocalExecutorSupervisor[] = [];

afterAll(async () => {
	for (const supervisor of supervisors) supervisor.stop();
	for (const pid of started) {
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			// gone
		}
	}
	await rm(root, { recursive: true, force: true });
});

async function processRecord(): Promise<ProcessRecord> {
	const record = await readProcessRecord(paths.processFile);
	if (!record) throw new Error("no process record");
	return record;
}

async function runExec(sessionId: string, command: string): Promise<string> {
	await sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "session.open", {
		sessionId,
		kind: "exec",
		command,
		cwd: root,
	});
	const chunks: Uint8Array[] = [];
	await sendRpc(
		LOCAL_EXECUTOR_ENDPOINT_ID,
		"session.attach",
		{ sessionId, since: 0 },
		{
			longLived: true,
			onStream: (channel, chunk) => {
				if (channel === "session.data") chunks.push(chunk);
			},
		},
	);
	return Buffer.concat(chunks).toString("utf8");
}

test(
	"starts, serves sessions, is reused by a restarted NarraFork and restarted when it exits",
	async () => {
		const first = new LocalExecutorSupervisor({ paths, resolveBinary });
		supervisors.push(first);
		expect(await first.ensure()).toEqual({
			status: "ready",
			endpointId: LOCAL_EXECUTOR_ENDPOINT_ID,
			started: true,
		});
		const record = await processRecord();
		started.push(record.pid);
		expect(hasDeviceProtocolFeature(LOCAL_EXECUTOR_ENDPOINT_ID, SESSION_DURABLE_FEATURE)).toBe(
			true,
		);
		expect((await readFile(paths.token, "utf8")).startsWith("nfl_")).toBe(true);

		expect(await runExec("first", "echo hello")).toBe("hello\n");

		// A restarted NarraFork: the connection goes away, the executor stays.
		first.stop();
		await Bun.sleep(100);
		expect(isDeviceOnline(LOCAL_EXECUTOR_ENDPOINT_ID)).toBe(false);
		const second = new LocalExecutorSupervisor({ paths, resolveBinary });
		supervisors.push(second);
		expect(await second.ensure()).toEqual({
			status: "ready",
			endpointId: LOCAL_EXECUTOR_ENDPOINT_ID,
			started: false,
		});
		expect((await processRecord()).pid).toBe(record.pid);
		const info = (await sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "session.info", {
			sessionId: "first",
		})) as { state: string; exitCode?: number };
		expect(info).toMatchObject({ state: "exited", exitCode: 0 });

		// The executor goes away: the supervisor starts another, which still has the
		// first one's sessions on disk.
		process.kill(record.pid, "SIGKILL");
		const deadline = Date.now() + 30_000;
		let replacement = record;
		while (Date.now() < deadline) {
			await Bun.sleep(200);
			replacement = await processRecord();
			if (replacement.pid !== record.pid && isDeviceOnline(LOCAL_EXECUTOR_ENDPOINT_ID)) break;
		}
		started.push(replacement.pid);
		expect(replacement.pid).not.toBe(record.pid);
		expect(isDeviceOnline(LOCAL_EXECUTOR_ENDPOINT_ID)).toBe(true);
		expect(
			await sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "session.info", { sessionId: "first" }),
		).toMatchObject({ state: "exited", exitCode: 0 });
	},
	{ timeout: 120_000 },
);
