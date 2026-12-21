import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { compiledWorkerBuildEntrypoints } from "../compiled-worker";

const exec = promisify(execFile);
const root = resolve(import.meta.dir, "../../..");

test("the registered diff entry compiles without the settings or database graph and runs outside the checkout", async () => {
	const entry = compiledWorkerBuildEntrypoints().find(
		(path) => path === "./server/lib/diff-worker/worker.ts",
	);
	if (!entry) throw new Error("Missing diff worker build entry");
	const graph = await Bun.build({
		entrypoints: [resolve(root, entry)],
		target: "bun",
		metafile: true,
	});
	expect(graph.success).toBe(true);
	if (!graph.metafile) throw new Error("Missing worker dependency graph");
	for (const path of Object.keys(graph.metafile.inputs)) {
		expect(path.replaceAll("\\", "/")).not.toMatch(/server\/(db|lib\/(settings|db-worker))\//);
	}
	const directory = await mkdtemp(join(tmpdir(), "nf-diff-worker-"));
	const probe = join(root, "server", `.diff-probe-${crypto.randomUUID()}.ts`);
	const binary = join(directory, process.platform === "win32" ? "probe.exe" : "probe");
	try {
		await writeFile(
			probe,
			`
import { runDiffTask, closeDiffWorkers, diffWorkerStats } from "./lib/diff-worker/client";
const stats = await runDiffTask({kind:"file-stats",previous:null,next:"first\\nlast"});
const card = await runDiffTask({kind:"struct-sed",before:"a",after:"b"});
const conflict = await runDiffTask({kind:"knowledge-merge",base:"a",proposed:"b",currentMain:"c"});
const reused = diffWorkerStats().reused;
await closeDiffWorkers();
const closed = await runDiffTask({kind:"file-stats", previous:null, next:"x"}).catch(e => e.code);
console.log(JSON.stringify({stats,card,conflict,reused,closed,workers:diffWorkerStats().workers}));
`,
		);
		await exec(
			process.execPath,
			[
				"build",
				probe,
				entry,
				"--compile",
				"--minify",
				"--asset-naming=[dir]/[name].[ext]",
				"--outfile",
				binary,
			],
			{ cwd: root, timeout: 60_000, maxBuffer: 1024 * 1024 },
		);
		await rm(probe);
		const { stdout } = await exec(binary, [], {
			cwd: directory,
			env: { ...process.env, NARRAFORK_HOME: directory },
			timeout: 15_000,
			maxBuffer: 64 * 1024,
		});
		expect(JSON.parse(stdout.trim())).toMatchObject({
			stats: { added: 2, removed: 0 },
			card: { linesAdded: 1, linesRemoved: 1 },
			conflict: false,
			reused: 2,
			closed: "DIFF_WORKER_UNAVAILABLE",
			workers: 0,
		});
	} finally {
		await rm(probe, { force: true });
		await rm(directory, { recursive: true, force: true });
	}
}, 90_000);
