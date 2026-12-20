import { afterAll, beforeAll, expect, test } from "bun:test";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeSpawn } from "../../server/lib/spawn";

// Even a broken empty-list guard must only be able to discover this tiny fixture.
const base = mkdtempSync(join(tmpdir(), "nf-list-fixture-"));
const root = join(base, "repo");
const scratch = join(base, "temp files");
const script = join(root, "scripts/test-files.ts");
const list = join(base, "input list.txt");
const log = join(root, "ran.txt");

beforeAll(() => {
	for (const dir of [
		scratch,
		join(root, "scripts"),
		join(root, "tests/dir.test.ts"),
		join(root, "frontend"),
	]) {
		mkdirSync(dir, { recursive: true });
	}
	copyFileSync(join(import.meta.dir, "../../scripts/test-files.ts"), script);
	writeFileSync(join(root, "bunfig.toml"), '[test]\npreload = ["./setup.ts"]');
	writeFileSync(join(root, "setup.ts"), "globalThis.preloaded = true;");
	const body = `import { test, expect } from "bun:test";
		import { appendFileSync } from "node:fs";
		appendFileSync("ran.txt", import.meta.file + "\\n");
		test("isolated", () => {
			expect(globalThis.preloaded).toBeTrue();
			expect(globalThis.seen).toBeUndefined();
			globalThis.seen = true;
		});`;
	writeFileSync(join(root, "tests/a.test.ts"), body);
	writeFileSync(join(root, "frontend/two words.test.tsx"), body);
	writeFileSync(join(root, "tests/source.ts"), body);
	writeFileSync(join(root, "tests/fail.test.ts"), 'throw new Error("unlisted failure");');
	writeFileSync(join(root, "tests/exit.test.ts"), "process.exit(19);");
	const outside = join(base, "outside");
	mkdirSync(outside);
	writeFileSync(join(outside, "outside.test.ts"), body);
	symlinkSync(outside, join(root, "tests/link"), "junction");
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

async function run(input: string) {
	writeFileSync(list, input);
	writeFileSync(log, "");
	const result = await safeSpawn({
		cmd: [process.execPath, script, list],
		cwd: base,
		env: { ...process.env, TMPDIR: scratch, TEMP: scratch, TMP: scratch },
		timeout: 4000,
		maxOutputBytes: 256 * 1024,
	});
	expect(result.terminationReason).toBeUndefined();
	expect(readFileSync(list, "utf8")).toBe(input);
	expect(readdirSync(scratch).filter((name) => name.startsWith("nf-test-files-"))).toEqual([]);
	return { status: result.exitCode, stderr: result.stderr, ran: readFileSync(log, "utf8") };
}

test("runs only distinct listed tests with preload and isolated globals", async () => {
	const result = await run(
		"\uFEFF.\\tests\\a.test.ts\r\n\r\nfrontend/two words.test.tsx\r\ntests/a.test.ts",
	);
	expect(result.status, result.stderr).toBe(0);
	expect(result.ran.trim().split("\n").sort()).toEqual(["a.test.ts", "two words.test.tsx"]);
});

test("empty, oversized or unmatched lists cannot start discovery", async () => {
	for (const input of [
		"",
		"  \r\n\t",
		"tests/missing.test.ts",
		"tests/a.test.ts\n" + " ".repeat(512 * 1024),
	]) {
		expect(await run(input)).toMatchObject({ status: 2, ran: "" });
	}
});

test.each([
	"tests/missing.test.ts",
	"tests/dir.test.ts",
	"tests/source.ts",
	"tests/link/outside.test.ts",
	"tests/../../outside/outside.test.ts",
	"tests/../tests/a.test.ts",
	"C:\\tests\\a.test.ts",
	join(root, "tests/a.test.ts"),
	"tests/*.test.ts",
])("rejects the entire list before running a valid entry alongside %s", async (invalid) => {
	expect(await run(`tests/a.test.ts\n${invalid}`)).toMatchObject({ status: 2, ran: "" });
});

test("preserves native failure and explicit process exit codes", async () => {
	expect((await run("tests/fail.test.ts")).status).toBe(1);
	expect((await run("tests/exit.test.ts")).status).toBe(19);
});
