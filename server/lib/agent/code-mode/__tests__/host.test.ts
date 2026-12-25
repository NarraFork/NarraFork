/** runScript against stand-ins for the script process: the ways the process can fail. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runScript, type RunScriptOptions, ScriptProcessUnavailableError } from "../host";

/** Runs `body` as the process; `line()` reads one frame from NarraFork. */
const standIn = (body: string) => [
	process.execPath,
	"-e",
	`const lines = console[Symbol.asyncIterator]();
	const line = async () => (await lines.next()).value;
	const send = (frame) => console.log(JSON.stringify(frame));
	const start = JSON.parse(await line());
	${body}`,
];
const run = (command: string[], options: Partial<RunScriptOptions> = {}) =>
	runScript({ source: "", tools: [], onCall: async () => 1, command, ...options });

describe("runScript", () => {
	test("sends the start frame and answers calls", async () => {
		const outcome = await run(
			standIn(`send({ type: "output", text: JSON.stringify(start) });
			send({ type: "call", id: 7, tool: "Read", input: { a: 1 } });
			send({ type: "output", text: await line() });
			send({ type: "done", openCalls: 0 });`),
			{
				source: "x",
				tools: ["Read"],
				store: { k: 1 },
				limits: { runMs: 5 },
				onCall: async (call) => call,
			},
		);
		expect(outcome.status).toBe("finished");
		expect(JSON.parse(outcome.output[0] ?? "")).toMatchObject({
			type: "start",
			source: "x",
			tools: ["Read"],
			store: { k: 1 },
			limits: { runMs: 5, maxCalls: 500 },
		});
		expect(JSON.parse(outcome.output[1] ?? "")).toEqual({
			type: "call_result",
			id: 7,
			ok: true,
			value: { id: 7, tool: "Read", input: { a: 1 } },
		});
	});

	test("a process that dies keeps the output and gives its reason", async () => {
		const outcome = await run(
			standIn(`send({ type: "output", text: "before" });
			console.error("fatal error: out of luck\\ntrace…");
			process.exit(2);`),
		);
		expect(outcome).toMatchObject({ status: "failed", output: ["before"] });
		expect(outcome.error?.code).toBe("crashed");
		expect(outcome.error?.message).toContain("fatal error: out of luck");
		expect(outcome.error?.message).not.toContain("trace");
	});

	test("a frame that is not JSON ends the run", async () => {
		const outcome = await run(standIn(`console.log("oops"); await line();`));
		expect(outcome).toMatchObject({ status: "failed", error: { code: "crashed" } });
	});

	test("an aborted signal stops a process that does not answer", async () => {
		const outcome = await run(standIn("await line();"), { signal: AbortSignal.timeout(300) });
		expect(outcome).toEqual({ status: "cancelled", output: [], stored: {}, openCalls: 0 });
	});

	test("a program that cannot start is reported as unavailable", async () => {
		await expect(run(["/nonexistent/narrafork-executor"])).rejects.toBeInstanceOf(
			ScriptProcessUnavailableError,
		);
	});
});
