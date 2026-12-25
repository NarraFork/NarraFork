/**
 * Runs one script that calls tools (code mode), NarraFork's side of it.
 *
 * The JavaScript runs in a process of its own, `narrafork-executor code-mode`, which
 * has no file, network or environment access. Every tool call comes back here as a
 * frame, and the caller of runScript decides whether and how it runs; this module
 * grants nothing. Frames: shared/executor-protocol/codemode.ts.
 */
import { tmpdir } from "node:os";
import type {
	ScriptCallResultFrame,
	ScriptError,
	ScriptFrame,
	ScriptLimits,
	ScriptStartFrame,
} from "@shared/executor-protocol";
import { resolveLocalExecutorBinary } from "../../local-executor/binary";
import { logger } from "../../logger";

const MIB = 1024 * 1024;

export const DEFAULT_SCRIPT_LIMITS: Readonly<ScriptLimits> = Object.freeze({
	runMs: 10_000,
	memoryBytes: 128 * MIB,
	maxCalls: 500,
	callBytes: MIB,
	outputBytes: MIB,
	storeBytes: MIB,
});

/** JSON of one call's result. Larger ones fail the call, with a message for the script. */
export const MAX_CALL_RESULT_BYTES = 4 * MIB;
/** One line from the process: its own limits allow at most callBytes, escaped. */
const MAX_LINE_BYTES = 16 * MIB;
/** A crash prints its reason first and a long trace after it. */
const MAX_STDERR_BYTES = 4 * 1024;

/** The script process cannot run on this machine; the message says why. */
export class ScriptProcessUnavailableError extends Error {
	override name = "ScriptProcessUnavailableError";
}

export interface ScriptCall {
	id: number;
	tool: string;
	input: unknown;
}

export interface RunScriptOptions {
	/** The body of an async JavaScript function. */
	source: string;
	/** Names the script can call as `tools.<name>(input)`. */
	tools: readonly string[];
	/** What `load()` finds: values stored by earlier scripts. */
	store?: Readonly<Record<string, unknown>>;
	limits?: Partial<ScriptLimits>;
	/** Ends the script and its open calls. */
	signal?: AbortSignal;
	/**
	 * Runs one tool call. What it resolves to is what the script gets (JSON); an error
	 * is thrown in the script with its message. Several calls can be open at once.
	 * `signal` aborts when the script ends without waiting for the call.
	 */
	onCall: (call: ScriptCall, signal: AbortSignal) => Promise<unknown>;
	/** Output as it is printed; the outcome has all of it. */
	onOutput?: (text: string) => void;
	/** `image()` was called with an `imageId` from a call's result (or a made-up one). */
	onImage?: (imageId: string) => void;
	/** The program and arguments to run instead of the executor (tests). */
	command?: readonly string[];
}

export interface ScriptOutcome {
	status: "finished" | "failed" | "cancelled";
	/** Everything printed, also when the script failed later. */
	output: string[];
	/** Values stored by this script, also when it failed later. */
	stored: Record<string, unknown>;
	/** Set when `status` is "failed". `crashed`: the process ended without a result. */
	error?: Omit<ScriptError, "code"> & { code: ScriptError["code"] | "crashed" };
	/** Calls that had no result when the script ended; their signal was aborted. */
	openCalls: number;
}

let executorPath: Promise<string> | undefined;

/** The executor for this machine, resolved once: checking it hashes the whole file. */
function resolveExecutorPath(): Promise<string> {
	executorPath ??= resolveLocalExecutorBinary().then((binary) => {
		if (binary.status === "ready") return binary.path;
		executorPath = undefined;
		throw new ScriptProcessUnavailableError(`Scripts cannot run here: ${binary.reason}`);
	});
	return executorPath;
}

function processEnv(): Record<string, string> {
	// Windows system calls need it; the script itself cannot read any of this.
	const { SystemRoot } = process.env;
	return SystemRoot ? { SystemRoot } : {};
}

/** Each complete line of `stream`, never holding more than one line's limit. */
async function* readLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
	let parts: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of stream) {
		let start = 0;
		for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
			parts.push(chunk.subarray(start, end));
			yield Buffer.concat(parts).toString("utf8");
			parts = [];
			size = 0;
			start = end + 1;
		}
		const rest = chunk.subarray(start);
		size += rest.length;
		if (size > MAX_LINE_BYTES) throw new Error("The script process sent an oversized frame");
		if (rest.length) parts.push(rest);
	}
}

async function readHead(stream: ReadableStream<Uint8Array>): Promise<string> {
	const chunks: Uint8Array[] = [];
	let kept = 0;
	for await (const chunk of stream) {
		if (kept >= MAX_STDERR_BYTES) continue;
		const part = chunk.subarray(0, MAX_STDERR_BYTES - kept);
		chunks.push(part);
		kept += part.length;
	}
	return Buffer.concat(chunks).toString("utf8").trim();
}

function callResult(id: number, value: unknown): ScriptCallResultFrame {
	const frame: ScriptCallResultFrame = { type: "call_result", id, ok: true, value };
	return frame;
}

function callFailure(id: number, error: unknown): ScriptCallResultFrame {
	const message = error instanceof Error ? error.message : String(error);
	return { type: "call_result", id, ok: false, error: message };
}

function encodeResult(frame: ScriptCallResultFrame): string {
	const json = JSON.stringify(frame);
	const bytes = Buffer.byteLength(json);
	if (bytes <= MAX_CALL_RESULT_BYTES) return json;
	return JSON.stringify(
		callFailure(
			frame.id,
			`the ${frame.ok ? "result" : "error"} is ${bytes} bytes; the limit is ${MAX_CALL_RESULT_BYTES}. Ask for less at a time.`,
		),
	);
}

export async function runScript(options: RunScriptOptions): Promise<ScriptOutcome> {
	const outcome: ScriptOutcome = { status: "cancelled", output: [], stored: {}, openCalls: 0 };
	const { signal } = options;
	if (signal?.aborted) return outcome;
	const command = options.command ?? [await resolveExecutorPath(), "code-mode"];
	if (signal?.aborted) return outcome;

	let child: Bun.Subprocess<"pipe", "pipe", "pipe">;
	try {
		child = Bun.spawn([...command], {
			cwd: tmpdir(),
			env: processEnv(),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			windowsHide: true,
		});
	} catch (error) {
		// The program may have been removed since it was resolved.
		executorPath = undefined;
		throw new ScriptProcessUnavailableError(
			`The script process did not start: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	const calls = new AbortController();
	const open = new Set<number>();
	let ended = false;
	const send = (json: string) => {
		if (ended) return;
		// A write fails only when the process is gone, which the read side reports.
		try {
			child.stdin.write(`${json}\n`);
			void Promise.resolve(child.stdin.flush()).catch(() => {});
		} catch {}
	};
	const answer = async (call: ScriptCall) => {
		let result: string;
		try {
			result = encodeResult(callResult(call.id, await options.onCall(call, calls.signal)));
		} catch (error) {
			result = encodeResult(callFailure(call.id, error));
		}
		open.delete(call.id);
		send(result);
	};
	const cancel = () => child.kill("SIGKILL");
	signal?.addEventListener("abort", cancel, { once: true });

	const stderr = readHead(child.stderr);
	let done = false;
	let broken: unknown;
	try {
		const start: ScriptStartFrame = {
			type: "start",
			source: options.source,
			tools: [...options.tools],
			store: { ...options.store },
			limits: { ...DEFAULT_SCRIPT_LIMITS, ...options.limits },
		};
		send(JSON.stringify(start));
		for await (const line of readLines(child.stdout)) {
			const frame = JSON.parse(line) as ScriptFrame;
			if (frame.type === "call") {
				open.add(frame.id);
				void answer({ id: frame.id, tool: frame.tool, input: frame.input });
			} else if (frame.type === "output") {
				outcome.output.push(frame.text);
				options.onOutput?.(frame.text);
			} else if (frame.type === "image") {
				options.onImage?.(frame.id);
			} else if (frame.type === "store") {
				outcome.stored[frame.key] = frame.value;
			} else if (frame.type === "done") {
				done = true;
				outcome.status = frame.error ? "failed" : "finished";
				if (frame.error) outcome.error = frame.error;
				break;
			}
		}
	} catch (error) {
		broken = error;
	} finally {
		ended = true;
		signal?.removeEventListener("abort", cancel);
		outcome.openCalls = open.size;
		calls.abort(new Error("The script ended without waiting for this call"));
		child.kill("SIGKILL");
	}
	const [code, log] = await Promise.all([child.exited, stderr.catch(() => "")]);
	if (done) return outcome;
	if (signal?.aborted) return outcome;
	outcome.status = "failed";
	const reason = broken instanceof Error ? broken.message : log.split("\n")[0];
	outcome.error = {
		code: "crashed",
		message: `The script process ended unexpectedly (${reason || `exit code ${code}`}).`,
	};
	logger.error("Script process ended without a result", {
		exitCode: code,
		signal: child.signalCode,
		error: broken instanceof Error ? broken.message : undefined,
		stderr: log,
	});
	return outcome;
}
