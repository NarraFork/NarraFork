import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const project = resolve(import.meta.dir, "../..");

test("a main entry outside server/ loads its embedded worker on the first attempt", async () => {
	const artifacts = await mkdtemp(join(tmpdir(), "nf-compiled-worker-"));
	const probe = join(project, `.compiled-worker-probe-${crypto.randomUUID()}.ts`);
	const binary = join(artifacts, process.platform === "win32" ? "probe.exe" : "probe");
	try {
		await writeFile(
			probe,
			`import { once } from "node:events";
import { compiledWorkerSpecifiers, connectCompiledWorker } from "./server/lib/compiled-worker";
const specifiers = compiledWorkerSpecifiers(
	"services/git-untracked-line-worker.ts",
	"./server/services/git-untracked-line-worker.ts",
	import.meta.url,
);
// Give the cold connection only the first entry so a fallback cannot hide a miss.
const started = await connectCompiledWorker([specifiers[0]], { timeoutMs: 3000 });
try {
	const reply = once(started.worker, "message", { signal: AbortSignal.timeout(3000) });
	started.worker.postMessage({ action: "read", cwd: process.cwd(), paths: [], remainingBytes: 0, deadlineAt: Date.now() + 3000 });
	const [message] = await reply;
	console.log(JSON.stringify({ specifiers, message }));
} finally {
	await started.handle.close();
}
`,
		);
		await exec(
			process.execPath,
			[
				"build",
				probe,
				join(project, "server/services/git-untracked-line-worker.ts"),
				"--compile",
				"--minify",
				"--asset-naming=[dir]/[name].[ext]",
				"--outfile",
				binary,
			],
			{ cwd: project, timeout: 60_000, maxBuffer: 1024 * 1024 },
		);
		await rm(probe, { force: true });
		const { stdout } = await exec(binary, [], {
			cwd: artifacts,
			timeout: 20_000,
			maxBuffer: 1024 * 1024,
		});
		const result = JSON.parse(stdout.trim()) as { specifiers: string[]; message: unknown };
		expect(result.specifiers).toHaveLength(3);
		expect(result.specifiers[0]).toContain("/root/server/services/git-untracked-line-worker.js");
		expect(result.specifiers[1]).toContain("/root/services/git-untracked-line-worker.js");
		expect(result.specifiers[2]).toContain("/root/git-untracked-line-worker.js");
		expect(result.message).toMatchObject({ value: { complete: true, files: [] } });
	} finally {
		await rm(probe, { force: true });
		await rm(artifacts, { recursive: true, force: true });
	}
}, 90_000);
