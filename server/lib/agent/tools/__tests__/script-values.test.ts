import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "../../types";
import { bashTool } from "../bash";
import { globTool } from "../glob";
import { grepTool } from "../grep";
import { readTool } from "../read";

let cwd: string;
const longLine = "x".repeat(5_000);
beforeAll(async () => {
	cwd = await mkdtemp(join(tmpdir(), "nf-script-values-"));
	await writeFile(join(cwd, "a.txt"), `one\n${longLine}\nthree\n`);
	await writeFile(join(cwd, "big.txt"), `${"line\n".repeat(1_200_000)}`);
});
afterAll(() => rm(cwd, { recursive: true, force: true }));

const context = (fromScript: boolean) =>
	({
		narratorId: "n",
		cwd,
		signal: new AbortController().signal,
		locale: "en",
		fromScript: fromScript || undefined,
	}) as unknown as ToolContext;

test("Read gives a script the text as it is, and a direct call no such value", async () => {
	const file_path = join(cwd, "a.txt");
	expect((await readTool.execute({ file_path }, context(true))).scriptValue).toBe(
		`one\n${longLine}\nthree\n`,
	);
	const part = await readTool.execute({ file_path, offset: 2, limit: 1 }, context(true));
	expect(part.scriptValue).toBe(longLine);
	expect((await readTool.execute({ file_path }, context(false))).scriptValue).toBeUndefined();
});

test("a file too large to hand over whole is an error, a part of it is not", async () => {
	const file_path = join(cwd, "big.txt");
	const whole = await readTool.execute({ file_path }, context(true));
	expect(whole).toMatchObject({ isError: true, output: expect.stringContaining("too large") });
	const part = await readTool.execute({ file_path, offset: 10, limit: 2 }, context(true));
	expect(part.scriptValue).toBe("line\nline");
});

test("Glob and Grep give lists, empty ones when nothing matches", async () => {
	const glob = (pattern: string) => globTool.execute({ pattern }, context(true));
	expect((await glob("a.*")).scriptValue).toEqual(["a.txt"]);
	expect((await glob("*.md")).scriptValue).toEqual([]);
	const grep = (pattern: string) =>
		grepTool.execute({ pattern, path: join(cwd, "a.txt"), output_mode: "content" }, context(true));
	expect((await grep("^o")).scriptValue).toEqual([expect.stringContaining("one")]);
	expect((await grep("missing")).scriptValue).toEqual([]);
});

test("Bash gives the exit code and more output than the model would see", async () => {
	const command = `i=0; while [ $i -lt 9000 ]; do echo "line $i"; i=$((i+1)); done; exit 4`;
	const { scriptValue } = await bashTool.execute({ command }, context(true));
	const { exitCode, output } = scriptValue as { exitCode: number; output: string };
	expect(exitCode).toBe(4);
	expect(output).toStartWith("line 0\n");
	expect(output.trimEnd()).toEndWith("line 8999");
});
