/**
 * The Script tool with the executor built from these sources. Needs Go, so it is not a
 * *.test.ts: the executor workflow runs it by name.
 */
import { beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLocalExecutorBinary } from "../../../local-executor/binary";
import type { NestedToolCallOutcome } from "../../code-mode/nested-calls";
import type { ToolContext, ToolResult } from "../../types";
import { runScriptTool } from "../script";

const cacheDir = await mkdtemp(join(tmpdir(), "nf-script-tool-"));
const binary = await resolveLocalExecutorBinary({ compiled: false, cacheDir });
process.on("exit", () => void rm(cacheDir, { recursive: true, force: true }));
if (binary.status !== "ready") throw new Error(binary.reason);
const command = [binary.path, "code-mode"];

type Answer = ToolResult & { fatal?: boolean };
let called: { tool: string; input: Record<string, unknown> }[] = [];
let live: string[] = [];
let answer: (tool: string, input: Record<string, unknown>) => Answer | Promise<Answer>;
let approvalMs = 0;
let sessions = 0;
let narratorId = "";
const stop = new AbortController();

beforeEach(() => {
	called = [];
	live = [];
	approvalMs = 0;
	narratorId = `script-${++sessions}`;
	answer = () => ({ output: "ok" });
});

const run = (source: string, signal: AbortSignal = stop.signal, timeoutMs?: number) =>
	runScriptTool(
		source,
		{
			narratorId,
			signal,
			nestedTools: ["Read", "Write", "Bash"],
			emitOutput: (text: string) => live.push(text),
			callTool: async (
				tool: string,
				input: Record<string, unknown>,
				_signal: AbortSignal,
				whileAsking: <T>(ask: () => Promise<T>) => Promise<T>,
			): Promise<NestedToolCallOutcome> => {
				called.push({ tool, input });
				await whileAsking(async () => Bun.sleep(approvalMs));
				const raw = await answer(tool, input);
				return { raw, result: { durationMs: 1, ...raw }, toolUseId: "x" };
			},
		} as unknown as ToolContext,
		command,
		timeoutMs,
	);

test("only what the script prints comes back", async () => {
	answer = (_tool, input) => ({ output: "numbered", scriptValue: `text of ${input.file_path}` });
	const result = await run(
		`const files = await Promise.all(["a", "b"].map((file_path) => tools.Read({ file_path })));
		return files.join(" + ");`,
	);
	expect(result).toMatchObject({ output: "text of a + text of b", isError: false });
});

test("a failed call throws, and a failure names the changes already made", async () => {
	answer = (tool) =>
		tool === "Bash" ? { output: "not allowed", isError: true } : { output: "ok" };
	const result = await run(
		`await tools.Read({ file_path: "seen" });
		await tools.Write({ file_path: "changed", content: "" });
		text("so far");
		await tools.Bash({ command: "make" });`,
	);
	expect(result.isError).toBe(true);
	expect(live).toEqual(["so far"]);
	expect(result.output).toStartWith("so far\n\nScript failed (line 4");
	expect(result.output).toContain("not allowed");
	expect(result.output).toContain("- Write changed");
	expect(result.output).not.toContain("- Read");
});

test("a call that ends the turn ends the script", async () => {
	answer = () => ({ output: "the user said no and stopped", isError: true, fatal: true });
	const result = await run(
		`try { await tools.Bash({ command: "rm" }); } catch {}
		await tools.Write({ file_path: "x", content: "" });`,
	);
	expect(result).toMatchObject({ isError: true, fatal: true });
	expect(called.map((call) => call.tool)).toEqual(["Bash"]);
});

test("a call the script did not wait for is over before the script's result", async () => {
	let settled = false;
	answer = async () => {
		await Bun.sleep(50);
		settled = true;
		return { output: "late" };
	};
	expect((await run(`tools.Bash({ command: "slow" }); return "done";`)).output).toBe("done");
	expect(settled).toBe(true);
});

test("images of a call are shown only when the script shows them", async () => {
	const images = [{ format: "png", base64: "AAAA" }];
	answer = () => ({ output: "a picture", images });
	const read = `const picture = await tools.Read({ file_path: "p.png" });`;
	expect((await run(`${read} return picture.output;`)).images).toBeUndefined();
	const shown = await run(`${read} image(picture); return picture.images;`);
	expect(shown.images).toEqual(images);
	expect(shown.output).toContain("image-1");
	expect(shown.output).not.toContain("AAAA");
});

test("stored values are there for the session's next script, not for another session", async () => {
	await run(`store("seen", [1, 2]);`);
	expect((await run(`return load("seen").length;`)).output).toBe("2");
	narratorId = "another";
	expect((await run(`return String(load("seen"));`)).output).toBe("undefined");
});

test("stopping the turn stops the script", async () => {
	const turn = new AbortController();
	answer = async () => {
		turn.abort(new Error("stopped"));
		return { output: "ok" };
	};
	await expect(run(`await tools.Read({}); await tools.Read({});`, turn.signal)).rejects.toThrow(
		"stopped",
	);
});

test("a script that runs too long is stopped, and names what it already changed", async () => {
	answer = async (tool) => {
		if (tool === "Bash") await Bun.sleep(1500);
		return { output: "ok" };
	};
	const result = await run(
		`await tools.Write({ file_path: "changed", content: "" });
		text("so far");
		await tools.Bash({ command: "make" });
		await tools.Write({ file_path: "later", content: "" });`,
		stop.signal,
		1000,
	);
	expect(result.isError).toBe(true);
	expect(result.fatal).toBeFalsy();
	expect(result.output).toStartWith(
		"so far\n\nScript stopped: it ran longer than its timeout of 1000ms",
	);
	expect(result.output).toContain("- Write changed");
	expect(called.map((call) => call.input.file_path ?? call.tool)).toEqual(["changed", "Bash"]);
});

test("the wait for permission does not count toward the timeout", async () => {
	approvalMs = 1500;
	const result = await run(
		`await tools.Write({ file_path: "a" }); return "done";`,
		stop.signal,
		1000,
	);
	expect(result).toMatchObject({ output: "done", isError: false });
});

test("a command that goes on in the background is named, unless the script already did", async () => {
	answer = () => ({
		output: "moved",
		scriptValue: { exitCode: null, output: "", backgroundTask: "make-1" },
	});
	const silent = await run(`await tools.Bash({ command: "make" });`);
	expect(silent.output).toBe(
		"Running in the background; you are notified when each ends:\n- make-1: make",
	);
	const told = await run(`return (await tools.Bash({ command: "make" })).backgroundTask;`);
	expect(told.output).toBe("make-1");
});
