import { SCRIPT_TOOL_NAME } from "@shared/nested-tool-call";
import { z } from "zod/v4";
import { createCallQueue } from "../code-mode/call-queue";
import { DIRECT_ONLY_TOOLS } from "../code-mode/callable-tools";
import { runScript, type RunScriptOptions, type ScriptOutcome } from "../code-mode/host";
import type { NestedToolCallOutcome } from "../code-mode/nested-calls";
import { rememberStoredValues, storedValues } from "../code-mode/stored-values";
import { startTimeLimit } from "../code-mode/time-limit";
import type { ToolContext, ToolDefinition, ToolResult } from "../types";

const MAX_SOURCE_CHARS = 256 * 1024;
/** Script processes at once, over all sessions. */
const MAX_RUNNING = 8;
const LABEL_CHARS = 100;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const MAX_TIMEOUT_MS = 24 * 60 * 60_000;

/** Calls that change nothing outside; the others are named when a script stops half way. */
const ONLY_READS = new Set(["Read", "Glob", "Grep", "StructView", "WebSearch", "WebFetch"]);

let running = 0;
const queue: (() => void)[] = [];

async function withProcessSlot<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
	while (running >= MAX_RUNNING) {
		const { promise, resolve } = Promise.withResolvers<void>();
		queue.push(resolve);
		signal.addEventListener("abort", () => resolve(), { once: true });
		await promise;
		signal.throwIfAborted();
	}
	running++;
	try {
		return await run();
	} finally {
		running--;
		queue.shift()?.();
	}
}

interface CallRecord {
	tool: string;
	label: string;
	status: "running" | "ok" | "failed";
	/** The alias of the background task this call started or became. */
	backgroundTask?: string;
}

/** The argument that tells calls of one tool apart, for the failure report. */
function callLabel(input: Record<string, unknown>): string {
	for (const key of ["file_path", "path", "command", "pattern", "query", "url", "description"]) {
		const value = input[key];
		if (typeof value === "string" && value) {
			const line = value.split("\n", 1)[0];
			return line.length > LABEL_CHARS ? `${line.slice(0, LABEL_CHARS)}…` : line;
		}
	}
	return "";
}

const describeCall = ({ tool, label }: CallRecord) => (label ? `${tool} ${label}` : tool);

type Attachments = Pick<ToolResult, "images" | "imageRefs" | "media" | "mediaRefs">;

/** Images, audio and video the calls returned, handed out by id so a script can pass them on. */
function createAttachments() {
	const byId = new Map<string, Attachments>();
	const shown: Required<Attachments> = { images: [], imageRefs: [], media: [], mediaRefs: [] };
	const add = (item: Attachments) => {
		const imageId = `image-${byId.size + 1}`;
		byId.set(imageId, item);
		return { imageId };
	};
	return {
		register(result: Attachments): { imageId: string }[] {
			return [
				...(result.images ?? []).map((image) => add({ images: [image] })),
				...(result.imageRefs ?? []).map((ref) => add({ imageRefs: [ref] })),
				...(result.media ?? []).map((media, index) =>
					add({ media: [media], mediaRefs: result.mediaRefs?.slice(index, index + 1) }),
				),
			];
		},
		show(imageId: string) {
			const item = byId.get(imageId);
			for (const key of ["images", "imageRefs", "media", "mediaRefs"] as const)
				(shown[key] as unknown[]).push(...(item?.[key] ?? []));
		},
		shown(): Attachments {
			return Object.fromEntries(Object.entries(shown).filter(([, list]) => list.length > 0));
		},
	};
}

function scriptValue(
	{ raw, result }: NestedToolCallOutcome,
	attachments: ReturnType<typeof createAttachments>,
): unknown {
	if (raw?.scriptValue !== undefined) return raw.scriptValue;
	if (result.isError) throw new Error(result.output);
	// Before the cut for the model's context: a program can take the whole of it.
	const output = raw?.output ?? result.output;
	const images = attachments.register(raw ?? result);
	return images.length ? { output, images } : output;
}

function describeError({ error }: ScriptOutcome): string {
	const at = error?.line ? ` (line ${error.line}${error.column ? `:${error.column}` : ""})` : "";
	return `Script failed${at}: ${error?.message ?? "unknown error"}`;
}

function failureReport(reason: string, calls: readonly CallRecord[]): string {
	const lines = [reason];
	const done = calls.filter((call) => call.status === "ok" && !ONLY_READS.has(call.tool));
	if (done.length) {
		lines.push(
			"These calls had already run and are not undone:",
			...done.slice(0, 50).map((call) => `- ${describeCall(call)}`),
		);
		if (done.length > 50) lines.push(`- and ${done.length - 50} more`);
	}
	return lines.join("\n");
}

/** A command that goes on after the script, unless the script already told the model. */
function backgroundReport(calls: readonly CallRecord[], output: string): string {
	const untold = calls.filter(
		(call) => call.backgroundTask && !output.includes(call.backgroundTask),
	);
	if (!untold.length) return "";
	return [
		"Running in the background; you are notified when each ends:",
		...untold.map((call) => `- ${call.backgroundTask}: ${call.label}`),
	].join("\n");
}

async function run(
	source: string,
	ctx: ToolContext,
	command?: RunScriptOptions["command"],
	timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<ToolResult> {
	const { callTool, nestedTools } = ctx;
	if (!callTool || !nestedTools)
		return { output: "Scripts cannot call tools in this session.", isError: true };

	const calls: CallRecord[] = [];
	const attachments = createAttachments();
	const inOrder = createCallQueue();
	const unsettled = new Set<Promise<unknown>>();
	const stop = new AbortController();
	const printed: string[] = [];
	let fatal = false;
	let timedOut = false;
	const limit = startTimeLimit(timeoutMs, () => {
		timedOut = true;
		stop.abort(new Error("The script ran out of time"));
	});

	const outcome = await runScript({
		source,
		tools: nestedTools,
		store: storedValues(ctx.narratorId),
		signal: AbortSignal.any([ctx.signal, stop.signal]),
		command,
		onOutput: (text) => {
			printed.push(text);
			ctx.emitOutput?.(printed.join("\n"));
		},
		onImage: attachments.show,
		onCall: ({ tool, input }, signal) => {
			if (!input || typeof input !== "object" || Array.isArray(input))
				throw new Error("the input is one object with the tool's parameters");
			const args = input as Record<string, unknown>;
			const call: CallRecord = { tool, label: callLabel(args), status: "running" };
			const settled = inOrder({ name: tool, input: args }, async () => {
				signal.throwIfAborted();
				calls.push(call);
				try {
					const result = await callTool(tool, args, signal, limit.whileAsking);
					call.status = result.result.isError ? "failed" : "ok";
					call.backgroundTask = (result.raw?.scriptValue as { backgroundTask?: string } | undefined)
						?.backgroundTask;
					if (result.result.fatal) {
						fatal = true;
						stop.abort(new Error(result.result.output));
					}
					return scriptValue(result, attachments);
				} catch (error) {
					call.status = "failed";
					throw error;
				}
			});
			unsettled.add(settled);
			const forget = () => unsettled.delete(settled);
			settled.then(forget, forget);
			return settled;
		},
	}).finally(limit.stop);
	// Calls the script did not wait for were told to stop; the script is over when they are.
	await Promise.allSettled(unsettled);
	rememberStoredValues(ctx.narratorId, outcome.stored);
	ctx.signal.throwIfAborted();

	const output = outcome.output.join("\n");
	const report =
		outcome.status === "finished"
			? ""
			: timedOut && outcome.status === "cancelled"
				? failureReport(
						`Script stopped: it ran longer than its timeout of ${timeoutMs}ms. Start long commands with run_in_background: true.`,
						calls,
					)
				: outcome.status === "cancelled"
					? "Script stopped: one of its calls ended the turn."
					: failureReport(describeError(outcome), calls);
	const background = backgroundReport(calls, output);
	return {
		output:
			[output, report, background].filter(Boolean).join("\n\n") || "(the script printed nothing)",
		isError: outcome.status !== "finished",
		fatal: fatal || undefined,
		...attachments.shown(),
	};
}

export const scriptTool: ToolDefinition = {
	name: SCRIPT_TOOL_NAME,
	description: `Run a JavaScript program that calls your tools and works with their results. Only what the program prints comes back to you, so use it when you need many calls, or a small part of large results: read or search many files and keep what matters, apply the same change in many places, combine results, decide each next call from the last one. For one or two calls, call the tools directly.

- The code is the body of an async function: use await and Promise.all, and return or text(value) to print. It is plain JavaScript, without imports, files, network or timers. It has 10 seconds of computing time; waiting for tools does not count.
- tools.Name(input) calls the tool of that name with the input it always takes, for example await tools.Grep({ pattern: "TODO", output_mode: "files_with_matches" }). Every tool you can call is available, MCP tools too (tools["mcp__server__name"]), except the ones only you can call: ${DIRECT_ONLY_TOOLS.join(", ")}.
- Results are values for a program: Read gives the plain text without line numbers (and an array of names for a directory), Glob and Grep an array of lines, Bash { exitCode, output } (while it goes on in the background, exitCode is null and backgroundTask its id), an MCP tool its structured content when it has any. Other tools give their usual text.
- A call that fails or is not allowed throws. Permissions are asked for as usual, one call at a time.
- Calls run as they would in one response: reading and searching together, anything else in order. Bash calls run together only with parallel: true.
- Do not wait for builds, tests and other long commands in a script: start them with run_in_background: true and let the script end. You are notified when they do.
- Images: a result with images is { output, images }; image(result) shows them to you.
- store(key, value) keeps a JSON value for your later scripts, load(key) reads it.
- If the program fails, the calls it already made are not undone; the result names them.`,
	parameters: z.object({
		description: z
			.string()
			.max(200)
			.optional()
			.describe("What the program does, in a few words, for the person watching"),
		code: z.string().min(1).max(MAX_SOURCE_CHARS).describe("The JavaScript program"),
		timeout: z
			.number()
			.int()
			.min(1000)
			.max(MAX_TIMEOUT_MS)
			.optional()
			.describe(
				"Milliseconds the whole program may take, default 600000. Waiting for permission does not count.",
			),
	}),
	validateBeforePermission: true,
	execute(args, ctx) {
		return withProcessSlot(ctx.signal, () =>
			run(args.code as string, ctx, undefined, args.timeout as number | undefined),
		);
	},
};

/** For tests: the same run with a stand-in for the script process. */
export const runScriptTool = run;
