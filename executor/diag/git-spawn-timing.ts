// Temporary: per-spawn Git cost from Bun, to compare with the executor's Go timings.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = await realpath(mkdtempSync(join(tmpdir(), "nf-diag-")));
const git = (...args: string[]) => {
	const r = Bun.spawnSync(["git", ...args], { cwd: root, stderr: "pipe" });
	if (r.exitCode !== 0) throw new Error(r.stderr.toString().slice(-500));
};
git("init", "-q", "-b", "main");
git("config", "user.name", "Diag");
git("config", "user.email", "diag@example.invalid");
git("config", "core.autocrlf", "false");
for (let d = 0; d < 40; d++) {
	mkdirSync(join(root, `d${d}`));
	for (let f = 0; f < 50; f++) writeFileSync(join(root, `d${d}`, `f${f}.txt`), `line ${d}/${f}\n`);
}
git("add", ".");
git("commit", "-q", "-m", "tree");
for (let f = 0; f < 50; f++) writeFileSync(join(root, `d${f % 40}`, `f${f}.txt`), "edited\n");
console.log(`DIAG bun git at ${Bun.which("git")}`);
async function report(name: string, fn: () => Promise<unknown> | unknown) {
	await fn();
	const times: number[] = [];
	for (let i = 0; i < 15; i++) {
		const s = performance.now();
		await fn();
		times.push(performance.now() - s);
	}
	times.sort((a, b) => a - b);
	console.log(
		`DIAG bun ${name.padEnd(40)} p50 ${times[7]?.toFixed(1)} ms  min ${times[0]?.toFixed(1)} ms`,
	);
}
const spawnAsync = async (...args: string[]) => {
	const p = Bun.spawn(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
	await new Response(p.stdout).arrayBuffer();
	await p.exited;
};
await report("spawnSync git --version", () => git("--version"));
await report("spawn git --version", () => spawnAsync("--version"));
await report("spawn git rev-parse --show-toplevel", () =>
	spawnAsync("rev-parse", "--show-toplevel"),
);
await report("spawn git status porcelain all", () =>
	spawnAsync(
		"-c",
		"core.fsmonitor=false",
		"status",
		"--porcelain=v1",
		"-z",
		"--untracked-files=all",
	),
);
