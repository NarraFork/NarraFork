import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

/**
 * Worker entries must not load the settings module (worker-entry-settings.guard.test.ts). If one
 * ever does, it gets a read-only view: settings.json stays the server's to create and rewrite.
 */

const homes: string[] = [];
afterEach(() => {
	for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

interface WorkerResult {
	saveError: string | null;
	proxyMode: string | null;
}

async function loadInWorker(home: string): Promise<WorkerResult> {
	const worker = new Worker(new URL("./worker-thread.fixture.ts", import.meta.url), {
		env: { ...process.env, NARRAFORK_HOME: home },
	});
	try {
		return await new Promise((resolve, reject) => {
			worker.once("message", resolve);
			worker.once("error", reject);
			worker.once("exit", (code) => reject(new Error(`settings worker exited (${code})`)));
		});
	} finally {
		await worker.terminate();
	}
}

function freshHome(): string {
	const home = mkdtempSync(join(tmpdir(), "nf-settings-worker-"));
	homes.push(home);
	return home;
}

describe("settings in a worker thread", () => {
	test("does not create settings.json on a fresh home", async () => {
		const home = freshHome();
		const result = await loadInWorker(home);
		expect(existsSync(join(home, "settings.json"))).toBe(false);
		expect(result.saveError).toContain("main thread");
	}, 30_000);

	test("does not write back load-time migrations", async () => {
		const home = freshHome();
		const path = join(home, "settings.json");
		// A legacy file: the global proxy migration alone marks it for a save on the main thread.
		const legacy = `${JSON.stringify({ agent: { subagentAllowedModels: ["legacy-model"] } })}\n`;
		writeFileSync(path, legacy, { mode: 0o600 });
		const result = await loadInWorker(home);
		expect(result.proxyMode).toBe("direct");
		expect(readFileSync(path, "utf8")).toBe(legacy);
		expect(result.saveError).toContain("main thread");
	}, 30_000);
});
