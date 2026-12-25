/**
 * Session cleanup over HTTP: the request only starts a server job, so closing the page neither
 * stops the cleanup nor loses its progress and result.
 */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { SessionCleanupJob } from "../../services/session-cleanup-job";

const previousHome = process.env.NARRAFORK_HOME;
const testHome = mkdtempSync(join(tmpdir(), "narrafork-session-cleanup-"));
process.env.NARRAFORK_HOME = testHome;

const { storageRoutes } = await import("../storage");
const { databaseCleanupService } = await import("../../services/database-cleanup-service");
const { authMfaStore, authSessionStore, setAuthStores } = await import("../../services/auth/store");
const { shutdownDbWorkerPool } = await import("../../lib/db-worker/pool");

setAuthStores({
	session: {
		...authSessionStore,
		findSessionState: async (id) => ({ id, role: "admin", tokenVersion: 0 }),
	},
	mfa: authMfaStore,
});
const execute = spyOn(databaseCleanupService, "executeCleanup");
afterEach(() => execute.mockReset());
afterAll(async () => {
	execute.mockRestore();
	setAuthStores(undefined);
	await shutdownDbWorkerPool();
	if (previousHome === undefined) delete process.env.NARRAFORK_HOME;
	else process.env.NARRAFORK_HOME = previousHome;
	rmSync(testHome, { recursive: true, force: true });
});

const app = new Hono();
app.use("*", async (c, next) => {
	c.set("user", { sub: "admin", role: "admin", iat: 0, exp: Number.MAX_SAFE_INTEGER });
	await next();
});
app.route("/storage", storageRoutes);

async function start(target: string, olderThanDays?: number) {
	const response = await app.request("/storage/database/cleanup", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ target, olderThanDays }),
	});
	expect(response.status).toBe(202);
	return (await response.json()) as { started: boolean; job: SessionCleanupJob };
}

async function status(): Promise<SessionCleanupJob | null> {
	const response = await app.request("/storage/database/session-cleanup");
	return ((await response.json()) as { job: SessionCleanupJob | null }).job;
}

/** One cleanup of `total` sessions that deletes one each time `step` is called. */
function steppedCleanup(total: number) {
	let step!: () => void;
	execute.mockImplementation(async (_target, options = {}) => {
		const report = (done: number) => options.onProgress?.({ done, total, removed: done, kept: 0 });
		report(0);
		for (let done = 1; done <= total; done++) {
			if (options.signal?.aborted) break;
			await new Promise<void>((resolve) => {
				step = resolve;
			});
			report(done);
		}
		return {} as never;
	});
	return async () => {
		step();
		await Bun.sleep(0);
	};
}

test("a session cleanup answers at once and reports progress until it completes", async () => {
	expect(await status()).toBeNull();
	const step = steppedCleanup(2);
	const { started, job } = await start("staleSessions", 30);
	expect(started).toBe(true);
	expect(job).toMatchObject({ target: "staleSessions", olderThanDays: 30, status: "running" });

	await step();
	expect(await status()).toMatchObject({ status: "running", done: 1, total: 2, removed: 1 });

	// A second page gets the running job instead of a second cleanup.
	const second = await start("archivedSessions");
	expect(second).toMatchObject({ started: false, job: { id: job.id, target: "staleSessions" } });
	expect(execute).toHaveBeenCalledTimes(1);

	await step();
	expect(await status()).toMatchObject({ status: "complete", done: 2, removed: 2, error: null });
});

test("stopping finishes the current session and keeps the rest", async () => {
	const step = steppedCleanup(3);
	await start("archivedSessions");
	const response = await app.request("/storage/database/session-cleanup/cancel", {
		method: "POST",
	});
	expect(await response.json()).toMatchObject({ job: { status: "running", cancelling: true } });
	await step();
	expect(await status()).toMatchObject({ status: "cancelled", cancelling: false, removed: 1 });
});

test("a failure keeps the count of what was deleted and does not block the next cleanup", async () => {
	execute.mockImplementation(async (_target, options = {}) => {
		options.onProgress?.({ done: 4, total: 9, removed: 4, kept: 0 });
		throw new Error("disk full");
	});
	await start("archivedSessions");
	await Bun.sleep(0);
	expect(await status()).toMatchObject({ status: "error", error: "disk full", removed: 4 });

	const step = steppedCleanup(1);
	expect((await start("archivedSessions")).started).toBe(true);
	await step();
	expect((await status())?.status).toBe("complete");
});
