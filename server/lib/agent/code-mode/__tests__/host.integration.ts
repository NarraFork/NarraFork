/**
 * runScript with the executor built from these sources. Needs Go, so it is not a
 * *.test.ts: the executor workflow runs it by name.
 */
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLocalExecutorBinary } from "../../../local-executor/binary";
import { MAX_CALL_RESULT_BYTES, runScript, type RunScriptOptions } from "../host";

const cacheDir = await mkdtemp(join(tmpdir(), "nf-code-mode-"));
const binary = await resolveLocalExecutorBinary({ compiled: false, cacheDir });
process.on("exit", () => void rm(cacheDir, { recursive: true, force: true }));
if (binary.status !== "ready") throw new Error(binary.reason);
const command = [binary.path, "code-mode"];

const run = (source: string, options: Partial<RunScriptOptions> = {}) =>
	runScript({ source, tools: ["Read"], onCall: async () => null, command, ...options });

describe("runScript", () => {
	test("runs calls in parallel and returns only what the script prints", async () => {
		let open = 0;
		let most = 0;
		const outcome = await run(
			`const all = await Promise.all([1, 2, 3, 4].map((n) => tools.Read({ n })));
			text(all.map((r) => r.secret.length + r.n).join());`,
			{
				onCall: async ({ tool, input }) => {
					expect(tool).toBe("Read");
					most = Math.max(most, ++open);
					await Bun.sleep(20);
					open--;
					return { ...(input as object), secret: "文".repeat(100_000) };
				},
			},
		);
		expect(outcome).toEqual({
			status: "finished",
			output: ["100001,100002,100003,100004"],
			stored: {},
			openCalls: 0,
		});
		expect(most).toBe(4);
	});

	test("a failed or oversized call is an exception; earlier output stays", async () => {
		const outcome = await run(
			`text("kept");
			try { await tools.Read({ big: true }) } catch (error) { text(error.message) }
			await tools.Read({});`,
			{
				onCall: async ({ input }) => {
					if ((input as { big?: boolean }).big) return "x".repeat(MAX_CALL_RESULT_BYTES);
					throw new Error("no such file");
				},
			},
		);
		expect(outcome.status).toBe("failed");
		expect(outcome.output[0]).toBe("kept");
		expect(outcome.output[1]).toContain("Ask for less at a time");
		expect(outcome.error).toMatchObject({
			code: "thrown",
			message: "tools.Read: no such file",
			line: 3,
		});
	});

	test("stored values reach the next script", async () => {
		const first = await run(`store("seen", ["a"]); throw new Error("later")`);
		expect(first.stored).toEqual({ seen: ["a"] });
		const second = await run(`text(load("seen"))`, { store: first.stored });
		expect(second.output).toEqual(['["a"]']);
	});

	test("waiting for a call does not use up the running time", async () => {
		const slow = await run(`text(await tools.Read({}))`, {
			limits: { runMs: 100 },
			onCall: async () => {
				await Bun.sleep(400);
				return "approved";
			},
		});
		expect(slow.output).toEqual(["approved"]);
		const loop = await run(`text("a"); while (true) {}`, { limits: { runMs: 100 } });
		expect(loop).toMatchObject({ status: "failed", output: ["a"], error: { code: "time" } });
	});

	test("cancelling ends the script and its open calls", async () => {
		const stop = new AbortController();
		let aborted = false;
		const outcome = await run(`text("a"); await tools.Read({}); text("b")`, {
			signal: stop.signal,
			onCall: (_, signal) =>
				new Promise((_resolve, reject) => {
					signal.addEventListener("abort", () => {
						aborted = true;
						reject(signal.reason);
					});
					stop.abort();
				}),
		});
		expect(outcome).toMatchObject({ status: "cancelled", output: ["a"], openCalls: 1 });
		expect(aborted).toBe(true);
	});

	test("the process gets none of NarraFork's environment", async () => {
		const outcome = await run(`text(typeof process); text(typeof require)`);
		expect(outcome.output).toEqual(["undefined", "undefined"]);
	});

	test("start-up time", async () => {
		const started = performance.now();
		for (let i = 0; i < 20; i++) expect((await run("text(1)")).status).toBe("finished");
		console.log(`one script: ${((performance.now() - started) / 20).toFixed(1)} ms`);
	});
});
