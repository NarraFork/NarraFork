// Native --files-from also runs directories and arbitrary source files, and a
// missing entry alongside a valid one doesn't fail the run. Check the whole list first.
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(join(import.meta.dir, ".."));
const maxBytes = 512 * 1024;

async function readList(input: string) {
	if (!statSync(input).isFile()) throw new Error(`Expected a regular file: ${input}`);
	const bytes = await Bun.file(input)
		.slice(0, maxBytes + 1)
		.bytes();
	if (bytes.length > maxBytes) throw new Error("Test list exceeds 512 KiB");
	const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	const files = new Set<string>();
	for (const line of text.split(/\r?\n/)) {
		const entry = line.trim();
		if (!entry) continue;
		const file = entry.replaceAll("\\", "/").replace(/^\.\//, "");
		if (
			!/^(frontend|scripts|server|shared|tests)\/.+\.test\.tsx?$/.test(file) ||
			/[:*?\0]/.test(file) ||
			file.split("/").some((part) => !part || part.startsWith(".") || part === "node_modules")
		) {
			throw new Error(`Expected a repository-relative *.test.ts(x) path: ${file}`);
		}
		const path = join(root, file);
		if (realpathSync(path) !== path || !statSync(path).isFile()) {
			throw new Error(`Expected a regular test file without symlinks: ${file}`);
		}
		files.add(file);
	}
	if (!files.size) throw new Error("Empty test list; refusing to run tests");
	return [...files].join("\n");
}

async function run() {
	if (process.argv.length !== 3) throw new Error("Usage: bun scripts/test-files.ts <list.txt>");
	// Bun 1.4 silently ignores --files-from and discovers every test instead.
	if (!Bun.semver.satisfies(Bun.version, ">=1.5.0")) {
		throw new Error(`--files-from requires Bun >= 1.5.0; found ${Bun.version}`);
	}
	const list = await readList(process.argv[2]);
	const dir = mkdtempSync(join(tmpdir(), "nf-test-files-"));
	try {
		const path = join(dir, "files.txt");
		writeFileSync(path, list, { flag: "wx", mode: 0o600 });
		const child = Bun.spawn([process.execPath, "test", "--isolate", `--files-from=${path}`], {
			cwd: root,
			stdout: "inherit",
			stderr: "inherit",
			timeout: 30 * 60_000,
			killSignal: "SIGKILL",
		});
		process.once("SIGINT", () => child.kill("SIGINT"));
		process.once("SIGTERM", () => child.kill("SIGTERM"));
		return await child.exited;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

try {
	process.exitCode = await run();
} catch (error) {
	console.error("test-files:", error instanceof Error ? error.message : error);
	process.exitCode = 2;
}
